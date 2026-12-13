//! Session provider reading Antigravity's `JSONL` transcripts and
//! optional `SQLite` conversation summaries.
//!
//! Session transcripts live under
//! `<data_dir>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`
//! where `<conversation_id>` is a canonical 8-4-4-4-12 UUID directory name.
//! When compiled with the `db-helpers` feature and
//! `<data_dir>/conversation_summaries.db` exists, session metadata (`title`,
//! `parent_id`, `cwd`, `agent`, `updated_at`) is enriched read-only; missing
//! or unreadable databases silently fall back to pure `JSONL` metadata.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::session::model::{
    Session, SessionEvent, SessionMeta, event_id, event_matches_any_prefix,
    is_uuid,
};
use crate::session::provider::SessionProvider;
use crate::session::resolve::ResolveError;
use crate::{expand_tilde, iso_to_epoch_ms, truncate_chars};

/// Environment variable overriding the Antigravity data directory.
pub const ZOO_ANTIGRAVITY_DATA_DIR: &str = "ZOO_ANTIGRAVITY_DATA_DIR";

/// Default Antigravity data directory.
const DEFAULT_DATA_DIR: &str = "~/.gemini/antigravity-cli";

/// Maximum label length in characters (matches pi provider).
const LABEL_MAX_CHARS: usize = 60;

/// Resolve the Antigravity data directory: `ZOO_ANTIGRAVITY_DATA_DIR` when
/// set and non-empty, otherwise `~/.gemini/antigravity-cli` (tilde-expanded).
#[must_use]
pub fn antigravity_data_dir() -> String {
    std::env::var(ZOO_ANTIGRAVITY_DATA_DIR)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| expand_tilde(DEFAULT_DATA_DIR))
}

/// Optional metadata loaded from `conversation_summaries.db`.
#[derive(Debug, Default, Clone)]
struct SummaryMeta {
    title: Option<String>,
    preview: Option<String>,
    last_modified_ms: Option<i64>,
    cwd: Option<String>,
    agent: Option<String>,
    parent_id: Option<String>,
}

/// Provider reading sessions from Antigravity's `JSONL` transcript logs and
/// optional `SQLite` summary database.
#[derive(Debug, Clone)]
pub struct AntigravitySessionProvider {
    data_dir: String,
}

impl AntigravitySessionProvider {
    /// Create a provider rooted at the Antigravity data directory resolved
    /// from `ZOO_ANTIGRAVITY_DATA_DIR` (default `~/.gemini/antigravity-cli`).
    #[must_use]
    pub fn new() -> Self {
        Self { data_dir: antigravity_data_dir() }
    }

    /// Create a provider rooted at an explicit data directory.
    ///
    /// A leading `~` is expanded like elsewhere in this crate.
    #[must_use]
    pub fn with_data_dir(data_dir: impl Into<String>) -> Self {
        Self { data_dir: data_dir.into() }
    }

    /// Expanded root directory.
    fn expanded_root(&self) -> PathBuf {
        PathBuf::from(expand_tilde(&self.data_dir))
    }

    /// Discover `(conversation_id, transcript_path)` pairs under
    /// `<root>/brain/<uuid>/.system_generated/logs/transcript_full.jsonl`,
    /// sorted deterministically by conversation id.
    fn session_files(&self) -> Vec<(String, PathBuf)> {
        let brain = self.expanded_root().join("brain");
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir(&brain) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_uuid(name) {
                continue;
            }
            let transcript = path
                .join(".system_generated")
                .join("logs")
                .join("transcript_full.jsonl");
            if transcript.is_file() {
                out.push((name.to_string(), transcript));
            }
        }
        out.sort_by(|(a, _), (b, _)| a.cmp(b));
        out
    }

    /// Resolve an id or unique prefix to `(conversation_id, transcript_path)`.
    fn resolve_file(
        &self,
        id_or_prefix: &str,
    ) -> Result<(String, PathBuf), ResolveError> {
        if id_or_prefix.is_empty() {
            return Err(ResolveError::NotFound {
                id: String::new(),
                tried_hosts: vec!["antigravity".to_string()],
            });
        }
        let matches: Vec<(String, PathBuf)> = self
            .session_files()
            .into_iter()
            .filter(|(id, _)| id.starts_with(id_or_prefix))
            .collect();
        if let Some(exact) = matches.iter().find(|(id, _)| id == id_or_prefix) {
            return Ok(exact.clone());
        }
        match matches.len() {
            0 => Err(ResolveError::NotFound {
                id: id_or_prefix.to_string(),
                tried_hosts: vec!["antigravity".to_string()],
            }),
            1 => Ok(matches[0].clone()),
            _ => {
                let ids = matches.into_iter().map(|(id, _)| id).collect();
                Err(ResolveError::Ambiguous {
                    prefix: id_or_prefix.to_string(),
                    matches: ids,
                })
            }
        }
    }
}

