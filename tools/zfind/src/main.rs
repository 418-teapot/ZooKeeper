//! `ZooKeeper` session finder — search `OpenCode`, pi, and Antigravity
//! sessions and messages.

use std::collections::HashMap;
use std::sync::atomic::Ordering;

use zutil::cli::{
    ArgSpec, CommandSpec, OptSpec, ParseAction, opt_db, opt_host, opt_json,
    opt_no_color,
};
use zutil::color::COLOR;
use zutil::session::{Host, HostFilter, ResolveError, Session, SessionMeta};

mod display;
mod helpers;
mod session;

use crate::display::{
    print_json_messages, print_json_session_messages, print_json_sessions,
    print_message_detail, print_session_messages_table, print_session_meta,
    print_session_table,
};
use crate::session::HostArg;

/// Default limit for `list` (not configurable on that subcommand).
const DEFAULT_LIST_LIMIT: usize = 5000;

// ── CLI ──────────────────────────────────────────────────────────────────────

fn build_cli() -> CommandSpec {
    CommandSpec::new("zfind")
        .about(
            "ZooKeeper session finder -- search OpenCode, pi, and Antigravity \
             sessions and messages.",
        )
        .options([
            opt_json(),
            opt_db(),
            opt_host(&["opencode", "pi", "antigravity"], None),
            opt_no_color(),
        ])
        .subcommands([
            CommandSpec::new("search")
                .about(
                    "Fuzzy search session titles by keyword, or exact title \
                     match with --exact",
                )
                .arg(ArgSpec::optional(
                    "keyword",
                    "Keyword to search for in session titles",
                ))
                .options([
                    OptSpec::opt(
                        "exact",
                        None,
                        "Search sessions with exact title match",
                    )
                    .value_name("TITLE"),
                    OptSpec::opt(
                        "session-list-limit",
                        None,
                        "Maximum number of sessions to return",
                    )
                    .default_value("5000"),
                ]),
            CommandSpec::new("list")
                .about(
                    "List sessions, most recent first (root sessions by \
                     default; use --all to include sub-sessions)",
                )
                .option(OptSpec::flag(
                    "all",
                    Some('a'),
                    "Include sub-sessions in the listing",
                )),
            CommandSpec::new("show")
                .about("List events of a session")
                .arg(ArgSpec::required("session_id", "Session ID")),
            CommandSpec::new("message")
                .about(
                    "Retrieve one or more messages by ID (supports prefix \
                     matching across all hosts)",
                )
                .arg(
                    ArgSpec::variadic("ids", true, "Message ID(s) to retrieve")
                        .value_name("ID"),
                )
                .options([
                    OptSpec::opt(
                        "session",
                        None,
                        "Session ID to scope the search (speeds up lookup)",
                    )
                    .value_name("SID"),
                    OptSpec::opt(
                        "scan",
                        None,
                        "Number of recent sessions to scan when --session not \
                         given",
                    )
                    .default_value("200"),
                ]),
        ])
}

// ── Error exits ──────────────────────────────────────────────────────────────

/// Print `Error: {msg}` and exit 2 (not-found style failure).
fn fail(msg: &str) -> ! {
    eprintln!("Error: {msg}");
    std::process::exit(2);
}

/// Print the ambiguous-prefix error and exit 2.
fn fail_ambiguous(prefix: &str, matches: &[String]) -> ! {
    eprintln!(
        "Error: ambiguous session ID prefix '{prefix}' matches \
         multiple sessions:"
    );
    for m in matches {
        eprintln!("  {m}");
    }
    std::process::exit(2);
}

/// Open a session, translating resolve errors into CLI-style exits.
fn open_or_die(
    filter: HostFilter,
    db: Option<&str>,
    id_or_prefix: &str,
) -> (Host, Session) {
    match session::open_session(filter, db, id_or_prefix) {
        Ok(ok) => ok,
        Err(ResolveError::NotFound { .. }) => {
            fail(&format!("no session found matching '{id_or_prefix}'"));
        }
        Err(ResolveError::Ambiguous { matches, .. }) => {
            fail_ambiguous(id_or_prefix, &matches);
        }
        Err(ResolveError::Io(e)) => fail(&e.to_string()),
    }
}

// ── Command Handlers ─────────────────────────────────────────────────────────

