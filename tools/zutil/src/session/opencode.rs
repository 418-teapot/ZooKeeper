//! Session provider reading `OpenCode`'s `SQLite` store and application
//! log.
//!
//! Sessions, messages and parts live in `opencode*.db` files under the
//! opencode data directory ([`crate::db_helpers::opencode_data_dir`],
//! overridable via `ZOO_OPENCODE_DATA_DIR`). Host lifecycle events are
//! parsed from `<data dir>/log/opencode.log`.

use std::collections::{HashMap, HashSet};
use std::io;

use rusqlite::Connection;
use serde_json::{Map, Value};

use crate::db_helpers::{
    DbTarget, open_db_target, opencode_data_dir, resolve_session_id,
};
use crate::session::model::{
    HostEvent, Session, SessionEvent, SessionMeta, event_matches_any_prefix,
};
use crate::session::provider::SessionProvider;
use crate::session::resolve::ResolveError;
use crate::{
    expand_tilde, iso_to_epoch_ms, normalize_timestamp, safe_json_loads,
};

/// Provider reading sessions from `OpenCode`'s `SQLite` store.
///
/// Construct with [`OpenCodeSessionProvider::new`] to honor the
/// `ZOO_OPENCODE_DATA_DIR` override, or
/// [`OpenCodeSessionProvider::with_data_dir`] for an explicit root (used
/// by tests and by callers that already know the location).
#[derive(Debug, Clone)]
pub struct OpenCodeSessionProvider {
    /// `SQLite` target: the aggregated data directory or an explicit DB.
    target: DbTarget,
    /// Data directory whose `log/opencode.log` backs `host_events`.
    data_dir: String,
}

impl OpenCodeSessionProvider {
    /// Create a provider rooted at the opencode data directory resolved
    /// from `ZOO_OPENCODE_DATA_DIR` (default `~/.local/share/opencode`).
    #[must_use]
    pub fn new() -> Self {
        let data_dir = opencode_data_dir();
        let target = DbTarget::from_cli(None);
        Self { target, data_dir }
    }

    /// Create a provider rooted at an explicit data directory.
    ///
    /// A leading `~` is expanded like elsewhere in this crate.
    #[must_use]
    pub fn with_data_dir(data_dir: impl Into<String>) -> Self {
        let data_dir = data_dir.into();
        let target = DbTarget::Aggregate(data_dir.clone());
        Self { target, data_dir }
    }

    /// Create a provider bound to one explicit `SQLite` database file.
    ///
    /// Supersedes the aggregate view for callers that already know the
    /// exact database (`--db` in the CLI tools). Host lifecycle events
    /// still come from the env-resolved opencode data directory.
    #[must_use]
    pub fn with_db_path(db_path: impl Into<String>) -> Self {
        let target = DbTarget::Path(db_path.into());
        let data_dir = opencode_data_dir();
        Self { target, data_dir }
    }

    /// Absolute path of the host application log
    /// (`<data dir>/log/opencode.log`).
    fn log_path(&self) -> String {
        format!("{}/log/opencode.log", expand_tilde(&self.data_dir))
    }
}

impl Default for OpenCodeSessionProvider {
    fn default() -> Self {
        Self::new()
    }
}

// ── DB helpers ───────────────────────────────────────────────────────────────

/// Columns selected from `session_v2` for [`session_meta_from_row`].
const SESSION_META_COLS: &str = "id, parent_id, directory, title, agent, \
                                 model, time_created, time_updated";

/// Format an `OpenCode` V2 model JSON object (`{id, providerID}`) as
/// `providerID/id` (or bare `id` when `providerID` is absent).
#[must_use]
fn parse_model_value(val: &Value) -> Option<String> {
    let obj = val.as_object()?;
    let model_id =
        obj.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let provider =
        obj.get("providerID").and_then(Value::as_str).filter(|s| !s.is_empty());
    Some(provider.map_or_else(
        || model_id.to_string(),
        |provider| format!("{provider}/{model_id}"),
    ))
}

/// Map one `session_v2` row to its metadata.
fn session_meta_from_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<SessionMeta> {
    let id: String = row.get("id")?;
    let parent_id: Option<String> = row.get("parent_id")?;
    let directory: Option<String> = row.get("directory")?;
    let title: Option<String> = row.get("title")?;
    let agent: Option<String> =
        row.get::<_, Option<String>>("agent")?.filter(|s| !s.is_empty());
    let model_str: Option<String> = row.get("model")?;
    let model = model_str
        .as_deref()
        .and_then(safe_json_loads)
        .as_ref()
        .and_then(parse_model_value);
    let started_at: Option<i64> = row.get("time_created")?;
    let updated_at: Option<i64> = row.get("time_updated")?;
    // The stored title is never truncated; `label` and `title` share it so
    // exact search behaves identically on both hosts.
    let label = title.filter(|t| !t.is_empty());
    Ok(SessionMeta {
        id,
        parent_id,
        cwd: directory.unwrap_or_default(),
        started_at: started_at.unwrap_or(0),
        label: label.clone(),
        title: label,
        updated_at,
        model,
        agent,
    })
}

/// Convert a `rusqlite` error into an I/O error.
fn io_other(e: rusqlite::Error) -> io::Error {
    io::Error::other(e)
}

/// Sort session metadata deterministically: by start time, then id.
fn sort_metas(metas: &mut [SessionMeta]) {
    metas.sort_by(|a, b| (a.started_at, &a.id).cmp(&(b.started_at, &b.id)));
}

/// Query every session row in the target.
fn query_all_session_metas(
    conn: &Connection,
) -> rusqlite::Result<Vec<SessionMeta>> {
    let sql = format!("SELECT {SESSION_META_COLS} FROM session_v2");
    let mut stmt = conn.prepare(&sql)?;
    stmt.query_map([], session_meta_from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()
}

/// One `session_message` row.
struct MessageRow {
    id: String,
    msg_type: String,
    time_created: Option<i64>,
    data: Value,
}

/// One `session_part` row.
struct PartRow {
    message_id: String,
    ordinal: i64,
    call_id: Option<String>,
    time_created: Option<i64>,
    time_updated: Option<i64>,
    data: Value,
}

/// Extract concatenated text blocks from a tool `state.content` value.
fn extract_content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                item.get("text")
                    .and_then(Value::as_str)
                    .or_else(|| item.as_str())
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::String(s)) => s.clone(),
        Some(other) if !other.is_null() => {
            serde_json::to_string(other).unwrap_or_default()
        }
        _ => String::new(),
    }
}

/// Extract an error message from a tool `state.error` value.
fn extract_error_text(err: Option<&Value>) -> String {
    match err {
        Some(Value::Object(obj)) => {
            obj.get("message").and_then(Value::as_str).map_or_else(
                || serde_json::to_string(obj).unwrap_or_default(),
                ToString::to_string,
            )
        }
        Some(Value::String(s)) => s.clone(),
        Some(other) if !other.is_null() => {
            serde_json::to_string(other).unwrap_or_default()
        }
        _ => String::new(),
    }
}

/// Query one session's messages and parts in stream order and translate them
/// into [`SessionEvent`]s.
fn query_session_events(
    conn: &Connection,
    session_id: &str,
) -> io::Result<Vec<SessionEvent>> {
    let mut msg_stmt = conn
        .prepare(
            "SELECT id, type, time_created, data \
             FROM session_message \
             WHERE session_id = ?1 \
             ORDER BY seq ASC, time_created ASC, id ASC",
        )
        .map_err(io_other)?;
    let msg_rows = msg_stmt
        .query_map(rusqlite::params![session_id], |row| {
            let id: String = row.get("id")?;
            let msg_type: String = row.get("type")?;
            let time_created: Option<i64> = row.get("time_created")?;
            let data: String = row.get("data")?;
            Ok(MessageRow {
                id,
                msg_type,
                time_created,
                data: safe_json_loads(&data).unwrap_or(Value::Null),
            })
        })
        .map_err(io_other)?;

    let mut parts_by_msg: HashMap<String, Vec<PartRow>> = HashMap::new();
    let mut part_stmt = conn
        .prepare(
            "SELECT message_id, ordinal, call_id, time_created, \
             time_updated, data \
             FROM session_part \
             WHERE session_id = ?1 \
             ORDER BY message_id ASC, ordinal ASC",
        )
        .map_err(io_other)?;
    let part_rows = part_stmt
        .query_map(rusqlite::params![session_id], |row| {
            let message_id: String = row.get("message_id")?;
            let ordinal: i64 = row.get("ordinal")?;
            let call_id: Option<String> = row.get("call_id")?;
            let time_created: Option<i64> = row.get("time_created")?;
            let time_updated: Option<i64> = row.get("time_updated")?;
            let data: String = row.get("data")?;
            Ok(PartRow {
                message_id,
                ordinal,
                call_id,
                time_created,
                time_updated,
                data: safe_json_loads(&data).unwrap_or(Value::Null),
            })
        })
        .map_err(io_other)?;
    for part in part_rows.flatten() {
        parts_by_msg.entry(part.message_id.clone()).or_default().push(part);
    }

    let mut events = Vec::new();
    for msg in msg_rows.flatten() {
        append_message_events(&msg, parts_by_msg.get(&msg.id), &mut events);
    }
    Ok(events)
}

