//! `ZooKeeper` session inspector — stats, timeline, and impact analysis.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;

use serde_json::{Value, json};

mod display;
mod helpers;
mod session;

use zutil::cli::{
    ArgSpec, CommandSpec, OptSpec, ParseAction, opt_db, opt_host, opt_json,
    opt_no_color,
};
use zutil::color::{COLOR, msg_print};
use zutil::session::{Host, HostFilter};

use crate::display::count_as_f64;
use crate::session::HostArg;

// ── CLI ──────────────────────────────────────────────────────────────────────

/// Shared global options resolved at the CLI root.
struct Args {
    json: bool,
    db: Option<String>,
    host: Option<HostArg>,
}

fn build_cli() -> CommandSpec {
    CommandSpec::new("zinspect")
        .about(
            "ZooKeeper session inspector -- stats, timeline, \
             and impact analysis for OpenCode, pi, and Antigravity sessions.",
        )
        .options([
            opt_json(),
            opt_db(),
            opt_host(&["opencode", "pi", "antigravity"], None)
                .value_name("opencode|pi|antigravity"),
            opt_no_color(),
        ])
        .subcommands([
            CommandSpec::new("stats")
                .about("Show statistics for a session or multiple sessions")
                .arg(ArgSpec::optional(
                    "session_id",
                    "Session ID (full or prefix)",
                ))
                .options([
                    OptSpec::opt(
                        "sessions",
                        None,
                        "Show cross-session token summary for last N sessions",
                    )
                    .value_name("N"),
                    OptSpec::flag(
                        "all",
                        Some('a'),
                        "Include child sessions in multi-session mode",
                    ),
                    OptSpec::flag(
                        "tokens",
                        None,
                        "Show only the token summary section",
                    ),
                    OptSpec::flag(
                        "hooks",
                        None,
                        "Show only the hook breakdown section",
                    ),
                    OptSpec::flag(
                        "pruning",
                        None,
                        "Show only the pruning reclamation section",
                    ),
                ]),
            CommandSpec::new("timeline")
                .about("Show event timeline for a session")
                .arg(ArgSpec::required(
                    "session_id",
                    "Session ID (full or prefix)",
                ))
                .option(OptSpec::flag(
                    "all-events",
                    None,
                    "Show all events (no row limit)",
                )),
            CommandSpec::new("impact")
                .about("Analyze how zoo hook triggers affect cache hit rates")
                .arg(ArgSpec::optional(
                    "session_id",
                    "Session ID (full or prefix). If omitted, uses \
                     --sessions <N> multi-session mode.",
                ))
                .options([
                    OptSpec::opt(
                        "sessions",
                        None,
                        "Number of recent sessions to analyze in \
                         multi-session mode",
                    )
                    .default_value("5")
                    .value_name("N"),
                    OptSpec::flag("all", Some('a'), "Include child sessions"),
                    OptSpec::opt(
                        "hook",
                        None,
                        "Filter to a specific hook type",
                    )
                    .value_name("NAME"),
                    OptSpec::opt(
                        "window",
                        None,
                        "Observation window steps before/after hook",
                    )
                    .default_value("6")
                    .value_name("N"),
                    OptSpec::flag("cost", None, "Show cost estimation table"),
                    OptSpec::flag(
                        "verbose",
                        Some('v'),
                        "Show per-event detail",
                    ),
                ]),
        ])
}

/// Print `Error: {msg}` to stderr and exit 2.
fn fail(msg: &str) -> ! {
    eprintln!("Error: {msg}");
    std::process::exit(2);
}

/// Serialize `value` as pretty JSON and print to stdout.
fn print_json(value: &Value) {
    if let Ok(text) = serde_json::to_string_pretty(value) {
        println!("{text}");
    }
}

// ── Command Handlers ─────────────────────────────────────────────────────────

/// Section filters for the `stats` subcommand.
///
/// When exactly one section is selected, only that section is printed;
/// multiple selections fall back to the full report.
#[derive(Clone, Copy, Default)]
struct StatsSections {
    tokens: bool,
    hooks: bool,
    pruning: bool,
}

/// Print the pruning reclamation section for a single session, or a hint
/// when the session has no pruning events.
///
/// Builds the summary exactly once and passes it down to the printers.
fn print_single_pruning(args: &Args, events: &[Value]) {
    let Some(summary) = display::build_pruning_summary(events) else {
        if args.json {
            let warning = json!({
                "warning": "No pruning events found in session log."
            });
            print_json(&warning);
        } else {
            msg_print(
                "[yellow]No pruning events found in session log.[/yellow]",
            );
        }
        return;
    };
    if args.json {
        display::print_json_pruning(&summary);
    } else {
        display::print_pruning_table(&summary);
    }
}

