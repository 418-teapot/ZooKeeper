//! Integration tests for the `zfind` CLI binary.
//!
//! These tests verify exit codes and basic CLI behavior by running
//! the compiled binary as an external process.  Fixture-based tests
//! use a temporary SQLite database (`OpenCode`) and/or temporary JSONL
//! session files (pi) to exercise the full command pipeline (search,
//! list, show, message).

use std::fs;
use std::path::Path;
use std::process::Command;

use rusqlite::Connection;
use serde_json::Value;
use ztest::pi::{
    assistant_message, session_lines as pi_session_lines, tool_result_message,
    user_message,
};
use ztest::{TestEnv, TestResult};

/// Path to the `zfind` binary, set by `cargo test`.
const ZFIND_BIN: &str = env!("CARGO_BIN_EXE_zfind");

/// A DB path that is guaranteed not to exist.
const NO_DB: &str = "/tmp/zfind-test-nonexistent.db";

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

#[test]
fn test_help_exits_0() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZFIND_BIN).arg("--help").output()?;
    assert!(
        output.status.success(),
        "zfind --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("ZooKeeper"), "help should mention 'ZooKeeper'");
    assert!(stdout.contains("search"), "help should show 'search' subcommand");
    assert!(stdout.contains("list"), "help should show 'list' subcommand");
    assert!(stdout.contains("show"), "help should show 'show' subcommand");
    assert!(
        stdout.contains("message"),
        "help should show 'message' subcommand"
    );
    assert!(
        stdout.contains("--host"),
        "help should show the global '--host' flag"
    );
    Ok(())
}

