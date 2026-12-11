//! Log append operations for the wiki change log.

use std::fs;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

/// Normalize a wiki path: strip the `wiki/` prefix if present.
fn normalize_path(path: &str) -> String {
    path.strip_prefix("wiki/")
        .map_or_else(|| path.to_string(), ToString::to_string)
}

/// Map action names to Chinese verbs.
fn action_to_chinese(action: &str) -> &str {
    match action {
        "create" => "创建",
        "edit" => "编辑",
        "ingest" => "摄入",
        "update" => "更新",
        "delete" => "删除",
        "move" => "移动",
        other => other,
    }
}

/// Format a single log entry line (OKF §7 prose style).
///
/// Returns a markdown bullet like `* **创建**: <path> — <note>`.
fn format_entry(path: &str, action: &str, note: &str) -> String {
    let verb = action_to_chinese(action);
    if note.is_empty() {
        format!("* **{verb}**: {path}")
    } else {
        format!("* **{verb}**: {path} — {note}")
    }
}

/// Collapse a multi-line note into a single line.
///
/// Line breaks (`\n` / `\r\n`) become a single space and empty segments
/// are dropped, so a note never splits its log entry across lines or
/// introduces a spurious `## ` section boundary.
fn flatten_note(note: &str) -> String {
    note.split(['\n', '\r'])
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Insert a new entry line into the log content under the right date group.
///
/// If a `## YYYY-MM-DD` section for `date` already exists the entry is
/// appended to that section.  Otherwise a new section is created after the
/// `# 目录更新日志` title (or at the top if the title is missing).
fn insert_entry(content: &str, date: &str, entry_line: &str) -> String {
    let title = "# 目录更新日志";
    let date_header = format!("## {date}");

    // Empty content → create fresh file structure
    if content.trim().is_empty() {
        return format!("{title}\n\n{date_header}\n\n{entry_line}\n");
    }

    let mut lines: Vec<&str> = content.lines().collect();

    // Check if today's section already exists
    if let Some(section_idx) = lines.iter().position(|l| *l == date_header) {
        // Find where this section ends (next `## ` line or end of file)
        let after_section = lines[section_idx + 1..]
            .iter()
            .position(|l| l.starts_with("## "))
            .map_or(lines.len(), |i| section_idx + 1 + i);

        // Append entry at the end of this section,
        // skipping trailing blank lines so the entry
        // stays with its group and the inter-group
        // blank line separator is preserved.
        let mut insert_at = after_section;
        while insert_at > section_idx + 1 && lines[insert_at - 1].is_empty() {
            insert_at -= 1;
        }
        lines.insert(insert_at, entry_line);
    } else {
        // New date section — insert after the title, before existing sections
        let title_idx = lines.iter().position(|l| *l == title);

        if let Some(idx) = title_idx {
            // Find first existing `## ` section after the title
            let first_section = lines[idx + 1..]
                .iter()
                .position(|l| l.starts_with("## "))
                .map_or(lines.len(), |i| idx + 1 + i);

            // Insert: blank line separator, entry, blank line after
            // date header, then date header
            // (reverse order because Vec::insert shifts right)
            if first_section < lines.len() {
                lines.insert(first_section, ""); // blank line before old sections
            }
            lines.insert(first_section, entry_line);
            lines.insert(first_section, ""); // blank line after date header
            lines.insert(first_section, &date_header);
        } else {
            // No title found — prepend everything
            lines.insert(0, entry_line);
            lines.insert(0, ""); // blank line after date header
            lines.insert(0, &date_header);
            lines.insert(0, "");
            lines.insert(0, title);
        }
    }

    lines.join("\n") + "\n"
}

/// Append a structured log entry under an explicit wiki root.
pub fn add_entry_at(
    wiki_root: &Path,
    path: &str,
    action: &str,
    note: Option<&str>,
) -> Result<(), String> {
    let year_month = chrono::Utc::now().format("%Y-%m").to_string();
    let log_path: PathBuf =
        wiki_root.join("logs").join(format!("{year_month}.md"));

    // Normalize path (strip wiki/ prefix)
    let path = normalize_path(path);

    // Keep the full note text but flatten it onto a single line
    let note = note.map_or_else(String::new, flatten_note);

    // Format entry
    let entry = format_entry(&path, action, &note);

    let today = chrono::Utc::now().format("%Y-%m-%d").to_string();

    // Create parent directory if needed
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("无法创建日志目录: {e}"))?;
    }

    // Open (or create) and acquire exclusive file lock
    let mut file = zutil::fileio::acquire_file_lock(&log_path)
        .map_err(|e| format!("无法获取文件锁: {e}"))?;

    // Read existing content
    let mut content = String::new();
    file.read_to_string(&mut content)
        .map_err(|e| format!("无法读取日志文件: {e}"))?;

    // Build new content with OKF §7 date grouping
    let new_content = insert_entry(&content, &today, &entry);

    // Seek to beginning
    file.seek(std::io::SeekFrom::Start(0))
        .map_err(|e| format!("无法定位文件: {e}"))?;

    // Write new content
    file.write_all(new_content.as_bytes())
        .map_err(|e| format!("无法写入日志文件: {e}"))?;

    // Truncate any remaining old data
    file.set_len(new_content.len() as u64)
        .map_err(|e| format!("无法截断文件: {e}"))?;

    // Release exclusive file lock on drop
    drop(file);

    Ok(())
}

