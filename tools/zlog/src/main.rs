//! `ZooKeeper` log filter — real-time JSON log viewer.

use std::fs;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use zutil::cli::{
    ArgSpec, CommandSpec, Matches, OptSpec, ParseAction, opt_json, opt_no_color,
};
use zutil::color::COLOR;
use zutil::{get_zoo_log_dir, jq_path, resolve_session_path};

// ── jq helpers -------------------------------------------------------------

/// Escape a string for use inside a jq string literal (`"…"`).
/// Escapes backslashes and double-quotes.
fn escape_jq_string(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn build_jq_filter(
    hook: Option<&str>,
    level: Option<&str>,
    event: Option<&str>,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(h) = hook {
        parts.push(format!(".hook == \"{}\"", escape_jq_string(h)));
    }
    if let Some(l) = level {
        parts.push(format!(".level == \"{}\"", escape_jq_string(l)));
    }
    if let Some(e) = event {
        parts.push(format!(".event == \"{}\"", escape_jq_string(e)));
    }
    if parts.is_empty() { None } else { Some(parts.join(" and ")) }
}

/// Build the full jq argument list (program path as first element).
fn run_jq_pipeline(filter_str: Option<&str>, unbuffered: bool) -> Vec<String> {
    let mut args = vec![jq_path(), "-c".to_string()];
    if unbuffered {
        args.push("--unbuffered".to_string());
    }
    match filter_str {
        Some(f) => args.push(format!("select({f})")),
        None => args.push(".".to_string()),
    }
    args
}

// ── Commands ---------------------------------------------------------------

fn cmd_show(
    session_id: &str,
    raw: bool,
    json: bool,
    hook: Option<&str>,
    level: Option<&str>,
    event: Option<&str>,
    log_dir: &str,
) {
    let Some(path) = resolve_session_path(session_id, log_dir) else {
        eprintln!("Error: no unique log file found for session '{session_id}'");
        std::process::exit(2);
    };

    // --json takes precedence over --raw
    let raw = raw && !json;

    if raw {
        match fs::read_to_string(&path) {
            Ok(content) => print!("{content}"),
            Err(e) => {
                eprintln!("Error: reading file: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let filter_str = build_jq_filter(hook, level, event);
    let jq_args = run_jq_pipeline(filter_str.as_deref(), false);
    let Some((jq_bin, jq_rest)) = jq_args.split_first() else {
        return;
    };

    let file = match fs::File::open(&path) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("Error: opening file: {e}");
            std::process::exit(1);
        }
    };

    let mut child = match Command::new(jq_bin)
        .args(jq_rest)
        .stdin(Stdio::from(file))
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Error: failed to spawn jq: {e}");
            std::process::exit(1);
        }
    };

    // Exit code is deliberately not checked.
    let _ = child.wait();
}

fn kill_children(children: &mut Vec<Child>) {
    for mut c in std::mem::take(children) {
        let _ = c.kill();
        let _ = c.wait();
    }
}

fn cmd_tail(
    session_id: &str,
    raw: bool,
    json: bool,
    hook: Option<&str>,
    level: Option<&str>,
    event: Option<&str>,
    log_dir: &str,
) {
    let Some(path) = resolve_session_path(session_id, log_dir) else {
        eprintln!("Error: no unique log file found for session '{session_id}'");
        std::process::exit(2);
    };

    // --json takes precedence over --raw
    let raw = raw && !json;

    if raw {
        let mut child = match Command::new("tail")
            .args(["-n", "0", "-f", &path])
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                eprintln!("Error: failed to spawn tail: {e}");
                std::process::exit(1);
            }
        };
        let _ = child.wait();
        return;
    }

    let filter_str = build_jq_filter(hook, level, event);
    let jq_args = run_jq_pipeline(filter_str.as_deref(), true);
    let Some((jq_bin, jq_rest)) = jq_args.split_first() else {
        return;
    };

    // Build grep pre-filter patterns (order: event, hook, level)
    let mut grep_patterns: Vec<String> = Vec::new();
    if let Some(e) = event {
        grep_patterns.push(format!("\"event\":\"{e}\""));
    }
    if let Some(h) = hook {
        grep_patterns.push(format!("\"hook\":\"{h}\""));
    }
    if let Some(l) = level {
        grep_patterns.push(format!("\"level\":\"{l}\""));
    }

    let mut children: Vec<Child> = Vec::new();

    let mut tail_proc = match Command::new("tail")
        .args(["-n", "0", "-f", &path])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Error: failed to spawn tail: {e}");
            std::process::exit(1);
        }
    };
    let mut prev_pipe = tail_proc.stdout.take();
    children.push(tail_proc);

    for pattern in &grep_patterns {
        let mut cmd = Command::new("grep");
        cmd.args(["-F", pattern]);
        cmd.stdin(prev_pipe.take().map_or_else(Stdio::null, Stdio::from));
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::null());

        let mut grep_proc = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                eprintln!("Error: failed to spawn grep: {e}");
                kill_children(&mut children);
                std::process::exit(1);
            }
        };
        prev_pipe = grep_proc.stdout.take();
        children.push(grep_proc);
    }

    let mut cmd = Command::new(jq_bin);
    cmd.args(jq_rest);
    cmd.stdin(prev_pipe.take().map_or_else(Stdio::null, Stdio::from));
    cmd.stdout(Stdio::inherit());
    cmd.stderr(Stdio::inherit());

    let jq_proc = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Error: failed to spawn jq: {e}");
            kill_children(&mut children);
            std::process::exit(1);
        }
    };
    children.push(jq_proc);

    if let Some(last) = children.last_mut() {
        let _ = last.wait();
    }

    kill_children(&mut children);
}