/// Print the multi-session pruning section, or a hint when no session
/// has pruning events.
fn print_multi_pruning(
    args: &Args,
    pruning_rows: &[(String, Option<Value>)],
    n: i64,
) {
    if pruning_rows.iter().all(|(_, summary)| summary.is_none()) {
        if args.json {
            let warning = json!({
                "warning": "No pruning events found in session logs."
            });
            print_json(&warning);
        } else {
            msg_print(
                "[yellow]No pruning events found in session logs.[/yellow]",
            );
        }
        return;
    }
    if args.json {
        display::print_json_multi_pruning(pruning_rows);
    } else {
        display::print_multi_pruning_table(pruning_rows, n);
    }
}

/// Sum the token and cost columns of step rows into the multi-stats tuple.
fn step_totals(steps: &[Value]) -> (f64, f64, f64, f64) {
    let input: f64 = steps
        .iter()
        .filter_map(|s| {
            s.get("input_tokens").and_then(serde_json::Value::as_f64)
        })
        .sum();
    let output: f64 = steps
        .iter()
        .filter_map(|s| {
            s.get("output_tokens").and_then(serde_json::Value::as_f64)
        })
        .sum();
    let cache_read: f64 = steps
        .iter()
        .filter_map(|s| s.get("cache_read").and_then(serde_json::Value::as_f64))
        .sum();
    let cost: f64 = steps
        .iter()
        .filter_map(|s| s.get("cost").and_then(serde_json::Value::as_f64))
        .sum();
    (input, output, cache_read, cost)
}

fn cmd_stats_multi(
    args: &Args,
    filter: HostFilter,
    n: i64,
    all: bool,
    pruning_only: bool,
) {
    let log_dir = zutil::get_zoo_log_dir();
    let db = args.db.as_deref();
    let sessions = match session::list_sessions(filter, db) {
        Ok(s) => session::take_recent(s, usize::try_from(n).unwrap_or(0), all),
        Err(e) => {
            let msg = format!("[red]Session query failed: {e}[/red]");
            msg_print(&msg);
            return;
        }
    };
    if sessions.is_empty() {
        msg_print("[yellow]No sessions found in database.[/yellow]");
        return;
    }

    let mut rows: Vec<Value> = Vec::new();
    let mut total_input = 0.0_f64;
    let mut total_output = 0.0_f64;
    let mut total_cache_read = 0.0_f64;
    let mut total_cost = 0.0_f64;
    let mut total_hook_events = 0.0_f64;
    let mut pruning_rows: Vec<(String, Option<Value>)> = Vec::new();

    for (_, meta) in &sessions {
        let sid = &meta.id;
        let (inp, out, cache_read, cost) =
            session::open_session(filter, db, sid)
                .map_or((0.0, 0.0, 0.0, 0.0), |(_, s)| {
                    step_totals(&session::steps_from_session(&s))
                });

        // Hook event count and the pruning summary require parsing the
        // JSONL log — the session store doesn't hold hook-level
        // aggregates. Each session is parsed at most once.
        let events: Vec<Value> = zutil::resolve_session_path(sid, &log_dir)
            .map_or_else(Vec::new, |path| zutil::zoo_log::parse_zoo_log(&path));
        let hook_count = count_as_f64(
            events.iter().filter(|e| e.get("hook").is_some()).count(),
        );
        if pruning_only {
            pruning_rows
                .push((sid.clone(), display::build_pruning_summary(&events)));
        }

        let hit_rate = helpers::cache_hit_rate(cache_read, inp);

        rows.push(json!({
            "id": sid,
            "input": inp,
            "output": out,
            "hit_rate": hit_rate,
            "cost": cost,
            "hook_events": hook_count,
        }));

        total_input += inp;
        total_output += out;
        total_cache_read += cache_read;
        total_cost += cost;
        total_hook_events += hook_count;
    }

    let total_hit_rate = helpers::cache_hit_rate(total_cache_read, total_input);
    let totals = json!({
        "input": total_input,
        "output": total_output,
        "cache_read": total_cache_read,
        "hit_rate": total_hit_rate,
        "cost": total_cost,
        "hook_events": total_hook_events,
    });

    if pruning_only {
        print_multi_pruning(args, &pruning_rows, n);
        return;
    }

    if args.json {
        display::print_json_multi_stats(&rows, &totals);
    } else {
        display::print_multi_stats_table(&rows, &totals, n);
    }
}

