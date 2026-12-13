//! `ZooKeeper` trace — full orchestration trace with timeline merging.

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::atomic::Ordering;

use serde_json::{Number, Value};

use zutil::cli::{
    ArgSpec, CommandSpec, OptSpec, ParseAction, opt_db, opt_host, opt_json,
    opt_no_color,
};
use zutil::color::{COLOR, msg_print};
use zutil::session::{
    AntigravitySessionProvider, Host, HostFilter, OpenCodeSessionProvider,
    PiSessionProvider, ResolveError, Session, SessionProvider, open_with,
};

mod display;
mod events;
mod helpers;
mod jaeger;
mod parser;
mod trace_builder;

// ── CLI ──────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExportFormat {
    Jaeger,
    Chrome,
}

impl FromStr for ExportFormat {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "jaeger" => Ok(Self::Jaeger),
            "chrome" => Ok(Self::Chrome),
            _ => {
                Err(format!("invalid format '{s}' (expected jaeger or chrome)"))
            }
        }
    }
}

/// Host selection for session lookups.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HostChoice {
    Auto,
    OpenCode,
    Pi,
    Antigravity,
}

impl FromStr for HostChoice {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "auto" => Ok(Self::Auto),
            "opencode" => Ok(Self::OpenCode),
            "pi" => Ok(Self::Pi),
            "antigravity" => Ok(Self::Antigravity),
            _ => Err(format!(
                "invalid host '{s}' (expected auto, opencode, pi, or antigravity)"
            )),
        }
    }
}

impl HostChoice {
    /// Map the CLI choice to a provider filter.
    ///
    /// An explicit `--db` path is an `OpenCode` database, so it always
    /// wins over `--host` — matching `zfind` and `zinspect`.
    const fn filter(self, db: Option<&str>) -> HostFilter {
        if db.is_some() {
            HostFilter::Only(Host::OpenCode)
        } else {
            match self {
                Self::Auto => HostFilter::Auto,
                Self::OpenCode => HostFilter::Only(Host::OpenCode),
                Self::Pi => HostFilter::Only(Host::Pi),
                Self::Antigravity => HostFilter::Only(Host::Antigravity),
            }
        }
    }
}

/// Shared global options resolved at the CLI root.
struct Args {
    json: bool,
    db: Option<String>,
    host: HostChoice,
}

fn build_cli() -> CommandSpec {
    CommandSpec::new("ztrace")
        .about(
            "ZooKeeper trace -- full orchestration trace with timeline \
             merging for OpenCode, pi, and Antigravity sessions.",
        )
        .options([
            opt_json(),
            opt_db(),
            opt_host(&["auto", "opencode", "pi", "antigravity"], Some("auto")),
            opt_no_color(),
        ])
        .subcommands([
            CommandSpec::new("show")
                .about("Show merged timeline for a session")
                .arg(ArgSpec::required("session_id", "Session ID"))
                .options([
                    OptSpec::flag(
                        "all",
                        Some('a'),
                        "Include all child sessions in the timeline",
                    ),
                    OptSpec::flag(
                        "verbose",
                        Some('v'),
                        "Show full per-event timeline instead of grouped \
                         summary",
                    ),
                ]),
            CommandSpec::new("export")
                .about(
                    "Export merged timeline as JSON trace (Jaeger or Chrome)",
                )
                .arg(ArgSpec::required("session_id", "Session ID"))
                .options([
                    OptSpec::flag(
                        "all",
                        Some('a'),
                        "Include all child sessions in the trace",
                    ),
                    OptSpec::opt(
                        "format",
                        None,
                        "Export format (jaeger or chrome)",
                    )
                    .possible_values(&["jaeger", "chrome"])
                    .default_value("jaeger"),
                    OptSpec::opt("output", Some('o'), "Output JSON file path")
                        .default_value("trace.json"),
                ]),
            CommandSpec::new("steps")
                .about("Step-by-step token timeline")
                .arg(ArgSpec::required("session_id", "Session ID"))
                .options([
                    OptSpec::optional_bool(
                        "hook-overlays",
                        None,
                        "Overlay zoo hook events on steps (default: enabled). \
                         Use `--hook-overlays false` to disable.",
                    )
                    .default_value("true"),
                    OptSpec::flag(
                        "all",
                        Some('a'),
                        "Include all child session steps",
                    ),
                    OptSpec::opt(
                        "min-cache-drop",
                        None,
                        "Only show steps where Δ Cache < -N",
                    )
                    .value_name("N"),
                ]),
            CommandSpec::new("tokens")
                .about(
                    "Token distribution per LLM turn (one row per usage event)",
                )
                .arg(ArgSpec::required("session_id", "Session ID")),
        ])
}

