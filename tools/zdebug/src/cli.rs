//! Command-line surface for `zdebug`.
//!
//! The module mirrors the reference Python `autodebug` CLI: it builds the
//! subcommand tree, resolves the target Case, assembles event payloads
//! from the typed arguments, and drives the Case facade, the runner, and
//! the artifact layer. It owns no business logic of its own.
//!
//! The output contract follows the reference `_output`/`_error` pair: a
//! successful command prints `{"ok":true,"result":...}` and exits 0, while
//! a [`ZdebugError`] prints `{"ok":false,"code":...,"message":...,
//! "details":...}` to stderr and exits 2. Without `--json` the same value
//! is rendered for humans instead.
//!
//! Case discovery reimplements the reference `locate_case` against the
//! host integration root `.zoo/debug` (rather than the reference's
//! `.autodebug`): an explicit `--case-dir` wins, then `--case-id` maps to
//! `<cwd>/.zoo/debug/<id>`, and otherwise the nearest ancestor containing
//! a single Case is used.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

use zdebug::artifacts::{
    ArtifactOptions, Storage, create_artifact_payload, invalidation_payload,
};
use zdebug::case::{ArtifactProblem, CaseRepository, VerifyReport};
use zdebug::git::capture_snapshot;
use zdebug::model::State;
use zdebug::projector;
use zdebug::runner::{PlanSpec, plan_experiment, run_experiment};
use zdebug::util::{
    ZdebugError, canonical_json, expand_user, next_id, read_json, validate_id,
    which_executable,
};
use zutil::cli::{
    ArgSpec, CommandSpec, ErrorKind, Matches, OptSpec, ParseAction, ParseError,
};

/// CLI version, sourced from the crate manifest.
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Discovery root holding the per-Case directories.
const CASE_ROOT: &str = ".zoo/debug";

/// File whose presence marks a directory as a Case.
const CASE_FILE: &str = "case.jsonl";

const STORAGE_VALUES: [&str; 3] = ["copy", "reference", "manifest"];
const AVAILABILITY_VALUES: [&str; 4] =
    ["durable", "ephemeral", "remote", "missing"];
const DISPOSITION_VALUES: [&str; 3] = ["satisfied", "blocked", "waived"];
const CLAIM_RELATION_VALUES: [&str; 3] =
    ["refines", "contradicts", "supersedes"];
const EVIDENCE_RELATION_VALUES: [&str; 2] = ["supports", "challenges"];
const ASSESSMENT_VALUES: [&str; 4] =
    ["open", "supported", "established", "rejected"];
const CLOSE_REASON_VALUES: [&str; 3] =
    ["completed", "partially-blocked", "cancelled"];
const VERIFY_SOURCE_VALUES: [&str; 2] = ["user", "agent"];

/// Parse a strictly positive duration in seconds into whole milliseconds.
///
/// The CLI takes seconds as an integer or fractional count (`120`, `0.5`),
/// following the `timeout`/`sleep` convention, while the Case stores the
/// equivalent millisecond `u64`. A value that is not a finite positive
/// number, or that is under one millisecond, is rejected.
fn positive_seconds(value: &str) -> Result<u64, String> {
    let seconds: f64 = value
        .parse()
        .map_err(|_| format!("`{value}` is not a number of seconds"))?;
    let duration = Duration::try_from_secs_f64(seconds).map_err(|_| {
        format!("timeout must be a positive number of seconds, got `{value}`")
    })?;
    let millis = u64::try_from(duration.as_millis())
        .map_err(|_| format!("timeout is too large: `{value}` seconds"))?;
    if millis == 0 {
        return Err(format!(
            "timeout must be at least 0.001 seconds, got `{value}`"
        ));
    }
    Ok(millis)
}

// ── Entry point ──────────────────────────────────────────────────────────────

/// Parse the process arguments, run the command, and return its exit code.
pub fn run() -> ExitCode {
    let cli = match build_cli().parse_env() {
        Ok(ParseAction::Help(text)) => {
            print!("{text}");
            return ExitCode::SUCCESS;
        }
        Ok(ParseAction::Version(text)) => {
            println!("{text}");
            return ExitCode::SUCCESS;
        }
        Ok(ParseAction::Parsed(matches)) => match extract_cli(&matches) {
            Ok(cli) => cli,
            Err(err) => {
                eprintln!("error: {err}");
                return ExitCode::from(2);
            }
        },
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::from(2);
        }
    };
    let context = match Context::new() {
        Ok(context) => context,
        Err(err) => return output_error(&err, cli.json),
    };
    match dispatch(&context, &cli.command) {
        Ok(report) => {
            output(&report, cli.json);
            ExitCode::SUCCESS
        }
        Err(err) => output_error(&err, cli.json),
    }
}

/// Process-wide inputs shared by every handler.
struct Context {
    /// The invocation working directory.
    cwd: PathBuf,
}

impl Context {
    /// Capture the current working directory.
    fn new() -> Result<Self, ZdebugError> {
        Ok(Self { cwd: env::current_dir()? })
    }
}

/// A command outcome: the machine value plus an optional human rendering.
struct Report {
    /// The value emitted inside the `result` envelope under `--json`.
    value: Value,
    /// A pre-rendered human form used when `--json` is absent.
    human: Option<String>,
}

impl Report {
    /// Wrap a plain value with no human-specific rendering.
    const fn value(value: Value) -> Self {
        Self { value, human: None }
    }

    /// Wrap a value together with a human-readable rendering.
    const fn with_human(value: Value, human: String) -> Self {
        Self { value, human: Some(human) }
    }
}

// ── Argument tree ────────────────────────────────────────────────────────────

/// Parsed top-level CLI invocation.
struct Cli {
    /// Emit stable JSON output.
    json: bool,
    command: Command,
}

/// Outcome of parsing an explicit CLI argument sequence.
#[cfg(test)]
enum CliOutcome {
    Run(Box<Cli>),
    Help(String),
    Version(String),
}

enum Command {
    Doctor,
    Case(CaseCommand),
    Deliverable(DeliverableCommand),
    Claim(ClaimCommand),
    Experiment(ExperimentCommand),
    Evidence(EvidenceCommand),
    Artifact(ArtifactCommand),
}

/// Selects the Case a command operates on.
struct CaseLocator {
    /// Case id resolved under `<cwd>/.zoo/debug`.
    id: Option<String>,
    /// Explicit Case directory.
    dir: Option<PathBuf>,
}

enum CaseCommand {
    Init(CaseInitArgs),
    Status(CaseLocator),
    Close(CaseCloseArgs),
    Reopen(CaseReopenArgs),
    Finalize(CaseLocator),
    Verify(CaseLocator),
    Recover(CaseLocator),
    RepairView(CaseLocator),
    UpdateVerify(CaseUpdateVerifyArgs),
}

struct CaseInitArgs {
    case_id: String,
    case_dir: Option<PathBuf>,
    title: String,
    objective: String,
    workspaces: Vec<String>,
    default_interpreter: Option<String>,
    verify: Option<String>,
    verify_timeout_ms: Option<u64>,
}

struct CaseCloseArgs {
    locator: CaseLocator,
    reason: String,
}

struct CaseReopenArgs {
    locator: CaseLocator,
    reason: String,
}

struct CaseUpdateVerifyArgs {
    locator: CaseLocator,
    command: String,
    source: String,
    timeout_ms: u64,
}

enum DeliverableCommand {
    Add(DeliverableAddArgs),
    Dispose(DeliverableDisposeArgs),
    Content(DeliverableContentArgs),
}

struct DeliverableAddArgs {
    locator: CaseLocator,
    id: Option<String>,
    title: String,
    contract: String,
    criteria: Vec<String>,
    optional: bool,
}

struct DeliverableDisposeArgs {
    locator: CaseLocator,
    deliverable: String,
    criterion: String,
    disposition: String,
    references: Vec<String>,
    reason: Option<String>,
}

struct DeliverableContentArgs {
    locator: CaseLocator,
    deliverable: String,
    file: PathBuf,
    references: Vec<String>,
}

enum ClaimCommand {
    Add(ClaimAddArgs),
    Assess(ClaimAssessArgs),
    Relate(ClaimRelateArgs),
}

struct ClaimAddArgs {
    locator: CaseLocator,
    id: Option<String>,
    statement: String,
    scope: Option<String>,
}

struct ClaimAssessArgs {
    locator: CaseLocator,
    claim: String,
    assessment: String,
    reason: String,
    evidence: Vec<String>,
    addressed_challenges: Vec<String>,
}

struct ClaimRelateArgs {
    locator: CaseLocator,
    source: String,
    relation: String,
    target: String,
    reason: String,
}

enum ExperimentCommand {
    Plan(ExperimentPlanArgs),
    Run(ExperimentRunArgs),
}

struct ExperimentPlanArgs {
    locator: CaseLocator,
    id: Option<String>,
    question: String,
    claims: Vec<String>,
    controlled: Vec<String>,
    variable: Option<String>,
    interpretations: String,
    script: PathBuf,
    interpreter: Option<String>,
    timeout_ms: Option<u64>,
    cwd: Option<PathBuf>,
}

struct ExperimentRunArgs {
    locator: CaseLocator,
    experiment: String,
    cwd: Option<PathBuf>,
    env: Vec<String>,
}

enum EvidenceCommand {
    Add(EvidenceAddArgs),
    Relate(EvidenceRelateArgs),
    Invalidate(EvidenceInvalidateArgs),
}

struct EvidenceAddArgs {
    locator: CaseLocator,
    id: Option<String>,
    statement: String,
    from_experiment: Option<String>,
    source: Option<String>,
    attempt: Option<String>,
    context: Option<String>,
    attachments: Vec<String>,
}

struct EvidenceRelateArgs {
    locator: CaseLocator,
    evidence: String,
    relation: String,
    claim: String,
    reason: String,
}

struct EvidenceInvalidateArgs {
    locator: CaseLocator,
    evidence: String,
    reason: String,
}

enum ArtifactCommand {
    Add(ArtifactAddArgs),
    Invalidate(ArtifactInvalidateArgs),
}

struct ArtifactAddArgs {
    locator: CaseLocator,
    path: PathBuf,
    id: Option<String>,
    storage: String,
    name: Option<String>,
    availability: String,
}

struct ArtifactInvalidateArgs {
    locator: CaseLocator,
    artifact: String,
    reason: String,
}

// ── CLI spec builders ────────────────────────────────────────────────────────

/// Attach the shared `--case-id` and `--case-dir` locator options.
fn with_case_locator(cmd: CommandSpec) -> CommandSpec {
    cmd.options([
        OptSpec::opt(
            "case-id",
            None,
            "Case id resolved under `<cwd>/.zoo/debug`",
        ),
        OptSpec::opt("case-dir", None, "Explicit Case directory"),
    ])
}

/// Build the full `zdebug` CLI specification.
fn build_cli() -> CommandSpec {
    CommandSpec::new("zdebug")
        .about("ZooKeeper 自主调试循环状态基底工具")
        .version(VERSION)
        .require_subcommand(true)
        .option(OptSpec::flag("json", None, "Emit stable JSON output").global())
        .subcommands([
            CommandSpec::new("doctor").about("打印环境诊断信息"),
            build_case_command(),
            build_deliverable_command(),
            build_claim_command(),
            build_experiment_command(),
            build_evidence_command(),
            build_artifact_command(),
        ])
}