fn cmd_stats(
    args: &Args,
    session_id: Option<&str>,
    sessions_n: Option<i64>,
    all: bool,
    sections: StatsSections,
) {
    let log_dir = zutil::get_zoo_log_dir();

    // Validate: must have either session_id or sessions_n
    if session_id.is_none() && sessions_n.is_none() {
        eprintln!("Error: provide a session_id or use --sessions <N>");
        std::process::exit(1);
    }

    let filter = session::host_filter(args.host, args.db.as_deref());
    let db = args.db.as_deref();

    // Multi-session mode
    if let Some(n) = sessions_n {
        cmd_stats_multi(args, filter, n, all, sections.pruning);
        return;
    }

    // Single-session mode
    if let Some(sid) = session_id {
        let path = helpers::resolve_session(sid, &log_dir);
        let events = zutil::zoo_log::parse_zoo_log(&path);
        let exact_sid = helpers::session_id_from_path(&path);
        let (host, steps, meta_model) =
            session::open_session(filter, db, &exact_sid)
                .map_or((Host::OpenCode, Vec::new(), None), |(h, s)| {
                    (h, session::steps_from_session(&s), s.meta.model)
                });

        if steps.is_empty() && !sections.hooks {
            match host {
                Host::Pi => msg_print(
                    "[yellow]No token usage records found in pi session \
                     storage for this session. Token summary will be \
                     empty.[/yellow]",
                ),
                Host::Antigravity => msg_print(
                    "[yellow]No token usage records found in Antigravity \
                     session storage for this session. Token summary will be \
                     empty.[/yellow]",
                ),
                Host::OpenCode => msg_print(
                    "[yellow]No step-finish records found in database \
                     for this session. Token summary will be \
                     empty.[/yellow]",
                ),
            }
        }

        if sections.tokens && !sections.hooks && !sections.pruning {
            // Build the token summary exactly once; the empty-steps case
            // keeps its existing hint/error output.
            let summary = display::build_json_token_summary(&steps);
            if args.json {
                display::print_json_token_summary(&summary);
            } else if steps.is_empty() {
                msg_print("");
                msg_print(
                    "[yellow]No step data found for this session.[/yellow]",
                );
            } else {
                display::print_token_summary_table(&summary);
            }
            return;
        }

        if sections.hooks && !sections.tokens && !sections.pruning {
            // Build the hook breakdown exactly once and pass it down.
            let summary =
                display::build_json_hook_breakdown(&events, &exact_sid);
            if args.json {
                display::print_json_hook_breakdown(&summary);
            } else {
                display::print_hook_breakdown_table(&summary);
            }
            return;
        }

        if sections.pruning && !sections.tokens && !sections.hooks {
            print_single_pruning(args, &events);
            return;
        }

        if args.json {
            display::print_json_full_stats(
                &events,
                &steps,
                &path,
                &exact_sid,
                meta_model.as_deref(),
            );
        } else {
            display::print_full_stats(
                &events,
                &steps,
                &path,
                &exact_sid,
                meta_model.as_deref(),
            );
        }
    }
}

fn cmd_timeline(_args: &Args, session_id: &str, all_events: bool) {
    let log_dir = zutil::get_zoo_log_dir();
    let path = helpers::resolve_session(session_id, &log_dir);
    let mut events = zutil::zoo_log::parse_zoo_log(&path);

    events.sort_by(|a, b| {
        a.get("timestamp")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .cmp(b.get("timestamp").and_then(|v| v.as_str()).unwrap_or(""))
    });

    display::print_timeline_table(&events, session_id, all_events);
}

/// Parameters extracted from the `Impact` subcommand.
struct ImpactArgs<'a> {
    sessions_n: i64,
    single_session: Option<&'a str>,
    include_all: bool,
    hook_filter: Option<&'a str>,
    window: i64,
    show_cost: bool,
    verbose: bool,
}

/// Mutable output collections for hook event processing.
struct HookOutput<'a> {
    hook_analysis: &'a mut HashMap<String, Vec<Value>>,
    recovery_data: &'a mut BTreeMap<i64, Vec<f64>>,
    cost_data: &'a mut HashMap<String, display::CostData>,
    verbose_rows: &'a mut Vec<Value>,
}

/// Context for hook event processing.
struct HookCtx<'a> {
    sid: &'a str,
    steps: &'a [Value],
    step_times: &'a [String],
    window: i64,
    window_u: usize,
    verbose: bool,
}

/// Process a single hook event against the steps timeline.
fn process_hook_event(
    hook: &Value,
    ctx: &HookCtx<'_>,
    out: &mut HookOutput<'_>,
) {
    let hook_ts = hook.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
    let hook_name =
        hook.get("hook").and_then(|v| v.as_str()).unwrap_or("unknown");
    let hook_event =
        hook.get("event").and_then(|v| v.as_str()).unwrap_or("unknown");
    let agg_key = format!("{hook_name}:{hook_event}");

    if hook_ts.is_empty() {
        return;
    }

    // Binary search to find position among steps
    let pos = ctx.step_times.partition_point(|t| t.as_str() < hook_ts);

    // Collect steps before and after the hook position
    let (before_steps, after_steps) = collect_window_steps(ctx, pos);

    // Compute average hit rates for before and after windows
    let (avg_before, avg_after) =
        compute_window_averages(&before_steps, &after_steps);

    out.hook_analysis.entry(agg_key.clone()).or_default().push(json!({
        "session_id": ctx.sid,
        "timestamp": hook_ts,
        "before": avg_before,
        "after": avg_after,
        "n_before": before_steps.len(),
        "n_after": after_steps.len(),
    }));

    // Recovery curve
    for (dist, s) in &before_steps {
        add_recovery_point(out, -dist, s);
    }
    for (dist, s) in &after_steps {
        add_recovery_point(out, *dist, s);
    }

    // Cost data
    let cd = out.cost_data.entry(agg_key.clone()).or_default();
    for (_, s) in &before_steps {
        cd.before += s.get("cost").and_then(Value::as_f64).unwrap_or(0.0);
    }
    for (_, s) in &after_steps {
        cd.after += s.get("cost").and_then(Value::as_f64).unwrap_or(0.0);
    }

    // Verbose detail
    if ctx.verbose {
        let before_detail = build_step_details(&before_steps);
        let after_detail = build_step_details(&after_steps);

        out.verbose_rows.push(json!({
            "session_id": ctx.sid,
            "hook": agg_key,
            "timestamp": hook_ts,
            "avg_before": avg_before,
            "avg_after": avg_after,
            "delta": avg_after - avg_before,
            "before_steps": before_detail,
            "after_steps": after_detail,
        }));
    }
}