/// Print `Error: {msg}` to stderr and exit 2.
fn fail(msg: &str) -> ! {
    eprintln!("Error: {msg}");
    std::process::exit(2);
}

// ── Provider plumbing ────────────────────────────────────────────────────────

/// Build the provider list honoring `--host` and `--db`.
fn build_providers(
    filter: HostFilter,
    db: Option<&str>,
) -> Vec<(Host, Box<dyn SessionProvider>)> {
    let opencode = || -> Box<dyn SessionProvider> {
        db.map_or_else(
            || Box::new(OpenCodeSessionProvider::new()),
            |path| Box::new(OpenCodeSessionProvider::with_db_path(path)),
        )
    };
    match filter {
        HostFilter::Auto => vec![
            (Host::OpenCode, opencode()),
            (Host::Pi, Box::new(PiSessionProvider::new())),
            (Host::Antigravity, Box::new(AntigravitySessionProvider::new())),
        ],
        HostFilter::Only(Host::OpenCode) => {
            vec![(Host::OpenCode, opencode())]
        }
        HostFilter::Only(Host::Pi) => {
            vec![(Host::Pi, Box::new(PiSessionProvider::new()))]
        }
        HostFilter::Only(Host::Antigravity) => {
            vec![(
                Host::Antigravity,
                Box::new(AntigravitySessionProvider::new()),
            )]
        }
    }
}

/// Resolve a session, printing a CLI-style error and exiting 2 on failure.
///
/// Delegates the probe — id-shape fast path plus ordered fallback across
/// the provider list — to [`open_with`], then maps its structured errors
/// back to the established CLI wording: `NotFound` keeps the "no session
/// found matching" phrasing and lists the tried hosts, `Ambiguous` lists
/// the matching ids under "ambiguous session ID prefix".
fn resolve_or_die(
    providers: &[(Host, Box<dyn SessionProvider>)],
    filter: HostFilter,
    session_id: &str,
) -> (Host, Session) {
    match open_with(providers, filter, session_id) {
        Ok(ok) => ok,
        Err(ResolveError::Ambiguous { matches, .. }) => {
            eprintln!(
                "Error: ambiguous session ID prefix '{session_id}' matches \
                 multiple sessions:"
            );
            for m in &matches {
                eprintln!("  {m}");
            }
            std::process::exit(2);
        }
        Err(ResolveError::NotFound { tried_hosts, .. }) => {
            let tried = if tried_hosts.is_empty() {
                "none".to_string()
            } else {
                tried_hosts.join(", ")
            };
            eprintln!(
                "Error: no session found matching '{session_id}' \
                 (tried hosts: {tried})"
            );
            std::process::exit(2);
        }
        Err(ResolveError::Io(e)) => {
            eprintln!("Error: {e}");
            std::process::exit(2);
        }
    }
}

/// Provider of the resolved host within `providers`.
fn provider_for(
    providers: &[(Host, Box<dyn SessionProvider>)],
    host: Host,
) -> &dyn SessionProvider {
    providers.iter().find(|(h, _)| *h == host).map_or_else(
        || fail("resolved host has no provider"),
        |(_, p)| p.as_ref(),
    )
}

/// Root session plus (optionally) its transitive children.
type SessionTree = (Vec<(String, i64)>, HashMap<String, Session>);

/// Open the root session plus (optionally) its transitive children.
///
/// Returns the `(session_id, depth)` list (root first) and the opened
/// sessions by id.
fn open_session_tree(
    provider: &dyn SessionProvider,
    root: &Session,
    include_children: bool,
) -> Result<SessionTree, String> {
    let mut sessions: Vec<(String, i64)> = vec![(root.meta.id.clone(), 0)];
    if include_children {
        let children =
            helpers::discover_child_sessions(provider, &root.meta.id).map_err(
                |e| format!("failed to discover child sessions: {e}"),
            )?;
        sessions.extend(children);
    }

    let mut session_map: HashMap<String, Session> = HashMap::new();
    for (sid, _) in &sessions {
        let opened = provider
            .open(sid)
            .map_err(|e| format!("failed to open session {sid}: {e}"))?;
        session_map.insert(sid.clone(), opened);
    }
    Ok((sessions, session_map))
}

/// Resolve `session_id → agent` from host lifecycle events with session
/// metadata fallback.
///
/// Backfills `sess.meta.agent` whenever a session is missing or only has an
/// empty placeholder (`""`).
fn resolve_session_agents(
    provider: &dyn SessionProvider,
    sessions: &[(String, i64)],
    session_map: &HashMap<String, Session>,
) -> HashMap<String, String> {
    let sids: std::collections::HashSet<&str> =
        sessions.iter().map(|(sid, _)| sid.as_str()).collect();
    let mut session_agents =
        trace_builder::build_session_agents(provider, &sids);
    for (sid, sess) in session_map {
        let Some(agent) = sess.meta.agent.as_deref().filter(|a| !a.is_empty())
        else {
            continue;
        };
        if session_agents.get(sid).is_none_or(String::is_empty) {
            session_agents.insert(sid.clone(), agent.to_string());
        }
    }
    session_agents
}

