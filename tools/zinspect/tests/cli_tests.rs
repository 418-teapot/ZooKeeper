//! Integration tests for the `zinspect` CLI binary.
//!
//! These tests verify exit codes and basic CLI behavior by running
//! the compiled binary as an external process.  Fixture-based tests
//! use a temporary SQLite database and log directory to exercise the
//! full command pipeline (stats, timeline, impact).

use std::fs;
use std::path::Path;
use std::process::Command;

use rusqlite::Connection;
use serde_json::{Value, json};
use ztest::pi::{
    assistant_message, session_lines as pi_session_lines, tool_result_message,
    user_message,
};
use ztest::{TestEnv, TestResult};

fn parse_stdout_json(
    output: &std::process::Output,
) -> Result<Value, serde_json::Error> {
    ztest::parse_stdout_json(output)
}

fn pi_data_dir(
    root: &Path,
    sessions: &[(&str, &[String])],
) -> std::io::Result<()> {
    ztest::pi::data_dir(root, sessions)
}

/// Path to the `zinspect` binary, set by `cargo test`.
const ZINSPECT_BIN: &str = env!("CARGO_BIN_EXE_zinspect");

/// UUID used by the pi session fixtures.
const PI_UUID: &str = "01a04bc0-fa14-76d5-95ec-a8d5ee80f706";

// ── Test Fixture ──────────────────────────────────────────────────────────────

/// A test fixture that provisions a temporary SQLite database and a home
/// directory with a `~/.zoo/log/` folder containing JSONL log files.
///
/// The fixture is alive for the duration of the test (drop = cleanup).
struct TestFixture {
    /// Hermetic environment; its HOME backs the fake `~/.zoo/log/` and its
    /// opencode data dir holds the fixture DB.
    env: TestEnv,
    /// Absolute path to the SQLite database file.
    db_path: String,
}

impl TestFixture {
    /// Create a new fixture with a populated database and log files.
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let env = TestEnv::new()?;

        // Create log directory structure: ~/.zoo/log/
        let log_dir = env.zoo_log_dir();
        fs::create_dir_all(&log_dir)?;

        let db_path = env.opencode_data().join("opencode.db");
        let db_path_str = db_path.to_string_lossy().to_string();

        Self::create_db(&db_path)?;
        Self::create_log_file(
            &log_dir.join("opencode-ses-001.log"),
            "ses-001",
        )?;
        // ses-002 is a pi-hosted session: its log lives in `pi-ses-002.log`
        // and must be found through the pi prefix.
        Self::create_log_file(&log_dir.join("pi-ses-002.log"), "ses-002")?;
        Self::create_log_file(
            &log_dir.join("opencode-ses-003.log"),
            "ses-003",
        )?;