#[test]
fn test_list_with_nonexistent_db_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output =
        env.command(ZFIND_BIN).args(["--db", NO_DB, "list"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zfind list with nonexistent DB should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no sessions found"),
        "stderr should mention 'no sessions found', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_show_invalid_with_nonexistent_db_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZFIND_BIN)
        .args(["--db", NO_DB, "show", "nonexistent-session-xyz"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zfind show with nonexistent DB should exit 2, got {:?}",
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
fn test_message_invalid_with_nonexistent_db_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZFIND_BIN)
        .args(["--db", NO_DB, "message", "invalid-msg-id"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zfind message with nonexistent DB should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no messages found"),
        "stderr should mention 'no messages found', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_json_list_with_nonexistent_db_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZFIND_BIN)
        .args(["--db", NO_DB, "--json", "list"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zfind --json list with nonexistent DB should exit 2, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    if !stdout.trim().is_empty() {
        let parsed: Result<Value, _> = serde_json::from_str(stdout.trim());
        assert!(parsed.is_ok(), "JSON output should be valid, got: {stdout}");
    }
    Ok(())
}

#[test]
fn test_list_help_shows_all_flag() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZFIND_BIN).args(["list", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zfind list --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("-a, --all"),
        "list --help should show '-a, --all' flag, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_list_all_with_nonexistent_db_exits_2() -> TestResult {
    let env = TestEnv::new()?;
    let output = env
        .command(ZFIND_BIN)
        .args(["--db", NO_DB, "list", "--all"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "zfind list --all with nonexistent DB should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no sessions found"),
        "stderr should mention 'no sessions found', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_no_args_exits_1() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZFIND_BIN).output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "zfind with no args should exit 1, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.is_empty(),
        "stderr should be empty (help goes to stdout), got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_short_help_and_parse_errors() -> TestResult {
    let env = TestEnv::new()?;

    let help_out = env.command(ZFIND_BIN).arg("-h").output()?;
    assert!(help_out.status.success());
    assert!(String::from_utf8_lossy(&help_out.stdout).contains("ZooKeeper"));

    for args in [
        &["--unknown-flag"][..],
        &["unknown-subcmd"][..],
        &["--host", "invalid", "list"][..],
        &["show"][..],
        &["message"][..],
        &["message", "m1", "--scan", "not-a-number"][..],
        &["search", "kw", "--session-list-limit", "bad"][..],
    ] {
        let output = env.command(ZFIND_BIN).args(args).output()?;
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
fn test_search_help_shows_search_specific_flags() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZFIND_BIN).args(["search", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zfind search --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("--exact"),
        "search --help should show --exact flag"
    );
    assert!(
        stdout.contains("--session-list-limit"),
        "search --help should show --session-list-limit flag"
    );
    Ok(())
}

#[test]
fn test_show_help_shows_show_specific_usage() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZFIND_BIN).args(["show", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zfind show --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("SESSION_ID"),
        "show --help should mention SESSION_ID positional arg"
    );
    Ok(())
}

#[test]
fn test_message_help_shows_message_specific_flags() -> TestResult {
    let env = TestEnv::new()?;
    let output = env.command(ZFIND_BIN).args(["message", "--help"]).output()?;
    assert!(
        output.status.success(),
        "zfind message --help should exit 0, got {}",
        output.status
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("--session"),
        "message --help should show --session flag"
    );
    assert!(
        stdout.contains("--scan"),
        "message --help should show --scan flag"
    );
    Ok(())
}

// ── Test Fixture ──────────────────────────────────────────────────────────────

/// A test fixture that provisions a temporary SQLite database with session,
/// message, and part tables populated with sample data.
struct TestFixture {
    /// Hermetic environment; its opencode data dir holds the fixture DB.
    env: TestEnv,
    /// Absolute path to the SQLite database file.
    db_path: String,
}

impl TestFixture {
    /// Create a new fixture with a populated database.
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let env = TestEnv::new()?;
        let db_path = env.opencode_data().join("opencode.db");
        let db_path_str = db_path.to_string_lossy().to_string();

        Self::create_db(&db_path)?;

        Ok(Self { env, db_path: db_path_str })
    }

    /// Build a `Command` that runs `zfind` with `--db` set to the fixture's
    /// database and `--no-color`.
    fn zfind(&self) -> Command {
        let mut cmd = self.env.command(ZFIND_BIN);
        cmd.args(["--db", &self.db_path, "--no-color"]);
        cmd
    }

    fn seed_ses_002(conn: &Connection) -> rusqlite::Result<()> {
        zutil::test_db::insert_message(
            conn,
            "msg-003",
            "ses-002",
            "user",
            1,
            1_715_000_210_000,
            r#"{"time":{"created":1715000210000},"text":"how does the migration work?"}"#,
        )?;

        zutil::test_db::insert_message(
            conn,
            "msg-004",
            "ses-002",
            "assistant",
            2,
            1_715_000_220_000,
            concat!(
                r#"{"agent":"lynx","content":[],"#,
                r#""tokens":{"input":100,"output":50,"cache":{"read":30,"write":10}},"cost":0.005}"#,
            ),
        )?;
        zutil::test_db::insert_part(
            conn,
            &zutil::test_db::PartRow {
                message_id: "msg-004",
                session_id: "ses-002",
                ordinal: 0,
                part_type: "text",
                call_id: None,
                time_created: 1_715_000_220_000,
                time_updated: 1_715_000_220_000,
                data: r#"{"type":"text","text":"Here is the summary of the migration process..."}"#,
            },
        )?;
        zutil::test_db::insert_part(
            conn,
            &zutil::test_db::PartRow {
                message_id: "msg-004",
                session_id: "ses-002",
                ordinal: 1,
                part_type: "tool",
                call_id: Some("part-006"),
                time_created: 1_715_000_221_000,
                time_updated: 1_715_000_221_000,
                data: concat!(
                    r#"{"type":"tool","id":"part-006","name":"migrate","#,
                    r#""state":{"status":"completed","input":{"from":"v2","to":"v3"},"#,
                    r#""content":[{"type":"text","text":"150 rows migrated"}]}}"#,
                ),
            },
        )?;
        Ok(())
    }

    fn create_db(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
        let conn = Connection::open(path)?;

        zutil::test_db::create_common_tables(&conn)?;
        zutil::test_db::seed_common_sessions(&conn)?;

        zutil::test_db::insert_message(
            &conn,
            "msg-001",
            "ses-001",
            "user",
            1,
            1_715_000_010_000,
            r#"{"time":{"created":1715000010000},"text":"fix the auth middleware bug"}"#,
        )?;

        zutil::test_db::insert_message(
            &conn,
            "msg-002",
            "ses-001",
            "assistant",
            2,
            1_715_000_020_000,
            r#"{"agent":"beaver","model":{"providerID":"openai","id":"gpt-5"},"content":[]}"#,
        )?;
        zutil::test_db::insert_part(
            &conn,
            &zutil::test_db::PartRow {
                message_id: "msg-002",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "reasoning",
                call_id: None,
                time_created: 1_715_000_020_000,
                time_updated: 1_715_000_020_000,
                data: r#"{"type":"reasoning","id":"part-002","text":"I need to read the auth file"}"#,
            },
        )?;
        zutil::test_db::insert_part(
            &conn,
            &zutil::test_db::PartRow {
                message_id: "msg-002",
                session_id: "ses-001",
                ordinal: 1,
                part_type: "tool",
                call_id: Some("part-003"),
                time_created: 1_715_000_021_000,
                time_updated: 1_715_000_021_000,
                data: concat!(
                    r#"{"type":"tool","id":"part-003","name":"read","#,
                    r#""state":{"status":"completed","input":{"filePath":"src/auth.ts","limit":50},"#,
                    r#""content":[{"type":"text","text":"// auth middleware"}]}}"#,
                ),
            },
        )?;

        Self::seed_ses_002(&conn)?;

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
}

// ── Fixture-based integration tests ──────────────────────────────────────────

#[test]
fn test_search_keyword_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["search", "auth"]).output()?;
    assert!(
        output.status.success(),
        "search auth should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "ses-001");
    Ok(())
}

#[test]
fn test_search_keyword_multi_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["search", "a"]).output()?;
    assert!(
        output.status.success(),
        "search a should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Found"),
        "table output should contain 'Found', got: {stdout}"
    );
    assert!(
        stdout.contains("ses-001"),
        "output should contain ses-001, got: {stdout}"
    );
    assert!(
        stdout.contains("ses-002"),
        "output should contain ses-002, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_search_keyword_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["search", "auth", "--json"]).output()?;
    assert!(
        output.status.success(),
        "search auth --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["keyword"], "auth");
    assert_eq!(parsed["matches"], 1);
    assert!(parsed["sessions"].is_array());
    assert_eq!(parsed["sessions"][0]["id"], "ses-001");
    Ok(())
}

#[test]
fn test_search_exact_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zfind()
        .args(["search", "--exact", "auth middleware debug", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "search --exact --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 1);
    assert_eq!(parsed["sessions"][0]["id"], "ses-001");
    Ok(())
}

#[test]
fn test_search_no_match() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["search", "nonexistent"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "search nonexistent should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no sessions found matching"),
        "stderr should mention 'no sessions found matching', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_search_no_keyword() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().arg("search").output()?;
    assert_eq!(
        output.status.code(),
        Some(1),
        "search with no args should exit 1, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("either a keyword or --exact"),
        "stderr should mention 'either a keyword or --exact', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_list_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().arg("list").output()?;
    assert!(
        output.status.success(),
        "list should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("All main sessions"),
        "table output should contain 'All main sessions', got: {stdout}"
    );
    assert!(
        stdout.contains("ses-001"),
        "output should contain ses-001, got: {stdout}"
    );
    assert!(
        stdout.contains("ses-002"),
        "output should contain ses-002, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_list_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["list", "--json"]).output()?;
    assert!(
        output.status.success(),
        "list --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["keyword"], "");
    assert_eq!(parsed["matches"], 2);
    let sessions = parsed["sessions"].as_array().ok_or("sessions array")?;
    assert_eq!(sessions.len(), 2);
    Ok(())
}

#[test]
fn test_list_all_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["list", "--all"]).output()?;
    assert!(
        output.status.success(),
        "list --all should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("All sessions (including sub-sessions"),
        "table output should contain 'All sessions (including sub-sessions', \
         got: {stdout}"
    );
    assert!(
        stdout.contains("ses-003"),
        "output should contain child session ses-003, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_list_all_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["list", "--all", "--json"]).output()?;
    assert!(
        output.status.success(),
        "list --all --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 3);
    let sessions = parsed["sessions"].as_array().ok_or("sessions array")?;
    assert_eq!(sessions.len(), 3);
    Ok(())
}

#[test]
fn test_show_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["show", "ses-001"]).output()?;
    assert!(
        output.status.success(),
        "show ses-001 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Events for session"),
        "output should contain 'Events for session', got: {stdout}"
    );
    assert!(
        stdout.contains("ses-001"),
        "output should contain ses-001, got: {stdout}"
    );
    assert!(
        stdout.contains("msg-001"),
        "output should contain msg-001, got: {stdout}"
    );
    assert!(
        stdout.contains("Model:"),
        "meta block should show Model, got: {stdout}"
    );
    assert!(
        stdout.contains("openai/gpt-5"),
        "meta block should show the session model, got: {stdout}"
    );
    assert!(
        stdout.contains("Agent:"),
        "meta block should show Agent, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_show_table_hides_model_when_absent() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["show", "ses-002"]).output()?;
    assert!(
        output.status.success(),
        "show ses-002 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Agent: lynx"),
        "meta block should show the agent, got: {stdout}"
    );
    assert!(
        !stdout.contains("Model:"),
        "meta block should omit Model for a model-less session, got: \
         {stdout}"
    );
    Ok(())
}

#[test]
fn test_show_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["show", "ses-001", "--json"]).output()?;
    assert!(
        output.status.success(),
        "show ses-001 --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["keyword"], "ses-001");
    assert_eq!(parsed["matches"], 4);
    let messages = parsed["messages"].as_array().ok_or("messages array")?;
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[0]["id"], "msg-001");
    assert_eq!(messages[0]["role"], "user");
    assert_eq!(messages[1]["id"], "part-002");
    assert_eq!(messages[1]["role"], "reasoning");
    assert_eq!(messages[2]["id"], "part-003");
    assert_eq!(messages[2]["role"], "tool_use");
    assert_eq!(messages[3]["id"], "part-003");
    assert_eq!(messages[3]["role"], "tool_result");
    assert_eq!(messages[3]["host"], "opencode");
    Ok(())
}

#[test]
fn test_show_ambiguous_prefix() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["show", "ses-"]).output()?;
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

#[test]
fn test_show_no_messages() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["show", "ses-003"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "show ses-003 (no messages) should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no messages found"),
        "stderr should mention 'no messages found', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_message_json() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["message", "msg-004", "--json"]).output()?;
    assert!(
        output.status.success(),
        "message msg-004 --json should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 1);
    assert_eq!(parsed["messages"][0]["id"], "msg-004");
    assert_eq!(parsed["messages"][0]["role"], "assistant");
    assert_eq!(parsed["messages"][0]["host"], "opencode");
    assert!(
        parsed["messages"][0].get("agent").is_none(),
        "message rows should not carry a per-message agent"
    );
    Ok(())
}

#[test]
fn test_message_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["message", "msg-004"]).output()?;
    assert!(
        output.status.success(),
        "message msg-004 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Message:"),
        "output should contain 'Message:', got: {stdout}"
    );
    assert!(
        stdout.contains("msg-004"),
        "output should contain msg-004 id, got: {stdout}"
    );
    assert!(
        stdout.contains("Role:"),
        "output should contain 'Role:', got: {stdout}"
    );
    assert!(
        stdout.contains("Tokens:"),
        "output should contain 'Tokens:', got: {stdout}"
    );
    assert!(
        stdout.contains("Timestamp:"),
        "output should contain 'Timestamp:', got: {stdout}"
    );
    assert!(
        stdout.contains("Part 1 (text):"),
        "output should contain text part, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_message_tool_event_table() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["message", "part-003"]).output()?;
    assert!(
        output.status.success(),
        "message part-003 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Part 1 (tool: read):"),
        "output should contain tool part, got: {stdout}"
    );
    assert!(
        stdout.contains("Input:"),
        "output should show tool input, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_message_with_session() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix
        .zfind()
        .args(["message", "msg-004", "--session", "ses-002"])
        .output()?;
    assert!(
        output.status.success(),
        "message msg-004 --session ses-002 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("msg-004"),
        "output should contain msg-004, got: {stdout}"
    );
    Ok(())
}

#[test]
fn test_message_no_match() -> TestResult {
    let fix = TestFixture::new()?;
    let output = fix.zfind().args(["message", "nonexistent"]).output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "message nonexistent should exit 2, got {:?}",
        output.status.code()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("no messages found matching"),
        "stderr should mention 'no messages found matching', got: {stderr}"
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
fn test_default_no_db_list_aggregates_two_databases() -> TestResult {
    let env = two_db_env()?;

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "list", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "default list should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 3, "expected all sessions from both DBs");
    let ids: Vec<&str> = parsed["sessions"]
        .as_array()
        .ok_or("sessions array")?
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()))
        .collect();
    assert!(
        ids.contains(&"ses-900"),
        "default invocation must list the second-DB session, got: {ids:?}"
    );
    assert!(ids.contains(&"ses-001"), "first-DB sessions still listed");
    Ok(())
}