// ── Command Handlers ─────────────────────────────────────────────────────────

fn print_host_events_notice(host: Host) {
    eprintln!(
        "[ztrace] host '{host_name}' does not provide host lifecycle events",
        host_name = host.name()
    );
}

fn cmd_show(args: &Args, session_id: &str, all: bool, verbose: bool) {
    let filter = args.host.filter(args.db.as_deref());
    let providers = build_providers(filter, args.db.as_deref());
    let (host, session) = resolve_or_die(&providers, filter, session_id);
    let provider = provider_for(&providers, host);

    let (sessions, session_map) =
        match open_session_tree(provider, &session, all) {
            Ok(tree) => tree,
            Err(e) => {
                eprintln!("Error: {e}");
                std::process::exit(2);
            }
        };

    let session_agents =
        resolve_session_agents(provider, &sessions, &session_map);

    let built = trace_builder::build_timeline(
        provider,
        host,
        &sessions,
        &session_map,
        &session_agents,
        session_id,
    );
    let mut timeline = built.events;

    if timeline.is_empty() {
        msg_print("[yellow]No events found[/yellow]");
        return;
    }

    let child_sessions_info =
        helpers::collect_child_sessions_info(&timeline, session_id);

    let stats =
        trace_builder::build_stats(&timeline, Some(&child_sessions_info));

    helpers::attach_durations(&mut timeline);

    // --json output
    if args.json {
        if !built.host_events_provided {
            print_host_events_notice(host);
        }
        println!(
            "{}",
            serde_json::to_string_pretty(&timeline)
                .unwrap_or_else(|e| format!("{{\"error\":\"{e}\"}}"))
        );
        return;
    }

    if verbose {
        if !built.host_events_provided {
            print_host_events_notice(host);
        }
        display::render_session_panel(
            session_id,
            &timeline,
            &stats,
            false,
            session.meta.model.as_deref(),
            session.meta.agent.as_deref(),
            built.host_events_provided,
        );
        display::render_timeline_rich(&timeline);
    } else {
        display::render_session_panel(
            session_id,
            &timeline,
            &stats,
            true,
            session.meta.model.as_deref(),
            session.meta.agent.as_deref(),
            built.host_events_provided,
        );
        display::render_ops_summary(&timeline, &stats, false);
    }
}

fn cmd_export(
    args: &Args,
    session_id: &str,
    all: bool,
    format: ExportFormat,
    output: &str,
) {
    let filter = args.host.filter(args.db.as_deref());
    let providers = build_providers(filter, args.db.as_deref());
    let (host, session) = resolve_or_die(&providers, filter, session_id);
    let provider = provider_for(&providers, host);
    let output_path = zutil::expand_tilde(output);

    let (sessions, session_map) =
        match open_session_tree(provider, &session, all) {
            Ok(tree) => tree,
            Err(e) => {
                eprintln!("Error: {e}");
                std::process::exit(2);
            }
        };

    let session_agents =
        resolve_session_agents(provider, &sessions, &session_map);

    let built = trace_builder::build_timeline(
        provider,
        host,
        &sessions,
        &session_map,
        &session_agents,
        session_id,
    );
    let timeline = built.events;

    if timeline.is_empty() {
        msg_print("[yellow]No events to export[/yellow]");
        return;
    }

    match format {
        ExportFormat::Chrome => {
            let events = jaeger::build_chrome_trace(&timeline);
            let count = events.len();
            let json =
                serde_json::to_string_pretty(&events).unwrap_or_else(|e| {
                    eprintln!("JSON serialization failed: {e}");
                    std::process::exit(1);
                });
            if let Err(e) = std::fs::write(&output_path, &json) {
                eprintln!("Failed to write {output_path}: {e}");
                std::process::exit(1);
            }
            msg_print(&format!(
                "[green]Exported {count} trace events to {output_path}[/green]"
            ));
        }
        ExportFormat::Jaeger => {
            let doc = jaeger::build_jaeger_doc(session_id, &timeline);
            let count = doc["data"][0]["spans"]
                .as_array()
                .map_or(0, std::vec::Vec::len);
            let json = serde_json::to_string_pretty(&doc).unwrap_or_else(|e| {
                eprintln!("JSON serialization failed: {e}");
                std::process::exit(1);
            });
            if let Err(e) = std::fs::write(&output_path, &json) {
                eprintln!("Failed to write {output_path}: {e}");
                std::process::exit(1);
            }
            msg_print(&format!(
                "[green]Exported {count} spans to {output_path}[/green]"
            ));
        }
    }

    // --json output: print JSON envelope (with host-events metadata)
    if args.json {
        let envelope = serde_json::json!({
            "status": "ok",
            "format": format!("{format:?}").to_lowercase(),
            "output": output_path,
            "events": timeline.len(),
            "host_events": if built.host_events_provided { "provided" } else { "not-provided" },
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&envelope)
                .unwrap_or_else(|e| format!("{{\"error\":\"{e}\"}}"))
        );
    }
}