        Ok(Self { env, db_path: db_path_str })
    }

    /// Build a `Command` that runs `zinspect` against the fixture database.
    ///
    /// The harness pins HOME (so log resolution cannot glob a real
    /// `~/.zoo/log`) and `COLUMNS` (so table output does not depend on the
    /// terminal running the tests).
    fn zinspect(&self) -> Command {
        let mut cmd = self.env.command(ZINSPECT_BIN);
        cmd.args(["--db", &self.db_path]);
        cmd
    }

    // ── Database setup ────────────────────────────────────────────────────

    fn seed_ses_003(
        conn: &Connection,
    ) -> Result<(), Box<dyn std::error::Error>> {
        // ── ses-003 (pruning-heavy session) ────────────────────────────────
        zutil::test_db::insert_session(
            conn,
            &zutil::test_db::SessionRow {
                id: "ses-003",
                parent_id: None,
                title: "context pruning reclamation",
                slug: "context-pruning",
                agent: "beaver",
                directory: "/app",
                model: r#"{"id":"deepseek-v4","providerID":"deepseek"}"#,
                time_created: 1_715_000_400_000,
                // Newest update → first in multi-session ordering.
                time_updated: 1_715_000_500_000,
                cost: 0.02,
                tokens_input: 400,
                tokens_output: 200,
                tokens_reasoning: 0,
                tokens_cache_read: 0,
                tokens_cache_write: 0,
            },
        )?;
        zutil::test_db::insert_message(
            conn,
            "msg-004",
            "ses-003",
            "assistant",
            1,
            1_715_000_410_000,
            concat!(
                r#"{"agent":"beaver","time":{"created":1715000410000,"completed":1715000415000},"#,
                r#""content":[],"finish":"completed","cost":0.009,"#,
                r#""tokens":{"input":300,"output":150,"cache":{"read":100,"write":30}}}"#,
            ),
        )?;
        Ok(())
    }

    fn create_db(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
        let conn = Connection::open(path)?;

        zutil::test_db::create_common_tables(&conn)?;

        // ── ses-001 ───────────────────────────────────────────────────────
        zutil::test_db::seed_common_sessions(&conn)?;

        // The first assistant message decides the session-level model.
        zutil::test_db::insert_message(
            &conn,
            "msg-001",
            "ses-001",
            "assistant",
            1,
            1_715_000_010_000,
            concat!(
                r#"{"agent":"beaver","model":{"providerID":"openai","id":"gpt-4o"},"#,
                r#""time":{"created":1715000010000,"completed":1715000015000},"#,
                r#""content":[],"finish":"completed","cost":0.005,"#,
                r#""tokens":{"input":100,"output":50,"cache":{"read":30,"write":10}}}"#,
            ),
        )?;
        zutil::test_db::insert_part(
            &conn,
            &zutil::test_db::PartRow {
                message_id: "msg-001",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "tool",
                call_id: Some("part-002"),
                time_created: 1_715_000_011_000,
                time_updated: 1_715_000_011_000,
                data: r#"{"type":"tool","id":"part-002","name":"read","state":{"status":"completed","input":{"filePath":"src/auth.ts"}}}"#,
            },
        )?;

        zutil::test_db::insert_message(
            &conn,
            "msg-002",
            "ses-001",
            "assistant",
            2,
            1_715_000_020_000,
            concat!(
                r#"{"agent":"beaver","model":{"providerID":"openai","id":"gpt-4o"},"#,
                r#""time":{"created":1715000020000,"completed":1715000090000},"#,
                r#""content":[],"finish":"completed","cost":0.008,"#,
                r#""tokens":{"input":200,"output":100,"cache":{"read":80,"write":20}}}"#,
            ),
        )?;
        zutil::test_db::insert_part(
            &conn,
            &zutil::test_db::PartRow {
                message_id: "msg-002",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "tool",
                call_id: Some("part-004"),
                time_created: 1_715_000_021_000,
                time_updated: 1_715_000_021_000,
                data: r#"{"type":"tool","id":"part-004","name":"edit","state":{"status":"completed","input":{"filePath":"src/auth.ts"}}}"#,
            },
        )?;

        // ── ses-002 ───────────────────────────────────────────────────────
        zutil::test_db::insert_message(
            &conn,
            "msg-003",
            "ses-002",
            "assistant",
            1,
            1_715_000_210_000,
            concat!(
                r#"{"agent":"lynx","time":{"created":1715000210000,"completed":1715000220000},"#,
                r#""content":[],"finish":"completed","cost":0.003,"#,
                r#""tokens":{"input":200,"output":100,"cache":{"read":50,"write":20}}}"#,
            ),
        )?;

        Self::seed_ses_003(&conn)?;

        conn.close().map_err(|(_, e)| e)?;
        Ok(())
    }

    // ── Log file setup ────────────────────────────────────────────────────

    fn create_log_file(path: &Path, session_id: &str) -> std::io::Result<()> {
        let lines = match session_id {
            "ses-001" => vec![
                r#"{"hook":"subagent-prompt","event":"validate","level":"info","timestamp":"2025-01-09T12:00:00Z","sessionId":"ses-001","warnings":0,"errors":0}"#,
                r#"{"hook":"json-error-nudge","event":"trigger","level":"warn","timestamp":"2025-01-09T12:01:00Z","sessionId":"ses-001","tool":"webfetch","pattern":"SyntaxError"}"#,
                r#"{"hook":"direct-work-nudge","event":"trigger","level":"info","timestamp":"2025-01-09T12:02:00Z","sessionId":"ses-001","tool":"edit"}"#,
                r#"{"hook":"post-subagent-nudge","event":"trigger","level":"info","timestamp":"2025-01-09T12:03:00Z","sessionId":"ses-001","todo_state":"pending","nudge":"beaver"}"#,
                r#"{"hook":"context-metrics","event":"check","level":"info","timestamp":"2025-01-09T12:04:00Z","sessionId":"ses-001","estimated_tokens":1500,"message_count":3,"exact_tokens":1200,"estimated_new_tokens":300}"#,
                r#"{"hook":"plugin","event":"load","level":"info","timestamp":"2025-01-09T12:05:00Z","sessionId":"ses-001","agents":["beaver","lynx"],"skills":["git-commit"]}"#,
                r#"{"hook":"subagent-prompt","event":"trigger","level":"info","timestamp":"2025-01-09T12:06:00Z","sessionId":"ses-001","warnings":1,"errors":0}"#,
            ],
            "ses-002" => vec![
                r#"{"hook":"subagent-prompt","event":"validate","level":"info","timestamp":"2025-01-09T14:00:00Z","sessionId":"ses-002","warnings":0,"errors":0}"#,
            ],
            // Pruning fixture: covers all five event families consumed by
            // `build_pruning_summary`. Two `prune_completed` events verify
            // last-wins snapshot semantics; one `marks_released` is forced.
            "ses-003" => vec![
                r#"{"hook":"context-pruning","event":"prune_completed","level":"info","timestamp":"2025-01-09T16:00:00Z","sessionId":"ses-003","totalReclaimedTokens":5000,"prunedToolCount":5}"#,
                r#"{"hook":"context-pruning","event":"dedup_marked","level":"info","timestamp":"2025-01-09T16:01:00Z","sessionId":"ses-003","markedCount":40,"markedTokens":4000}"#,
                r#"{"hook":"context-pruning","event":"sweep_marked","level":"info","timestamp":"2025-01-09T16:02:00Z","sessionId":"ses-003","markedCount":60,"markedTokens":6000}"#,
                r#"{"hook":"context-pruning","event":"purge-errors_marked","level":"warn","timestamp":"2025-01-09T16:03:00Z","sessionId":"ses-003","markedCount":20,"markedTokens":2000}"#,
                r#"{"hook":"context-pruning","event":"marks_released","level":"info","timestamp":"2025-01-09T16:04:00Z","sessionId":"ses-003","releasedCount":30,"releasedTokens":3000}"#,
                r#"{"hook":"context-pruning","event":"marks_released","level":"info","timestamp":"2025-01-09T16:05:00Z","sessionId":"ses-003","releasedCount":20,"releasedTokens":2000,"forced":"view_change"}"#,
                r#"{"hook":"context-pruning","event":"prune_completed","level":"info","timestamp":"2025-01-09T16:06:00Z","sessionId":"ses-003","totalReclaimedTokens":12000,"prunedToolCount":12}"#,
                r#"{"hook":"context-pruning","event":"compress_created","level":"info","timestamp":"2025-01-09T16:07:00Z","sessionId":"ses-003","blockId":"blk-1","messageCount":10,"inTokens":10000,"outTokens":2000}"#,
            ],
            _ => vec![],
        };

        let content = lines.join("\n");
        if !content.is_empty() {
            fs::write(path, &content)?;
        }
        Ok(())
    }
}

