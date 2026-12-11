//! End-to-end CLI integration tests for `zdebug`.
//!
//! Every test spawns the real `zdebug` binary (`CARGO_BIN_EXE_zdebug`)
//! inside its own temporary workspace, with `HOME` and the host data
//! directories pinned by [`ztest::TestEnv`]. Nothing is mocked: the Case
//! facade, the append-only event store, the experiment runner, and Git all
//! run for real across the process boundary.
//!
//! Assertions target the documented contract: a successful command exits 0
//! and prints `{"ok":true,"result":...}` on stdout, while a business error
//! exits 2 and prints `{"ok":false,"code":...,"message":...,"details":...}`
//! on stderr.

use std::error::Error;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};
use tempfile::TempDir;
use zdebug::events::EventStore;
use ztest::{TestEnv, TestResult};

/// Absolute path to the freshly built `zdebug` binary.
const ZDEBUG: &str = env!("CARGO_BIN_EXE_zdebug");

/// Identifier of the single Case every workspace holds.
const CASE_ID: &str = "CASE-1";

/// One finished CLI invocation.
struct Run {
    code: i32,
    stdout: String,
    stderr: String,
}

impl Run {
    /// Assert success and return the `result` value of the JSON envelope.
    fn result(&self) -> Result<Value, Box<dyn Error>> {
        assert_eq!(
            self.code, 0,
            "expected success\nstdout: {}\nstderr: {}",
            self.stdout, self.stderr
        );
        let envelope = self.envelope()?;
        assert_eq!(envelope["ok"].as_bool(), Some(true), "{}", self.stdout);
        Ok(envelope.get("result").cloned().unwrap_or(Value::Null))
    }

    /// Assert the business-error contract and return the error envelope.
    fn error(&self) -> Result<Value, Box<dyn Error>> {
        assert_eq!(
            self.code, 2,
            "expected business error\nstdout: {}\nstderr: {}",
            self.stdout, self.stderr
        );
        let envelope = self.error_envelope()?;
        assert_eq!(envelope["ok"].as_bool(), Some(false), "{}", self.stderr);
        Ok(envelope)
    }

    /// Parse the JSON stdout envelope.
    fn envelope(&self) -> Result<Value, Box<dyn Error>> {
        serde_json::from_str(self.stdout.trim()).map_err(|err| {
            format!("stdout is not JSON: {err}\n{}", self.stdout).into()
        })
    }

    /// Parse the JSON stderr error envelope.
    fn error_envelope(&self) -> Result<Value, Box<dyn Error>> {
        serde_json::from_str(self.stderr.trim()).map_err(|err| {
            format!("stderr is not JSON: {err}\n{}", self.stderr).into()
        })
    }
}

/// A temporary workspace and the Case operations run inside it.
///
/// The workspace root is [`TestEnv::home`], so every spawned `zdebug`
/// inherits a pinned `HOME` (and empty host data directories) instead of
/// whatever environment happens to run the suite.
struct Workspace {
    env: TestEnv,
}

impl Workspace {
    /// Create an empty temporary workspace.
    fn new() -> Result<Self, Box<dyn Error>> {
        Ok(Self { env: TestEnv::new()? })
    }

    /// The workspace root path.
    fn path(&self) -> &Path {
        self.env.home()
    }

    /// Resolve a path relative to the workspace root.
    fn file(&self, relative: &str) -> PathBuf {
        self.path().join(relative)
    }

    /// Write `contents` to a workspace-relative path.
    fn write(&self, relative: &str, contents: &str) -> TestResult {
        fs::write(self.file(relative), contents)?;
        Ok(())
    }

    /// Run `zdebug` in the workspace root under the pinned environment.
    fn run(&self, args: &[&str]) -> Result<Run, Box<dyn Error>> {
        Self::run_in(&self.env, self.path(), args)
    }

    /// Run `zdebug` in `cwd` under `env`.
    fn run_in(
        env: &TestEnv,
        cwd: &Path,
        args: &[&str],
    ) -> Result<Run, Box<dyn Error>> {
        Self::run_child(env, cwd, None, args)
    }

    /// Run `zdebug` in `cwd` with `HOME` overridden for the child.
    fn run_with_home(
        env: &TestEnv,
        home: &Path,
        cwd: &Path,
        args: &[&str],
    ) -> Result<Run, Box<dyn Error>> {
        Self::run_child(env, cwd, Some(home), args)
    }