/// Translate one `session_message` row (and its parts, if any) into events.
fn append_message_events(
    msg: &MessageRow,
    part_rows: Option<&Vec<PartRow>>,
    events: &mut Vec<SessionEvent>,
) {
    let msg_ts = msg
        .data
        .get("time")
        .and_then(|t| t.get("created"))
        .and_then(Value::as_i64)
        .or(msg.time_created)
        .unwrap_or(0);

    match msg.msg_type.as_str() {
        "user" | "system" | "synthetic" => {
            let text =
                msg.data.get("text").and_then(Value::as_str).unwrap_or("");
            if !text.is_empty() {
                events.push(SessionEvent::Message {
                    id: Some(msg.id.clone()),
                    role: msg.msg_type.clone(),
                    text: text.to_string(),
                    timestamp: msg_ts,
                });
            }
        }
        "assistant" => {
            if let Some(rows) = part_rows {
                for row in rows {
                    append_v2_part_events(
                        &msg.id,
                        msg_ts,
                        &PartMeta {
                            ordinal: row.ordinal,
                            call_id: row.call_id.as_deref(),
                            time_created: row.time_created,
                            time_updated: row.time_updated,
                        },
                        &row.data,
                        events,
                    );
                }
            }

            if msg.data.get("tokens").is_some()
                || msg.data.get("cost").is_some()
            {
                events.push(usage_from_assistant(
                    &msg.data,
                    msg_ts,
                    msg.id.clone(),
                ));
            }
        }
        // `idle` and unknown message types produce no session events.
        _ => {}
    }
}

/// Metadata of one `session_part` row.
struct PartMeta<'a> {
    ordinal: i64,
    call_id: Option<&'a str>,
    time_created: Option<i64>,
    time_updated: Option<i64>,
}

/// Append [`SessionEvent`]s for one V2 part (`text`, `reasoning`, `tool`).
fn append_v2_part_events(
    msg_id: &str,
    msg_ts: i64,
    meta: &PartMeta<'_>,
    part_data: &Value,
    events: &mut Vec<SessionEvent>,
) {
    let part_type = part_data.get("type").and_then(Value::as_str).unwrap_or("");
    let created_ms = part_data
        .get("time")
        .and_then(|t| t.get("created"))
        .and_then(Value::as_i64)
        .or(meta.time_created)
        .unwrap_or(msg_ts);

    match part_type {
        "text" => {
            let text =
                part_data.get("text").and_then(Value::as_str).unwrap_or("");
            if !text.is_empty() {
                events.push(SessionEvent::Message {
                    id: Some(msg_id.to_string()),
                    role: "assistant".to_string(),
                    text: text.to_string(),
                    timestamp: created_ms,
                });
            }
        }
        "reasoning" => {
            let text =
                part_data.get("text").and_then(Value::as_str).unwrap_or("");
            if !text.is_empty() {
                let id =
                    part_data.get("id").and_then(Value::as_str).map_or_else(
                        || format!("{msg_id}-part-{}", meta.ordinal),
                        ToString::to_string,
                    );
                events.push(SessionEvent::Reasoning {
                    text: text.to_string(),
                    timestamp: created_ms,
                    id: Some(id),
                });
            }
        }
        "tool" => append_v2_tool_part(msg_id, msg_ts, meta, part_data, events),
        _ => {}
    }
}