fn sort_and_index_steps(steps: &mut [Value], default_sid: &str) {
    steps.sort_by(|a, b| {
        let ta = a.get("time_created").and_then(|v| v.as_str()).unwrap_or("");
        let tb = b.get("time_created").and_then(|v| v.as_str()).unwrap_or("");
        ta.cmp(tb)
    });

    for (i, step) in steps.iter_mut().enumerate() {
        if let Some(obj) = step.as_object_mut() {
            obj.insert(
                "_display_index".to_string(),
                Value::Number(Number::from((i + 1) as u64)),
            );
            let sid = obj
                .get("session_id")
                .and_then(|v| v.as_str())
                .unwrap_or(default_sid)
                .to_string();
            obj.insert("_session_id".to_string(), Value::String(sid));
        }
    }
}

fn compute_step_metrics(steps: &mut [Value]) {
    let prev_cache_reads: Vec<f64> = steps
        .iter()
        .map(|s| {
            s.get("cache_read")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0)
        })
        .collect();

    for (i, step) in steps.iter_mut().enumerate() {
        if let Some(obj) = step.as_object_mut() {
            let cache_read = obj
                .get("cache_read")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0);
            let cache_write = obj
                .get("cache_write")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0);
            let input_tokens = obj
                .get("input_tokens")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0);

            let delta = if i == 0 {
                cache_write
            } else {
                let prev = prev_cache_reads[i - 1];
                cache_read - prev
            };
            obj.insert(
                "delta_cache".to_string(),
                Value::Number(
                    Number::from_f64(delta).unwrap_or_else(|| Number::from(0)),
                ),
            );

            let denom = input_tokens + cache_read;
            let pct =
                if denom > 0.0 { (cache_read / denom) * 100.0 } else { 0.0 };
            obj.insert(
                "cache_pct".to_string(),
                Value::Number(
                    Number::from_f64(pct).unwrap_or_else(|| Number::from(0)),
                ),
            );

            // Keep the provider-reported duration (seconds, derived from
            // `Usage.duration_ms`); when the host records none the
            // duration is unknown and surfaces as `null` — never a
            // misleading 0 (pi's per-step time_created == time_updated).
            let dur = obj
                .get("duration")
                .and_then(serde_json::Value::as_f64)
                .map_or(Value::Null, |d| {
                    Number::from_f64(d).map_or(Value::Null, Value::Number)
                });
            obj.insert("duration".to_string(), dur);
        }
    }
}

fn apply_filter(
    all_steps: &mut Vec<Value>,
    hook_map: &mut HashMap<i64, Vec<String>>,
    drop_threshold: i64,
    zoo_events: &[Value],
) {
    // Use `i32::try_from` + `f64::from` to avoid clippy's cast_precision_loss.
    let threshold =
        f64::from(i32::try_from(drop_threshold).unwrap_or(i32::MAX));
    all_steps.retain(|s| {
        s.get("delta_cache")
            .and_then(serde_json::Value::as_f64)
            .is_some_and(|v| v < -threshold)
    });
    for (i, step) in all_steps.iter_mut().enumerate() {
        if let Some(obj) = step.as_object_mut() {
            obj.insert(
                "_display_index".to_string(),
                Value::Number(Number::from((i + 1) as u64)),
            );
        }
    }
    // Re-match hooks against the surviving steps. `zoo_events` was parsed
    // once in `cmd_steps` and is reused here; an empty slice (overlays
    // disabled) yields an empty map, matching the pre-filter state.
    *hook_map = helpers::match_hooks_to_steps(all_steps, zoo_events);
}