    /// Spawn `zdebug` under `env`, optionally overriding the child `HOME`.
    fn run_child(
        env: &TestEnv,
        cwd: &Path,
        home: Option<&Path>,
        args: &[&str],
    ) -> Result<Run, Box<dyn Error>> {
        let mut command = env.command(ZDEBUG);
        command.args(args).current_dir(cwd);
        if let Some(home) = home {
            command.env("HOME", home);
        }
        let output = command.output()?;
        Ok(Run {
            code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }

    /// Spawn `zdebug` in `cwd` with `TMPDIR` overridden for the child.
    fn run_with_tmpdir(
        env: &TestEnv,
        tmpdir: &Path,
        cwd: &Path,
        args: &[&str],
    ) -> Result<Run, Box<dyn Error>> {
        let output = env
            .command(ZDEBUG)
            .args(args)
            .current_dir(cwd)
            .env("TMPDIR", tmpdir)
            .output()?;
        Ok(Run {
            code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }

    /// Run a command with `--json` expected to succeed, returning `result`.
    fn ok(&self, args: &[&str]) -> Result<Value, Box<dyn Error>> {
        let mut full = vec!["--json"];
        full.extend_from_slice(args);
        self.run(&full)?.result()
    }

    /// Initialize `CASE-1` over this workspace, plus any `extra` arguments.
    fn init_case(&self, extra: &[&str]) -> TestResult {
        let root = self.path().to_string_lossy().into_owned();
        let mut args = vec![
            "case",
            "init",
            CASE_ID,
            "--title",
            "test",
            "--objective",
            "test objective",
            "--workspace",
            root.as_str(),
        ];
        args.extend_from_slice(extra);
        self.ok(&args)?;
        Ok(())
    }

    /// Turn the workspace into a Git repository with one committed file.
    fn init_git_repo(&self) -> TestResult {
        let root = self.path();
        git(root, &["init", "-q"])?;
        self.write("source.txt", "baseline\n")?;
        git(root, &["add", "source.txt"])?;
        git(
            root,
            &[
                "-c",
                "user.name=test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-qm",
                "init",
            ],
        )?;
        Ok(())
    }

    /// Plan `EX-001` from a `/bin/sh` procedure with one interpretation.
    fn plan_experiment(&self, procedure: &str) -> TestResult {
        self.write(
            "interpretations.json",
            r#"[{"when":"done","meaning":"observe"}]"#,
        )?;
        self.write("procedure.sh", procedure)?;
        self.ok(&[
            "experiment",
            "plan",
            "--id",
            "EX-001",
            "--question",
            "observe",
            "--interpretations",
            "interpretations.json",
            "--script",
            "procedure.sh",
        ])?;
        Ok(())
    }
}

/// Run `git` in `cwd`, asserting it succeeded.
fn git(cwd: &Path, args: &[&str]) -> TestResult {
    let output = Command::new("git").args(args).current_dir(cwd).output()?;
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

/// Append raw bytes to a file, simulating a partial write before a crash.
fn append_bytes(path: &Path, bytes: &[u8]) -> TestResult {
    let mut file = fs::OpenOptions::new().append(true).open(path)?;
    file.write_all(bytes)?;
    Ok(())
}

/// Recursively copy `from` into `to`.
fn copy_tree(from: &Path, to: &Path) -> TestResult {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

// ── Reference behaviour ──────────────────────────────────────────────────────

fn run_failing_experiment_and_support_claim(ws: &Workspace) -> TestResult {
    ws.write(
        "interpretations.json",
        r#"[{"when":"failure","meaning":"supports"}]"#,
    )?;
    ws.write("procedure.sh", "#!/bin/sh\nexit 7\n")?;
    ws.ok(&[
        "experiment",
        "plan",
        "--id",
        "EX-001",
        "--question",
        "Does the fixture fail?",
        "--claim",
        "CL-001",
        "--variable",
        "none",
        "--interpretations",
        "interpretations.json",
        "--script",
        "procedure.sh",
    ])?;
    let metadata = ws.ok(&["experiment", "run", "EX-001"])?;
    assert_eq!(metadata["exit_code"].as_i64(), Some(7));
    assert_eq!(metadata["status"].as_str(), Some("completed"));
    ws.ok(&[
        "evidence",
        "add",
        "--id",
        "EV-001",
        "--from-experiment",
        "EX-001",
        "--statement",
        "The command exited 7",
    ])?;
    ws.ok(&[
        "evidence",
        "relate",
        "--evidence",
        "EV-001",
        "--relation",
        "supports",
        "--claim",
        "CL-001",
        "--reason",
        "the failed command is the observation",
    ])?;
    ws.ok(&[
        "claim",
        "assess",
        "--claim",
        "CL-001",
        "--as",
        "supported",
        "--reason",
        "the execution recorded the failure",
        "--evidence",
        "EV-001",
    ])?;
    Ok(())
}

/// A diagnosis-only Case closes without a passing verification command.
#[test]
fn happy_path_closes_case() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_git_repo()?;
    ws.init_case(&[])?;
    ws.ok(&[
        "deliverable",
        "add",
        "--title",
        "cause",
        "--contract",
        "cause",
        "--criterion",
        "observation",
    ])?;
    ws.ok(&[
        "claim",
        "add",
        "--id",
        "CL-001",
        "--statement",
        "The fixture is broken",
    ])?;
    run_failing_experiment_and_support_claim(&ws)?;
    ws.ok(&[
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
    ws.write("conclusion.md", "The fixture fails.\n")?;
    ws.ok(&[
        "deliverable",
        "content",
        "--deliverable",
        "DL-001",
        "--file",
        "conclusion.md",
        "--reference",
        "CL-001",
    ])?;
    ws.ok(&["case", "finalize"])?;
    ws.ok(&["case", "close", "--reason", "completed"])?;

    let status = ws.ok(&["case", "status", "--json"])?;
    assert_eq!(status["lifecycle"].as_str(), Some("CLOSED"));
    assert_eq!(status["close_reason"].as_str(), Some("completed"));
    Ok(())
}

/// An established Claim is refused while a challenge is unaddressed.
#[test]
fn established_claim_requires_addressed_challenges() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.ok(&[
        "claim",
        "add",
        "--id",
        "CL-001",
        "--statement",
        "Cause X explains the failure",
    ])?;
    ws.plan_experiment("#!/bin/sh\nprintf 'evidence\\n'\n")?;
    ws.ok(&["experiment", "run", "EX-001"])?;
    ws.ok(&[
        "evidence",
        "add",
        "--id",
        "EV-001",
        "--from-experiment",
        "EX-001",
        "--statement",
        "Observed support",
    ])?;
    ws.ok(&[
        "evidence",
        "add",
        "--id",
        "EV-002",
        "--from-experiment",
        "EX-001",
        "--statement",
        "Observed challenge",
    ])?;
    ws.ok(&[
        "evidence",
        "relate",
        "--evidence",
        "EV-001",
        "--relation",
        "supports",
        "--claim",
        "CL-001",
        "--reason",
        "support",
    ])?;
    ws.ok(&[
        "evidence",
        "relate",
        "--evidence",
        "EV-002",
        "--relation",
        "challenges",
        "--claim",
        "CL-001",
        "--reason",
        "challenge",
    ])?;

    let failure = ws.run(&[
        "claim",
        "assess",
        "--claim",
        "CL-001",
        "--as",
        "established",
        "--reason",
        "cause",
        "--evidence",
        "EV-001",
        "--json",
    ])?;
    let payload = failure.error()?;
    assert_eq!(payload["code"].as_str(), Some("UNADDRESSED_CHALLENGE"));
    assert_eq!(payload["details"]["missing"][0].as_str(), Some("EV-002"));

    // Addressing the challenge lets the same assessment through.
    ws.ok(&[
        "claim",
        "assess",
        "--claim",
        "CL-001",
        "--as",
        "established",
        "--reason",
        "cause",
        "--evidence",
        "EV-001",
        "--address-challenge",
        "EV-002",
    ])?;
    Ok(())
}

/// `summary.md` is rebuildable and reference drift is reported.
#[test]
fn summary_rebuild_and_artifact_drift_detected() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.write("evidence.txt", "original\n")?;
    let source = ws.file("evidence.txt");
    let source_str = source.to_str().ok_or("utf8 path")?;
    ws.ok(&[
        "artifact",
        "add",
        source_str,
        "--id",
        "AR-001",
        "--storage",
        "reference",
    ])?;

    let summary = ws.file(".zoo/debug/CASE-1/summary.md");
    fs::remove_file(&summary)?;
    ws.ok(&["case", "repair-view"])?;
    assert!(summary.is_file(), "repair-view must rebuild summary.md");

    fs::write(&source, "changed\n")?;
    let failure = ws.run(&["case", "verify", "--json"])?;
    let payload = failure.error()?;
    assert_eq!(payload["code"].as_str(), Some("VERIFY_FAILED"));
    let problem = &payload["details"]["problems"][0];
    assert_eq!(problem["artifact"].as_str(), Some("AR-001"));
    assert_eq!(problem["problem"].as_str(), Some("sha256 mismatch"));
    Ok(())
}

/// A non-Git workspace snapshots as a directory and survives relocation.
#[test]
fn non_git_workspace_and_relocation() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    let status = ws.ok(&["case", "status", "--json"])?;
    assert_eq!(status["baseline"][0]["kind"].as_str(), Some("directory"));

    // Move the whole workspace, Case directory included, and verify there.
    let relocated = TempDir::new()?;
    copy_tree(ws.path(), relocated.path())?;
    let run =
        Workspace::run_in(&ws.env, relocated.path(), &["case", "verify"])?;
    assert_eq!(
        run.code, 0,
        "verify after relocation failed\nstderr: {}",
        run.stderr
    );
    Ok(())
}

/// Git snapshots stay clean because the Case directory is excluded.
#[test]
fn case_artifacts_are_excluded_from_git_snapshot() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_git_repo()?;
    ws.init_case(&[])?;

    let status = ws.ok(&["case", "status", "--json"])?;
    let baseline = status["baseline"][0]["git"]["status"]
        .as_array()
        .ok_or("baseline status array")?;
    assert!(baseline.is_empty(), "baseline status: {baseline:?}");

    ws.ok(&["case", "finalize"])?;
    let status = ws.ok(&["case", "status", "--json"])?;
    let final_status = status["final_snapshot"][0]["git"]["status"]
        .as_array()
        .ok_or("final status array")?;
    assert!(final_status.is_empty(), "final status: {final_status:?}");
    Ok(())
}

/// A truncated tail is quarantined and a running Attempt is interrupted.
#[test]
fn truncated_tail_recovery_marks_running_attempt_interrupted() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.plan_experiment("#!/bin/sh\nprintf 'hi\\n'\n")?;
    let case_dir = ws.file(".zoo/debug/CASE-1");

    // Simulate a runner that started an Attempt and then crashed: the
    // started event is on disk but no finishing event ever follows.
    EventStore::new(&case_dir).append(
        "experiment-attempt-started",
        &json!({
            "experiment_id": "EX-001",
            "attempt_id": "EX-001-A001",
            "attempt_number": 1,
            "status": "running",
        }),
    )?;
    append_bytes(&case_dir.join("case.jsonl"), b"{\"format_version\": 1")?;

    let failure = ws.run(&["case", "status", "--json"])?;
    let payload = failure.error()?;
    assert_eq!(payload["code"].as_str(), Some("TRUNCATED_EVENT"));

    ws.ok(&["case", "recover"])?;
    let status = ws.ok(&["case", "status", "--json"])?;
    assert_eq!(status["recoveries"].as_array().map(Vec::len), Some(1));
    let attempt = &status["experiments"]["EX-001"]["attempts"][0];
    assert_eq!(attempt["status"].as_str(), Some("interrupted"));
    assert_eq!(
        attempt["recovery_reason"].as_str(),
        Some("runner process did not finish")
    );
    assert!(
        case_dir.join("artifacts/recovery").is_dir(),
        "recovery tail must be quarantined under artifacts/recovery"
    );
    Ok(())
}

/// Invalidated Evidence cannot satisfy a Deliverable criterion.
#[test]
fn invalidated_evidence_cannot_satisfy_deliverable() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.ok(&[
        "deliverable",
        "add",
        "--title",
        "cause",
        "--contract",
        "cause",
        "--criterion",
        "evidence",
    ])?;
    ws.ok(&["claim", "add", "--id", "CL-001", "--statement", "claim"])?;
    ws.plan_experiment("#!/bin/sh\nprintf 'evidence\\n'\n")?;
    ws.ok(&["experiment", "run", "EX-001"])?;
    ws.ok(&[
        "evidence",
        "add",
        "--id",
        "EV-001",
        "--from-experiment",
        "EX-001",
        "--statement",
        "evidence",
    ])?;
    ws.ok(&[
        "evidence",
        "relate",
        "--evidence",
        "EV-001",
        "--relation",
        "supports",
        "--claim",
        "CL-001",
        "--reason",
        "support",
    ])?;
    ws.ok(&["evidence", "invalidate", "EV-001", "--reason", "source changed"])?;

    let failure = ws.run(&[
        "deliverable",
        "dispose",
        "--deliverable",
        "DL-001",
        "--criterion",
        "CR-001",
        "--as",
        "satisfied",
        "--reference",
        "EV-001",
        "--json",
    ])?;
    let payload = failure.error()?;
    assert_eq!(payload["code"].as_str(), Some("INVALIDATED_EVIDENCE"));
    Ok(())
}

/// Editing the source script after planning does not change the stored copy.
#[test]
fn plan_is_immutable() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.plan_experiment("#!/bin/sh\nprintf 'one\\n'\n")?;
    ws.write("procedure.sh", "#!/bin/sh\nprintf 'two\\n'\n")?;
    ws.ok(&["experiment", "run", "EX-001"])?;

