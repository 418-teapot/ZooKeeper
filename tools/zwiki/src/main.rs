//! `ZooKeeper` wiki CLI — manage `~/.zoo/wiki/` knowledge from the command line.

mod aggregate;
mod assets;
mod backlinks;
mod bundle;
pub mod catalog;
mod contradictions;
mod display;
mod document_io;
mod freshness;
mod health;
mod index;
mod lint;
mod list;
mod log;
mod r#move;
mod page;
mod property;
mod report;
mod search;
mod status;
mod supersede;
mod verify;
mod wiki;

use crate::report::ChangeKind;
use std::collections::HashMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process;
use tempfile::TempDir;
use zutil::cli::{
    ArgSpec, CommandSpec, ErrorKind, Matches, OptSpec, ParseAction, ParseError,
};
use zwiki::document::PageDocument;

/// Resolved wiki root — either a writable local directory or a read-only
/// temporary extraction (from tar.gz or URL).
enum WikiRoot {
    /// A local directory that can be written to.
    Dir(PathBuf),
    /// A temporary extraction (tar.gz or URL) that is read-only.
    Temp(TempDir),
}

impl WikiRoot {
    fn path(&self) -> &Path {
        match self {
            Self::Dir(p) => p.as_path(),
            Self::Temp(t) => t.path(),
        }
    }

    const fn is_writable(&self) -> bool {
        matches!(self, Self::Dir(_))
    }
}

/// Guard: exit with an error when `root` is read-only (tar.gz/URL).
fn guard_writable(root: &WikiRoot, cmd_desc: &str) {
    if !root.is_writable() {
        eprintln!(
            "错误: 在 tar.gz/URL 形式的 wiki 根上不支持「{cmd_desc}」操作"
        );
        std::process::exit(1);
    }
}

/// Return the command description when `cmd` mutates the wiki, or `None`
/// for read-only commands.  Write commands must be given an explicit
/// `--root` so the write target is never guessed.
const fn write_command_desc(cmd: &Command) -> Option<&'static str> {
    match cmd {
        Command::Supersede { .. } => Some("supersede"),
        Command::Contradictions(ContradictionsCommand::Apply(_)) => {
            Some("contradictions apply")
        }
        Command::Page(PageCommand::Set(_)) => Some("page set"),
        Command::Page(PageCommand::Unset(_)) => Some("page unset"),
        Command::Page(PageCommand::Create(_)) => Some("page create"),
        Command::Page(PageCommand::Move(_)) => Some("page move"),
        Command::Domain(DomainCommand::Create(_)) => Some("domain create"),
        _ => None,
    }
}

/// Print a rejection for a write whose target lies inside an installed
/// bundle and exit.
fn reject_readonly_bundle(bundle: &str, cmd_desc: &str) -> ! {
    eprintln!(
        "错误: 路径位于只读的安装态 bundle「{bundle}」，不支持「{cmd_desc}」写入；请在包含 bundle.toml 的 bundle 源目录操作"
    );
    process::exit(1);
}

/// Print a rejection for a write whose root is the installed wiki store (a
/// directory holding `zwiki.lock`) and exit.
fn reject_store_root(cmd_desc: &str) -> ! {
    eprintln!(
        "错误: 「{cmd_desc}」不能在安装态 wiki 仓库（包含 zwiki.lock）上写入；请将 --root 指向包含 bundle.toml 的 bundle 源目录"
    );
    process::exit(1);
}

/// Print a rejection for a write whose root lacks `bundle.toml` and exit.
fn reject_not_bundle_source(root: &Path, cmd_desc: &str) -> ! {
    eprintln!(
        "错误: 「{cmd_desc}」要求 --root 指向 bundle 源目录（包含 bundle.toml），但 {} 中缺少 bundle.toml",
        root.display()
    );
    process::exit(1);
}

/// Whether `root` must be treated as read-only by `check`: an installed
/// wiki store (a directory holding `zwiki.lock`), a directory nested inside
/// a bundle, or a directory that is not a bundle source (lacks
/// `bundle.toml`).  A bare directory has no writable page tree of its own,
/// so `check` reports on it without regenerating derived metadata.
fn is_read_only_check_root(root: &Path) -> bool {
    root.join("zwiki.lock").exists()
        || wiki::enclosing_bundle(root).is_some()
        || !root.join("bundle.toml").is_file()
}

/// Guard a write command after root resolution: reject read-only
/// (tar.gz/URL) roots, the installed wiki store (`zwiki.lock`), roots
/// inside an installed bundle, and roots that are not bundle sources
/// (`bundle.toml`).  Explicit `--root` is enforced earlier, before root
/// resolution, so omitting it never silently writes to the default
/// installation root.
fn guard_write(root: &WikiRoot, cmd_desc: &str) {
    guard_writable(root, cmd_desc);
    let path = root.path();
    if path.join("zwiki.lock").exists() {
        reject_store_root(cmd_desc);
    }
    if let Some(bundle) = wiki::installed_bundle(path) {
        reject_readonly_bundle(&bundle, cmd_desc);
    }
    if !path.join("bundle.toml").is_file() {
        reject_not_bundle_source(path, cmd_desc);
    }
}

/// Guard a write whose target is a specific page within a writable root:
/// reject when the resolved page path passes through any directory below
/// the root that contains `bundle.toml`.  This complements [`guard_write`],
/// which only judges the root, so a page below an installed bundle is never
/// written when the root aggregates installed bundles.
pub(crate) fn guard_write_page(root: &Path, page_rel: &str, cmd_desc: &str) {
    if let Some(bundle) = wiki::bundle_on_path(root, page_rel) {
        reject_readonly_bundle(&bundle, cmd_desc);
    }
}

/// Normalize a page path argument that should reference an **existing** page.
///
/// Pipeline:
/// 1. Strip leading `./` prefix.
/// 2. Make relative to wiki root (strip root prefix or reject absolute paths).
/// 3. Append `.md` if the path has no extension.
/// 4. Exact match — if the file exists, return it.
/// 5. Unique-suffix fallback — find all `.md` files whose relative path ends
///    with the requested suffix.  Error if ambiguous (multiple matches) or
///    no matches found.
fn normalize_page_path(root: &Path, raw: &str) -> Result<String, String> {
    // Step 1: strip all leading ./ prefixes
    let mut cleaned = raw;
    while let Some(stripped) = cleaned.strip_prefix("./") {
        cleaned = stripped;
    }

    // Reject paths containing `..` components (path traversal guard).
    if cleaned.contains("..") {
        return Err("页面路径不能包含「..」".to_string());
    }

    // Step 2: make relative to wiki root
    // If the path is absolute, try to make it relative to root.
    let rel = if Path::new(cleaned).is_absolute() {
        let root_canonical = root
            .canonicalize()
            .map_err(|e| format!("无法解析 wiki 根路径: {e}"))?;
        let raw_path = Path::new(cleaned);
        raw_path
            .strip_prefix(&root_canonical)
            .map_err(|_| {
                format!("路径是绝对路径但不在 wiki 根目录下: {cleaned}")
            })?
            .to_string_lossy()
            .to_string()
    } else if let Some(stripped) = cleaned.strip_prefix('/') {
        // Rooted path — treat as relative after the leading /
        stripped.to_string()
    } else {
        // Step 2c: try resolving relative to cwd — if the path exists
        // and its canonical form is under the canonical root, use the
        // root-relative portion (handles paths like
        // `wiki/concepts/page.md` with `--root ./wiki/`).
        let root_rel = std::env::current_dir().ok().and_then(|cwd| {
            let candidate = cwd.join(cleaned);
            if !candidate.exists() {
                return None;
            }
            let canon = candidate.canonicalize().ok()?;
            let root_canon = root.canonicalize().ok()?;
            canon
                .strip_prefix(&root_canon)
                .ok()
                .map(|p| p.to_string_lossy().to_string())
        });
        root_rel.unwrap_or_else(|| cleaned.to_string())
    };

    // Step 3: append .md if missing
    let with_ext =
        if Path::new(&rel).extension().is_none_or(std::ffi::OsStr::is_empty) {
            format!("{rel}.md")
        } else {
            rel
        };

    // Step 4: exact match
    let abs = root.join(&with_ext);
    if abs.exists() {
        return Ok(with_ext);
    }

    // Step 5: unique-suffix fallback
    let all = wiki::discover_pages(root);
    let matches: Vec<PathBuf> = all
        .into_iter()
        .filter(|p| {
            p.strip_prefix(root).ok().and_then(|r| r.to_str()).is_some_and(
                |r| r == with_ext || r.ends_with(&format!("/{with_ext}")),
            )
        })
        .collect();

    match matches.len() {
        0 => Err(format!("页面不存在: {raw}")),
        1 => {
            let found = matches[0]
                .strip_prefix(root)
                .unwrap_or(&matches[0])
                .to_string_lossy()
                .to_string();
            Ok(found)
        }
        _ => {
            let candidates: Vec<String> = matches
                .iter()
                .map(|p| {
                    p.strip_prefix(root)
                        .unwrap_or(p)
                        .to_string_lossy()
                        .to_string()
                })
                .collect();
            Err(format!(
                "页面路径不明确: {raw} — 找到多个匹配: {}",
                candidates.join(", ")
            ))
        }
    }
}

/// Resolve the `--root` argument to a [`WikiRoot`].
///
/// - `None` → default `~/.zoo/wiki/` directory (writable).
/// - Existing directory → use in place (writable).
/// - tar.gz path or URL → extract to `TempDir` (read-only).
///
/// `use_json` controls error message formatting.
fn resolve_wiki_root(
    root: Option<&str>,
    use_json: bool,
) -> Result<WikiRoot, String> {
    let Some(root_str) = root else {
        return Ok(WikiRoot::Dir(wiki::wiki_dir()));
    };

    let path = Path::new(root_str);
    if path.is_dir() {
        return Ok(WikiRoot::Dir(path.to_path_buf()));
    }

    // tar.gz or URL — resolve via bundle source resolution.
    let tmp = crate::bundle::source::resolve_source(root_str, use_json)?;
    Ok(WikiRoot::Temp(tmp))
}

struct ZwikiArgs {
    /// Wiki root directory, tar.gz path, or URL (default: `~/.zoo/wiki/`).
    root: Option<String>,
    /// Output as JSON.
    json: bool,
    /// Matched subcommand, if any.
    command: Option<Command>,
}

enum ContradictionsCommand {
    /// List known contradictions across all wiki pages.
    List,
    /// Apply/record contradictions from stdin JSON.
    Apply(ContradictionsApplyArgs),
}

/// Record contradictions from stdin, with an optional change-log note.
pub struct ContradictionsApplyArgs {
    /// Free-text note recorded in the change log.
    pub note: Option<String>,
}

// ---------------------------------------------------------------------------
// Page command family — show, set, unset, create, move
// ---------------------------------------------------------------------------

/// Show a wiki page (full content, property, outline, or backlinks).
pub struct PageShowArgs {
    /// Wiki-relative page path.
    pub path: String,
    /// Print only a specific frontmatter property.
    pub property: Option<String>,
    /// Print heading tree (`##` headings only).
    pub outline: bool,
    /// Show backlinks to this page.
    pub backlinks: bool,
}

/// Set a frontmatter property on a page.
pub struct PageSetArgs {
    /// Wiki-relative page path.
    pub path: String,
    /// Property name (e.g. `description`, `resource`, `tags`).
    pub prop: String,
    /// Value to set.
    pub value: Option<String>,
    /// Free-text note recorded in the change log.
    pub note: Option<String>,
}

/// Delete a frontmatter property from a page.
pub struct PageUnsetArgs {
    /// Wiki-relative page path.
    pub path: String,
    /// Property name to delete.
    pub prop: String,
    /// Free-text note recorded in the change log.
    pub note: Option<String>,
}

/// Create a new wiki page from template.
pub struct PageCreateArgs {
    /// Domain: an existing wiki subdirectory (required).
    pub domain: String,
    /// Page type: `concept`, `entity`, `source`, `analysis`, `synthesis`.
    pub r#type: String,
    /// Page title.
    pub title: String,
    /// Custom filename slug (required for non-Latin titles).
    pub slug: Option<String>,
    /// Source sub-type: `adr`, `rfc`, `notes` (required when `--type=source`).
    pub source_type: Option<String>,
    /// Free-text note recorded in the change log.
    pub note: Option<String>,
}

/// Move / rename a wiki page.
pub struct PageMoveArgs {
    /// Current wiki-relative page path.
    pub old: String,
    /// New wiki-relative page path.
    pub new: String,
    /// Free-text note recorded in the change log.
    pub note: Option<String>,
}

enum PageCommand {
    /// Display a wiki page.
    Show(PageShowArgs),
    /// Set a frontmatter property on a page.
    Set(PageSetArgs),
    /// Delete a frontmatter property from a page.
    Unset(PageUnsetArgs),
    /// Create a new wiki page from template.
    Create(PageCreateArgs),
    /// Move / rename a wiki page, updating all references and index entries.
    Move(PageMoveArgs),
}

// ---------------------------------------------------------------------------
// Domain command family — create
// ---------------------------------------------------------------------------

/// Scaffold a new domain with the standard directory layout and index.
pub struct DomainCreateArgs {
    /// Domain name (kebab-case, e.g. `agent-design`).
    pub name: String,
    /// Free-text note recorded in the change log.
    pub note: Option<String>,
}

enum DomainCommand {
    /// Scaffold a new domain with the standard subdirectories and `index.md`.
    Create(DomainCreateArgs),
}

// ---------------------------------------------------------------------------
// Top-level command enum
// ---------------------------------------------------------------------------