#[test]
fn test_default_search_finds_session_only_in_second_db() -> TestResult {
    let env = two_db_env()?;

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "search", "archived"])
        .output()?;
    assert!(
        output.status.success(),
        "default search should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        stdout.trim(),
        "ses-900",
        "search without --db must find the second-DB session"
    );
    Ok(())
}

#[test]
fn test_explicit_db_preserves_single_db_behavior() -> TestResult {
    let env = two_db_env()?;
    let data_dir = env.opencode_data().to_string_lossy().to_string();

    let output = env
        .command(ZFIND_BIN)
        .args([
            "--db",
            &format!("{data_dir}/opencode.db"),
            "--no-color",
            "list",
            "--json",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "explicit --db list should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 2, "explicit DB must not aggregate");
    let ids: Vec<&str> = parsed["sessions"]
        .as_array()
        .ok_or("sessions array")?
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()))
        .collect();
    assert!(
        !ids.contains(&"ses-900"),
        "ses-900 must not appear when --db is the first DB, got: {ids:?}"
    );

    let output = env
        .command(ZFIND_BIN)
        .args([
            "--db",
            &format!("{data_dir}/opencode-stable.db"),
            "--no-color",
            "list",
            "--json",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "explicit --db stable list should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 1);
    assert_eq!(parsed["sessions"][0]["id"], "ses-900");

    let output = env
        .command(ZFIND_BIN)
        .args([
            "--db",
            &format!("{data_dir}/opencode.db"),
            "--no-color",
            "search",
            "archived",
        ])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "search archived --db first.db should exit 2, got {:?}",
        output.status.code()
    );
    Ok(())
}

// ── pi host tests ───────────────────────────────────────────────────────────

/// A pi session id with UUID shape.
const PI_UUID: &str = "01a04bc0-fa14-76d5-95ec-a8d5ee80f706";

/// A pi fixture session with user turn, assistant tool call, and result.
fn pi_events_session_lines() -> Vec<String> {
    pi_session_lines(
        PI_UUID,
        1_715_000_000_000,
        &[
            user_message("m1", 1_715_000_001_000, "refactor the parser module"),
            assistant_message(
                "m2",
                1_715_000_010_000,
                "calling bash",
                None,
                Some(("call-1", "bash")),
            ),
            tool_result_message(
                "m3",
                1_715_000_015_000,
                "call-1",
                "bash",
                "all tests passed",
            ),
        ],
    )
}

#[test]
fn test_pi_search_hits_session() -> TestResult {
    let env = TestEnv::new()?;
    let lines = pi_events_session_lines();
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "--host", "pi", "search", "parser"])
        .output()?;
    assert!(
        output.status.success(),
        "pi search should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), PI_UUID);

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "--host", "pi", "search", "tests passed"])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), PI_UUID, "tool-result text must match");
    Ok(())
}