/// Append `ToolUse` (and `ToolResult` when finished) for one V2 tool part.
fn append_v2_tool_part(
    msg_id: &str,
    msg_ts: i64,
    meta: &PartMeta<'_>,
    part_data: &Value,
    events: &mut Vec<SessionEvent>,
) {
    let name =
        part_data.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    if name.is_empty() {
        return;
    }
    let pid = part_data
        .get("id")
        .and_then(Value::as_str)
        .or(meta.call_id)
        .map_or_else(
            || format!("{msg_id}-part-{}", meta.ordinal),
            ToString::to_string,
        );
    let state = part_data.get("state");
    let input =
        state.and_then(|s| s.get("input")).cloned().unwrap_or(Value::Null);
    let status = state
        .and_then(|s| s.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_error = status == "error";
    let part_time = part_data.get("time");
    let start_ms = part_time
        .and_then(|t| t.get("ran").or_else(|| t.get("created")))
        .and_then(Value::as_i64)
        .or(meta.time_created)
        .unwrap_or(msg_ts);
    let end_ms = part_time
        .and_then(|t| t.get("completed"))
        .and_then(Value::as_i64)
        .or(meta.time_updated)
        .unwrap_or(start_ms);
    events.push(SessionEvent::ToolUse {
        id: Some(pid.clone()),
        name: name.clone(),
        input,
        timestamp: start_ms,
    });
    if status != "running" && status != "streaming" {
        let output = if is_error {
            let err_text =
                extract_error_text(state.and_then(|s| s.get("error")));
            if err_text.is_empty() {
                extract_content_text(state.and_then(|s| s.get("content")))
            } else {
                err_text
            }
        } else {
            extract_content_text(state.and_then(|s| s.get("content")))
        };
        events.push(SessionEvent::ToolResult {
            id: Some(pid),
            name,
            output,
            is_error,
            timestamp: end_ms,
        });
    }
}

/// Build the `Usage` event for an `assistant` message in `session_message`.
#[must_use]
fn usage_from_assistant(
    msg_data: &Value,
    msg_ts: i64,
    message_id: String,
) -> SessionEvent {
    let tokens = msg_data.get("tokens");
    let cache = tokens.and_then(|t| t.get("cache"));
    let input = tokens.and_then(|t| t.get("input")).map_or(0, num_to_i64);
    let output = tokens.and_then(|t| t.get("output")).map_or(0, num_to_i64);
    let cache_read = cache.and_then(|c| c.get("read")).map_or(0, num_to_i64);
    let cache_write = cache.and_then(|c| c.get("write")).map_or(0, num_to_i64);
    let reasoning =
        tokens.and_then(|t| t.get("reasoning")).map_or(0, num_to_i64);
    let cost = msg_data.get("cost").and_then(Value::as_f64);
    let reason = msg_data
        .get("finish")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let time = msg_data.get("time");
    let created = time.and_then(|t| t.get("created")).and_then(Value::as_i64);
    let completed =
        time.and_then(|t| t.get("completed")).and_then(Value::as_i64);
    let duration_ms = created.zip(completed).map(|(c, done)| (done - c).max(0));
    let timestamp = completed.or(created).unwrap_or(msg_ts);
    SessionEvent::Usage {
        input,
        output,
        cache_read,
        cache_write,
        cost,
        timestamp,
        reasoning,
        reason,
        message_id: Some(message_id),
        duration_ms,
        model: message_model(msg_data),
    }
}

/// Model recorded on an `OpenCode` V2 message, formatted `providerID/id`.
#[must_use]
fn message_model(msg_data: &Value) -> Option<String> {
    msg_data.get("model").and_then(parse_model_value)
}

/// Query the model and agent of the session's first assistant message.
fn query_first_assistant_meta(
    conn: &Connection,
    session_id: &str,
) -> rusqlite::Result<(Option<String>, Option<String>)> {
    let mut stmt = conn.prepare(
        "SELECT data FROM session_message \
         WHERE session_id = ?1 AND type = 'assistant' \
         ORDER BY seq ASC, time_created ASC, id ASC LIMIT 1",
    )?;
    let mut rows = stmt.query_map(rusqlite::params![session_id], |row| {
        let data: String = row.get("data")?;
        Ok(safe_json_loads(&data).unwrap_or(Value::Null))
    })?;
    if let Some(Ok(row)) = rows.next() {
        let model = message_model(&row);
        let agent = row
            .get("agent")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        return Ok((model, agent));
    }
    Ok((None, None))
}

/// Convert a JSON number to an integer: integers pass through, reals are
/// rounded to the nearest integer.
fn num_to_i64(v: &Value) -> i64 {
    v.as_i64().unwrap_or_else(|| {
        v.as_f64()
            .and_then(|f| f.round().to_string().parse::<i64>().ok())
            .unwrap_or(0)
    })
}

impl SessionProvider for OpenCodeSessionProvider {
    fn list(&self) -> io::Result<Vec<SessionMeta>> {
        let Some(conn) = open_db_target(&self.target) else {
            return Ok(Vec::new());
        };
        let mut metas = query_all_session_metas(&conn).map_err(io_other)?;
        sort_metas(&mut metas);
        Ok(metas)
    }

    fn open(&self, id_or_prefix: &str) -> Result<Session, ResolveError> {
        let id = match resolve_session_id(id_or_prefix, &self.target) {
            Ok(Some(id)) => id,
            Ok(None) => {
                return Err(ResolveError::NotFound {
                    id: id_or_prefix.to_string(),
                    tried_hosts: vec!["opencode".to_string()],
                });
            }
            Err(amb) => {
                return Err(ResolveError::Ambiguous {
                    prefix: amb.prefix,
                    matches: amb.matches,
                });
            }
        };

        let Some(conn) = open_db_target(&self.target) else {
            return Err(ResolveError::NotFound {
                id: id_or_prefix.to_string(),
                tried_hosts: vec!["opencode".to_string()],
            });
        };

        let sql =
            format!("SELECT {SESSION_META_COLS} FROM session_v2 WHERE id = ?1");
        let mut meta = conn
            .query_row(&sql, rusqlite::params![id], session_meta_from_row)
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => {
                    ResolveError::NotFound {
                        id: id_or_prefix.to_string(),
                        tried_hosts: vec!["opencode".to_string()],
                    }
                }
                other => ResolveError::Io(io_other(other)),
            })?;

        if let Ok((model, agent)) = query_first_assistant_meta(&conn, &meta.id)
        {
            if model.is_some() {
                meta.model = model;
            }
            if agent.is_some() {
                meta.agent = agent;
            }
        }

        let events =
            query_session_events(&conn, &meta.id).map_err(ResolveError::Io)?;
        Ok(Session { meta, events })
    }

    fn search(&self, query: &str) -> io::Result<Vec<SessionMeta>> {
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let Some(conn) = open_db_target(&self.target) else {
            return Ok(Vec::new());
        };
        let pattern = format!("%{query}%");
        let sql = format!(
            "SELECT {SESSION_META_COLS} \
             FROM session_v2 \
             WHERE title LIKE ?1 \
                OR EXISTS ( \
                    SELECT 1 FROM session_message m \
                    WHERE m.session_id = session_v2.id \
                      AND json_valid(m.data) \
                      AND json_extract(m.data, '$.text') LIKE ?1 \
                ) \
                OR EXISTS ( \
                    SELECT 1 FROM session_part p \
                    WHERE p.session_id = session_v2.id \
                      AND json_valid(p.data) \
                      AND (json_extract(p.data, '$.text') LIKE ?1 \
                           OR (json_type(p.data, '$.state.error') = 'text' \
                               AND json_extract(p.data, '$.state.error') LIKE ?1) \
                           OR json_extract(p.data, '$.state.error.message') LIKE ?1 \
                           OR (json_type(p.data, '$.state.content') = 'array' \
                               AND EXISTS ( \
                                   SELECT 1 FROM json_each(p.data, '$.state.content') c \
                                   WHERE json_extract(c.value, '$.text') LIKE ?1 \
                               ))) \
                )"
        );
        let mut stmt = conn.prepare(&sql).map_err(io_other)?;
        let rows = stmt
            .query_map(rusqlite::params![pattern], session_meta_from_row)
            .map_err(io_other)?;
        let mut metas: Vec<SessionMeta> =
            rows.collect::<rusqlite::Result<Vec<_>>>().map_err(io_other)?;
        sort_metas(&mut metas);
        Ok(metas)
    }

    fn find_events(
        &self,
        ids: &[String],
        max_sessions: usize,
    ) -> io::Result<Vec<(SessionMeta, Vec<SessionEvent>)>> {
        if ids.is_empty() || max_sessions == 0 {
            return Ok(Vec::new());
        }
        let Some(conn) = open_db_target(&self.target) else {
            return Ok(Vec::new());
        };
        let limit = i64::try_from(max_sessions).unwrap_or(i64::MAX);

        let mut params: Vec<Box<dyn rusqlite::types::ToSql>> =
            vec![Box::new(limit)];
        let mut conds: Vec<String> = Vec::new();
        for id in ids {
            conds.push(
                "(substr(m.id, 1, length(?)) = ? \
                  OR EXISTS (SELECT 1 FROM session_part p \
                             WHERE p.message_id = m.id \
                               AND (substr(p.call_id, 1, length(?)) = ? \
                                    OR (json_valid(p.data) \
                                        AND substr(json_extract(p.data, '$.id'), 1, length(?)) = ?))))"
                    .to_string(),
            );
            for _ in 0..6 {
                params.push(Box::new(id.clone()));
            }
        }
        let sql = format!(
            "SELECT m.session_id \
             FROM session_message m \
             WHERE m.session_id IN (SELECT id FROM session_v2 \
                                    ORDER BY time_updated DESC LIMIT ?1) \
               AND ({}) \
             ORDER BY m.time_created ASC, m.seq ASC, m.id ASC",
            conds.join(" OR ")
        );
        let param_refs: Vec<&dyn rusqlite::types::ToSql> =
            params.iter().map(std::convert::AsRef::as_ref).collect();
        let mut stmt = conn.prepare(&sql).map_err(io_other)?;
        let rows = stmt
            .query_map(param_refs.as_slice(), |row| row.get::<_, String>(0))
            .map_err(io_other)?;

        let mut sids: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for sid in rows.flatten() {
            if seen.insert(sid.clone()) {
                sids.push(sid);
            }
        }

        let meta_sql =
            format!("SELECT {SESSION_META_COLS} FROM session_v2 WHERE id = ?1");
        let mut out = Vec::new();
        for sid in &sids {
            let meta = conn
                .query_row(
                    &meta_sql,
                    rusqlite::params![sid],
                    session_meta_from_row,
                )
                .map_err(io_other)?;
            let mut events = query_session_events(&conn, sid)?;
            events.retain(|ev| event_matches_any_prefix(ev, ids));
            if !events.is_empty() {
                out.push((meta, events));
            }
        }
        Ok(out)
    }

    fn host_events(&self, session_id: &str) -> Option<Vec<HostEvent>> {
        let sid = match resolve_session_id(session_id, &self.target) {
            Ok(Some(id)) => id,
            _ => session_id.to_string(),
        };
        let content = std::fs::read_to_string(self.log_path()).ok()?;
        let mut events = Vec::new();
        for line in content.lines() {
            let Some(entry) = parse_opencode_line(line) else {
                continue;
            };
            let matched = entry
                .get("sessionID")
                .filter(|s| !s.is_empty())
                .map(String::as_str);
            if matched != Some(sid.as_str()) {
                continue;
            }
            let classified = classify_opencode(&entry);
            events.push(host_event_from_classified(&classified, &entry));
        }
        Some(events)
    }
}

// ── opencode.log parsing ──────────────────────────────────────────────────────

/// Parse a single opencode `key=value` log line into a map.
///
/// Uses `shlex` to split tokens; `.`-separated keys are normalized to
/// underscores (`event.type` → `event_type`), and surrounding double
/// quotes are stripped. Returns `None` for empty or unparseable lines.
#[must_use]
fn parse_opencode_line(line: &str) -> Option<HashMap<String, String>> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let tokens = shlex::split(trimmed)?;
    let mut entry: HashMap<String, String> = HashMap::new();

    for token in &tokens {
        if let Some(pos) = token.find('=') {
            let key = &token[..pos];
            let mut value = token[pos + 1..].to_string();

            // Strip surrounding double quotes if present.
            if value.len() >= 2
                && value.starts_with('"')
                && value.ends_with('"')
            {
                let new_len = value.len() - 1;
                value = value[1..new_len].to_string();
            }

            // Normalize key names (event.type -> event_type).
            let key = key.replace('.', "_");
            entry.insert(key, value);
        }
    }

    if entry.is_empty() { None } else { Some(entry) }
}