// ── CLI ────────────────────────────────────────────────────────────────────

fn log_subcommand(name: &'static str, about: &'static str) -> CommandSpec {
    CommandSpec::new(name)
        .about(about)
        .arg(ArgSpec::required("session_id", "Session ID (full or prefix)"))
        .options([
            OptSpec::opt("hook", None, "Filter by hook name"),
            OptSpec::opt(
                "level",
                None,
                "Filter by level (e.g. info, warn, error)",
            ),
            OptSpec::opt("event", None, "Filter by event name"),
            OptSpec::flag("raw", None, "Skip jq filtering, output raw lines"),
        ])
}

fn build_cli() -> CommandSpec {
    CommandSpec::new("zlog")
        .about("ZooKeeper log filter — real-time JSON log viewer")
        .options([opt_json(), opt_no_color()])
        .subcommands([
            log_subcommand("tail", "Tail -f a log file in real-time"),
            log_subcommand("show", "Read and filter an entire log file"),
        ])
}

fn run_subcommand(sub: &Matches, is_tail: bool, json: bool, log_dir: &str) {
    let session_id = match sub.req("session_id") {
        Ok(id) => id,
        Err(err) => {
            eprintln!("Error: {err}");
            std::process::exit(2);
        }
    };
    if !Path::new(log_dir).is_dir() {
        eprintln!("Error: log directory {log_dir} does not exist");
        std::process::exit(2);
    }
    let raw = sub.flag("raw");
    let hook = sub.opt("hook");
    let level = sub.opt("level");
    let event = sub.opt("event");
    if is_tail {
        cmd_tail(session_id, raw, json, hook, level, event, log_dir);
    } else {
        cmd_show(session_id, raw, json, hook, level, event, log_dir);
    }
}