    let log = ws.file(
        ".zoo/debug/CASE-1/artifacts/experiments/EX-001/EX-001-A001/stdout.log",
    );
    assert_eq!(fs::read_to_string(log)?, "one\n");
    Ok(())
}

/// `experiment plan --script -` copies the procedure from stdin.
#[test]
fn plan_reads_procedure_from_stdin() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.write(
        "interpretations.json",
        r#"[{"when":"done","meaning":"observe"}]"#,
    )?;
    let mut child = ws
        .env
        .command(ZDEBUG)
        .args([
            "--json",
            "experiment",
            "plan",
            "--question",
            "observe",
            "--interpretations",
            "interpretations.json",
            "--script",
            "-",
        ])
        .current_dir(ws.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    child
        .stdin
        .take()
        .ok_or("stdin pipe")?
        .write_all(b"#!/bin/sh\nprintf 'stdin\\n'\n")?;
    let output = child.wait_with_output()?;
    let run = Run {
        code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    };
    // The omitted `--id` is auto-assigned from the locked Case state.
    let result = run.result()?;
    assert_eq!(result["experiments"]["EX-001"]["id"].as_str(), Some("EX-001"));

    let stored =
        ws.file(".zoo/debug/CASE-1/artifacts/experiments/EX-001/procedure");
    assert_eq!(fs::read_to_string(&stored)?, "#!/bin/sh\nprintf 'stdin\\n'\n");

    // The stored copy is executable as a procedure.
    ws.ok(&["experiment", "run", "EX-001"])?;
    let stdout = ws.file(
        ".zoo/debug/CASE-1/artifacts/experiments/EX-001/EX-001-A001/stdout.log",
    );
    assert_eq!(fs::read_to_string(stdout)?, "stdin\n");
    Ok(())
}