/// Type alias for a window of (distance, step) pairs.
type StepWindow<'a> = Vec<(i64, &'a Value)>;

/// Collect the steps before and after a given position, within the window.
fn collect_window_steps<'a>(
    ctx: &HookCtx<'a>,
    pos: usize,
) -> (StepWindow<'a>, StepWindow<'a>) {
    let mut before: Vec<(i64, &Value)> = Vec::new();
    let pos_i64 = i64::try_from(pos).unwrap_or(0);
    let mut k = pos_i64 - 1;
    while k >= 0 && (pos_i64 - k) <= ctx.window {
        if let Some(s) = ctx.steps.get(usize::try_from(k).unwrap_or(0)) {
            before.push((pos_i64 - k, s));
        }
        k -= 1;
    }

    let mut after: Vec<(i64, &Value)> = Vec::new();
    for i in pos..ctx.steps.len().min(pos + ctx.window_u) {
        let dist = i64::try_from(i - pos + 1).unwrap_or(0);
        if let Some(s) = ctx.steps.get(i) {
            after.push((dist, s));
        }
    }

    (before, after)
}

/// Compute average hit rates for before and after step windows.
fn compute_window_averages(
    before_steps: &[(i64, &Value)],
    after_steps: &[(i64, &Value)],
) -> (f64, f64) {
    let before_rates: Vec<f64> = before_steps
        .iter()
        .map(|(_, s)| {
            let cr = s.get("cache_read").and_then(Value::as_f64).unwrap_or(0.0);
            let inp =
                s.get("input_tokens").and_then(Value::as_f64).unwrap_or(0.0);
            helpers::cache_hit_rate(cr, inp)
        })
        .collect();

    let after_rates: Vec<f64> = after_steps
        .iter()
        .map(|(_, s)| {
            let cr = s.get("cache_read").and_then(Value::as_f64).unwrap_or(0.0);
            let inp =
                s.get("input_tokens").and_then(Value::as_f64).unwrap_or(0.0);
            helpers::cache_hit_rate(cr, inp)
        })
        .collect();

    let avg_before = if before_rates.is_empty() {
        0.0
    } else {
        before_rates.iter().sum::<f64>() / count_as_f64(before_rates.len())
    };
    let avg_after = if after_rates.is_empty() {
        0.0
    } else {
        after_rates.iter().sum::<f64>() / count_as_f64(after_rates.len())
    };

    (avg_before, avg_after)
}

/// Add a recovery-curve data point for a step at the given distance.
fn add_recovery_point(out: &mut HookOutput<'_>, dist: i64, s: &Value) {
    let cr = s.get("cache_read").and_then(Value::as_f64).unwrap_or(0.0);
    let inp = s.get("input_tokens").and_then(Value::as_f64).unwrap_or(0.0);
    let hr = helpers::cache_hit_rate(cr, inp);
    out.recovery_data.entry(dist).or_default().push(hr);
}

/// Build verbose step-detail JSON for a slice of (distance, step) pairs.
fn build_step_details(steps: &[(i64, &Value)]) -> Vec<Value> {
    steps
        .iter()
        .map(|(_, s)| {
            let cr = s
                .get("cache_read")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0);
            let inp = s
                .get("input_tokens")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0);
            let hr = helpers::cache_hit_rate(cr, inp);
            let cost = s
                .get("cost")
                .and_then(serde_json::Value::as_f64)
                .unwrap_or(0.0);
            json!({
                "cache_read": cr,
                "input_tokens": inp,
                "hit_rate": hr,
                "cost": cost,
            })
        })
        .collect()
}

/// Static per-session parameters for impact analysis.
struct ImpactSessionCtx<'a> {
    sid: &'a str,
    log_dir: &'a str,
    filter: HostFilter,
    db: Option<&'a str>,
    hook_filter: Option<&'a str>,
    window: i64,
    verbose: bool,
}