fn main() {
    // Keep the process running on SIGINT so child cleanup executes.
    let interrupted = Arc::new(AtomicBool::new(false));
    let r = Arc::clone(&interrupted);
    if ctrlc::set_handler(move || {
        r.store(true, Ordering::SeqCst);
    })
    .is_err()
    {
        eprintln!("Warning: could not set Ctrl-C handler");
    }

    let cli = build_cli();
    let matches = match cli.parse_env() {
        Ok(ParseAction::Parsed(m)) => m,
        Ok(ParseAction::Help(text) | ParseAction::Version(text)) => {
            print!("{text}");
            return;
        }
        Err(err) => {
            eprintln!("Error: {err}");
            std::process::exit(2);
        }
    };

    let log_dir = get_zoo_log_dir();
    let json = matches.flag("json");
    let colors_enabled = !matches.flag("no-color");
    COLOR.store(colors_enabled, Ordering::SeqCst);

    match matches.subcommand() {
        Some(("tail", sub)) => run_subcommand(sub, true, json, &log_dir),
        Some(("show", sub)) => run_subcommand(sub, false, json, &log_dir),
        Some((other, _)) => {
            eprintln!("Error: unknown subcommand '{other}'");
            std::process::exit(2);
        }
        None => {
            print!("{}", cli.render_help());
            std::process::exit(1);
        }
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process::{Command, Stdio};

    use ztest::TestResult;

    use super::*;

    // ── build_jq_filter ──────────────────────────────────────────────

    #[test]
    fn test_jq_filter_none() {
        assert_eq!(build_jq_filter(None, None, None), None);
    }

    #[test]
    fn test_jq_filter_hook_only() -> TestResult {
        let f = build_jq_filter(Some("zoo"), None, None)
            .ok_or("expected filter")?;
        assert_eq!(f, ".hook == \"zoo\"");
        Ok(())
    }

    #[test]
    fn test_jq_filter_level_only() -> TestResult {
        let f = build_jq_filter(None, Some("error"), None)
            .ok_or("expected filter")?;
        assert_eq!(f, ".level == \"error\"");
        Ok(())
    }

    #[test]
    fn test_jq_filter_event_only() -> TestResult {
        let f = build_jq_filter(None, None, Some("trigger"))
            .ok_or("expected filter")?;
        assert_eq!(f, ".event == \"trigger\"");
        Ok(())
    }

    #[test]
    fn test_jq_filter_hook_and_level() -> TestResult {
        let f = build_jq_filter(Some("zoo"), Some("info"), None)
            .ok_or("expected filter")?;
        assert_eq!(f, ".hook == \"zoo\" and .level == \"info\"");
        Ok(())
    }

    #[test]
    fn test_jq_filter_all_three() -> TestResult {
        let f = build_jq_filter(Some("zoo"), Some("warn"), Some("trigger"))
            .ok_or("expected filter")?;
        assert_eq!(
            f,
            ".hook == \"zoo\" and .level == \"warn\" and .event == \"trigger\""
        );
        Ok(())
    }

    // ── run_jq_pipeline ──────────────────────────────────────────────

    #[test]
    fn test_jq_pipeline_no_filter() {
        let args = run_jq_pipeline(None, false);
        assert_eq!(args[0], jq_path(), "first arg should be jq path");
        assert_eq!(&args[1..], &["-c", "."]);
    }

    #[test]
    fn test_jq_pipeline_no_filter_unbuffered() {
        let args = run_jq_pipeline(None, true);
        assert_eq!(args[0], jq_path(), "first arg should be jq path");
        assert_eq!(&args[1..], &["-c", "--unbuffered", "."]);
    }

    #[test]
    fn test_jq_pipeline_with_filter() {
        let args = run_jq_pipeline(Some(".hook == \"zoo\""), false);
        assert_eq!(args[0], jq_path(), "first arg should be jq path");
        assert_eq!(&args[1..], &["-c", "select(.hook == \"zoo\")"]);
    }

    #[test]
    fn test_jq_pipeline_with_filter_unbuffered() {
        let args = run_jq_pipeline(Some(".hook == \"zoo\""), true);
        assert_eq!(args[0], jq_path(), "first arg should be jq path");
        assert_eq!(
            &args[1..],
            &["-c", "--unbuffered", "select(.hook == \"zoo\")"]
        );
    }

    // ── escape_jq_string ────────────────────────────────────────────

    #[test]
    fn test_escape_jq_string_no_escape() {
        assert_eq!(escape_jq_string("hello"), "hello");
    }

    #[test]
    fn test_escape_jq_string_backslash() {
        assert_eq!(escape_jq_string("a\\b"), "a\\\\b");
    }

    #[test]
    fn test_escape_jq_string_double_quote() {
        assert_eq!(escape_jq_string("say \"hello\""), "say \\\"hello\\\"");
    }

    #[test]
    fn test_escape_jq_string_both() {
        assert_eq!(
            escape_jq_string("path\\to\\\"file\""),
            "path\\\\to\\\\\\\"file\\\""
        );
    }

    // ── build_jq_filter with special characters ─────────────────────

    #[test]
    fn test_jq_filter_with_quotes_in_value() -> TestResult {
        let f = build_jq_filter(Some("say \"hello\""), None, None)
            .ok_or("expected filter")?;
        assert_eq!(f, ".hook == \"say \\\"hello\\\"\"");
        Ok(())
    }

    #[test]
    fn test_jq_filter_with_backslash_in_value() -> TestResult {
        let f = build_jq_filter(Some("path\\to"), None, None)
            .ok_or("expected filter")?;
        assert_eq!(f, ".hook == \"path\\\\to\"");
        Ok(())
    }

    // ── Integration tests with mock log files ────────────────────────

    /// Create a temporary JSONL log file with sample `ZooKeeper` log entries.
    fn create_mock_log() -> Result<String, Box<dyn std::error::Error>> {
        let path = ztest::temp_dir("zlog-mock-log")?.join("log.jsonl");
        let content = r#"
{"hook":"subagent-prompt","level":"info","event":"trigger","timestamp":"2025-01-09T12:00:00Z"}
{"hook":"json-error-nudge","level":"warn","event":"trigger","timestamp":"2025-01-09T12:01:00Z"}
{"hook":"direct-work-nudge","level":"info","event":"trigger","timestamp":"2025-01-09T12:02:00Z"}
{"hook":"post-subagent-nudge","level":"info","event":"trigger","timestamp":"2025-01-09T12:03:00Z"}
"#
        .trim();
        fs::write(&path, content)?;
        let path_str = path.to_str().ok_or("non-UTF-8 temp path")?;
        Ok(path_str.to_string())
    }

    /// Thin wrapper over [`zutil::jq_installed`].
    fn jq_installed() -> bool {
        zutil::jq_installed()
    }

    #[test]
    fn test_integration_raw_log_read() -> TestResult {
        let log_path = create_mock_log()?;
        let content = fs::read_to_string(&log_path)?;
        assert!(content.contains("subagent-prompt"));
        assert!(content.contains("json-error-nudge"));
        assert_eq!(content.lines().count(), 4);
        let _ = fs::remove_file(&log_path);
        Ok(())
    }

    #[test]
    fn test_integration_jq_filter_by_hook() -> TestResult {
        if !jq_installed() {
            eprintln!("[SKIP] jq not installed");
            return Ok(());
        }
        let log_path = create_mock_log()?;
        let filter = build_jq_filter(Some("json-error-nudge"), None, None)
            .ok_or("expected filter")?;
        let jq_args = run_jq_pipeline(Some(&filter), false);

        let file = fs::File::open(&log_path)?;
        let output = Command::new(&jq_args[0])
            .args(&jq_args[1..])
            .stdin(Stdio::from(file))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("json-error-nudge"),
            "should match hook filter, got: {stdout}"
        );
        assert!(
            !stdout.contains("subagent-prompt"),
            "should filter out other hooks, got: {stdout}"
        );
        assert_eq!(
            stdout.lines().count(),
            1,
            "expected 1 match, got: {stdout}"
        );

        let _ = fs::remove_file(&log_path);
        Ok(())
    }

    #[test]
    fn test_integration_jq_filter_by_hook_and_level() -> TestResult {
        if !jq_installed() {
            eprintln!("[SKIP] jq not installed");
            return Ok(());
        }
        let log_path = create_mock_log()?;
        let filter =
            build_jq_filter(Some("direct-work-nudge"), Some("info"), None)
                .ok_or("expected filter")?;
        let jq_args = run_jq_pipeline(Some(&filter), false);

        let file = fs::File::open(&log_path)?;
        let output = Command::new(&jq_args[0])
            .args(&jq_args[1..])
            .stdin(Stdio::from(file))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("direct-work-nudge"), "got: {stdout}");
        assert!(!stdout.contains("subagent-prompt"), "got: {stdout}");
        assert_eq!(stdout.lines().count(), 1);

        let _ = fs::remove_file(&log_path);
        Ok(())
    }

    #[test]
    fn test_integration_jq_filter_by_event() -> TestResult {
        if !jq_installed() {
            eprintln!("[SKIP] jq not installed");
            return Ok(());
        }
        let log_path = create_mock_log()?;
        let filter = build_jq_filter(None, None, Some("trigger"))
            .ok_or("expected filter")?;
        let jq_args = run_jq_pipeline(Some(&filter), false);

        let file = fs::File::open(&log_path)?;
        let output = Command::new(&jq_args[0])
            .args(&jq_args[1..])
            .stdin(Stdio::from(file))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        assert_eq!(stdout.lines().count(), 4);

        let _ = fs::remove_file(&log_path);
        Ok(())
    }

    #[test]
    fn test_integration_jq_no_filter() -> TestResult {
        if !jq_installed() {
            eprintln!("[SKIP] jq not installed");
            return Ok(());
        }
        let log_path = create_mock_log()?;
        let jq_args = run_jq_pipeline(None, false);

        let file = fs::File::open(&log_path)?;
        let output = Command::new(&jq_args[0])
            .args(&jq_args[1..])
            .stdin(Stdio::from(file))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        assert_eq!(stdout.lines().count(), 4);

        let _ = fs::remove_file(&log_path);
        Ok(())
    }

    // ── Global flags & CLI parsing ──────────────────────────────────

    #[test]
    fn test_args_global_json() -> TestResult {
        let ParseAction::Parsed(m) =
            build_cli().parse(["--json", "show", "ses-001"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m.flag("json"));
        Ok(())
    }

    #[test]
    fn test_args_global_no_color() -> TestResult {
        let ParseAction::Parsed(m) =
            build_cli().parse(["--no-color", "show", "ses-001"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m.flag("no-color"));
        Ok(())
    }

    #[test]
    fn test_args_global_json_tail() -> TestResult {
        let ParseAction::Parsed(m) =
            build_cli().parse(["--json", "tail", "ses-001"])?
        else {
            return Err("expected Parsed".into());
        };
        assert!(m.flag("json"));
        Ok(())
    }

    #[test]
    fn test_cli_spec_parses_subcommands_filters_help_and_errors() -> TestResult
    {
        let cmd = build_cli();

        let ParseAction::Parsed(m_tail) = cmd.parse([
            "-j",
            "--no-color",
            "tail",
            "ses-001",
            "--hook",
            "h1",
            "--level",
            "warn",
            "--event",
            "ev1",
            "--raw",
        ])?
        else {
            return Err("expected Parsed for tail".into());
        };
        assert!(m_tail.flag("json"));
        assert!(m_tail.flag("no-color"));
        let (sub_name, sub_m) =
            m_tail.subcommand().ok_or("expected tail subcommand")?;
        assert_eq!(sub_name, "tail");
        assert_eq!(sub_m.req("session_id")?, "ses-001");
        assert_eq!(sub_m.opt("hook"), Some("h1"));
        assert_eq!(sub_m.opt("level"), Some("warn"));
        assert_eq!(sub_m.opt("event"), Some("ev1"));
        assert!(sub_m.flag("raw"));

        let ParseAction::Help(help_text) = cmd.parse(["-h"])? else {
            return Err("expected Help for -h".into());
        };
        assert!(help_text.contains("ZooKeeper"));

        let ParseAction::Parsed(m_empty) = cmd.parse(["--json"])? else {
            return Err("expected Parsed when subcommand omitted".into());
        };
        assert!(m_empty.subcommand().is_none());

        let missing_id = cmd
            .parse(["show"])
            .err()
            .ok_or("expected error when SESSION_ID missing")?;
        assert!(missing_id.to_string().contains("SESSION_ID"));
        Ok(())
    }
}