// ── Basic CLI tests ──────────────────────────────────────────────────────────

#[test]
fn test_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZINSPECT_BIN).arg("--help").output()?;
    assert!(
        output.status.success(),
        "zinspect --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("ZooKeeper"), "help should mention 'ZooKeeper'");
    Ok(())
}

#[test]
fn test_stats_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output =
        env.command(ZINSPECT_BIN).args(["stats", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zinspect stats --help should exit 0, got {}",
        output.status
    );
    Ok(())
}

#[test]
fn test_timeline_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output =
        env.command(ZINSPECT_BIN).args(["timeline", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zinspect timeline --help should exit 0, got {}",
        output.status
    );
    Ok(())
}

#[test]
fn test_impact_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output =
        env.command(ZINSPECT_BIN).args(["impact", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zinspect impact --help should exit 0, got {}",
        output.status
    );
    Ok(())
}

#[test]
fn test_no_subcommand_exits_1() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZINSPECT_BIN).output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "zinspect with no args should exit 1"
    );
    assert!(
        !String::from_utf8_lossy(&output.stdout).trim().is_empty(),
        "zinspect with no args should print help to stdout"
    );
    Ok(())
}

#[test]
fn test_parse_errors_exit_2() -> TestResult {
    let env = TestEnv::new()?;
    for args in [
        &["--unknown-flag"][..],
        &["unknown-subcmd"][..],
        &["--host", "bogus", "stats", "ses-001"][..],
        &["timeline"][..],
        &["impact", "--sessions", "not-a-number"][..],
    ] {
        let output = env.command(ZINSPECT_BIN).args(args).output()?;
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
fn test_stats_no_session_exits_1() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZINSPECT_BIN).arg("stats").output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "zinspect stats with no session should exit 1"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("provide a session_id"),
        "stderr should mention 'provide a session_id', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_stats_invalid_session_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZINSPECT_BIN)
        .args(["stats", "nonexistent-session-xyz-123"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zinspect stats <invalid> should exit 2, got {:?}",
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
fn test_timeline_invalid_session_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZINSPECT_BIN)
        .args(["timeline", "nonexistent-session-xyz-123"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zinspect timeline <invalid> should exit 2, got {:?}",
        output.status.code()
    );
    Ok(())
}

#[test]
fn test_impact_with_json_output_is_valid_json() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZINSPECT_BIN)
        .args([
            "impact",
            "--sessions",
            "1",
            "--json",
            "--no-color",
            "--db",
            "/tmp/zinspect-test-nonexistent.db",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    if !stdout.trim().is_empty() {
        let parsed: Result<serde_json::Value, _> =
            serde_json::from_str(stdout.trim());
        assert!(parsed.is_ok(), "Output should be valid JSON, got: {stdout}");
    }
    Ok(())
}

#[test]
fn test_stats_sessions_no_db_is_valid_json() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZINSPECT_BIN)
        .args([
            "stats",
            "--sessions",
            "5",
            "--json",
            "--no-color",
            "--db",
            "/tmp/zinspect-test-nonexistent.db",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    Ok(())
}

// ── Fixture-based integration tests ──────────────────────────────────────────

#[test]
fn test_stats_single_session_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-001", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["session_id"], "ses-001");
    assert_eq!(parsed["total_events"], 7);
    assert!(parsed["hook_breakdown"].is_object());
    assert!(parsed["token_summary"].is_object());
    // The session-level model comes from the first assistant message.
    assert_eq!(parsed["model"], "openai/gpt-4o");
    Ok(())
}

#[test]
fn test_stats_single_session_tokens_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-001", "--tokens", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert!(parsed.get("total_input").is_some());
    assert!(parsed.get("total_output").is_some());
    Ok(())
}

#[test]
fn test_stats_single_session_hooks_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-001", "--hooks", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["session_id"], "ses-001");
    assert!(parsed["hook_breakdown"].is_object());
    Ok(())
}

#[test]
fn test_stats_single_session_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.zinspect().args(["stats", "ses-001", "--no-color"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Table output should contain the session ID and some key labels
    assert!(stdout.contains("ses-001"), "output should contain session ID");
    assert!(
        stdout.contains("Stats for session"),
        "output should contain stats header"
    );
    // The single-session header shows the session-level model.
    assert!(
        stdout.contains("openai/gpt-4o"),
        "stats header should show the session model, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_stats_multi_session_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "--sessions", "5", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let sessions =
        parsed["sessions"].as_array().ok_or("sessions should be an array")?;
    assert!(!sessions.is_empty(), "should have at least one session");
    assert!(parsed["total"].is_object());
    Ok(())
}

#[test]
fn test_stats_multi_session_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "--sessions", "5", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Cross-Session"),
        "table output should contain cross-session title"
    );
    Ok(())
}

