//! CLI argument structs for bundle subcommands.

use zutil::cli::{
    ArgSpec, CommandSpec, ErrorKind, Matches, OptSpec, ParseError,
};

/// Arguments for `zwiki bundle init`.
#[derive(Debug, Clone)]
pub struct InitArgs {
    /// Bundle name (default: basename of current working directory).
    pub name: Option<String>,
    /// Bundle version.
    pub version: String,
    /// OKF schema version.
    pub okf_version: String,
    /// Registry URL.
    pub registry: Option<String>,
    /// Bundle description.
    pub description: Option<String>,
    /// Include glob patterns (can be repeated).
    pub include: Vec<String>,
    /// Exclude glob patterns (can be repeated).
    pub exclude: Vec<String>,
    /// Output file path.
    pub output: Option<String>,
    /// Output as JSON instead of YAML.
    pub json: bool,
}

/// Arguments for `zwiki bundle export`.
#[derive(Debug, Clone)]
pub struct ExportArgs {
    /// Bundle directory containing `bundle.toml`.
    pub dir: String,
    /// Custom output path (default: `<name>-<version>.tar.gz` in CWD).
    pub output: Option<String>,
    /// Output as JSON.
    pub json: bool,
}

/// Arguments for `zwiki bundle install`.
#[derive(Debug, Clone)]
pub struct InstallArgs {
    /// Source: local directory path, tar.gz path, or URL.
    pub source: String,
    /// Overwrite existing bundle if already installed.
    pub force: bool,
    /// Output as JSON.
    pub json: bool,
    /// Preview what would be installed without modifying files.
    pub dry_run: bool,
}

/// Arguments for `zwiki bundle list`.
#[derive(Debug, Clone)]
pub struct ListArgs {
    /// Output as JSON.
    pub json: bool,
}

/// Arguments for `zwiki bundle check`.
#[derive(Debug, Clone)]
pub struct CheckArgs {
    /// Output as JSON.
    pub json: bool,
    /// Regenerate missing or stale root `index.md`.
    pub fix: bool,
    /// Preview what would be cleaned up without modifying files (with `--fix`).
    pub dry_run: bool,
}

/// Arguments for `zwiki bundle uninstall`.
#[derive(Debug, Clone)]
pub struct UninstallArgs {
    /// Bundle name to uninstall.
    pub name: String,
    /// Output as JSON.
    pub json: bool,
}

/// Arguments for `zwiki bundle update`.
#[derive(Debug, Clone)]
pub struct UpdateArgs {
    /// Filter by bundle name (update only this bundle).
    pub name: Option<String>,
    /// Allow downgrade when remote version is older than local.
    pub force: bool,
    /// Output as JSON.
    pub json: bool,
    /// Preview what would be updated without downloading or modifying files.
    pub dry_run: bool,
}

/// Bundle distribution subcommands.
pub enum BundleCommand {
    /// Initialize a new bundle manifest in the current directory.
    Init(Box<InitArgs>),
    /// Export bundle to a `.tar.gz` archive.
    Export(ExportArgs),
    /// Install a bundle from a local directory, tar.gz, or URL.
    Install(InstallArgs),
    /// List installed bundles.
    List(ListArgs),
    /// Check integrity of installed bundles.
    Check(CheckArgs),
    /// Update installed bundles from their registry.
    Update(UpdateArgs),
    /// Uninstall a bundle by name.
    Uninstall(UninstallArgs),
}