enum Command {
    /// Run all health and lint checks.
    Check,
    /// Print an embedded page template to stdout.
    Template { r#type: String },
    /// Print the embedded OKF schema document (`SCHEMA.md`) to stdout.
    Schema,
    /// Read a wiki page or manage page properties.
    Page(PageCommand),
    /// Scaffold and manage wiki domains.
    Domain(DomainCommand),
    /// Bundle distribution commands.
    Bundle(bundle::BundleCommand),
    /// Search wiki pages for a query.
    Search {
        query: String,
        r#type: Option<String>,
        tag: Option<String>,
        domain: Option<String>,
    },
    /// List wiki pages with optional field-based filters.
    List { r#type: Option<String>, tag: Option<String>, domain: Option<String> },
    /// Show wiki health overview with optional slice filters.
    Status {
        r#type: Option<String>,
        tag: Option<String>,
        domain: Option<String>,
    },
    /// Check which derived pages have stale sources.
    Verify { domain: Option<String> },
    /// List all tags with page counts.
    Tags { r#type: Option<String>, domain: Option<String> },
    /// List all page types with page counts.
    Types { tag: Option<String>, domain: Option<String> },
    /// List all domains with page counts.
    Domains { r#type: Option<String>, tag: Option<String> },
    /// Record a supersede relationship between two pages.
    Supersede { old: String, new: String, reason: String, note: Option<String> },
    /// Find and manage contradictory claims between wiki pages.
    Contradictions(ContradictionsCommand),
}

/// Build the `zwiki` CLI specification.
#[must_use]
fn build_cli() -> CommandSpec {
    let mut cmds = vec![
        CommandSpec::new("check").about("Run all health and lint checks"),
        CommandSpec::new("template")
            .about("Print an embedded page template to stdout")
            .arg(ArgSpec::required(
                "type",
                "Template type: concept, entity, source, analysis, synthesis",
            )),
        CommandSpec::new("schema").about(
            "Print the embedded OKF schema document (SCHEMA.md) to stdout",
        ),
        build_page_cli(),
        build_domain_cli(),
        bundle::args::bundle_command_spec(),
    ];
    cmds.extend(build_query_and_mutation_cli());
    cmds.push(build_contradictions_cli());
    CommandSpec::new("zwiki")
        .about("ZooKeeper wiki — manage ~/.zoo/wiki/ knowledge from the command line.")
        .options([
            OptSpec::opt(
                "root",
                None,
                "Wiki root directory, tar.gz path, or URL (default: ~/.zoo/wiki/)",
            )
            .global(),
            OptSpec::flag("json", None, "Output as JSON").global(),
        ])
        .subcommands(cmds)
}

/// Build the search, listing, status, verify, aggregate, and supersede commands.
fn build_query_and_mutation_cli() -> [CommandSpec; 8] {
    let opt_type = |help: &'static str| OptSpec::opt("type", None, help);
    let opt_tag = || {
        OptSpec::opt(
            "tag",
            None,
            "Filter by tag (case-insensitive substring match)",
        )
    };
    let opt_domain = || {
        OptSpec::opt(
            "domain",
            None,
            "Filter by top-level domain (e.g. autoresearch, shared)",
        )
    };
    [
        CommandSpec::new("search")
            .about("Search wiki pages for a query")
            .arg(ArgSpec::required("query", "Literal substring to search for"))
            .options([
                opt_type(
                    "Filter by page type (concept, entity, source, analysis, synthesis)",
                ),
                opt_tag(),
                opt_domain(),
            ]),
        CommandSpec::new("list")
            .about("List wiki pages with optional field-based filters")
            .options([
                opt_type("Filter by page type (substring, case-insensitive)"),
                opt_tag(),
                opt_domain(),
            ]),
        CommandSpec::new("status")
            .about("Show wiki health overview with optional slice filters")
            .options([
                opt_type("Slice by page type (substring, case-insensitive)"),
                OptSpec::opt(
                    "tag",
                    None,
                    "Slice by tag (case-insensitive substring match)",
                ),
                OptSpec::opt(
                    "domain",
                    None,
                    "Slice by top-level domain (e.g. autoresearch, shared)",
                ),
            ]),
        CommandSpec::new("verify")
            .about("Check which derived pages have stale sources")
            .option(opt_domain()),
        CommandSpec::new("tags")
            .about("List all tags with page counts")
            .options([
                opt_type("Filter by page type (substring, case-insensitive)"),
                opt_domain(),
            ]),
        CommandSpec::new("types")
            .about("List all page types with page counts")
            .options([opt_tag(), opt_domain()]),
        CommandSpec::new("domains")
            .about("List all domains with page counts")
            .options([
                opt_type("Filter by page type (substring, case-insensitive)"),
                opt_tag(),
            ]),
        CommandSpec::new("supersede")
            .about("Record a supersede relationship between two pages")
            .options([
                OptSpec::opt(
                    "old",
                    None,
                    "Wiki-relative path of the superseded (old) page",
                )
                .required(),
                OptSpec::opt(
                    "new",
                    None,
                    "Wiki-relative path of the superseding (new) page",
                )
                .required(),
                OptSpec::opt(
                    "reason",
                    None,
                    "Reason for the supersede relationship",
                )
                .required(),
                OptSpec::opt(
                    "note",
                    None,
                    "Free-text note recorded in the change log",
                ),
            ]),
    ]
}

/// Build the `zwiki page` command group specification.
fn build_page_cli() -> CommandSpec {
    let opt_note = || {
        OptSpec::opt("note", None, "Free-text note recorded in the change log")
    };
    CommandSpec::new("page")
        .about("Read a wiki page or manage page properties")
        .require_subcommand(true)
        .subcommands([
            CommandSpec::new("show")
                .about(
                    "Display a wiki page (full content, or with --property/--outline/--backlinks)",
                )
                .arg(ArgSpec::required("path", "Wiki-relative page path"))
                .options([
                    OptSpec::opt(
                        "property",
                        None,
                        "Print only a specific frontmatter property",
                    ),
                    OptSpec::flag(
                        "outline",
                        None,
                        "Print heading tree (## headings only)",
                    ),
                    OptSpec::flag(
                        "backlinks",
                        None,
                        "Show backlinks to this page",
                    ),
                ]),
            CommandSpec::new("set")
                .about("Set a frontmatter property on a page")
                .arg(ArgSpec::required("path", "Wiki-relative page path"))
                .arg(ArgSpec::required(
                    "prop",
                    "Property name (e.g. description, resource, tags)",
                ))
                .arg(ArgSpec::optional("value", "Value to set"))
                .option(opt_note()),
            CommandSpec::new("unset")
                .about("Delete a frontmatter property from a page")
                .arg(ArgSpec::required("path", "Wiki-relative page path"))
                .arg(ArgSpec::required("prop", "Property name to delete"))
                .option(opt_note()),
            CommandSpec::new("create")
                .about("Create a new wiki page from template")
                .options([
                    OptSpec::opt(
                        "domain",
                        None,
                        "Domain: an existing wiki subdirectory (required)",
                    )
                    .required(),
                    OptSpec::opt(
                        "type",
                        None,
                        "Page type: concept, entity, source, analysis, synthesis",
                    )
                    .required(),
                    OptSpec::opt("title", None, "Page title").required(),
                    OptSpec::opt(
                        "slug",
                        None,
                        "Custom filename slug (required for non-Latin titles)",
                    ),
                    OptSpec::opt(
                        "source-type",
                        None,
                        "Source sub-type: adr, rfc, notes (required when --type=source)",
                    ),
                    opt_note(),
                ]),
            CommandSpec::new("move")
                .about(
                    "Move / rename a wiki page, updating all references and index entries",
                )
                .arg(ArgSpec::required("old", "Current wiki-relative page path"))
                .arg(ArgSpec::required("new", "New wiki-relative page path"))
                .option(opt_note()),
        ])
}

/// Build the `zwiki domain` command group specification.
fn build_domain_cli() -> CommandSpec {
    CommandSpec::new("domain")
        .about("Scaffold and manage wiki domains")
        .require_subcommand(true)
        .subcommand(
            CommandSpec::new("create")
                .about(
                    "Scaffold a new domain with the standard subdirectories and index.md",
                )
                .arg(ArgSpec::required(
                    "name",
                    "Domain name (kebab-case, e.g. agent-design)",
                ))
                .option(OptSpec::opt(
                    "note",
                    None,
                    "Free-text note recorded in the change log",
                )),
        )
}

/// Build the `zwiki contradictions` command group specification.
fn build_contradictions_cli() -> CommandSpec {
    CommandSpec::new("contradictions")
        .about("Find and manage contradictory claims between wiki pages")
        .require_subcommand(true)
        .subcommands([
            CommandSpec::new("list")
                .about("List known contradictions across all wiki pages"),
            CommandSpec::new("apply")
                .about("Apply/record contradictions from stdin JSON")
                .option(OptSpec::opt(
                    "note",
                    None,
                    "Free-text note recorded in the change log",
                )),
        ])
}

impl ZwikiArgs {
    /// Convert top-level [`Matches`] into typed [`ZwikiArgs`].
    fn from_matches(matches: &Matches) -> Result<Self, ParseError> {
        let root = matches.opt("root").map(str::to_string);
        let json = matches.flag("json");
        let command = match matches.subcommand() {
            None => None,
            Some((name, sub)) => Some(Command::from_matches(name, sub)?),
        };
        Ok(Self { root, json, command })
    }
}

fn require_subcommand<'a>(
    matches: &'a Matches,
    parent: &str,
) -> Result<(&'a str, &'a Matches), ParseError> {
    matches.subcommand().ok_or_else(|| {
        ParseError::new(
            ErrorKind::MissingSubcommand,
            format!("missing required subcommand for '{parent}'"),
        )
    })
}

fn unknown_subcommand(other: &str) -> ParseError {
    ParseError::new(
        ErrorKind::UnknownSubcommand,
        format!("unknown subcommand '{other}'"),
    )
}

impl Command {
    /// Convert a matched subcommand name and [`Matches`] into [`Command`].
    fn from_matches(name: &str, sub: &Matches) -> Result<Self, ParseError> {
        match name {
            "check" => Ok(Self::Check),
            "template" => {
                Ok(Self::Template { r#type: sub.req("type")?.to_string() })
            }
            "schema" => Ok(Self::Schema),
            "page" => Ok(Self::Page(PageCommand::from_matches(sub)?)),
            "domain" => Ok(Self::Domain(DomainCommand::from_matches(sub)?)),
            "bundle" => {
                Ok(Self::Bundle(bundle::BundleCommand::from_matches(sub)?))
            }
            "search" => Ok(Self::Search {
                query: sub.req("query")?.to_string(),
                r#type: sub.opt("type").map(str::to_string),
                tag: sub.opt("tag").map(str::to_string),
                domain: sub.opt("domain").map(str::to_string),
            }),
            "list" => Ok(Self::List {
                r#type: sub.opt("type").map(str::to_string),
                tag: sub.opt("tag").map(str::to_string),
                domain: sub.opt("domain").map(str::to_string),
            }),
            "status" => Ok(Self::Status {
                r#type: sub.opt("type").map(str::to_string),
                tag: sub.opt("tag").map(str::to_string),
                domain: sub.opt("domain").map(str::to_string),
            }),
            "verify" => Ok(Self::Verify {
                domain: sub.opt("domain").map(str::to_string),
            }),
            "tags" => Ok(Self::Tags {
                r#type: sub.opt("type").map(str::to_string),
                domain: sub.opt("domain").map(str::to_string),
            }),
            "types" => Ok(Self::Types {
                tag: sub.opt("tag").map(str::to_string),
                domain: sub.opt("domain").map(str::to_string),
            }),
            "domains" => Ok(Self::Domains {
                r#type: sub.opt("type").map(str::to_string),
                tag: sub.opt("tag").map(str::to_string),
            }),
            "supersede" => Ok(Self::Supersede {
                old: sub.req("old")?.to_string(),
                new: sub.req("new")?.to_string(),
                reason: sub.req("reason")?.to_string(),
                note: sub.opt("note").map(str::to_string),
            }),
            "contradictions" => Ok(Self::Contradictions(
                ContradictionsCommand::from_matches(sub)?,
            )),
            other => Err(unknown_subcommand(other)),
        }
    }
}

impl PageCommand {
    fn from_matches(matches: &Matches) -> Result<Self, ParseError> {
        let (name, sub) = require_subcommand(matches, "page")?;
        match name {
            "show" => Ok(Self::Show(PageShowArgs {
                path: sub.req("path")?.to_string(),
                property: sub.opt("property").map(str::to_string),
                outline: sub.flag("outline"),
                backlinks: sub.flag("backlinks"),
            })),
            "set" => Ok(Self::Set(PageSetArgs {
                path: sub.req("path")?.to_string(),
                prop: sub.req("prop")?.to_string(),
                value: sub.opt("value").map(str::to_string),
                note: sub.opt("note").map(str::to_string),
            })),
            "unset" => Ok(Self::Unset(PageUnsetArgs {
                path: sub.req("path")?.to_string(),
                prop: sub.req("prop")?.to_string(),
                note: sub.opt("note").map(str::to_string),
            })),
            "create" => Ok(Self::Create(PageCreateArgs {
                domain: sub.req("domain")?.to_string(),
                r#type: sub.req("type")?.to_string(),
                title: sub.req("title")?.to_string(),
                slug: sub.opt("slug").map(str::to_string),
                source_type: sub.opt("source-type").map(str::to_string),
                note: sub.opt("note").map(str::to_string),
            })),
            "move" => Ok(Self::Move(PageMoveArgs {
                old: sub.req("old")?.to_string(),
                new: sub.req("new")?.to_string(),
                note: sub.opt("note").map(str::to_string),
            })),
            other => Err(unknown_subcommand(other)),
        }
    }
}

impl DomainCommand {
    fn from_matches(matches: &Matches) -> Result<Self, ParseError> {
        let (name, sub) = require_subcommand(matches, "domain")?;
        match name {
            "create" => Ok(Self::Create(DomainCreateArgs {
                name: sub.req("name")?.to_string(),
                note: sub.opt("note").map(str::to_string),
            })),
            other => Err(unknown_subcommand(other)),
        }
    }
}

impl ContradictionsCommand {
    fn from_matches(matches: &Matches) -> Result<Self, ParseError> {
        let (name, sub) = require_subcommand(matches, "contradictions")?;
        match name {
            "list" => Ok(Self::List),
            "apply" => Ok(Self::Apply(ContradictionsApplyArgs {
                note: sub.opt("note").map(str::to_string),
            })),
            other => Err(unknown_subcommand(other)),
        }
    }
}

fn main() {
    let cli = build_cli();
    let matches = match cli.parse_env() {
        Ok(ParseAction::Parsed(m)) => m,
        Ok(ParseAction::Help(text) | ParseAction::Version(text)) => {
            print_stdout(text);
            return;
        }
        Err(err) => {
            eprintln!("{err}");
            process::exit(2);
        }
    };
    let args = match ZwikiArgs::from_matches(&matches) {
        Ok(a) => a,
        Err(err) => {
            eprintln!("{err}");
            process::exit(2);
        }
    };
    dispatch(&cli, args);
}

fn dispatch(cli: &CommandSpec, args: ZwikiArgs) {
    let use_json = args.json;

    // Write commands must name their target explicitly.  This check runs
    // before root resolution so that omitting `--root` never falls back to
    // the default installation root (and never fails with an unrelated
    // "root not found" error).
    if let Some(cmd) = args.command.as_ref()
        && let Some(desc) = write_command_desc(cmd)
        && args.root.is_none()
    {
        let msg = format!(
            "「{desc}」是写命令，必须用 --root 显式指定写入目标（例如 --root ./wiki/）"
        );
        if use_json {
            let output = serde_json::json!({"status": "error", "error": msg});
            print_json(&output);
        } else {
            eprintln!("错误: {msg}");
        }
        process::exit(1);
    }

    let wiki_root = match resolve_wiki_root(args.root.as_deref(), use_json) {
        Ok(r) => r,
        Err(e) => {
            if use_json {
                let output = serde_json::json!({"status": "error", "error": e});
                print_json(&output);
            } else {
                eprintln!("{e}");
            }
            process::exit(1);
        }
    };

    match args.command {
        None => {
            print_stdout(cli.render_help());
            process::exit(1);
        }
        Some(Command::Check) => {
            dispatch_check(&wiki_root, args.json);
        }
        Some(Command::Template { r#type }) => {
            cmd_template(&r#type, args.json);
        }
        Some(Command::Schema) => {
            cmd_schema(args.json);
        }
        Some(Command::Page(ref page_cmd)) => {
            dispatch_page(&wiki_root, page_cmd, args.json);
        }
        Some(Command::Domain(ref domain_cmd)) => {
            dispatch_domain(&wiki_root, domain_cmd);
        }
        Some(Command::Search { query, r#type, tag, domain }) => {
            cmd_search(
                &wiki_root,
                &query,
                r#type.as_deref(),
                tag.as_deref(),
                domain.as_deref(),
                args.json,
            );
        }
        Some(Command::List { r#type, tag, domain }) => {
            cmd_list(
                &wiki_root,
                r#type.as_deref(),
                tag.as_deref(),
                domain.as_deref(),
                args.json,
            );
        }
        Some(Command::Status { r#type, tag, domain }) => {
            cmd_status(
                &wiki_root,
                r#type.as_deref(),
                tag.as_deref(),
                domain.as_deref(),
                args.json,
            );
        }
        Some(ref cmd) => dispatch_tail(&wiki_root, &args, cmd),
    }
}

/// Exit quietly when `result` reports a closed downstream pipe, otherwise
/// report the write failure on stderr.
fn finish_stdout(result: io::Result<()>) {
    if let Err(e) = result {
        if e.kind() == io::ErrorKind::BrokenPipe {
            process::exit(0);
        }
        eprintln!("错误: 写入标准输出失败: {e}");
        process::exit(1);
    }
}

/// Write `text` to stdout without a trailing newline.
///
/// A closed reader (`Broken pipe`) is a normal end of output for a pager or
/// `head`, so it exits with status 0 instead of panicking the way the
/// standard printing macros do.
pub(crate) fn print_stdout(text: impl std::fmt::Display) {
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    finish_stdout(write!(handle, "{text}").and_then(|()| handle.flush()));
}

/// Write `text` to stdout followed by a newline.
pub(crate) fn print_stdout_line(text: impl std::fmt::Display) {
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    finish_stdout(writeln!(handle, "{text}").and_then(|()| handle.flush()));
}

/// Serialize `value` as pretty-printed JSON and write it to stdout.
pub(crate) fn print_json(value: &serde_json::Value) {
    let text = serde_json::to_string_pretty(value)
        .unwrap_or_else(|_| value.to_string());
    print_stdout_line(text);
}

/// Print an embedded page template to stdout.
fn cmd_template(page_type: &str, json: bool) {
    if let Some(content) = assets::template(page_type) {
        if json {
            let output = serde_json::json!({
                "type": page_type,
                "content": content,
            });
            print_json(&output);
        } else {
            print_stdout(content);
        }
    } else {
        let valid = assets::TEMPLATE_TYPES.join(", ");
        let msg = format!("未知的模板类型: {page_type} — 有效类型: {valid}");
        if json {
            let output = serde_json::json!({"status": "error", "error": msg});
            print_json(&output);
        } else {
            eprintln!("错误: {msg}");
        }
        process::exit(1);
    }
}

/// Print the embedded OKF schema document to stdout.
fn cmd_schema(json: bool) {
    if json {
        let output = serde_json::json!({"content": assets::SCHEMA});
        print_json(&output);
    } else {
        print_stdout(assets::SCHEMA);
    }
}

/// Dispatch the remaining subcommands (Verify through Contradictions).
fn dispatch_tail(wiki_root: &WikiRoot, args: &ZwikiArgs, cmd: &Command) {
    match cmd {
        Command::Verify { domain } => {
            if check_domain_or_print(
                domain.as_deref(),
                wiki_root.path(),
                &wiki::BundleSet::discover(wiki_root.path()),
                args.json,
                "[]",
            ) {
                return;
            }
            verify::cmd_verify(wiki_root.path(), args.json, domain.as_deref());
        }
        Command::Tags { r#type, domain } => {
            cmd_aggregate(
                wiki_root,
                aggregate::AggregateField::Tags,
                r#type.as_deref(),
                None,
                domain.as_deref(),
                args.json,
            );
        }
        Command::Types { tag, domain } => {
            cmd_aggregate(
                wiki_root,
                aggregate::AggregateField::Types,
                None,
                tag.as_deref(),
                domain.as_deref(),
                args.json,
            );
        }
        Command::Domains { r#type, tag } => {
            cmd_aggregate(
                wiki_root,
                aggregate::AggregateField::Domains,
                r#type.as_deref(),
                tag.as_deref(),
                None,
                args.json,
            );
        }
        Command::Supersede { old, new, reason, note } => {
            guard_write(wiki_root, "supersede");
            // Normalize both old and new paths.
            let old_norm = normalize_page_path(wiki_root.path(), old)
                .unwrap_or_else(|e| {
                    eprintln!("{e}");
                    process::exit(1);
                });
            let new_norm = normalize_page_path(wiki_root.path(), new)
                .unwrap_or_else(|e| {
                    eprintln!("{e}");
                    process::exit(1);
                });
            guard_write_page(wiki_root.path(), &old_norm, "supersede");
            guard_write_page(wiki_root.path(), &new_norm, "supersede");
            cmd_supersede(
                wiki_root,
                &old_norm,
                &new_norm,
                reason,
                note.as_deref(),
            );
        }
        Command::Bundle(cmd) => {
            // All bundle subcommands require a lock-based wiki root
            // (installed bundles).  Temporary root (tar.gz/URL) cannot
            // satisfy this — reject early with a targeted message.
            if !wiki_root.is_writable() {
                eprintln!(
                    "错误: 在 tar.gz/URL 形式的 wiki 根上不支持 bundle \
                     子命令。请直接使用「zwiki --root <制品> check」检查临时制品。"
                );
                process::exit(1);
            }
            match cmd {
                bundle::BundleCommand::Install(_)
                | bundle::BundleCommand::Uninstall(_)
                | bundle::BundleCommand::Update(_) => {
                    guard_writable(wiki_root, "bundle 写操作");
                }
                _ => {}
            }
            bundle::dispatch(cmd, args.json, wiki_root.path());
        }
        Command::Contradictions(cmd) => {
            if matches!(cmd, crate::ContradictionsCommand::Apply(_)) {
                guard_write(wiki_root, "contradictions apply");
            }
            contradictions::dispatch(cmd, wiki_root.path(), args.json);
        }
        _ => {
            // Unknown subcommand variant — never panic at runtime.  New
            // variants could be added without updating this catch-all.
            eprintln!("未知子命令");
            process::exit(1);
        }
    }
}

/// Append an automatic change-log entry for a completed mutation.
///
/// A logging failure is reported as a warning because the page write has
/// already succeeded and must not be reported as failed.
pub(crate) fn log_mutation(
    wiki_root: &Path,
    path: &str,
    action: &str,
    note: Option<&str>,
) {
    if let Err(e) = log::add_entry_at(wiki_root, path, action, note) {
        eprintln!("警告: 无法写入变更日志: {e}");
    }
}

/// Move a wiki page, updating references and indexes.
fn cmd_move(
    wiki_root: &WikiRoot,
    old: &str,
    new: &str,
    note: Option<&str>,
    json: bool,
) {
    match r#move::execute_move(wiki_root.path(), old, new) {
        Ok(result) => {
            // Record the move in the wiki log (structured old → new).
            // Log the result's recorded destination (normalized relative
            // path) rather than the raw user-typed argument.
            if let Err(e) = log::add_move_entry_at(
                wiki_root.path(),
                old,
                &result.new_rel,
                note,
            ) {
                eprintln!("警告: 无法写入移动日志: {e}");
            }
            if json {
                let output = serde_json::json!({
                    "moved": result.moved,
                    "updated_refs": result.updated_refs,
                    "updated_indexes": result.updated_indexes,
                    "backlinks_synced": result.backlinks_synced,
                });
                print_json(&output);
            } else {
                crate::print_stdout_line(format!("已移动: {}", result.moved));
                if !result.updated_refs.is_empty() {
                    crate::print_stdout_line(format!(
                        "已更新引用: {} 个页面",
                        result.updated_refs.len()
                    ));
                    for r in &result.updated_refs {
                        crate::print_stdout_line(format!("  {r}"));
                    }
                }
                if !result.updated_indexes.is_empty() {
                    crate::print_stdout_line(format!(
                        "已更新索引: {} 个文件",
                        result.updated_indexes.len()
                    ));
                    for idx in &result.updated_indexes {
                        crate::print_stdout_line(format!("  {idx}"));
                    }
                }
                if result.backlinks_synced > 0 {
                    crate::print_stdout_line(format!(
                        "已同步反向链接: {} 个页面",
                        result.backlinks_synced
                    ));
                }
                crate::print_stdout_line("");
                crate::print_stdout_line("运行 zwiki check 验证引用一致性");
            }
        }
        Err(e) => {
            eprintln!("{e}");
            process::exit(1);
        }
    }
}

/// Record a supersede relationship between two wiki pages.
fn cmd_supersede(
    wiki_root: &WikiRoot,
    old: &str,
    new: &str,
    reason: &str,
    note: Option<&str>,
) {
    supersede::link_supersede_at(old, new, reason, wiki_root.path())
        .unwrap_or_else(|e| {
            eprintln!("{e}");
            process::exit(1);
        });
    log_mutation(wiki_root.path(), old, "edit", note);
    log_mutation(wiki_root.path(), new, "edit", note);
    crate::print_stdout_line(format!("已记录取代关系: {old} ← {new}"));
}

/// Validate `--domain` and emit the error output if invalid.
///
/// Returns `true` when the caller should short-circuit (invalid domain
/// already printed). `json_empty` is the JSON value to print on the
/// error path in JSON mode — `[]` for array-output commands (search,
/// list), `{}` for object-output commands (status).
fn check_domain_or_print(
    domain_filter: Option<&str>,
    wiki_dir: &Path,
    bundles: &wiki::BundleSet,
    json: bool,
    json_empty: &str,
) -> bool {
    if let Some(df) = domain_filter
        && let Err(msg) = wiki::validate_domain(df, wiki_dir, bundles)
    {
        if json {
            eprintln!("{msg}");
            crate::print_stdout_line(json_empty);
        } else {
            crate::print_stdout_line(msg);
        }
        return true;
    }
    false
}

/// Handle `zwiki check` — one report for every root form.
///
/// A local directory is writable when it is a bundle source; the installed
/// store and a directory without `bundle.toml` are read-only.  A temporary
/// root always is: the archive is examined and never written.
fn dispatch_check(root: &WikiRoot, json_mode: bool) {
    match root {
        WikiRoot::Dir(dir) => {
            let read_only = is_read_only_check_root(dir);
            let lock = match bundle::read_lock_at(dir) {
                Ok(lock) => lock,
                Err(message) => process::exit(report_check_error(
                    &message, read_only, json_mode,
                )),
            };
            let issues = if lock.entries.is_empty() {
                Vec::new()
            } else {
                store_root_issues(dir, &lock)
            };
            let code = run_check(dir, read_only, issues, json_mode);
            if code != 0 {
                process::exit(code);
            }
        }
        WikiRoot::Temp(tmp) => {
            if let Err(message) = check_temp_root(tmp.path(), json_mode) {
                process::exit(report_check_error(&message, true, json_mode));
            }
            let code = run_check(tmp.path(), true, Vec::new(), json_mode);
            if code != 0 {
                process::exit(code);
            }
        }
    }
}

/// Validate the manifest and the layout of a temporary root.
///
/// # Errors
///
/// Fails when the root holds no manifest, holds an invalid one, or misses
/// the bundle layout, so no bundle is left to check.
fn check_temp_root(root: &Path, json_mode: bool) -> Result<(), String> {
    let manifest_path = root.join("bundle.toml");
    if !manifest_path.exists() {
        return Err(String::from("在 wiki 根中未找到 bundle.toml"));
    }
    bundle::read_manifest(&manifest_path, json_mode)?;
    bundle::check_bundle_structure(root, json_mode)
}

/// The store-root checks: the root index must name every installed bundle,
/// and every installed bundle must be present.
///
/// A broken root index or a missing bundle is a content issue of the root,
/// not a failure of the run.
fn store_root_issues(
    root: &Path,
    lock: &bundle::ZwikiLock,
) -> Vec<report::ReportIssue> {
    let mut issues: Vec<report::ReportIssue> = Vec::new();
    if let Err(message) = bundle::check_root_index(root, lock) {
        issues.push(report::ReportIssue {
            rule: report::rules::Rule::RootIndex,
            path: String::from("index.md"),
            message,
            details: serde_json::json!({"index": "index.md"}),
        });
    }
    issues.extend(
        lock.entries
            .iter()
            .filter_map(|entry| missing_bundle_issue(root, entry)),
    );
    issues
}

/// The issue of one installed bundle whose directory is missing.
fn missing_bundle_issue(
    root: &Path,
    entry: &bundle::ZwikiLockEntry,
) -> Option<report::ReportIssue> {
    if root.join(&entry.target).exists() {
        return None;
    }
    Some(report::ReportIssue {
        rule: report::rules::Rule::BundleMissing,
        path: entry.target.clone(),
        message: String::from("已安装的 bundle 目录缺失"),
        details: serde_json::json!({
            "name": entry.name,
            "target": entry.target,
        }),
    })
}

/// Check one root and print its report.
///
/// A writable root applies the automatic writes, then judges the stored
/// pages.  A write that fails keeps the changes it stored, and the run
/// judges the pages as they are on disk.
/// A read-only root writes nothing: it reports the same
/// normalization as unapplied changes and judges the state a write would
/// store, including the index content a write would generate.
fn run_check(
    root: &Path,
    read_only: bool,
    mut issues: Vec<report::ReportIssue>,
    json_mode: bool,
) -> i32 {
    let mut set = wiki::PageSet::load(root);
    let mut changes: Vec<report::Change> = Vec::new();
    let mut indexes: HashMap<String, String> = HashMap::new();
    let mut error: Option<String> = None;

    if read_only {
        eprintln!("只读根，已跳过派生元数据同步");
        let pending = index::pending_updates(root, json_mode);
        changes.extend(pending.iter().map(|update| report::Change {
            path: update.path.clone(),
            kind: ChangeKind::Index,
        }));
        indexes = pending.into_iter().map(|u| (u.path, u.content)).collect();
        match pending_page_writes(root, &set, false, json_mode) {
            Ok(writes) => {
                changes.extend(writes.iter().flat_map(PageWrite::changes));
                set.apply_documents(
                    writes.into_iter().map(|w| (w.rel, w.document)),
                );
            }
            Err(message) => error = Some(message),
        }
    } else {
        match apply_check_writes(root, &set, json_mode) {
            Ok((applied, reloaded)) => {
                changes = applied;
                set = reloaded;
            }
            Err(failure) => {
                changes = failure.changes;
                error = Some(failure.message);
                // A partial write leaves the pages on disk as they are.
                set = wiki::PageSet::load(root);
            }
        }
    }

    let pages = set.pages().len() + set.errors().len();
    match run_health_lint_with_indexes(root, &set, &indexes) {
        Ok((health, lint, _, _)) => {
            issues.extend(report::rules::from_health_lint(&health, &lint));
            match report::rules::from_source_relations(root, &set) {
                Ok(source_issues) => issues.extend(source_issues),
                Err(message) => error = error.or(Some(message)),
            }
        }
        Err(message) => error = error.or(Some(message)),
    }

    let report = report::Report::new(read_only, pages, changes, issues, error);
    print_report(&report, json_mode);
    report.exit_code()
}

/// Print one `check` report: a single JSON document or the text layout.
///
/// The failure that stopped the run also goes to stderr, so a shell that
/// reads only the error stream still sees it.
fn print_report(report: &report::Report, json_mode: bool) {
    if json_mode {
        print_json(&report.to_json());
    } else {
        crate::print_stdout_line(report::text::render(report));
    }
    if let Some(message) = &report.error {
        eprintln!("{message}");
    }
}

/// Print the report of a run that stopped before it examined any page.
fn report_check_error(error: &str, read_only: bool, json_mode: bool) -> i32 {
    let report = report::Report::new(
        read_only,
        0,
        Vec::new(),
        Vec::new(),
        Some(error.to_string()),
    );
    print_report(&report, json_mode);
    report.exit_code()
}

/// One page an automatic `check` write updates.
struct PageWrite {
    /// Path relative to the checked root.
    rel: String,
    /// The page document the write stores.
    document: PageDocument,
    /// Updates the write applies, in application order.
    kinds: Vec<ChangeKind>,
}

impl PageWrite {
    /// The report entries of this write, one per update.
    fn changes(&self) -> impl Iterator<Item = report::Change> + '_ {
        self.kinds
            .iter()
            .map(|kind| report::Change { path: self.rel.clone(), kind: *kind })
    }
}

/// A `check` write that stopped before it stored every update.
#[derive(Debug)]
struct CheckWriteError {
    /// Updates the run stored before the failure.
    changes: Vec<report::Change>,
    /// Failure that stopped the write.
    message: String,
}

impl std::fmt::Display for CheckWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CheckWriteError {}

/// Apply the automatic writes a writable bundle source accepts, then reload
/// the pages.
///
/// The writes are the generated indexes, the `## Backlinks` region, and the
/// stored page layout.  `timestamp` is never written: only an agent edit may
/// refresh it.  Every update of one page is merged into one render, so a
/// page never overwrites its own earlier write.
///
/// Returns the applied changes and the pages as stored afterwards.
///
/// # Errors
///
/// Fails when a page cannot be read, parsed, rendered, or written.  The
/// error keeps the changes the run stored before the failure.
fn apply_check_writes(
    dir: &Path,
    set: &wiki::PageSet,
    suppress_eprint: bool,
) -> Result<(Vec<report::Change>, wiki::PageSet), CheckWriteError> {
    let mut changes: Vec<report::Change> =
        index::regenerate_all_indexes(dir, suppress_eprint)
            .into_iter()
            .map(|path| report::Change { path, kind: ChangeKind::Index })
            .collect();
    let writes = match pending_page_writes(dir, set, true, suppress_eprint) {
        Ok(writes) => writes,
        Err(message) => return Err(CheckWriteError { changes, message }),
    };
    for write in &writes {
        if let Err(e) =
            document_io::store(&dir.join(&write.rel), &write.document)
        {
            let message = format!("{}: {e}", write.rel);
            return Err(CheckWriteError { changes, message });
        }
        changes.extend(write.changes());
    }
    Ok((changes, wiki::PageSet::load(dir)))
}

/// Compute the normalization an automatic `check` write applies to the pages
/// of `root`, without writing them.
///
/// The updates are the `## Backlinks` region and the stored page layout.  A
/// page inside an installed bundle layer is never rewritten, so
/// `skip_bundle_pages` leaves it out of a writable root; a read-only root
/// writes nothing and keeps every page in the candidate state.
///
/// Returns one entry per page whose stored form would change, each carrying
/// the document the write stores.
///
/// # Errors
///
/// Fails when a page cannot be read or parsed, so the caller reports the
/// failure instead of a partial state.
fn pending_page_writes(
    root: &Path,
    set: &wiki::PageSet,
    skip_bundle_pages: bool,
    suppress_eprint: bool,
) -> Result<Vec<PageWrite>, String> {
    let all_pages = set.require_all()?;
    if all_pages.is_empty() {
        return Ok(Vec::new());
    }

    let candidates: Vec<wiki::Page> = all_pages
        .iter()
        .filter(|page| {
            !skip_bundle_pages
                || wiki::bundle_on_path(root, &page.rel).is_none()
        })
        .cloned()
        .collect();
    if skip_bundle_pages
        && candidates.len() < all_pages.len()
        && !suppress_eprint
    {
        eprintln!(
            "已跳过 {} 个只读 bundle 页面",
            all_pages.len() - candidates.len()
        );
    }

    // Page identity comes from the bundle manifests; without them no
    // reference has a target.
    let catalog = catalog::Catalog::new(root, set)?;

    // The reverse index is built from all pages so that bundle pages
    // contribute their outbound links, but only candidate pages are
    // normalized.  It also feeds the supersede detection of the freshness
    // verdict.
    let bl_index = backlinks::build_reverse_index(&catalog, all_pages);
    let titles = backlinks::title_map(all_pages);
    let backlinks_by_rel: HashMap<String, Option<String>> =
        backlinks::pending_backlinks(&bl_index, &titles, &candidates, &catalog)
            .into_iter()
            .map(|(page, content)| (page.rel.clone(), content))
            .collect();

    let mut writes: Vec<PageWrite> = Vec::new();
    for page in &candidates {
        let backlinks = backlinks_by_rel.get(&page.rel);
        if backlinks.is_none() && !layout_differs(page)? {
            continue;
        }

        let mut document = page.document.clone();
        let mut kinds: Vec<ChangeKind> = Vec::new();
        if let Some(content) = backlinks {
            document.body.set_backlinks(content.clone());
            kinds.push(ChangeKind::Backlinks);
        }
        if layout_differs(page)? {
            kinds.push(ChangeKind::Format);
        }
        writes.push(PageWrite { rel: page.rel.clone(), document, kinds });
    }

    Ok(writes)
}

/// Whether the stored page text differs from what the document model writes.
///
/// A page a write normalizes also carries that difference.
///
/// # Errors
///
/// Fails when the stored page cannot be read or the document rendered.
fn layout_differs(page: &wiki::Page) -> Result<bool, String> {
    let rendered =
        page.document.render().map_err(|e| format!("{}: {e}", page.rel))?;
    let stored = std::fs::read_to_string(&page.path)
        .map_err(|e| format!("{}: {e}", page.rel))?;
    Ok(rendered != stored)
}

/// Run health + lint checks against `root`, return structured results
/// and issue counts. Does NOT print, sync backlinks, write reports, or
/// exit. Pure detection only.
///
/// # Errors
///
/// Fails when the pages carry no bundle identity, so the lint rules cannot
/// resolve their references.
pub(crate) fn run_health_lint_at(
    root: &Path,
) -> Result<(display::CheckResults, display::LintResults, usize, usize), String>
{
    run_health_lint(root, &wiki::PageSet::load(root))
}

/// Run health and lint checks on one page snapshot.
///
/// # Errors
///
/// Fails when the pages carry no bundle identity, so the lint rules cannot
/// resolve their references.
pub(crate) fn run_health_lint(
    root: &Path,
    set: &wiki::PageSet,
) -> Result<(display::CheckResults, display::LintResults, usize, usize), String>
{
    run_health_lint_with_indexes(root, set, &HashMap::new())
}

/// Run health and lint checks on one snapshot, judging `indexes` content in
/// place of the index files on disk.
///
/// # Errors
///
/// Fails when the pages carry no bundle identity, so the lint rules cannot
/// resolve their references.
fn run_health_lint_with_indexes(
    root: &Path,
    set: &wiki::PageSet,
    indexes: &HashMap<String, String>,
) -> Result<(display::CheckResults, display::LintResults, usize, usize), String>
{
    let health_results = health::run_all(root, set, indexes)?;
    let lint_results = lint::run_all(root, set)?;
    let health_issues = display::count_health_issues(&health_results);
    let lint_issues = display::count_lint_issues(&lint_results);
    Ok((health_results, lint_results, health_issues, lint_issues))
}

/// Build the JSON representation of health + lint results (without the
/// outer wrapper).  `bundle install` and `bundle update` show a candidate
/// bundle with it.
pub(crate) fn format_health_lint_json(
    health: &display::CheckResults,
    lint: &display::LintResults,
) -> serde_json::Value {
    let fmt_issues = |issues: &[display::Issue]| -> Vec<serde_json::Value> {
        issues
            .iter()
            .map(|i| {
                serde_json::json!({"page": i.page, "category": i.category, "details": i.details})
            })
            .collect()
    };

    serde_json::json!({
        "health": {
            "total_pages": health.total_pages,
            "empty_files": fmt_issues(&health.empty_files),
            "index_sync": {
                "on_disk_not_in_index": health.index_sync.on_disk_not_in_index,
                "in_index_not_on_disk": health.index_sync.in_index_not_on_disk,
            },
            "log_coverage": fmt_issues(&health.log_coverage),
            "frontmatter": fmt_issues(&health.frontmatter),
            "system_file_links": fmt_issues(&health.system_file_links),
            "source_field": fmt_issues(&health.source_field),
            "missing_inline_links": fmt_issues(&health.missing_inline_links),
            "duplicate_inline_links": fmt_issues(&health.duplicate_inline_links),
        },
        "lint": {
            "broken_links": fmt_issues(&lint.broken_links),
            "orphan_pages": fmt_issues(&lint.orphan_pages),
            "sparse_pages": fmt_issues(&lint.sparse_pages),
            "cascade_stale": fmt_issues(&lint.cascade_stale),
        },
    })
}

/// Dispatch all `page` subcommands — show, set, unset, create, move.
fn dispatch_page(wiki_root: &WikiRoot, cmd: &PageCommand, json: bool) {
    match cmd {
        PageCommand::Show(args) => {
            let normalized = normalize_page_path(wiki_root.path(), &args.path)
                .unwrap_or_else(|e| {
                    eprintln!("{e}");
                    process::exit(1);
                });
            cmd_page_show(
                wiki_root,
                &normalized,
                args.property.as_deref(),
                args.outline,
                args.backlinks,
                json,
            );
        }
        PageCommand::Set(args) => {
            guard_write(wiki_root, "page set");
            let normalized = normalize_page_path(wiki_root.path(), &args.path)
                .unwrap_or_else(|e| {
                    eprintln!("{e}");
                    process::exit(1);
                });
            guard_write_page(wiki_root.path(), &normalized, "page set");
            cmd_page_set(
                wiki_root,
                &normalized,
                &args.prop,
                args.value.as_deref(),
                args.note.as_deref(),
            );
        }
        PageCommand::Unset(args) => {
            guard_write(wiki_root, "page unset");
            let normalized = normalize_page_path(wiki_root.path(), &args.path)
                .unwrap_or_else(|e| {
                    eprintln!("{e}");
                    process::exit(1);
                });
            guard_write_page(wiki_root.path(), &normalized, "page unset");
            cmd_page_unset(
                wiki_root,
                &normalized,
                &args.prop,
                args.note.as_deref(),
            );
        }
        PageCommand::Create(args) => {
            guard_write(wiki_root, "page create");
            // The target page is always created inside `<domain>/`, so
            // guarding the domain directory covers the write target.
            guard_write_page(wiki_root.path(), &args.domain, "page create");
            cmd_create(
                wiki_root,
                &args.domain,
                &args.r#type,
                &args.title,
                args.slug.as_deref(),
                args.source_type.as_deref(),
                args.note.as_deref(),
            );
        }
        PageCommand::Move(args) => {
            guard_write(wiki_root, "page move");
            // Normalize only the old path (new path doesn't exist yet).
            let old_norm = normalize_page_path(wiki_root.path(), &args.old)
                .unwrap_or_else(|e| {
                    eprintln!("{e}");
                    process::exit(1);
                });
            guard_write_page(wiki_root.path(), &old_norm, "page move");
            guard_write_page(wiki_root.path(), &args.new, "page move");
            cmd_move(
                wiki_root,
                &old_norm,
                &args.new,
                args.note.as_deref(),
                json,
            );
        }
    }
}

/// Dispatch `domain` subcommands — currently only `domain create`.
fn dispatch_domain(wiki_root: &WikiRoot, cmd: &DomainCommand) {
    match cmd {
        DomainCommand::Create(args) => {
            guard_write(wiki_root, "domain create");
            match page::create_domain_at(wiki_root.path(), &args.name) {
                Ok(path) => {
                    let rel = path
                        .strip_prefix(wiki_root.path())
                        .unwrap_or(path.as_path());
                    log_mutation(
                        wiki_root.path(),
                        &rel.to_string_lossy(),
                        "create",
                        args.note.as_deref(),
                    );
                    crate::print_stdout_line(format!(
                        "已创建领域: {}",
                        path.display()
                    ));
                }
                Err(e) => {
                    eprintln!("{e}");
                    process::exit(1);
                }
            }
        }
    }
}

/// Read a page title for display, failing the command on a read error.
fn page_title(rel: &str, root: &Path) -> String {
    backlinks::page_title_from_rel(rel, root).unwrap_or_else(|e| {
        eprintln!("{e}");
        process::exit(1);
    })
}

/// Show a page: read full content, or project property/outline/backlinks.
fn cmd_page_show(
    wiki_root: &WikiRoot,
    path: &str,
    property: Option<&str>,
    outline: bool,
    backlinks: bool,
    json: bool,
) {
    if backlinks {
        let root = wiki_root.path();
        let set = wiki::PageSet::load(root);
        let pages = set.require_all().unwrap_or_else(|e| {
            eprintln!("{e}");
            process::exit(1);
        });
        let catalog = catalog::Catalog::new(root, &set).unwrap_or_else(|e| {
            eprintln!("{e}");
            process::exit(1);
        });
        let sources = catalog.id_of(path).map_or_else(Vec::new, |target| {
            backlinks::build_backlinks_for(target, &catalog, pages)
        });

        if json {
            let total = pages.len();
            let with_bl = usize::from(!sources.is_empty());
            let mut map = serde_json::Map::new();
            if !sources.is_empty() {
                let list: Vec<_> = sources
                    .iter()
                    .map(|s| {
                        serde_json::json!({"path": s, "title": page_title(s, root)})
                    })
                    .collect();
                map.insert(
                    path.to_string(),
                    serde_json::json!({"title": page_title(path, root), "sources": list}),
                );
            }
            let out = serde_json::json!({"total_pages": total, "pages_with_backlinks": with_bl, "backlinks": map});
            print_json(&out);
        } else {
            // Compact single-page view — not the full-wiki report frame.
            let title = page_title(path, root);
            crate::print_stdout_line(format!(
                "## 反向链接 — {title}（{}）\n",
                sources.len()
            ));
            if sources.is_empty() {
                crate::print_stdout_line("无页面引用此页。");
            } else {
                for s in &sources {
                    let title = page_title(s, root);
                    crate::print_stdout_line(format!("- [{title}]({s})"));
                }
            }
        }
        return;
    }

    let full = wiki_root.path().join(path);
    if let Some(prop) = property {
        match property::get(&full, prop) {
            Ok(Some(v)) => crate::print_stdout_line(v),
            Ok(None) => {
                eprintln!("属性未找到: {prop}");
                process::exit(1);
            }
            Err(e) => {
                eprintln!("{e}");
                process::exit(1);
            }
        }
    } else if outline {
        match page::read_outline(&full) {
            Ok(headings) => crate::print_stdout_line(headings),
            Err(e) => {
                eprintln!("{e}");
                process::exit(1);
            }
        }
    } else {
        match page::read_full(&full) {
            Ok(c) => print_stdout(c),
            Err(e) => {
                eprintln!("{e}");
                process::exit(1);
            }
        }
    }
}

/// Set a frontmatter property on a page.
fn cmd_page_set(
    wiki_root: &WikiRoot,
    path: &str,
    prop: &str,
    value: Option<&str>,
    note: Option<&str>,
) {
    let full = wiki_root.path().join(path);
    let Some(val) = value else {
        eprintln!("需要设置值");
        process::exit(1);
    };
    property::set(&full, prop, val).unwrap_or_else(|e| {
        eprintln!("{e}");
        process::exit(1);
    });
    log_mutation(wiki_root.path(), path, "edit", note);
}

/// Unset (delete) a frontmatter property from a page.
fn cmd_page_unset(
    wiki_root: &WikiRoot,
    path: &str,
    prop: &str,
    note: Option<&str>,
) {
    let full = wiki_root.path().join(path);
    property::delete(&full, prop).unwrap_or_else(|e| {
        eprintln!("{e}");
        process::exit(1);
    });
    log_mutation(wiki_root.path(), path, "edit", note);
}

fn cmd_create(
    wiki_root: &WikiRoot,
    domain: &str,
    r#type: &str,
    title: &str,
    slug: Option<&str>,
    source_type: Option<&str>,
    note: Option<&str>,
) {
    match page::create_page_at(
        wiki_root.path(),
        domain,
        r#type,
        title,
        slug,
        source_type,
    ) {
        Ok(p) => {
            let rel = p.strip_prefix(wiki_root.path()).unwrap_or(p.as_path());
            log_mutation(
                wiki_root.path(),
                &rel.to_string_lossy(),
                "create",
                note,
            );
            crate::print_stdout_line(format!("已创建页面: {}", p.display()));
        }
        Err(e) => {
            eprintln!("{e}");
            process::exit(1);
        }
    }
}

fn cmd_search(
    wiki_root: &WikiRoot,
    query: &str,
    type_filter: Option<&str>,
    tag_filter: Option<&str>,
    domain_filter: Option<&str>,
    json: bool,
) {
    let wiki_dir = wiki_root.path().to_path_buf();
    let engine = search::SearchEngine::new(wiki_dir.clone());

    if check_domain_or_print(
        domain_filter,
        &wiki_dir,
        &wiki::BundleSet::discover(&wiki_dir),
        json,
        "[]",
    ) {
        return;
    }

    let results = engine
        .search(query, type_filter, tag_filter, domain_filter)
        .unwrap_or_else(|e| {
            eprintln!("{e}");
            process::exit(1);
        });

    if json {
        crate::print_stdout_line(search::format_results_json(&results));
    } else {
        print_stdout_line(search::format_results(&results));
    }
}

fn cmd_list(
    wiki_root: &WikiRoot,
    type_filter: Option<&str>,
    tag_filter: Option<&str>,
    domain_filter: Option<&str>,
    json: bool,
) {
    let wiki_dir = wiki_root.path().to_path_buf();
    let bundles = wiki::BundleSet::discover(&wiki_dir);

    if check_domain_or_print(domain_filter, &wiki_dir, &bundles, json, "[]") {
        return;
    }

    let entries = list::list_pages(
        &wiki_dir,
        type_filter,
        tag_filter,
        domain_filter,
        &bundles,
    )
    .unwrap_or_else(|e| {
        eprintln!("{e}");
        process::exit(1);
    });

    if json {
        crate::print_stdout_line(list::format_list_json(&entries));
    } else {
        print_stdout_line(list::format_list(&entries));
    }
}

fn cmd_status(
    wiki_root: &WikiRoot,
    type_filter: Option<&str>,
    tag_filter: Option<&str>,
    domain_filter: Option<&str>,
    json: bool,
) {
    let wiki_dir = wiki_root.path().to_path_buf();
    let bundles = wiki::BundleSet::discover(&wiki_dir);

    if check_domain_or_print(domain_filter, &wiki_dir, &bundles, json, "{}") {
        return;
    }

    let report = status::compute_status(
        &wiki_dir,
        type_filter,
        tag_filter,
        domain_filter,
        &bundles,
    )
    .unwrap_or_else(|e| {
        eprintln!("{e}");
        process::exit(1);
    });

    if json {
        crate::print_stdout_line(status::format_status_json(&report));
    } else {
        print_stdout_line(status::format_status(
            &report,
            type_filter,
            tag_filter,
            domain_filter,
        ));
    }
}

// ---------------------------------------------------------------------------
// Tags / Types / Domains — shared aggregate handler
// ---------------------------------------------------------------------------

fn cmd_aggregate(
    wiki_root: &WikiRoot,
    field: aggregate::AggregateField,
    type_filter: Option<&str>,
    tag_filter: Option<&str>,
    domain_filter: Option<&str>,
    json: bool,
) {
    let wiki_dir = wiki_root.path().to_path_buf();
    let bundles = wiki::BundleSet::discover(&wiki_dir);

    if check_domain_or_print(domain_filter, &wiki_dir, &bundles, json, "[]") {
        return;
    }

    let counts = aggregate::aggregate_field(
        &wiki_dir,
        field,
        type_filter,
        tag_filter,
        domain_filter,
        &bundles,
    )
    .unwrap_or_else(|e| {
        eprintln!("{e}");
        process::exit(1);
    });

    if json {
        crate::print_stdout_line(aggregate::format_aggregate_json(&counts));
    } else {
        print_stdout_line(aggregate::format_aggregate_human(&counts, field));
    }
}

#[cfg(test)]
impl ZwikiArgs {
    /// Parse a `["zwiki", ...]` argument list in tests using `zutil::cli`.
    fn try_parse_from<I, S>(args: I) -> Result<Self, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut iter = args.into_iter();
        let first = iter.next();
        let rest: Vec<String> = match first {
            Some(ref s) if s.as_ref() == "zwiki" => {
                iter.map(|a| a.as_ref().to_string()).collect()
            }
            Some(s) => std::iter::once(s.as_ref().to_string())
                .chain(iter.map(|a| a.as_ref().to_string()))
                .collect(),
            None => Vec::new(),
        };
        match build_cli().parse(rest).map_err(|e| e.to_string())? {
            ParseAction::Parsed(m) => {
                Self::from_matches(&m).map_err(|e| e.to_string())
            }
            ParseAction::Help(h) | ParseAction::Version(h) => Err(h),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::testutil::temp_dir;
    use ztest::TestResult;

    #[test]
    fn test_cli_spec_covers_all_26_leaves_and_exit_semantics() -> TestResult {
        // Count all leaf commands recursively: expect 11 + 5 + 1 + 7 + 2 = 26.
        fn count_leaves(cmd: &CommandSpec) -> usize {
            if cmd.subcommands.is_empty() {
                1
            } else {
                cmd.subcommands.iter().map(count_leaves).sum()
            }
        }
        let cli = build_cli();
        assert_eq!(count_leaves(&cli), 26);

        // --help and -h return Help action.
        assert!(matches!(cli.parse(["--help"])?, ParseAction::Help(_)));
        assert!(matches!(cli.parse(["-h"])?, ParseAction::Help(_)));

        // Empty args parse with no subcommand (caller prints help & exit(1)).
        let ParseAction::Parsed(empty) = cli.parse::<[&str; 0], &str>([])?
        else {
            return Err("expected Parsed for empty args".into());
        };
        assert!(empty.subcommand().is_none());

        // Unknown subcommand / missing required subcommand return Err.
        assert_eq!(
            cli.parse(["bogus"]).err().ok_or("expected error")?.kind(),
            ErrorKind::UnknownSubcommand
        );
        assert_eq!(
            cli.parse(["page"]).err().ok_or("expected error")?.kind(),
            ErrorKind::MissingSubcommand
        );

        // Positional-independent global --root and --json with nested move.
        let ParseAction::Parsed(m_move) = cli.parse([
            "page", "move", "a.md", "b.md", "--root", "/w", "--json",
        ])?
        else {
            return Err("expected Parsed".into());
        };
        let args_move = ZwikiArgs::from_matches(&m_move)?;
        assert_eq!(args_move.root.as_deref(), Some("/w"));
        assert!(args_move.json);
        assert!(matches!(
            args_move.command,
            Some(Command::Page(PageCommand::Move(_)))
        ));

        // Optional value in `page set`.
        let args_set_no_val = ZwikiArgs::try_parse_from([
            "zwiki", "page", "set", "a.md", "status",
        ])?;
        assert!(matches!(
            args_set_no_val.command,
            Some(Command::Page(PageCommand::Set(PageSetArgs {
                value: None,
                ..
            })))
        ));

        // `template`, `domain create`, `contradictions list/apply`.
        assert!(matches!(
            ZwikiArgs::try_parse_from(["zwiki", "template", "concept"])?
                .command,
            Some(Command::Template { .. })
        ));
        assert!(matches!(
            ZwikiArgs::try_parse_from(["zwiki", "domain", "create", "d"])?
                .command,
            Some(Command::Domain(DomainCommand::Create(_)))
        ));
        assert!(matches!(
            ZwikiArgs::try_parse_from(["zwiki", "contradictions", "list"])?
                .command,
            Some(Command::Contradictions(ContradictionsCommand::List))
        ));
        assert!(matches!(
            ZwikiArgs::try_parse_from([
                "zwiki",
                "contradictions",
                "apply",
                "--note",
                "n",
            ])?
            .command,
            Some(Command::Contradictions(ContradictionsCommand::Apply(_)))
        ));
        Ok(())
    }

    #[test]
    fn test_help_exits_ok() {
        let result = ZwikiArgs::try_parse_from(["zwiki", "--help"]);
        assert!(result.is_err());
    }

    #[test]
    fn test_no_subcommand_shows_help() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki"])?;
        assert!(args.command.is_none());
        Ok(())
    }

    #[test]
    fn test_check_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "check"])?;
        assert!(matches!(args.command, Some(Command::Check)));
        Ok(())
    }

    #[test]
    fn test_check_requires_no_args() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "check"])?;
        assert!(matches!(args.command, Some(Command::Check)));
        Ok(())
    }

    #[test]
    fn test_check_with_root_before() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "--root", "./wiki", "check"])?;
        assert_eq!(args.root, Some("./wiki".to_string()));
        assert!(matches!(args.command, Some(Command::Check)));
        Ok(())
    }

    #[test]
    fn test_check_with_root_after() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "check", "--root", "./wiki"])?;
        assert_eq!(args.root, Some("./wiki".to_string()));
        assert!(matches!(args.command, Some(Command::Check)));
        Ok(())
    }

    #[test]
    fn test_write_command_desc_classifies_commands() -> TestResult {
        let cases: &[(&[&str], bool)] = &[
            (&["zwiki", "check"], false),
            (&["zwiki", "page", "show", "a.md"], false),
            (&["zwiki", "page", "set", "a.md", "status", "draft"], true),
            (&["zwiki", "page", "unset", "a.md", "status"], true),
            (
                &[
                    "zwiki", "page", "create", "--domain", "d", "--type",
                    "concept", "--title", "T",
                ],
                true,
            ),
            (&["zwiki", "page", "move", "a.md", "b.md"], true),
            (
                &[
                    "zwiki",
                    "supersede",
                    "--old",
                    "a.md",
                    "--new",
                    "b.md",
                    "--reason",
                    "r",
                ],
                true,
            ),
            (&["zwiki", "domain", "create", "d"], true),
            (&["zwiki", "contradictions", "apply"], true),
            (&["zwiki", "contradictions", "list"], false),
            (&["zwiki", "bundle", "list"], false),
        ];
        for (argv, expect_write) in cases {
            let args = ZwikiArgs::try_parse_from(*argv)?;
            let is_write =
                args.command.as_ref().and_then(write_command_desc).is_some();
            assert_eq!(is_write, *expect_write, "argv: {argv:?}");
        }
        Ok(())
    }

    #[test]
    fn test_bundle_path_helpers() -> TestResult {
        let base = temp_dir("bundle_helpers")?;
        let store = base.join("store");
        let bundle_root = store.join("myteam");
        std::fs::create_dir_all(&bundle_root)?;
        std::fs::write(bundle_root.join("bundle.toml"), ".")?;
        std::fs::write(store.join("zwiki.lock"), "")?;

        let nested = bundle_root.join("concepts");
        std::fs::create_dir_all(&nested)?;
        assert_eq!(wiki::installed_bundle(&nested), Some("myteam".to_string()));
        assert_eq!(
            wiki::installed_bundle(&bundle_root),
            Some("myteam".to_string())
        );
        assert_eq!(wiki::installed_bundle(&store), None);
        let source = base.join("source");
        std::fs::create_dir_all(&source)?;
        std::fs::write(source.join("bundle.toml"), ".")?;
        assert_eq!(wiki::installed_bundle(&source), None);

        assert_eq!(
            wiki::bundle_on_path(&store, "myteam/concepts/page.md"),
            Some("myteam".to_string())
        );
        assert_eq!(
            wiki::bundle_on_path(&store, "myteam/readme.md"),
            Some("myteam".to_string())
        );
        assert_eq!(wiki::bundle_on_path(&source, "concepts/page.md"), None);
        Ok(())
    }

    #[test]
    fn test_log_subcommand_removed() {
        let result = ZwikiArgs::try_parse_from([
            "zwiki",
            "log",
            "--path",
            "concepts/foo.md",
            "--action",
            "create",
        ]);
        assert!(result.is_err(), "log is not a recognized command");
    }

    // -------------------------------------------------------------------
    // Page subcommand — show
    // -------------------------------------------------------------------

    #[test]
    fn test_page_show_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "show",
            "concepts/npc.md",
        ])?;
        let Some(Command::Page(PageCommand::Show(ref s))) = args.command else {
            return Err("expected Page::Show".into());
        };
        assert_eq!(s.path, "concepts/npc.md");
        assert!(!s.outline);
        assert!(!s.backlinks);
        assert!(s.property.is_none());
        Ok(())
    }

    #[test]
    fn test_page_show_with_property_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "show",
            "concepts/npc.md",
            "--property",
            "status",
        ])?;
        let Some(Command::Page(PageCommand::Show(ref s))) = args.command else {
            return Err("expected Page::Show".into());
        };
        assert_eq!(s.property, Some("status".to_string()));
        Ok(())
    }

    #[test]
    fn test_page_show_with_outline_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "show",
            "concepts/npc.md",
            "--outline",
        ])?;
        let Some(Command::Page(PageCommand::Show(ref s))) = args.command else {
            return Err("expected Page::Show with outline".into());
        };
        assert!(s.outline);
        Ok(())
    }

    #[test]
    fn test_page_show_with_backlinks_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "show",
            "concepts/npc.md",
            "--backlinks",
        ])?;
        let Some(Command::Page(PageCommand::Show(ref s))) = args.command else {
            return Err("expected Page::Show with backlinks".into());
        };
        assert!(s.backlinks);
        Ok(())
    }

    #[test]
    fn test_page_show_with_root_before() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "--root",
            "./wiki",
            "page",
            "show",
            "concepts/npc.md",
        ])?;
        assert_eq!(args.root, Some("./wiki".to_string()));
        let Some(Command::Page(PageCommand::Show(ref s))) = args.command else {
            return Err("expected Page::Show".into());
        };
        assert_eq!(s.path, "concepts/npc.md");
        Ok(())
    }

    // -------------------------------------------------------------------
    // Page subcommand — set
    // -------------------------------------------------------------------

    #[test]
    fn test_page_set_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "set",
            "concepts/npc.md",
            "description",
            "new summary",
        ])?;
        let Some(Command::Page(PageCommand::Set(ref a))) = args.command else {
            return Err("expected Page::Set".into());
        };
        assert_eq!(a.path, "concepts/npc.md");
        assert_eq!(a.prop, "description");
        assert_eq!(a.value, Some("new summary".to_string()));
        Ok(())
    }

    // -------------------------------------------------------------------
    // Page subcommand — unset
    // -------------------------------------------------------------------

    #[test]
    fn test_page_unset_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "unset",
            "concepts/npc.md",
            "description",
        ])?;
        let Some(Command::Page(PageCommand::Unset(ref a))) = args.command
        else {
            return Err("expected Page::Unset".into());
        };
        assert_eq!(a.path, "concepts/npc.md");
        assert_eq!(a.prop, "description");
        Ok(())
    }

    // -------------------------------------------------------------------
    // Page subcommand — create
    // -------------------------------------------------------------------

    #[test]
    fn test_page_create_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "create",
            "--type",
            "concept",
            "--title",
            "Test Page",
            "--domain",
            "autoresearch",
        ])?;
        let Some(Command::Page(PageCommand::Create(ref a))) = args.command
        else {
            return Err("expected Page::Create".into());
        };
        assert_eq!(a.domain, "autoresearch");
        assert_eq!(a.r#type, "concept");
        assert_eq!(a.title, "Test Page");
        Ok(())
    }

    #[test]
    fn test_page_create_with_slug_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "create",
            "--type",
            "source",
            "--title",
            "ADR-001",
            "--domain",
            "wiki-system",
            "--source-type",
            "adr",
            "--slug",
            "adr-001",
        ])?;
        let Some(Command::Page(PageCommand::Create(ref a))) = args.command
        else {
            return Err("expected Page::Create".into());
        };
        assert_eq!(a.domain, "wiki-system");
        assert_eq!(a.r#type, "source");
        assert_eq!(a.title, "ADR-001");
        assert_eq!(a.slug, Some("adr-001".to_string()));
        assert_eq!(a.source_type, Some("adr".to_string()));
        Ok(())
    }

    // -------------------------------------------------------------------
    // Page subcommand — move
    // -------------------------------------------------------------------

    #[test]
    fn test_page_move_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "page", "move", "old.md", "new.md",
        ])?;
        let Some(Command::Page(PageCommand::Move(ref a))) = args.command else {
            return Err("expected Page::Move".into());
        };
        assert_eq!(a.old, "old.md");
        assert_eq!(a.new, "new.md");
        Ok(())
    }

    #[test]
    fn test_page_move_with_json_flag_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "--json",
            "page",
            "move",
            "concepts/foo.md",
            "concepts/bar.md",
        ])?;
        assert!(args.json);
        let Some(Command::Page(PageCommand::Move(ref a))) = args.command else {
            return Err("expected Page::Move with json".into());
        };
        assert_eq!(a.old, "concepts/foo.md");
        assert_eq!(a.new, "concepts/bar.md");
        Ok(())
    }

    #[test]
    fn test_page_move_parses_note() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "page",
            "move",
            "old.md",
            "new.md",
            "--note",
            "重命名",
        ])?;
        let Some(Command::Page(PageCommand::Move(ref a))) = args.command else {
            return Err("expected Page::Move with note".into());
        };
        assert_eq!(a.note.as_deref(), Some("重命名"));
        Ok(())
    }

    #[test]
    fn test_global_json_flag() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "--json", "check"])?;
        assert!(args.json);
        Ok(())
    }

    #[test]
    fn test_search_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "search", "permission"])?;
        let Some(Command::Search { query, r#type, tag, domain: _ }) =
            args.command
        else {
            return Err("expected Search".into());
        };
        assert_eq!(query, "permission");
        assert!(r#type.is_none());
        assert!(tag.is_none());
        Ok(())
    }

    #[test]
    fn test_search_with_type_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "search",
            "permission",
            "--type",
            "concept",
        ])?;
        let Some(Command::Search { query, r#type, .. }) = args.command else {
            return Err("expected Search".into());
        };
        assert_eq!(query, "permission");
        assert_eq!(r#type, Some("concept".to_string()));
        Ok(())
    }

    #[test]
    fn test_search_with_tag_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "search",
            "permission",
            "--tag",
            "auth",
        ])?;
        let Some(Command::Search { query, tag, .. }) = args.command else {
            return Err("expected Search".into());
        };
        assert_eq!(query, "permission");
        assert_eq!(tag, Some("auth".to_string()));
        Ok(())
    }

    #[test]
    fn test_search_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "--json",
            "search",
            "permission",
        ])?;
        assert!(args.json);
        let Some(Command::Search { query, .. }) = args.command else {
            return Err("expected Search".into());
        };
        assert_eq!(query, "permission");
        Ok(())
    }

    // -------------------------------------------------------------------
    // List subcommand
    // -------------------------------------------------------------------

    #[test]
    fn test_list_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "list"])?;
        let Some(Command::List { r#type, tag, domain }) = args.command else {
            return Err("expected List".into());
        };
        assert!(r#type.is_none());
        assert!(tag.is_none());
        assert!(domain.is_none());
        Ok(())
    }

    #[test]
    fn test_list_with_type_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "list", "--type", "concept"])?;
        let Some(Command::List { r#type, .. }) = args.command else {
            return Err("expected List".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        Ok(())
    }

    #[test]
    fn test_list_with_tag_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "list", "--tag", "auth"])?;
        let Some(Command::List { tag, .. }) = args.command else {
            return Err("expected List".into());
        };
        assert_eq!(tag, Some("auth".to_string()));
        Ok(())
    }

    #[test]
    fn test_list_with_domain_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "list", "--domain", "shared"])?;
        let Some(Command::List { domain, .. }) = args.command else {
            return Err("expected List".into());
        };
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_list_with_all_flags_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "list", "--type", "concept", "--tag", "auth", "--domain",
            "shared",
        ])?;
        let Some(Command::List { r#type, tag, domain }) = args.command else {
            return Err("expected List".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        assert_eq!(tag, Some("auth".to_string()));
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_list_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "--json", "list"])?;
        assert!(args.json);
        let Some(Command::List { .. }) = args.command else {
            return Err("expected List".into());
        };
        Ok(())
    }

    // -------------------------------------------------------------------
    // Status subcommand
    // -------------------------------------------------------------------

    #[test]
    fn test_status_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "status"])?;
        let Some(Command::Status { r#type, tag, domain }) = args.command else {
            return Err("expected Status".into());
        };
        assert!(r#type.is_none());
        assert!(tag.is_none());
        assert!(domain.is_none());
        Ok(())
    }

    #[test]
    fn test_status_with_type_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "status", "--type", "concept",
        ])?;
        let Some(Command::Status { r#type, .. }) = args.command else {
            return Err("expected Status".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        Ok(())
    }

    #[test]
    fn test_status_with_tag_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "status", "--tag", "auth"])?;
        let Some(Command::Status { tag, .. }) = args.command else {
            return Err("expected Status".into());
        };
        assert_eq!(tag, Some("auth".to_string()));
        Ok(())
    }

    #[test]
    fn test_status_with_domain_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "status", "--domain", "shared",
        ])?;
        let Some(Command::Status { domain, .. }) = args.command else {
            return Err("expected Status".into());
        };
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_status_with_all_flags_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "status", "--type", "concept", "--tag", "auth",
            "--domain", "shared",
        ])?;
        let Some(Command::Status { r#type, tag, domain }) = args.command else {
            return Err("expected Status".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        assert_eq!(tag, Some("auth".to_string()));
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_status_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "--json", "status"])?;
        assert!(args.json);
        let Some(Command::Status { .. }) = args.command else {
            return Err("expected Status".into());
        };
        Ok(())
    }

    // -------------------------------------------------------------------
    // Tags subcommand
    // -------------------------------------------------------------------

    #[test]
    fn test_tags_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "tags"])?;
        let Some(Command::Tags { r#type, domain }) = args.command else {
            return Err("expected Tags".into());
        };
        assert!(r#type.is_none());
        assert!(domain.is_none());
        Ok(())
    }

    #[test]
    fn test_tags_with_type_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "tags", "--type", "concept"])?;
        let Some(Command::Tags { r#type, .. }) = args.command else {
            return Err("expected Tags".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        Ok(())
    }

    #[test]
    fn test_tags_with_domain_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "tags", "--domain", "shared"])?;
        let Some(Command::Tags { domain, .. }) = args.command else {
            return Err("expected Tags".into());
        };
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_tags_with_all_flags_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "tags", "--type", "concept", "--domain", "shared",
        ])?;
        let Some(Command::Tags { r#type, domain }) = args.command else {
            return Err("expected Tags".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_tags_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "--json", "tags"])?;
        assert!(args.json);
        let Some(Command::Tags { .. }) = args.command else {
            return Err("expected Tags".into());
        };
        Ok(())
    }

    // -------------------------------------------------------------------
    // Types subcommand
    // -------------------------------------------------------------------

    #[test]
    fn test_types_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "types"])?;
        let Some(Command::Types { tag, domain }) = args.command else {
            return Err("expected Types".into());
        };
        assert!(tag.is_none());
        assert!(domain.is_none());
        Ok(())
    }

    #[test]
    fn test_types_with_tag_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "types", "--tag", "auth"])?;
        let Some(Command::Types { tag, .. }) = args.command else {
            return Err("expected Types".into());
        };
        assert_eq!(tag, Some("auth".to_string()));
        Ok(())
    }

    #[test]
    fn test_types_with_domain_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "types", "--domain", "shared",
        ])?;
        let Some(Command::Types { domain, .. }) = args.command else {
            return Err("expected Types".into());
        };
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_types_with_all_flags_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "types", "--tag", "auth", "--domain", "shared",
        ])?;
        let Some(Command::Types { tag, domain }) = args.command else {
            return Err("expected Types".into());
        };
        assert_eq!(tag, Some("auth".to_string()));
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    #[test]
    fn test_types_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "--json", "types"])?;
        assert!(args.json);
        let Some(Command::Types { .. }) = args.command else {
            return Err("expected Types".into());
        };
        Ok(())
    }

    // -------------------------------------------------------------------
    // Domains subcommand
    // -------------------------------------------------------------------

    #[test]
    fn test_domains_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "domains"])?;
        let Some(Command::Domains { r#type, tag }) = args.command else {
            return Err("expected Domains".into());
        };
        assert!(r#type.is_none());
        assert!(tag.is_none());
        Ok(())
    }

    #[test]
    fn test_domains_with_type_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "domains", "--type", "concept",
        ])?;
        let Some(Command::Domains { r#type, .. }) = args.command else {
            return Err("expected Domains".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        Ok(())
    }

    #[test]
    fn test_domains_with_tag_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "domains", "--tag", "auth"])?;
        let Some(Command::Domains { tag, .. }) = args.command else {
            return Err("expected Domains".into());
        };
        assert_eq!(tag, Some("auth".to_string()));
        Ok(())
    }

    #[test]
    fn test_domains_with_all_flags_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "domains", "--type", "concept", "--tag", "auth",
        ])?;
        let Some(Command::Domains { r#type, tag }) = args.command else {
            return Err("expected Domains".into());
        };
        assert_eq!(r#type, Some("concept".to_string()));
        assert_eq!(tag, Some("auth".to_string()));
        Ok(())
    }

    #[test]
    fn test_domains_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "--json", "domains"])?;
        assert!(args.json);
        let Some(Command::Domains { .. }) = args.command else {
            return Err("expected Domains".into());
        };
        Ok(())
    }

    // -------------------------------------------------------------------
    // Supersede subcommand
    // -------------------------------------------------------------------

    #[test]
    fn test_supersede_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "supersede",
            "--old",
            "old.md",
            "--new",
            "new.md",
            "--reason",
            "replaces old content",
        ])?;
        let Some(Command::Supersede { old, new, reason, .. }) = args.command
        else {
            return Err("expected Supersede".into());
        };
        assert_eq!(old, "old.md");
        assert_eq!(new, "new.md");
        assert_eq!(reason, "replaces old content");
        Ok(())
    }

    #[test]
    fn test_supersede_missing_reason_fails() {
        let result = ZwikiArgs::try_parse_from([
            "zwiki",
            "supersede",
            "--old",
            "o.md",
            "--new",
            "n.md",
        ]);
        assert!(result.is_err());
    }

    // -------------------------------------------------------------------
    // Verify subcommand
    // -------------------------------------------------------------------

    #[test]
    fn test_verify_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "verify"])?;
        let Some(Command::Verify { domain }) = args.command else {
            return Err("expected Verify".into());
        };
        assert!(domain.is_none());
        Ok(())
    }

    #[test]
    fn test_verify_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "--json", "verify"])?;
        assert!(args.json);
        let Some(Command::Verify { domain }) = args.command else {
            return Err("expected Verify with json".into());
        };
        assert!(domain.is_none());
        Ok(())
    }

    #[test]
    fn test_verify_with_domain_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "verify",
            "--domain",
            "autoresearch",
        ])?;
        let Some(Command::Verify { domain }) = args.command else {
            return Err("expected Verify with domain".into());
        };
        assert_eq!(domain, Some("autoresearch".to_string()));
        Ok(())
    }

    #[test]
    fn test_verify_with_json_and_domain_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "--json", "verify", "--domain", "shared",
        ])?;
        assert!(args.json);
        let Some(Command::Verify { domain }) = args.command else {
            return Err("expected Verify with json and domain".into());
        };
        assert_eq!(domain, Some("shared".to_string()));
        Ok(())
    }

    // -------------------------------------------------------------------
    // Bundle subcommand (CLI parsing only)
    // -------------------------------------------------------------------

    #[test]
    fn test_bundle_init_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "bundle", "init"])?;
        let Some(Command::Bundle(bundle::BundleCommand::Init(..))) =
            args.command
        else {
            return Err("expected Bundle::Init".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_init_with_name_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "bundle",
            "init",
            "--name",
            "my-bundle",
        ])?;
        let Some(Command::Bundle(bundle::BundleCommand::Init(ref a))) =
            args.command
        else {
            return Err("expected Bundle::Init".into());
        };
        assert_eq!(a.name, Some("my-bundle".to_string()));
        Ok(())
    }

    #[test]
    fn test_bundle_init_with_all_flags_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "bundle",
            "init",
            "--name",
            "my-bundle",
            "--version",
            "1.0.0",
            "--okf-version",
            "0.2",
            "--registry",
            "https://reg.example.com",
            "--include",
            "*.md",
            "--include",
            "assets/**",
            "--exclude",
            "drafts/**",
            "--json",
        ])?;
        let Some(Command::Bundle(bundle::BundleCommand::Init(ref a))) =
            args.command
        else {
            return Err("expected Bundle::Init".into());
        };
        assert_eq!(a.name, Some("my-bundle".to_string()));
        assert_eq!(a.version, "1.0.0");
        assert_eq!(a.okf_version, "0.2");
        assert_eq!(a.registry, Some("https://reg.example.com".to_string()));
        assert_eq!(a.include, vec!["*.md", "assets/**"]);
        assert_eq!(a.exclude, vec!["drafts/**"]);
        assert!(a.json);
        Ok(())
    }

    #[test]
    fn test_bundle_export_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "bundle",
            "export",
            "/some/dir",
        ])?;
        let Some(Command::Bundle(bundle::BundleCommand::Export(_))) =
            args.command
        else {
            return Err("expected Bundle::Export".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_install_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki", "bundle", "install", "source",
        ])?;
        let Some(Command::Bundle(bundle::BundleCommand::Install(_))) =
            args.command
        else {
            return Err("expected Bundle::Install".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_list_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "bundle", "list"])?;
        let Some(Command::Bundle(bundle::BundleCommand::List(..))) =
            args.command
        else {
            return Err("expected Bundle::List".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_list_with_json_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "--json", "bundle", "list"])?;
        assert!(args.json);
        let Some(Command::Bundle(bundle::BundleCommand::List(..))) =
            args.command
        else {
            return Err("expected Bundle::List with json".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_check_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "bundle", "check"])?;
        let Some(Command::Bundle(bundle::BundleCommand::Check(..))) =
            args.command
        else {
            return Err("expected Bundle::Check".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_check_with_json_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "--json", "bundle", "check"])?;
        assert!(args.json);
        let Some(Command::Bundle(bundle::BundleCommand::Check(..))) =
            args.command
        else {
            return Err("expected Bundle::Check with json".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_update_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from(["zwiki", "bundle", "update"])?;
        let Some(Command::Bundle(bundle::BundleCommand::Update(..))) =
            args.command
        else {
            return Err("expected Bundle::Update".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_update_with_name_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "bundle",
            "update",
            "--name",
            "my-bundle",
        ])?;
        let Some(Command::Bundle(bundle::BundleCommand::Update(ref a))) =
            args.command
        else {
            return Err("expected Bundle::Update with name".into());
        };
        assert_eq!(a.name, Some("my-bundle".to_string()));
        Ok(())
    }

    #[test]
    fn test_bundle_update_with_json_parses() -> TestResult {
        let args =
            ZwikiArgs::try_parse_from(["zwiki", "--json", "bundle", "update"])?;
        assert!(args.json);
        let Some(Command::Bundle(bundle::BundleCommand::Update(..))) =
            args.command
        else {
            return Err("expected Bundle::Update with json".into());
        };
        Ok(())
    }

    #[test]
    fn test_bundle_uninstall_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "bundle",
            "uninstall",
            "my-bundle",
        ])?;
        let Some(Command::Bundle(bundle::BundleCommand::Uninstall(ref a))) =
            args.command
        else {
            return Err("expected Bundle::Uninstall".into());
        };
        assert_eq!(a.name, "my-bundle");
        Ok(())
    }

    #[test]
    fn test_bundle_uninstall_with_json_parses() -> TestResult {
        let args = ZwikiArgs::try_parse_from([
            "zwiki",
            "--json",
            "bundle",
            "uninstall",
            "my-bundle",
        ])?;
        assert!(args.json);
        let Some(Command::Bundle(bundle::BundleCommand::Uninstall(ref a))) =
            args.command
        else {
            return Err("expected Bundle::Uninstall with json".into());
        };
        assert_eq!(a.name, "my-bundle");
        Ok(())
    }

    // -------------------------------------------------------------------
    // run_check
    // -------------------------------------------------------------------

    /// A valid bundle manifest for fixtures that need page identity.
    const TEST_MANIFEST: &str = "[package]\nname = \"test\"\nversion = \"0.1.0\"\n\n\
         [export]\ninclude = [\"**/*.md\"]\n";

    #[test]
    fn test_run_health_lint_shares_one_snapshot() -> TestResult {
        let dir = temp_dir("shared_snapshot")?;
        std::fs::write(dir.join("bundle.toml"), TEST_MANIFEST)?;
        std::fs::write(
            dir.join("linker.md"),
            "---\ntitle: Linker\ntype: concept\ntags: []\n\
             timestamp: 2026-01-01T00:00:00Z\n---\n\n\
             See [Broken](broken.md).\n",
        )?;
        std::fs::write(dir.join("broken.md"), "# Broken page\n")?;

        let (health, lint, health_issues, lint_issues) =
            run_health_lint_at(&dir)?;

        assert_eq!(health.total_pages, 2, "both pages are counted");
        assert!(
            health
                .frontmatter
                .iter()
                .any(|i| i.category == "invalid_document"
                    && i.page == "broken.md"),
            "health reports the rejected page"
        );
        assert!(
            lint.broken_links.iter().any(|i| i.category == "target_not_found"
                && i.details.contains("broken.md")),
            "lint misses the rejected page as a link target"
        );
        assert!(health_issues > 0 && lint_issues > 0);
        Ok(())
    }

    #[test]
    fn test_run_check_reports_the_generated_index_unapplied() -> TestResult {
        let dir = temp_dir("check_root_empty")?;
        std::fs::create_dir_all(dir.join("logs"))?;
        let code = run_check(&dir, true, Vec::new(), false);
        assert_eq!(code, 1, "an unapplied index fails the run");
        assert!(
            !dir.join("index.md").exists(),
            "the read-only root is never written"
        );
        Ok(())
    }

    #[test]
    fn test_store_root_issues_report_a_missing_bundle() -> TestResult {
        let dir = temp_dir("check_store_missing")?;
        std::fs::write(
            dir.join("index.md"),
            "- [missing](bundles/missing/index.md)\n",
        )?;

        let lock = bundle::ZwikiLock {
            entries: vec![bundle::ZwikiLockEntry {
                name: "missing".to_string(),
                version: "1.0".to_string(),
                registry: String::new(),
                target: "bundles/missing".to_string(),
                integrity: "sha256-abc".to_string(),
                installed_at: "2026-01-01T00:00:00Z".to_string(),
                description: None,
            }],
            ..Default::default()
        };
        let issues = store_root_issues(&dir, &lock);

        assert_eq!(issues.len(), 1, "one issue per missing bundle: {issues:?}");
        assert_eq!(issues[0].rule, report::rules::Rule::BundleMissing);
        assert_eq!(issues[0].path, "bundles/missing");
        Ok(())
    }

    #[test]
    fn test_store_root_issues_report_an_unlinked_index() -> TestResult {
        let dir = temp_dir("check_store_unlinked")?;
        std::fs::write(dir.join("index.md"), "# Index\n")?;
        let bundle_dir = dir.join("bundles").join("test");
        std::fs::create_dir_all(&bundle_dir)?;
        std::fs::write(bundle_dir.join("bundle.toml"), TEST_MANIFEST)?;

        let lock = bundle::ZwikiLock {
            entries: vec![bundle::ZwikiLockEntry {
                name: "test".to_string(),
                version: "1.0".to_string(),
                registry: String::new(),
                target: "bundles/test".to_string(),
                integrity: "sha256-abc".to_string(),
                installed_at: "2026-01-01T00:00:00Z".to_string(),
                description: None,
            }],
            ..Default::default()
        };
        let issues = store_root_issues(&dir, &lock);

        assert_eq!(issues.len(), 1, "one root index issue: {issues:?}");
        assert_eq!(issues[0].rule, report::rules::Rule::RootIndex);
        assert_eq!(issues[0].path, "index.md");
        assert!(
            issues[0].message.contains("test"),
            "the issue names the unreferenced bundle: {}",
            issues[0].message
        );
        Ok(())
    }

    #[test]
    fn test_run_check_does_not_write_timestamp() -> TestResult {
        let dir = temp_dir("check_writable_timestamp")?;
        std::fs::write(dir.join("bundle.toml"), TEST_MANIFEST)?;
        std::fs::create_dir_all(dir.join("logs"))?;
        std::fs::write(dir.join("logs/.gitkeep"), "")?;

        let stamp = "2020-01-01T00:00:00Z";
        let body = "This document has enough text to pass the health and lint \
                    checks that zwiki runs during validation.  See \
                    [Linker](shared/linker.md).\n";
        let path = dir.join("shared").join("doc.md");
        let parent = path.parent().ok_or("missing parent")?;
        std::fs::create_dir_all(parent)?;
        std::fs::write(
            &path,
            format!(
                "---\ntitle: Timestamp Test\ntype: concept\n\
                 timestamp: {stamp}\ntags: []\n---\n\n\
                 # Timestamp Test\n\n{body}\n"
            ),
        )?;
        std::fs::write(
            dir.join("shared/linker.md"),
            format!(
                "---\ntitle: Linker\ntype: concept\ntimestamp: {stamp}\n\
                 tags: []\n---\n\n# Linker\n\nSee [Doc](shared/doc.md).\n\
                 This page carries enough body text to pass the health and \
                 lint checks that zwiki runs during validation, so the \
                 fixture leaves no finding of its own.\n"
            ),
        )?;

        let code = run_check(&dir, false, Vec::new(), false);

        assert_eq!(code, 0, "a normalized page leaves no issue");
        let content = std::fs::read_to_string(&path)?;
        assert!(
            content.contains(&format!("timestamp: {stamp}")),
            "check must not rewrite the timestamp: {content:?}"
        );
        Ok(())
    }

    #[test]
    fn test_run_check_propagates_a_page_failure() -> TestResult {
        let dir = temp_dir("check_page_failure")?;
        std::fs::write(dir.join("bundle.toml"), TEST_MANIFEST)?;
        std::fs::write(dir.join("page.md"), "# Page\n")?;

        let code = run_check(&dir, false, Vec::new(), false);

        assert_eq!(code, 1, "a page the model rejects fails the run");
        Ok(())
    }

    #[test]
    fn test_apply_check_writes_stores_backlinks() -> TestResult {
        let dir = temp_dir("sync_bl")?;
        std::fs::write(dir.join("bundle.toml"), TEST_MANIFEST)?;
        std::fs::create_dir_all(dir.join("logs"))?;
        std::fs::write(dir.join("logs/.gitkeep"), "")?;

        let page_a = format!(
            "---
title: Page A
type: concept
timestamp: 2026-07-01T00:00:00Z
tags: []
---

# Page A

See also [Page B](page_b.md) for related information.
{}
",
            "This document has enough text to pass health and lint checks. \
             It contains well over one hundred characters to satisfy stub \
             thresholds and other quality gates for validation.\n"
        );
        std::fs::write(dir.join("page_a.md"), &page_a)?;

        let page_b = format!(
            "---
title: Page B
type: concept
timestamp: 2026-07-01T00:00:00Z
tags: []
---

# Page B

{body}

## Details

Detailed information about page B goes here.
",
            body = "This document has enough text to pass health and lint checks. \
             It contains well over one hundred characters to satisfy stub \
             thresholds and other quality gates for validation."
        );
        std::fs::write(dir.join("page_b.md"), &page_b)?;

        let (changes, _) =
            apply_check_writes(&dir, &wiki::PageSet::load(&dir), false)?;
        assert!(
            changes
                .iter()
                .any(|c| c.path == "page_b.md"
                    && c.kind == ChangeKind::Backlinks),
            "the change names the page that gained backlinks: {changes:?}"
        );

        let content_b = std::fs::read_to_string(dir.join("page_b.md"))?;
        assert!(
            content_b.contains("## Backlinks"),
            "page_b.md should have Backlinks after check"
        );
        assert!(
            content_b.contains("Page A"),
            "page_b.md Backlinks should reference Page A"
        );

        let content_a = std::fs::read_to_string(dir.join("page_a.md"))?;
        assert!(
            !content_a.contains("## Backlinks"),
            "page_a.md should NOT have Backlinks (no inbound links)"
        );
        Ok(())
    }

    #[test]
    fn test_root_flag_before_and_after_check() -> TestResult {
        let before = ZwikiArgs::try_parse_from([
            "zwiki",
            "--root",
            "/tmp/test",
            "check",
        ])?;
        assert_eq!(before.root, Some("/tmp/test".to_string()));

        let after = ZwikiArgs::try_parse_from([
            "zwiki",
            "check",
            "--root",
            "/tmp/test",
        ])?;
        assert_eq!(after.root, Some("/tmp/test".to_string()));
        Ok(())
    }

    /// Page text with every required field.
    fn page_text(title: &str, timestamp: &str, body: &str) -> String {
        format!(
            "---\ntitle: {title}\ntype: concept\ntags: []\n\
             timestamp: {timestamp}\n---\n\n# {title}\n\n{body}\n"
        )
    }

    /// The page at `rel` in `set`.
    fn page_at<'a>(
        set: &'a wiki::PageSet,
        rel: &str,
    ) -> Result<&'a wiki::Page, String> {
        set.pages()
            .iter()
            .find(|page| page.rel == rel)
            .ok_or_else(|| format!("no page at {rel}"))
    }

    /// A bundle source with `target.md`, plus a linker that references it.
    fn link_fixture(dir_name: &str, target: &str) -> std::io::Result<PathBuf> {
        let dir = temp_dir(dir_name)?;
        std::fs::write(dir.join("bundle.toml"), TEST_MANIFEST)?;
        std::fs::create_dir_all(dir.join("logs"))?;
        std::fs::write(dir.join("logs/.gitkeep"), "")?;
        let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        std::fs::write(
            dir.join("linker.md"),
            page_text("Linker", &now, "See [Target](target.md)."),
        )?;
        std::fs::write(dir.join("target.md"), target)?;
        Ok(dir)
    }

    #[test]
    fn test_apply_check_writes_merges_page_updates() -> TestResult {
        let dir = link_fixture(
            "check_merged_write",
            &page_text("Target", "2020-01-01T00:00:00Z", "Target body.")
                .replace("tags: []", "tags: [a]"),
        )?;
        let before = wiki::PageSet::load(&dir);

        let (changes, after) = apply_check_writes(&dir, &before, true)?;

        let target: Vec<&report::Change> =
            changes.iter().filter(|c| c.path == "target.md").collect();
        assert_eq!(
            target.iter().map(|c| c.kind).collect::<Vec<_>>(),
            vec![ChangeKind::Backlinks, ChangeKind::Format],
            "both updates belong to the same write: {changes:?}"
        );
        assert!(
            changes
                .iter()
                .any(|c| c.path == "index.md" && c.kind == ChangeKind::Index),
            "the generated root index is part of the change set: {changes:?}"
        );

        assert!(
            page_at(&before, "target.md")?.document.body.backlinks().is_none(),
            "the snapshot before the write has no generated region"
        );
        let stored = &page_at(&after, "target.md")?.document;
        assert!(
            stored.body.backlinks().is_some(),
            "the reloaded snapshot carries the generated region"
        );
        assert_eq!(
            stored.metadata.timestamp, "2020-01-01T00:00:00Z",
            "check never rewrites the timestamp"
        );
        Ok(())
    }

    #[test]
    fn test_apply_check_writes_records_layout_normalization() -> TestResult {
        let target = page_text("Target", "2020-01-01T00:00:00Z", "Body.");
        let dir = link_fixture("check_format", &format!("{target}\n\n"))?;

        let (changes, _) =
            apply_check_writes(&dir, &wiki::PageSet::load(&dir), true)?;

        let kinds: Vec<ChangeKind> = changes
            .iter()
            .filter(|c| c.path == "target.md")
            .map(|c| c.kind)
            .collect();
        assert_eq!(
            kinds,
            vec![ChangeKind::Backlinks, ChangeKind::Format],
            "the stale validation date is already stored as stale"
        );
        let text = std::fs::read_to_string(dir.join("target.md"))?;
        assert!(
            !text.contains("\n\n\n"),
            "the write drops the trailing blank lines: {text:?}"
        );
        Ok(())
    }

    #[test]
    fn test_apply_check_writes_is_idempotent() -> TestResult {
        let dir = link_fixture(
            "check_idempotent",
            &page_text("Target", "2020-01-01T00:00:00Z", "Target body.")
                .replace("tags: []", "tags: [a]"),
        )?;

        let (first, _) =
            apply_check_writes(&dir, &wiki::PageSet::load(&dir), true)?;
        assert!(!first.is_empty(), "the first run writes");
        let stored = std::fs::read_to_string(dir.join("target.md"))?;

        let (second, _) =
            apply_check_writes(&dir, &wiki::PageSet::load(&dir), true)?;
        assert!(
            second.is_empty(),
            "a synchronized root needs no write: {second:?}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("target.md"))?,
            stored,
            "the second run keeps the stored page"
        );
        Ok(())
    }

    #[test]
    fn test_cli_parse_errors_and_nested_subcommands() -> TestResult {
        for argv in [
            vec!["zwiki", "bogus"],
            vec!["zwiki", "page"],
            vec!["zwiki", "page", "bogus"],
            vec!["zwiki", "domain"],
            vec!["zwiki", "domain", "bogus"],
            vec!["zwiki", "bundle"],
            vec!["zwiki", "bundle", "bogus"],
            vec!["zwiki", "contradictions"],
            vec!["zwiki", "contradictions", "bogus"],
        ] {
            let Err(err) = ZwikiArgs::try_parse_from(argv) else {
                return Err("expected parse error".into());
            };
            assert!(
                err.contains("unknown") || err.contains("missing"),
                "unexpected error message: {err}"
            );
        }

        let parsed = ZwikiArgs::try_parse_from([
            "zwiki", "--json", "search", "auth", "--type", "concept", "--tag",
            "sec", "--domain", "core",
        ])?;
        assert!(parsed.json);
        assert!(matches!(parsed.command, Some(Command::Search { .. })));

        let tags = ZwikiArgs::try_parse_from([
            "zwiki", "tags", "--type", "concept", "--domain", "core",
        ])?;
        assert!(matches!(tags.command, Some(Command::Tags { .. })));

        let types = ZwikiArgs::try_parse_from([
            "zwiki", "types", "--tag", "sec", "--domain", "core",
        ])?;
        assert!(matches!(types.command, Some(Command::Types { .. })));

        let domains = ZwikiArgs::try_parse_from([
            "zwiki", "domains", "--type", "concept", "--tag", "sec",
        ])?;
        assert!(matches!(domains.command, Some(Command::Domains { .. })));

        let list = ZwikiArgs::try_parse_from(["zwiki", "list", "--type", "a"])?;
        assert!(matches!(list.command, Some(Command::List { .. })));

        let status = ZwikiArgs::try_parse_from(["zwiki", "status"])?;
        assert!(matches!(status.command, Some(Command::Status { .. })));

        let sup = ZwikiArgs::try_parse_from([
            "zwiki",
            "supersede",
            "--old",
            "a.md",
            "--new",
            "b.md",
            "--reason",
            "reason",
            "--note",
            "n",
        ])?;
        assert!(matches!(sup.command, Some(Command::Supersede { .. })));

        let cl =
            ZwikiArgs::try_parse_from(["zwiki", "contradictions", "list"])?;
        assert!(matches!(
            cl.command,
            Some(Command::Contradictions(ContradictionsCommand::List))
        ));

        let ca = ZwikiArgs::try_parse_from([
            "zwiki",
            "contradictions",
            "apply",
            "--note",
            "sync",
        ])?;
        assert!(matches!(
            ca.command,
            Some(Command::Contradictions(ContradictionsCommand::Apply(_)))
        ));
        Ok(())
    }

    #[test]
    fn test_normalize_page_path_absolute_paths() -> TestResult {
        let dir = temp_dir("norm_abs_path")?;
        std::fs::create_dir_all(dir.join("concepts"))?;
        std::fs::write(
            dir.join("concepts/item.md"),
            page_text("Item", "2026-01-01T00:00:00Z", "Body."),
        )?;
        let abs = dir.canonicalize()?.join("concepts/item.md");
        let norm = normalize_page_path(&dir, &abs.to_string_lossy())?;
        assert_eq!(norm, "concepts/item.md");

        let outside = temp_dir("norm_abs_outside")?;
        let Err(err) = normalize_page_path(
            &dir,
            &outside.join("other.md").to_string_lossy(),
        ) else {
            return Err("expected outside root error".into());
        };
        assert!(err.contains("不在 wiki 根目录下"), "{err}");
        Ok(())
    }

    #[test]
    fn test_format_health_lint_json_shapes_output() {
        let health = display::CheckResults {
            total_pages: 3,
            empty_files: vec![display::Issue {
                page: "empty.md".to_string(),
                category: "empty_file".to_string(),
                details: "empty".to_string(),
            }],
            ..Default::default()
        };
        let lint = display::LintResults {
            sparse_pages: vec![display::Issue {
                page: "stub.md".to_string(),
                category: "sparse_page".to_string(),
                details: "short".to_string(),
            }],
            ..Default::default()
        };

        let val = format_health_lint_json(&health, &lint);
        assert_eq!(val["health"]["total_pages"], 3);
        assert_eq!(val["health"]["empty_files"][0]["page"], "empty.md");
        assert_eq!(val["lint"]["sparse_pages"][0]["page"], "stub.md");
    }
}