#[test]
fn test_timeline_valid_session() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.zinspect().args(["timeline", "ses-001", "--no-color"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Timeline"),
        "output should contain Timeline header"
    );
    assert!(stdout.contains("ses-001"), "output should contain session ID");
    Ok(())
}

#[test]
fn test_timeline_all_events() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["timeline", "ses-001", "--all-events", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Timeline"),
        "output should contain Timeline header"
    );
    Ok(())
}

#[test]
fn test_impact_single_session_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["impact", "ses-001", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let analyzed = parsed["sessions_analyzed"]
        .as_array()
        .ok_or("sessions_analyzed should be an array")?;
    assert_ne!(analyzed.as_slice(), &[] as &[Value]);
    assert!(parsed["hook_aggregation"].is_object());
    assert!(parsed["recovery_curve"].is_array());
    Ok(())
}

#[test]
fn test_impact_single_session_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.zinspect().args(["impact", "ses-001", "--no-color"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Table output should contain hook names and analysis data. The
    // aggregation now groups by `hook:event` composite keys, so the header
    // reads "Hook:Event" (rendered in full at the default 80-col width).
    assert!(
        stdout.contains("subagent-prompt"),
        "output should contain hook name"
    );
    assert!(
        stdout.contains("Hook:Event"),
        "output should contain Hook:Event column header"
    );
    Ok(())
}

#[test]
fn test_impact_with_cost_and_verbose_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args([
            "impact",
            "ses-001",
            "--json",
            "--no-color",
            "--cost",
            "--verbose",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert!(
        parsed.get("cost_impact").is_some(),
        "JSON should contain cost_impact"
    );
    assert!(
        parsed.get("verbose").is_some(),
        "JSON should contain verbose field"
    );
    Ok(())
}

#[test]
fn test_impact_with_cost_and_verbose_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["impact", "ses-001", "--no-color", "--cost", "--verbose"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Before Cost"),
        "table output should contain cost section"
    );
    Ok(())
}

#[test]
fn test_impact_with_hook_filter() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args([
            "impact",
            "ses-001",
            "--json",
            "--no-color",
            "--hook",
            "subagent-prompt",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let agg = parsed["hook_aggregation"]
        .as_object()
        .ok_or("hook_aggregation should be an object")?;
    // Aggregation keys are `hook:event` composite keys, so assert on the
    // composite form instead of the bare hook name.
    assert!(agg.contains_key("subagent-prompt:validate"));
    assert!(agg.contains_key("subagent-prompt:trigger"));
    // Every key must carry the filtered hook prefix — nothing from other
    // hooks should survive the filter.
    assert!(
        agg.keys().all(|k| k.starts_with("subagent-prompt:")),
        "all keys should start with the filtered hook prefix, got: {agg:?}"
    );
    assert!(!agg.contains_key("json-error-nudge"));
    Ok(())
}

#[test]
fn test_impact_multi_session_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["impact", "--sessions", "5", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let analyzed = parsed["sessions_analyzed"]
        .as_array()
        .ok_or("sessions_analyzed should be an array")?;
    assert_ne!(analyzed.as_slice(), &[] as &[Value]);
    Ok(())
}

#[test]
fn test_impact_multi_session_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["impact", "--sessions", "5", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("subagent-prompt")
            || stdout.contains("json-error-nudge"),
        "output should contain hook names"
    );
    Ok(())
}

#[test]
fn test_stats_single_session_tokens_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-001", "--tokens", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Total input tokens"),
        "table output should contain token summary"
    );
    Ok(())
}

#[test]
fn test_stats_single_session_hooks_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-001", "--hooks", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Hook") || stdout.contains("subagent-prompt"),
        "table output should contain hook breakdown"
    );
    Ok(())
}

