//! Integration tests for the `zlog` CLI binary.
//!
//! These tests verify exit codes and basic CLI behavior by running
//! the compiled binary as an external process.  Fixture-based tests
//! use a temporary home directory to exercise `cmd_show`'s raw file
//! read path and the jq-filter pipeline, as well as the log-directory
//! check in `main()`.
//!
//! The `--help` tests inject a fake `HOME` so they never depend on a
//! real `~/.zoo/log` directory: the directory check runs after
//! CLI parsing, so `--help` is handled before any I/O check runs.

use std::fmt::Write as _;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use ztest::{TestEnv, TestResult};

/// Path to the `zlog` binary, set by `cargo test`.
const ZLOG_BIN: &str = env!("CARGO_BIN_EXE_zlog");

// ── Test Fixture ──────────────────────────────────────────────────────────────

/// A test fixture that provisions a temporary home directory with a
/// `~/.zoo/log/` folder containing mock JSONL log files.
///
/// The fixture is alive for the duration of the test (drop = cleanup).
struct TestFixture {
    /// Hermetic environment; its temp HOME backs the fake `~/.zoo/log/`.
    env: TestEnv,
}

impl TestFixture {
    /// Create a new fixture with a populated `~/.zoo/log/` directory.
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let env = TestEnv::new()?;
        let log_dir = env.zoo_log_dir();
        fs::create_dir_all(&log_dir)?;

        // ses-001: 4 log entries with different hook/level combinations
        let data_001 = concat!(
            r#"{"hook":"subagent-prompt","level":"info","event":"trigger","timestamp":"2025-01-09T12:00:00Z","sessionId":"ses-001"}"#,
            "\n",
            r#"{"hook":"json-error-nudge","level":"warn","event":"trigger","timestamp":"2025-01-09T12:01:00Z","sessionId":"ses-001","tool":"webfetch","pattern":"SyntaxError"}"#,
            "\n",
            r#"{"hook":"direct-work-nudge","level":"info","event":"trigger","timestamp":"2025-01-09T12:02:00Z","sessionId":"ses-001","tool":"edit"}"#,
            "\n",
            r#"{"hook":"post-subagent-nudge","level":"info","event":"trigger","timestamp":"2025-01-09T12:03:00Z","sessionId":"ses-001","todo_state":"pending","nudge":"beaver"}"#,
            "\n",
        );
        fs::write(log_dir.join("opencode-ses-001.log"), data_001)?;

        // ses-002: single entry for prefix-uniqueness, hosted on pi.
        let data_002 = concat!(
            r#"{"hook":"subagent-prompt","level":"info","event":"trigger","timestamp":"2025-01-09T14:00:00Z","sessionId":"ses-002"}"#,
            "\n",
        );
        fs::write(log_dir.join("pi-ses-002.log"), data_002)?;

        Ok(Self { env })
    }

    /// Build a `Command` that runs `zlog` inside the fixture's hermetic
    /// environment with `--no-color` (no ANSI escapes).
    fn zlog(&self) -> Command {
        let mut cmd = self.env.command(ZLOG_BIN);
        cmd.arg("--no-color");
        cmd
    }
}

// ── Basic CLI tests ──────────────────────────────────────────────────────────

#[test]
fn test_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZLOG_BIN).arg("--help").output()?;
    assert!(
        output.status.success(),
        "zlog --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("ZooKeeper"), "help should mention 'ZooKeeper'");
    Ok(())
}

#[test]
fn test_short_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZLOG_BIN).arg("-h").output()?;
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("ZooKeeper"));
    assert!(stdout.contains("-j, --json"));
    Ok(())
}

#[test]
fn test_show_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZLOG_BIN).args(["show", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zlog show --help should exit 0, got {}",
        output.status
    );
    Ok(())
}

#[test]
fn test_tail_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZLOG_BIN).args(["tail", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zlog tail --help should exit 0, got {}",
        output.status
    );
    Ok(())
}