// ── Increments ───────────────────────────────────────────────────────────────

/// `case init --verify` materializes an Experiment that `experiment run`
/// executes, and points the Case criterion at it.
#[test]
fn init_verify_materializes_runnable_experiment() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&["--verify", "echo verified", "--verify-timeout", "5"])?;

    let status = ws.ok(&["case", "status", "--json"])?;
    let experiment = status["verify"]["experiment"]
        .as_str()
        .ok_or("verify experiment pointer")?;
    assert_eq!(experiment, "EX-001");
    assert_eq!(status["verify"]["command"].as_str(), Some("echo verified"));
    assert_eq!(status["verify"]["timeout_ms"].as_i64(), Some(5000));

    let metadata = ws.ok(&["experiment", "run", experiment])?;
    assert_eq!(metadata["exit_code"].as_i64(), Some(0));
    let stdout = ws.file(
        ".zoo/debug/CASE-1/artifacts/experiments/EX-001/EX-001-A001/stdout.log",
    );
    assert_eq!(fs::read_to_string(stdout)?, "verified\n");
    Ok(())
}

/// The pre-fix `--workspaces` spelling is rejected.
#[test]
fn case_init_rejects_plural_workspaces_flag() -> TestResult {
    let ws = Workspace::new()?;
    let root = ws.path().to_string_lossy().into_owned();
    let failure = ws.run(&[
        "--json",
        "case",
        "init",
        CASE_ID,
        "--title",
        "test",
        "--objective",
        "test objective",
        "--workspaces",
        root.as_str(),
    ])?;
    assert_eq!(failure.code, 2, "unexpected exit: {}", failure.stdout);
    assert!(
        failure.stderr.contains("--workspaces"),
        "stderr: {}",
        failure.stderr
    );
    Ok(())
}