/// Build the `case` subcommand group.
fn build_case_command() -> CommandSpec {
    CommandSpec::new("case")
        .about("创建、查询与收敛 Case")
        .require_subcommand(true)
        .subcommands([
            build_case_init_command(),
            with_case_locator(
                CommandSpec::new("status").about("打印 Case 状态"),
            ),
            with_case_locator(
                CommandSpec::new("close").about("结清并关闭 Case"),
            )
            .option(
                OptSpec::opt("reason", None, "Why the Case is being closed")
                    .required()
                    .possible_values(&CLOSE_REASON_VALUES),
            ),
            with_case_locator(
                CommandSpec::new("reopen").about("重新打开已关闭的 Case"),
            )
            .option(
                OptSpec::opt("reason", None, "Why the Case is being reopened")
                    .required(),
            ),
            with_case_locator(
                CommandSpec::new("finalize").about("记录工作区终态快照"),
            ),
            with_case_locator(CommandSpec::new("verify").about("校验全部工件")),
            with_case_locator(
                CommandSpec::new("recover").about("修复损坏事件尾部"),
            ),
            with_case_locator(
                CommandSpec::new("repair-view").about("重建 summary.md"),
            ),
            with_case_locator(
                CommandSpec::new("update-verify").about("替换验证判据"),
            )
            .options([
                OptSpec::opt(
                    "command",
                    None,
                    "The replacement verification command",
                )
                .required(),
                OptSpec::opt(
                    "source",
                    None,
                    "Who declared the replacement criterion",
                )
                .default_value("agent")
                .possible_values(&VERIFY_SOURCE_VALUES),
                OptSpec::opt(
                    "timeout",
                    None,
                    "Wall-clock limit for the verification Experiment, in \
                     seconds",
                )
                .value_name("SECONDS")
                .required(),
            ]),
        ])
}

/// Build the `case init` leaf command.
fn build_case_init_command() -> CommandSpec {
    CommandSpec::new("init")
        .about("创建新 Case")
        .arg(ArgSpec::required("case_id", "Case identifier"))
        .options([
            OptSpec::opt(
                "case-dir",
                None,
                "Explicit Case directory; defaults to `<cwd>/.zoo/debug/\
                 <case_id>`",
            ),
            OptSpec::opt("title", None, "Human-readable Case title").required(),
            OptSpec::opt("objective", None, "The debugging objective")
                .required(),
            OptSpec::multi_opt(
                "workspace",
                None,
                "Workspace path to snapshot; repeatable, defaults to the cwd",
            ),
            OptSpec::opt(
                "default-interpreter",
                None,
                "Interpreter used when an Experiment declares none",
            ),
            OptSpec::opt(
                "verify",
                None,
                "Initial verification command declared by the user",
            ),
            OptSpec::opt(
                "verify-timeout",
                None,
                "Wall-clock limit for the initial verification, in seconds",
            )
            .value_name("SECONDS"),
        ])
}

/// Build the `deliverable` subcommand group.
fn build_deliverable_command() -> CommandSpec {
    CommandSpec::new("deliverable")
        .about("维护交付物契约")
        .require_subcommand(true)
        .subcommands([
            with_case_locator(CommandSpec::new("add").about("登记交付物"))
                .options([
                    OptSpec::opt(
                        "id",
                        None,
                        "Deliverable identifier; auto-assigned when omitted",
                    ),
                    OptSpec::opt("title", None, "Human-readable title")
                        .required(),
                    OptSpec::opt("contract", None, "The delivery contract")
                        .required(),
                    OptSpec::multi_opt(
                        "criterion",
                        None,
                        "A criterion description; repeatable",
                    )
                    .required(),
                    OptSpec::flag(
                        "optional",
                        None,
                        "Mark the deliverables non-required",
                    ),
                ]),
            with_case_locator(
                CommandSpec::new("dispose").about("处置交付判据"),
            )
            .options([
                OptSpec::opt(
                    "deliverable",
                    None,
                    "Target Deliverable identifier",
                )
                .required(),
                OptSpec::opt("criterion", None, "Target criterion identifier")
                    .required(),
                OptSpec::opt("as", None, "Disposition to record")
                    .required()
                    .possible_values(&DISPOSITION_VALUES),
                OptSpec::multi_opt(
                    "reference",
                    None,
                    "Claim or Evidence reference; repeatable",
                ),
                OptSpec::opt(
                    "reason",
                    None,
                    "Why the criterion was disposed this way",
                ),
            ]),
            with_case_locator(
                CommandSpec::new("content").about("挂接交付内容"),
            )
            .options([
                OptSpec::opt(
                    "deliverable",
                    None,
                    "Target Deliverable identifier",
                )
                .required(),
                OptSpec::opt(
                    "file",
                    None,
                    "File copied into the Case as the delivery content",
                )
                .required(),
                OptSpec::multi_opt(
                    "reference",
                    None,
                    "Claim or Evidence reference; repeatable",
                )
                .required(),
            ]),
        ])
}

/// Build the `claim` subcommand group.
fn build_claim_command() -> CommandSpec {
    CommandSpec::new("claim")
        .about("记录调查假设")
        .require_subcommand(true)
        .subcommands([
            with_case_locator(CommandSpec::new("add").about("记录假设"))
                .options([
                    OptSpec::opt(
                        "id",
                        None,
                        "Claim identifier; auto-assigned when omitted",
                    ),
                    OptSpec::opt(
                        "statement",
                        None,
                        "The falsifiable statement",
                    )
                    .required(),
                    OptSpec::opt(
                        "scope",
                        None,
                        "JSON scope object, given inline or as a file path",
                    ),
                ]),
            with_case_locator(CommandSpec::new("assess").about("评估假设"))
                .options([
                    OptSpec::opt("claim", None, "Target Claim identifier")
                        .required(),
                    OptSpec::opt("as", None, "Assessment to record")
                        .required()
                        .possible_values(&ASSESSMENT_VALUES),
                    OptSpec::opt(
                        "reason",
                        None,
                        "Why the assessment was reached",
                    )
                    .required(),
                    OptSpec::multi_opt(
                        "evidence",
                        None,
                        "Supporting Evidence reference; repeatable",
                    ),
                    OptSpec::multi_opt(
                        "address-challenge",
                        None,
                        "Challenge addressed by the assessment; repeatable",
                    ),
                ]),
            with_case_locator(CommandSpec::new("relate").about("关联假设"))
                .options([
                    OptSpec::opt("source", None, "Source Claim identifier")
                        .required(),
                    OptSpec::opt("relation", None, "Relation kind")
                        .required()
                        .possible_values(&CLAIM_RELATION_VALUES),
                    OptSpec::opt("target", None, "Target Claim identifier")
                        .required(),
                    OptSpec::opt("reason", None, "Why the relation holds")
                        .required(),
                ]),
        ])
}

/// Build the `experiment` subcommand group.
fn build_experiment_command() -> CommandSpec {
    CommandSpec::new("experiment")
        .about("规划与执行实验")
        .require_subcommand(true)
        .subcommands([
            with_case_locator(CommandSpec::new("plan").about("规划实验"))
                .options([
                    OptSpec::opt(
                        "id",
                        None,
                        "Experiment identifier; auto-assigned when omitted",
                    ),
                    OptSpec::opt(
                        "question",
                        None,
                        "The question the experiment answers",
                    )
                    .required(),
                    OptSpec::multi_opt(
                        "claim",
                        None,
                        "Related Claim identifiers; repeatable",
                    ),
                    OptSpec::multi_opt(
                        "controlled",
                        None,
                        "Controlled variables; repeatable",
                    ),
                    OptSpec::opt("variable", None, "The independent variable"),
                    OptSpec::opt(
                        "interpretations",
                        None,
                        "JSON interpretation list, given inline or as a file \
                         path",
                    )
                    .required(),
                    OptSpec::opt(
                        "script",
                        None,
                        "Procedure script copied into the Case",
                    )
                    .required(),
                    OptSpec::opt(
                        "interpreter",
                        None,
                        "Explicit interpreter command line",
                    ),
                    OptSpec::opt(
                        "timeout",
                        None,
                        "Wall-clock limit for the Experiment, in seconds",
                    )
                    .value_name("SECONDS"),
                    OptSpec::opt(
                        "cwd",
                        None,
                        "Working directory the procedure runs from",
                    ),
                ]),
            with_case_locator(CommandSpec::new("run").about("执行实验"))
                .arg(ArgSpec::required(
                    "experiment",
                    "Experiment identifier to run",
                ))
                .options([
                    OptSpec::opt("cwd", None, "Working directory override"),
                    OptSpec::multi_opt(
                        "env",
                        None,
                        "`KEY=VALUE` environment override; repeatable",
                    ),
                ]),
        ])
}

/// Build the `evidence` subcommand group.
fn build_evidence_command() -> CommandSpec {
    CommandSpec::new("evidence")
        .about("记录观察证据")
        .require_subcommand(true)
        .subcommands([
            with_case_locator(CommandSpec::new("add").about("记录证据"))
                .options([
                    OptSpec::opt(
                        "id",
                        None,
                        "Evidence identifier; auto-assigned when omitted",
                    ),
                    OptSpec::opt("statement", None, "The observed statement")
                        .required(),
                    OptSpec::opt(
                        "from-experiment",
                        None,
                        "Experiment the evidence comes from",
                    ),
                    OptSpec::opt(
                        "source",
                        None,
                        "External source of the evidence",
                    ),
                    OptSpec::opt(
                        "attempt",
                        None,
                        "Attempt identifier within the source Experiment",
                    ),
                    OptSpec::opt(
                        "context",
                        None,
                        "JSON context object, given inline or as a file path",
                    ),
                    OptSpec::multi_opt(
                        "attach",
                        None,
                        "Attached Artifact identifier; repeatable",
                    ),
                ]),
            with_case_locator(
                CommandSpec::new("relate").about("关联证据与假设"),
            )
            .options([
                OptSpec::opt("evidence", None, "Evidence identifier")
                    .required(),
                OptSpec::opt("relation", None, "Relation kind")
                    .required()
                    .possible_values(&EVIDENCE_RELATION_VALUES),
                OptSpec::opt("claim", None, "Target Claim identifier")
                    .required(),
                OptSpec::opt("reason", None, "Why the relation holds")
                    .required(),
            ]),
            with_case_locator(CommandSpec::new("invalidate").about("作废证据"))
                .arg(ArgSpec::required("evidence", "Evidence identifier"))
                .option(
                    OptSpec::opt(
                        "reason",
                        None,
                        "Why the evidence is invalidated",
                    )
                    .required(),
                ),
        ])
}

/// Build the `artifact` subcommand group.
fn build_artifact_command() -> CommandSpec {
    CommandSpec::new("artifact")
        .about("登记与作废工件")
        .require_subcommand(true)
        .subcommands([
            with_case_locator(CommandSpec::new("add").about("登记工件"))
                .arg(ArgSpec::required("path", "Source path to capture"))
                .options([
                    OptSpec::opt(
                        "id",
                        None,
                        "Artifact identifier; auto-assigned when omitted",
                    ),
                    OptSpec::opt("storage", None, "How the bytes are retained")
                        .required()
                        .possible_values(&STORAGE_VALUES),
                    OptSpec::opt(
                        "name",
                        None,
                        "Destination file name for `copy` storage",
                    ),
                    OptSpec::opt(
                        "availability",
                        None,
                        "Availability recorded for the Artifact",
                    )
                    .default_value("durable")
                    .possible_values(&AVAILABILITY_VALUES),
                ]),
            with_case_locator(CommandSpec::new("invalidate").about("作废工件"))
                .arg(ArgSpec::required("artifact", "Artifact identifier"))
                .option(
                    OptSpec::opt(
                        "reason",
                        None,
                        "Why the artifact is invalidated",
                    )
                    .required(),
                ),
        ])
}

// ── CLI match extraction ─────────────────────────────────────────────────────