impl Default for AntigravitySessionProvider {
    fn default() -> Self {
        Self::new()
    }
}

// ── Optional SQLite summaries ────────────────────────────────────────────────

#[cfg(feature = "db-helpers")]
const fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(feature = "db-helpers")]
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) =
                (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(feature = "db-helpers")]
fn decode_workspace_cwd(raw: &str) -> Option<String> {
    let Value::Array(uris) = serde_json::from_str::<Value>(raw).ok()? else {
        return None;
    };
    let first = uris.first()?.as_str()?;
    let path = first.strip_prefix("file://").unwrap_or(first);
    let decoded = percent_decode(path);
    (!decoded.is_empty()).then_some(decoded)
}

#[cfg(feature = "db-helpers")]
fn parse_db_timestamp(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = trimmed.replacen(' ', "T", 1);
    let ms = iso_to_epoch_ms(&normalized);
    (ms > 0).then_some(ms)
}

#[cfg(feature = "db-helpers")]
fn open_summaries_db(root: &Path) -> Option<rusqlite::Connection> {
    let db_path = root.join("conversation_summaries.db");
    if !db_path.is_file() {
        return None;
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
        | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    rusqlite::Connection::open_with_flags(db_path, flags).ok()
}

#[cfg(feature = "db-helpers")]
fn non_empty_trimmed(opt: Option<String>) -> Option<String> {
    opt.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

#[cfg(feature = "db-helpers")]
fn summary_from_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<(String, SummaryMeta)> {
    let id: String = row.get("conversation_id")?;
    let title = non_empty_trimmed(row.get("title")?);
    let preview = non_empty_trimmed(row.get("preview")?);
    let last_modified_ms = match row.get_ref("last_modified_time")? {
        rusqlite::types::ValueRef::Integer(ms) => (ms > 0).then_some(ms),
        rusqlite::types::ValueRef::Text(bytes) => {
            std::str::from_utf8(bytes).ok().and_then(parse_db_timestamp)
        }
        _ => None,
    };
    let cwd = row
        .get::<_, Option<String>>("workspace_uris")?
        .as_deref()
        .and_then(decode_workspace_cwd);
    let agent = non_empty_trimmed(row.get("agent_name")?);
    let parent_id = non_empty_trimmed(row.get("parent_conversation_id")?);
    Ok((
        id,
        SummaryMeta { title, preview, last_modified_ms, cwd, agent, parent_id },
    ))
}

#[cfg(feature = "db-helpers")]
const SUMMARY_SELECT_COLS: &str = "conversation_id, title, preview, \
    last_modified_time, workspace_uris, agent_name, parent_conversation_id";

#[cfg(feature = "db-helpers")]
fn load_summaries_map(root: &Path) -> HashMap<String, SummaryMeta> {
    let Some(conn) = open_summaries_db(root) else {
        return HashMap::new();
    };
    let sql =
        format!("SELECT {SUMMARY_SELECT_COLS} FROM conversation_summaries");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return HashMap::new();
    };
    let Ok(rows) = stmt.query_map([], summary_from_row) else {
        return HashMap::new();
    };
    rows.flatten().collect()
}

#[cfg(not(feature = "db-helpers"))]
fn load_summaries_map(_root: &Path) -> HashMap<String, SummaryMeta> {
    HashMap::new()
}

#[cfg(feature = "db-helpers")]
fn load_summary_for_id(root: &Path, id: &str) -> Option<SummaryMeta> {
    let conn = open_summaries_db(root)?;
    let sql = format!(
        "SELECT {SUMMARY_SELECT_COLS} FROM conversation_summaries \
         WHERE conversation_id = ?1"
    );
    let mut stmt = conn.prepare(&sql).ok()?;
    stmt.query_row(rusqlite::params![id], summary_from_row).ok().map(|(_, m)| m)
}

#[cfg(not(feature = "db-helpers"))]
const fn load_summary_for_id(_root: &Path, _id: &str) -> Option<SummaryMeta> {
    None
}

// ── JSONL transcript parsing ─────────────────────────────────────────────────

/// Extract the trimmed `<USER_REQUEST>...</USER_REQUEST>` body when present,
/// otherwise return the original content unchanged.
fn extract_user_request(content: &str) -> String {
    const OPEN: &str = "<USER_REQUEST>";
    const CLOSE: &str = "</USER_REQUEST>";
    if let Some(start) = content.find(OPEN) {
        let rest = &content[start + OPEN.len()..];
        if let Some(end) = rest.find(CLOSE) {
            return rest[..end].trim().to_string();
        }
    }
    content.to_string()
}

/// Extract the `<SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` block when present,
/// skipping any inline `<SYSTEM_MESSAGE>` mention in a leading prose line.
fn extract_system_message(content: &str) -> String {
    const OPEN: &str = "<SYSTEM_MESSAGE>";
    const CLOSE: &str = "</SYSTEM_MESSAGE>";
    if let Some(end) = content.rfind(CLOSE) {
        let prefix = &content[..end];
        let start = prefix
            .rmatch_indices(OPEN)
            .find(|(idx, _)| *idx == 0 || prefix.as_bytes()[idx - 1] == b'\n')
            .map(|(idx, _)| idx)
            .or_else(|| prefix.rfind(OPEN));
        if let Some(start) = start {
            return prefix[start + OPEN.len()..].trim().to_string();
        }
    }
    content.to_string()
}

/// Strip leading `Created At: ...` and `Completed At: ...` lines from a
/// `GENERIC` tool result payload.
fn strip_generic_time_headers(content: &str) -> String {
    let mut rest = content;
    for prefix in ["Created At: ", "Completed At: "] {
        if rest.starts_with(prefix) {
            if let Some(nl) = rest.find('\n') {
                rest = &rest[nl + 1..];
            } else {
                return String::new();
            }
        }
    }
    rest.to_string()
}

/// Collapse whitespace runs to single spaces, trimming the ends.
fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Parsed transcript content ready to build [`SessionMeta`] and [`Session`].
struct ParsedTranscript {
    first_ts: Option<i64>,
    last_ts: Option<i64>,
    first_user_text: Option<String>,
    first_model: Option<String>,
    events: Vec<SessionEvent>,
}

/// Append a `PLANNER_RESPONSE` record's events and return the step's
/// `(step_index, tool_names)` for pairing subsequent `GENERIC` results.
fn parse_planner_response(
    record: &Value,
    step_index: i64,
    timestamp: i64,
    first_model: &mut Option<String>,
    events: &mut Vec<SessionEvent>,
) -> (i64, Vec<String>) {
    let model = record
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    if first_model.is_none() {
        first_model.clone_from(&model);
    }

    if let Some(thinking) =
        record.get("thinking").and_then(Value::as_str).filter(|s| !s.is_empty())
    {
        events.push(SessionEvent::Reasoning {
            id: Some(format!("step-{step_index}-thinking")),
            text: thinking.to_string(),
            timestamp,
        });
    }

    if let Some(content) =
        record.get("content").and_then(Value::as_str).filter(|s| !s.is_empty())
    {
        events.push(SessionEvent::Message {
            id: Some(format!("step-{step_index}")),
            role: "assistant".to_string(),
            text: content.to_string(),
            timestamp,
        });
    }

    let mut tool_names = Vec::new();
    if let Some(calls) = record.get("tool_calls").and_then(Value::as_array) {
        for (i, call) in calls.iter().enumerate() {
            let name = call
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("tool")
                .to_string();
            let input = call.get("args").cloned().unwrap_or(Value::Null);
            tool_names.push(name.clone());
            events.push(SessionEvent::ToolUse {
                id: Some(format!("step-{step_index}-tc-{i}")),
                name,
                input,
                timestamp,
            });
        }
    }

    let input = record.get("input_tokens").and_then(Value::as_i64);
    let output = record.get("output_tokens").and_then(Value::as_i64);
    let cache_read = record.get("cache_read_tokens").and_then(Value::as_i64);
    if input.is_some() || output.is_some() || cache_read.is_some() {
        events.push(SessionEvent::Usage {
            input: input.unwrap_or(0),
            output: output.unwrap_or(0),
            cache_read: cache_read.unwrap_or(0),
            cache_write: 0,
            cost: None,
            timestamp,
            reasoning: 0,
            reason: None,
            message_id: Some(format!("step-{step_index}")),
            duration_ms: None,
            model,
        });
    }

    (step_index, tool_names)
}

/// Parse a `transcript_full.jsonl` file's text into structured events and
/// extracted metadata fields. Invalid JSON lines and unknown step types are
/// skipped.
fn parse_transcript_content(content: &str) -> ParsedTranscript {
    let mut first_ts: Option<i64> = None;
    let mut last_ts: Option<i64> = None;
    let mut first_user_text: Option<String> = None;
    let mut first_model: Option<String> = None;
    let mut last_planner: Option<(i64, Vec<String>)> = None;
    let mut events = Vec::new();

    for line in content.lines() {
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let step_index =
            record.get("step_index").and_then(Value::as_i64).unwrap_or(0);
        let timestamp = record
            .get("created_at")
            .and_then(Value::as_str)
            .map_or(0, iso_to_epoch_ms);
        if timestamp > 0 {
            first_ts.get_or_insert(timestamp);
            last_ts = Some(timestamp);
        }

        match record.get("type").and_then(Value::as_str) {
            Some("USER_INPUT") => {
                last_planner = None;
                let raw =
                    record.get("content").and_then(Value::as_str).unwrap_or("");
                let text = extract_user_request(raw);
                if !text.is_empty() {
                    if first_user_text.is_none() {
                        let collapsed = collapse_whitespace(&text);
                        if !collapsed.is_empty() {
                            first_user_text = Some(collapsed);
                        }
                    }
                    events.push(SessionEvent::Message {
                        id: Some(format!("step-{step_index}")),
                        role: "user".to_string(),
                        text,
                        timestamp,
                    });
                }
            }
            Some("PLANNER_RESPONSE") => {
                last_planner = Some(parse_planner_response(
                    &record,
                    step_index,
                    timestamp,
                    &mut first_model,
                    &mut events,
                ));
            }
            Some("GENERIC") => {
                let raw =
                    record.get("content").and_then(Value::as_str).unwrap_or("");
                let output = strip_generic_time_headers(raw);
                let is_error = record.get("status").and_then(Value::as_str)
                    == Some("ERROR");
                let name = last_planner
                    .as_ref()
                    .and_then(|(s, names)| {
                        (step_index > *s)
                            .then(|| usize::try_from(step_index - *s - 1).ok())
                            .flatten()
                            .and_then(|idx| names.get(idx))
                            .cloned()
                    })
                    .unwrap_or_else(|| "tool".to_string());
                events.push(SessionEvent::ToolResult {
                    id: Some(format!("step-{step_index}")),
                    name,
                    output,
                    is_error,
                    timestamp,
                });
            }
            Some("SYSTEM_MESSAGE") => {
                last_planner = None;
                let raw =
                    record.get("content").and_then(Value::as_str).unwrap_or("");
                let text = extract_system_message(raw);
                if !text.is_empty() {
                    events.push(SessionEvent::Message {
                        id: Some(format!("step-{step_index}")),
                        role: "system".to_string(),
                        text,
                        timestamp,
                    });
                }
            }
            _ => {}
        }
    }

    ParsedTranscript { first_ts, last_ts, first_user_text, first_model, events }
}

/// Build [`SessionMeta`] from a parsed transcript and optional DB summary.
fn build_meta(
    id: String,
    parsed: &ParsedTranscript,
    summary: Option<&SummaryMeta>,
) -> SessionMeta {
    let title = summary
        .and_then(|s| s.title.clone())
        .or_else(|| summary.and_then(|s| s.preview.clone()))
        .or_else(|| parsed.first_user_text.clone());
    let label = title.as_deref().map(|t| truncate_chars(t, LABEL_MAX_CHARS));
    SessionMeta {
        id,
        parent_id: summary.and_then(|s| s.parent_id.clone()),
        cwd: summary.and_then(|s| s.cwd.clone()).unwrap_or_default(),
        started_at: parsed.first_ts.unwrap_or(0),
        label,
        title,
        updated_at: parsed
            .last_ts
            .or_else(|| summary.and_then(|s| s.last_modified_ms)),
        model: parsed.first_model.clone(),
        agent: summary.and_then(|s| s.agent.clone()),
    }
}

/// True when any searchable metadata or event text contains `needle`.
fn session_matches(
    meta: &SessionMeta,
    events: &[SessionEvent],
    needle: &str,
) -> bool {
    if meta.title.as_deref().is_some_and(|t| t.to_lowercase().contains(needle))
        || meta
            .label
            .as_deref()
            .is_some_and(|l| l.to_lowercase().contains(needle))
    {
        return true;
    }
    events.iter().any(|ev| match ev {
        SessionEvent::Message { text, .. }
        | SessionEvent::Reasoning { text, .. } => {
            text.to_lowercase().contains(needle)
        }
        SessionEvent::ToolResult { output, .. } => {
            output.to_lowercase().contains(needle)
        }
        SessionEvent::ToolUse { .. } | SessionEvent::Usage { .. } => false,
    })
}

/// Sort session metadata deterministically: by start time, then id.
fn sort_metas(metas: &mut [SessionMeta]) {
    metas.sort_by(|a, b| (a.started_at, &a.id).cmp(&(b.started_at, &b.id)));
}

impl SessionProvider for AntigravitySessionProvider {
    fn list(&self) -> io::Result<Vec<SessionMeta>> {
        let root = self.expanded_root();
        let summaries = load_summaries_map(&root);
        let mut metas = Vec::new();
        for (id, path) in self.session_files() {
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            let parsed = parse_transcript_content(&content);
            metas.push(build_meta(id.clone(), &parsed, summaries.get(&id)));
        }
        sort_metas(&mut metas);
        Ok(metas)
    }

    fn open(&self, id_or_prefix: &str) -> Result<Session, ResolveError> {
        let (id, path) = self.resolve_file(id_or_prefix)?;
        let content = fs::read_to_string(&path).map_err(ResolveError::Io)?;
        let parsed = parse_transcript_content(&content);
        let root = self.expanded_root();
        let summary = load_summary_for_id(&root, &id);
        let meta = build_meta(id, &parsed, summary.as_ref());
        Ok(Session { meta, events: parsed.events })
    }

    fn search(&self, query: &str) -> io::Result<Vec<SessionMeta>> {
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let needle = query.to_lowercase();
        let root = self.expanded_root();
        let summaries = load_summaries_map(&root);
        let mut hits = Vec::new();
        for (id, path) in self.session_files() {
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            let parsed = parse_transcript_content(&content);
            let meta = build_meta(id.clone(), &parsed, summaries.get(&id));
            if session_matches(&meta, &parsed.events, &needle) {
                hits.push(meta);
            }
        }
        sort_metas(&mut hits);
        Ok(hits)
    }

    fn find_events(
        &self,
        ids: &[String],
        max_sessions: usize,
    ) -> io::Result<Vec<(SessionMeta, Vec<SessionEvent>)>> {
        if ids.is_empty() || max_sessions == 0 {
            return Ok(Vec::new());
        }
        let root = self.expanded_root();
        let summaries = load_summaries_map(&root);
        let mut sessions: Vec<(SessionMeta, Vec<SessionEvent>)> = Vec::new();
        for (id, path) in self.session_files() {
            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            let parsed = parse_transcript_content(&content);
            let meta = build_meta(id.clone(), &parsed, summaries.get(&id));
            let matching: Vec<SessionEvent> = parsed
                .events
                .into_iter()
                .filter(|ev| event_matches_any_prefix(ev, ids))
                .collect();
            sessions.push((meta, matching));
        }
        // Scan newest sessions first (by updated_at fallback started_at).
        sessions.sort_by(|(a, _), (b, _)| {
            let a_ts = a.updated_at.unwrap_or(a.started_at);
            let b_ts = b.updated_at.unwrap_or(b.started_at);
            (b_ts, &b.id).cmp(&(a_ts, &a.id))
        });

        let mut out = Vec::new();
        let mut found: Vec<bool> = vec![false; ids.len()];
        for (scanned, (meta, matching)) in sessions.into_iter().enumerate() {
            if scanned >= max_sessions || found.iter().all(|hit| *hit) {
                break;
            }
            if matching.is_empty() {
                continue;
            }
            for (i, id) in ids.iter().enumerate() {
                if !found[i]
                    && matching.iter().any(|ev| {
                        event_id(ev).is_some_and(|eid| eid.starts_with(id))
                    })
                {
                    found[i] = true;
                }
            }
            out.push((meta, matching));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{self, TestResult};
    use serde_json::json;

    const UUID_1: &str = "11111111-2222-3333-4444-555555555555";
    const UUID_2: &str = "11111111-2222-3333-4444-666666666666";
    #[cfg(feature = "db-helpers")]
    const PARENT_UUID: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    fn write_transcript(
        root: &Path,
        conv_id: &str,
        lines: &[Value],
    ) -> Result<PathBuf, Box<dyn std::error::Error>> {
        let dir = root
            .join("brain")
            .join(conv_id)
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&dir)?;
        let path = dir.join("transcript_full.jsonl");
        let text =
            lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        fs::write(&path, text)?;
        Ok(path)
    }

    fn sample_steps() -> Vec<Value> {
        vec![
            json!({
                "step_index": 0,
                "source": "SYSTEM",
                "type": "SYSTEM_MESSAGE",
                "status": "DONE",
                "created_at": "2026-12-10T07:26:30Z",
                "content": "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nFollow project rules.\n</SYSTEM_MESSAGE>"
            }),
            json!({
                "step_index": 1,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-10T07:26:31Z",
                "content": "<USER_REQUEST>\n  Fix the parser bug  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nextra\n</ADDITIONAL_METADATA>"
            }),
            json!({
                "step_index": 2,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-10T07:26:32Z",
                "model": "gemini-4-pro",
                "thinking": "check parser code",
                "content": "Running inspection.",
                "input_tokens": 1200,
                "output_tokens": 80,
                "cache_read_tokens": 900,
                "tool_calls": [
                    {"name": "read_file", "args": {"path": "src/lib.rs"}},
                    {"name": "run_command", "args": {"cmd": "cargo test"}}
                ]
            }),
            json!({
                "step_index": 3,
                "source": "SYSTEM",
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-10T07:26:33Z",
                "content": "Created At: 2026-12-10T15:26:33+08:00\nCompleted At: 2026-12-10T15:26:34+08:00\nfn main() {}"
            }),
            json!({
                "step_index": 4,
                "source": "SYSTEM",
                "type": "GENERIC",
                "status": "ERROR",
                "created_at": "2026-12-10T07:26:35Z",
                "content": "Created At: 2026-12-10T15:26:35+08:00\nCompleted At: 2026-12-10T15:26:36+08:00\nexit code 101"
            }),
        ]
    }

    #[test]
    fn test_missing_brain_dir_returns_empty_list() -> TestResult {
        let dir = test_support::temp_dir("zutil-ag-missing")?;
        let provider =
            AntigravitySessionProvider::with_data_dir(dir.to_string_lossy());
        assert_eq!(provider.list()?, [] as [SessionMeta; 0]);
        assert_eq!(provider.search("anything")?, [] as [SessionMeta; 0]);
        assert_eq!(
            provider.find_events(&["step-".to_string()], 10)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );
        let err = provider
            .open(UUID_1)
            .err()
            .ok_or("missing dir open must return NotFound")?;
        assert!(matches!(err, ResolveError::NotFound { .. }));
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_list_extracts_meta_and_ignores_non_uuid_dirs() -> TestResult {
        let dir = test_support::temp_dir("zutil-ag-list")?;
        write_transcript(&dir, UUID_1, &sample_steps())?;
        // Non-UUID dir and dir without transcript_full.jsonl must be ignored.
        fs::create_dir_all(dir.join("brain").join("not-a-uuid"))?;
        fs::create_dir_all(dir.join("brain").join(UUID_2))?;

        let provider =
            AntigravitySessionProvider::with_data_dir(dir.to_string_lossy());
        let list = provider.list()?;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, UUID_1);
        assert_eq!(list[0].title.as_deref(), Some("Fix the parser bug"));
        assert_eq!(list[0].model.as_deref(), Some("gemini-4-pro"));
        assert_eq!(list[0].started_at, iso_to_epoch_ms("2026-12-10T07:26:30Z"));
        assert_eq!(
            list[0].updated_at,
            Some(iso_to_epoch_ms("2026-12-10T07:26:35Z"))
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_open_parses_all_step_types_and_tool_pairing() -> TestResult {
        let dir = test_support::temp_dir("zutil-ag-open")?;
        write_transcript(&dir, UUID_1, &sample_steps())?;

        let provider =
            AntigravitySessionProvider::with_data_dir(dir.to_string_lossy());
        let session = provider.open(UUID_1)?;
        assert_eq!(session.meta.id, UUID_1);
        assert_eq!(session.events.len(), 9);

        assert_eq!(
            session.events[0],
            SessionEvent::Message {
                id: Some("step-0".to_string()),
                role: "system".to_string(),
                text: "Follow project rules.".to_string(),
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:30Z"),
            }
        );
        assert_eq!(
            session.events[1],
            SessionEvent::Message {
                id: Some("step-1".to_string()),
                role: "user".to_string(),
                text: "Fix the parser bug".to_string(),
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:31Z"),
            }
        );
        assert_eq!(
            session.events[2],
            SessionEvent::Reasoning {
                id: Some("step-2-thinking".to_string()),
                text: "check parser code".to_string(),
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:32Z"),
            }
        );
        assert_eq!(
            session.events[3],
            SessionEvent::Message {
                id: Some("step-2".to_string()),
                role: "assistant".to_string(),
                text: "Running inspection.".to_string(),
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:32Z"),
            }
        );
        assert_eq!(
            session.events[4],
            SessionEvent::ToolUse {
                id: Some("step-2-tc-0".to_string()),
                name: "read_file".to_string(),
                input: json!({"path": "src/lib.rs"}),
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:32Z"),
            }
        );
        assert_eq!(
            session.events[5],
            SessionEvent::ToolUse {
                id: Some("step-2-tc-1".to_string()),
                name: "run_command".to_string(),
                input: json!({"cmd": "cargo test"}),
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:32Z"),
            }
        );
        assert_eq!(
            session.events[6],
            SessionEvent::Usage {
                input: 1200,
                output: 80,
                cache_read: 900,
                cache_write: 0,
                cost: None,
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:32Z"),
                reasoning: 0,
                reason: None,
                message_id: Some("step-2".to_string()),
                duration_ms: None,
                model: Some("gemini-4-pro".to_string()),
            }
        );
        assert_eq!(
            session.events[7],
            SessionEvent::ToolResult {
                id: Some("step-3".to_string()),
                name: "read_file".to_string(),
                output: "fn main() {}".to_string(),
                is_error: false,
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:33Z"),
            }
        );
        assert_eq!(
            session.events[8],
            SessionEvent::ToolResult {
                id: Some("step-4".to_string()),
                name: "run_command".to_string(),
                output: "exit code 101".to_string(),
                is_error: true,
                timestamp: iso_to_epoch_ms("2026-12-10T07:26:35Z"),
            }
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_generic_fallback_and_plain_messages() -> TestResult {
        let dir = test_support::temp_dir("zutil-ag-fallback")?;
        let lines = vec![
            json!({
                "step_index": 0,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-12-10T00:00:00Z",
                "content": "plain system prompt"
            }),
            json!({
                "step_index": 1,
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-12-10T00:00:01Z",
                "content": "orphan output without planner"
            }),
            json!({
                "step_index": 2,
                "type": "USER_INPUT",
                "created_at": "2026-12-10T00:00:02Z",
                "content": "plain user prompt"
            }),
            json!({
                "step_index": 3,
                "type": "UNKNOWN_FUTURE_STEP",
                "created_at": "2026-12-10T00:00:03Z",
            }),
        ];
        let path = write_transcript(&dir, UUID_1, &lines)?;
        // Append a malformed JSON line to ensure tolerance.
        let mut text = fs::read_to_string(&path)?;
        text.push_str("\n{not valid json\n");
        fs::write(&path, text)?;

        let provider =
            AntigravitySessionProvider::with_data_dir(dir.to_string_lossy());
        let session = provider.open(UUID_1)?;
        assert_eq!(session.events.len(), 3);
        assert_eq!(
            session.events[0],
            SessionEvent::Message {
                id: Some("step-0".to_string()),
                role: "system".to_string(),
                text: "plain system prompt".to_string(),
                timestamp: iso_to_epoch_ms("2026-12-10T00:00:00Z"),
            }
        );
        assert_eq!(
            session.events[1],
            SessionEvent::ToolResult {
                id: Some("step-1".to_string()),
                name: "tool".to_string(),
                output: "orphan output without planner".to_string(),
                is_error: false,
                timestamp: iso_to_epoch_ms("2026-12-10T00:00:01Z"),
            }
        );
        assert_eq!(
            session.events[2],
            SessionEvent::Message {
                id: Some("step-2".to_string()),
                role: "user".to_string(),
                text: "plain user prompt".to_string(),
                timestamp: iso_to_epoch_ms("2026-12-10T00:00:02Z"),
            }
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_search_and_find_events_and_prefix_resolution() -> TestResult {
        let dir = test_support::temp_dir("zutil-ag-search")?;
        write_transcript(&dir, UUID_1, &sample_steps())?;
        write_transcript(
            &dir,
            UUID_2,
            &[json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-11T00:00:00Z",
                "content": "plain user prompt without tags"
            })],
        )?;

        let provider =
            AntigravitySessionProvider::with_data_dir(dir.to_string_lossy());
        assert_eq!(provider.search("")?, [] as [SessionMeta; 0]);

        let hits = provider.search("EXIT CODE 101")?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, UUID_1);

        let hits = provider.search("without tags")?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, UUID_2);

        // Unique prefix resolves directly.
        let opened = provider.open("11111111-2222-3333-4444-6666")?;
        assert_eq!(opened.meta.id, UUID_2);

        // Empty prefix returns NotFound.
        assert!(matches!(
            provider.open(""),
            Err(ResolveError::NotFound { .. })
        ));

        // Ambiguous prefix spanning UUID_1 and UUID_2.
        let err = provider
            .open("11111111-2222-3333-4444-")
            .err()
            .ok_or("expected ambiguous error")?;
        assert!(matches!(err, ResolveError::Ambiguous { .. }));

        // find_events scans newest first; max_sessions = 1 sees only UUID_2.
        assert_eq!(
            provider.find_events(&[], 5)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );
        assert_eq!(
            provider.find_events(&["step-".to_string()], 0)?,
            [] as [(SessionMeta, Vec<SessionEvent>); 0]
        );

        let newest_only =
            provider.find_events(&["step-2-tc-1".to_string()], 1)?;
        assert_eq!(newest_only, [] as [(SessionMeta, Vec<SessionEvent>); 0]);

        let found = provider.find_events(&["step-2-tc-1".to_string()], 5)?;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0.id, UUID_1);
        assert_eq!(found[0].1.len(), 1);

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_planner_response_ignores_null_token_fields() -> TestResult {
        let dir = test_support::temp_dir("zutil-ag-null-tokens")?;
        let lines = vec![
            json!({
                "step_index": 0,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-10T00:00:00Z",
                "content": "No usage yet.",
                "input_tokens": null,
                "output_tokens": null,
                "cache_read_tokens": null
            }),
            json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-10T00:00:01Z",
                "content": "Partial usage.",
                "input_tokens": null,
                "output_tokens": 42,
                "cache_read_tokens": null
            }),
        ];
        write_transcript(&dir, UUID_1, &lines)?;

        let provider =
            AntigravitySessionProvider::with_data_dir(dir.to_string_lossy());
        let session = provider.open(UUID_1)?;
        let usage_events: Vec<&SessionEvent> = session
            .events
            .iter()
            .filter(|ev| matches!(ev, SessionEvent::Usage { .. }))
            .collect();
        assert_eq!(usage_events.len(), 1);
        assert_eq!(
            usage_events[0],
            &SessionEvent::Usage {
                input: 0,
                output: 42,
                cache_read: 0,
                cache_write: 0,
                cost: None,
                timestamp: iso_to_epoch_ms("2026-12-10T00:00:01Z"),
                reasoning: 0,
                reason: None,
                message_id: Some("step-1".to_string()),
                duration_ms: None,
                model: None,
            }
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[cfg(feature = "db-helpers")]
    #[test]
    fn test_sqlite_summaries_enrich_meta_and_fallback_on_corrupt() -> TestResult
    {
        let dir = test_support::temp_dir("zutil-ag-db")?;
        write_transcript(&dir, UUID_1, &sample_steps())?;
        write_transcript(
            &dir,
            UUID_2,
            &[json!({
                "step_index": 0,
                "type": "GENERIC",
                "content": "no timestamp here"
            })],
        )?;

        let db_path = dir.join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path)?;
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                last_modified_time TEXT NOT NULL DEFAULT '',
                workspace_uris TEXT NOT NULL DEFAULT '',
                agent_name TEXT NOT NULL DEFAULT '',
                parent_conversation_id TEXT NOT NULL DEFAULT ''
            );",
        )?;
        conn.execute(
            "INSERT INTO conversation_summaries \
             (conversation_id, title, preview, last_modified_time, \
              workspace_uris, agent_name, parent_conversation_id) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            rusqlite::params![
                UUID_1,
                "Audit Antigravity storage layout with a very long title exceeding sixty chars",
                "fallback preview",
                "2026-12-10 08:00:00.123456+00:00",
                r#"["file:///Users/teapot/My%20Project"]"#,
                "beaver",
                PARENT_UUID,
            ],
        )?;
        // Empty title falls back to preview; sentinel 0001-01-01 is ignored.
        conn.execute(
            "INSERT INTO conversation_summaries \
             (conversation_id, title, preview, last_modified_time, \
              workspace_uris, agent_name, parent_conversation_id) \
             VALUES (?1, '', 'Preview fallback', '0001-01-01 00:00:00+00:00', '', '', '')",
            rusqlite::params![UUID_2],
        )?;
        conn.close().map_err(|(_, e)| e)?;

        let provider =
            AntigravitySessionProvider::with_data_dir(dir.to_string_lossy());
        let session = provider.open(UUID_1)?;
        assert_eq!(session.meta.parent_id.as_deref(), Some(PARENT_UUID));
        assert_eq!(session.meta.agent.as_deref(), Some("beaver"));
        assert_eq!(session.meta.cwd, "/Users/teapot/My Project");
        assert_eq!(
            session.meta.title.as_deref(),
            Some(
                "Audit Antigravity storage layout with a very long title exceeding sixty chars"
            )
        );
        assert!(
            session
                .meta
                .label
                .as_deref()
                .is_some_and(|l| l.ends_with("...") && l.chars().count() == 63)
        );

        let listed = provider.list()?;
        assert_eq!(listed.len(), 2);
        let meta_2 =
            listed.iter().find(|m| m.id == UUID_2).ok_or("UUID_2 missing")?;
        assert_eq!(meta_2.title.as_deref(), Some("Preview fallback"));
        assert_eq!(meta_2.updated_at, None);

        // Searching by DB title matches UUID_1 even if title differs from JSONL.
        let title_hits = provider.search("Audit Antigravity storage")?;
        assert_eq!(title_hits.len(), 1);
        assert_eq!(title_hits[0].id, UUID_1);

        // Corrupt DB must silently degrade to pure JSONL mode without error.
        fs::write(&db_path, "not a sqlite file")?;
        let degraded = provider.open(UUID_1)?;
        assert_eq!(degraded.meta.parent_id, None);
        assert_eq!(degraded.meta.title.as_deref(), Some("Fix the parser bug"));

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