/// A quoted leading `~` in `--case-dir` resolves against `HOME`.
#[test]
fn case_dir_expands_leading_tilde() -> TestResult {
    // A distinct `HOME` exercises the deliberate per-child override: the
    // tilde must resolve against the overridden directory, not the
    // workspace root the base environment pins.
    let env = TestEnv::new()?;
    let home = TempDir::new()?;
    let cwd = TempDir::new()?;
    let workspace = TempDir::new()?;
    let workspace = workspace.path().to_string_lossy().into_owned();
    let run = Workspace::run_with_home(
        &env,
        home.path(),
        cwd.path(),
        &[
            "--json",
            "case",
            "init",
            CASE_ID,
            "--title",
            "test",
            "--objective",
            "test objective",
            "--workspace",
            &workspace,
            "--case-dir",
            "~/nested/case",
        ],
    )?;
    let result = run.result()?;
    assert_eq!(result["case_id"].as_str(), Some(CASE_ID));
    assert!(home.path().join("nested/case/case.jsonl").is_file());
    assert!(!cwd.path().join("~").exists());
    Ok(())
}

/// A second `update-verify` plans a new Experiment, migrates the pointer,
/// and keeps the earlier Experiment in history.
#[test]
fn update_verify_migrates_pointer_and_keeps_history() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&["--verify", "true", "--verify-timeout", "1"])?;

    ws.ok(&[
        "case",
        "update-verify",
        "--command",
        "echo second",
        "--source",
        "user",
        "--timeout",
        "2.5",
    ])?;

    let status = ws.ok(&["case", "status", "--json"])?;
    assert_eq!(status["verify"]["experiment"].as_str(), Some("EX-002"));
    assert_eq!(status["verify"]["command"].as_str(), Some("echo second"));
    assert_eq!(status["verify"]["timeout_ms"].as_i64(), Some(2500));
    assert!(status["experiments"].get("EX-001").is_some());
    assert!(status["experiments"].get("EX-002").is_some());

    let log = fs::read_to_string(ws.file(".zoo/debug/CASE-1/case.jsonl"))?;
    let mut updated = Vec::new();
    for line in log.lines() {
        let event: Value = serde_json::from_str(line)?;
        if event["type"].as_str() == Some("case-verify-updated") {
            updated.push(event);
        }
    }
    assert_eq!(updated.len(), 2);
    assert_eq!(updated[0]["payload"]["experiment"].as_str(), Some("EX-001"));
    assert_eq!(updated[0]["payload"]["source"].as_str(), Some("user"));
    assert_eq!(updated[1]["payload"]["experiment"].as_str(), Some("EX-002"));
    assert_eq!(updated[1]["payload"]["source"].as_str(), Some("user"));
    Ok(())
}

/// Without a declared criterion the verification pointer stays null.
#[test]
fn status_verify_is_null_without_criterion() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    let status = ws.ok(&["case", "status", "--json"])?;
    assert!(status["verify"].is_null());
    Ok(())
}