/// Process a single session's hooks and steps, collecting analysis data.
///
/// Steps are derived from the session provider's usage events and tool
/// usage from its tool events; hooks always come from the JSONL log.
fn process_impact_session(
    ctx: &ImpactSessionCtx<'_>,
    tool_rows: &mut Vec<Value>,
    out: &mut HookOutput<'_>,
) -> bool {
    let window_u = usize::try_from(ctx.window).unwrap_or(0);

    // Get hook events from JSONL
    let mut hooks: Vec<Value> = Vec::new();
    if let Some(log_path) = zutil::resolve_session_path(ctx.sid, ctx.log_dir) {
        let events = zutil::zoo_log::parse_zoo_log(&log_path);
        for e in &events {
            if e.get("hook").is_some()
                && e.get("timestamp")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| !s.is_empty())
            {
                if let Some(filter) = ctx.hook_filter
                    && e.get("hook").and_then(|v| v.as_str()) != Some(filter)
                {
                    continue;
                }
                hooks.push(e.clone());
            }
        }
    }

    // Get steps and tool usage from the session provider
    let mut steps: Vec<Value> = Vec::new();
    let tools = session::open_session(ctx.filter, ctx.db, ctx.sid).map_or_else(
        |_| json!({}),
        |(_, s)| {
            steps = session::steps_from_session(&s);
            session::tool_usage(&s)
        },
    );
    if tools.as_object().is_some_and(|map| !map.is_empty()) {
        tool_rows.push(json!({ "session_id": ctx.sid, "tools": tools }));
    }

    steps.retain(|s| {
        s.get("time_created")
            .and_then(|v| v.as_str())
            .is_some_and(|t| !t.is_empty())
    });
    steps.sort_by(|a, b| {
        a.get("time_created")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .cmp(b.get("time_created").and_then(|v| v.as_str()).unwrap_or(""))
    });

    if hooks.is_empty() {
        return false;
    }

    hooks.sort_by(|a, b| {
        a.get("timestamp")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .cmp(b.get("timestamp").and_then(|v| v.as_str()).unwrap_or(""))
    });

    let found_steps = !steps.is_empty();

    // Build step_times for binary search
    let step_times: Vec<String> = steps
        .iter()
        .filter_map(|s| {
            s.get("time_created")
                .and_then(|v| v.as_str())
                .map(std::string::ToString::to_string)
        })
        .collect();

    for hook in &hooks {
        process_hook_event(
            hook,
            &HookCtx {
                sid: ctx.sid,
                steps: &steps,
                step_times: &step_times,
                window: ctx.window,
                window_u,
                verbose: ctx.verbose,
            },
            &mut HookOutput {
                hook_analysis: out.hook_analysis,
                recovery_data: out.recovery_data,
                cost_data: out.cost_data,
                verbose_rows: out.verbose_rows,
            },
        );
    }

    found_steps
}

/// Print or JSON-serialize the impact analysis results.
/// Build hook aggregation JSON from analysis data.
fn build_hook_agg_json(
    hook_analysis: &HashMap<String, Vec<Value>>,
) -> serde_json::Map<String, Value> {
    let mut hook_agg = serde_json::Map::new();
    let mut hook_names: Vec<&String> = hook_analysis.keys().collect();
    hook_names.sort();
    for hook_name in hook_names {
        let triggers = &hook_analysis[hook_name];
        let n = triggers.len();
        let all_before: f64 = triggers
            .iter()
            .filter_map(|t| t.get("before").and_then(serde_json::Value::as_f64))
            .sum();
        let all_after: f64 = triggers
            .iter()
            .filter_map(|t| t.get("after").and_then(serde_json::Value::as_f64))
            .sum();
        let n_f64 = count_as_f64(n);
        let avg_b = if n > 0 { all_before / n_f64 } else { 0.0 };
        let avg_a = if n > 0 { all_after / n_f64 } else { 0.0 };
        let delta = avg_a - avg_b;
        let total_steps: i64 = triggers
            .iter()
            .map(|t| {
                t.get("n_before").and_then(Value::as_i64).unwrap_or(0)
                    + t.get("n_after").and_then(Value::as_i64).unwrap_or(0)
            })
            .sum();

        hook_agg.insert(
            hook_name.clone(),
            json!({
                "triggers": n,
                "avg_before": (avg_b * 10.0).round() / 10.0,
                "avg_after": (avg_a * 10.0).round() / 10.0,
                "delta": (delta * 10.0).round() / 10.0,
                "correlated_steps": total_steps,
            }),
        );
    }
    hook_agg
}

/// Build recovery curve JSON from analysis data.
fn build_recovery_curve_json(
    recovery_data: &BTreeMap<i64, Vec<f64>>,
) -> Vec<Value> {
    recovery_data
        .iter()
        .map(|(dist, rates)| {
            let avg_rate = if rates.is_empty() {
                0.0
            } else {
                rates.iter().sum::<f64>() / count_as_f64(rates.len())
            };
            json!({
                "distance": dist,
                "avg_hit_rate": (avg_rate * 10.0).round() / 10.0,
                "samples": rates.len(),
            })
        })
        .collect()
}