#[test]
fn test_show_invalid_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    fs::create_dir_all(env.zoo_log_dir())?;
    let output = env
        .command(ZLOG_BIN)
        .args(["show", "nonexistent-session-xyz"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zlog show <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no unique log file"),
        "stderr should mention 'no unique log file', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_tail_invalid_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    fs::create_dir_all(env.zoo_log_dir())?;
    let output = env
        .command(ZLOG_BIN)
        .args(["tail", "nonexistent-session-xyz"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zlog tail <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no unique log file"),
        "stderr should mention 'no unique log file', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_no_subcommand_exits_1() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZLOG_BIN).output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "zlog with no subcommand should exit 1"
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("ZooKeeper"), "help should go to stdout");
    assert!(
        String::from_utf8_lossy(&output.stderr).is_empty(),
        "stderr should be empty on no-subcommand help"
    );
    Ok(())
}

#[test]
fn test_parse_errors_exit_2() -> TestResult {
    let env = TestEnv::new()?;
    for args in [
        &["--unknown-flag"][..],
        &["unknown-subcmd"][..],
        &["show"][..],
        &["tail"][..],
    ] {
        let output = env.command(ZLOG_BIN).args(args).output()?;
        assert_eq!(
            output.status.code(),
            Some(2),
            "args {args:?} should exit 2, stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            !String::from_utf8_lossy(&output.stderr).trim().is_empty(),
            "parse error should write to stderr for {args:?}"
        );
    }
    Ok(())
}

// ── Log-directory checks ──────────────────────────────────────────────────────

#[test]
fn test_log_dir_missing_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZLOG_BIN).args(["show", "ses-001"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "missing log dir should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("log directory"),
        "stderr should mention 'log directory', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_tail_log_dir_missing_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZLOG_BIN).args(["tail", "ses-001"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "missing log dir should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("log directory"),
        "stderr should mention 'log directory', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_show_invalid_with_fixture_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zlog().args(["show", "nonexistent-xyz"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no unique log file"),
        "stderr should mention 'no unique log file', got: {stderr}"
    );
    Ok(())
}

// ── cmd_show: raw (cat) path ─────────────────────────────────────────────────

#[test]
fn test_show_raw_all_lines() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zlog().args(["show", "ses-001", "--raw"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("subagent-prompt"),
        "raw output should contain first entry"
    );
    assert!(
        stdout.contains("json-error-nudge"),
        "raw output should contain second entry"
    );
    assert!(
        stdout.contains("direct-work-nudge"),
        "raw output should contain third entry"
    );
    assert!(
        stdout.contains("post-subagent-nudge"),
        "raw output should contain fourth entry"
    );
    assert_eq!(stdout.lines().count(), 4, "should have exactly 4 lines");
    Ok(())
}

#[test]
fn test_show_raw_prefix_matches() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zlog().args(["show", "ses-001", "--raw"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("subagent-prompt"));
    Ok(())
}

#[test]
fn test_show_raw_json_flag_disables_raw() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let output =
        fix.zlog().args(["show", "ses-001", "--raw", "--json"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            let parsed: Result<serde_json::Value, _> =
                serde_json::from_str(trimmed);
            assert!(
                parsed.is_ok(),
                "jq output should be valid JSON per line, got: {trimmed}"
            );
        }
    }
    Ok(())
}

// ── cmd_show: jq pipeline ────────────────────────────────────────────────────

/// Thin wrapper over [`zutil::jq_installed`].
fn jq_installed() -> bool {
    zutil::jq_installed()
}

#[test]
fn test_show_jq_no_filter() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let output = fix.zlog().args(["show", "ses-001"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.lines().count(), 4, "should output all 4 lines");
    Ok(())
}

#[test]
fn test_show_jq_with_hook_filter() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let output = fix
        .zlog()
        .args(["show", "ses-001", "--hook", "json-error-nudge"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("json-error-nudge"),
        "output should contain the matching hook"
    );
    assert!(
        !stdout.contains("subagent-prompt"),
        "output should NOT contain other hooks"
    );
    assert!(
        !stdout.contains("direct-work-nudge"),
        "output should NOT contain other hooks"
    );
    assert_eq!(
        stdout.lines().count(),
        1,
        "should have exactly 1 matching line"
    );
    Ok(())
}

#[test]
fn test_show_jq_with_level_filter() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let output =
        fix.zlog().args(["show", "ses-001", "--level", "warn"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("json-error-nudge"),
        "output should contain the warn entry"
    );
    assert!(
        !stdout.contains("subagent-prompt"),
        "output should NOT contain info entries"
    );
    assert_eq!(stdout.lines().count(), 1, "should have exactly 1 warn line");
    Ok(())
}

#[test]
fn test_show_jq_with_hook_and_level_filter() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let output = fix
        .zlog()
        .args([
            "show",
            "ses-001",
            "--hook",
            "direct-work-nudge",
            "--level",
            "info",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("direct-work-nudge"),
        "output should contain the matching entry"
    );
    assert!(
        !stdout.contains("subagent-prompt"),
        "output should NOT contain other hooks"
    );
    assert_eq!(
        stdout.lines().count(),
        1,
        "should have exactly 1 matching line"
    );
    Ok(())
}

#[test]
fn test_show_jq_with_event_filter() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let output =
        fix.zlog().args(["show", "ses-001", "--event", "trigger"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.lines().count(), 4, "all 4 lines have event=trigger");
    Ok(())
}