/// Build the `zwiki bundle` command specification.
#[must_use]
pub fn bundle_command_spec() -> CommandSpec {
    CommandSpec::new("bundle")
        .about("Bundle distribution commands")
        .require_subcommand(true)
        .subcommands([
            CommandSpec::new("init")
                .about("Initialize a new bundle manifest in the current directory")
                .options([
                    OptSpec::opt(
                        "name",
                        None,
                        "Bundle name (default: basename of current working directory)",
                    ),
                    OptSpec::opt("version", None, "Bundle version")
                        .default_value("0.1.0"),
                    OptSpec::opt("okf-version", None, "OKF schema version")
                        .default_value("0.1"),
                    OptSpec::opt("registry", None, "Registry URL"),
                    OptSpec::opt("description", None, "Bundle description"),
                    OptSpec::multi_opt(
                        "include",
                        None,
                        "Include glob patterns (can be repeated)",
                    ),
                    OptSpec::multi_opt(
                        "exclude",
                        None,
                        "Exclude glob patterns (can be repeated)",
                    ),
                    OptSpec::opt("output", Some('o'), "Output file path"),
                ]),
            CommandSpec::new("export")
                .about("Export bundle to a .tar.gz archive")
                .arg(ArgSpec::required(
                    "dir",
                    "Bundle directory containing bundle.toml",
                ))
                .option(OptSpec::opt(
                    "output",
                    None,
                    "Custom output path (default: <name>-<version>.tar.gz in CWD)",
                )),
            CommandSpec::new("install")
                .about(
                    "Install a bundle from a local directory, tar.gz, or URL",
                )
                .arg(ArgSpec::required(
                    "source",
                    "Source: local directory path, tar.gz path, or URL",
                ))
                .options([
                    OptSpec::flag(
                        "force",
                        None,
                        "Overwrite existing bundle if already installed",
                    ),
                    OptSpec::flag(
                        "dry-run",
                        None,
                        "Preview what would be installed without modifying files",
                    ),
                ]),
            CommandSpec::new("list").about("List installed bundles"),
            CommandSpec::new("check")
                .about("Check integrity of installed bundles")
                .options([
                    OptSpec::flag(
                        "fix",
                        None,
                        "Regenerate missing or stale root index.md",
                    ),
                    OptSpec::flag(
                        "dry-run",
                        None,
                        "Preview what would be cleaned up without modifying files (with --fix)",
                    ),
                ]),
            CommandSpec::new("update")
                .about("Update installed bundles from their registry")
                .options([
                    OptSpec::opt(
                        "name",
                        None,
                        "Filter by bundle name (update only this bundle)",
                    ),
                    OptSpec::flag(
                        "force",
                        None,
                        "Allow downgrade when remote version is older than local",
                    ),
                    OptSpec::flag(
                        "dry-run",
                        None,
                        "Preview what would be updated without downloading or modifying files",
                    ),
                ]),
            CommandSpec::new("uninstall")
                .about("Uninstall a bundle by name")
                .arg(ArgSpec::required("name", "Bundle name to uninstall")),
        ])
}