/// Build a fallback hook event for unrecognized opencode messages.
#[must_use]
fn classify_opencode_fallback(
    entry: &HashMap<String, String>,
    timestamp: &str,
    msg: &str,
) -> Value {
    let summary = if msg.is_empty() {
        "opencode event".to_string()
    } else {
        format!("opencode: {msg}")
    };

    // Build detail from the entire entry.
    let mut detail = Map::new();
    for (k, v) in entry {
        detail.insert(k.clone(), Value::String(v.clone()));
    }

    let mut ev = Map::new();
    ev.insert("timestamp".to_string(), Value::String(timestamp.to_string()));
    ev.insert("source".to_string(), Value::String("opencode".to_string()));
    ev.insert("type".to_string(), Value::String("hook".to_string()));
    ev.insert("icon".to_string(), Value::String("◈".to_string()));
    ev.insert("summary".to_string(), Value::String(summary));
    ev.insert("detail".to_string(), Value::Object(detail));
    Value::Object(ev)
}

/// Read the log entry `message` text.
fn entry_message(entry: &HashMap<String, String>) -> &str {
    entry.get("message").map_or("", String::as_str)
}

/// Build an event for `message=event` (`event.type=<type>`).
#[must_use]
fn classify_opencode_event(
    entry: &HashMap<String, String>,
    timestamp: &str,
) -> Value {
    let event_type = entry.get("event_type").map_or("", String::as_str);
    let (ev_type, icon) = if event_type.starts_with("session.") {
        ("session", "◆")
    } else {
        ("hook", "◈")
    };
    let summary = if event_type.is_empty() {
        "Event".to_string()
    } else {
        format!("Event {event_type}")
    };

    let mut detail = Map::new();
    detail.insert(
        "event_type".to_string(),
        Value::String(event_type.to_string()),
    );
    for (src_key, dst_key) in
        [("event_id", "event_id"), ("role", "role"), ("event_data", "data")]
    {
        if let Some(val) = entry.get(src_key).filter(|s| !s.is_empty()) {
            detail.insert(dst_key.to_string(), Value::String(val.clone()));
        }
    }
    if let Some(sid) = entry
        .get("sessionID")
        .or_else(|| entry.get("event_data_sessionID"))
        .filter(|s| !s.is_empty())
    {
        detail.insert("session_id".to_string(), Value::String(sid.clone()));
    }

    let mut ev = Map::new();
    ev.insert("timestamp".to_string(), Value::String(timestamp.to_string()));
    ev.insert("source".to_string(), Value::String("opencode".to_string()));
    ev.insert("type".to_string(), Value::String(ev_type.to_string()));
    ev.insert("icon".to_string(), Value::String(icon.to_string()));
    ev.insert("summary".to_string(), Value::String(summary));
    ev.insert("detail".to_string(), Value::Object(detail));
    Value::Object(ev)
}

/// Convert a parsed opencode log entry to a unified event value.
///
/// Match on `entry["message"]`:
/// - `"event"` → V2 bus event (`event_type`)
/// - fallback → hook event
#[must_use]
fn classify_opencode(entry: &HashMap<String, String>) -> Value {
    let msg = entry_message(entry);
    let timestamp = normalize_timestamp(
        entry.get("timestamp").map_or("", std::string::String::as_str),
    );

    match msg {
        "event" => classify_opencode_event(entry, &timestamp),
        _ => classify_opencode_fallback(entry, &timestamp, msg),
    }
}