/// Append a structured `move` log entry recording `old_rel → new_rel`.
///
/// The rendered line is `* **移动**: old_rel → new_rel` (optionally with
/// `— <note>`), keeping the origin and destination of the move in one
/// machine-readable structure rather than a free-text edit.
pub fn add_move_entry_at(
    wiki_root: &Path,
    old_rel: &str,
    new_rel: &str,
    note: Option<&str>,
) -> Result<(), String> {
    let path = format!("{old_rel} → {new_rel}");
    add_entry_at(wiki_root, &path, "move", note)
}

// ===========================================================================
// Tests
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::testutil::temp_dir;
    use std::fs;
    use std::path::PathBuf;

    /// Return the monthly log path expected by `add_entry_at`.
    fn monthly_log_path(root: &Path) -> PathBuf {
        let year_month = chrono::Utc::now().format("%Y-%m").to_string();
        root.join("logs").join(format!("{year_month}.md"))
    }

    // -------------------------------------------------------------------
    // normalize_path
    // -------------------------------------------------------------------

    #[test]
    fn test_normalize_path_strips_wiki_prefix() {
        assert_eq!(normalize_path("wiki/concepts/foo.md"), "concepts/foo.md");
    }

    #[test]
    fn test_normalize_path_no_prefix() {
        assert_eq!(normalize_path("concepts/foo.md"), "concepts/foo.md");
    }

    // -------------------------------------------------------------------
    // action_to_chinese
    // -------------------------------------------------------------------

    #[test]
    fn test_action_to_chinese_known() {
        assert_eq!(action_to_chinese("create"), "创建");
        assert_eq!(action_to_chinese("edit"), "编辑");
        assert_eq!(action_to_chinese("ingest"), "摄入");
        assert_eq!(action_to_chinese("update"), "更新");
        assert_eq!(action_to_chinese("delete"), "删除");
        assert_eq!(action_to_chinese("move"), "移动");
    }

    #[test]
    fn test_action_to_chinese_unknown() {
        assert_eq!(action_to_chinese("unknown"), "unknown");
        assert_eq!(action_to_chinese("review"), "review");
    }

    // -------------------------------------------------------------------
    // format_entry
    // -------------------------------------------------------------------

    #[test]
    fn test_format_entry_with_note() {
        let result = format_entry("concepts/foo.md", "create", "test note");
        assert_eq!(result, "* **创建**: concepts/foo.md — test note");
    }

    #[test]
    fn test_format_entry_without_note() {
        let result = format_entry("concepts/foo.md", "create", "");
        assert_eq!(result, "* **创建**: concepts/foo.md");
    }

    #[test]
    fn test_format_entry_unknown_action() {
        let result = format_entry("concepts/foo.md", "review", "needs review");
        assert_eq!(result, "* **review**: concepts/foo.md — needs review");
    }

    // -------------------------------------------------------------------
    // insert_entry
    // -------------------------------------------------------------------

    // -------------------------------------------------------------------
    // flatten_note
    // -------------------------------------------------------------------

    #[test]
    fn test_flatten_note_single_line_unchanged() {
        assert_eq!(flatten_note("plain note"), "plain note");
    }

    #[test]
    fn test_flatten_note_collapses_line_breaks() {
        assert_eq!(flatten_note("a\nb"), "a b");
        assert_eq!(flatten_note("a\r\nb"), "a b");
        assert_eq!(flatten_note("a\n\nb"), "a b");
        assert_eq!(flatten_note("a\nb\r\nc"), "a b c");
    }

    // -------------------------------------------------------------------
    // insert_entry
    // -------------------------------------------------------------------

    #[test]
    fn test_insert_entry_empty_content() {
        let result = insert_entry("", "2026-06-19", "* **创建**: test.md");
        assert_eq!(
            result,
            "# 目录更新日志\n\n## 2026-06-19\n\n* **创建**: test.md\n"
        );
    }

    #[test]
    fn test_insert_entry_appends_to_existing_section() {
        let content =
            "# 目录更新日志\n\n## 2026-06-19\n* **创建**: first.md — first\n";
        let result = insert_entry(
            content,
            "2026-06-19",
            "* **创建**: second.md — second",
        );
        assert_eq!(
            result,
            "# 目录更新日志\n\n## 2026-06-19\n* **创建**: first.md — first\n* **创建**: second.md — second\n"
        );
    }

    #[test]
    fn test_insert_entry_creates_new_section() {
        let content =
            "# 目录更新日志\n\n## 2026-06-18\n* **创建**: old.md — old\n";
        let result =
            insert_entry(content, "2026-06-19", "* **创建**: new.md — new");
        assert_eq!(
            result,
            "# 目录更新日志\n\n## 2026-06-19\n\n* **创建**: new.md — new\n\n## 2026-06-18\n* **创建**: old.md — old\n"
        );
    }

    #[test]
    fn test_insert_entry_no_title() {
        let content = "## 2026-06-18\n* **创建**: old.md\n";
        let result = insert_entry(content, "2026-06-19", "* **创建**: new.md");
        assert!(result.starts_with(
            "# 目录更新日志\n\n## 2026-06-19\n\n* **创建**: new.md\n"
        ));
        assert!(result.contains("## 2026-06-18\n* **创建**: old.md"));
    }

    #[test]
    fn test_insert_entry_append_with_trailing_blank_lines() {
        // Existing section with trailing blank line before next section
        let content = "# 目录更新日志\n\n## 2026-06-19\n* **创建**: first.md — first\n\n## 2026-06-18\n* **创建**: old.md — old\n";
        let result = insert_entry(
            content,
            "2026-06-19",
            "* **创建**: second.md — second",
        );
        // The new entry should be grouped with its date section,
        // before the inter-group blank line
        let expected = "# 目录更新日志\n\n## 2026-06-19\n* **创建**: first.md — first\n* **创建**: second.md — second\n\n## 2026-06-18\n* **创建**: old.md — old\n";
        assert_eq!(result, expected);
    }

    // -------------------------------------------------------------------
    // add_entry
    // -------------------------------------------------------------------

    #[test]
    fn test_add_entry_creates_file() -> ztest::TestResult {
        let wiki = temp_dir("creates_file")?;

        add_entry_at(&wiki, "concepts/test.md", "create", Some("test note"))?;

        let log_path = monthly_log_path(&wiki);
        assert!(log_path.exists(), "monthly log should exist");

        let content = fs::read_to_string(&log_path)?;
        assert!(
            content.contains("# 目录更新日志"),
            "should contain title: {content}"
        );
        assert!(
            content.contains("* **创建**: concepts/test.md — test note"),
            "log entry not found in: {content}"
        );
        Ok(())
    }

    #[test]
    fn test_add_entry_format_correct() -> ztest::TestResult {
        let wiki = temp_dir("format_correct")?;

        add_entry_at(
            &wiki,
            "entities/foo.md",
            "edit",
            Some("updated description"),
        )?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        assert!(
            content.starts_with("# 目录更新日志"),
            "should start with title: {content}"
        );
        assert!(
            content.contains("## "),
            "should contain date group: {content}"
        );
        assert!(
            content
                .contains("* **编辑**: entities/foo.md — updated description"),
            "entry content mismatch: {content}"
        );
        Ok(())
    }

    #[test]
    fn test_add_entry_keeps_long_note_intact() -> ztest::TestResult {
        let wiki = temp_dir("note_intact")?;

        let long_note = "x".repeat(100);
        add_entry_at(&wiki, "concepts/test.md", "edit", Some(&long_note))?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        assert!(
            content.contains(&long_note),
            "should contain full note: {content}"
        );
        assert!(
            !content.contains('…'),
            "note should not be truncated: {content}"
        );
        Ok(())
    }

    #[test]
    fn test_add_entry_path_normalized() -> ztest::TestResult {
        let wiki = temp_dir("path_normalized")?;

        add_entry_at(
            &wiki,
            "wiki/concepts/test.md",
            "create",
            Some("via prefix"),
        )?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        assert!(
            content.contains("concepts/test.md"),
            "path should be normalized: {content}"
        );
        assert!(
            !content.contains("wiki/concepts/test.md"),
            "path should NOT have wiki/ prefix"
        );
        Ok(())
    }

    #[test]
    fn test_add_entry_flattens_multiline_note() -> ztest::TestResult {
        let wiki = temp_dir("flatten_multiline_note")?;

        add_entry_at(
            &wiki,
            "concepts/test.md",
            "edit",
            Some("first line\n## 1999-01-01\nsecond line"),
        )?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;

        let entry_lines: Vec<&str> = content
            .lines()
            .filter(|l| l.contains("concepts/test.md"))
            .collect();
        assert_eq!(
            entry_lines.len(),
            1,
            "entry must be a single line: {content}"
        );
        assert_eq!(
            entry_lines[0],
            "* **编辑**: concepts/test.md — first line ## 1999-01-01 second line"
        );

        assert!(
            !content.contains("\n## 1999-01-01"),
            "note heading must not leak into the log: {content}"
        );
        Ok(())
    }

    #[test]
    fn test_multiline_note_does_not_break_followup_entries() -> ztest::TestResult
    {
        let wiki = temp_dir("flatten_followup")?;

        add_entry_at(&wiki, "first.md", "create", Some("line one\nline two"))?;
        add_entry_at(&wiki, "second.md", "create", Some("plain"))?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        let lines: Vec<&str> = content.lines().collect();

        let sections = lines.iter().filter(|l| l.starts_with("## ")).count();
        assert_eq!(sections, 1, "only one date section expected: {content}");

        let first_idx = lines
            .iter()
            .position(|l| l.contains("first.md"))
            .ok_or("missing first entry")?;
        let second_idx = lines
            .iter()
            .position(|l| l.contains("second.md"))
            .ok_or("missing second entry")?;
        assert_eq!(
            second_idx,
            first_idx + 1,
            "second entry should directly follow the first: {content}"
        );
        Ok(())
    }

    #[test]
    fn test_add_move_entry_at_structured() -> ztest::TestResult {
        let wiki = temp_dir("move_entry")?;

        add_move_entry_at(
            &wiki,
            "concepts/foo.md",
            "shared/concepts/bar.md",
            None,
        )?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        assert!(
            content.contains(
                "* **移动**: concepts/foo.md → shared/concepts/bar.md"
            ),
            "move entry should record old → new: {content}"
        );
        Ok(())
    }

    #[test]
    fn test_add_move_entry_at_with_note() -> ztest::TestResult {
        let wiki = temp_dir("move_entry_note")?;

        add_move_entry_at(
            &wiki,
            "concepts/foo.md",
            "concepts/bar.md",
            Some("领域拆分"),
        )?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        assert!(
            content.contains(
                "* **移动**: concepts/foo.md → concepts/bar.md — 领域拆分"
            ),
            "move entry should keep the note: {content}"
        );
        Ok(())
    }

    #[test]
    fn test_add_entry_same_day_grouping() -> ztest::TestResult {
        let wiki = temp_dir("same_day_grouping")?;

        add_entry_at(&wiki, "first.md", "create", Some("first"))?;
        add_entry_at(&wiki, "second.md", "create", Some("second"))?;

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        assert!(
            content.contains("* **创建**: first.md — first"),
            "first entry missing"
        );
        assert!(
            content.contains("* **创建**: second.md — second"),
            "second entry missing"
        );
        let lines: Vec<&str> = content.lines().collect();
        let date_idx = lines
            .iter()
            .position(|l| l.starts_with("## "))
            .ok_or("missing date heading")?;
        assert!(
            lines[date_idx + 2].contains("first.md"),
            "first entry should be first in group: {lines:?}"
        );
        assert!(
            lines[date_idx + 3].contains("second.md"),
            "second entry should be second in group: {lines:?}"
        );
        Ok(())
    }

    #[test]
    fn test_add_entry_concurrent_writes_preserve_all_entries()
    -> ztest::TestResult {
        use std::sync::{Arc, Barrier};

        let wiki = temp_dir("concurrent_log")?;
        let count = 8;
        let barrier = Arc::new(Barrier::new(count));
        let mut handles = Vec::with_capacity(count);

        for i in 0..count {
            let root = wiki.clone();
            let b = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                b.wait();
                add_entry_at(
                    &root,
                    &format!("concepts/p-{i}.md"),
                    "create",
                    Some(&format!("note-{i}")),
                )
            }));
        }

        for handle in handles {
            let res = handle.join().map_err(|_| "worker thread panicked")?;
            res?;
        }

        let content = fs::read_to_string(monthly_log_path(&wiki))?;
        for i in 0..count {
            let expected = format!("* **创建**: concepts/p-{i}.md — note-{i}");
            assert!(
                content.contains(&expected),
                "missing entry {expected} in:\n{content}"
            );
        }
        assert_eq!(
            content.lines().filter(|l| l.starts_with("## ")).count(),
            1,
            "all concurrent entries should share one date section: {content}"
        );
        Ok(())
    }
}