/// Convert session pairs into display rows, keeping root sessions only
/// unless `all` is set.
fn session_rows(
    sessions: Vec<(Host, SessionMeta)>,
    all: bool,
) -> Vec<serde_json::Value> {
    sessions
        .into_iter()
        .filter(|(_, meta)| all || meta.parent_id.is_none())
        .map(|(host, meta)| session::meta_to_value(host, &meta))
        .collect()
}

fn cmd_search(
    keyword: Option<&str>,
    exact: Option<&str>,
    filter: HostFilter,
    db: Option<&str>,
    json: bool,
    session_list_limit: usize,
) {
    let (hits, label) = match (exact, keyword) {
        (Some(title), _) => {
            let mut hits = session::search_sessions(filter, db, title)
                .unwrap_or_else(|e| fail(&format!("search failed: {e}")));
            hits.retain(|(_, meta)| {
                // Compare full untruncated title; hosts may shorten labels.
                meta.parent_id.is_none() && meta.title.as_deref() == Some(title)
            });
            (hits, title)
        }
        (None, Some(kw)) => {
            let hits = session::search_sessions(filter, db, kw)
                .unwrap_or_else(|e| fail(&format!("search failed: {e}")));
            (hits, kw)
        }
        (None, None) => {
            eprintln!("Error: either a keyword or --exact must be provided.");
            std::process::exit(1);
        }
    };

    let mut hits = session::sort_newest_first(hits);
    hits.truncate(session_list_limit);

    if hits.is_empty() {
        if exact.is_some() {
            fail(&format!("no session found with exact title \"{label}\""));
        }
        fail(&format!("no sessions found matching \"{label}\""));
    }

    let rows = session_rows(hits, false);
    if json {
        print_json_sessions(&rows, label);
    } else {
        print_session_table(&rows, false, false, Some(label));
    }
}

fn cmd_list(filter: HostFilter, db: Option<&str>, json: bool, all: bool) {
    let sessions = session::list_sessions(filter, db)
        .unwrap_or_else(|e| fail(&format!("list failed: {e}")));
    let mut sessions = session::sort_newest_first(sessions);
    sessions.truncate(DEFAULT_LIST_LIMIT);

    let rows = session_rows(sessions, all);
    if rows.is_empty() {
        fail("no sessions found in database.");
    }

    if json {
        print_json_sessions(&rows, "");
    } else {
        print_session_table(&rows, true, all, None);
    }
}

fn cmd_show(
    session_id: &str,
    filter: HostFilter,
    db: Option<&str>,
    json: bool,
) {
    let (host, session) = open_or_die(filter, db, session_id);
    let session_id = &session.meta.id;

    if session.events.is_empty() {
        fail(&format!("no messages found for session: {session_id}"));
    }

    let rows: Vec<HashMap<String, serde_json::Value>> = session
        .events
        .iter()
        .enumerate()
        .map(|(idx, event)| session::show_row(host, idx, event))
        .collect();

    if json {
        print_json_session_messages(&rows, session_id);
    } else {
        print_session_meta(session_id, host.name(), &session.meta);
        print_session_messages_table(&rows, session_id);
    }
}

