// Parser module for ZooKeeper log parsing.
//
// Maps tool IDs to (event_type, icon) and resolves the per-session zoo
// log path. The JSONL event parsing itself lives in `zutil::zoo_log`.

use zutil::get_zoo_log_dir;
use zutil::resolve_session_path;

/// Map a tool identifier string to a trace event type and icon.
///
/// Accepts both permission and tool name fields.
///
/// # Returns
///
/// Tuple of (`event_type`, `icon`).
#[must_use]
pub fn tool_type_and_icon(tool_id: &str) -> (String, String) {
    match tool_id {
        "read" | "grep" | "glob" | "read_file" | "search_web" => {
            ("tool_read".to_string(), "▶".to_string())
        }
        "edit" | "write" | "edit_file" | "write_file" => {
            ("tool_write".to_string(), "◀".to_string())
        }
        "bash" | "run_command" => ("tool_exec".to_string(), "⚙".to_string()),
        "task" | "invoke_subagent" | "send_message" | "manage_subagents" => {
            ("tool_orch".to_string(), "◈".to_string())
        }
        _ => ("tool_other".to_string(), "◆".to_string()),
    }
}

/// Resolve the zoo log path for a given session ID.
///
/// Delegates to `zutil::resolve_session_path`, which finds
/// `<host>-<session_id>.log` (host ∈ {opencode, pi, antigravity}) in the
/// zoo log dir. Returns `None` when no unique log file exists for the
/// session.
#[must_use]
pub fn resolve_log_path(session_id: &str) -> Option<String> {
    let dir = get_zoo_log_dir();
    resolve_session_path(session_id, &dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── tool_type_and_icon ─────────────────────────────────────────────────

    #[test]
    fn test_tool_type_and_icon_read() {
        for tool in &["read", "grep", "glob", "read_file", "search_web"] {
            let (ty, icon) = tool_type_and_icon(tool);
            assert_eq!(ty, "tool_read");
            assert_eq!(icon, "▶");
        }
    }

    #[test]
    fn test_tool_type_and_icon_write() {
        for tool in &["edit", "write", "edit_file", "write_file"] {
            let (ty, icon) = tool_type_and_icon(tool);
            assert_eq!(ty, "tool_write");
            assert_eq!(icon, "◀");
        }
    }

    #[test]
    fn test_tool_type_and_icon_exec() {
        for tool in &["bash", "run_command"] {
            let (ty, icon) = tool_type_and_icon(tool);
            assert_eq!(ty, "tool_exec");
            assert_eq!(icon, "⚙");
        }
    }

    #[test]
    fn test_tool_type_and_icon_orch() {
        for tool in
            &["task", "invoke_subagent", "send_message", "manage_subagents"]
        {
            let (ty, icon) = tool_type_and_icon(tool);
            assert_eq!(ty, "tool_orch");
            assert_eq!(icon, "◈");
        }
    }

    #[test]
    fn test_tool_type_and_icon_other() {
        for tool in &[
            "unknown_tool",
            "webfetch",
            "update_steps",
            "ask_question",
            "manage_task",
            "mcp_github_search",
        ] {
            let (ty, icon) = tool_type_and_icon(tool);
            assert_eq!(ty, "tool_other");
            assert_eq!(icon, "◆");
        }
    }

    // ── resolve_log_path ───────────────────────────────────────────────────

    #[test]
    fn test_resolve_log_path_format() {
        // Resolves against the real ~/.zoo/log dir, which is absent in the
        // test environment → the lookup returns None (no unique match).
        let path = resolve_log_path("ses-001");
        assert_eq!(path, None);
    }
}