#[cfg(test)]
fn parse_cli<I, S>(args: I) -> Result<CliOutcome, ParseError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    match build_cli().parse(args)? {
        ParseAction::Help(text) => Ok(CliOutcome::Help(text)),
        ParseAction::Version(text) => Ok(CliOutcome::Version(text)),
        ParseAction::Parsed(matches) => {
            Ok(CliOutcome::Run(Box::new(extract_cli(&matches)?)))
        }
    }
}

/// Extract a typed [`Cli`] from parsed [`Matches`], enforcing cross-option
/// invariants and seconds-to-milliseconds conversion.
fn extract_cli(matches: &Matches) -> Result<Cli, ParseError> {
    let json = matches.flag("json");
    let (name, sub) = subcommand_or_error(matches, "zdebug")?;
    let command = match name {
        "doctor" => Command::Doctor,
        "case" => Command::Case(extract_case_command(sub)?),
        "deliverable" => {
            Command::Deliverable(extract_deliverable_command(sub)?)
        }
        "claim" => Command::Claim(extract_claim_command(sub)?),
        "experiment" => Command::Experiment(extract_experiment_command(sub)?),
        "evidence" => Command::Evidence(extract_evidence_command(sub)?),
        "artifact" => Command::Artifact(extract_artifact_command(sub)?),
        other => return Err(unknown_subcommand(other)),
    };
    Ok(Cli { json, command })
}

fn subcommand_or_error<'a>(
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

fn unknown_subcommand(name: &str) -> ParseError {
    ParseError::new(
        ErrorKind::UnknownSubcommand,
        format!("unknown subcommand '{name}'"),
    )
}

fn extract_case_locator(matches: &Matches) -> CaseLocator {
    CaseLocator {
        id: opt_owned(matches, "case-id"),
        dir: opt_path(matches, "case-dir"),
    }
}

fn opt_owned(matches: &Matches, name: &str) -> Option<String> {
    matches.opt(name).map(str::to_owned)
}

fn opt_path(matches: &Matches, name: &str) -> Option<PathBuf> {
    matches.opt(name).map(PathBuf::from)
}

fn parse_positive_seconds(
    opt_name: &str,
    raw: &str,
) -> Result<u64, ParseError> {
    positive_seconds(raw).map_err(|msg| {
        ParseError::new(
            ErrorKind::InvalidValue,
            format!("invalid value '{raw}' for '--{opt_name}': {msg}"),
        )
    })
}

fn opt_positive_seconds(
    matches: &Matches,
    opt_name: &str,
) -> Result<Option<u64>, ParseError> {
    matches
        .opt(opt_name)
        .map(|raw| parse_positive_seconds(opt_name, raw))
        .transpose()
}

fn extract_case_command(matches: &Matches) -> Result<CaseCommand, ParseError> {
    let (name, sub) = subcommand_or_error(matches, "case")?;
    match name {
        "init" => extract_case_init(sub),
        "status" => Ok(CaseCommand::Status(extract_case_locator(sub))),
        "close" => Ok(CaseCommand::Close(CaseCloseArgs {
            locator: extract_case_locator(sub),
            reason: sub.req("reason")?.to_owned(),
        })),
        "reopen" => Ok(CaseCommand::Reopen(CaseReopenArgs {
            locator: extract_case_locator(sub),
            reason: sub.req("reason")?.to_owned(),
        })),
        "finalize" => Ok(CaseCommand::Finalize(extract_case_locator(sub))),
        "verify" => Ok(CaseCommand::Verify(extract_case_locator(sub))),
        "recover" => Ok(CaseCommand::Recover(extract_case_locator(sub))),
        "repair-view" => Ok(CaseCommand::RepairView(extract_case_locator(sub))),
        "update-verify" => {
            Ok(CaseCommand::UpdateVerify(CaseUpdateVerifyArgs {
                locator: extract_case_locator(sub),
                command: sub.req("command")?.to_owned(),
                source: sub.req("source")?.to_owned(),
                timeout_ms: parse_positive_seconds(
                    "timeout",
                    sub.req("timeout")?,
                )?,
            }))
        }
        other => Err(unknown_subcommand(other)),
    }
}

fn extract_case_init(sub: &Matches) -> Result<CaseCommand, ParseError> {
    let verify = opt_owned(sub, "verify");
    let verify_timeout_ms = opt_positive_seconds(sub, "verify-timeout")?;
    if verify.is_some() && verify_timeout_ms.is_none() {
        return Err(ParseError::new(
            ErrorKind::MissingRequired,
            "--verify requires --verify-timeout",
        ));
    }
    Ok(CaseCommand::Init(CaseInitArgs {
        case_id: sub.req("case_id")?.to_owned(),
        case_dir: opt_path(sub, "case-dir"),
        title: sub.req("title")?.to_owned(),
        objective: sub.req("objective")?.to_owned(),
        workspaces: sub.many("workspace").to_vec(),
        default_interpreter: opt_owned(sub, "default-interpreter"),
        verify,
        verify_timeout_ms,
    }))
}

fn extract_deliverable_command(
    matches: &Matches,
) -> Result<DeliverableCommand, ParseError> {
    let (name, sub) = subcommand_or_error(matches, "deliverable")?;
    match name {
        "add" => Ok(DeliverableCommand::Add(DeliverableAddArgs {
            locator: extract_case_locator(sub),
            id: opt_owned(sub, "id"),
            title: sub.req("title")?.to_owned(),
            contract: sub.req("contract")?.to_owned(),
            criteria: sub.many("criterion").to_vec(),
            optional: sub.flag("optional"),
        })),
        "dispose" => Ok(DeliverableCommand::Dispose(DeliverableDisposeArgs {
            locator: extract_case_locator(sub),
            deliverable: sub.req("deliverable")?.to_owned(),
            criterion: sub.req("criterion")?.to_owned(),
            disposition: sub.req("as")?.to_owned(),
            references: sub.many("reference").to_vec(),
            reason: opt_owned(sub, "reason"),
        })),
        "content" => Ok(DeliverableCommand::Content(DeliverableContentArgs {
            locator: extract_case_locator(sub),
            deliverable: sub.req("deliverable")?.to_owned(),
            file: PathBuf::from(sub.req("file")?),
            references: sub.many("reference").to_vec(),
        })),
        other => Err(unknown_subcommand(other)),
    }
}

fn extract_claim_command(
    matches: &Matches,
) -> Result<ClaimCommand, ParseError> {
    let (name, sub) = subcommand_or_error(matches, "claim")?;
    match name {
        "add" => Ok(ClaimCommand::Add(ClaimAddArgs {
            locator: extract_case_locator(sub),
            id: opt_owned(sub, "id"),
            statement: sub.req("statement")?.to_owned(),
            scope: opt_owned(sub, "scope"),
        })),
        "assess" => Ok(ClaimCommand::Assess(ClaimAssessArgs {
            locator: extract_case_locator(sub),
            claim: sub.req("claim")?.to_owned(),
            assessment: sub.req("as")?.to_owned(),
            reason: sub.req("reason")?.to_owned(),
            evidence: sub.many("evidence").to_vec(),
            addressed_challenges: sub.many("address-challenge").to_vec(),
        })),
        "relate" => Ok(ClaimCommand::Relate(ClaimRelateArgs {
            locator: extract_case_locator(sub),
            source: sub.req("source")?.to_owned(),
            relation: sub.req("relation")?.to_owned(),
            target: sub.req("target")?.to_owned(),
            reason: sub.req("reason")?.to_owned(),
        })),
        other => Err(unknown_subcommand(other)),
    }
}

fn extract_experiment_command(
    matches: &Matches,
) -> Result<ExperimentCommand, ParseError> {
    let (name, sub) = subcommand_or_error(matches, "experiment")?;
    match name {
        "plan" => Ok(ExperimentCommand::Plan(ExperimentPlanArgs {
            locator: extract_case_locator(sub),
            id: opt_owned(sub, "id"),
            question: sub.req("question")?.to_owned(),
            claims: sub.many("claim").to_vec(),
            controlled: sub.many("controlled").to_vec(),
            variable: opt_owned(sub, "variable"),
            interpretations: sub.req("interpretations")?.to_owned(),
            script: PathBuf::from(sub.req("script")?),
            interpreter: opt_owned(sub, "interpreter"),
            timeout_ms: opt_positive_seconds(sub, "timeout")?,
            cwd: opt_path(sub, "cwd"),
        })),
        "run" => Ok(ExperimentCommand::Run(ExperimentRunArgs {
            locator: extract_case_locator(sub),
            experiment: sub.req("experiment")?.to_owned(),
            cwd: opt_path(sub, "cwd"),
            env: sub.many("env").to_vec(),
        })),
        other => Err(unknown_subcommand(other)),
    }
}

fn extract_evidence_command(
    matches: &Matches,
) -> Result<EvidenceCommand, ParseError> {
    let (name, sub) = subcommand_or_error(matches, "evidence")?;
    match name {
        "add" => extract_evidence_add(sub),
        "relate" => Ok(EvidenceCommand::Relate(EvidenceRelateArgs {
            locator: extract_case_locator(sub),
            evidence: sub.req("evidence")?.to_owned(),
            relation: sub.req("relation")?.to_owned(),
            claim: sub.req("claim")?.to_owned(),
            reason: sub.req("reason")?.to_owned(),
        })),
        "invalidate" => {
            Ok(EvidenceCommand::Invalidate(EvidenceInvalidateArgs {
                locator: extract_case_locator(sub),
                evidence: sub.req("evidence")?.to_owned(),
                reason: sub.req("reason")?.to_owned(),
            }))
        }
        other => Err(unknown_subcommand(other)),
    }
}

fn extract_evidence_add(sub: &Matches) -> Result<EvidenceCommand, ParseError> {
    let from_experiment = opt_owned(sub, "from-experiment");
    let source = opt_owned(sub, "source");
    match (&from_experiment, &source) {
        (Some(_), Some(_)) => {
            return Err(ParseError::new(
                ErrorKind::UnexpectedArgument,
                "'--from-experiment' cannot be used with '--source'",
            ));
        }
        (None, None) => {
            return Err(ParseError::new(
                ErrorKind::MissingRequired,
                "one of '--from-experiment' or '--source' is required",
            ));
        }
        _ => {}
    }
    Ok(EvidenceCommand::Add(EvidenceAddArgs {
        locator: extract_case_locator(sub),
        id: opt_owned(sub, "id"),
        statement: sub.req("statement")?.to_owned(),
        from_experiment,
        source,
        attempt: opt_owned(sub, "attempt"),
        context: opt_owned(sub, "context"),
        attachments: sub.many("attach").to_vec(),
    }))
}