#[test]
fn test_pi_search_exact_matches_untruncated_long_title() -> TestResult {
    let env = TestEnv::new()?;
    let long_title = "refactor the entire authentication flow and add \
                      integration tests for the new session model";
    assert!(long_title.chars().count() > 60);
    let lines = pi_session_lines(
        PI_UUID,
        1_715_000_000_000,
        &[user_message("m1", 1_715_000_001_000, long_title)],
    );
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "--host", "pi", "search", "--exact", long_title])
        .output()?;
    assert!(
        output.status.success(),
        "pi exact search should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), PI_UUID, "full title must exact-match");

    let truncated: String = long_title.chars().take(60).collect();
    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "--host", "pi", "search", "--exact", &truncated])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "a truncated prefix must not be an exact title match"
    );
    Ok(())
}

#[test]
fn test_pi_message_scan_hits_newest_across_cwd_dirs() -> TestResult {
    let env = TestEnv::new()?;
    fs::create_dir_all(env.pi_data().join("sessions").join("--a--"))?;
    fs::create_dir_all(env.pi_data().join("sessions").join("--z--"))?;
    let new_lines = pi_session_lines(
        "01a04bc0-fa14-76d5-95ec-222222222222",
        1_715_000_100_000,
        &[user_message("mnew", 1_715_000_101_000, "newest turn")],
    );
    fs::write(
        env.pi_data()
            .join("sessions")
            .join("--a--")
            .join("2026-08-29T04-22-13-268Z_01a04bc0-fa14-76d5-95ec-222222222222.jsonl"),
        new_lines.join("\n"),
    )?;
    let old_lines = pi_session_lines(
        "01a04bc0-fa14-76d5-95ec-111111111111",
        1_715_000_000_000,
        &[user_message("mold", 1_715_000_001_000, "oldest turn")],
    );
    fs::write(
        env.pi_data()
            .join("sessions")
            .join("--z--")
            .join("2026-08-01T00-00-00-000Z_01a04bc0-fa14-76d5-95ec-111111111111.jsonl"),
        old_lines.join("\n"),
    )?;

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "--host", "pi", "message", "mnew", "--scan", "1"])
        .output()?;
    assert!(
        output.status.success(),
        "pi message --scan 1 should exit 0, got {:?}",
        output.status.code()
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("mnew"),
        "scan 1 must find the message of the newest session, got: {stdout}"
    );
    assert!(
        !stdout.contains("mold"),
        "scan 1 must not reach the older decoy session, got: {stdout}"
    );

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "--host", "pi", "message", "mold", "--scan", "1"])
        .output()?;
    assert_eq!(
        output.status.code(),
        Some(2),
        "the older session must be outside the --scan 1 budget"
    );
    Ok(())
}