impl BundleCommand {
    /// Convert parsed [`Matches`] for the `bundle` command group into a
    /// [`BundleCommand`].
    ///
    /// # Errors
    ///
    /// Returns [`ParseError`] if the subcommand or any required value is
    /// missing.
    pub fn from_matches(matches: &Matches) -> Result<Self, ParseError> {
        let Some((name, sub)) = matches.subcommand() else {
            return Err(ParseError::new(
                ErrorKind::MissingSubcommand,
                "missing required subcommand for 'bundle'",
            ));
        };
        let json = sub.flag("json");
        match name {
            "init" => Ok(Self::Init(Box::new(InitArgs {
                name: sub.opt("name").map(str::to_string),
                version: sub.req("version")?.to_string(),
                okf_version: sub.req("okf-version")?.to_string(),
                registry: sub.opt("registry").map(str::to_string),
                description: sub.opt("description").map(str::to_string),
                include: sub.many("include").to_vec(),
                exclude: sub.many("exclude").to_vec(),
                output: sub.opt("output").map(str::to_string),
                json,
            }))),
            "export" => Ok(Self::Export(ExportArgs {
                dir: sub.req("dir")?.to_string(),
                output: sub.opt("output").map(str::to_string),
                json,
            })),
            "install" => Ok(Self::Install(InstallArgs {
                source: sub.req("source")?.to_string(),
                force: sub.flag("force"),
                json,
                dry_run: sub.flag("dry-run"),
            })),
            "list" => Ok(Self::List(ListArgs { json })),
            "check" => Ok(Self::Check(CheckArgs {
                json,
                fix: sub.flag("fix"),
                dry_run: sub.flag("dry-run"),
            })),
            "update" => Ok(Self::Update(UpdateArgs {
                name: sub.opt("name").map(str::to_string),
                force: sub.flag("force"),
                json,
                dry_run: sub.flag("dry-run"),
            })),
            "uninstall" => Ok(Self::Uninstall(UninstallArgs {
                name: sub.req("name")?.to_string(),
                json,
            })),
            other => Err(ParseError::new(
                ErrorKind::UnknownSubcommand,
                format!("unknown subcommand '{other}'"),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::testutil::BundleTestParser;
    use ztest::TestResult;

    #[test]
    fn test_export_args_parse() -> TestResult {
        let parser = BundleTestParser::try_parse_from([
            "bundle",
            "export",
            "/some/dir",
            "--output",
            "bundle.tar.gz",
        ])?;
        match parser.cmd {
            BundleCommand::Export(args) => {
                assert_eq!(args.dir, "/some/dir");
                assert_eq!(args.output, Some("bundle.tar.gz".to_string()));
                Ok(())
            }
            _ => Err("expected Export".into()),
        }
    }

    #[test]
    fn test_install_args_parse() -> TestResult {
        let parser = BundleTestParser::try_parse_from([
            "bundle",
            "install",
            "https://example.com/bundle.tar.gz",
            "--force",
        ])?;
        match parser.cmd {
            BundleCommand::Install(args) => {
                assert_eq!(args.source, "https://example.com/bundle.tar.gz");
                assert!(args.force);
                Ok(())
            }
            _ => Err("expected Install".into()),
        }
    }

    #[test]
    fn test_install_args_local_dir() -> TestResult {
        let parser = BundleTestParser::try_parse_from([
            "bundle",
            "install",
            "./my-bundle",
        ])?;
        match parser.cmd {
            BundleCommand::Install(args) => {
                assert_eq!(args.source, "./my-bundle");
                assert!(!args.force);
                Ok(())
            }
            _ => Err("expected Install".into()),
        }
    }

    #[test]
    fn test_export_args_default_json() -> TestResult {
        let parser = BundleTestParser::try_parse_from([
            "bundle",
            "export",
            "/some/dir",
        ])?;
        match parser.cmd {
            BundleCommand::Export(args) => {
                assert!(!args.json);
                assert_eq!(args.output, None);
                Ok(())
            }
            _ => Err("expected Export".into()),
        }
    }

    #[test]
    fn test_list_args_parse_default() -> TestResult {
        let parser = BundleTestParser::try_parse_from(["bundle", "list"])?;
        match parser.cmd {
            BundleCommand::List(args) => {
                assert!(!args.json);
                Ok(())
            }
            _ => Err("expected List".into()),
        }
    }

    #[test]
    fn test_list_args_parse_json() -> TestResult {
        let parser =
            BundleTestParser::try_parse_from(["bundle", "list", "--json"])?;
        match parser.cmd {
            BundleCommand::List(args) => {
                assert!(args.json);
                Ok(())
            }
            _ => Err("expected List".into()),
        }
    }

    #[test]
    fn test_check_args_parse_default() -> TestResult {
        let parser = BundleTestParser::try_parse_from(["bundle", "check"])?;
        match parser.cmd {
            BundleCommand::Check(args) => {
                assert!(!args.json);
                Ok(())
            }
            _ => Err("expected Check".into()),
        }
    }

    #[test]
    fn test_check_args_parse_json() -> TestResult {
        let parser =
            BundleTestParser::try_parse_from(["bundle", "check", "--json"])?;
        match parser.cmd {
            BundleCommand::Check(args) => {
                assert!(args.json);
                Ok(())
            }
            _ => Err("expected Check".into()),
        }
    }

    #[test]
    fn test_update_args_parse_default() -> TestResult {
        let parser = BundleTestParser::try_parse_from(["bundle", "update"])?;
        match parser.cmd {
            BundleCommand::Update(args) => {
                assert!(args.name.is_none());
                assert!(!args.json);
                Ok(())
            }
            _ => Err("expected Update".into()),
        }
    }

    #[test]
    fn test_update_args_parse_name() -> TestResult {
        let parser = BundleTestParser::try_parse_from([
            "bundle",
            "update",
            "--name",
            "my-bundle",
        ])?;
        match parser.cmd {
            BundleCommand::Update(args) => {
                assert_eq!(args.name, Some("my-bundle".to_string()));
                assert!(!args.json);
                Ok(())
            }
            _ => Err("expected Update".into()),
        }
    }

    #[test]
    fn test_update_args_parse_json() -> TestResult {
        let parser = BundleTestParser::try_parse_from([
            "bundle", "update", "--name", "test", "--json",
        ])?;
        match parser.cmd {
            BundleCommand::Update(args) => {
                assert_eq!(args.name, Some("test".to_string()));
                assert!(args.json);
                Ok(())
            }
            _ => Err("expected Update".into()),
        }
    }

    #[test]
    fn test_bundle_command_spec_init_defaults_and_multi_opts()
    -> ztest::TestResult {
        let spec = bundle_command_spec().option(
            zutil::cli::OptSpec::flag("json", None, "Output as JSON").global(),
        );
        let zutil::cli::ParseAction::Parsed(m) = spec.parse([
            "init",
            "-o",
            "out.toml",
            "--include",
            "*.md",
            "--include",
            "docs/**",
            "--exclude",
            "tmp/**",
            "--json",
        ])?
        else {
            return Err("expected Parsed".into());
        };
        let BundleCommand::Init(init) = BundleCommand::from_matches(&m)? else {
            return Err("expected Init".into());
        };
        assert_eq!(init.version, "0.1.0");
        assert_eq!(init.okf_version, "0.1");
        assert_eq!(init.output.as_deref(), Some("out.toml"));
        assert_eq!(init.include, vec!["*.md", "docs/**"]);
        assert_eq!(init.exclude, vec!["tmp/**"]);
        assert!(init.json);
        Ok(())
    }
}