fn extract_artifact_command(
    matches: &Matches,
) -> Result<ArtifactCommand, ParseError> {
    let (name, sub) = subcommand_or_error(matches, "artifact")?;
    match name {
        "add" => Ok(ArtifactCommand::Add(ArtifactAddArgs {
            locator: extract_case_locator(sub),
            path: PathBuf::from(sub.req("path")?),
            id: opt_owned(sub, "id"),
            storage: sub.req("storage")?.to_owned(),
            name: opt_owned(sub, "name"),
            availability: sub.req("availability")?.to_owned(),
        })),
        "invalidate" => {
            Ok(ArtifactCommand::Invalidate(ArtifactInvalidateArgs {
                locator: extract_case_locator(sub),
                artifact: sub.req("artifact")?.to_owned(),
                reason: sub.req("reason")?.to_owned(),
            }))
        }
        other => Err(unknown_subcommand(other)),
    }
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

/// Route a parsed command to its handler.
fn dispatch(
    context: &Context,
    command: &Command,
) -> Result<Report, ZdebugError> {
    match command {
        Command::Doctor => Ok(doctor()),
        Command::Case(command) => dispatch_case(context, command),
        Command::Deliverable(command) => dispatch_deliverable(context, command),
        Command::Claim(command) => dispatch_claim(context, command),
        Command::Experiment(command) => dispatch_experiment(context, command),
        Command::Evidence(command) => dispatch_evidence(context, command),
        Command::Artifact(command) => dispatch_artifact(context, command),
    }
}

/// Route a `case` subcommand.
fn dispatch_case(
    context: &Context,
    command: &CaseCommand,
) -> Result<Report, ZdebugError> {
    match command {
        CaseCommand::Init(args) => case_init(context, args),
        CaseCommand::Status(locator) => case_status(context, locator),
        CaseCommand::Close(args) => case_close(context, args),
        CaseCommand::Reopen(args) => case_reopen(context, args),
        CaseCommand::Finalize(locator) => case_finalize(context, locator),
        CaseCommand::Verify(locator) => case_verify(context, locator),
        CaseCommand::Recover(locator) => case_recover(context, locator),
        CaseCommand::RepairView(locator) => case_repair_view(context, locator),
        CaseCommand::UpdateVerify(args) => case_update_verify(context, args),
    }
}

/// Route a `deliverable` subcommand.
fn dispatch_deliverable(
    context: &Context,
    command: &DeliverableCommand,
) -> Result<Report, ZdebugError> {
    match command {
        DeliverableCommand::Add(args) => deliverable_add(context, args),
        DeliverableCommand::Dispose(args) => deliverable_dispose(context, args),
        DeliverableCommand::Content(args) => deliverable_content(context, args),
    }
}

/// Route a `claim` subcommand.
fn dispatch_claim(
    context: &Context,
    command: &ClaimCommand,
) -> Result<Report, ZdebugError> {
    match command {
        ClaimCommand::Add(args) => claim_add(context, args),
        ClaimCommand::Assess(args) => claim_assess(context, args),
        ClaimCommand::Relate(args) => claim_relate(context, args),
    }
}

/// Route an `experiment` subcommand.
fn dispatch_experiment(
    context: &Context,
    command: &ExperimentCommand,
) -> Result<Report, ZdebugError> {
    match command {
        ExperimentCommand::Plan(args) => experiment_plan(context, args),
        ExperimentCommand::Run(args) => experiment_run(context, args),
    }
}

/// Route an `evidence` subcommand.
fn dispatch_evidence(
    context: &Context,
    command: &EvidenceCommand,
) -> Result<Report, ZdebugError> {
    match command {
        EvidenceCommand::Add(args) => evidence_add(context, args),
        EvidenceCommand::Relate(args) => evidence_relate(context, args),
        EvidenceCommand::Invalidate(args) => evidence_invalidate(context, args),
    }
}

/// Route an `artifact` subcommand.
fn dispatch_artifact(
    context: &Context,
    command: &ArtifactCommand,
) -> Result<Report, ZdebugError> {
    match command {
        ArtifactCommand::Add(args) => artifact_add(context, args),
        ArtifactCommand::Invalidate(args) => artifact_invalidate(context, args),
    }
}

// ── Case handlers ────────────────────────────────────────────────────────────

/// Create a new Case, applying the workspace and verify defaults.
fn case_init(
    context: &Context,
    args: &CaseInitArgs,
) -> Result<Report, ZdebugError> {
    let case_dir = locate_case(
        Some(&args.case_id),
        args.case_dir.as_deref(),
        &context.cwd,
    )?;
    let workspaces = if args.workspaces.is_empty() {
        vec![context.cwd.to_string_lossy().into_owned()]
    } else {
        args.workspaces.clone()
    };
    for workspace in &workspaces {
        if !Path::new(workspace).is_dir() {
            return Err(ZdebugError::new(
                "WORKSPACE_NOT_FOUND",
                format!("Workspace not found: {workspace}"),
            ));
        }
    }
    let repository = CaseRepository::new(&case_dir);
    let state = repository.initialize(
        &args.case_id,
        &args.title,
        &args.objective,
        &workspaces,
        args.default_interpreter.as_deref(),
    )?;
    let state = match (args.verify.as_deref(), args.verify_timeout_ms) {
        (Some(command), Some(timeout_ms)) => {
            let cwd = verify_cwd(&state, &context.cwd);
            let experiment =
                plan_verify_experiment(&repository, command, &cwd, timeout_ms)
                    .map_err(|err| verify_step_failed(&args.case_id, &err))?;
            repository
                .update_verify(&experiment, "user")
                .map_err(|err| verify_step_failed(&args.case_id, &err))?
        }
        // `--verify` requires `--verify-timeout`; this guard keeps the
        // invariant explicit if the arguments are assembled programmatically.
        (Some(_), None) => {
            return Err(ZdebugError::new(
                "MISSING_VERIFY_TIMEOUT",
                "--verify requires --verify-timeout",
            ));
        }
        (None, _) => state,
    };
    Ok(case_report(&repository, &state))
}

/// Annotate a failure that happened after `case init` created the Case.
///
/// `case init` persists the Case before it records the verification
/// criterion, so a failure in that second step leaves an existing Case
/// with no `verify` pointer. Retrying the same command would only hit
/// `CASE_EXISTS`, therefore the error names the Case and tells the caller
/// how to record the criterion without recreating it.
fn verify_step_failed(case_id: &str, source: &ZdebugError) -> ZdebugError {
    let details = BTreeMap::from([
        ("case_id".to_owned(), json!(case_id)),
        ("cause_code".to_owned(), json!(source.code())),
        ("cause".to_owned(), json!(source.message())),
    ]);
    ZdebugError::with_details(
        "VERIFY_SETUP_FAILED",
        format!(
            "Case {case_id} was created but its verification criterion \
             was not recorded; run `zdebug case update-verify --case-id \
             {case_id} --command '<cmd>' --source user --timeout '<n>'` \
             to record it"
        ),
        details,
    )
}

/// Report the machine-readable Case view.
fn case_status(
    context: &Context,
    locator: &CaseLocator,
) -> Result<Report, ZdebugError> {
    let repository = repository(locator, context)?;
    let state = repository.status()?;
    Ok(case_report(&repository, &state))
}

/// Close the Case after the artifact and delivery gates pass.
fn case_close(
    context: &Context,
    args: &CaseCloseArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    ensure_artifacts(&repository, "Artifact verification failed before close")?;
    Ok(Report::value(repository.close(&args.reason)?.to_dict()))
}

/// Reopen a closed Case.
fn case_reopen(
    context: &Context,
    args: &CaseReopenArgs,
) -> Result<Report, ZdebugError> {
    let state = repository(&args.locator, context)?.reopen(&args.reason)?;
    Ok(Report::value(state.to_dict()))
}

/// Record the final workspace snapshots.
fn case_finalize(
    context: &Context,
    locator: &CaseLocator,
) -> Result<Report, ZdebugError> {
    let state = repository(locator, context)?.finalize()?;
    Ok(Report::value(state.to_dict()))
}

/// Verify every Artifact and report the result.
fn case_verify(
    context: &Context,
    locator: &CaseLocator,
) -> Result<Report, ZdebugError> {
    let report = repository(locator, context)?.verify()?;
    if !report.ok {
        return Err(verify_failed("Case verification failed", &report));
    }
    Ok(Report::value(report.to_dict()))
}

/// Quarantine a damaged tail and mark interrupted Attempts.
fn case_recover(
    context: &Context,
    locator: &CaseLocator,
) -> Result<Report, ZdebugError> {
    let state = repository(locator, context)?.recover()?;
    Ok(Report::value(state.to_dict()))
}

/// Rebuild `summary.md` and report its path.
fn case_repair_view(
    context: &Context,
    locator: &CaseLocator,
) -> Result<Report, ZdebugError> {
    let path = repository(locator, context)?.repair_view()?;
    Ok(Report::value(json!({"summary": path.display().to_string()})))
}

/// Materialize the replacement criterion and point the Case at it.
fn case_update_verify(
    context: &Context,
    args: &CaseUpdateVerifyArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    let state = repository.status()?;
    let cwd = verify_cwd(&state, &context.cwd);
    let experiment = plan_verify_experiment(
        &repository,
        &args.command,
        &cwd,
        args.timeout_ms,
    )?;
    let state = repository.update_verify(&experiment, &args.source)?;
    Ok(case_report(&repository, &state))
}

/// Render a Case state with its verification pointer resolved.
fn case_report(repository: &CaseRepository, state: &State) -> Report {
    let mut value = state.to_dict();
    value["verify"] = projector::verify_view(repository.case_dir(), state);
    Report::value(value)
}

/// The workspace a verification Experiment runs from.
fn verify_cwd(state: &State, fallback: &Path) -> PathBuf {
    state
        .workspaces
        .first()
        .and_then(Value::as_str)
        .map_or_else(|| fallback.to_path_buf(), PathBuf::from)
}

/// Materialize a verification command as a planned Experiment.
///
/// The command is staged as a shell procedure and copied into the Case by
/// [`plan_experiment`]; the returned value is the new Experiment id.
fn plan_verify_experiment(
    repository: &CaseRepository,
    command: &str,
    cwd: &Path,
    timeout_ms: u64,
) -> Result<String, ZdebugError> {
    let staged = stage_verify_script(command)?;
    let interpretations = vec![
        json!({"exit_code": 0, "meaning": "verification passed"}),
        json!({"exit_code_nonzero": true, "meaning": "verification failed"}),
    ];
    let spec = PlanSpec {
        id: None,
        question: "Does the verification command pass?",
        related_claims: &[],
        controlled: &[],
        variable: None,
        interpretations: &interpretations,
        script: &staged,
        interpreter: None,
        timeout_ms: Some(timeout_ms),
        cwd,
    };
    let planned = plan_experiment(repository.case_dir(), &spec);
    let _ = fs::remove_file(&staged);
    let event = planned?;
    event
        .get("payload")
        .and_then(|payload| payload.get("id"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| {
            ZdebugError::new(
                "INVALID_EXPERIMENT",
                "Planned verification Experiment has no id",
            )
        })
}

/// Write `command` to a temporary shell script for [`plan_experiment`].
///
/// The script is created with owner-only permissions because the command
/// text may carry sensitive arguments; non-Unix hosts use the platform
/// default.
fn stage_verify_script(command: &str) -> Result<PathBuf, ZdebugError> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |delta| delta.as_nanos());
    let path = env::temp_dir()
        .join(format!("zdebug-verify.{}.{nanos}.tmp", std::process::id()));
    write_private(&path, format!("{command}\n").as_bytes())?;
    Ok(path)
}

/// Create `path` with owner-only permissions and write `content`.
#[cfg(unix)]
fn write_private(path: &Path, content: &[u8]) -> Result<(), ZdebugError> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(content)?;
    Ok(())
}

/// Create `path` and write `content` with the platform defaults.
#[cfg(not(unix))]
fn write_private(path: &Path, content: &[u8]) -> Result<(), ZdebugError> {
    fs::write(path, content)?;
    Ok(())
}

// ── Deliverable handlers ─────────────────────────────────────────────────────

/// Register a Deliverable and its numbered criteria.
fn deliverable_add(
    context: &Context,
    args: &DeliverableAddArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    let criteria: Vec<Value> = args
        .criteria
        .iter()
        .enumerate()
        .map(|(index, description)| {
            json!({
                "id": format!("CR-{:03}", index + 1),
                "description": description,
            })
        })
        .collect();
    let state = repository.append_with(|state| {
        let id = resolve_id(args.id.as_ref(), "DL", &state.deliverables);
        validate_id(&id, "Deliverable id")?;
        Ok((
            "deliverable-created".to_owned(),
            json!({
                "id": id,
                "title": args.title,
                "contract": args.contract,
                "required": !args.optional,
                "criteria": criteria,
            }),
        ))
    })?;
    Ok(Report::value(state.to_dict()))
}