#[test]
fn test_stats_single_session_pi_hosted_json() -> TestResult {
    let fix = TestFixture::new()?;
    // ses-002's log lives in `pi-ses-002.log`; stats must resolve it
    // through the pi prefix and surface the session's hook events.
    let output = fix
        .zinspect()
        .args(["stats", "ses-002", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "stats pi-hosted ses-002 should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["session_id"], "ses-002");
    assert_eq!(parsed["total_events"], 1);
    // ses-002 has no assistant message, so no session-level model is
    // recorded (the JSON key stays absent).
    assert!(parsed.get("model").is_none());
    Ok(())
}

#[test]
fn test_stats_single_session_no_model_header() -> TestResult {
    let fix = TestFixture::new()?;
    // ses-002's only message is a user turn: the session carries no
    // model, so the stats header must not render a Model line.
    let output =
        fix.zinspect().args(["stats", "ses-002", "--no-color"]).output()?;
    assert!(
        output.status.success(),
        "stats ses-002 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        !stdout.contains("Model:"),
        "stats header should omit Model for a model-less session, got: \
         {stdout}"
    );
    Ok(())
}

#[test]
fn test_impact_single_session_custom_window() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["impact", "ses-001", "--json", "--no-color", "--window", "3"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["window"], 3);
    Ok(())
}

#[test]
fn test_impact_no_hooks_empty_db() -> TestResult {
    // No sessions in the DB at all → should print warning
    let env = TestEnv::new()?;
    let output = env
        .command(ZINSPECT_BIN)
        .args([
            "impact",
            "--sessions",
            "5",
            "--json",
            "--no-color",
            "--db",
            "/tmp/zinspect-test-nonexistent-2.db",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let analyzed = parsed["sessions_analyzed"]
        .as_array()
        .ok_or("sessions_analyzed should be an array")?;
    assert_eq!(analyzed.len(), 0);
    Ok(())
}

#[test]
fn test_impact_no_hooks_empty_db_table() -> TestResult {
    // No sessions in the DB at all → should print warning (table path).
    // The harness HOME keeps log resolution off the real `~/.zoo/log`.
    let env = TestEnv::new()?;
    let output = env
        .command(ZINSPECT_BIN)
        .args([
            "impact",
            "--sessions",
            "5",
            "--no-color",
            "--db",
            "/tmp/zinspect-test-nonexistent-3.db",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("No sessions"),
        "output should contain 'No sessions' warning"
    );
    Ok(())
}

// ── Pruning stats integration tests ───────────────────────────────────────────

/// Run `stats <id> --pruning --json` on the pruning fixture session and
/// return the parsed JSON.
fn run_pruning_json(
    fix: &TestFixture,
    session_id: &str,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let output = fix
        .zinspect()
        .args(["stats", session_id, "--pruning", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    Ok(parse_stdout_json(&output)?)
}

#[test]
fn test_stats_single_session_pruning_json() -> TestResult {
    let fix = TestFixture::new()?;
    let parsed = run_pruning_json(&fix, "ses-003")?;

    // Reclaimed: last prune_completed snapshot wins (5000 → 12000).
    assert_eq!(parsed["reclaimed"]["tokens"], 12000);
    assert_eq!(parsed["reclaimed"]["tools"], 12);

    // Marked: dedup (markedTokens), sweep (markedTokens),
    // purge-errors (markedTokens) grouped by producer.
    let marked = &parsed["marked"];
    assert_eq!(marked["by_producer"]["dedup"]["count"], 40);
    assert_eq!(marked["by_producer"]["dedup"]["tokens"], 4000);
    assert_eq!(marked["by_producer"]["sweep"]["count"], 60);
    assert_eq!(marked["by_producer"]["sweep"]["tokens"], 6000);
    assert_eq!(marked["by_producer"]["purge-errors"]["count"], 20);
    assert_eq!(marked["by_producer"]["purge-errors"]["tokens"], 2000);
    assert_eq!(marked["total_count"], 120);
    assert_eq!(marked["total_tokens"], 12000);

    // Released: 2 batches, 50 tools / 5000 tokens, one forced.
    assert_eq!(parsed["released"]["batches"], 2);
    assert_eq!(parsed["released"]["count"], 50);
    assert_eq!(parsed["released"]["tokens"], 5000);
    assert_eq!(parsed["released"]["forced"], 1);

    // Compress blocks: 10000 in → 2000 out → 5.0x ratio, 80% reduction.
    let compress = &parsed["compress_blocks"];
    assert_eq!(compress["blocks"], 1);
    assert_eq!(compress["messages"], 10);
    assert_eq!(compress["in_tokens"], 10000);
    assert_eq!(compress["out_tokens"], 2000);
    assert_eq!(compress["ratio"].as_f64().ok_or("expected f64 ratio")?, 5.0);
    assert_eq!(
        compress["reduction_pct"]
            .as_f64()
            .ok_or("expected f64 reduction_pct")?,
        80.0
    );
    Ok(())
}

#[test]
fn test_stats_single_session_pruning_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-003", "--pruning", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // All four groups must be rendered: reclaimed / marked / released /
    // compress blocks.
    assert!(
        stdout.contains("Pruning Reclamation"),
        "output should contain section title"
    );
    assert!(stdout.contains("Reclaimed tokens"));
    assert!(stdout.contains("Pruned tools"));
    assert!(stdout.contains("Marked count (dedup)"));
    assert!(stdout.contains("Marked count (sweep)"));
    assert!(stdout.contains("Marked total count"));
    assert!(stdout.contains("Release batches"));
    assert!(stdout.contains("Forced batches"));
    assert!(stdout.contains("Compress blocks"));
    assert!(stdout.contains("Compression ratio"));
    Ok(())
}

#[test]
fn test_stats_single_session_pruning_no_events_hint() -> TestResult {
    // `--pruning` on a session without pruning events prints a hint
    // instead of an empty table.
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-001", "--pruning", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("No pruning events found"),
        "output should contain the no-pruning hint"
    );
    Ok(())
}

#[test]
fn test_stats_pruning_tokens_fallthrough_full_report() -> TestResult {
    // `--pruning --tokens` selects two sections, so the single-section
    // branches are skipped and the command falls back to the full report.
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "ses-003", "--pruning", "--tokens", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Stats for session"),
        "multi-flag stats should render the full report header"
    );
    assert!(
        stdout.contains("Total input tokens"),
        "full report should include the token summary section"
    );
    assert!(
        stdout.contains("Pruning Reclamation"),
        "full report for a pruning session should include the pruning section"
    );
    Ok(())
}

#[test]
fn test_stats_full_report_includes_pruning_section() -> TestResult {
    // No flag → full report; the pruning section appears only for sessions
    // that contain pruning events.
    let fix = TestFixture::new()?;
    let output =
        fix.zinspect().args(["stats", "ses-003", "--no-color"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Pruning Reclamation"),
        "full report for a pruning session should include the pruning section"
    );
    Ok(())
}

#[test]
fn test_stats_full_report_excludes_pruning_section() -> TestResult {
    // ses-001 has no pruning events → the full report must not render the
    // pruning section at all.
    let fix = TestFixture::new()?;
    let output =
        fix.zinspect().args(["stats", "ses-001", "--no-color"]).output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        !stdout.contains("Pruning Reclamation"),
        "full report for a non-pruning session should omit the pruning section"
    );
    Ok(())
}

#[test]
fn test_stats_multi_session_pruning_json() -> TestResult {
    // Multi-session mode queries sessions from the DB (ordered by
    // time_updated DESC) and parses each session's JSONL once.
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "--sessions", "3", "--pruning", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let sessions = parsed["pruning"]["sessions"]
        .as_array()
        .ok_or("pruning.sessions should be an array")?;
    assert_eq!(sessions.len(), 3, "one row per session in the DB");

    // ses-003 is the newest session and the only one with pruning events.
    let s3 = sessions
        .iter()
        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some("ses-003"))
        .ok_or("should contain a ses-003 row")?;
    assert_eq!(s3["summary"]["reclaimed"]["tokens"], 12000);
    assert_eq!(s3["summary"]["released"]["count"], 50);

    // Sessions without pruning events get a null summary.
    for sid in ["ses-001", "ses-002"] {
        let row = sessions
            .iter()
            .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(sid))
            .ok_or_else(|| format!("should contain a {sid} row"))?;
        assert_eq!(row["summary"], serde_json::Value::Null);
    }

    // Totals aggregate numeric fields across all sessions.
    let total = &parsed["pruning"]["total"];
    assert_eq!(total["reclaimed_tokens"], 12000);
    assert_eq!(total["marked_count"], 120);
    assert_eq!(total["marked_tokens"], 12000);
    assert_eq!(total["released_count"], 50);
    assert_eq!(total["released_tokens"], 5000);
    assert_eq!(total["blocks"], 1);
    Ok(())
}

#[test]
fn test_stats_multi_session_pruning_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zinspect()
        .args(["stats", "--sessions", "3", "--pruning", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Cross-Session Pruning Reclamation"),
        "output should contain the cross-session pruning title"
    );
    assert!(stdout.contains("ses-003"), "output should list ses-003");
    assert!(stdout.contains("Total"), "output should contain totals row");
    Ok(())
}

// ── Default aggregation across multiple databases ───────────────────────────

/// Build a hermetic environment with both fixture DBs and an empty log
/// directory, ready for an aggregation test that passes no `--db`.
fn two_db_env() -> Result<TestEnv, Box<dyn std::error::Error>> {
    let env = TestEnv::new()?;
    TestFixture::create_db(&env.opencode_data().join("opencode.db"))?;
    zutil::test_db::create_second_db(
        &env.opencode_data().join("opencode-stable.db"),
    )?;

    // The aggregate fixture has no JSONL logs for ses-900; seed an empty
    // log dir so log resolution returns empty events instead of globbing
    // the real home directory.
    let _ = fs::create_dir_all(env.zoo_log_dir());

    Ok(env)
}

#[test]
fn test_stats_default_aggregates_two_databases() -> TestResult {
    let env = two_db_env()?;

    // No --db: the session living only in the second DB must appear in
    // the multi-session stats query.
    let output = env
        .command(ZINSPECT_BIN)
        .args(["stats", "--sessions", "5", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "default stats should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let ids: Vec<&str> = parsed["sessions"]
        .as_array()
        .ok_or("sessions should be an array")?
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()))
        .collect();
    assert!(
        ids.contains(&"ses-900"),
        "default stats must include the second-DB session, got: {ids:?}"
    );
    assert!(
        ids.contains(&"ses-001"),
        "first-DB sessions still included, got: {ids:?}"
    );
    Ok(())
}

#[test]
fn test_stats_explicit_db_only_sees_that_db() -> TestResult {
    let env = two_db_env()?;
    let data_dir = env.opencode_data().to_string_lossy().to_string();

    // First DB only: ses-900 must be absent from the stats query.
    let output = env
        .command(ZINSPECT_BIN)
        .args([
            "--db",
            &format!("{data_dir}/opencode.db"),
            "stats",
            "--sessions",
            "5",
            "--json",
            "--no-color",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "explicit --db stats should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let ids: Vec<&str> = parsed["sessions"]
        .as_array()
        .ok_or("sessions should be an array")?
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()))
        .collect();
    assert!(
        !ids.contains(&"ses-900"),
        "explicit --db must not aggregate, got: {ids:?}"
    );

    // Second DB only: exactly the ses-900 row.
    let output = env
        .command(ZINSPECT_BIN)
        .args([
            "--db",
            &format!("{data_dir}/opencode-stable.db"),
            "stats",
            "--sessions",
            "5",
            "--json",
            "--no-color",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "explicit --db stable stats should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let ids: Vec<&str> = parsed["sessions"]
        .as_array()
        .ok_or("sessions should be an array")?
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()))
        .collect();
    assert_eq!(ids, vec!["ses-900"], "only the second-DB session visible");
    Ok(())
}

// ── pi host tests ───────────────────────────────────────────────────────────

/// Write a `pi-<sid>.log` zoo log fixture under the env's `~/.zoo/log`.
fn write_pi_zoo_log(
    env: &TestEnv,
    sid: &str,
    events: &[Value],
) -> std::io::Result<()> {
    let log_dir = env.zoo_log_dir();
    fs::create_dir_all(&log_dir)?;
    let content: Vec<String> = events.iter().map(Value::to_string).collect();
    fs::write(log_dir.join(format!("pi-{sid}.log")), content.join("\n"))
}

#[test]
fn test_stats_pi_single_session_token_aggregation() -> TestResult {
    let env = TestEnv::new()?;

    let lines = pi_session_lines(
        PI_UUID,
        1_715_000_000_000,
        &[
            assistant_message(
                "m1",
                1_715_000_010_000,
                "first",
                Some(json!({
                    "input": 7725, "output": 141, "cacheRead": 0,
                    "cacheWrite": 0, "cost": {"total": 0.001},
                })),
                None,
            ),
            assistant_message(
                "m2",
                1_715_000_020_000,
                "second",
                Some(json!({
                    "input": 100, "output": 200, "cacheRead": 300,
                    "cacheWrite": 400, "cost": {"total": 0.002},
                })),
                None,
            ),
        ],
    );
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;
    write_pi_zoo_log(
        &env,
        PI_UUID,
        &[json!({
            "hook": "subagent-prompt", "event": "validate", "level": "info",
            "timestamp": "2024-05-06T12:53:25Z", "sessionId": PI_UUID,
        })],
    )?;

    let output = env
        .command(ZINSPECT_BIN)
        .args(["stats", PI_UUID, "--tokens", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "pi stats should exit 0, got {:?}",
        output.status.code()
    );

    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["total_input"], 7825.0);
    assert_eq!(parsed["total_output"], 341.0);
    assert_eq!(parsed["total_cache_read"], 300.0);
    assert_eq!(parsed["total_cache_write"], 400.0);
    assert_eq!(parsed["est_cost"], 0.003);
    assert_eq!(parsed["num_steps"], 2);
    Ok(())
}

#[test]
fn test_stats_sessions_merges_both_hosts() -> TestResult {
    let env = TestEnv::new()?;

    // OpenCode fixture: three root sessions with step-finish usage.
    TestFixture::create_db(&env.opencode_data().join("opencode.db"))?;

    // pi fixture: two sessions at interleaved start times.
    let pi_1 = "01a04bc0-fa14-76d5-95ec-b9e6f11a2233";
    let pi_2 = "01a04bc0-fa14-76d5-95ec-c8d5ee80f707";
    let lines_1 = pi_session_lines(
        pi_1,
        1_715_000_300_000,
        &[assistant_message(
            "m1",
            1_715_000_310_000,
            "one",
            Some(json!({
                "input": 10, "output": 20, "cacheRead": 0, "cacheWrite": 0,
                "cost": {"total": 0.0005},
            })),
            None,
        )],
    );
    let lines_2 = pi_session_lines(
        pi_2,
        1_715_000_500_000,
        &[assistant_message(
            "m1",
            1_715_000_510_000,
            "two",
            Some(json!({
                "input": 30, "output": 40, "cacheRead": 0, "cacheWrite": 0,
                "cost": {"total": 0.001},
            })),
            None,
        )],
    );
    pi_data_dir(env.pi_data(), &[(pi_1, &lines_1), (pi_2, &lines_2)])?;

    let output = env
        .command(ZINSPECT_BIN)
        .args(["stats", "--sessions", "5", "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "merged stats should exit 0, got {:?}",
        output.status.code()
    );

    let parsed = parse_stdout_json(&output)?;
    let sessions =
        parsed["sessions"].as_array().ok_or("sessions should be an array")?;
    assert_eq!(sessions.len(), 5, "three opencode + two pi sessions");
    let ids: Vec<&str> = sessions
        .iter()
        .filter_map(|s| s.get("id").and_then(Value::as_str))
        .collect();
    for expected in ["ses-001", "ses-002", "ses-003", pi_1, pi_2] {
        assert!(ids.contains(&expected), "missing {expected}: {ids:?}");
    }

    // pi token totals flow through its usage events…
    let pi_2_row = sessions
        .iter()
        .find(|s| s.get("id").and_then(Value::as_str) == Some(pi_2))
        .ok_or("pi-2 row present")?;
    assert_eq!(pi_2_row["input"], 30.0);
    assert_eq!(pi_2_row["output"], 40.0);

    // …and opencode sessions aggregate their step-finish usage.
    let oc_row = sessions
        .iter()
        .find(|s| s.get("id").and_then(Value::as_str) == Some("ses-001"))
        .ok_or("ses-001 row present")?;
    assert_eq!(oc_row["input"], 300.0);
    Ok(())
}

#[test]
fn test_impact_pi_session_tool_counts() -> TestResult {
    let env = TestEnv::new()?;

    // Two bash calls: use at T2/T5, results at T3/T6.
    let lines = pi_session_lines(
        PI_UUID,
        1_715_000_000_000,
        &[
            user_message("m0", 1_715_000_001_000, "analyze this"),
            assistant_message(
                "m2",
                1_715_000_010_000,
                "calling bash",
                Some(json!({
                    "input": 100, "output": 50, "cacheRead": 0,
                    "cacheWrite": 0, "cost": {"total": 0.001},
                })),
                Some(("call-1", "bash")),
            ),
            tool_result_message(
                "m3",
                1_715_000_015_000,
                "call-1",
                "bash",
                "ok",
            ),
            assistant_message(
                "m5",
                1_715_000_020_000,
                "calling bash again",
                Some(json!({
                    "input": 200, "output": 100, "cacheRead": 30,
                    "cacheWrite": 40, "cost": {"total": 0.002},
                })),
                Some(("call-2", "bash")),
            ),
            tool_result_message(
                "m6",
                1_715_000_030_000,
                "call-2",
                "bash",
                "done",
            ),
        ],
    );
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;
    write_pi_zoo_log(
        &env,
        PI_UUID,
        &[json!({
            "hook": "subagent-prompt", "event": "validate", "level": "info",
            "timestamp": "2024-05-06T12:53:35Z", "sessionId": PI_UUID,
        })],
    )?;

    let output = env
        .command(ZINSPECT_BIN)
        .args(["impact", PI_UUID, "--json", "--no-color"])
        .output()?;
    assert!(
        output.status.success(),
        "pi impact should exit 0, got {:?}",
        output.status.code()
    );

    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["sessions_analyzed"], json!([PI_UUID]));
    assert!(
        parsed["hook_aggregation"]
            .as_object()
            .ok_or("hook_aggregation object")?
            .contains_key("subagent-prompt:validate"),
        "pi hooks must populate the aggregation"
    );
    let usage = parsed["tool_usage"]
        .as_array()
        .ok_or("tool_usage should be present for a pi session with tools")?;
    assert_eq!(usage[0]["session_id"], PI_UUID);
    assert_eq!(usage[0]["tools"]["bash"]["calls"], 2);
    assert_eq!(usage[0]["tools"]["bash"]["duration_ms"], 15000);
    Ok(())
}

// ── antigravity host tests ──────────────────────────────────────────────────

const AG_UUID: &str = "22222222-3333-4444-5555-666666666666";

fn write_ag_zoo_log(
    env: &TestEnv,
    sid: &str,
    events: &[Value],
) -> std::io::Result<()> {
    let log_dir = env.zoo_log_dir();
    fs::create_dir_all(&log_dir)?;
    let content: Vec<String> = events.iter().map(Value::to_string).collect();
    fs::write(
        log_dir.join(format!("antigravity-{sid}.log")),
        content.join("\n"),
    )
}

#[test]
fn test_stats_antigravity_single_and_multi_and_impact() -> TestResult {
    let env = TestEnv::new()?;
    let steps = vec![
        ztest::antigravity::user_input(
            0,
            1_715_000_000_000,
            "run inspect checks",
        ),
        ztest::antigravity::planner_response(
            1,
            1_715_000_010_000,
            Some("gemini-4-pro"),
            Some("thinking"),
            Some("calling bash"),
            &[("bash", json!({"command": "ls"}))],
            Some((120, 40, 60)),
        ),
        ztest::antigravity::generic_result(2, 1_715_000_022_000, "done", false),
    ];
    ztest::antigravity::data_dir(env.antigravity_data(), &[(AG_UUID, &steps)])?;
    write_ag_zoo_log(
        &env,
        AG_UUID,
        &[json!({
            "hook": "subagent-prompt",
            "event": "validate",
            "level": "info",
            "timestamp": "2024-05-06T12:53:35Z",
            "sessionId": AG_UUID,
        })],
    )?;

    // Single-session stats with explicit --host antigravity
    let stats_out = env
        .command(ZINSPECT_BIN)
        .args([
            "--host",
            "antigravity",
            "stats",
            AG_UUID,
            "--json",
            "--no-color",
        ])
        .output()?;
    assert!(
        stats_out.status.success(),
        "antigravity stats failed: {}",
        String::from_utf8_lossy(&stats_out.stderr)
    );
    let parsed = parse_stdout_json(&stats_out)?;
    assert_eq!(parsed["session_id"], AG_UUID);
    assert_eq!(parsed["token_summary"]["total_input"], 120.0);
    assert_eq!(parsed["token_summary"]["total_output"], 40.0);
    assert_eq!(parsed["token_summary"]["total_cache_read"], 60.0);

    // Multi-session stats with --host antigravity
    let multi_out = env
        .command(ZINSPECT_BIN)
        .args([
            "--host",
            "antigravity",
            "stats",
            "--sessions",
            "5",
            "--json",
            "--no-color",
        ])
        .output()?;
    assert!(multi_out.status.success());
    let multi_parsed = parse_stdout_json(&multi_out)?;
    let sessions =
        multi_parsed["sessions"].as_array().ok_or("sessions array")?;
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["id"], AG_UUID);
    assert_eq!(sessions[0]["input"], 120.0);
    assert_eq!(sessions[0]["output"], 40.0);

    // Impact with tool usage duration
    let impact_out = env
        .command(ZINSPECT_BIN)
        .args([
            "--host",
            "antigravity",
            "impact",
            AG_UUID,
            "--json",
            "--no-color",
        ])
        .output()?;
    assert!(impact_out.status.success());
    let impact_parsed = parse_stdout_json(&impact_out)?;
    let usage =
        impact_parsed["tool_usage"].as_array().ok_or("tool_usage array")?;
    assert_eq!(usage[0]["session_id"], AG_UUID);
    assert_eq!(usage[0]["tools"]["bash"]["calls"], 1);
    assert_eq!(usage[0]["tools"]["bash"]["duration_ms"], 12_000);

    Ok(())
}