#[test]
fn test_show_jq_no_match_exits_0() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let output =
        fix.zlog().args(["show", "ses-001", "--level", "error"]).output()?;
    assert!(
        output.status.success(),
        "no-match should still exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.trim().is_empty(), "output should be empty, got: {stdout}");
    Ok(())
}

// ── cmd_show: resolve_session_path edge cases ────────────────────────────────

#[test]
fn test_show_raw_pi_hosted_session() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zlog().args(["show", "ses-002", "--raw"]).output()?;
    assert!(
        output.status.success(),
        "show pi-hosted ses-002 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("subagent-prompt"),
        "raw output should contain the pi-hosted entry"
    );
    Ok(())
}

#[test]
fn test_show_ambiguous_prefix_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zlog().args(["show", "ses-"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "ambiguous prefix should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no unique log file"),
        "stderr should mention 'no unique log file', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_show_absolute_path_resolved() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.zlog().args(["show", "/some/dir/ses-001", "--raw"]).output()?;
    assert!(
        output.status.success(),
        "directory-stripped path should resolve, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("subagent-prompt"));
    Ok(())
}

// ── cmd_show: error paths ──────────────────────────────────────────────────

#[test]
fn test_show_raw_unreadable_file_exits_1() -> TestResult {
    let fix = TestFixture::new()?;
    let log_path = fix.env.zoo_log_dir().join("opencode-ses-001.log");

    fs::set_permissions(&log_path, fs::Permissions::from_mode(0o000))?;

    let output = fix.zlog().args(["show", "ses-001", "--raw"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "unreadable file should exit 1, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Error: reading file"),
        "stderr should mention 'reading file', got: {stderr}"
    );

    fs::set_permissions(&log_path, fs::Permissions::from_mode(0o644))?;
    Ok(())
}

#[test]
fn test_show_jq_unreadable_file_exits_1() -> TestResult {
    if !jq_installed() {
        eprintln!("[SKIP] jq not installed");
        return Ok(());
    }
    let fix = TestFixture::new()?;
    let log_path = fix.env.zoo_log_dir().join("opencode-ses-001.log");

    fs::set_permissions(&log_path, fs::Permissions::from_mode(0o000))?;

    let output = fix.zlog().args(["show", "ses-001"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "unreadable file should exit 1, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("Error: opening file"),
        "stderr should mention 'opening file', got: {stderr}"
    );

    fs::set_permissions(&log_path, fs::Permissions::from_mode(0o644))?;
    Ok(())
}

// ── cmd_tail: spawn-error paths (PATH="" forces tail/grep lookup failure) ────

#[test]
fn test_tail_raw_spawn_error_exits_1() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zlog()
        .env("PATH", "")
        .args(["tail", "ses-001", "--raw"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "tail spawn error should exit 1, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("failed to spawn tail"),
        "stderr should mention 'failed to spawn tail', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_tail_jq_tail_spawn_error_exits_1() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.zlog().env("PATH", "").args(["tail", "ses-001"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "tail spawn error (jq path) should exit 1, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("failed to spawn tail"),
        "stderr should mention 'failed to spawn tail', got: {stderr}"
    );
    Ok(())
}

// ── cmd_tail: raw path (spawn + write + kill, process-group managed) ────────

/// Drop guard that kills a process group on drop (panic-safe cleanup).
struct ProcessGroupGuard {
    pgid: i32,
    killed: bool,
}

impl ProcessGroupGuard {
    const fn new(pgid: i32) -> Self {
        Self { pgid, killed: false }
    }

    /// Mark the guard as disarmed — the kill has already been performed.
    const fn disarm(&mut self) {
        self.killed = true;
    }
}

impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        if !self.killed {
            let _ = Command::new("kill")
                .args(["-TERM", &format!("-{}", self.pgid)])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

/// Kill a process group by PGID using the safe `kill` command.
fn kill_process_group(pgid: i32) {
    let _ = Command::new("kill")
        .args(["-TERM", &format!("-{pgid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Send SIGINT to a process group so `zlog` catches it and exits cleanly.
fn interrupt_process_group(pgid: i32) {
    let _ = Command::new("kill")
        .args(["-INT", &format!("-{pgid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Wait for a child to exit, polling until `timeout` elapses.
fn wait_with_timeout(
    child: &mut std::process::Child,
    timeout: Duration,
) -> Option<std::process::ExitStatus> {
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) => {
                if start.elapsed() > timeout {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    }
}

#[test]
fn test_tail_raw_new_line_appended() -> TestResult {
    let fix = TestFixture::new()?;

    let mut cmd = fix.zlog();
    cmd.args(["tail", "ses-001", "--raw"]);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.process_group(0);

    let mut child = cmd.spawn()?;
    let pgid = child.id().cast_signed();
    let mut guard = ProcessGroupGuard::new(pgid);

    let mut child_stdout =
        child.stdout.take().ok_or("missing piped stdout on child")?;
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 4096];
        loop {
            match child_stdout.read(&mut buf) {
                Ok(n) if n > 0 => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Ok(_) | Err(_) => break,
            }
        }
    });

    std::thread::sleep(Duration::from_millis(50));

    let new_line = concat!(
        r#"{"hook":"new-event","level":"info","event":"test","#,
        r#""timestamp":"2025-01-09T13:00:00Z","sessionId":"ses-001"}"#,
        "\n",
    );
    let log_path = fix.env.zoo_log_dir().join("opencode-ses-001.log");
    let mut f = fs::OpenOptions::new().append(true).open(&log_path)?;
    f.write_all(new_line.as_bytes())?;
    drop(f);

    let start = Instant::now();
    let timeout = Duration::from_secs(5);
    let poll_interval = Duration::from_millis(50);
    let mut accumulated = Vec::new();
    let found = loop {
        match rx.recv_timeout(poll_interval) {
            Ok(data) => {
                accumulated.extend_from_slice(&data);
                if accumulated
                    .windows(b"new-event".len())
                    .any(|w| w == b"new-event")
                {
                    break true;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if start.elapsed() > timeout {
                    break false;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break false,
        }
    };

    interrupt_process_group(pgid);
    let status = wait_with_timeout(&mut child, Duration::from_secs(5));
    if status.is_none() {
        kill_process_group(pgid);
        let _ = child.wait();
    }
    guard.disarm();

    let stdout_content = String::from_utf8_lossy(&accumulated);

    assert!(
        found || stdout_content.contains("new-event"),
        "tail --raw should have emitted the appended line, got stdout: {stdout_content}",
    );
    assert!(
        status.is_some_and(|s| s.success()),
        "zlog tail --raw should exit cleanly after SIGINT, got {status:?}"
    );
    assert!(
        !stdout_content.contains("subagent-prompt"),
        "tail -n 0 should NOT output existing lines, got: {stdout_content}"
    );
    Ok(())
}

// ── cmd_tail: jq pipeline (spawn + stream + Ctrl-C cleanup) ────────────────

#[test]
fn test_tail_jq_pipeline_streams_filtered_lines() -> TestResult {
    let fix = TestFixture::new()?;

    let mut cmd = fix.zlog();
    cmd.args([
        "tail",
        "ses-001",
        "--hook",
        "new-event",
        "--level",
        "info",
        "--event",
        "test",
    ]);
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.process_group(0);

    let mut child = cmd.spawn()?;
    let pgid = child.id().cast_signed();
    let mut guard = ProcessGroupGuard::new(pgid);

    let mut child_stdout =
        child.stdout.take().ok_or("missing piped stdout on child")?;
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 4096];
        loop {
            match child_stdout.read(&mut buf) {
                Ok(n) if n > 0 => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Ok(_) | Err(_) => break,
            }
        }
    });

    std::thread::sleep(Duration::from_millis(100));

    let mut payload = String::new();
    for i in 0..4000 {
        writeln!(
            payload,
            r#"{{"hook":"new-event","level":"info","event":"test","n":{i}}}"#
        )?;
    }
    let log_path = fix.env.zoo_log_dir().join("opencode-ses-001.log");
    let mut f = fs::OpenOptions::new().append(true).open(&log_path)?;
    f.write_all(payload.as_bytes())?;
    drop(f);

    let start = Instant::now();
    let timeout = Duration::from_secs(10);
    let poll_interval = Duration::from_millis(50);
    let mut accumulated = Vec::new();
    let found = loop {
        match rx.recv_timeout(poll_interval) {
            Ok(data) => {
                accumulated.extend_from_slice(&data);
                if accumulated
                    .windows(b"new-event".len())
                    .any(|w| w == b"new-event")
                {
                    break true;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if start.elapsed() > timeout {
                    break false;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break false,
        }
    };

    interrupt_process_group(pgid);
    let status = wait_with_timeout(&mut child, Duration::from_secs(5));
    if status.is_none() {
        kill_process_group(pgid);
        let _ = child.wait();
    }
    guard.disarm();

    assert!(found, "tail jq pipeline should stream the appended lines");
    assert!(
        status.is_some_and(|s| s.success()),
        "zlog tail should exit cleanly after SIGINT, got {status:?}"
    );
    Ok(())
}