fn cmd_message(
    ids: &[String],
    session_id: Option<&str>,
    filter: HostFilter,
    db: Option<&str>,
    json: bool,
    scan: usize,
) {
    let mut results: Vec<serde_json::Value> = Vec::new();
    if let Some(sid) = session_id {
        let (host, session) = open_or_die(filter, db, sid);
        results.extend(session::message_rows(host, &session, ids));
    } else {
        let found = session::find_events_across(filter, db, ids, scan)
            .unwrap_or_else(|e| fail(&format!("search failed: {e}")));
        for (host, meta, events) in found {
            let session = Session { meta, events };
            results.extend(session::message_rows(host, &session, ids));
        }
    }

    results.sort_by(|a, b| {
        let ta = a.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
        let tb = b.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
        let ia = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let ib = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
        (ta, ia).cmp(&(tb, ib))
    });

    if results.is_empty() {
        fail(&format!("no messages found matching IDs: {}", ids.join(" ")));
    }

    if json {
        print_json_messages(&results, ids);
    } else {
        print_message_detail(&results);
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

    let host = match matches.opt_parse::<HostArg>("host") {
        Ok(h) => h,
        Err(err) => fail(&err.to_string()),
    };
    let db = matches.opt("db");
    let json = matches.flag("json");
    let filter = session::host_filter(host, db);

    match matches.subcommand() {
        Some(("search", sub)) => {
            let limit = match sub.req_parse::<usize>("session-list-limit") {
                Ok(n) => n,
                Err(err) => fail(&err.to_string()),
            };
            cmd_search(
                sub.opt("keyword"),
                sub.opt("exact"),
                filter,
                db,
                json,
                limit,
            );
        }
        Some(("list", sub)) => cmd_list(filter, db, json, sub.flag("all")),
        Some(("show", sub)) => {
            let session_id = match sub.req("session_id") {
                Ok(id) => id,
                Err(err) => fail(&err.to_string()),
            };
            cmd_show(session_id, filter, db, json);
        }
        Some(("message", sub)) => {
            let scan = match sub.req_parse::<usize>("scan") {
                Ok(n) => n,
                Err(err) => fail(&err.to_string()),
            };
            cmd_message(
                sub.many("ids"),
                sub.opt("session"),
                filter,
                db,
                json,
                scan,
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
    use zutil::cli::ParseAction;

    #[test]
    fn test_cli_spec_parses_all_subcommands_defaults_and_errors() -> TestResult
    {
        let cli = build_cli();

        // search: defaults + --exact + --session-list-limit
        let ParseAction::Parsed(m_search) = cli.parse([
            "-j",
            "--no-color",
            "search",
            "--exact",
            "My Title",
            "--session-list-limit",
            "42",
        ])?
        else {
            return Err("expected Parsed for search".into());
        };
        assert!(m_search.flag("json"));
        assert!(m_search.flag("no-color"));
        let (sub_name, sub_search) =
            m_search.subcommand().ok_or("expected search subcommand")?;
        assert_eq!(sub_name, "search");
        assert_eq!(sub_search.opt("keyword"), None);
        assert_eq!(sub_search.opt("exact"), Some("My Title"));
        assert_eq!(sub_search.req_parse::<usize>("session-list-limit")?, 42);

        // search default limit = 5000
        let ParseAction::Parsed(m_search_def) =
            cli.parse(["search", "auth"])?
        else {
            return Err("expected Parsed for search default".into());
        };
        let (_, sub_def) =
            m_search_def.subcommand().ok_or("expected search")?;
        assert_eq!(sub_def.opt("keyword"), Some("auth"));
        assert_eq!(sub_def.req_parse::<usize>("session-list-limit")?, 5000);

        // list -a
        let ParseAction::Parsed(m_list) =
            cli.parse(["--host", "pi", "list", "-a"])?
        else {
            return Err("expected Parsed for list".into());
        };
        assert_eq!(m_list.opt_parse::<HostArg>("host")?, Some(HostArg::Pi));
        let (_, sub_list) = m_list.subcommand().ok_or("expected list")?;
        assert!(sub_list.flag("all"));

        // --host antigravity
        let ParseAction::Parsed(m_ag) =
            cli.parse(["--host", "antigravity", "list"])?
        else {
            return Err("expected Parsed for --host antigravity".into());
        };
        assert_eq!(
            m_ag.opt_parse::<HostArg>("host")?,
            Some(HostArg::Antigravity)
        );

        // message variadic ids + --session + default scan 200
        let ParseAction::Parsed(m_msg) =
            cli.parse(["message", "id-1", "id-2", "--session", "ses-1"])?
        else {
            return Err("expected Parsed for message".into());
        };
        let (_, sub_msg) = m_msg.subcommand().ok_or("expected message")?;
        assert_eq!(sub_msg.many("ids"), &["id-1", "id-2"]);
        assert_eq!(sub_msg.opt("session"), Some("ses-1"));
        assert_eq!(sub_msg.req_parse::<usize>("scan")?, 200);

        // missing required positional args for show & message
        let show_err = cli
            .parse(["show"])
            .err()
            .ok_or("expected error for show without SESSION_ID")?;
        assert!(show_err.to_string().contains("SESSION_ID"));
        let msg_err = cli
            .parse(["message"])
            .err()
            .ok_or("expected error for message without ID")?;
        assert!(msg_err.to_string().contains("ID"));

        // invalid --host value
        assert!(cli.parse(["--host", "bogus", "list"]).is_err());
        Ok(())
    }
}
