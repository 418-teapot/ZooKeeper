//! Builders for Antigravity session `JSONL` transcript fixtures.
//!
//! The Antigravity provider scans
//! `<root>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`,
//! one JSON step object per line in step order. [`data_dir`] writes such a
//! tree; the other helpers construct individual step records.

use std::fs;
use std::io;
use std::path::Path;

use serde_json::{Map, Value, json};

/// Write one transcript file per `(conversation_id, steps)` pair under
/// `<root>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`.
///
/// # Errors
///
/// Returns an I/O error if any directory or transcript file cannot be
/// created.
pub fn data_dir(root: &Path, sessions: &[(&str, &[Value])]) -> io::Result<()> {
    for (conv_id, steps) in sessions {
        let log_dir = root
            .join("brain")
            .join(conv_id)
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&log_dir)?;
        let text =
            steps.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        fs::write(log_dir.join("transcript_full.jsonl"), text)?;
    }
    Ok(())
}

/// An Antigravity `SYSTEM_MESSAGE` step record.
#[must_use]
pub fn system_message(step_index: i64, ts: i64, text: &str) -> Value {
    json!({
        "step_index": step_index,
        "source": "SYSTEM",
        "type": "SYSTEM_MESSAGE",
        "status": "DONE",
        "created_at": zutil::epoch_ms_to_iso(ts),
        "content": format!(
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n{text}\n</SYSTEM_MESSAGE>"
        ),
    })
}

/// An Antigravity `USER_INPUT` step record wrapped in `<USER_REQUEST>`.
#[must_use]
pub fn user_input(step_index: i64, ts: i64, text: &str) -> Value {
    json!({
        "step_index": step_index,
        "source": "USER_EXPLICIT",
        "type": "USER_INPUT",
        "status": "DONE",
        "created_at": zutil::epoch_ms_to_iso(ts),
        "content": format!(
            "<USER_REQUEST>\n{text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nextra\n</ADDITIONAL_METADATA>"
        ),
    })
}

/// An Antigravity `PLANNER_RESPONSE` step record.
///
/// `usage` is `(input_tokens, output_tokens, cache_read_tokens)`.
#[must_use]
pub fn planner_response(
    step_index: i64,
    ts: i64,
    model: Option<&str>,
    thinking: Option<&str>,
    content: Option<&str>,
    tool_calls: &[(&str, Value)],
    usage: Option<(i64, i64, i64)>,
) -> Value {
    let mut obj = Map::new();
    obj.insert("step_index".to_string(), json!(step_index));
    obj.insert("source".to_string(), json!("MODEL"));
    obj.insert("type".to_string(), json!("PLANNER_RESPONSE"));
    obj.insert("status".to_string(), json!("DONE"));
    obj.insert("created_at".to_string(), json!(zutil::epoch_ms_to_iso(ts)));
    if let Some(m) = model {
        obj.insert("model".to_string(), json!(m));
    }
    if let Some(t) = thinking {
        obj.insert("thinking".to_string(), json!(t));
    }
    if let Some(c) = content {
        obj.insert("content".to_string(), json!(c));
    }
    if !tool_calls.is_empty() {
        let calls: Vec<Value> = tool_calls
            .iter()
            .map(|(name, args)| json!({"name": name, "args": args}))
            .collect();
        obj.insert("tool_calls".to_string(), Value::Array(calls));
    }
    if let Some((input, output, cache_read)) = usage {
        obj.insert("input_tokens".to_string(), json!(input));
        obj.insert("output_tokens".to_string(), json!(output));
        obj.insert("cache_read_tokens".to_string(), json!(cache_read));
    }
    Value::Object(obj)
}

/// An Antigravity `GENERIC` tool result step record with standard time headers.
#[must_use]
pub fn generic_result(
    step_index: i64,
    ts: i64,
    output: &str,
    is_error: bool,
) -> Value {
    let iso = zutil::epoch_ms_to_iso(ts);
    json!({
        "step_index": step_index,
        "source": "SYSTEM",
        "type": "GENERIC",
        "status": if is_error { "ERROR" } else { "DONE" },
        "created_at": iso,
        "content": format!(
            "Created At: {iso}\nCompleted At: {iso}\n{output}"
        ),
    })
}