/// Convert a classified opencode event into a [`HostEvent`].
///
/// The kind is `entry["message"]`; the data payload keeps the classified
/// event's native fields (source, type, icon, summary, detail, timestamp).
fn host_event_from_classified(
    ev: &Value,
    entry: &HashMap<String, String>,
) -> HostEvent {
    HostEvent {
        timestamp: ev
            .get("timestamp")
            .and_then(Value::as_str)
            .map_or(0, iso_to_epoch_ms),
        kind: entry_message(entry).to_string(),
        summary: ev
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        data: ev.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::{
        PartRow, SessionRow, create_common_tables, insert_message, insert_part,
        insert_session,
    };
    use crate::test_support::{self, TestResult};
    use std::fs;

    /// Create a temporary directory holding an `opencode.db` with
    /// `session_v2`/`session_message`/`session_part` fixtures for `ses-001`
    /// and its child `ses-002`. Returns the dir path; the caller removes it
    /// after the test.
    fn create_test_db() -> Result<String, Box<dyn std::error::Error>> {
        let dir = test_support::temp_dir("zutil-opencode-test")?;

        let conn = Connection::open(dir.join("opencode.db"))?;
        create_common_tables(&conn)?;
        insert_sessions(&conn)?;
        insert_events(&conn)?;
        conn.close().map_err(|(_, err)| err)?;
        Ok(dir.to_string_lossy().to_string())
    }

    fn insert_sessions(conn: &Connection) -> rusqlite::Result<()> {
        insert_session(
            conn,
            &SessionRow {
                id: "ses-001",
                parent_id: None,
                title: "refactor parser",
                slug: "refactor-parser",
                agent: "",
                directory: "/app",
                model: "",
                time_created: 1_715_000_000_000,
                time_updated: 1_715_000_080_000,
                cost: 0.005,
                tokens_input: 100,
                tokens_output: 50,
                tokens_reasoning: 5,
                tokens_cache_read: 30,
                tokens_cache_write: 40,
            },
        )?;
        insert_session(
            conn,
            &SessionRow {
                id: "ses-002",
                parent_id: Some("ses-001"),
                title: "child run",
                slug: "child-run",
                agent: "",
                directory: "/app",
                model: "",
                time_created: 1_715_000_400_000,
                time_updated: 1_715_000_450_000,
                cost: 0.0,
                tokens_input: 0,
                tokens_output: 0,
                tokens_reasoning: 0,
                tokens_cache_read: 0,
                tokens_cache_write: 0,
            },
        )
    }

    /// One session's V2 message+part fixture covering user text, tool with
    /// ran/completed, reasoning, assistant tokens/cost/finish, error tool.
    fn insert_events(conn: &Connection) -> rusqlite::Result<()> {
        insert_message(
            conn,
            "msg-001",
            "ses-001",
            "user",
            1,
            1_715_000_010_000,
            r#"{"time":{"created":1715000010000},"text":"refactor the parser module","files":[],"agents":[]}"#,
        )?;

        insert_message(
            conn,
            "msg-002",
            "ses-001",
            "assistant",
            2,
            1_715_000_020_000,
            concat!(
                r#"{"agent":"beaver","model":{"id":"gpt-4"},"#,
                r#""time":{"created":1715000020000,"completed":1715000090000},"#,
                r#""content":[],"finish":"completed","cost":0.005,"#,
                r#""tokens":{"input":100,"output":50,"cache":{"read":30,"write":40},"reasoning":5}}"#,
            ),
        )?;
        insert_part(
            conn,
            &PartRow {
                message_id: "msg-002",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "tool",
                call_id: Some("part-002"),
                time_created: 1_715_000_021_000,
                time_updated: 1_715_000_025_000,
                data: concat!(
                    r#"{"type":"tool","id":"part-002","name":"read","#,
                    r#""state":{"status":"completed","input":{"filePath":"src/parser.rs"},"#,
                    r#""content":[{"type":"text","text":"src/parser.rs\n"}]},"#,
                    r#""time":{"created":1715000021000,"completed":1715000025000}}"#,
                ),
            },
        )?;
        insert_part(
            conn,
            &PartRow {
                message_id: "msg-002",
                session_id: "ses-001",
                ordinal: 1,
                part_type: "reasoning",
                call_id: None,
                time_created: 1_715_000_021_500,
                time_updated: 1_715_000_021_500,
                data: r#"{"type":"reasoning","id":"part-005","text":"let me think about the parser"}"#,
            },
        )?;

        insert_message(
            conn,
            "msg-003",
            "ses-001",
            "assistant",
            3,
            1_715_000_050_000,
            r#"{"agent":"beaver","content":[]}"#,
        )?;
        insert_part(
            conn,
            &PartRow {
                message_id: "msg-003",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "tool",
                call_id: Some("part-004"),
                time_created: 1_715_000_051_000,
                time_updated: 1_715_000_052_000,
                data: concat!(
                    r#"{"type":"tool","id":"part-004","name":"bash","#,
                    r#""state":{"status":"error","input":{"command":"rm -rf /"},"#,
                    r#""error":{"type":"tool.execution","message":"permission denied"}},"#,
                    r#""time":{"created":1715000051000,"completed":1715000052000}}"#,
                ),
            },
        )?;
        Ok(())
    }

    /// The events `open` must produce for [`insert_events`].
    fn expected_events() -> Vec<SessionEvent> {
        vec![
            SessionEvent::Message {
                id: Some("msg-001".to_string()),
                role: "user".to_string(),
                text: "refactor the parser module".to_string(),
                timestamp: 1_715_000_010_000,
            },
            SessionEvent::ToolUse {
                id: Some("part-002".to_string()),
                name: "read".to_string(),
                input: serde_json::json!({"filePath": "src/parser.rs"}),
                timestamp: 1_715_000_021_000,
            },
            SessionEvent::ToolResult {
                id: Some("part-002".to_string()),
                name: "read".to_string(),
                output: "src/parser.rs\n".to_string(),
                is_error: false,
                timestamp: 1_715_000_025_000,
            },
            SessionEvent::Reasoning {
                text: "let me think about the parser".to_string(),
                timestamp: 1_715_000_021_500,
                id: Some("part-005".to_string()),
            },
            SessionEvent::Usage {
                input: 100,
                output: 50,
                cache_read: 30,
                cache_write: 40,
                cost: Some(0.005),
                timestamp: 1_715_000_090_000,
                reasoning: 5,
                reason: Some("completed".to_string()),
                message_id: Some("msg-002".to_string()),
                duration_ms: Some(70_000),
                model: Some("gpt-4".to_string()),
            },
            SessionEvent::ToolUse {
                id: Some("part-004".to_string()),
                name: "bash".to_string(),
                input: serde_json::json!({"command": "rm -rf /"}),
                timestamp: 1_715_000_051_000,
            },
            SessionEvent::ToolResult {
                id: Some("part-004".to_string()),
                name: "bash".to_string(),
                output: "permission denied".to_string(),
                is_error: true,
                timestamp: 1_715_000_052_000,
            },
        ]
    }

    #[test]
    fn test_list_includes_children() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        let metas = provider.list()?;
        assert_eq!(metas.len(), 2, "root and child session");

        let child =
            metas.iter().find(|m| m.id == "ses-002").ok_or("child present")?;
        assert_eq!(child.parent_id.as_deref(), Some("ses-001"));
        assert_eq!(child.label.as_deref(), Some("child run"));
        assert_eq!(child.cwd, "/app");
        assert_eq!(child.started_at, 1_715_000_400_000);
        assert_eq!(child.updated_at, Some(1_715_000_450_000));

        let root =
            metas.iter().find(|m| m.id == "ses-001").ok_or("root present")?;
        assert_eq!(root.parent_id, None);
        assert_eq!(root.started_at, 1_715_000_000_000);
        assert_eq!(root.updated_at, Some(1_715_000_080_000));

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_open_translates_message_tool_usage() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        let session = provider.open("ses-001")?;
        assert_eq!(session.meta.id, "ses-001");
        assert_eq!(session.meta.label.as_deref(), Some("refactor parser"));
        assert_eq!(session.meta.updated_at, Some(1_715_000_080_000));
        assert_eq!(
            session.meta.model.as_deref(),
            Some("gpt-4"),
            "model comes from the first assistant message"
        );
        assert_eq!(
            session.meta.agent.as_deref(),
            Some("beaver"),
            "agent comes from the message data"
        );
        assert_eq!(session.events, expected_events());

        // Pin the provider mapping: reason/reasoning come from the
        // step-finish fixture part, duration from the message time fields.
        let usages: Vec<&SessionEvent> = session
            .events
            .iter()
            .filter(|e| matches!(e, SessionEvent::Usage { .. }))
            .collect();
        match usages[0] {
            SessionEvent::Usage {
                reasoning,
                reason,
                message_id,
                duration_ms,
                model,
                ..
            } => {
                assert_eq!(*reasoning, 5, "step-finish tokens.reasoning");
                assert_eq!(reason.as_deref(), Some("completed"));
                assert_eq!(message_id.as_deref(), Some("msg-002"));
                assert_eq!(*duration_ms, Some(70_000), "message time diff");
                assert_eq!(
                    model.as_deref(),
                    Some("gpt-4"),
                    "message data model"
                );
            }
            other => {
                return Err(format!("expected usage, got {other:?}").into());
            }
        }
        assert_eq!(
            session.events[3],
            SessionEvent::Reasoning {
                text: "let me think about the parser".to_string(),
                timestamp: 1_715_000_021_500,
                id: Some("part-005".to_string()),
            },
            "reasoning part maps to Reasoning"
        );

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_open_child_session_has_empty_events() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        let session = provider.open("ses-002")?;
        assert_eq!(session.meta.parent_id.as_deref(), Some("ses-001"));
        assert_eq!(session.events, [] as [SessionEvent; 0]);

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_open_prefix_resolution_and_errors() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        // Unique prefix resolves to the full session.
        let session = provider.open("ses-002")?;
        assert_eq!(session.meta.id, "ses-002");

        // Shared prefix is ambiguous.
        let err = provider.open("ses-00").err().ok_or("must be ambiguous")?;
        match err {
            ResolveError::Ambiguous { prefix, matches } => {
                assert_eq!(prefix, "ses-00");
                assert!(matches.iter().any(|m| m == "ses-001"), "{matches:?}");
                assert!(matches.iter().any(|m| m == "ses-002"), "{matches:?}");
            }
            other => {
                return Err(format!("expected Ambiguous, got {other:?}").into());
            }
        }

        // Unknown ids and empty input are not found.
        for id in ["zzz-no-such", ""] {
            let err = provider.open(id).err().ok_or("must be not found")?;
            assert!(matches!(err, ResolveError::NotFound { .. }), "id {id:?}");
        }

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_search_title_and_content() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        // Title hit and message-text hit, case-insensitive.
        for query in ["parser", "PARSER", "refactor the parser"] {
            let hits = provider.search(query)?;
            assert_eq!(hits.len(), 1, "query {query:?} must hit");
            assert_eq!(hits[0].id, "ses-001");
            assert_eq!(hits[0].updated_at, Some(1_715_000_080_000));
        }
        // Tool-result output hit.
        let hits = provider.search("permission denied")?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "ses-001");
        // Misses: no such term, and JSON keys are not searched.
        for query in ["zzz-nowhere", "filePath", "state", "tool"] {
            let hits = provider.search(query)?;
            assert!(hits.is_empty(), "query {query:?} must miss, got {hits:?}");
        }
        // Empty query never matches everything.
        assert_eq!(provider.search("")?, [] as [SessionMeta; 0]);

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_list_missing_db_is_empty() -> TestResult {
        let dir = test_support::temp_dir("zutil-opencode-empty")?;

        let provider =
            OpenCodeSessionProvider::with_data_dir(dir.to_string_lossy());
        assert_eq!(provider.list()?, [] as [SessionMeta; 0]);
        assert_eq!(provider.search("x")?, [] as [SessionMeta; 0]);

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    /// Write a temp `log/opencode.log` fixture under `dir` with 2.5.1 lines for
    /// two sessions.
    fn write_log_fixture(
        dir: &std::path::Path,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let log_dir = dir.join("log");
        fs::create_dir_all(&log_dir)?;
        let content = concat!(
            "timestamp=2025-01-09T12:34:56Z level=INFO run=r1 message=event event.id=evt_1 event.type=session.created sessionID=ses-001 role=server\n",
            "timestamp=2025-01-09T12:35:00Z level=INFO run=r1 message=event event.id=evt_2 event.type=provider.updated sessionID=ses-001 role=server\n",
            "timestamp=2025-01-09T12:35:10Z level=INFO run=r1 message=event event.id=evt_3 event.type=session.updated sessionID=ses-999 role=server\n",
            "timestamp=2025-01-09T12:36:00Z level=INFO run=r1 message=unreverting sessionID=ses-001\n",
            "timestamp=2025-01-09T12:36:10Z level=INFO run=r1 message=event event.id=evt_legacy event.type=session.updated session_id=ses-001\n",
            "timestamp=2025-01-09T12:36:20Z level=INFO run=r1 message=created id=ses-001 slug=legacy\n",
        );
        fs::write(log_dir.join("opencode.log"), content)?;
        Ok(())
    }

    #[test]
    fn test_host_events_parses_and_filters_by_session() -> TestResult {
        let dir = test_support::temp_dir("zutil-opencode-log")?;
        write_log_fixture(&dir)?;
        let provider =
            OpenCodeSessionProvider::with_data_dir(dir.to_string_lossy());

        let events = provider.host_events("ses-001").ok_or("events")?;
        assert_eq!(events.len(), 3, "two event lines and one fallback");
        assert_eq!(events[0].kind, "event");
        assert_eq!(
            events[0].timestamp,
            crate::iso_to_epoch_ms("2025-01-09T12:34:56Z")
        );
        assert_eq!(events[0].summary, "Event session.created");
        assert_eq!(events[0].data["type"], "session");
        assert_eq!(events[0].data["detail"]["event_type"], "session.created");
        assert_eq!(events[0].data["detail"]["session_id"], "ses-001");

        assert_eq!(events[1].kind, "event");
        assert_eq!(events[1].summary, "Event provider.updated");
        assert_eq!(events[1].data["type"], "hook");

        assert_eq!(events[2].kind, "unreverting");
        assert_eq!(events[2].summary, "opencode: unreverting");
        assert_eq!(events[2].data["type"], "hook");

        // The other session's line is filtered out.
        let other = provider.host_events("ses-999").ok_or("events")?;
        assert_eq!(other.len(), 1);
        assert_eq!(other[0].kind, "event");

        // Log exists but no line matches this id.
        assert_eq!(
            provider.host_events("ses-000").ok_or("events")?,
            [] as [HostEvent; 0]
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_host_events_missing_log_is_none() -> TestResult {
        let dir = test_support::temp_dir("zutil-opencode-nolog")?;

        let provider =
            OpenCodeSessionProvider::with_data_dir(dir.to_string_lossy());
        assert!(provider.host_events("ses-001").is_none());

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_parse_opencode_line_dot_normalization() -> TestResult {
        let entry = parse_opencode_line(
            "event.type=session.updated event.data.sessionID=ses-001 message=event",
        )
        .ok_or("parse")?;
        assert_eq!(
            entry.get("event_type").map(String::as_str),
            Some("session.updated")
        );
        assert_eq!(
            entry.get("event_data_sessionID").map(String::as_str),
            Some("ses-001")
        );
        assert_eq!(entry.get("message"), Some(&"event".to_string()));
        Ok(())
    }

    #[test]
    fn test_with_db_path_binds_explicit_file_only() -> TestResult {
        // Two databases with different session ids; an explicit-path
        // provider must see only its own file, never the sibling.
        let dir = test_support::temp_dir("zutil-opencode-dbpath")?;
        let first = dir.join("first.db");
        let second = dir.join("second.db");
        for (path, id) in [(&first, "ses-first"), (&second, "ses-second")] {
            let conn = Connection::open(path)?;
            create_common_tables(&conn)?;
            conn.execute(
                "INSERT INTO session_v2 (id, project_id, slug, directory, \
                 version, time_created, time_updated) \
                 VALUES (?1, 'proj', 'slug', '/app', '2.4.1', 0, 0)",
                rusqlite::params![id],
            )?;
            conn.close().map_err(|(_, err)| err)?;
        }

        let provider = OpenCodeSessionProvider::with_db_path(
            first.to_string_lossy().to_string(),
        );
        let metas = provider.list()?;
        assert_eq!(metas.len(), 1, "only the explicit db contributes");
        assert_eq!(metas[0].id, "ses-first");
        assert!(provider.open("ses-second").is_err());

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_find_events_matches_message_and_tool_prefixes() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        // A missing DB behaves like an empty scan, not an error.
        let none =
            OpenCodeSessionProvider::with_data_dir(db_path.clone() + "-nope");
        assert_eq!(
            none.find_events(&["msg-001".into()], 10)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );

        let hits =
            provider.find_events(&["msg-001".into(), "part-002".into()], 10)?;
        assert_eq!(hits.len(), 1, "only ses-001 matches");
        let (meta, events) = &hits[0];
        assert_eq!(meta.id, "ses-001");
        assert_eq!(meta.label.as_deref(), Some("refactor parser"));
        assert_eq!(
            *events,
            vec![
                SessionEvent::Message {
                    id: Some("msg-001".to_string()),
                    role: "user".to_string(),
                    text: "refactor the parser module".to_string(),
                    timestamp: 1_715_000_010_000,
                },
                SessionEvent::ToolUse {
                    id: Some("part-002".to_string()),
                    name: "read".to_string(),
                    input: serde_json::json!({"filePath": "src/parser.rs"}),
                    timestamp: 1_715_000_021_000,
                },
                SessionEvent::ToolResult {
                    id: Some("part-002".to_string()),
                    name: "read".to_string(),
                    output: "src/parser.rs\n".to_string(),
                    is_error: false,
                    timestamp: 1_715_000_025_000,
                },
            ]
        );

        // Matching a message with only Usage (no id) contributes nothing:
        // msg-004 has only tokens, no parts.
        let conn = Connection::open(
            std::path::Path::new(&db_path).join("opencode.db"),
        )?;
        insert_message(
            &conn,
            "msg-usage-only",
            "ses-001",
            "assistant",
            4,
            1_715_000_060_000,
            r#"{"content":[],"tokens":{"input":1,"output":1}}"#,
        )?;
        conn.close().map_err(|(_, err)| err)?;
        assert_eq!(
            provider.find_events(&["msg-usage-only".into()], 10)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );

        // Empty ids and a zero scan both short-circuit.
        assert_eq!(
            provider.find_events(&[], 10)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );
        assert_eq!(
            provider.find_events(&["msg-001".into()], 0)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_find_events_scopes_to_recent_sessions() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        // ses-002 is the newest session (later time_updated) and has no
        // messages; a scan of 1 session must miss ses-001's match.
        assert!(
            provider.find_events(&["msg-001".into()], 1)?.is_empty(),
            "scan of 1 covers only the newest (empty) session"
        );

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_num_to_i64_rounds_fractions() {
        // Fractional token counts (some schemas report reals like 3425.5)
        // must round to the nearest integer instead of silently becoming 0.
        assert_eq!(num_to_i64(&serde_json::json!(3425.5)), 3426);
        assert_eq!(num_to_i64(&serde_json::json!(3424.5)), 3425);
        assert_eq!(num_to_i64(&serde_json::json!(-3425.5)), -3426);
        // Integral values and reals with no fractional part pass through.
        assert_eq!(num_to_i64(&serde_json::json!(100)), 100);
        assert_eq!(num_to_i64(&serde_json::json!(100.0)), 100);
        // Small fractions round to 0 / 1 like `f64::round`.
        assert_eq!(num_to_i64(&serde_json::json!(0.4)), 0);
        assert_eq!(num_to_i64(&serde_json::json!(0.6)), 1);
        // Non-numeric values degrade to zero.
        assert_eq!(num_to_i64(&serde_json::json!("nope")), 0);
    }

    #[test]
    fn test_message_model_v2() {
        // Structured `model` object → "providerID/id".
        let obj = serde_json::json!({
            "model": {"providerID": "openai", "id": "gpt-4"},
        });
        assert_eq!(message_model(&obj).as_deref(), Some("openai/gpt-4"));
        // Structured object without providerID → bare id.
        let no_prov = serde_json::json!({
            "model": {"id": "gpt-4"},
        });
        assert_eq!(message_model(&no_prov).as_deref(), Some("gpt-4"));
        // No model recorded at all.
        assert_eq!(message_model(&serde_json::json!({"text": "hi"})), None);
        // A partial structured object with no model id.
        let partial = serde_json::json!({"model": {"providerID": "openai"}});
        assert_eq!(message_model(&partial), None);
    }

    #[test]
    fn test_query_first_assistant_meta_picks_first_assistant() -> TestResult {
        let db_path = create_test_db()?;
        let provider = OpenCodeSessionProvider::with_data_dir(db_path.clone());

        // ses-001's first assistant message is msg-002 (`modelID: gpt-4`,
        // `agent: beaver`); the earlier msg-001 is a user message and must
        // be skipped.
        let session = provider.open("ses-001")?;
        assert_eq!(session.meta.model.as_deref(), Some("gpt-4"));
        assert_eq!(session.meta.agent.as_deref(), Some("beaver"));

        // ses-002 has no messages: both stay unset.
        let session = provider.open("ses-002")?;
        assert_eq!(session.meta.model, None);
        assert_eq!(session.meta.agent, None);

        let _ = fs::remove_dir_all(&db_path);
        Ok(())
    }

    #[test]
    fn test_host_events_default_kept_for_pi() -> TestResult {
        // The trait default still returns `None`; this just pins the
        // `Option<Vec<HostEvent>>` signature compiles for both hosts.
        let provider = crate::session::PiSessionProvider::with_data_dir(
            test_support::temp_dir("zutil-pi-default-events")?
                .to_string_lossy(),
        );
        assert!(provider.host_events("ses-001").is_none());
        Ok(())
    }

    fn seed_v2_mixed_parts_db(
        dir: &std::path::Path,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let conn = Connection::open(dir.join("opencode.db"))?;
        create_common_tables(&conn)?;
        insert_session(
            &conn,
            &SessionRow {
                id: "ses_v2_001",
                parent_id: None,
                title: "v2 session",
                slug: "v2-session",
                agent: "dolphin",
                directory: "/repo",
                model: r#"{"id":"k3.1-pro","providerID":"MoonShot"}"#,
                time_created: 1_790_000_000_000,
                time_updated: 1_790_000_050_000,
                cost: 0.01,
                tokens_input: 100,
                tokens_output: 50,
                tokens_reasoning: 20,
                tokens_cache_read: 10,
                tokens_cache_write: 5,
            },
        )?;
        seed_v2_messages(&conn)?;
        conn.close().map_err(|(_, err)| err)?;
        Ok(())
    }

    fn seed_v2_messages(conn: &Connection) -> rusqlite::Result<()> {
        for (id, mtype, seq, ts, data) in [
            (
                "msg_u1",
                "user",
                1,
                1_790_000_001_000_i64,
                r#"{"time":{"created":1790000001000},"text":"check v2","files":[],"agents":[]}"#,
            ),
            (
                "msg_sys1",
                "system",
                2,
                1_790_000_002_000,
                r#"{"time":{"created":1790000002000},"text":"tools renamed"}"#,
            ),
            (
                "msg_syn1",
                "synthetic",
                3,
                1_790_000_003_000,
                r#"{"time":{"created":1790000003000},"text":"file context"}"#,
            ),
        ] {
            insert_message(conn, id, "ses_v2_001", mtype, seq, ts, data)?;
        }
        insert_message(
            conn,
            "msg_a1",
            "ses_v2_001",
            "assistant",
            4,
            1_790_000_010_000,
            concat!(
                r#"{"time":{"created":1790000010000,"completed":1790000015000},"#,
                r#""agent":"dolphin","model":{"id":"k3.1-pro","providerID":"MoonShot"},"#,
                r#""content":[],"finish":"tool-calls","cost":0.004,"#,
                r#""tokens":{"input":60,"output":30,"reasoning":10,"cache":{"read":10,"write":0}}}"#,
            ),
        )?;
        insert_part(
            conn,
            &PartRow {
                message_id: "msg_a1",
                session_id: "ses_v2_001",
                ordinal: 0,
                part_type: "reasoning",
                call_id: None,
                time_created: 1_790_000_010_500,
                time_updated: 1_790_000_011_000,
                data: r#"{"type":"reasoning","text":"thinking v2","time":{"created":1790000010500,"completed":1790000011000}}"#,
            },
        )?;
        insert_part(
            conn,
            &PartRow {
                message_id: "msg_a1",
                session_id: "ses_v2_001",
                ordinal: 1,
                part_type: "tool",
                call_id: Some("tool_v2_1"),
                time_created: 1_790_000_011_000,
                time_updated: 1_790_000_014_000,
                data: concat!(
                    r#"{"type":"tool","id":"tool_v2_1","name":"execute","#,
                    r#""state":{"status":"completed","input":{"code":"ls"},"#,
                    r#""content":[{"type":"text","text":"fileA"},{"type":"text","text":"fileB"}]},"#,
                    r#""time":{"created":1790000011000,"ran":1790000011500,"completed":1790000014000}}"#,
                ),
            },
        )?;
        seed_v2_assistant_a2(conn)?;
        insert_message(
            conn,
            "msg_idle1",
            "ses_v2_001",
            "idle",
            6,
            1_790_000_026_000,
            r#"{"time":{"created":1790000026000},"outcome":"succeeded"}"#,
        )
    }

    fn seed_v2_assistant_a2(conn: &Connection) -> rusqlite::Result<()> {
        insert_message(
            conn,
            "msg_a2",
            "ses_v2_001",
            "assistant",
            5,
            1_790_000_020_000,
            concat!(
                r#"{"time":{"created":1790000020000,"completed":1790000025000},"#,
                r#""agent":"dolphin","model":{"id":"k3.1-pro","providerID":"MoonShot"},"#,
                r#""content":[],"finish":"stop","cost":0.006,"#,
                r#""tokens":{"input":40,"output":20,"reasoning":10,"cache":{"read":0,"write":5}}}"#,
            ),
        )?;
        insert_part(
            conn,
            &PartRow {
                message_id: "msg_a2",
                session_id: "ses_v2_001",
                ordinal: 0,
                part_type: "text",
                call_id: None,
                time_created: 1_790_000_020_000,
                time_updated: 1_790_000_020_000,
                data: r#"{"type":"text","text":"part reply","time":{"created":1790000020000}}"#,
            },
        )?;
        insert_part(
            conn,
            &PartRow {
                message_id: "msg_a2",
                session_id: "ses_v2_001",
                ordinal: 1,
                part_type: "tool",
                call_id: Some("tool_v2_2"),
                time_created: 1_790_000_021_000,
                time_updated: 1_790_000_024_000,
                data: concat!(
                    r#"{"type":"tool","id":"tool_v2_2","name":"webfetch","#,
                    r#""state":{"status":"error","input":{"url":"https://x"},"error":{"type":"tool.execution","message":"Request timed out"}},"#,
                    r#""time":{"created":1790000021000,"completed":1790000024000}}"#,
                ),
            },
        )
    }

    #[test]
    fn test_v2_open_reads_session_part_events() -> TestResult {
        let dir = test_support::temp_dir("zutil-opencode-v2")?;
        seed_v2_mixed_parts_db(&dir)?;

        let provider = OpenCodeSessionProvider::with_data_dir(
            dir.to_string_lossy().to_string(),
        );
        let session = provider.open("ses_v2_001")?;
        assert_eq!(session.meta.model.as_deref(), Some("MoonShot/k3.1-pro"));
        assert_eq!(session.meta.agent.as_deref(), Some("dolphin"));
        assert_eq!(
            session.events,
            vec![
                SessionEvent::Message {
                    id: Some("msg_u1".to_string()),
                    role: "user".to_string(),
                    text: "check v2".to_string(),
                    timestamp: 1_790_000_001_000,
                },
                SessionEvent::Message {
                    id: Some("msg_sys1".to_string()),
                    role: "system".to_string(),
                    text: "tools renamed".to_string(),
                    timestamp: 1_790_000_002_000,
                },
                SessionEvent::Message {
                    id: Some("msg_syn1".to_string()),
                    role: "synthetic".to_string(),
                    text: "file context".to_string(),
                    timestamp: 1_790_000_003_000,
                },
                SessionEvent::Reasoning {
                    text: "thinking v2".to_string(),
                    timestamp: 1_790_000_010_500,
                    id: Some("msg_a1-part-0".to_string()),
                },
                SessionEvent::ToolUse {
                    id: Some("tool_v2_1".to_string()),
                    name: "execute".to_string(),
                    input: serde_json::json!({"code": "ls"}),
                    timestamp: 1_790_000_011_500,
                },
                SessionEvent::ToolResult {
                    id: Some("tool_v2_1".to_string()),
                    name: "execute".to_string(),
                    output: "fileA\nfileB".to_string(),
                    is_error: false,
                    timestamp: 1_790_000_014_000,
                },
                SessionEvent::Usage {
                    input: 60,
                    output: 30,
                    cache_read: 10,
                    cache_write: 0,
                    cost: Some(0.004),
                    timestamp: 1_790_000_015_000,
                    reasoning: 10,
                    reason: Some("tool-calls".to_string()),
                    message_id: Some("msg_a1".to_string()),
                    duration_ms: Some(5_000),
                    model: Some("MoonShot/k3.1-pro".to_string()),
                },
                SessionEvent::Message {
                    id: Some("msg_a2".to_string()),
                    role: "assistant".to_string(),
                    text: "part reply".to_string(),
                    timestamp: 1_790_000_020_000,
                },
                SessionEvent::ToolUse {
                    id: Some("tool_v2_2".to_string()),
                    name: "webfetch".to_string(),
                    input: serde_json::json!({"url": "https://x"}),
                    timestamp: 1_790_000_021_000,
                },
                SessionEvent::ToolResult {
                    id: Some("tool_v2_2".to_string()),
                    name: "webfetch".to_string(),
                    output: "Request timed out".to_string(),
                    is_error: true,
                    timestamp: 1_790_000_024_000,
                },
                SessionEvent::Usage {
                    input: 40,
                    output: 20,
                    cache_read: 0,
                    cache_write: 5,
                    cost: Some(0.006),
                    timestamp: 1_790_000_025_000,
                    reasoning: 10,
                    reason: Some("stop".to_string()),
                    message_id: Some("msg_a2".to_string()),
                    duration_ms: Some(5_000),
                    model: Some("MoonShot/k3.1-pro".to_string()),
                },
            ]
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_v2_host_events_parses_event_and_ignores_legacy_keys() -> TestResult
    {
        let dir = test_support::temp_dir("zutil-opencode-v2-log")?;
        let log_dir = dir.join("log");
        fs::create_dir_all(&log_dir)?;
        let content = concat!(
            "timestamp=2026-12-12T10:00:00Z level=INFO run=r1 msg=\"loading plugin\" id=/Users/teapot/Code/ZooKeeper role=server\n",
            "timestamp=2026-12-12T10:00:01Z level=INFO run=r1 msg=event event.id=evt_msg event.type=session.updated sessionID=ses_v2_001 role=server\n",
            "timestamp=2026-12-12T10:00:02Z level=INFO run=r1 message=event event.id=evt_1 event.type=session.updated session_id=ses_v2_001 role=server\n",
            "timestamp=2026-12-12T10:00:03Z level=INFO run=r1 message=event event.id=evt_2 event.type=provider.updated sessionID=ses_v2_001 event.data.sessionID=ses_v2_001 role=server\n",
            "timestamp=2026-12-12T10:00:04Z level=INFO run=r1 message=created id=ses_v2_001 sessionID=ses_v2_001 slug=v2-slug\n",
        );
        fs::write(log_dir.join("opencode.log"), content)?;

        let provider =
            OpenCodeSessionProvider::with_data_dir(dir.to_string_lossy());
        assert_eq!(
            provider
                .host_events("/Users/teapot/Code/ZooKeeper")
                .ok_or("events")?,
            [] as [HostEvent; 0],
            "plugin path id must not be treated as a session id"
        );

        let events = provider.host_events("ses_v2_001").ok_or("events")?;
        assert_eq!(events.len(), 3);

        // `msg=event` is not recognized (`message` only) -> fallback.
        assert_eq!(events[0].kind, "");
        assert_eq!(events[0].data["type"], "hook");
        assert_eq!(events[0].summary, "opencode event");

        // `message=event` with `sessionID` -> classified event.
        assert_eq!(events[1].kind, "event");
        assert_eq!(events[1].data["type"], "hook");
        assert_eq!(events[1].summary, "Event provider.updated");
        assert_eq!(events[1].data["detail"]["event_type"], "provider.updated");
        assert_eq!(events[1].data["detail"]["session_id"], "ses_v2_001");

        // Removed V1 `created` classifier -> generic fallback hook.
        assert_eq!(events[2].kind, "created");
        assert_eq!(events[2].data["type"], "hook");
        assert_eq!(events[2].summary, "opencode: created");

        // Also check `classify_opencode_event` reads `event_data_sessionID`
        // when `sessionID` is absent.
        let mut entry = HashMap::new();
        entry.insert("message".to_string(), "event".to_string());
        entry.insert("event_type".to_string(), "session.idle".to_string());
        entry.insert(
            "event_data_sessionID".to_string(),
            "ses_v2_002".to_string(),
        );
        let ev = classify_opencode(&entry);
        assert_eq!(ev["type"], "session");
        assert_eq!(ev["detail"]["session_id"], "ses_v2_002");

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    fn seed_inline_vs_part_db(
        dir: &std::path::Path,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let conn = Connection::open(dir.join("opencode.db"))?;
        create_common_tables(&conn)?;
        insert_session(
            &conn,
            &SessionRow {
                id: "ses_part_1",
                parent_id: None,
                title: "part v2",
                slug: "part-v2",
                agent: "dolphin",
                directory: "/repo",
                model: r#"{"id":"gpt-6","providerID":"openai"}"#,
                time_created: 1_790_000_000_000,
                time_updated: 1_790_000_010_000,
                cost: 0.0,
                tokens_input: 0,
                tokens_output: 0,
                tokens_reasoning: 0,
                tokens_cache_read: 0,
                tokens_cache_write: 0,
            },
        )?;
        let inline_data = serde_json::json!({
            "agent": "dolphin",
            "content": [{
                "type": "tool",
                "id": "tool_inline_1",
                "name": "bash",
                "state": {
                    "status": "completed",
                    "input": {"cmd": "echo"},
                    "content": [{"type": "text", "text": "needle-in-inline-output"}]
                }
            }]
        })
        .to_string();
        insert_message(
            &conn,
            "msg_inline_a1",
            "ses_part_1",
            "assistant",
            1,
            1_790_000_005_000,
            &inline_data,
        )?;
        let part_data = serde_json::json!({
            "type": "tool",
            "id": "tool_part_1",
            "name": "bash",
            "state": {
                "status": "completed",
                "input": {"cmd": "echo"},
                "content": [{"type": "text", "text": "needle-in-session-part"}]
            }
        })
        .to_string();
        insert_part(
            &conn,
            &PartRow {
                message_id: "msg_inline_a1",
                session_id: "ses_part_1",
                ordinal: 0,
                part_type: "tool",
                call_id: Some("tool_part_1"),
                time_created: 1_790_000_006_000,
                time_updated: 1_790_000_007_000,
                data: &part_data,
            },
        )?;
        conn.close().map_err(|(_, err)| err)?;
        Ok(())
    }

    #[test]
    fn test_v2_ignores_inline_content_and_searches_session_part() -> TestResult
    {
        let dir = test_support::temp_dir("zutil-opencode-v2-part-only")?;
        seed_inline_vs_part_db(&dir)?;

        let provider = OpenCodeSessionProvider::with_data_dir(
            dir.to_string_lossy().to_string(),
        );
        // Inline `data.content[]` must not be read when `session_part` exists
        // or when searching/finding events.
        let session = provider.open("ses_part_1")?;
        assert!(
            session.events.iter().all(|ev| match ev {
                SessionEvent::ToolUse { id, .. }
                | SessionEvent::ToolResult { id, .. } => {
                    id.as_deref() != Some("tool_inline_1")
                }
                _ => true,
            }),
            "inline data.content[] must not produce events"
        );
        assert_eq!(
            provider.search("needle-in-inline-output")?,
            [] as [SessionMeta; 0]
        );
        assert_eq!(
            provider.find_events(&["tool_inline_".to_string()], 5)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );

        let hits = provider.search("needle-in-session-part")?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "ses_part_1");

        // JSON key names must not match.
        assert_eq!(provider.search("status")?, [] as [SessionMeta; 0]);

        let ev_hits = provider.find_events(&["tool_part_".to_string()], 5)?;
        assert_eq!(ev_hits.len(), 1);
        assert_eq!(ev_hits[0].0.id, "ses_part_1");
        assert_eq!(ev_hits[0].1.len(), 2);

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