/// The replayed log and `case status --json` agree on the verify pointer.
#[test]
fn replay_matches_status_verify() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&["--verify", "echo replay", "--verify-timeout", "0.5"])?;
    let status = ws.ok(&["case", "status", "--json"])?;

    let store = EventStore::new(&ws.file(".zoo/debug/CASE-1"));
    let (events, tail) = store.read_events(false)?;
    assert_eq!(tail, [] as [u8; 0]);
    let state = zdebug::model::replay(&events)?;
    assert_eq!(
        state.verify.as_deref(),
        status["verify"]["experiment"].as_str()
    );
    assert_eq!(state.to_dict()["verify"], json!({"experiment": "EX-001"}));
    Ok(())
}

/// `case status --json` exposes the lifecycle, criterion, and five tables.
#[test]
fn status_json_exposes_lifecycle_verify_and_tables() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&["--verify", "true", "--verify-timeout", "1"])?;
    let status = ws.ok(&["case", "status", "--json"])?;

    assert_eq!(status["lifecycle"].as_str(), Some("OPEN"));
    assert_eq!(status["verify"]["command"].as_str(), Some("true"));
    assert_eq!(status["verify"]["experiment"].as_str(), Some("EX-001"));
    assert_eq!(status["verify"]["timeout_ms"].as_i64(), Some(1000));
    for key in
        ["deliverables", "claims", "experiments", "evidence", "artifacts"]
    {
        assert!(status.get(key).is_some(), "missing status table: {key}");
    }
    Ok(())
}

/// `summary.md` renders the verification Experiment's declared limit.
#[test]
fn summary_renders_verify_timeout() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&["--verify", "true", "--verify-timeout", "1"])?;

    let summary = fs::read_to_string(ws.file(".zoo/debug/CASE-1/summary.md"))?;
    assert!(summary.contains("- Timeout: `1000 ms`"), "summary: {summary}");
    Ok(())
}

/// `case update-verify` without `--timeout` is rejected before any write.
#[test]
fn update_verify_requires_timeout() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;

    let failure = ws.run(&[
        "case",
        "update-verify",
        "--command",
        "true",
        "--source",
        "user",
    ])?;
    assert_eq!(failure.code, 2, "unexpected exit: {}", failure.stdout);
    assert!(failure.stderr.contains("--timeout"), "stderr: {}", failure.stderr);
    let status = ws.ok(&["case", "status", "--json"])?;
    assert!(status["verify"].is_null(), "status: {status}");
    Ok(())
}

/// A `sleep` that outlives its Experiment is killed and reported as a
/// `TIMED_OUT` business error, with the Attempt still recorded.
#[test]
fn experiment_run_times_out_with_business_error() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.write(
        "interpretations.json",
        r#"[{"when":"done","meaning":"observe"}]"#,
    )?;
    ws.write(
        "procedure.sh",
        "#!/bin/sh\nprintf 'started\\n'\nsleep 30 &\nwait\n",
    )?;
    ws.ok(&[
        "experiment",
        "plan",
        "--id",
        "EX-001",
        "--question",
        "observe",
        "--interpretations",
        "interpretations.json",
        "--script",
        "procedure.sh",
        "--timeout",
        "1",
    ])?;

    let failure = ws.run(&["experiment", "run", "EX-001", "--json"])?;
    assert_eq!(failure.code, 2, "stderr: {}", failure.stderr);
    let error = failure.error()?;
    assert_eq!(error["code"].as_str(), Some("TIMED_OUT"));

    let attempt_dir =
        ws.file(".zoo/debug/CASE-1/artifacts/experiments/EX-001/EX-001-A001");
    let execution: Value = serde_json::from_str(&fs::read_to_string(
        attempt_dir.join("execution.json"),
    )?)?;
    assert_eq!(execution["timed_out"], true);
    // Partial output produced before the kill is retained.
    assert_eq!(
        fs::read_to_string(attempt_dir.join("stdout.log"))?,
        "started\n"
    );

    let status = ws.ok(&["case", "status", "--json"])?;
    assert_eq!(
        status["experiments"]["EX-001"]["attempts"][0]["timed_out"],
        true
    );
    Ok(())
}

// ── Exit-code contract ───────────────────────────────────────────────────────

/// `--help`, `-h`, `--version`, and `-V` print to stdout and exit 0, while
/// missing subcommands exit 2 to stderr.
#[test]
fn help_version_and_missing_subcommand_exit_codes() -> TestResult {
    let ws = Workspace::new()?;
    for flag in ["--help", "-h"] {
        let run = ws.run(&[flag])?;
        assert_eq!(run.code, 0, "{flag} stderr: {}", run.stderr);
        assert!(run.stdout.contains("zdebug"), "{flag} stdout: {}", run.stdout);
        assert!(run.stdout.contains("doctor"));
        assert_eq!(run.stderr, "");
    }
    for flag in ["--version", "-V"] {
        let run = ws.run(&[flag])?;
        assert_eq!(run.code, 0, "{flag} stderr: {}", run.stderr);
        assert!(
            run.stdout.starts_with("zdebug "),
            "{flag} stdout: {}",
            run.stdout
        );
        assert_eq!(run.stderr, "");
    }
    for args in [&[][..], &["case"][..]] {
        let run = ws.run(args)?;
        assert_eq!(run.code, 2, "{args:?} stdout: {}", run.stdout);
        assert!(!run.stderr.is_empty(), "{args:?} expected stderr error");
    }
    Ok(())
}

