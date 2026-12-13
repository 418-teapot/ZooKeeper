//! Integration tests for the `ztrace` CLI binary.
//!
//! These tests verify exit codes and CLI behavior by running the
//! compiled binary as an external process.  Fixture-based tests use a
//! temporary SQLite database to exercise the `steps`, `tokens`,
//! `show`, and `export` subcommands.
//!
//! Three data sources are simulated via the fixture: a SQLite database,
//! a `ZooKeeper` JSONL log (`~/.zoo/log/`), and the main opencode
//! key=value log (`~/.local/share/opencode/log/opencode.log`).

use std::fs;
use std::path::Path;
use std::process::Command;

use rusqlite::Connection;
use tempfile::TempDir;
use ztest::{TestEnv, TestResult};

/// Path to the `ztrace` binary, set by `cargo test`.
const ZTRACE_BIN: &str = env!("CARGO_BIN_EXE_ztrace");

/// A DB path that is guaranteed not to exist.
const NO_DB: &str = "/tmp/ztrace-test-nonexistent.db";

// ── Basic CLI tests ──────────────────────────────────────────────────────────

#[test]
fn test_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).arg("--help").output()?;
    assert!(
        output.status.success(),
        "ztrace --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("ZooKeeper"), "help should mention 'ZooKeeper'");
    assert!(stdout.contains("tokens"), "help should show 'tokens' subcommand");
    Ok(())
}

#[test]
fn test_tokens_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).args(["tokens", "--help"]).output()?;
    assert!(
        output.status.success(),
        "ztrace tokens --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("SESSION_ID"),
        "tokens --help should mention SESSION_ID positional arg"
    );
    Ok(())
}

#[test]
fn test_no_subcommand_exits_1() -> TestResult {
    // No subcommand given → print help and exit 1 (consistent with
    // zfind, zinspect, zlog)
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "ztrace with no args should exit 1, got {:?}",
        output.status.code()
    );
    assert!(
        !String::from_utf8_lossy(&output.stdout).trim().is_empty(),
        "ztrace with no args should print help to stdout"
    );
    Ok(())
}

#[test]
fn test_parse_errors_exit_2() -> TestResult {
    let env = TestEnv::new()?;
    for args in [
        &["--unknown-flag"][..],
        &["unknown-subcmd"][..],
        &["--host", "bogus", "show", "ses-001"][..],
        &["export", "ses-001", "--format", "bogus"][..],
        &["steps", "ses-001", "--min-cache-drop", "bad"][..],
        &["steps", "ses-001", "--hook-overlays=maybe"][..],
    ] {
        let output = env.command(ZTRACE_BIN).args(args).output()?;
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

#[test]
fn test_tokens_no_session_exits_2() -> TestResult {
    // tokens requires a session_id positional arg; exit 2 when
    // a required positional argument is missing.
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).arg("tokens").output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "ztrace tokens with no session should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("SESSION_ID"),
        "stderr should mention SESSION_ID, got: {stderr}"
    );
    Ok(())
}

// ── Steps subcommand tests ────────────────────────────────────────────────────

#[test]
fn test_steps_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).args(["steps", "--help"]).output()?;
    assert!(
        output.status.success(),
        "ztrace steps --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("SESSION_ID"),
        "steps --help should mention SESSION_ID positional arg"
    );
    assert!(
        stdout.contains("min-cache-drop"),
        "steps --help should mention --min-cache-drop"
    );
    assert!(
        stdout.contains("hook-overlays"),
        "steps --help should mention --hook-overlays"
    );
    Ok(())
}