/// Computed impact analysis collections ready for output.
struct ImpactOutput<'a> {
    session_ids: &'a [String],
    hook_analysis: &'a HashMap<String, Vec<Value>>,
    recovery_data: &'a BTreeMap<i64, Vec<f64>>,
    cost_data: &'a HashMap<String, display::CostData>,
    verbose_rows: &'a [Value],
    tool_rows: &'a [Value],
}

fn cmd_impact_output(
    args: &Args,
    impact: &ImpactArgs<'_>,
    output: &ImpactOutput<'_>,
) {
    let ImpactOutput {
        session_ids,
        hook_analysis,
        recovery_data,
        cost_data,
        verbose_rows,
        tool_rows,
    } = *output;

    if args.json {
        let hook_agg = build_hook_agg_json(hook_analysis);
        let recovery_curve = build_recovery_curve_json(recovery_data);

        let mut result = json!({
            "sessions_analyzed": session_ids,
            "window": impact.window,
            "hook_aggregation": hook_agg,
            "recovery_curve": recovery_curve,
        });

        if impact.show_cost {
            let mut cost_impact = serde_json::Map::new();
            let mut cost_names: Vec<&String> = cost_data.keys().collect();
            cost_names.sort();
            for hook_name in cost_names {
                let cd = &cost_data[hook_name];
                let ratio = if cd.before > 0.0 {
                    let r = (cd.after / cd.before * 100.0).round() / 100.0;
                    serde_json::Number::from_f64(r)
                        .map_or(Value::Null, Value::Number)
                } else {
                    Value::Null
                };
                cost_impact.insert(
                    hook_name.clone(),
                    json!({
                        "before_cost":
                            (cd.before * 10_000.0).round() / 10_000.0,
                        "after_cost":
                            (cd.after * 10_000.0).round() / 10_000.0,
                        "ratio": ratio,
                    }),
                );
            }
            if let Some(obj) = result.as_object_mut() {
                obj.insert(
                    "cost_impact".to_string(),
                    Value::Object(cost_impact),
                );
            }
        }

        if impact.verbose
            && let Some(obj) = result.as_object_mut()
        {
            obj.insert(
                "verbose".to_string(),
                Value::Array(verbose_rows.to_vec()),
            );
        }

        if !tool_rows.is_empty()
            && let Some(obj) = result.as_object_mut()
        {
            obj.insert(
                "tool_usage".to_string(),
                Value::Array(tool_rows.to_vec()),
            );
        }

        display::print_json_impact(&result);
    } else {
        display::print_impact_aggregation(hook_analysis);
        display::print_recovery_curve(recovery_data);
        display::print_tool_usage(tool_rows);
        if impact.show_cost {
            display::print_cost_impact(cost_data);
        }
        if impact.verbose {
            display::print_impact_verbose(verbose_rows);
        }
    }
}

/// Resolve session IDs from the session providers (multi-session mode).
/// Returns `None` when no sessions found or listing failed (output already
/// printed).
fn resolve_impact_multi_sessions(
    args: &Args,
    impact: &ImpactArgs<'_>,
) -> Option<Vec<String>> {
    let filter = session::host_filter(args.host, args.db.as_deref());
    let db = args.db.as_deref();
    let sessions = match session::list_sessions(filter, db) {
        Ok(s) => session::take_recent(
            s,
            usize::try_from(impact.sessions_n).unwrap_or(0),
            impact.include_all,
        ),
        Err(e) => {
            if args.json {
                let error =
                    json!({"error": format!("Session query failed: {e}")});
                print_json(&error);
            } else {
                let msg = format!("[red]Session query failed: {e}[/red]");
                msg_print(&msg);
            }
            return None;
        }
    };
    if sessions.is_empty() {
        if args.json {
            let warning = json!({
                "sessions_analyzed": [],
                "warning": "No sessions found in database."
            });
            print_json(&warning);
        } else {
            msg_print("[yellow]No sessions found in database.[/yellow]");
        }
        return None;
    }
    Some(sessions.into_iter().map(|(_, meta)| meta.id).collect())
}