/// Cross-option constraints (`--verify` without `--verify-timeout`,
/// `evidence add` missing or conflicting provenance) exit 2 with option names.
#[test]
fn cross_option_constraints_exit_two_on_stderr() -> TestResult {
    let ws = Workspace::new()?;
    let verify_err = ws.run(&[
        "case",
        "init",
        CASE_ID,
        "--title",
        "t",
        "--objective",
        "o",
        "--verify",
        "true",
    ])?;
    assert_eq!(verify_err.code, 2);
    assert!(
        verify_err.stderr.contains("--verify-timeout"),
        "stderr: {}",
        verify_err.stderr
    );

    let missing_prov =
        ws.run(&["evidence", "add", "--statement", "observed"])?;
    assert_eq!(missing_prov.code, 2);
    assert!(
        missing_prov.stderr.contains("--from-experiment")
            && missing_prov.stderr.contains("--source"),
        "stderr: {}",
        missing_prov.stderr
    );

    let both_prov = ws.run(&[
        "evidence",
        "add",
        "--statement",
        "observed",
        "--from-experiment",
        "EX-001",
        "--source",
        "external",
    ])?;
    assert_eq!(both_prov.code, 2);
    assert!(
        both_prov.stderr.contains("--from-experiment")
            && both_prov.stderr.contains("--source"),
        "stderr: {}",
        both_prov.stderr
    );
    Ok(())
}

/// The `--json` flag behaves identically before and after the subcommand.
#[test]
fn json_flag_is_position_independent() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    let leading = ws.run(&["--json", "case", "status"])?;
    let trailing = ws.run(&["case", "status", "--json"])?;
    assert_eq!(leading.code, 0, "leading --json failed: {}", leading.stderr);
    assert_eq!(trailing.code, 0, "trailing --json failed: {}", trailing.stderr);
    assert_eq!(leading.stdout, trailing.stdout);
    Ok(())
}

/// A business error exits 2 with a JSON error envelope on stderr.
#[test]
fn business_error_exits_two_with_json_envelope() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.ok(&["claim", "add", "--id", "CL-001", "--statement", "claim"])?;

    let failure = ws.run(&[
        "claim",
        "assess",
        "--claim",
        "CL-001",
        "--as",
        "supported",
        "--reason",
        "no evidence cited",
        "--json",
    ])?;
    assert_eq!(failure.code, 2);
    assert!(
        failure.stderr.contains("\"ok\":false"),
        "stderr: {}",
        failure.stderr
    );
    let payload = failure.error()?;
    assert_eq!(payload["code"].as_str(), Some("MISSING_SUPPORT"));
    assert!(failure.stdout.is_empty(), "stdout: {}", failure.stdout);
    Ok(())
}

/// Without `--json` the same business error is rendered for humans.
#[test]
fn business_error_without_json_renders_code() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.ok(&["claim", "add", "--id", "CL-001", "--statement", "claim"])?;

    let failure = ws.run(&[
        "claim",
        "assess",
        "--claim",
        "CL-001",
        "--as",
        "supported",
        "--reason",
        "no evidence cited",
    ])?;
    assert_eq!(failure.code, 2);
    assert!(
        failure.stderr.contains("error[MISSING_SUPPORT]"),
        "stderr: {}",
        failure.stderr
    );
    assert!(failure.stdout.is_empty(), "stdout: {}", failure.stdout);
    Ok(())
}

/// A `case init --verify` that cannot materialize its criterion reports
/// the already-created Case and how to recover rather than leaving the
/// caller to collide with `CASE_EXISTS` on retry.
#[test]
fn init_verify_setup_failure_reports_case_and_recovery() -> TestResult {
    let ws = Workspace::new()?;
    // A regular file as `TMPDIR` makes staging the verify script fail.
    let bogus_tmp = ws.file("not-a-dir");
    fs::write(&bogus_tmp, "")?;
    let root = ws.path().to_string_lossy().into_owned();

    let run = Workspace::run_with_tmpdir(
        &ws.env,
        &bogus_tmp,
        ws.path(),
        &[
            "--json",
            "case",
            "init",
            CASE_ID,
            "--title",
            "test",
            "--objective",
            "test objective",
            "--workspace",
            &root,
            "--verify",
            "echo verified",
            "--verify-timeout",
            "1",
        ],
    )?;
    let error = run.error()?;
    assert_eq!(error["code"].as_str(), Some("VERIFY_SETUP_FAILED"));
    let message = error["message"].as_str().ok_or("error message string")?;
    assert!(message.contains(CASE_ID), "message: {message}");
    assert!(message.contains("case update-verify"), "message: {message}");
    assert_eq!(error["details"]["case_id"].as_str(), Some(CASE_ID));

    // The Case survives without a verify pointer, so the retry collides.
    let status = ws.ok(&["case", "status", "--case-id", CASE_ID])?;
    assert!(status["verify"].is_null(), "status: {status}");
    let retry = ws.run(&[
        "--json",
        "case",
        "init",
        CASE_ID,
        "--title",
        "t",
        "--objective",
        "o",
    ])?;
    assert_eq!(retry.error()?["code"].as_str(), Some("CASE_EXISTS"));
    Ok(())
}