fn cmd_steps(
    args: &Args,
    session_id: &str,
    hook_overlays: bool,
    all: bool,
    min_cache_drop: Option<i64>,
) {
    let filter = args.host.filter(args.db.as_deref());
    let providers = build_providers(filter, args.db.as_deref());
    let (host, session) = resolve_or_die(&providers, filter, session_id);
    let provider = provider_for(&providers, host);

    let (sessions, session_map) =
        match open_session_tree(provider, &session, all) {
            Ok(tree) => tree,
            Err(e) => {
                eprintln!("Error: {e}");
                std::process::exit(2);
            }
        };

    // 1. Derive steps from the usage events of every session
    let mut all_steps = events::build_step_values(&session_map, &sessions);

    // 2. Sort and index
    sort_and_index_steps(&mut all_steps, session_id);

    // 3. Hook overlays. The zoo log is parsed once here; the events are
    // reused by the `--min-cache-drop` filter below so the same log file is
    // never resolved and parsed twice within one invocation.
    let zoo_events: Vec<Value> = if hook_overlays {
        // Resolve the zoo log path first; when no unique log file exists for
        // the session there is nothing to overlay, so skip parsing instead of
        // round-tripping `None` through an empty path.
        parser::resolve_log_path(session_id).map_or_else(Vec::new, |log_path| {
            zutil::zoo_log::parse_zoo_log(&log_path)
        })
    } else {
        Vec::new()
    };
    let mut hook_map: HashMap<i64, Vec<String>> = if hook_overlays {
        helpers::match_hooks_to_steps(&all_steps, &zoo_events)
    } else {
        HashMap::new()
    };

    // 4. Compute per-step metrics
    compute_step_metrics(&mut all_steps);

    // 5. Filter by --min-cache-drop
    if let Some(drop_threshold) = min_cache_drop {
        apply_filter(
            &mut all_steps,
            &mut hook_map,
            drop_threshold,
            &zoo_events,
        );
    }

    // 6. Output
    if args.json {
        display::output_steps_json(&all_steps, &hook_map);
    } else {
        display::render_steps_table(&all_steps, &hook_map);
    }
}

fn cmd_tokens(args: &Args, session_id: &str) {
    let filter = args.host.filter(args.db.as_deref());
    let providers = build_providers(filter, args.db.as_deref());
    let (_, session) = resolve_or_die(&providers, filter, session_id);

    let rows = events::build_token_rows(&session);

    if args.json {
        display::output_tokens_json(&rows);
    } else {
        display::render_tokens_table(&rows);
    }
}

// ── Main ─────────────────────────────────────────────────────────────────────