fn cmd_impact(args: &Args, impact: &ImpactArgs<'_>) {
    let log_dir = zutil::get_zoo_log_dir();
    let filter = session::host_filter(args.host, args.db.as_deref());
    let db = args.db.as_deref();

    // Resolve session IDs
    let mut session_ids: Vec<String> = Vec::new();
    if let Some(sid) = impact.single_session {
        let path = helpers::resolve_session(sid, &log_dir);
        session_ids.push(helpers::session_id_from_path(&path));
    } else {
        let Some(ids) = resolve_impact_multi_sessions(args, impact) else {
            return;
        };
        session_ids = ids;
    }

    // Analysis data structures
    let mut hook_analysis: HashMap<String, Vec<Value>> = HashMap::new();
    let mut recovery_data: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    let mut cost_data: HashMap<String, display::CostData> = HashMap::new();
    let mut verbose_rows: Vec<Value> = Vec::new();
    let mut tool_rows: Vec<Value> = Vec::new();
    let mut found_steps = false;

    for sid in &session_ids {
        let fs = process_impact_session(
            &ImpactSessionCtx {
                sid,
                log_dir: &log_dir,
                filter,
                db,
                hook_filter: impact.hook_filter,
                window: impact.window,
                verbose: impact.verbose,
            },
            &mut tool_rows,
            &mut HookOutput {
                hook_analysis: &mut hook_analysis,
                recovery_data: &mut recovery_data,
                cost_data: &mut cost_data,
                verbose_rows: &mut verbose_rows,
            },
        );
        if fs {
            found_steps = true;
        }
    }

    // Output
    if hook_analysis.is_empty() {
        if args.json {
            let warning = json!({
                "sessions_analyzed": session_ids,
                "warning": "No hook events found in session logs matching the filter."
            });
            print_json(&warning);
        } else {
            msg_print(
                "[yellow]No hook events found in session logs \
                 matching the filter.[/yellow]",
            );
        }
        return;
    }

    if !found_steps && !args.json {
        msg_print(
            "[yellow]No step-finish records found in database for \
             any session. Impact analysis will be incomplete.[/yellow]",
        );
    }

    cmd_impact_output(
        args,
        impact,
        &ImpactOutput {
            session_ids: &session_ids,
            hook_analysis: &hook_analysis,
            recovery_data: &recovery_data,
            cost_data: &cost_data,
            verbose_rows: &verbose_rows,
            tool_rows: &tool_rows,
        },
    );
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

    let host = match matches.opt_parse::<HostArg>("host") {
        Ok(h) => h,
        Err(err) => fail(&err.to_string()),
    };
    let args = Args {
        json: matches.flag("json"),
        db: matches.opt("db").map(str::to_string),
        host,
    };

    match matches.subcommand() {
        Some(("stats", sub)) => {
            let sessions = match sub.opt_parse::<i64>("sessions") {
                Ok(n) => n,
                Err(err) => fail(&err.to_string()),
            };
            cmd_stats(
                &args,
                sub.opt("session_id"),
                sessions,
                sub.flag("all"),
                StatsSections {
                    tokens: sub.flag("tokens"),
                    hooks: sub.flag("hooks"),
                    pruning: sub.flag("pruning"),
                },
            );
        }
        Some(("timeline", sub)) => {
            let session_id = match sub.req("session_id") {
                Ok(id) => id,
                Err(err) => fail(&err.to_string()),
            };
            cmd_timeline(&args, session_id, sub.flag("all-events"));
        }
        Some(("impact", sub)) => {
            let sessions = match sub.req_parse::<i64>("sessions") {
                Ok(n) => n,
                Err(err) => fail(&err.to_string()),
            };
            let window = match sub.req_parse::<i64>("window") {
                Ok(n) => n,
                Err(err) => fail(&err.to_string()),
            };
            cmd_impact(
                &args,
                &ImpactArgs {
                    sessions_n: sessions,
                    single_session: sub.opt("session_id"),
                    include_all: sub.flag("all"),
                    hook_filter: sub.opt("hook"),
                    window,
                    show_cost: sub.flag("cost"),
                    verbose: sub.flag("verbose"),
                },
            );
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
    fn test_cli_stats_subcommand_parsing() -> TestResult {
        let cli = build_cli();

        let ParseAction::Parsed(m) = cli.parse(["stats", "ses-001"])? else {
            return Err("expected Parsed for stats".into());
        };
        let (name, sub) = m.subcommand().ok_or("expected stats subcommand")?;
        assert_eq!(name, "stats");
        assert_eq!(sub.opt("session_id"), Some("ses-001"));
        assert_eq!(sub.opt_parse::<i64>("sessions")?, None);
        assert!(!sub.flag("all"));
        assert!(!sub.flag("tokens"));
        assert!(!sub.flag("hooks"));
        assert!(!sub.flag("pruning"));

        let ParseAction::Parsed(m_multi) =
            cli.parse(["stats", "--sessions", "5", "-a"])?
        else {
            return Err("expected Parsed for stats --sessions".into());
        };
        let (_, sub_multi) =
            m_multi.subcommand().ok_or("expected stats subcommand")?;
        assert_eq!(sub_multi.opt("session_id"), None);
        assert_eq!(sub_multi.opt_parse::<i64>("sessions")?, Some(5));
        assert!(sub_multi.flag("all"));

        let ParseAction::Parsed(m_flags) = cli.parse([
            "stats",
            "ses-001",
            "--tokens",
            "--hooks",
            "--pruning",
        ])?
        else {
            return Err("expected Parsed for stats flags".into());
        };
        let (_, sub_flags) =
            m_flags.subcommand().ok_or("expected stats subcommand")?;
        assert!(sub_flags.flag("tokens"));
        assert!(sub_flags.flag("hooks"));
        assert!(sub_flags.flag("pruning"));
        Ok(())
    }

    #[test]
    fn test_cli_timeline_subcommand_parsing() -> TestResult {
        let cli = build_cli();

        let ParseAction::Parsed(m) = cli.parse(["timeline", "ses-001"])? else {
            return Err("expected Parsed for timeline".into());
        };
        let (name, sub) =
            m.subcommand().ok_or("expected timeline subcommand")?;
        assert_eq!(name, "timeline");
        assert_eq!(sub.req("session_id")?, "ses-001");
        assert!(!sub.flag("all-events"));

        let ParseAction::Parsed(m_all) =
            cli.parse(["timeline", "ses-001", "--all-events"])?
        else {
            return Err("expected Parsed for timeline --all-events".into());
        };
        let (_, sub_all) =
            m_all.subcommand().ok_or("expected timeline subcommand")?;
        assert!(sub_all.flag("all-events"));

        let err = cli
            .parse(["timeline"])
            .err()
            .ok_or("expected error for timeline without SESSION_ID")?;
        assert_eq!(err.kind(), ErrorKind::MissingRequired);
        assert!(err.to_string().contains("SESSION_ID"));
        Ok(())
    }

    #[test]
    fn test_cli_impact_subcommand_parsing() -> TestResult {
        let cli = build_cli();

        let ParseAction::Parsed(m_def) = cli.parse(["impact"])? else {
            return Err("expected Parsed for impact default".into());
        };
        let (name, sub_def) =
            m_def.subcommand().ok_or("expected impact subcommand")?;
        assert_eq!(name, "impact");
        assert_eq!(sub_def.opt("session_id"), None);
        assert_eq!(sub_def.req_parse::<i64>("sessions")?, 5);
        assert_eq!(sub_def.req_parse::<i64>("window")?, 6);
        assert!(!sub_def.flag("all"));
        assert!(!sub_def.flag("cost"));
        assert!(!sub_def.flag("verbose"));

        let ParseAction::Parsed(m_opts) = cli.parse([
            "impact",
            "ses-001",
            "-a",
            "--sessions",
            "10",
            "--window",
            "3",
            "--cost",
            "-v",
            "--hook",
            "subagent-prompt",
        ])?
        else {
            return Err("expected Parsed for impact with options".into());
        };
        let (_, sub_opts) =
            m_opts.subcommand().ok_or("expected impact subcommand")?;
        assert_eq!(sub_opts.opt("session_id"), Some("ses-001"));
        assert!(sub_opts.flag("all"));
        assert_eq!(sub_opts.req_parse::<i64>("sessions")?, 10);
        assert_eq!(sub_opts.req_parse::<i64>("window")?, 3);
        assert!(sub_opts.flag("cost"));
        assert!(sub_opts.flag("verbose"));
        assert_eq!(sub_opts.opt("hook"), Some("subagent-prompt"));
        Ok(())
    }

    #[test]
    fn test_cli_globals_host_and_help() -> TestResult {
        let cli = build_cli();

        let ParseAction::Parsed(m) = cli.parse([
            "-j",
            "--no-color",
            "--db",
            "/tmp/test.db",
            "--host",
            "pi",
            "stats",
            "01a04bc0-fa14-76d5-95ec-a8d5ee80f706",
        ])?
        else {
            return Err("expected Parsed for globals".into());
        };
        assert!(m.flag("json"));
        assert!(m.flag("no-color"));
        assert_eq!(m.opt("db"), Some("/tmp/test.db"));
        assert_eq!(m.opt_parse::<HostArg>("host")?, Some(HostArg::Pi));

        let ParseAction::Parsed(m_oc) =
            cli.parse(["--host", "opencode", "timeline", "ses-001"])?
        else {
            return Err("expected Parsed for --host opencode".into());
        };
        assert_eq!(m_oc.opt_parse::<HostArg>("host")?, Some(HostArg::OpenCode));

        let ParseAction::Parsed(m_ag) =
            cli.parse(["--host", "antigravity", "stats", "ses-001"])?
        else {
            return Err("expected Parsed for --host antigravity".into());
        };
        assert_eq!(
            m_ag.opt_parse::<HostArg>("host")?,
            Some(HostArg::Antigravity)
        );

        let ParseAction::Parsed(m_none) = cli.parse(["stats", "ses-001"])?
        else {
            return Err("expected Parsed for default host".into());
        };
        assert_eq!(m_none.opt_parse::<HostArg>("host")?, None);

        let err = cli
            .parse(["--host", "bogus", "stats", "x"])
            .err()
            .ok_or("expected error for --host bogus")?;
        assert_eq!(err.kind(), ErrorKind::InvalidValue);

        for args in [
            &["--help"][..],
            &["stats", "--help"][..],
            &["timeline", "--help"][..],
            &["impact", "--help"][..],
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
}