/// `doctor` reports environment diagnostics in both human and JSON modes.
#[test]
fn doctor_outputs_human_and_json_diagnostics() -> TestResult {
    let ws = Workspace::new()?;
    let human = ws.run(&["doctor"])?;
    assert_eq!(human.code, 0, "stderr: {}", human.stderr);
    assert!(human.stdout.contains("zdebug 环境诊断"));
    assert!(human.stdout.contains("工作目录:"));

    let json_report = ws.ok(&["doctor"])?;
    assert!(json_report["version"].is_string());
    assert!(json_report["cwd"].is_string());
    assert!(json_report["platform"].is_string());
    Ok(())
}

/// `case reopen`, `claim relate`, `artifact invalidate`, `evidence add --source`,
/// and `experiment run --env` work end-to-end across the CLI boundary.
#[test]
fn reopen_relate_invalidate_external_evidence_and_env_override() -> TestResult {
    let ws = Workspace::new()?;
    ws.init_case(&[])?;
    ws.ok(&["claim", "add", "--id", "CL-001", "--statement", "root"])?;
    ws.ok(&["claim", "add", "--id", "CL-002", "--statement", "detail"])?;
    let related = ws.ok(&[
        "claim",
        "relate",
        "--source",
        "CL-002",
        "--relation",
        "refines",
        "--target",
        "CL-001",
        "--reason",
        "narrower scope",
    ])?;
    assert_eq!(related["claim_relations"].as_array().map(Vec::len), Some(1));

    ws.write("note.txt", "artifact\n")?;
    let note = ws.file("note.txt");
    let note_str = note.to_str().ok_or("utf8 path")?;
    ws.ok(&[
        "artifact",
        "add",
        note_str,
        "--id",
        "AR-001",
        "--storage",
        "copy",
    ])?;
    let inv =
        ws.ok(&["artifact", "invalidate", "AR-001", "--reason", "superseded"])?;
    assert_eq!(inv["artifacts"]["AR-001"]["invalidated"], true);

    let ext = ws.ok(&[
        "evidence",
        "add",
        "--id",
        "EV-001",
        "--source",
        "user report",
        "--statement",
        "observed externally",
    ])?;
    assert_eq!(
        ext["evidence"]["EV-001"]["provenance"]["kind"].as_str(),
        Some("external")
    );

    ws.plan_experiment("#!/bin/sh\nprintf '%s' \"$CUSTOM_VAR\"\n")?;
    ws.ok(&["experiment", "run", "EX-001", "--env", "CUSTOM_VAR=hello"])?;
    let stdout = ws.file(
        ".zoo/debug/CASE-1/artifacts/experiments/EX-001/EX-001-A001/stdout.log",
    );
    assert_eq!(fs::read_to_string(stdout)?, "hello");

    ws.ok(&["case", "finalize"])?;
    ws.ok(&["case", "close", "--reason", "cancelled"])?;
    let reopened =
        ws.ok(&["case", "reopen", "--reason", "new evidence arrived"])?;
    assert_eq!(reopened["lifecycle"].as_str(), Some("OPEN"));

    // Human status output exercises pretty-printed JSON rendering.
    let human_status = ws.run(&["case", "status"])?;
    assert_eq!(human_status.code, 0, "stderr: {}", human_status.stderr);
    assert!(human_status.stdout.contains("\"case_id\": \"CASE-1\""));
    Ok(())
}

/// Invalid workspace, script, and interpretation arguments return structured
/// business errors.
#[test]
fn cli_handlers_report_input_validation_errors() -> TestResult {
    let ws = Workspace::new()?;
    let bad_ws = ws.run(&[
        "--json",
        "case",
        "init",
        CASE_ID,
        "--title",
        "t",
        "--objective",
        "o",
        "--workspace",
        "/nonexistent/zdebug/workspace",
    ])?;
    assert_eq!(bad_ws.error()?["code"].as_str(), Some("WORKSPACE_NOT_FOUND"));

    ws.init_case(&[])?;
    let missing_script = ws.run(&[
        "--json",
        "experiment",
        "plan",
        "--question",
        "q",
        "--interpretations",
        r#"[{"when":"done","meaning":"ok"}]"#,
        "--script",
        "missing.sh",
    ])?;
    assert_eq!(
        missing_script.error()?["code"].as_str(),
        Some("FILE_NOT_FOUND")
    );

    ws.write("proc.sh", "#!/bin/sh\nexit 0\n")?;
    let empty_interp = ws.run(&[
        "--json",
        "experiment",
        "plan",
        "--question",
        "q",
        "--interpretations",
        "[]",
        "--script",
        "proc.sh",
    ])?;
    assert_eq!(
        empty_interp.error()?["code"].as_str(),
        Some("MISSING_INTERPRETATIONS")
    );
    Ok(())
}