#[test]
fn test_pi_show_json() -> TestResult {
    let env = TestEnv::new()?;
    let lines = pi_events_session_lines();
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;

    let output = env
        .command(ZFIND_BIN)
        .args(["show", PI_UUID, "--host", "pi", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "pi show should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["keyword"], PI_UUID);
    assert_eq!(parsed["matches"], 4);
    let messages = parsed["messages"].as_array().ok_or("messages array")?;
    assert_eq!(messages[0]["id"], "m1");
    assert_eq!(messages[0]["role"], "user");
    assert_eq!(messages[1]["id"], "m2");
    assert_eq!(messages[1]["role"], "assistant");
    assert_eq!(messages[2]["id"], "call-1");
    assert_eq!(messages[2]["role"], "tool_use");
    assert_eq!(messages[3]["id"], "call-1");
    assert_eq!(messages[3]["role"], "tool_result");
    assert_eq!(messages[3]["host"], "pi");
    Ok(())
}

#[test]
fn test_list_merges_both_hosts_with_markers() -> TestResult {
    let env = TestEnv::new()?;
    TestFixture::create_db(&env.opencode_data().join("opencode.db"))?;
    let lines = pi_events_session_lines();
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "list", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "merged list should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 3);
    let sessions = parsed["sessions"].as_array().ok_or("sessions array")?;
    let ids: Vec<&str> = sessions
        .iter()
        .filter_map(|s| s.get("id").and_then(Value::as_str))
        .collect();
    for expected in ["ses-001", "ses-002", PI_UUID] {
        assert!(ids.contains(&expected), "missing {expected}: {ids:?}");
    }
    let hosts: Vec<&str> = sessions
        .iter()
        .filter_map(|s| s.get("host").and_then(Value::as_str))
        .collect();
    assert!(hosts.contains(&"opencode"), "opencode rows present");
    assert!(hosts.contains(&"pi"), "pi rows present");

    let output = env
        .command(ZFIND_BIN)
        .env("COLUMNS", "200")
        .args(["--no-color", "list"])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("opencode"),
        "table should contain the opencode host marker"
    );
    assert!(stdout.contains("pi"), "table should contain the pi host marker");
    Ok(())
}

#[test]
fn test_pi_list_host_restricted() -> TestResult {
    let env = TestEnv::new()?;
    TestFixture::create_db(&env.opencode_data().join("opencode.db"))?;
    let lines = pi_events_session_lines();
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;

    let output = env
        .command(ZFIND_BIN)
        .args(["--no-color", "--host", "pi", "list", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "--host pi list should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 1);
    let sessions = parsed["sessions"].as_array().ok_or("sessions array")?;
    assert_eq!(sessions[0]["id"], PI_UUID);
    assert_eq!(sessions[0]["host"], "pi");
    Ok(())
}

#[test]
fn test_pi_message_lookup() -> TestResult {
    let env = TestEnv::new()?;
    let lines = pi_events_session_lines();
    pi_data_dir(env.pi_data(), &[(PI_UUID, &lines)])?;

    let output = env
        .command(ZFIND_BIN)
        .args(["message", "m1", "--host", "pi", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "pi message should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 1);
    assert_eq!(parsed["messages"][0]["id"], "m1");
    assert_eq!(parsed["messages"][0]["role"], "user");
    assert_eq!(parsed["messages"][0]["host"], "pi");
    assert_eq!(parsed["messages"][0]["session_id"], PI_UUID);

    let output = env
        .command(ZFIND_BIN)
        .args(["message", "call-1", "--host", "pi", "--json"])
        .output()?;
    assert!(
        output.status.success(),
        "pi toolCall message should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    assert_eq!(parsed["matches"], 2);
    assert_eq!(parsed["messages"][0]["role"], "assistant");
    assert_eq!(parsed["messages"][1]["role"], "tool");
    let parts0 =
        parsed["messages"][0]["parts"].as_array().ok_or("parts array")?;
    assert_eq!(parts0[0]["type"], "tool");
    assert_eq!(parts0[0]["tool"], "bash");
    Ok(())
}

#[test]
fn test_db_implies_opencode_even_with_host_pi() -> TestResult {
    let fix = TestFixture::new()?;
    let output =
        fix.zfind().args(["--host", "pi", "list", "--json"]).output()?;
    assert!(
        output.status.success(),
        "--db + --host pi list should exit 0, got {:?}",
        output.status.code()
    );
    let parsed = parse_stdout_json(&output)?;
    let ids: Vec<&str> = parsed["sessions"]
        .as_array()
        .ok_or("sessions array")?
        .iter()
        .filter_map(|s| s.get("id").and_then(Value::as_str))
        .collect();
    assert!(ids.contains(&"ses-001"), "opencode sessions still listed");
    assert!(
        !ids.contains(&PI_UUID),
        "pi must not be consulted under an explicit --db"
    );
    Ok(())
}

// ── Antigravity host tests ──────────────────────────────────────────────────

const AG_UUID: &str = "22222222-3333-4444-5555-666666666666";
const AG_CHILD_UUID: &str = "22222222-3333-4444-5555-777777777777";

fn ag_sample_steps() -> Vec<Value> {
    vec![
        ztest::antigravity::system_message(
            0,
            1_787_977_330_000,
            "System instruction",
        ),
        ztest::antigravity::user_input(
            1,
            1_787_977_333_000,
            "audit the antigravity parser",
        ),
        ztest::antigravity::planner_response(
            2,
            1_787_977_337_000,
            Some("gemini-4-pro"),
            Some("checking transcript"),
            Some("Running checks now."),
            &[("bash", serde_json::json!({"command": "cargo test"}))],
            Some((300, 50, 20)),
        ),
        ztest::antigravity::generic_result(
            3,
            1_787_977_340_000,
            "antigravity tests passed",
            false,
        ),
    ]
}

#[test]
fn test_antigravity_list_search_show_message_and_auto_uuid() -> TestResult {
    let env = TestEnv::new()?;
    let steps = ag_sample_steps();
    let child_steps = vec![ztest::antigravity::user_input(
        0,
        1_787_977_350_000,
        "child task prompt",
    )];
    ztest::antigravity::data_dir(
        env.antigravity_data(),
        &[(AG_UUID, &steps), (AG_CHILD_UUID, &child_steps)],
    )?;

    // Add conversation_summaries.db so child session has parent_id.
    let db_path = env.antigravity_data().join("conversation_summaries.db");
    let conn = rusqlite::Connection::open(&db_path)?;
    zutil::test_db::create_antigravity_summaries_table(&conn)?;
    zutil::test_db::insert_antigravity_summary(
        &conn,
        &zutil::test_db::AntigravitySummaryRow {
            conversation_id: AG_UUID,
            title: "Antigravity Audit",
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
            title: "Child Audit",
            preview: "",
            last_modified_time: "2026-08-29 04:22:30.000000+00:00",
            workspace_uris: r#"["file:///Users/teapot/Code/ZooKeeper"]"#,
            agent_name: "lynx",
            parent_conversation_id: AG_UUID,
        },
    )?;
    conn.close().map_err(|(_, e)| e)?;

    // --host antigravity list (root only, then -a)
    let list_root = env
        .command(ZFIND_BIN)
        .args(["--host", "antigravity", "list", "--json"])
        .output()?;
    assert!(
        list_root.status.success(),
        "antigravity list failed: {}",
        String::from_utf8_lossy(&list_root.stderr)
    );
    let parsed_list = parse_stdout_json(&list_root)?;
    let sessions =
        parsed_list["sessions"].as_array().ok_or("sessions array")?;
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["id"], AG_UUID);
    assert_eq!(sessions[0]["host"], "antigravity");

    let list_all = env
        .command(ZFIND_BIN)
        .args(["--host", "antigravity", "list", "-a", "--json"])
        .output()?;
    assert!(list_all.status.success());
    let parsed_all = parse_stdout_json(&list_all)?;
    assert_eq!(
        parsed_all["sessions"].as_array().ok_or("sessions array")?.len(),
        2
    );

    // --host antigravity search
    let search_out = env
        .command(ZFIND_BIN)
        .args([
            "--host",
            "antigravity",
            "search",
            "antigravity tests",
            "--json",
        ])
        .output()?;
    assert!(search_out.status.success());
    let parsed_search = parse_stdout_json(&search_out)?;
    assert_eq!(parsed_search["sessions"][0]["id"], AG_UUID);

    // Auto-detect UUID without --host -> show
    let show_out =
        env.command(ZFIND_BIN).args(["show", AG_UUID, "--json"]).output()?;
    assert!(
        show_out.status.success(),
        "auto-detect show failed: {}",
        String::from_utf8_lossy(&show_out.stderr)
    );
    let parsed_show = parse_stdout_json(&show_out)?;
    let msgs = parsed_show["messages"].as_array().ok_or("messages array")?;
    assert_ne!(msgs.as_slice(), &[] as &[Value]);
    assert_eq!(msgs[0]["host"], "antigravity");

    // --host antigravity message lookup
    let msg_out = env
        .command(ZFIND_BIN)
        .args(["--host", "antigravity", "message", "step-2-tc-0", "--json"])
        .output()?;
    assert!(msg_out.status.success());
    let parsed_msg = parse_stdout_json(&msg_out)?;
    assert_eq!(parsed_msg["matches"], 1);
    assert_eq!(parsed_msg["messages"][0]["host"], "antigravity");
    assert_eq!(parsed_msg["messages"][0]["id"], "step-2-tc-0");

    Ok(())
}