/// Dispose a single Deliverable criterion.
fn deliverable_dispose(
    context: &Context,
    args: &DeliverableDisposeArgs,
) -> Result<Report, ZdebugError> {
    let payload = json!({
        "deliverable_id": args.deliverable,
        "criterion_id": args.criterion,
        "disposition": args.disposition,
        "references": args.references,
        "reason": args.reason,
    });
    let state = repository(&args.locator, context)?
        .append("deliverable-criterion-disposed", &payload)?;
    Ok(Report::value(state.to_dict()))
}

/// Copy a file into the Case and attach it as the Deliverable content.
fn deliverable_content(
    context: &Context,
    args: &DeliverableContentArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    let case_dir = repository.case_dir().to_path_buf();
    let options = ArtifactOptions {
        destination_name: Some("deliverable.md".to_owned()),
        availability: "durable".to_owned(),
    };
    let mut artifact_id = String::new();
    repository.append_with(|state| {
        if !state.deliverables.contains_key(&args.deliverable) {
            return Err(ZdebugError::new(
                "DELIVERABLE_NOT_FOUND",
                format!("Deliverable not found: {}", args.deliverable),
            ));
        }
        artifact_id = next_id("AR", &state.artifacts);
        guard_artifact_write(state, &artifact_id)?;
        let payload = create_artifact_payload(
            &case_dir,
            &artifact_id,
            &args.file,
            Storage::Copy,
            &options,
        )?;
        Ok(("artifact-created".to_owned(), payload))
    })?;
    let attached = json!({
        "deliverable_id": args.deliverable,
        "artifact_id": artifact_id,
        "references": args.references,
    });
    let state = repository.append("deliverable-content-attached", &attached)?;
    Ok(Report::value(state.to_dict()))
}

// ── Claim handlers ───────────────────────────────────────────────────────────

/// Record a falsifiable Claim.
fn claim_add(
    context: &Context,
    args: &ClaimAddArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    let scope = load_json_arg(args.scope.as_deref(), json!({}))?;
    let state = repository.append_with(|state| {
        let id = resolve_id(args.id.as_ref(), "CL", &state.claims);
        Ok((
            "claim-created".to_owned(),
            json!({"id": id, "statement": args.statement, "scope": scope}),
        ))
    })?;
    Ok(Report::value(state.to_dict()))
}

/// Record an assessment of a Claim.
fn claim_assess(
    context: &Context,
    args: &ClaimAssessArgs,
) -> Result<Report, ZdebugError> {
    let payload = json!({
        "claim_id": args.claim,
        "assessment": args.assessment,
        "reason": args.reason,
        "evidence": args.evidence,
        "addressed_challenges": args.addressed_challenges,
    });
    let state = repository(&args.locator, context)?
        .append("claim-assessed", &payload)?;
    Ok(Report::value(state.to_dict()))
}

/// Record a relation between two Claims.
fn claim_relate(
    context: &Context,
    args: &ClaimRelateArgs,
) -> Result<Report, ZdebugError> {
    let payload = json!({
        "source": args.source,
        "relation": args.relation,
        "target": args.target,
        "reason": args.reason,
    });
    let state = repository(&args.locator, context)?
        .append("claim-related", &payload)?;
    Ok(Report::value(state.to_dict()))
}

// ── Experiment handlers ──────────────────────────────────────────────────────

/// Plan an Experiment, copying its procedure into the Case.
fn experiment_plan(
    context: &Context,
    args: &ExperimentPlanArgs,
) -> Result<Report, ZdebugError> {
    let source = ProcedureSource::resolve(&args.script)?;
    if !source.path().is_file() {
        return Err(ZdebugError::new(
            "FILE_NOT_FOUND",
            format!("Experiment script not found: {}", args.script.display()),
        ));
    }
    let interpretations =
        load_json_arg(Some(&args.interpretations), json!([]))?;
    let Value::Array(interpretations) = interpretations else {
        return Err(missing_interpretations());
    };
    if interpretations.is_empty() {
        return Err(missing_interpretations());
    }
    let repository = repository(&args.locator, context)?;
    let cwd = args.cwd.clone().unwrap_or_else(|| context.cwd.clone());
    let spec = PlanSpec {
        id: args.id.as_deref(),
        question: &args.question,
        related_claims: &args.claims,
        controlled: &args.controlled,
        variable: args.variable.as_deref(),
        interpretations: &interpretations,
        script: source.path(),
        interpreter: args.interpreter.as_deref(),
        timeout_ms: args.timeout_ms,
        cwd: &cwd,
    };
    plan_experiment(repository.case_dir(), &spec)?;
    let state = repository.load()?;
    Ok(Report::value(state.to_dict()))
}

/// The procedure file an Experiment plan reads, staging `-` stdin input.
///
/// A staged copy is removed when the plan returns, so only the copy stored
/// inside the Case survives.
struct ProcedureSource {
    path: PathBuf,
    staged: Option<PathBuf>,
}

impl ProcedureSource {
    /// Resolve `script`, reading stdin when it names the `-` convention.
    fn resolve(script: &Path) -> Result<Self, ZdebugError> {
        if script != Path::new("-") {
            return Ok(Self { path: script.to_path_buf(), staged: None });
        }
        let mut content = Vec::new();
        std::io::stdin().read_to_end(&mut content)?;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |delta| delta.as_nanos());
        let staged = env::temp_dir()
            .join(format!("zdebug-stdin.{}.{nanos}.tmp", std::process::id()));
        fs::write(&staged, &content)?;
        Ok(Self { path: staged.clone(), staged: Some(staged) })
    }

    /// Return the path the plan should read.
    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ProcedureSource {
    fn drop(&mut self) {
        if let Some(staged) = &self.staged {
            let _ = fs::remove_file(staged);
        }
    }
}

/// Run one Attempt of an Experiment.
fn experiment_run(
    context: &Context,
    args: &ExperimentRunArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    let env = parse_key_values(&args.env)?;
    let metadata = run_experiment(
        repository.case_dir(),
        &args.experiment,
        args.cwd.as_deref(),
        &env,
    )?;
    Ok(Report::value(metadata))
}

// ── Evidence handlers ────────────────────────────────────────────────────────

/// Record an Evidence observation and its provenance.
fn evidence_add(
    context: &Context,
    args: &EvidenceAddArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    let snapshot_state = repository.load()?;
    let mut context_value = load_json_arg(args.context.as_deref(), json!({}))?;
    if is_empty_object(&context_value) && !snapshot_state.workspaces.is_empty()
    {
        let exclude = [repository.case_dir().to_path_buf()];
        let snapshots: Vec<Value> = snapshot_state
            .workspaces
            .iter()
            .filter_map(Value::as_str)
            .map(|path| capture_snapshot(Path::new(path), &exclude))
            .collect();
        context_value = json!({"workspace_snapshots": snapshots});
    }
    let state = repository.append_with(|state| {
        let id = resolve_id(args.id.as_ref(), "EV", &state.evidence);
        let provenance = if let Some(experiment_id) = &args.from_experiment {
            experiment_provenance(
                state,
                experiment_id,
                args.attempt.as_deref(),
            )?
        } else {
            json!({
                "kind": "external",
                "source": args.source.clone().unwrap_or_default(),
            })
        };
        Ok((
            "evidence-created".to_owned(),
            json!({
                "id": id,
                "statement": args.statement,
                "provenance": provenance,
                "context": context_value,
                "attachments": args.attachments,
            }),
        ))
    })?;
    Ok(Report::value(state.to_dict()))
}

/// Relate Evidence to a Claim.
fn evidence_relate(
    context: &Context,
    args: &EvidenceRelateArgs,
) -> Result<Report, ZdebugError> {
    let payload = json!({
        "evidence_id": args.evidence,
        "relation": args.relation,
        "claim_id": args.claim,
        "reason": args.reason,
    });
    let state = repository(&args.locator, context)?
        .append("evidence-related", &payload)?;
    Ok(Report::value(state.to_dict()))
}

/// Invalidate an Evidence observation.
fn evidence_invalidate(
    context: &Context,
    args: &EvidenceInvalidateArgs,
) -> Result<Report, ZdebugError> {
    let payload = json!({"evidence_id": args.evidence, "reason": args.reason});
    let state = repository(&args.locator, context)?
        .append("evidence-invalidated", &payload)?;
    Ok(Report::value(state.to_dict()))
}

// ── Artifact handlers ────────────────────────────────────────────────────────

/// Capture an Artifact into the Case.
fn artifact_add(
    context: &Context,
    args: &ArtifactAddArgs,
) -> Result<Report, ZdebugError> {
    let repository = repository(&args.locator, context)?;
    let case_dir = repository.case_dir().to_path_buf();
    let storage = Storage::parse(&args.storage)?;
    let options = ArtifactOptions {
        destination_name: args.name.clone(),
        availability: args.availability.clone(),
    };
    let state = repository.append_with(|state| {
        let id = resolve_id(args.id.as_ref(), "AR", &state.artifacts);
        guard_artifact_write(state, &id)?;
        let payload = create_artifact_payload(
            &case_dir, &id, &args.path, storage, &options,
        )?;
        Ok(("artifact-created".to_owned(), payload))
    })?;
    Ok(Report::value(state.to_dict()))
}

/// Reject an Artifact write the model would refuse *before* the caller
/// copies bytes into the Case.
///
/// The model validates `artifact-created` only after the builder passed to
/// [`CaseRepository::append_with`] returns, so a copy performed inside the
/// builder would otherwise leave an orphan file or overwrite an existing
/// Artifact once the event is rejected. This mirrors the model's
/// `CASE_CLOSED` gate and its `DUPLICATE_ARTIFACT` check.
///
/// # Errors
///
/// Returns `CASE_CLOSED` when the Case is closed, or `DUPLICATE_ARTIFACT`
/// when `id` is already registered.
fn guard_artifact_write(state: &State, id: &str) -> Result<(), ZdebugError> {
    if state.lifecycle == "CLOSED" {
        return Err(ZdebugError::new("CASE_CLOSED", "Case is closed"));
    }
    if state.artifacts.contains_key(id) {
        return Err(ZdebugError::new(
            "DUPLICATE_ARTIFACT",
            format!("Duplicate Artifact: {id}"),
        ));
    }
    Ok(())
}

/// Invalidate an Artifact.
fn artifact_invalidate(
    context: &Context,
    args: &ArtifactInvalidateArgs,
) -> Result<Report, ZdebugError> {
    let payload = invalidation_payload(&args.artifact, &args.reason);
    let state = repository(&args.locator, context)?
        .append("artifact-invalidated", &payload)?;
    Ok(Report::value(state.to_dict()))
}

// ── Doctor ───────────────────────────────────────────────────────────────────

/// Describe the runtime environment.
fn doctor() -> Report {
    let git = which_executable("git");
    let cwd = current_dir_string();
    let value = json!({
        "version": VERSION,
        "git": git.as_ref().map(|path| path.display().to_string()),
        "cwd": cwd,
        "platform": format!("{}-{}", env::consts::OS, env::consts::ARCH),
    });
    Report::with_human(value, doctor_report())
}

/// Describe git availability for the diagnostic report.
fn describe_git(git: Option<&Path>) -> String {
    git.map_or_else(
        || "未找到".to_owned(),
        |path| format!("{}（可用）", path.display()),
    )
}