#[test]
fn test_steps_no_session_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).arg("steps").output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "ztrace steps with no session should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("SESSION_ID"),
        "stderr should mention SESSION_ID, got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_steps_invalid_session_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.ztrace().args(["steps", "nonexistent-session"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "ztrace steps <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention 'no session found matching', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_steps_ambiguous_prefix_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["steps", "ses-"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "ztrace steps ambiguous prefix should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("ambiguous session ID prefix"),
        "stderr should mention 'ambiguous session ID prefix', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_steps_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["steps", "ses-001"]).output()?;
    assert!(
        output.status.success(),
        "steps ses-001 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Table title
    assert!(
        stdout.contains("Step Token Timeline"),
        "table output should contain title, got: {stdout}"
    );
    // Column headers
    assert!(
        stdout.contains("Step"),
        "table output should contain Step column, got: {stdout}"
    );
    assert!(
        stdout.contains("Cache Read"),
        "table output should contain Cache Read column, got: {stdout}"
    );
    assert!(
        stdout.contains("Cache%"),
        "table output should contain Cache% column, got: {stdout}"
    );
    // The Model column appears because msg-002 carries a modelID; the
    // second step shows the flat model value (no provider recorded).
    assert!(
        stdout.contains("Model"),
        "table output should contain Model column, got: {stdout}"
    );
    assert!(
        stdout.contains("gpt-4"),
        "table output should show the step model, got: {stdout}"
    );
    // Step indices should appear
    assert!(
        stdout.contains('1'),
        "output should contain step index 1, got: {stdout}"
    );
    assert!(
        stdout.contains('2'),
        "output should contain step index 2, got: {stdout}"
    );
    // Summary row
    assert!(
        stdout.contains("Total"),
        "output should contain Total summary row, got: {stdout}"
    );
    // Hook events from log file should appear (hook_overlays enabled by default)
    assert!(
        stdout.contains("subagent-prompt"),
        "output should contain hook name from log, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_steps_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["steps", "ses-001", "--json"]).output()?;
    assert!(
        output.status.success(),
        "steps ses-001 --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;

    // Top-level keys
    assert!(parsed.get("steps").is_some(), "JSON should contain steps array");
    assert!(
        parsed.get("summary").is_some(),
        "JSON should contain summary object"
    );

    // steps array should have 2 entries (ses-001 has 2 step-finish parts)
    let steps = parsed["steps"].as_array().ok_or("expected steps array")?;
    assert_eq!(steps.len(), 2, "should have 2 steps");

    // First step
    assert_eq!(steps[0]["step"], 1);
    assert_eq!(steps[0]["session_id"], "ses-001");
    assert!(
        (steps[0]["cache_read"].as_f64().unwrap_or(0.0) - 30.0).abs() < 0.1,
        "cache_read should be ~30"
    );
    assert!(
        (steps[0]["input_tokens"].as_f64().unwrap_or(0.0) - 100.0).abs() < 0.1,
        "input_tokens should be ~100"
    );
    assert!(
        (steps[0]["output_tokens"].as_f64().unwrap_or(0.0) - 50.0).abs() < 0.1,
        "output_tokens should be ~50"
    );
    // Restored real fields: reasoning tokens, finish reason and the
    // message-time duration (msg-001 time 1715000010000→1715000015000).
    assert!(
        (steps[0]["reasoning_tokens"].as_f64().unwrap_or(0.0) - 5.0).abs()
            < 0.1,
        "reasoning_tokens should be ~5"
    );
    assert_eq!(
        steps[0]["reason"].as_str().ok_or("expected reason str")?,
        "completed",
        "reason should come from the step-finish part"
    );
    assert!(
        (steps[0]["duration_sec"].as_f64().unwrap_or(0.0) - 5.0).abs() < 0.1,
        "duration_sec should be ~5s from the message time delta"
    );

    // Check second step (has tool "read" from part-005)
    assert_eq!(steps[1]["step"], 2);
    assert!(
        steps[1]["cache_pct"].as_f64().unwrap_or(0.0) > 0.0,
        "cache_pct should be > 0"
    );
    assert!(
        (steps[1]["reasoning_tokens"].as_f64().unwrap_or(0.0) - 12.0).abs()
            < 0.1,
        "second step reasoning_tokens should be ~12"
    );
    assert_eq!(
        steps[1]["reason"].as_str().ok_or("expected reason str")?,
        "tool_use",
        "second step reason should come from its step-finish part"
    );
    let tools = steps[1]["tools"].as_array().ok_or("expected tools array")?;
    assert!(
        tools.iter().any(|t| t.as_str() == Some("read")),
        "step 2 should have 'read' tool"
    );
    // The model comes from the owning message data: msg-001 (a user
    // message) records none, msg-002 records the flat `modelID` `gpt-4`.
    assert!(
        steps[0].get("model").is_none(),
        "step 1 has no model (owning message records none)"
    );
    assert_eq!(
        steps[1]["model"].as_str().ok_or("expected model str")?,
        "gpt-4",
        "step 2 model should come from its owning message data"
    );

    // Hooks should be present (hook_overlays enabled by default)
    let hooks0 = steps[0]["hooks"].as_array().ok_or("expected hooks array")?;
    assert_eq!(hooks0.len(), 1, "step 1 should have 1 hook");
    assert_eq!(hooks0[0], "subagent-prompt");

    let hooks1 = steps[1]["hooks"].as_array().ok_or("expected hooks array")?;
    assert_ne!(hooks1.as_slice(), &[] as &[serde_json::Value]);

    // Summary structure
    let summary = &parsed["summary"];
    assert_eq!(
        summary["total_steps"].as_u64().unwrap_or(0),
        2,
        "total_steps should be 2"
    );
    assert!(
        summary["total_input"].as_f64().unwrap_or(0.0) > 0.0,
        "total_input should be > 0"
    );
    assert!(
        summary["total_hooks"].as_u64().unwrap_or(0) > 0,
        "total_hooks should be > 0"
    );
    Ok(())
}

#[test]
fn test_steps_hook_overlays_false() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .ztrace()
        .args(["steps", "ses-001", "--hook-overlays", "false"])
        .output()?;
    assert!(
        output.status.success(),
        "steps with hook_overlays false should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Table output with no hook data — column still present but empty
    assert!(
        stdout.contains("Step Token Timeline"),
        "table output should contain title, got: {stdout}"
    );
    // Hook name should NOT appear
    assert!(
        !stdout.contains("subagent-prompt"),
        "output should not contain hook name when overlays disabled, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_steps_pi_hosted_session_finds_zoo_log() -> TestResult {
    let fix = TestFixture::new()?;
    // ses-002 has no step-finish parts, but its zoo log lives in the
    // `pi-ses-002.log` file. `show` must resolve the session log through
    // the pi prefix and surface the zoo events in the timeline.
    let output = fix.ztrace().args(["show", "ses-002", "--json"]).output()?;
    assert!(
        output.status.success(),
        "show pi-hosted ses-002 should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("JSON output should be an array")?;
    let sources: Vec<&str> = events
        .iter()
        .filter_map(|ev| ev.get("source").and_then(|v| v.as_str()))
        .collect();
    assert!(
        sources.contains(&"zoo"),
        "pi-hosted session should surface zoo events, got: {sources:?}"
    );
    Ok(())
}

#[test]
fn test_show_attaches_usage_duration_to_assistant_reply() -> TestResult {
    // The LLM-duration pipeline restore: the `Usage.duration_ms` of an
    // assistant message (OpenCode msg-002: 1715000020000→1715000025000)
    // must surface as `[5.0s]` — i.e. `duration_sec` — on the matching
    // `assistant_reply` timeline row, keyed by the shared message id.
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["show", "ses-001", "--json"]).output()?;
    assert!(
        output.status.success(),
        "show ses-001 --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("JSON output should be an array")?;
    let reply = events
        .iter()
        .find(|ev| {
            ev.get("type").and_then(|v| v.as_str()) == Some("assistant_reply")
                && ev.get("message_id").and_then(|v| v.as_str())
                    == Some("msg-002")
        })
        .ok_or("no assistant_reply row for msg-002")?;
    assert!(
        (reply["duration_sec"].as_f64().unwrap_or(0.0) - 5.0).abs() < 0.1,
        "assistant reply should carry the usage duration, got: {reply}"
    );
    // The usage event itself exports the message id and duration_ms.
    let usage = events
        .iter()
        .find(|ev| {
            ev.get("type").and_then(|v| v.as_str()) == Some("usage")
                && ev
                    .get("detail")
                    .and_then(|d| d.get("message_id"))
                    .and_then(|v| v.as_str())
                    == Some("msg-002")
        })
        .ok_or("no usage event for msg-002 in timeline")?;
    assert_eq!(
        usage["detail"]["message_id"].as_str().ok_or("expected message_id")?,
        "msg-002"
    );
    assert_eq!(usage["detail"]["duration_ms"].as_i64().unwrap_or(0), 5_000);
    Ok(())
}

#[test]
fn test_pi_show_assistant_reply_has_no_duration() -> TestResult {
    // pi reports no per-message duration: assistant reply rows must carry
    // neither a `duration_sec` nor a misleading 0.
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["show", PI_UUID, "--json"]).output()?;
    assert!(
        output.status.success(),
        "show pi session should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("JSON output should be an array")?;
    for ev in events.iter().filter(|ev| {
        ev.get("type").and_then(|v| v.as_str()) == Some("assistant_reply")
    }) {
        assert!(
            ev.get("duration_sec").is_none(),
            "pi assistant reply must not get a fabricated duration, got: {ev}"
        );
    }
    // The pi usage detail must not fabricate a duration either.
    for ev in events
        .iter()
        .filter(|ev| ev.get("type").and_then(|v| v.as_str()) == Some("usage"))
    {
        assert!(
            ev.get("detail").and_then(|d| d.get("duration_ms")).is_none(),
            "pi usage must not fabricate a duration_ms, got: {ev}"
        );
    }
    Ok(())
}

#[test]
fn test_pi_steps_table_duration_shows_unknown_dash() -> TestResult {
    // pi records no duration_ms and its per-step time_created equals
    // time_updated: the Duration cell must show a dash ("—") instead of a
    // misleading 0 that looks like a real zero-length turn.
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["steps", PI_UUID]).output()?;
    assert!(
        output.status.success(),
        "steps pi session (table) should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains('—'),
        "pi Duration column should show the unknown dash, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_pi_steps_json_duration_is_null() -> TestResult {
    // JSON must emit `duration_sec: null` (unknown) for pi steps instead
    // of a fabricated 0.
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["steps", PI_UUID, "--json"]).output()?;
    assert!(
        output.status.success(),
        "steps pi session should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    let steps = parsed["steps"].as_array().ok_or("expected steps array")?;
    assert_eq!(steps.len(), 2, "one step per usage event");
    for step in steps {
        assert!(
            step["duration_sec"].is_null(),
            "pi step duration_sec must be null (unknown), got: {step}"
        );
    }
    assert!(
        parsed["summary"]["total_duration_sec"].is_null(),
        "pi summary total_duration_sec must be null (unknown), got: {}",
        parsed["summary"]["total_duration_sec"]
    );
    Ok(())
}

#[test]
fn test_show_table_surfaces_assistant_reply_duration_marker() -> TestResult {
    // End-to-end restore check: the compact ops summary must render the
    // provider duration as `[5.0s]` on the msg-002 assistant line.
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["show", "ses-001"]).output()?;
    assert!(
        output.status.success(),
        "show ses-001 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("[5.0s]"),
        "assistant reply line should show the [5.0s] duration marker, \
         got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_steps_min_cache_drop_no_steps_remaining() -> TestResult {
    let fix = TestFixture::new()?;
    // All steps have positive delta_cache (10 and 50), so no step satisfies
    // delta_cache < -threshold for any positive threshold.
    let output = fix
        .ztrace()
        .args(["steps", "ses-001", "--min-cache-drop", "1"])
        .output()?;
    assert!(
        output.status.success(),
        "steps with --min-cache-drop should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("No steps to display"),
        "output should indicate no steps after filtering, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_steps_min_cache_drop_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .ztrace()
        .args(["steps", "ses-001", "--min-cache-drop", "1", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "steps with --min-cache-drop --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    // Empty steps array
    let steps = parsed["steps"].as_array().ok_or("expected steps array")?;
    assert!(steps.is_empty(), "steps should be empty after filter");
    // Summary with 0 steps
    let summary = &parsed["summary"];
    assert_eq!(
        summary["total_steps"].as_u64().unwrap_or(999),
        0,
        "total_steps should be 0"
    );
    Ok(())
}

#[test]
fn test_steps_min_cache_drop_with_overlays_disabled() -> TestResult {
    // Combining `--hook-overlays false` with `--min-cache-drop`: the filter
    // must run without touching the (empty) hook map. The zoo log is not
    // resolved or parsed on this path.
    let fix = TestFixture::new()?;
    let output = fix
        .ztrace()
        .args([
            "steps",
            "ses-001",
            "--hook-overlays",
            "false",
            "--min-cache-drop",
            "1",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "steps with overlays disabled + filter should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("No steps to display"),
        "output should indicate no steps after filtering, got: {stdout}"
    );
    assert!(
        !stdout.contains("subagent-prompt"),
        "hook names must not appear when overlays are disabled, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_steps_empty_session() -> TestResult {
    let fix = TestFixture::new()?;
    // ses-002 has no step-finish parts → empty result
    let output = fix.ztrace().args(["steps", "ses-002"]).output()?;
    assert!(
        output.status.success(),
        "steps ses-002 (no steps) should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("No steps to display"),
        "empty session should show no steps message, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_tokens_invalid_session_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZTRACE_BIN)
        .args(["--db", NO_DB, "tokens", "nonexistent-session"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "ztrace tokens <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention 'no session found matching', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_tokens_json_invalid_session_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZTRACE_BIN)
        .args(["--db", NO_DB, "--json", "tokens", "nonexistent"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "ztrace --json tokens <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention 'no session found matching', got: {stderr}"
    );
    Ok(())
}

// ── Test Fixture ──────────────────────────────────────────────────────────────

/// A test fixture that provisions a temporary SQLite database and a home
/// directory with a `~/.zoo/log/` folder containing JSONL log files and
/// the main opencode log at `<ZOO_OPENCODE_DATA_DIR>/log/opencode.log`.
///
/// The fixture is alive for the duration of the test (drop = cleanup).
struct TestFixture {
    /// Hermetic environment; HOME backs the fake logs and the opencode data
    /// dir holds the fixture DB.
    env: TestEnv,
    /// Absolute path to the SQLite database file.
    db_path: String,
}

impl TestFixture {
    /// Create a new fixture with a populated database and log files.
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let env = TestEnv::new()?.with_columns(200);

        // Create log directory structure: ~/.zoo/log/
        let log_dir = env.zoo_log_dir();
        fs::create_dir_all(&log_dir)?;

        // Create opencode log directory: <data dir>/log/
        let opencode_log_dir = env.opencode_data().join("log");
        fs::create_dir_all(&opencode_log_dir)?;

        let db_path = env.opencode_data().join("opencode.db");
        let db_path_str = db_path.to_string_lossy().to_string();

        Self::create_db(&db_path)?;
        Self::create_log_file(
            &log_dir.join("opencode-ses-001.log"),
            "ses-001",
        )?;
        // A pi-hosted session log: resolution must find it via the `pi-`
        // prefix even though it is not an opencode session.
        Self::create_log_file(&log_dir.join("pi-ses-002.log"), "ses-002")?;
        Self::create_opencode_log_file(&opencode_log_dir.join("opencode.log"))?;

        Ok(Self { env, db_path: db_path_str })
    }

    /// Build a `Command` that runs `ztrace` against the fixture database.
    /// The harness pins HOME so log resolution stays hermetic, and COLUMNS
    /// to 200 so the wide table columns are exercised by default.
    fn ztrace(&self) -> Command {
        let mut cmd = self.env.command(ZTRACE_BIN);
        cmd.args(["--db", &self.db_path, "--no-color"]);
        cmd
    }

    // ── Database setup ────────────────────────────────────────────────────

    fn seed_ses_001_messages(
        conn: &Connection,
    ) -> Result<(), Box<dyn std::error::Error>> {
        // msg-000 (user prompt)
        zutil::test_db::insert_message(
            conn,
            "msg-000",
            "ses-001",
            "user",
            1,
            1_715_000_009_000,
            r#"{"time":{"created":1715000009000},"text":"fix the auth middleware bug"}"#,
        )?;

        // msg-001 (assistant usage step 1, no model recorded)
        zutil::test_db::insert_message(
            conn,
            "msg-001",
            "ses-001",
            "assistant",
            2,
            1_715_000_010_000,
            concat!(
                r#"{"agent":"beaver","time":{"created":1715000010000,"completed":1715000015000},"#,
                r#""content":[],"finish":"completed","cost":0.005,"#,
                r#""tokens":{"input":100,"output":50,"cache":{"read":30,"write":10},"reasoning":5}}"#,
            ),
        )?;

        // msg-002 (assistant with tool → tool_use role_class)
        zutil::test_db::insert_message(
            conn,
            "msg-002",
            "ses-001",
            "assistant",
            3,
            1_715_000_020_000,
            concat!(
                r#"{"agent":"beaver","model":{"id":"gpt-4"},"#,
                r#""time":{"created":1715000020000,"completed":1715000025000},"#,
                r#""content":[],"finish":"tool_use","cost":0.008,"#,
                r#""tokens":{"input":200,"output":100,"cache":{"read":80,"write":20},"reasoning":12}}"#,
            ),
        )?;
        zutil::test_db::insert_part(
            conn,
            &zutil::test_db::PartRow {
                message_id: "msg-002",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "text",
                call_id: None,
                time_created: 1_715_000_020_000,
                time_updated: 1_715_000_020_000,
                data: r#"{"type":"text","text":"Let me check the middleware file for auth issues"}"#,
            },
        )?;
        zutil::test_db::insert_part(
            conn,
            &zutil::test_db::PartRow {
                message_id: "msg-002",
                session_id: "ses-001",
                ordinal: 1,
                part_type: "tool",
                call_id: Some("part-005"),
                time_created: 1_715_000_021_000,
                time_updated: 1_715_000_021_000,
                data: concat!(
                    r#"{"type":"tool","id":"part-005","name":"read","#,
                    r#""state":{"status":"completed","input":{"filePath":"src/auth.ts"},"#,
                    r#""content":[{"type":"text","text":"// auth middleware code"}]},"#,
                    r#""time":{"created":1715000021000,"completed":1715000021000}}"#,
                ),
            },
        )?;
        Ok(())
    }

    fn create_db(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
        let conn = Connection::open(path)?;

        zutil::test_db::create_common_tables(&conn)?;

        // ── ses-001 (root, "auth middleware debug") ───────────────────────
        zutil::test_db::seed_common_sessions(&conn)?;
        Self::seed_ses_001_messages(&conn)?;

        // msg-003 (assistant without tool → "assistant" role_class)
        zutil::test_db::insert_message(
            &conn,
            "msg-003",
            "ses-001",
            "assistant",
            4,
            1_715_000_030_000,
            r#"{"agent":"beaver","model":{"id":"gpt-4"},"content":[]}"#,
        )?;
        zutil::test_db::insert_part(
            &conn,
            &zutil::test_db::PartRow {
                message_id: "msg-003",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "text",
                call_id: None,
                time_created: 1_715_000_030_000,
                time_updated: 1_715_000_030_000,
                data: r#"{"type":"text","text":"I found the issue in the auth middleware ordering"}"#,
            },
        )?;

        // msg-004 (synthetic message)
        zutil::test_db::insert_message(
            &conn,
            "msg-004",
            "ses-001",
            "synthetic",
            5,
            1_715_000_040_000,
            r#"{"time":{"created":1715000040000},"text":"The auth middleware fix has been applied"}"#,
        )?;

        // ── ses-003 (child of ses-001, no messages) ───────────────────────
        zutil::test_db::insert_session(
            &conn,
            &zutil::test_db::SessionRow {
                id: "ses-003",
                parent_id: Some("ses-001"),
                title: "auth retry",
                slug: "auth-retry",
                agent: "beaver",
                directory: "/app",
                model: r#"{"id":"deepseek-v4","providerID":"deepseek"}"#,
                time_created: 1_715_000_400_000,
                time_updated: 1_715_000_500_000,
                cost: 0.004,
                tokens_input: 100,
                tokens_output: 50,
                tokens_reasoning: 0,
                tokens_cache_read: 0,
                tokens_cache_write: 0,
            },
        )?;

        conn.close().map_err(|(_, e)| e)?;
        Ok(())
    }

    // ── Zoo JSONL log setup ─────────────────────────────────────────────

    fn create_log_file(path: &Path, session_id: &str) -> std::io::Result<()> {
        // Timestamps are aligned with step time_created values:
        //   Step 1 (part-002, msg-001): 2024-05-06T12:53:30.000000Z
        //   Step 2 (part-004, msg-002): 2024-05-06T12:53:40.000000Z
        let lines = match session_id {
            "ses-001" => vec![
                // Before step 1 → matched to step 1
                r#"{"hook":"subagent-prompt","event":"trigger","level":"info","timestamp":"2024-05-06T12:53:25Z","sessionId":"ses-001"}"#,
                // Between step 1 and step 2 → matched to step 2
                r#"{"hook":"json-error-nudge","event":"trigger","level":"warn","timestamp":"2024-05-06T12:53:36Z","sessionId":"ses-001","tool":"webfetch","pattern":"SyntaxError"}"#,
                // After step 2 → matched to last step (step 2)
                r#"{"hook":"context-metrics","event":"check","level":"info","timestamp":"2024-05-06T12:53:45Z","sessionId":"ses-001","estimated_tokens":1500}"#,
            ],
            // pi-hosted session: the log lives in `pi-ses-002.log`.
            "ses-002" => vec![
                r#"{"hook":"subagent-prompt","event":"trigger","level":"info","timestamp":"2024-05-06T12:54:00Z","sessionId":"ses-002"}"#,
            ],
            _ => vec![],
        };

        let content = lines.join("\n");
        if !content.is_empty() {
            fs::write(path, &content)?;
        }
        Ok(())
    }

    // ── Opencode key=value log setup ─────────────────────────────────────

    /// Create the main opencode `key=value` log file at the expected path.
    ///
    /// Format: `shlex`-compatible `key=value` tokens matching `OpenCode` 2.5.1.
    /// Timestamps align with the fixture DB and zoo JSONL log:
    ///   step 1 (part-002):   2024-05-06T12:53:30.000000Z
    ///   step 2 (part-004):   2024-05-06T12:53:40.000000Z
    ///   zoo events:          12:53:25Z / 12:53:36Z / 12:53:45Z
    fn create_opencode_log_file(path: &Path) -> std::io::Result<()> {
        let content = concat!(
            r#"timestamp=2024-05-06T12:53:20Z level=INFO run=run-001 "#,
            r#"message=event event.id=evt-001 event.type=session.created "#,
            r#"sessionID=ses-001 role=server"#,
            "\n",
            r#"timestamp=2024-05-06T12:53:35Z level=INFO run=run-001 "#,
            r#"message=event event.id=evt-002 event.type=session.updated "#,
            r#"sessionID=ses-001 role=server"#,
            "\n",
            r#"timestamp=2024-05-06T12:53:50Z level=INFO run=run-001 "#,
            r#"message=event event.id=evt-003 event.type=session.idle "#,
            r#"sessionID=ses-001 role=server"#,
            "\n",
        );
        fs::write(path, content)
    }
}

// ── Fixture-based integration tests: tokens ───────────────────────────────────

#[test]
fn test_tokens_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["tokens", "ses-001"]).output()?;
    assert!(
        output.status.success(),
        "tokens ses-001 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Table title
    assert!(
        stdout.contains("Message Token Distribution"),
        "table output should contain title, got: {stdout}"
    );
    // Column headers
    assert!(
        stdout.contains("Role"),
        "table output should contain Role column, got: {stdout}"
    );
    assert!(
        stdout.contains("Tokens"),
        "table output should contain Tokens column, got: {stdout}"
    );
    assert!(
        stdout.contains("ID"),
        "table output should contain ID column, got: {stdout}"
    );
    // One row per usage event (LLM turn), role assistant
    assert!(
        stdout.contains("assistant"),
        "output should contain assistant role, got: {stdout}"
    );
    // The ID column carries the provider-reported message ids (so
    // `zfind message <id>` can cross-reference these rows).
    assert!(
        stdout.contains("msg-001"),
        "output should contain real message id msg-001, got: {stdout}"
    );
    assert!(
        stdout.contains("msg-002"),
        "output should contain real message id msg-002, got: {stdout}"
    );
    // Assigned token values (input+output per usage)
    assert!(
        stdout.contains("150"),
        "output should contain first usage token value, got: {stdout}"
    );
    assert!(
        stdout.contains("300"),
        "output should contain second usage token value, got: {stdout}"
    );
    // Footer stats summary
    assert!(
        stdout.contains("Total tokens"),
        "output should contain total tokens summary, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_tokens_narrow_terminal_keeps_model_columns_aligned() -> TestResult {
    let fix = TestFixture::new()?;
    // COLUMNS=80 (< 110) drops the wide-only Segments/Preview columns.
    // The show_model branch must emit exactly the 6 narrow cells
    // (# Role Model Tokens Size ID); before the fix its 8 cells shifted
    // Segments into the ID column and dropped Preview entirely.
    let output = fix
        .ztrace()
        .env("COLUMNS", "80")
        .args(["tokens", "ses-001"])
        .output()?;
    assert!(
        output.status.success(),
        "tokens at COLUMNS=80 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Message Token Distribution"),
        "table output should contain title, got: {stdout}"
    );
    // The Model column stays because the fixture records gpt-4.
    assert!(
        stdout.contains("Model"),
        "narrow output should keep the Model column, got: {stdout}"
    );
    assert!(
        !stdout.contains("Segments"),
        "narrow output must not show the wide-only Segments column, \
         got: {stdout}"
    );
    assert!(
        !stdout.contains("Preview"),
        "narrow output must not show the wide-only Preview column, \
         got: {stdout}"
    );
    // The real message ids land in the ID column.
    assert!(
        stdout.contains("msg-001"),
        "narrow output should show msg-001 in the ID column, got: {stdout}"
    );
    assert!(
        stdout.contains("msg-002"),
        "narrow output should show msg-002 in the ID column, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_tokens_wide_terminal_shows_segments_and_preview() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .ztrace()
        .env("COLUMNS", "200")
        .args(["tokens", "ses-001"])
        .output()?;
    assert!(
        output.status.success(),
        "tokens at COLUMNS=200 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Segments"),
        "wide output should show the Segments column, got: {stdout}"
    );
    assert!(
        stdout.contains("Preview"),
        "wide output should show the Preview column, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_tokens_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["tokens", "ses-001", "--json"]).output()?;
    assert!(
        output.status.success(),
        "tokens ses-001 --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;

    // Top-level keys
    assert!(
        parsed.get("messages").is_some(),
        "JSON should contain messages array"
    );
    assert!(
        parsed.get("summary").is_some(),
        "JSON should contain summary object"
    );

    // messages array: one row per usage event (ses-001 has 2 step-finishes)
    let msgs =
        parsed["messages"].as_array().ok_or("expected messages array")?;
    assert_eq!(msgs.len(), 2, "should have 2 usage rows");

    // First usage row (part-002: input 100 / output 50). The id is the
    // provider-reported message id (msg-001), not a synthetic usage-N.
    assert_eq!(msgs[0]["id"], "msg-001");
    assert_eq!(msgs[0]["role"], "assistant");
    assert_eq!(msgs[0]["tokens"].as_u64().ok_or("expected tokens")?, 150);
    assert_eq!(msgs[0]["segments"].as_u64().ok_or("expected segments")?, 0);

    // Second usage row (part-004: input 200 / output 100) with its
    // attached tool call (read) and the assistant text as preview.
    assert_eq!(msgs[1]["id"], "msg-002");
    assert_eq!(msgs[1]["role"], "assistant");
    assert_eq!(msgs[1]["tokens"].as_u64().ok_or("expected tokens")?, 300);
    assert_eq!(msgs[1]["segments"].as_u64().ok_or("expected segments")?, 1);
    assert!(
        msgs[1]["preview"]
            .as_str()
            .ok_or("expected preview str")?
            .contains("middleware"),
        "preview should contain assistant text, got: {}",
        msgs[1]["preview"]
    );

    // Summary structure
    let summary = &parsed["summary"];
    assert!(
        (summary["total_tokens"].as_f64().unwrap_or(0.0) - 450.0).abs() < 0.1,
        "total_tokens should be 450"
    );
    assert!(
        summary.get("by_role").ok_or("expected by_role")?.is_object(),
        "by_role should be an object"
    );
    assert_eq!(
        summary["by_role"]["assistant"].as_f64().unwrap_or(0.0),
        450.0,
        "by_role.assistant should total the usage values"
    );
    assert!(
        summary["avg_tokens_per_msg"].as_f64().unwrap_or(0.0) > 0.0,
        "avg_tokens_per_msg should be > 0"
    );
    assert!(
        summary["max_tokens"].as_f64().unwrap_or(0.0) > 0.0,
        "max_tokens should be > 0"
    );
    assert!(
        summary
            .get("largest_messages")
            .ok_or("expected largest_messages")?
            .is_array(),
        "largest_messages should be an array"
    );
    assert!(
        summary["largest_messages"]
            .as_array()
            .ok_or("expected largest_messages array")?
            .len()
            <= 3,
        "largest_messages should have at most 3 entries"
    );
    assert!(
        summary.get("empty_parts_count").is_some(),
        "JSON should contain empty_parts_count"
    );
    assert_eq!(
        summary["empty_parts_count"].as_u64().unwrap_or(999),
        0,
        "no usage row is empty"
    );
    Ok(())
}

#[test]
fn test_tokens_empty_session() -> TestResult {
    let fix = TestFixture::new()?;
    // ses-002 has no messages → empty result
    let output = fix.ztrace().args(["tokens", "ses-002"]).output()?;
    assert!(
        output.status.success(),
        "tokens ses-002 (no messages) should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Table output with empty rows — render_tokens_table returns early with no output
    assert!(
        stdout.trim().is_empty(),
        "empty session should produce no table output, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_tokens_empty_session_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["tokens", "ses-002", "--json"]).output()?;
    assert!(
        output.status.success(),
        "tokens ses-002 --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    // Empty messages array
    let msgs =
        parsed["messages"].as_array().ok_or("expected messages array")?;
    assert!(msgs.is_empty(), "empty session should have empty messages array");
    // Summary should still be present with zero values
    let summary = &parsed["summary"];
    assert_eq!(
        summary["total_tokens"].as_f64().unwrap_or(-1.0),
        0.0,
        "total_tokens should be 0"
    );
    assert_eq!(
        summary["empty_parts_count"].as_u64().unwrap_or(999),
        0,
        "empty_parts_count should be 0"
    );
    Ok(())
}

#[test]
fn test_tokens_ambiguous_prefix_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    // "ses-" matches ses-001, ses-002, ses-003 → ambiguous
    let output = fix.ztrace().args(["tokens", "ses-"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "tokens ambiguous prefix should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("ambiguous session ID prefix"),
        "stderr should mention 'ambiguous session ID prefix', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_tokens_ambiguous_prefix_json_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["tokens", "ses-", "--json"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "tokens ambiguous prefix --json should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("ambiguous session ID prefix"),
        "stderr should mention 'ambiguous session ID prefix', got: {stderr}"
    );
    Ok(())
}

// ── Show subcommand tests ──────────────────────────────────────────────────────

#[test]
fn test_show_basic() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["show", "ses-001"]).output()?;
    assert!(
        output.status.success(),
        "show ses-001 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Session panel should show the session id
    assert!(
        stdout.contains("Session (ses-001)"),
        "output should contain session header, got: {stdout}"
    );
    // Ops summary should contain tool/event statistics
    assert!(
        stdout.contains("events"),
        "output should contain events summary, got: {stdout}"
    );
    // Session panel should show agent
    assert!(
        stdout.contains("beaver"),
        "output should contain agent name, got: {stdout}"
    );
    // Session panel shows the model (from host events or session meta).
    assert!(
        stdout.contains("Model:"),
        "session panel should show a Model line, got: {stdout}"
    );
    // Compact panel shows the OpenCode turn count from host events.
    assert!(
        stdout.contains("Turns:"),
        "output should contain a turns indicator, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_show_verbose() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["show", "ses-001", "-v"]).output()?;
    assert!(
        output.status.success(),
        "show ses-001 -v should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Verbose panel should contain "Session ID:"
    assert!(
        stdout.contains("Session ID:"),
        "verbose output should contain 'Session ID:', got: {stdout}"
    );
    // Timeline table should show time entries
    assert!(
        stdout.contains("12:53:20"),
        "verbose output should contain timeline time, got: {stdout}"
    );
    // Timeline should show session.created event summary
    assert!(
        stdout.contains("Event session.created"),
        "verbose output should contain 'Event session.created', got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_show_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["show", "ses-001", "--json"]).output()?;
    assert!(
        output.status.success(),
        "show ses-001 --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("JSON output should be an array")?;
    assert_ne!(events.as_slice(), &[] as &[serde_json::Value]);
    // Each event should have timestamp and source
    for ev in events {
        assert!(
            ev.get("timestamp").is_some(),
            "each event should have a timestamp"
        );
        assert!(ev.get("source").is_some(), "each event should have a source");
    }
    // Should contain 'opencode', 'db', and 'zoo' source events
    let sources: Vec<&str> = events
        .iter()
        .filter_map(|ev| ev.get("source").and_then(|v| v.as_str()))
        .collect();
    assert!(
        sources.contains(&"opencode"),
        "JSON should contain opencode events, got: {sources:?}"
    );
    assert!(
        sources.contains(&"zoo"),
        "JSON should contain zoo events, got: {sources:?}"
    );
    assert!(
        sources.contains(&"db"),
        "JSON should contain db events, got: {sources:?}"
    );
    Ok(())
}

#[test]
fn test_show_invalid_session_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["show", "nonexistent-session"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "show <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention 'no session found matching', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_show_ambiguous_prefix_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["show", "ses-"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "show ambiguous prefix should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("ambiguous session ID prefix"),
        "stderr should mention 'ambiguous session ID prefix', got: {stderr}"
    );
    Ok(())
}

// ── Export subcommand tests ────────────────────────────────────────────────────

/// Helper: run export and verify success, output message, and file contents.
///
/// `extra_args` are appended after `-o <path>`.  `expected_labels` are
/// checked in stdout (e.g. "spans", "trace events").  `check_json`
/// receives the parsed output file for format-specific assertions.
fn run_export_test(
    fix: &TestFixture,
    output_path: &str,
    extra_args: &[&str],
    expected_labels: &[&str],
    check_json: fn(&serde_json::Value) -> TestResult,
) -> TestResult {
    let mut args: Vec<&str> = vec!["export", "ses-001", "-o", output_path];
    args.extend_from_slice(extra_args);
    let output = fix.ztrace().args(&args).output()?;
    assert!(
        output.status.success(),
        "export ses-001 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Exported"),
        "output should contain 'Exported', got: {stdout}"
    );
    for label in expected_labels {
        assert!(
            stdout.contains(label),
            "output should contain '{label}', got: {stdout}"
        );
    }
    assert!(
        stdout.contains(output_path),
        "output should mention output path, got: {stdout}"
    );
    // Verify file was created and is valid JSON
    let file_content = fs::read_to_string(output_path)?;
    let doc: serde_json::Value = serde_json::from_str(&file_content)?;
    check_json(&doc)
}

#[test]
fn test_export_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).args(["export", "--help"]).output()?;
    assert!(
        output.status.success(),
        "ztrace export --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("SESSION_ID"),
        "export --help should mention SESSION_ID positional arg"
    );
    assert!(stdout.contains("format"), "export --help should mention --format");
    assert!(stdout.contains("output"), "export --help should mention --output");
    Ok(())
}

#[test]
fn test_export_jaeger_default() -> TestResult {
    let fix = TestFixture::new()?;
    let dir = TempDir::new()?;
    let output_path = dir.path().join("ztrace-export-jaeger.json");
    let output_path_str = output_path.to_string_lossy().to_string();
    run_export_test(&fix, &output_path_str, &[], &["spans"], |doc| {
        assert!(doc.get("data").is_some(), "Jaeger doc should contain 'data'");
        Ok(())
    })
}

#[test]
fn test_export_chrome() -> TestResult {
    let fix = TestFixture::new()?;
    let dir = TempDir::new()?;
    let output_path = dir.path().join("ztrace-export-chrome.json");
    let output_path_str = output_path.to_string_lossy().to_string();
    run_export_test(
        &fix,
        &output_path_str,
        &["--format", "chrome"],
        &["trace events"],
        |doc| {
            let events =
                doc.as_array().ok_or("chrome trace should be a JSON array")?;
            assert_ne!(events.as_slice(), &[] as &[serde_json::Value]);
            for ev in events {
                assert!(
                    ev.get("name").is_some(),
                    "chrome event should have 'name'"
                );
                assert_eq!(
                    ev.get("ph").and_then(|v| v.as_str()),
                    Some("X"),
                    "chrome event should have ph='X'"
                );
            }
            Ok(())
        },
    )
}

#[test]
fn test_export_json_envelope() -> TestResult {
    let fix = TestFixture::new()?;
    let dir = TempDir::new()?;
    let output_path = dir.path().join("ztrace-export-envelope.json");
    let output_path_str = output_path.to_string_lossy().to_string();
    let output = fix
        .ztrace()
        .args(["export", "ses-001", "--json", "-o", &output_path_str])
        .output()?;
    assert!(
        output.status.success(),
        "export ses-001 --json should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let envelope_start =
        stdout.rfind('{').ok_or("stdout should contain JSON envelope")?;
    let envelope_str = &stdout[envelope_start..];
    let parsed: serde_json::Value = serde_json::from_str(envelope_str)?;
    assert_eq!(parsed["status"].as_str(), Some("ok"), "status should be 'ok'");
    assert!(parsed.get("format").is_some(), "envelope should contain format");
    assert!(
        parsed.get("events").is_some(),
        "envelope should contain events count"
    );
    Ok(())
}

#[test]
fn test_export_no_session_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZTRACE_BIN).arg("export").output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "export with no session should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("SESSION_ID"),
        "stderr should mention SESSION_ID, got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_export_invalid_session_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.ztrace().args(["export", "nonexistent-session"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "export <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention 'no session found matching', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_export_ambiguous_prefix_exits_2() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.ztrace().args(["export", "ses-"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "export ambiguous prefix should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("ambiguous session ID prefix"),
        "stderr should mention 'ambiguous session ID prefix', got: {stderr}"
    );
    Ok(())
}

// ── Default aggregation across multiple databases ───────────────────────────

/// Populate a hermetic environment's opencode data dir with both fixture
/// databases.
fn two_db_env() -> Result<TestEnv, Box<dyn std::error::Error>> {
    let env = TestEnv::new()?;
    TestFixture::create_db(&env.opencode_data().join("opencode.db"))?;
    zutil::test_db::create_second_db(
        &env.opencode_data().join("opencode-stable.db"),
    )?;
    Ok(env)
}

#[test]
fn test_show_default_finds_session_in_second_db() -> TestResult {
    // No `--db`: both hosts are auto-detected. The harness pins HOME and
    // pi to empty dirs so the real `~/.zoo/log` / `~/.pi/agent` cannot
    // leak into the run.
    let env = two_db_env()?;

    // ses-900 lives only in the second DB, but the aggregate view
    // resolves it and surfaces its message in the timeline.
    let output = env
        .command(ZTRACE_BIN)
        .args(["--no-color", "show", "ses-900", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "default show should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("output should be an array")?;
    let has_db_message = events.iter().any(|ev| {
        ev.get("source").and_then(|v| v.as_str()) == Some("db")
            && ev.get("content").and_then(|v| v.as_str())
                == Some("hello from the stable channel")
    });
    assert!(
        has_db_message,
        "second-DB message should surface in the timeline, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_show_explicit_db_only_sees_that_db() -> TestResult {
    let env = two_db_env()?;
    let data_dir = env.opencode_data().to_string_lossy().to_string();

    // First DB only: ses-900 is invisible → exit 2.
    let output = env
        .command(ZTRACE_BIN)
        .args([
            "--db",
            &format!("{data_dir}/opencode.db"),
            "--no-color",
            "show",
            "ses-900",
            "--json",
        ])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "show ses-900 --db first.db should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention 'no session found matching', got: {stderr}"
    );

    // Second DB only: ses-900 resolves and its message is listed.
    let output = env
        .command(ZTRACE_BIN)
        .args([
            "--db",
            &format!("{data_dir}/opencode-stable.db"),
            "--no-color",
            "show",
            "ses-900",
            "--json",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "show ses-900 --db stable.db should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("output should be an array")?;
    let has_db_message = events.iter().any(|ev| {
        ev.get("source").and_then(|v| v.as_str()) == Some("db")
            && ev.get("content").and_then(|v| v.as_str())
                == Some("hello from the stable channel")
    });
    assert!(
        has_db_message,
        "stable-DB message should surface in the timeline, got: {stdout}"
    );
    Ok(())
}

// ── Pi host tests ────────────────────────────────────────────────────────────

/// A pi session id with UUID shape.
const PI_UUID: &str = "01a04bc0-fa14-76d5-95ec-a8d5ee80f706";

/// Fixture for pi-hosted sessions: a temp `ZOO_PI_DATA_DIR` holding one
/// `jsonl` session file plus a fake HOME carrying
/// `~/.zoo/log/pi-<uuid>.log` for the zoo overlay.
struct PiFixture {
    /// Hermetic environment; its pi data dir holds the session file and its
    /// HOME carries the zoo overlay log.
    env: TestEnv,
}

impl PiFixture {
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let env = TestEnv::new()?.with_columns(200);

        // Session file: <data>/sessions/<cwd-dir>/<name>.jsonl
        let sessions = env.pi_data().join("sessions").join("--work--");
        fs::create_dir_all(&sessions)?;
        let lines = [
            r#"{"type":"session","version":3,"id":"01a04bc0-fa14-76d5-95ec-a8d5ee80f706","timestamp":"2026-08-29T04:22:13.268Z","cwd":"/Users/teapot/Code/ZooKeeper"}"#.to_string(),
            r#"{"type":"message","id":"m1","parentId":null,"timestamp":"2026-08-29T04:22:13.289Z","message":{"role":"user","content":[{"type":"text","text":"build the parser and run tests"}]}}"#.to_string(),
            r#"{"type":"message","id":"m2","parentId":"m1","timestamp":"2026-08-29T04:22:17.861Z","message":{"role":"assistant","provider":"MoonShot","model":"k3-256k","content":[{"type":"thinking","thinking":"inspecting the module layout"},{"type":"text","text":"Inspecting the module."},{"type":"toolCall","id":"call-1","name":"bash","arguments":{"command":"cargo test"}}],"usage":{"input":300,"output":50,"cacheRead":20,"cacheWrite":10,"totalTokens":370,"cost":{"total":0.0012}},"timestamp":1787977340524}}"#.to_string(),
            r#"{"type":"message","id":"m3","parentId":"m2","timestamp":"2026-08-29T04:22:20.781Z","message":{"role":"toolResult","toolCallId":"call-1","toolName":"bash","content":[{"type":"text","text":"cargo test output: all 42 tests passed"}],"isError":false,"timestamp":1787977340800}}"#.to_string(),
            r#"{"type":"message","id":"m4","parentId":"m3","timestamp":"2026-08-29T04:22:21.500Z","message":{"role":"assistant","provider":"MoonShot","model":"k3-256k","content":[{"type":"text","text":"The tests pass."}],"usage":{"input":100,"output":25,"cacheRead":5,"cacheWrite":0,"totalTokens":130,"cost":{"total":0.0003}},"timestamp":1787977341000}}"#.to_string(),
        ];
        fs::write(
            sessions.join(format!("2026-08-29T04-22-13-268Z_{PI_UUID}.jsonl")),
            lines.join("\n"),
        )?;

        // Zoo overlay for the pi session.
        let zoo_dir = env.zoo_log_dir();
        fs::create_dir_all(&zoo_dir)?;
        fs::write(
            zoo_dir.join(format!("pi-{PI_UUID}.log")),
            format!(
                r#"{{"hook":"subagent-prompt","event":"trigger","level":"info","timestamp":"2026-08-29T04:22:14.000Z","sessionId":"{PI_UUID}"}}"#
            ),
        )?;

        Ok(Self { env })
    }

    /// Build a `Command` for `ztrace` pointed at the pi fixture.
    fn ztrace(&self) -> Command {
        let mut cmd = self.env.command(ZTRACE_BIN);
        cmd.arg("--no-color");
        cmd
    }
}

#[test]
fn test_pi_show_json_includes_messages_tools_usage_and_zoo() -> TestResult {
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["show", PI_UUID, "--json"]).output()?;
    assert!(
        output.status.success(),
        "show pi session should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("output should be an array")?;
    let types: Vec<&str> = events
        .iter()
        .filter_map(|ev| ev.get("type").and_then(|v| v.as_str()))
        .collect();
    for expected in
        ["user_msg", "assistant_reply", "tool_exec", "usage", "hook"]
    {
        assert!(
            types.contains(&expected),
            "timeline should contain {expected:?} events, got: {types:?}"
        );
    }
    // pi `thinking` blocks surface as assistant_reasoning rows.
    assert!(
        types.contains(&"assistant_reasoning"),
        "timeline should contain assistant_reasoning events, got: {types:?}"
    );
    let sources: Vec<&str> = events
        .iter()
        .filter_map(|ev| ev.get("source").and_then(|v| v.as_str()))
        .collect();
    assert!(
        sources.contains(&"pi"),
        "timeline should contain pi source events, got: {sources:?}"
    );
    assert!(
        sources.contains(&"zoo"),
        "timeline should contain zoo overlay events, got: {sources:?}"
    );
    // pi provides no host lifecycle events: the notice goes to stderr
    // and the command still succeeds (fail-open, not an error).
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("does not provide host lifecycle events"),
        "missing host events should be noted on stderr, got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_pi_show_non_json_exits_0() -> TestResult {
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["show", PI_UUID]).output()?;
    assert!(
        output.status.success(),
        "show pi session (table) should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("build the parser and run tests"),
        "table output should show the user message, got: {stdout}"
    );
    // The compact panel surfaces the session model from the session
    // store (pi provides no host lifecycle events to backfill from).
    assert!(
        stdout.contains("MoonShot/k3-256k"),
        "compact panel should show the session model, got: {stdout}"
    );
    // The compact panel surfaces that pi provides no turn counts instead
    // of a misleading 0.
    assert!(
        stdout.contains("该 host 不提供"),
        "compact panel should note pi does not provide turns, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_pi_steps_table_shows_model_column() -> TestResult {
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["steps", PI_UUID]).output()?;
    assert!(
        output.status.success(),
        "steps pi session (table) should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Both pi usages carry `Provider/modelId`, so the Model column
    // appears and every row shows the model.
    assert!(
        stdout.contains("Model"),
        "steps table should contain the Model column, got: {stdout}"
    );
    assert!(
        stdout.contains("MoonShot/k3-256k"),
        "steps table should show the pi model, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_steps_table_hides_model_column_when_absent() -> TestResult {
    // A session whose message data records no model: the steps table
    // must not render a Model column at all.
    let env = TestEnv::new()?;
    let db_path = env.opencode_data().join("opencode.db");
    let conn = Connection::open(&db_path)?;
    zutil::test_db::create_common_tables(&conn)?;
    zutil::test_db::insert_session(
        &conn,
        &zutil::test_db::SessionRow {
            id: "ses-x",
            parent_id: None,
            title: "no model session",
            slug: "no-model",
            agent: "beaver",
            directory: "/w",
            model: "",
            time_created: 1_715_000_000_000,
            time_updated: 1_715_000_100_000,
            cost: 0.0,
            tokens_input: 0,
            tokens_output: 0,
            tokens_reasoning: 0,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
        },
    )?;
    // The assistant message carries no model field at all.
    zutil::test_db::insert_message(
        &conn,
        "msg-x",
        "ses-x",
        "assistant",
        1,
        1_715_000_010_000,
        concat!(
            r#"{"agent":"beaver","time":{"created":1715000010000,"completed":1715000015000},"#,
            r#""content":[],"finish":"completed","cost":0.005,"#,
            r#""tokens":{"input":100,"output":50,"cache":{"read":30,"write":10}}}"#,
        ),
    )?;
    conn.close().map_err(|(_, e)| e)?;

    // The harness pins width and HOME so the table output does not depend
    // on the test environment: `zutil::get_terminal_width` reads `COLUMNS`
    // before querying the control terminal, and an isolated HOME keeps log
    // resolution off the real `~/.zoo/log`.
    let output = env
        .command(ZTRACE_BIN)
        .env("COLUMNS", "200")
        .args([
            "--db",
            db_path.to_str().unwrap_or(""),
            "--no-color",
            "steps",
            "ses-x",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "steps ses-x should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Step Token Timeline"),
        "steps output should render a table, got: {stdout}"
    );
    assert!(
        !stdout.contains("Model"),
        "steps table should omit the Model column when no step records \
         a model, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_pi_steps_json_from_usage_events() -> TestResult {
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["steps", PI_UUID, "--json"]).output()?;
    assert!(
        output.status.success(),
        "steps pi session should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;

    let steps = parsed["steps"].as_array().ok_or("expected steps array")?;
    assert_eq!(steps.len(), 2, "one step per usage event");

    // Step 1: usage 300/50 with cache 20/10 and its bash tool call.
    assert_eq!(steps[0]["step"], 1);
    assert_eq!(steps[0]["session_id"], PI_UUID);
    assert_eq!(steps[0]["input_tokens"].as_f64().unwrap_or(0.0), 300.0);
    assert_eq!(steps[0]["output_tokens"].as_f64().unwrap_or(0.0), 50.0);
    assert_eq!(steps[0]["cache_read"].as_f64().unwrap_or(0.0), 20.0);
    assert_eq!(
        steps[0]["delta_cache"].as_f64().unwrap_or(0.0),
        10.0,
        "delta_cache derives from the usage cache_write value"
    );
    // The step model is `Provider/modelId` from the assistant message.
    assert_eq!(
        steps[0]["model"].as_str().ok_or("expected model str")?,
        "MoonShot/k3-256k",
        "step model should combine provider and modelId"
    );
    let tools = steps[0]["tools"].as_array().ok_or("expected tools array")?;
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].as_str().ok_or("expected tool str")?, "bash");

    // Step 2: usage 100/25 with cache 5/0.
    assert_eq!(steps[1]["step"], 2);
    assert_eq!(steps[1]["input_tokens"].as_f64().unwrap_or(0.0), 100.0);
    assert_eq!(steps[1]["output_tokens"].as_f64().unwrap_or(0.0), 25.0);
    assert_eq!(steps[1]["cache_read"].as_f64().unwrap_or(0.0), 5.0);
    assert_eq!(
        steps[1]["delta_cache"].as_f64().unwrap_or(0.0),
        -15.0,
        "delta_cache reflects the cache_read drop between usages"
    );

    let summary = &parsed["summary"];
    assert_eq!(
        summary["total_steps"].as_u64().unwrap_or(0),
        2,
        "total_steps should be 2"
    );
    assert_eq!(
        summary["total_hooks"].as_u64().unwrap_or(0),
        1,
        "the pi zoo overlay hook should be attached"
    );
    Ok(())
}

#[test]
fn test_pi_tokens_json_from_usage_events() -> TestResult {
    let pif = PiFixture::new()?;
    let output = pif.ztrace().args(["tokens", PI_UUID, "--json"]).output()?;
    assert!(
        output.status.success(),
        "tokens pi session should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;

    let msgs =
        parsed["messages"].as_array().ok_or("expected messages array")?;
    assert_eq!(msgs.len(), 2, "one row per usage event");
    assert_eq!(msgs[0]["role"], "assistant");
    assert_eq!(msgs[0]["tokens"].as_u64().ok_or("expected tokens")?, 350);
    assert_eq!(msgs[1]["tokens"].as_u64().ok_or("expected tokens")?, 125);
    assert_eq!(
        parsed["summary"]["total_tokens"].as_f64().unwrap_or(0.0),
        475.0,
        "total tokens should sum both usages"
    );
    Ok(())
}

#[test]
fn test_host_override_opencode_misses_pi_session() -> TestResult {
    let pif = PiFixture::new()?;
    let output =
        pif.ztrace().args(["--host", "opencode", "steps", PI_UUID]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "--host opencode must not see the pi session, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention the miss, got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_host_override_pi_explicit() -> TestResult {
    let pif = PiFixture::new()?;
    let output = pif
        .ztrace()
        .args(["--host", "pi", "steps", PI_UUID, "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "--host pi steps should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    assert_eq!(
        parsed["summary"]["total_steps"].as_u64().unwrap_or(0),
        2,
        "explicit --host pi must still resolve the pi session"
    );
    Ok(())
}

#[test]
fn test_export_json_envelope_reports_host_events() -> TestResult {
    let pif = PiFixture::new()?;
    let dir = TempDir::new()?;
    let output_path = dir.path().join("pi-export.json");
    let output_path_str = output_path.to_string_lossy().to_string();
    let output = pif
        .ztrace()
        .args([
            "export",
            PI_UUID,
            "--json",
            "--format",
            "chrome",
            "-o",
            &output_path_str,
        ])
        .output()?;
    assert!(
        output.status.success(),
        "export pi session should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let envelope_start =
        stdout.rfind('{').ok_or("stdout should contain JSON envelope")?;
    let envelope_str = &stdout[envelope_start..];
    let parsed: serde_json::Value = serde_json::from_str(envelope_str)?;
    assert_eq!(parsed["status"].as_str(), Some("ok"));
    assert_eq!(
        parsed["host_events"].as_str(),
        Some("not-provided"),
        "pi does not provide host lifecycle events"
    );

    // The exported file itself must still be a valid chrome trace.
    let file_content = fs::read_to_string(&output_path_str)?;
    let doc: serde_json::Value = serde_json::from_str(&file_content)?;
    let events = doc.as_array().ok_or("chrome trace should be an array")?;
    assert_ne!(events.as_slice(), &[] as &[serde_json::Value]);
    Ok(())
}

#[test]
fn test_pi_ambiguous_prefix_exits_2() -> TestResult {
    let pif = PiFixture::new()?;
    // The prefix matches the single session; a shared prefix case needs
    // two sessions, so here a non-matching prefix must be a clean miss.
    let output = pif
        .ztrace()
        .args(["show", "01a04bc0-fa14-76d5-95ec-222222222222"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "unknown pi id should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no session found matching"),
        "stderr should mention the miss, got: {stderr}"
    );
    Ok(())
}

// ── Antigravity host tests ──────────────────────────────────────────────────

const AG_UUID: &str = "22222222-3333-4444-5555-666666666666";
const AG_CHILD_UUID: &str = "22222222-3333-4444-5555-777777777777";

struct AgFixture {
    env: TestEnv,
}

impl AgFixture {
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let env = TestEnv::new()?.with_columns(200);

        let root_steps = vec![
            ztest::antigravity::system_message(
                0,
                1_787_977_330_000,
                "Follow instructions",
            ),
            ztest::antigravity::user_input(
                1,
                1_787_977_333_000,
                "build antigravity trace support",
            ),
            ztest::antigravity::planner_response(
                2,
                1_787_977_337_000,
                Some("gemini-4-pro"),
                Some("inspecting module layout"),
                Some("Running cargo test."),
                &[("bash", serde_json::json!({"command": "cargo test"}))],
                Some((300, 50, 20)),
            ),
            ztest::antigravity::generic_result(
                3,
                1_787_977_340_000,
                "all tests passed",
                false,
            ),
        ];

        let child_steps = vec![
            ztest::antigravity::user_input(
                0,
                1_787_977_338_000,
                "explore codebase",
            ),
            ztest::antigravity::planner_response(
                1,
                1_787_977_339_000,
                Some("gemini-4-flash"),
                None,
                Some("Found target files."),
                &[],
                Some((100, 25, 10)),
            ),
        ];

        ztest::antigravity::data_dir(
            env.antigravity_data(),
            &[(AG_UUID, &root_steps), (AG_CHILD_UUID, &child_steps)],
        )?;

        let db_path = env.antigravity_data().join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path)?;
        zutil::test_db::create_antigravity_summaries_table(&conn)?;
        zutil::test_db::insert_antigravity_summary(
            &conn,
            &zutil::test_db::AntigravitySummaryRow {
                conversation_id: AG_UUID,
                title: "Antigravity Trace",
                preview: "",
                last_modified_time: "2026-08-29 04:22:20.000000+00:00",
                workspace_uris: r#"["file:///Users/teapot/Code/ZooKeeper"]"#,
                agent_name: "beaver",
                parent_conversation_id: "",
            },
        )?;
        zutil::test_db::insert_antigravity_summary(
            &conn,
            &zutil::test_db::AntigravitySummaryRow {
                conversation_id: AG_CHILD_UUID,
                title: "Child Explore",
                preview: "",
                last_modified_time: "2026-08-29 04:22:19.000000+00:00",
                workspace_uris: r#"["file:///Users/teapot/Code/ZooKeeper"]"#,
                agent_name: "lynx",
                parent_conversation_id: AG_UUID,
            },
        )?;
        conn.close().map_err(|(_, e)| e)?;

        let zoo_dir = env.zoo_log_dir();
        fs::create_dir_all(&zoo_dir)?;
        fs::write(
            zoo_dir.join(format!("antigravity-{AG_UUID}.log")),
            format!(
                r#"{{"hook":"subagent-prompt","event":"trigger","level":"info","timestamp":"2026-08-29T04:22:14.000Z","sessionId":"{AG_UUID}"}}"#
            ),
        )?;

        Ok(Self { env })
    }

    fn ztrace(&self) -> Command {
        let mut cmd = self.env.command(ZTRACE_BIN);
        cmd.arg("--no-color");
        cmd
    }
}

#[test]
fn test_antigravity_show_json_and_all_children() -> TestResult {
    let agf = AgFixture::new()?;
    let output =
        agf.ztrace().args(["show", AG_UUID, "-a", "--json"]).output()?;
    assert!(
        output.status.success(),
        "show antigravity -a --json failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let parsed = ztest::parse_stdout_json(&output)?;
    let events = parsed.as_array().ok_or("timeline array")?;
    let types: Vec<&str> = events
        .iter()
        .filter_map(|e| e.get("type").and_then(|v| v.as_str()))
        .collect();
    for expected in [
        "user_msg",
        "assistant_reply",
        "assistant_reasoning",
        "tool_exec",
        "usage",
        "hook",
    ] {
        assert!(types.contains(&expected), "missing {expected} in {types:?}");
    }
    let sources: Vec<&str> = events
        .iter()
        .filter_map(|e| e.get("source").and_then(|v| v.as_str()))
        .collect();
    assert!(sources.contains(&"antigravity"));
    assert!(sources.contains(&"zoo"));

    let sids: Vec<&str> = events
        .iter()
        .filter_map(|e| e.get("session_id").and_then(|v| v.as_str()))
        .collect();
    assert!(sids.contains(&AG_UUID));
    assert!(sids.contains(&AG_CHILD_UUID));

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("does not provide host lifecycle events"));
    Ok(())
}

#[test]
fn test_antigravity_show_table_steps_tokens_and_host_flag() -> TestResult {
    let agf = AgFixture::new()?;

    // Compact table view: shows user message, model, agent, and Turns notice.
    let show_out = agf
        .ztrace()
        .args(["--host", "antigravity", "show", AG_UUID, "-a"])
        .output()?;
    assert!(show_out.status.success());
    let stdout = String::from_utf8_lossy(&show_out.stdout);
    assert!(
        stdout.contains("build antigravity trace support"),
        "got: {stdout}"
    );
    assert!(stdout.contains("gemini-4-pro"), "got: {stdout}");
    assert!(stdout.contains("该 host 不提供"), "got: {stdout}");
    assert!(stdout.contains("子 sessions"), "got: {stdout}");

    // Steps --all --json includes both root and child steps.
    let steps_out = agf
        .ztrace()
        .args(["--host", "antigravity", "steps", AG_UUID, "-a", "--json"])
        .output()?;
    assert!(steps_out.status.success());
    let steps_json = ztest::parse_stdout_json(&steps_out)?;
    let steps = steps_json["steps"].as_array().ok_or("steps array")?;
    assert_eq!(steps.len(), 2);

    // Tokens --json
    let tokens_out =
        agf.ztrace().args(["tokens", AG_UUID, "--json"]).output()?;
    assert!(tokens_out.status.success());
    let tokens_json = ztest::parse_stdout_json(&tokens_out)?;
    let msgs = tokens_json["messages"].as_array().ok_or("messages array")?;
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0]["role"], "assistant");
    assert_eq!(msgs[0]["tokens"], 350);
    assert_eq!(tokens_json["summary"]["total_tokens"], 350.0);

    Ok(())
}