fn main() {
    let cli = build_cli();
    let matches = match cli.parse_env() {
        Ok(ParseAction::Parsed(m)) => m,
        Ok(ParseAction::Help(text) | ParseAction::Version(text)) => {
            print!("{text}");
            return;
        }
        Err(err) => fail(&err.to_string()),
    };

    let colors_enabled = !matches.flag("no-color");
    COLOR.store(colors_enabled, Ordering::SeqCst);

    let host = match matches.req_parse::<HostChoice>("host") {
        Ok(h) => h,
        Err(err) => fail(&err.to_string()),
    };
    let args = Args {
        json: matches.flag("json"),
        db: matches.opt("db").map(str::to_string),
        host,
    };

    match matches.subcommand() {
        Some(("show", sub)) => {
            let session_id = match sub.req("session_id") {
                Ok(id) => id,
                Err(err) => fail(&err.to_string()),
            };
            cmd_show(&args, session_id, sub.flag("all"), sub.flag("verbose"));
        }
        Some(("export", sub)) => {
            let session_id = match sub.req("session_id") {
                Ok(id) => id,
                Err(err) => fail(&err.to_string()),
            };
            let format = match sub.req_parse::<ExportFormat>("format") {
                Ok(fmt) => fmt,
                Err(err) => fail(&err.to_string()),
            };
            let output = match sub.req("output") {
                Ok(out) => out,
                Err(err) => fail(&err.to_string()),
            };
            cmd_export(&args, session_id, sub.flag("all"), format, output);
        }
        Some(("steps", sub)) => {
            let session_id = match sub.req("session_id") {
                Ok(id) => id,
                Err(err) => fail(&err.to_string()),
            };
            let min_cache_drop = match sub.opt_parse::<i64>("min-cache-drop") {
                Ok(v) => v,
                Err(err) => fail(&err.to_string()),
            };
            cmd_steps(
                &args,
                session_id,
                sub.flag("hook-overlays"),
                sub.flag("all"),
                min_cache_drop,
            );
        }
        Some(("tokens", sub)) => {
            let session_id = match sub.req("session_id") {
                Ok(id) => id,
                Err(err) => fail(&err.to_string()),
            };
            cmd_tokens(&args, session_id);
        }
        Some((other, _)) => fail(&format!("unknown subcommand '{other}'")),
        None => {
            print!("{}", cli.render_help());
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ztest::TestResult;
    use zutil::cli::{ErrorKind, ParseAction};

    #[test]
    fn test_cli_show_and_tokens_subcommands() -> TestResult {
        let cli = build_cli();

        let ParseAction::Parsed(m_show) = cli.parse(["show", "ses-001"])?
        else {
            return Err("expected Parsed for show".into());
        };
        let (name, sub_show) =
            m_show.subcommand().ok_or("expected show subcommand")?;
        assert_eq!(name, "show");
        assert_eq!(sub_show.req("session_id")?, "ses-001");
        assert!(!sub_show.flag("all"));
        assert!(!sub_show.flag("verbose"));

        let ParseAction::Parsed(m_show_flags) =
            cli.parse(["show", "ses-001", "-a", "-v"])?
        else {
            return Err("expected Parsed for show -a -v".into());
        };
        let (_, sub_flags) =
            m_show_flags.subcommand().ok_or("expected show subcommand")?;
        assert!(sub_flags.flag("all"));
        assert!(sub_flags.flag("verbose"));

        let ParseAction::Parsed(m_tok) = cli.parse(["tokens", "ses-001"])?
        else {
            return Err("expected Parsed for tokens".into());
        };
        let (tok_name, sub_tok) =
            m_tok.subcommand().ok_or("expected tokens subcommand")?;
        assert_eq!(tok_name, "tokens");
        assert_eq!(sub_tok.req("session_id")?, "ses-001");

        for subcmd in ["show", "export", "steps", "tokens"] {
            let err = cli
                .parse([subcmd])
                .err()
                .ok_or_else(|| format!("expected error for {subcmd}"))?;
            assert_eq!(err.kind(), ErrorKind::MissingRequired);
            assert!(err.to_string().contains("SESSION_ID"));
        }
        Ok(())
    }

    #[test]
    fn test_cli_export_and_steps_subcommands() -> TestResult {
        let cli = build_cli();

        let ParseAction::Parsed(m_exp_def) =
            cli.parse(["export", "ses-001"])?
        else {
            return Err("expected Parsed for export defaults".into());
        };
        let (exp_name, sub_exp) =
            m_exp_def.subcommand().ok_or("expected export subcommand")?;
        assert_eq!(exp_name, "export");
        assert_eq!(sub_exp.req("session_id")?, "ses-001");
        assert!(!sub_exp.flag("all"));
        assert_eq!(
            sub_exp.req_parse::<ExportFormat>("format")?,
            ExportFormat::Jaeger
        );
        assert_eq!(sub_exp.req("output")?, "trace.json");

        let ParseAction::Parsed(m_exp_opts) = cli.parse([
            "export", "ses-001", "-a", "--format", "chrome", "-o", "out.json",
        ])?
        else {
            return Err("expected Parsed for export with options".into());
        };
        let (_, sub_exp_opts) =
            m_exp_opts.subcommand().ok_or("expected export subcommand")?;
        assert!(sub_exp_opts.flag("all"));
        assert_eq!(
            sub_exp_opts.req_parse::<ExportFormat>("format")?,
            ExportFormat::Chrome
        );
        assert_eq!(sub_exp_opts.req("output")?, "out.json");

        let ParseAction::Parsed(m_steps_def) =
            cli.parse(["steps", "ses-001"])?
        else {
            return Err("expected Parsed for steps defaults".into());
        };
        let (steps_name, sub_steps) =
            m_steps_def.subcommand().ok_or("expected steps subcommand")?;
        assert_eq!(steps_name, "steps");
        assert_eq!(sub_steps.req("session_id")?, "ses-001");
        assert!(sub_steps.flag("hook-overlays"));
        assert!(!sub_steps.flag("all"));
        assert_eq!(sub_steps.opt_parse::<i64>("min-cache-drop")?, None);

        let ParseAction::Parsed(m_steps_bare) =
            cli.parse(["steps", "--hook-overlays", "ses-001"])?
        else {
            return Err("expected Parsed for steps bare --hook-overlays".into());
        };
        let (_, sub_bare) =
            m_steps_bare.subcommand().ok_or("expected steps subcommand")?;
        assert_eq!(sub_bare.req("session_id")?, "ses-001");
        assert!(sub_bare.flag("hook-overlays"));

        let ParseAction::Parsed(m_steps_off) = cli.parse([
            "steps",
            "ses-001",
            "--hook-overlays",
            "false",
            "--all",
            "--min-cache-drop",
            "500",
        ])?
        else {
            return Err("expected Parsed for steps with flags".into());
        };
        let (_, sub_off) =
            m_steps_off.subcommand().ok_or("expected steps subcommand")?;
        assert!(!sub_off.flag("hook-overlays"));
        assert!(sub_off.flag("all"));
        assert_eq!(sub_off.opt_parse::<i64>("min-cache-drop")?, Some(500));
        Ok(())
    }

    #[test]
    fn test_cli_globals_host_help_and_empty() -> TestResult {
        let cli = build_cli();

        let ParseAction::Parsed(m_def) = cli.parse(["show", "ses-001"])? else {
            return Err("expected Parsed for default host".into());
        };
        assert_eq!(m_def.req_parse::<HostChoice>("host")?, HostChoice::Auto);

        for (value, expected) in [
            ("opencode", HostChoice::OpenCode),
            ("pi", HostChoice::Pi),
            ("antigravity", HostChoice::Antigravity),
            ("auto", HostChoice::Auto),
        ] {
            let ParseAction::Parsed(m) = cli.parse([
                "-j",
                "--no-color",
                "--host",
                value,
                "show",
                "ses-001",
            ])?
            else {
                return Err(format!("expected Parsed for host {value}").into());
            };
            assert!(m.flag("json"));
            assert!(m.flag("no-color"));
            assert_eq!(m.req_parse::<HostChoice>("host")?, expected);
        }

        for args in [
            &["--help"][..],
            &["show", "--help"][..],
            &["export", "--help"][..],
            &["steps", "--help"][..],
            &["tokens", "--help"][..],
        ] {
            let ParseAction::Help(text) = cli.parse(args)? else {
                return Err(format!("expected Help for {args:?}").into());
            };
            assert_ne!(text, "");
        }

        let ParseAction::Parsed(m_empty) = cli.parse::<[&str; 0], &str>([])?
        else {
            return Err("expected Parsed for empty args".into());
        };
        assert!(m_empty.subcommand().is_none());
        Ok(())
    }

    #[test]
    fn test_host_filter_db_wins_over_host() {
        assert_eq!(
            HostChoice::Auto.filter(Some("x.db")),
            HostFilter::Only(Host::OpenCode)
        );
        assert_eq!(HostChoice::Auto.filter(None), HostFilter::Auto);
        // An explicit `--db` always wins over `--host` (aligned with
        // zfind/zinspect): even `--host pi` must target the database.
        assert_eq!(
            HostChoice::Pi.filter(Some("x.db")),
            HostFilter::Only(Host::OpenCode)
        );
        assert_eq!(
            HostChoice::OpenCode.filter(Some("x.db")),
            HostFilter::Only(Host::OpenCode)
        );
        assert_eq!(HostChoice::Pi.filter(None), HostFilter::Only(Host::Pi));
        assert_eq!(
            HostChoice::Antigravity.filter(None),
            HostFilter::Only(Host::Antigravity)
        );
        assert_eq!(
            HostChoice::Antigravity.filter(Some("x.db")),
            HostFilter::Only(Host::OpenCode)
        );
    }

    // ── apply_filter (zoo events reuse) ─────────────────────────────────────

    #[test]
    fn test_apply_filter_rematches_hooks_to_surviving_steps() {
        // The zoo events parsed once in `cmd_steps` are passed into the
        // filter and re-matched against the surviving steps after the
        // delta_cache retain.
        let mut steps = vec![
            serde_json::json!({
                "_display_index": 1,
                "time_created": "2024-05-06T12:53:30.000000Z",
                "delta_cache": 10.0,
            }),
            serde_json::json!({
                "_display_index": 2,
                "time_created": "2024-05-06T12:53:40.000000Z",
                "delta_cache": -50.0,
            }),
        ];
        let zoo_events = vec![
            serde_json::json!({
                "hook": "subagent-prompt",
                "timestamp": "2024-05-06T12:53:25Z",
            }),
            serde_json::json!({
                "hook": "json-error-nudge",
                "timestamp": "2024-05-06T12:53:36Z",
            }),
        ];
        let mut hook_map: HashMap<i64, Vec<String>> = HashMap::new();

        apply_filter(&mut steps, &mut hook_map, 1, &zoo_events);

        // Only the step with delta_cache < -1 survives and is re-indexed.
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0]["_display_index"], 1);
        assert!(
            hook_map.contains_key(&1),
            "surviving step should be re-matched against zoo events"
        );
        assert!(
            !hook_map.contains_key(&2),
            "removed step should not retain hook entries"
        );
    }

    #[test]
    fn test_apply_filter_no_events_yields_empty_hook_map() {
        // Overlays disabled: `cmd_steps` passes an empty slice, so the
        // filter leaves the hook map empty because there are no zoo events
        // to attach.
        let mut steps = vec![serde_json::json!({
            "_display_index": 1,
            "time_created": "2024-05-06T12:53:30.000000Z",
            "delta_cache": -5.0,
        })];
        let mut hook_map: HashMap<i64, Vec<String>> = HashMap::new();

        apply_filter(&mut steps, &mut hook_map, 1, &[]);

        assert_eq!(steps.len(), 1);
        assert!(hook_map.is_empty(), "no zoo events means no hook entries");
    }

    // ── compute_step_metrics (unknown vs provider duration) ───────────────

    #[test]
    fn test_compute_step_metrics_unknown_duration_is_null_not_zero() {
        // pi records no duration_ms, and its per-step time_created equals
        // time_updated (both are the usage timestamp). The metrics pass
        // must surface `null` (unknown) instead of a misleading 0.0 that
        // would look like a real zero-length turn.
        let mut steps = vec![serde_json::json!({
            "time_created": "2025-01-09T12:34:56Z",
            "time_updated": "2025-01-09T12:34:56Z",
            "cache_read": 30.0,
            "cache_write": 10.0,
            "input_tokens": 100.0,
        })];
        compute_step_metrics(&mut steps);
        assert!(steps[0]["duration"].is_null());
    }

    #[test]
    fn test_resolve_session_agents_overwrites_empty_and_preserves_non_empty() {
        use zutil::session::{HostEvent, SessionEvent, SessionMeta};

        struct StubProvider;
        impl SessionProvider for StubProvider {
            fn list(&self) -> std::io::Result<Vec<SessionMeta>> {
                Ok(vec![])
            }
            fn open(&self, _: &str) -> Result<Session, ResolveError> {
                Err(ResolveError::Io(std::io::Error::other("unused")))
            }
            fn search(&self, _: &str) -> std::io::Result<Vec<SessionMeta>> {
                Ok(vec![])
            }
            fn find_events(
                &self,
                _: &[String],
                _: usize,
            ) -> std::io::Result<Vec<(SessionMeta, Vec<SessionEvent>)>>
            {
                Ok(vec![])
            }
            fn host_events(&self, session_id: &str) -> Option<Vec<HostEvent>> {
                match session_id {
                    "sid_empty" | "sid_both_empty" => Some(vec![HostEvent {
                        timestamp: 1,
                        kind: "created".to_string(),
                        summary: String::new(),
                        data: serde_json::json!({ "detail": {} }),
                    }]),
                    "sid_present" => Some(vec![HostEvent {
                        timestamp: 1,
                        kind: "created".to_string(),
                        summary: String::new(),
                        data: serde_json::json!({
                            "detail": { "agent": "owl" }
                        }),
                    }]),
                    _ => None,
                }
            }
        }

        let make_session = |id: &str, agent: Option<&str>| Session {
            meta: SessionMeta {
                id: id.to_string(),
                parent_id: None,
                cwd: "/tmp".to_string(),
                started_at: 1,
                label: None,
                title: None,
                updated_at: None,
                model: None,
                agent: agent.map(str::to_string),
            },
            events: vec![],
        };

        let sessions = vec![
            ("sid_empty".to_string(), 0),
            ("sid_absent".to_string(), 1),
            ("sid_present".to_string(), 1),
            ("sid_both_empty".to_string(), 1),
        ];
        let mut session_map = HashMap::new();
        session_map.insert(
            "sid_empty".to_string(),
            make_session("sid_empty", Some("beaver")),
        );
        session_map.insert(
            "sid_absent".to_string(),
            make_session("sid_absent", Some("lynx")),
        );
        session_map.insert(
            "sid_present".to_string(),
            make_session("sid_present", Some("fallback")),
        );
        session_map.insert(
            "sid_both_empty".to_string(),
            make_session("sid_both_empty", Some("")),
        );

        let resolved =
            resolve_session_agents(&StubProvider, &sessions, &session_map);
        assert_eq!(
            resolved.get("sid_empty").map(String::as_str),
            Some("beaver")
        );
        assert_eq!(
            resolved.get("sid_absent").map(String::as_str),
            Some("lynx")
        );
        assert_eq!(
            resolved.get("sid_present").map(String::as_str),
            Some("owl")
        );
        assert_eq!(
            resolved.get("sid_both_empty").map(String::as_str),
            Some("")
        );
    }

    #[test]
    fn test_compute_step_metrics_keeps_provider_duration() -> TestResult {
        // OpenCode derives the step duration from `Usage.duration_ms` in
        // the events layer; the metrics pass must keep that value.
        let mut steps = vec![serde_json::json!({
            "time_created": "2025-01-09T12:34:56Z",
            "time_updated": "2025-01-09T12:34:56Z",
            "cache_read": 30.0,
            "cache_write": 10.0,
            "input_tokens": 100.0,
            "duration": 42.0,
        })];
        compute_step_metrics(&mut steps);
        let dur =
            steps[0]["duration"].as_f64().ok_or("expected f64 duration")?;
        assert!((dur - 42.0).abs() < 0.01);
        Ok(())
    }
}