/// Build the human-readable environment diagnostic report.
fn doctor_report() -> String {
    let cwd = current_dir_string();
    let git = which_executable("git");
    let git_line = describe_git(git.as_deref());
    format!(
        "zdebug 环境诊断\n\
         版本: {VERSION}\n\
         工作目录: {cwd}\n\
         git: {git_line}\n"
    )
}

/// Render the current working directory, or `?` when it is unavailable.
fn current_dir_string() -> String {
    env::current_dir()
        .map_or_else(|_| "?".to_owned(), |dir| dir.display().to_string())
}

// ── Case discovery ───────────────────────────────────────────────────────────

/// Resolve the Case directory the way the reference `locate_case` does.
///
/// An explicit `case_dir` wins (with a leading `~` expanded to `HOME`); a
/// `case_id` maps to `<cwd>/.zoo/debug/<case_id>`; otherwise the nearest
/// ancestor holding a `.zoo/debug` directory with exactly one Case is used.
///
/// # Errors
///
/// Returns `CASE_AMBIGUOUS` when an ancestor holds more than one Case,
/// `CASE_REQUIRED` when none is found, or `INVALID_ID` for a malformed
/// `case_id`.
fn locate_case(
    case_id: Option<&str>,
    case_dir: Option<&Path>,
    cwd: &Path,
) -> Result<PathBuf, ZdebugError> {
    if let Some(case_dir) = case_dir {
        return Ok(expand_user(case_dir));
    }
    if let Some(case_id) = case_id {
        validate_id(case_id, "case id")?;
        return Ok(cwd.join(CASE_ROOT).join(case_id));
    }
    let mut current = cwd.to_path_buf();
    loop {
        if let Some(found) = single_case(&current.join(CASE_ROOT))? {
            return Ok(found);
        }
        let Some(parent) = current.parent().map(Path::to_path_buf) else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent;
    }
    Err(ZdebugError::new("CASE_REQUIRED", "Specify --case-id or --case-dir"))
}

/// Return the single Case under `root`, if exactly one exists.
///
/// # Errors
///
/// Returns `CASE_AMBIGUOUS` when more than one Case is present, or an I/O
/// error when `root` cannot be read.
fn single_case(root: &Path) -> Result<Option<PathBuf>, ZdebugError> {
    if !root.is_dir() {
        return Ok(None);
    }
    let mut candidates = Vec::new();
    for entry in fs::read_dir(root)? {
        let path = entry?.path();
        if path.join(CASE_FILE).is_file() {
            candidates.push(path);
        }
    }
    match candidates.len() {
        0 => Ok(None),
        1 => Ok(candidates.into_iter().next()),
        _ => Err(ZdebugError::new(
            "CASE_AMBIGUOUS",
            "Multiple Cases found; specify --case-id or --case-dir",
        )),
    }
}

/// Open the Case selected by `locator`.
fn repository(
    locator: &CaseLocator,
    context: &Context,
) -> Result<CaseRepository, ZdebugError> {
    let case_dir = locate_case(
        locator.id.as_deref(),
        locator.dir.as_deref(),
        &context.cwd,
    )?;
    Ok(CaseRepository::new(&case_dir))
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/// Fail with `VERIFY_FAILED` unless every Artifact is intact.
fn ensure_artifacts(
    repository: &CaseRepository,
    message: &str,
) -> Result<(), ZdebugError> {
    let report = repository.verify()?;
    if report.ok {
        return Ok(());
    }
    Err(verify_failed(message, &report))
}

/// Build the `VERIFY_FAILED` error carrying the drift problems.
fn verify_failed(message: &str, report: &VerifyReport) -> ZdebugError {
    let problems: Vec<Value> =
        report.problems.iter().map(ArtifactProblem::to_dict).collect();
    ZdebugError::with_details(
        "VERIFY_FAILED",
        message,
        BTreeMap::from([("problems".to_owned(), Value::Array(problems))]),
    )
}

/// Build the error raised for a missing or malformed interpretation list.
fn missing_interpretations() -> ZdebugError {
    ZdebugError::new(
        "MISSING_INTERPRETATIONS",
        "Experiment requires at least one interpretation",
    )
}

/// Resolve an explicit identifier, or auto-assign the next free one.
fn resolve_id(
    explicit: Option<&String>,
    prefix: &str,
    mapping: &Map<String, Value>,
) -> String {
    explicit.map_or_else(|| next_id(prefix, mapping), Clone::clone)
}

/// Parse `--env` style `KEY=VALUE` pairs into an ordered map.
///
/// # Errors
///
/// Returns `INVALID_KEY_VALUE` for an entry without `=` or with an empty
/// key.
fn parse_key_values(
    values: &[String],
) -> Result<BTreeMap<String, String>, ZdebugError> {
    let mut result = BTreeMap::new();
    for value in values {
        let Some((key, item)) = value.split_once('=') else {
            return Err(ZdebugError::new(
                "INVALID_KEY_VALUE",
                format!("Expected KEY=VALUE: {value}"),
            ));
        };
        if key.is_empty() {
            return Err(ZdebugError::new(
                "INVALID_KEY_VALUE",
                format!("Expected non-empty key: {value}"),
            ));
        }
        result.insert(key.to_owned(), item.to_owned());
    }
    Ok(result)
}

/// Load a JSON-valued argument given either inline JSON or a file path.
///
/// # Errors
///
/// Returns `INVALID_JSON` when inline JSON fails to parse, or the
/// [`read_json`] errors when the value names a file.
fn load_json_arg(
    value: Option<&str>,
    default: Value,
) -> Result<Value, ZdebugError> {
    let Some(value) = value else {
        return Ok(default);
    };
    let trimmed = value.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        return serde_json::from_str(value).map_err(|err| {
            ZdebugError::new("INVALID_JSON", format!("Invalid JSON: {err}"))
        });
    }
    read_json(Path::new(value))
}

/// Resolve the provenance of Evidence sourced from an Experiment.
///
/// # Errors
///
/// Returns `EXPERIMENT_NOT_FOUND` when the Experiment is unknown, or
/// `ATTEMPT_NOT_FOUND` when it has no recorded Attempt.
fn experiment_provenance(
    state: &State,
    experiment_id: &str,
    attempt: Option<&str>,
) -> Result<Value, ZdebugError> {
    let experiment = state.experiments.get(experiment_id).ok_or_else(|| {
        ZdebugError::new(
            "EXPERIMENT_NOT_FOUND",
            format!("Experiment not found: {experiment_id}"),
        )
    })?;
    let latest = experiment
        .get("attempts")
        .and_then(Value::as_array)
        .and_then(|attempts| attempts.last())
        .and_then(|attempt| attempt.get("attempt_id"))
        .and_then(Value::as_str);
    let attempt_id = attempt.or(latest).ok_or_else(|| {
        ZdebugError::new("ATTEMPT_NOT_FOUND", "Experiment has no attempt")
    })?;
    Ok(json!({
        "kind": "experiment",
        "experiment_id": experiment_id,
        "attempt_id": attempt_id,
    }))
}

/// Report whether `value` is an object with no members.
fn is_empty_object(value: &Value) -> bool {
    value.as_object().is_none_or(Map::is_empty)
}

// ── Output ───────────────────────────────────────────────────────────────────

/// Emit a successful result, either as the JSON envelope or for humans.
fn output(report: &Report, as_json: bool) {
    if as_json {
        let envelope = json!({"ok": true, "result": report.value.clone()});
        println!("{}", canonical_json(&envelope));
    } else if let Some(human) = &report.human {
        print!("{human}");
    } else if let Value::String(text) = &report.value {
        println!("{text}");
    } else {
        println!("{}", pretty(&report.value));
    }
}

/// Emit a failed result and return the business-error exit code.
fn output_error(err: &ZdebugError, as_json: bool) -> ExitCode {
    if as_json {
        let payload = json!({
            "ok": false,
            "code": err.code(),
            "message": err.message(),
            "details": err.details().clone(),
        });
        eprintln!("{}", canonical_json(&payload));
    } else {
        eprintln!("error[{}]: {}", err.code(), err.message());
        if !err.details().is_empty() {
            let details =
                serde_json::to_value(err.details()).unwrap_or(Value::Null);
            eprintln!("{}", pretty(&details));
        }
    }
    ExitCode::from(2)
}

/// Render `value` as indented JSON with sorted keys, like the reference.
fn pretty(value: &Value) -> String {
    serde_json::to_string_pretty(&sort_keys(value))
        .unwrap_or_else(|_| canonical_json(value))
}

/// Rebuild `value` with every object's keys sorted alphabetically.
///
/// The reference renders human-readable output with `sort_keys=True`, so
/// the serialization of the process-resident map cannot be relied upon to
/// order keys.
fn sort_keys(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|left, right| left.0.cmp(right.0));
            let mut sorted = Map::new();
            for (key, item) in entries {
                sorted.insert(key.clone(), sort_keys(item));
            }
            Value::Object(sorted)
        }
        Value::Array(items) => {
            Value::Array(items.iter().map(sort_keys).collect())
        }
        other => other.clone(),
    }
}

// ── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use ztest::TestResult;

    /// Parse `args` as a `zdebug` invocation and return its [`Cli`].
    fn parse_run(args: &[&str]) -> Result<Cli, Box<dyn std::error::Error>> {
        let CliOutcome::Run(cli) = parse_cli(args)? else {
            return Err("expected CliOutcome::Run".into());
        };
        Ok(*cli)
    }

    /// Parse `args` as a `zdebug` invocation and return its [`Command`].
    fn parse(args: &[&str]) -> Result<Command, Box<dyn std::error::Error>> {
        Ok(parse_run(args)?.command)
    }

    #[test]
    fn test_json_flag_is_position_independent() -> TestResult {
        let leading = parse_run(&["--json", "case", "status"])?;
        let trailing = parse_run(&["case", "status", "--json"])?;
        let nested = parse_run(&["experiment", "run", "EX-001", "--json"])?;
        assert!(leading.json);
        assert!(trailing.json);
        assert!(nested.json);
        Ok(())
    }

    #[test]
    fn test_json_flag_defaults_to_false() -> TestResult {
        let cli = parse_run(&["case", "status"])?;
        assert!(!cli.json);
        Ok(())
    }

    #[test]
    fn test_help_and_version_actions() -> TestResult {
        let CliOutcome::Help(help) = parse_cli(["--help"])? else {
            return Err("expected Help".into());
        };
        assert!(help.contains("zdebug"));
        let CliOutcome::Help(short_help) = parse_cli(["-h"])? else {
            return Err("expected Help for -h".into());
        };
        assert_eq!(help, short_help);

        let CliOutcome::Version(ver) = parse_cli(["--version"])? else {
            return Err("expected Version".into());
        };
        assert_eq!(ver, format!("zdebug {VERSION}"));
        let CliOutcome::Version(short_ver) = parse_cli(["-V"])? else {
            return Err("expected Version for -V".into());
        };
        assert_eq!(ver, short_ver);
        Ok(())
    }

    #[test]
    fn test_case_subcommands_parse() -> TestResult {
        assert!(matches!(parse(&["doctor"])?, Command::Doctor));
        let init = parse(&[
            "case",
            "init",
            "CASE-1",
            "--title",
            "t",
            "--objective",
            "o",
        ])?;
        assert!(matches!(init, Command::Case(CaseCommand::Init(_))));
        assert!(matches!(
            parse(&["case", "status"])?,
            Command::Case(CaseCommand::Status(_))
        ));
        assert!(matches!(
            parse(&["case", "close", "--reason", "completed"])?,
            Command::Case(CaseCommand::Close(_))
        ));
        assert!(matches!(
            parse(&["case", "reopen", "--reason", "again"])?,
            Command::Case(CaseCommand::Reopen(_))
        ));
        assert!(matches!(
            parse(&["case", "finalize"])?,
            Command::Case(CaseCommand::Finalize(_))
        ));
        assert!(matches!(
            parse(&["case", "verify"])?,
            Command::Case(CaseCommand::Verify(_))
        ));
        assert!(matches!(
            parse(&["case", "recover"])?,
            Command::Case(CaseCommand::Recover(_))
        ));
        assert!(matches!(
            parse(&["case", "repair-view"])?,
            Command::Case(CaseCommand::RepairView(_))
        ));
        let update = parse(&[
            "case",
            "update-verify",
            "--command",
            "cmd",
            "--source",
            "user",
            "--timeout",
            "1",
        ])?;
        assert!(matches!(update, Command::Case(CaseCommand::UpdateVerify(_))));
        let update_default = parse(&[
            "case",
            "update-verify",
            "--command",
            "cmd",
            "--timeout",
            "1",
        ])?;
        let Command::Case(CaseCommand::UpdateVerify(uv_args)) = update_default
        else {
            return Err("expected case update-verify".into());
        };
        assert_eq!(uv_args.source, "agent");
        Ok(())
    }

    #[test]
    fn test_case_init_workspace_flag_is_repeatable() -> TestResult {
        let init = parse(&[
            "case",
            "init",
            "CASE-1",
            "--title",
            "t",
            "--objective",
            "o",
            "--workspace",
            "a",
            "--workspace",
            "b",
        ])?;
        let Command::Case(CaseCommand::Init(args)) = init else {
            return Err("expected case init".into());
        };
        assert_eq!(args.workspaces, vec!["a", "b"]);
        // The pre-fix plural spelling is no longer accepted.
        let err = parse_cli([
            "case",
            "init",
            "CASE-1",
            "--title",
            "t",
            "--objective",
            "o",
            "--workspaces",
            "a",
        ])
        .err()
        .ok_or("expected --workspaces to fail")?;
        assert!(err.to_string().contains("--workspaces"));
        Ok(())
    }

    #[test]
    fn test_ledger_subcommands_parse() -> TestResult {
        let add = parse(&[
            "deliverable",
            "add",
            "--title",
            "t",
            "--contract",
            "c",
            "--criterion",
            "d",
        ])?;
        assert!(matches!(
            add,
            Command::Deliverable(DeliverableCommand::Add(_))
        ));
        let dispose = parse(&[
            "deliverable",
            "dispose",
            "--deliverable",
            "DL-001",
            "--criterion",
            "CR-001",
            "--as",
            "satisfied",
            "--reference",
            "CL-001",
        ])?;
        assert!(matches!(
            dispose,
            Command::Deliverable(DeliverableCommand::Dispose(_))
        ));
        let content = parse(&[
            "deliverable",
            "content",
            "--deliverable",
            "DL-001",
            "--file",
            "f.md",
            "--reference",
            "CL-001",
        ])?;
        assert!(matches!(
            content,
            Command::Deliverable(DeliverableCommand::Content(_))
        ));

        assert!(matches!(
            parse(&["claim", "add", "--statement", "s"])?,
            Command::Claim(ClaimCommand::Add(_))
        ));
        let assess = parse(&[
            "claim", "assess", "--claim", "CL-001", "--as", "open", "--reason",
            "r",
        ])?;
        assert!(matches!(assess, Command::Claim(ClaimCommand::Assess(_))));
        let relate = parse(&[
            "claim",
            "relate",
            "--source",
            "CL-001",
            "--relation",
            "refines",
            "--target",
            "CL-002",
            "--reason",
            "r",
        ])?;
        assert!(matches!(relate, Command::Claim(ClaimCommand::Relate(_))));
        Ok(())
    }

    #[test]
    fn test_experiment_evidence_artifact_subcommands_parse() -> TestResult {
        let plan = parse(&[
            "experiment",
            "plan",
            "--question",
            "q",
            "--interpretations",
            "i.json",
            "--script",
            "s.sh",
        ])?;
        assert!(matches!(
            plan,
            Command::Experiment(ExperimentCommand::Plan(_))
        ));
        assert!(matches!(
            parse(&["experiment", "run", "EX-001"])?,
            Command::Experiment(ExperimentCommand::Run(_))
        ));

        let evidence =
            parse(&["evidence", "add", "--statement", "s", "--source", "x"])?;
        assert!(matches!(evidence, Command::Evidence(EvidenceCommand::Add(_))));
        let relate = parse(&[
            "evidence",
            "relate",
            "--evidence",
            "EV-001",
            "--relation",
            "supports",
            "--claim",
            "CL-001",
            "--reason",
            "r",
        ])?;
        assert!(matches!(
            relate,
            Command::Evidence(EvidenceCommand::Relate(_))
        ));
        let invalidate =
            parse(&["evidence", "invalidate", "EV-001", "--reason", "r"])?;
        assert!(matches!(
            invalidate,
            Command::Evidence(EvidenceCommand::Invalidate(_))
        ));

        let artifact =
            parse(&["artifact", "add", "path", "--storage", "copy"])?;
        let Command::Artifact(ArtifactCommand::Add(art_args)) = artifact else {
            return Err("expected artifact add".into());
        };
        assert_eq!(art_args.availability, "durable");
        let invalidate =
            parse(&["artifact", "invalidate", "AR-001", "--reason", "r"])?;
        assert!(matches!(
            invalidate,
            Command::Artifact(ArtifactCommand::Invalidate(_))
        ));
        Ok(())
    }

    #[test]
    fn test_missing_required_arguments_error() {
        assert!(parse_cli(["case", "init", "CASE-1", "--title", "t"]).is_err());
        assert!(
            parse_cli([
                "deliverable",
                "add",
                "--contract",
                "c",
                "--criterion",
                "d",
            ])
            .is_err()
        );
        assert!(
            parse_cli([
                "deliverable",
                "add",
                "--title",
                "t",
                "--contract",
                "c",
            ])
            .is_err()
        );
        assert!(
            parse_cli([
                "deliverable",
                "content",
                "--deliverable",
                "DL-001",
                "--file",
                "f.md",
            ])
            .is_err()
        );
        assert!(
            parse_cli(["case", "update-verify", "--source", "user"]).is_err()
        );
        assert!(parse_cli(["evidence", "add", "--statement", "s"]).is_err());
        assert!(
            parse_cli([
                "experiment",
                "plan",
                "--question",
                "q",
                "--script",
                "s.sh",
            ])
            .is_err()
        );
    }

    #[test]
    fn test_positive_seconds_converts_and_validates() -> TestResult {
        assert_eq!(positive_seconds("120")?, 120_000);
        assert_eq!(positive_seconds("0.5")?, 500);
        assert_eq!(positive_seconds("0.001")?, 1);
        for bad in ["0", "-1", "0.0001", "abc", "nan", "inf"] {
            assert!(
                positive_seconds(bad).is_err(),
                "expected `{bad}` to be rejected"
            );
        }
        Ok(())
    }

    #[test]
    fn test_timeout_arguments_parse_seconds_into_milliseconds() -> TestResult {
        // `--timeout` accepts fractional seconds and stores whole ms.
        let Command::Case(CaseCommand::UpdateVerify(args)) = parse(&[
            "case",
            "update-verify",
            "--command",
            "c",
            "--source",
            "user",
            "--timeout",
            "2.5",
        ])?
        else {
            return Err("expected case update-verify".into());
        };
        assert_eq!(args.timeout_ms, 2500);

        let Command::Experiment(ExperimentCommand::Plan(args)) = parse(&[
            "experiment",
            "plan",
            "--question",
            "q",
            "--interpretations",
            "i.json",
            "--script",
            "s.sh",
            "--timeout",
            "120",
        ])?
        else {
            return Err("expected experiment plan".into());
        };
        assert_eq!(args.timeout_ms, Some(120_000));

        let Command::Case(CaseCommand::Init(args)) = parse(&[
            "case",
            "init",
            "CASE-1",
            "--title",
            "t",
            "--objective",
            "o",
            "--verify",
            "true",
            "--verify-timeout",
            "0.5",
        ])?
        else {
            return Err("expected case init".into());
        };
        assert_eq!(args.verify_timeout_ms, Some(500));
        Ok(())
    }

    #[test]
    fn test_timeout_arguments_reject_invalid_and_are_required() -> TestResult {
        for bad in ["0", "-1", "abc", "0.0001"] {
            let uv_err = parse_cli([
                "case",
                "update-verify",
                "--command",
                "c",
                "--source",
                "user",
                "--timeout",
                bad,
            ])
            .err()
            .ok_or_else(|| format!("expected `{bad}` to be rejected"))?;
            assert!(uv_err.to_string().contains("--timeout"));
            let plan_err = parse_cli([
                "experiment",
                "plan",
                "--question",
                "q",
                "--interpretations",
                "i.json",
                "--script",
                "s.sh",
                "--timeout",
                bad,
            ])
            .err()
            .ok_or_else(|| format!("expected `{bad}` to be rejected"))?;
            assert!(plan_err.to_string().contains("--timeout"));
        }
        // `case update-verify` requires `--timeout`.
        let missing_timeout = parse_cli([
            "case",
            "update-verify",
            "--command",
            "c",
            "--source",
            "user",
        ])
        .err()
        .ok_or("expected missing --timeout")?;
        assert!(missing_timeout.to_string().contains("--timeout"));
        // `case init --verify` requires `--verify-timeout`.
        let missing_vt = parse_cli([
            "case",
            "init",
            "CASE-1",
            "--title",
            "t",
            "--objective",
            "o",
            "--verify",
            "true",
        ])
        .err()
        .ok_or("expected missing --verify-timeout")?;
        assert!(missing_vt.to_string().contains("--verify-timeout"));
        Ok(())
    }

    #[test]
    fn test_rejects_invalid_enum_value() {
        assert!(
            parse_cli(["artifact", "add", "p", "--storage", "zip"]).is_err()
        );
        assert!(parse_cli(["case", "close", "--reason", "nope"]).is_err());
    }

    #[test]
    fn test_group_requires_subcommand() {
        assert!(parse_cli::<[&str; 0], &str>([]).is_err());
        assert!(parse_cli(["case"]).is_err());
        assert!(parse_cli(["deliverable"]).is_err());
        assert!(parse_cli(["claim"]).is_err());
        assert!(parse_cli(["experiment"]).is_err());
        assert!(parse_cli(["evidence"]).is_err());
        assert!(parse_cli(["artifact"]).is_err());
    }

    #[test]
    fn test_evidence_add_requires_provenance() -> TestResult {
        let missing = parse_cli(["evidence", "add", "--statement", "s"])
            .err()
            .ok_or("expected missing provenance")?;
        assert!(missing.to_string().contains("--from-experiment"));
        assert!(missing.to_string().contains("--source"));
        let both = parse_cli([
            "evidence",
            "add",
            "--statement",
            "s",
            "--source",
            "a",
            "--from-experiment",
            "EX-001",
        ])
        .err()
        .ok_or("expected conflicting provenance")?;
        assert!(both.to_string().contains("--from-experiment"));
        assert!(both.to_string().contains("--source"));
        Ok(())
    }

    #[test]
    fn test_case_locator_extraction() -> TestResult {
        let Command::Case(CaseCommand::Status(loc_id)) =
            parse(&["case", "status", "--case-id", "CASE-7"])?
        else {
            return Err("expected case status".into());
        };
        assert_eq!(loc_id.id.as_deref(), Some("CASE-7"));
        assert_eq!(loc_id.dir, None);

        let Command::Artifact(ArtifactCommand::Invalidate(inv)) = parse(&[
            "artifact",
            "invalidate",
            "AR-001",
            "--reason",
            "r",
            "--case-dir",
            "/tmp/case",
        ])?
        else {
            return Err("expected artifact invalidate".into());
        };
        assert_eq!(inv.locator.id, None);
        assert_eq!(inv.locator.dir, Some(PathBuf::from("/tmp/case")));
        Ok(())
    }

    #[test]
    fn test_script_dash_selects_stdin() -> TestResult {
        let command = parse(&[
            "experiment",
            "plan",
            "--question",
            "q",
            "--interpretations",
            "i.json",
            "--script",
            "-",
        ])?;
        let Command::Experiment(ExperimentCommand::Plan(args)) = command else {
            return Err("expected experiment plan".into());
        };
        assert_eq!(args.script, PathBuf::from("-"));
        Ok(())
    }

    #[test]
    fn test_next_id_increments_per_prefix() {
        let mut mapping = Map::new();
        mapping.insert("EV-001".to_owned(), Value::Null);
        mapping.insert("EV-004".to_owned(), Value::Null);
        mapping.insert("CL-002".to_owned(), Value::Null);
        assert_eq!(next_id("EV", &mapping), "EV-005");
        assert_eq!(next_id("CL", &mapping), "CL-003");
        assert_eq!(next_id("EX", &mapping), "EX-001");
    }

    #[test]
    fn test_locate_case_prefers_explicit_dir() -> TestResult {
        let dir = tempfile::tempdir()?;
        let explicit = dir.path().join("explicit");
        let found = locate_case(None, Some(&explicit), dir.path())?;
        assert_eq!(found, explicit);
        Ok(())
    }

    #[test]
    fn test_locate_case_maps_case_id_under_root() -> TestResult {
        let dir = tempfile::tempdir()?;
        let found = locate_case(Some("CASE-9"), None, dir.path())?;
        assert_eq!(found, dir.path().join(".zoo/debug/CASE-9"));
        Ok(())
    }

    #[test]
    fn test_locate_case_searches_ancestors() -> TestResult {
        let dir = tempfile::tempdir()?;
        let case = dir.path().join(".zoo/debug/CASE-1");
        fs::create_dir_all(&case)?;
        fs::write(case.join("case.jsonl"), "")?;
        let nested = dir.path().join("a/b");
        fs::create_dir_all(&nested)?;
        assert_eq!(locate_case(None, None, &nested)?, case);
        Ok(())
    }

    #[test]
    fn test_locate_case_ambiguous() -> TestResult {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join(".zoo/debug");
        for id in ["CASE-1", "CASE-2"] {
            let case = root.join(id);
            fs::create_dir_all(&case)?;
            fs::write(case.join("case.jsonl"), "")?;
        }
        let err = locate_case(None, None, dir.path())
            .err()
            .ok_or("expected CASE_AMBIGUOUS")?;
        assert_eq!(err.code(), "CASE_AMBIGUOUS");
        Ok(())
    }

    #[test]
    fn test_locate_case_required() -> TestResult {
        let dir = tempfile::tempdir()?;
        let err = locate_case(None, None, dir.path())
            .err()
            .ok_or("expected CASE_REQUIRED")?;
        assert_eq!(err.code(), "CASE_REQUIRED");
        Ok(())
    }

    #[test]
    fn test_parse_key_values() -> TestResult {
        let parsed = parse_key_values(&["A=1".to_owned(), "B=x=y".to_owned()])?;
        assert_eq!(parsed["A"], "1");
        assert_eq!(parsed["B"], "x=y");
        let err1 = parse_key_values(&["NOEQUALS".to_owned()])
            .err()
            .ok_or("expected error")?;
        assert_eq!(err1.code(), "INVALID_KEY_VALUE");
        let err2 = parse_key_values(&["=v".to_owned()])
            .err()
            .ok_or("expected error")?;
        assert_eq!(err2.code(), "INVALID_KEY_VALUE");
        Ok(())
    }

    #[test]
    fn test_load_json_arg_accepts_inline_and_file() -> TestResult {
        let inline = load_json_arg(Some("{\"a\": 1}"), Value::Null)?;
        assert_eq!(inline["a"], 1);
        let default = load_json_arg(None, json!({"d": true}))?;
        assert_eq!(default["d"], true);
        let err = load_json_arg(Some("{bad"), Value::Null)
            .err()
            .ok_or("expected INVALID_JSON")?;
        assert_eq!(err.code(), "INVALID_JSON");
        Ok(())
    }

    /// Build an `artifact add` argument set targeting `case_dir`.
    fn artifact_args(
        case_dir: &Path,
        path: &Path,
        id: Option<&str>,
        name: Option<&str>,
    ) -> ArtifactAddArgs {
        ArtifactAddArgs {
            locator: CaseLocator {
                id: None,
                dir: Some(case_dir.to_path_buf()),
            },
            path: path.to_path_buf(),
            id: id.map(ToOwned::to_owned),
            storage: "copy".to_owned(),
            name: name.map(ToOwned::to_owned),
            availability: "durable".to_owned(),
        }
    }

    #[test]
    fn test_artifact_add_rejected_on_closed_case_leaves_no_file() -> TestResult
    {
        let dir = tempfile::tempdir()?;
        let case_dir = dir.path().join("case");
        let repository = CaseRepository::new(&case_dir);
        repository.initialize("CASE-1", "t", "o", &[], None)?;
        repository.append("workspace-finalized", &json!({"snapshots": []}))?;
        repository.append("case-closed", &json!({"reason": "completed"}))?;
        assert_eq!(repository.status()?.lifecycle, "CLOSED");

        let source = dir.path().join("payload.txt");
        fs::write(&source, "bytes")?;
        let context = Context { cwd: dir.path().to_path_buf() };
        let Err(err) = artifact_add(
            &context,
            &artifact_args(&case_dir, &source, None, None),
        ) else {
            return Err("expected the closed-Case write to be rejected".into());
        };
        assert_eq!(err.code(), "CASE_CLOSED");
        assert!(!case_dir.join("artifacts").exists());
        Ok(())
    }

    /// Build a `deliverable content` argument set targeting `case_dir`.
    fn content_args(
        case_dir: &Path,
        deliverable: &str,
        file: &Path,
    ) -> DeliverableContentArgs {
        DeliverableContentArgs {
            locator: CaseLocator {
                id: None,
                dir: Some(case_dir.to_path_buf()),
            },
            deliverable: deliverable.to_owned(),
            file: file.to_path_buf(),
            references: Vec::new(),
        }
    }

    #[test]
    fn test_deliverable_content_missing_deliverable_leaves_no_trace()
    -> TestResult {
        let dir = tempfile::tempdir()?;
        let case_dir = dir.path().join("case");
        let repository = CaseRepository::new(&case_dir);
        repository.initialize("CASE-1", "t", "o", &[], None)?;
        let log = case_dir.join(CASE_FILE);
        let before = fs::read_to_string(&log)?.lines().count();

        let source = dir.path().join("payload.md");
        fs::write(&source, "bytes")?;
        let context = Context { cwd: dir.path().to_path_buf() };
        let Err(err) = deliverable_content(
            &context,
            &content_args(&case_dir, "DL-404", &source),
        ) else {
            return Err("expected missing Deliverable to be rejected".into());
        };
        assert_eq!(err.code(), "DELIVERABLE_NOT_FOUND");
        assert_eq!(err.to_string(), "Deliverable not found: DL-404");
        assert!(!case_dir.join("artifacts").exists());
        assert_eq!(fs::read_to_string(&log)?.lines().count(), before);
        Ok(())
    }

    #[test]
    fn test_artifact_add_duplicate_id_keeps_existing_bytes() -> TestResult {
        use zdebug::util::sha256_file;

        let dir = tempfile::tempdir()?;
        let case_dir = dir.path().join("case");
        let repository = CaseRepository::new(&case_dir);
        repository.initialize("CASE-1", "t", "o", &[], None)?;

        let original = dir.path().join("first.txt");
        fs::write(&original, "original")?;
        let context = Context { cwd: dir.path().to_path_buf() };
        artifact_add(
            &context,
            &artifact_args(
                &case_dir,
                &original,
                Some("AR-001"),
                Some("kept.txt"),
            ),
        )?;
        let stored = case_dir.join("artifacts/imported/AR-001/kept.txt");
        let before = fs::read(&stored)?;
        let digest = sha256_file(&stored)?;

        let replacement = dir.path().join("second.txt");
        fs::write(&replacement, "different bytes")?;
        let Err(err) = artifact_add(
            &context,
            &artifact_args(
                &case_dir,
                &replacement,
                Some("AR-001"),
                Some("kept.txt"),
            ),
        ) else {
            return Err("expected duplicate Artifact to be rejected".into());
        };
        assert_eq!(err.code(), "DUPLICATE_ARTIFACT");
        assert_eq!(fs::read(&stored)?, before);
        assert_eq!(sha256_file(&stored)?, digest);
        assert_eq!(
            repository.status()?.artifacts["AR-001"]["sha256"].as_str(),
            Some(digest.as_str())
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn test_stage_verify_script_is_owner_only() -> TestResult {
        use std::os::unix::fs::PermissionsExt as _;

        let path = stage_verify_script("echo secret")?;
        let mode = fs::metadata(&path)?.permissions().mode();
        // Owner read/write only, regardless of the process umask.
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(fs::read_to_string(&path)?, "echo secret\n");
        fs::remove_file(&path)?;
        Ok(())
    }

    #[test]
    fn test_describe_git_and_output_helpers() {
        assert_eq!(describe_git(None), "未找到");
        assert_eq!(
            describe_git(Some(Path::new("/usr/bin/git"))),
            "/usr/bin/git（可用）"
        );
        output(&Report::value(Value::String("ok".to_owned())), false);
        let err = ZdebugError::with_details(
            "TEST_ERR",
            "failed",
            BTreeMap::from([("k".to_owned(), json!("v"))]),
        );
        assert_eq!(output_error(&err, false), ExitCode::from(2));
        assert_eq!(output_error(&err, true), ExitCode::from(2));
    }

    #[test]
    fn test_extract_helpers_handle_missing_or_unknown_subcommands() -> TestResult
    {
        let empty = Matches::default();
        assert_eq!(
            extract_cli(&empty)
                .err()
                .ok_or("expected missing subcommand")?
                .kind(),
            ErrorKind::MissingSubcommand
        );
        assert_eq!(
            extract_case_command(&empty)
                .err()
                .ok_or("expected missing case subcommand")?
                .kind(),
            ErrorKind::MissingSubcommand
        );
        assert_eq!(
            extract_deliverable_command(&empty)
                .err()
                .ok_or("expected missing deliverable subcommand")?
                .kind(),
            ErrorKind::MissingSubcommand
        );
        assert_eq!(
            extract_claim_command(&empty)
                .err()
                .ok_or("expected missing claim subcommand")?
                .kind(),
            ErrorKind::MissingSubcommand
        );
        assert_eq!(
            extract_experiment_command(&empty)
                .err()
                .ok_or("expected missing experiment subcommand")?
                .kind(),
            ErrorKind::MissingSubcommand
        );
        assert_eq!(
            extract_evidence_command(&empty)
                .err()
                .ok_or("expected missing evidence subcommand")?
                .kind(),
            ErrorKind::MissingSubcommand
        );
        assert_eq!(
            extract_artifact_command(&empty)
                .err()
                .ok_or("expected missing artifact subcommand")?
                .kind(),
            ErrorKind::MissingSubcommand
        );
        assert_eq!(
            unknown_subcommand("bogus").kind(),
            ErrorKind::UnknownSubcommand
        );
        Ok(())
    }
}
