//! End-to-end contract for frontmatter comments.
//!
//! `template` and `page create` must hand a page its lifecycle guidance, and
//! every command that writes a page afterwards must keep the comment lines
//! where the page puts them: `page set`, `supersede` and `check`.

use std::path::Path;
use std::process::{Command, Output};
use zwiki::document::PageDocument;

pub mod common;

/// Relation guidance block the templates carry.
const GUIDANCE: &str = concat!(
    "# 可选关系字段（按需取消注释填写，详见 SCHEMA.md）：\n",
    "# supersedes:\n",
    "#   - path: <domain>/concepts/old.md\n",
);

/// Run the binary with `args`.
fn zwiki(args: &[&str]) -> std::io::Result<Output> {
    Command::new(env!("CARGO_BIN_EXE_zwiki")).args(args).output()
}

/// Write `text` as the page at `root/rel`, creating the parent directory.
fn write_page(root: &Path, rel: &str, text: &str) -> std::io::Result<()> {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, text)
}

/// Page with the guidance block and an inline comment, next to untouched
/// authored body text.
fn commented_page(title: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: concept\ntags:\n  - permission\n\
         timestamp: 2099-01-01T00:00:00Z\n\
         description: 一句话摘要。 # 复查后更新\n\
         {GUIDANCE}---\n\n# {title}\n\n正文。\n"
    )
}

/// Page whose stored layout `check` must normalize, next to an inline
/// comment on an authored field.
fn flow_tags_page(title: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: concept\ntags: [permission]\n\
         timestamp: 2020-01-01T00:00:00Z\n\
         description: 一句话摘要。 # 复查后更新\n\
         {GUIDANCE}---\n\n# {title}\n\n正文。\n"
    )
}

/// Field names of the frontmatter in `text`, in the order they appear.
fn field_names(text: &str) -> Vec<&str> {
    text.lines()
        .skip(1)
        .take_while(|line| *line != "---")
        .filter(|line| !line.starts_with([' ', '#']))
        .filter_map(|line| line.split_once(':').map(|(k, _)| k))
        .collect()
}

#[test]
fn test_template_prints_the_guidance_block() -> ztest::TestResult {
    let output = zwiki(&["template", "concept"])?;
    assert!(output.status.success(), "template should print");
    let stdout = String::from_utf8(output.stdout)?;

    assert!(stdout.contains(GUIDANCE), "{stdout}");
    let document = PageDocument::parse(&stdout)?;
    assert_eq!(document.metadata.supersedes, None);
    assert!(document.metadata.extensions.is_empty());
    assert_eq!(document.render()?, stdout);
    Ok(())
}

#[test]
fn test_page_create_keeps_the_guidance_block() -> ztest::TestResult {
    let root = ztest::temp_dir("comments_create")?;
    common::write_bundle_manifest(&root)?;
    let output = zwiki(&[
        "--root",
        &root.to_string_lossy(),
        "page",
        "create",
        "--domain",
        "autodesign",
        "--type",
        "entity",
        "--title",
        "Coin: v2",
        "--slug",
        "coin-v2",
    ])?;
    assert!(
        output.status.success(),
        "create should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let content =
        std::fs::read_to_string(root.join("autodesign/entities/coin-v2.md"))?;

    assert!(content.contains(GUIDANCE), "{content}");
    let document = PageDocument::parse(&content)?;
    assert_eq!(document.metadata.title, "Coin: v2");
    assert_eq!(document.render()?, content);
    Ok(())
}

#[test]
fn test_supersede_keeps_comments_next_to_the_real_relation() -> ztest::TestResult
{
    let root = ztest::temp_dir("comments_supersede")?;
    common::write_bundle_manifest(&root)?;
    write_page(&root, "concepts/old.md", &commented_page("旧权限模型"))?;
    write_page(&root, "concepts/new.md", &commented_page("新权限模型"))?;

    let output = zwiki(&[
        "--root",
        &root.to_string_lossy(),
        "supersede",
        "--old",
        "concepts/old.md",
        "--new",
        "concepts/new.md",
        "--reason",
        "新结论取代旧结论",
    ])?;
    assert!(
        output.status.success(),
        "supersede should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let new_page = std::fs::read_to_string(root.join("concepts/new.md"))?;
    assert!(new_page.contains(GUIDANCE), "{new_page}");
    assert!(
        new_page.contains(
            "supersedes:\n  - path: concepts/old.md\n    reason: 新结论取代旧结论\n"
        ),
        "{new_page}"
    );
    assert_eq!(
        field_names(&new_page),
        ["title", "type", "tags", "timestamp", "description", "supersedes"]
    );
    assert!(new_page.ends_with("# 新权限模型\n\n正文。\n"), "{new_page}");

    let old_page = std::fs::read_to_string(root.join("concepts/old.md"))?;
    assert!(old_page.contains(GUIDANCE), "{old_page}");
    assert!(
        old_page.contains(
            "superseded_by:\n  - path: concepts/new.md\n    reason: 新结论取代旧结论\n"
        ),
        "{old_page}"
    );
    assert_eq!(
        field_names(&old_page),
        ["title", "type", "tags", "timestamp", "description", "superseded_by"]
    );
    assert!(old_page.ends_with("# 旧权限模型\n\n正文。\n"), "{old_page}");
    Ok(())
}

#[test]
fn test_page_set_keeps_comments() -> ztest::TestResult {
    let root = ztest::temp_dir("comments_set")?;
    common::write_bundle_manifest(&root)?;
    write_page(&root, "concepts/old.md", &commented_page("旧权限模型"))?;

    let output = zwiki(&[
        "--root",
        &root.to_string_lossy(),
        "page",
        "set",
        "concepts/old.md",
        "resource",
        "https://example.com/auth",
    ])?;
    assert!(
        output.status.success(),
        "page set should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let content = std::fs::read_to_string(root.join("concepts/old.md"))?;

    assert!(content.contains(GUIDANCE), "{content}");
    assert!(
        content.contains("description: 一句话摘要。 # 复查后更新\n"),
        "{content}"
    );
    assert!(
        content.contains("resource: https://example.com/auth\n"),
        "{content}"
    );
    assert_eq!(
        field_names(&content),
        ["title", "type", "tags", "timestamp", "description", "resource"]
    );
    assert!(content.ends_with("# 旧权限模型\n\n正文。\n"), "{content}");
    Ok(())
}

#[test]
fn test_check_keeps_comments_while_syncing_derived_content() -> ztest::TestResult
{
    let root = ztest::temp_dir("comments_check")?;
    common::write_bundle_manifest(&root)?;
    write_page(&root, "concepts/target.md", &commented_page("目标页面"))?;
    write_page(
        &root,
        "concepts/linker.md",
        &commented_page("引用页面")
            .replace("正文。", "见 [目标](concepts/target.md)。"),
    )?;

    let output = zwiki(&["--root", &root.to_string_lossy(), "check"])?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("`concepts/target.md` — 反向链接"),
        "check should sync the backlinks: {stdout}"
    );

    let content = std::fs::read_to_string(root.join("concepts/target.md"))?;
    assert!(content.contains(GUIDANCE), "{content}");
    assert!(
        content.contains("description: 一句话摘要。 # 复查后更新\n"),
        "{content}"
    );
    assert!(content.contains("## Backlinks\n"), "{content}");
    assert!(
        content.contains("- [引用页面](concepts/linker.md)\n"),
        "{content}"
    );
    assert_eq!(
        field_names(&content),
        ["title", "type", "tags", "timestamp", "description"]
    );
    Ok(())
}

#[test]
fn test_contradictions_keep_comments_next_to_the_real_records()
-> ztest::TestResult {
    let root = ztest::temp_dir("comments_contradictions")?;
    common::write_bundle_manifest(&root)?;
    write_page(&root, "concepts/alpha.md", &commented_page("甲页面"))?;
    write_page(&root, "concepts/beta.md", &commented_page("乙页面"))?;
    let pairs = concat!(
        "[{\"page_a\": \"concepts/alpha.md\", ",
        "\"page_b\": \"concepts/beta.md\", ",
        "\"claims\": [\"甲声称权限由 X 控制\"], ",
        "\"detected\": \"2026-07-02\", ",
        "\"resolution\": \"unresolved\"}]"
    );

    let mut child = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", &root.to_string_lossy(), "contradictions", "apply"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()?;
    std::io::Write::write_all(
        child.stdin.as_mut().ok_or("stdin")?,
        pairs.as_bytes(),
    )?;
    let output = child.wait_with_output()?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "apply should succeed: {stderr}");

    let content = std::fs::read_to_string(root.join("concepts/alpha.md"))?;
    assert!(content.contains(GUIDANCE), "{content}");
    assert!(content.contains("contradictions:\n"), "{content}");
    assert!(content.contains("  - path: concepts/beta.md\n"), "{content}");
    assert_eq!(
        field_names(&content),
        ["title", "type", "tags", "timestamp", "description", "contradictions"]
    );
    assert!(content.ends_with("# 甲页面\n\n正文。\n"), "{content}");
    Ok(())
}

#[test]
fn test_check_keeps_a_comment_while_normalizing_the_layout() -> ztest::TestResult
{
    let root = ztest::temp_dir("comments_check_format")?;
    common::write_bundle_manifest(&root)?;
    std::fs::create_dir_all(root.join("logs"))?;
    std::fs::write(root.join("logs").join(".gitkeep"), "")?;
    write_page(&root, "concepts/flow.md", &flow_tags_page("流式页面"))?;

    let output = zwiki(&["--root", &root.to_string_lossy(), "check"])?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("`concepts/flow.md` — 格式"),
        "check normalizes the stored layout: {stdout}"
    );

    let after = std::fs::read_to_string(root.join("concepts/flow.md"))?;
    assert!(
        after.contains("description: 一句话摘要。 # 复查后更新\n"),
        "the inline comment stays as written: {after}"
    );
    assert!(
        after.contains("tags:\n  - permission\n"),
        "the stored list is normalized: {after}"
    );
    assert!(
        after.contains("timestamp: 2020-01-01T00:00:00Z"),
        "check never rewrites the timestamp: {after}"
    );
    Ok(())
}

/// Page whose `tags` list carries a column-0 comment between two items.
/// No field owns the second item, so the layout cannot place it.
fn ambiguous_page(title: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: concept\ntags:\n  - permission\n\
         # 权限标签\n  - security\n\
         timestamp: 2099-01-01T00:00:00Z\n\
         ---\n\n# {title}\n\n正文。\n"
    )
}

#[test]
fn test_page_set_rejects_a_page_with_an_ambiguous_layout() -> ztest::TestResult
{
    let root = ztest::temp_dir("comments_set_ambiguous")?;
    common::write_bundle_manifest(&root)?;
    let before = ambiguous_page("歧义页面");
    write_page(&root, "concepts/ambiguous.md", &before)?;

    let output = zwiki(&[
        "--root",
        &root.to_string_lossy(),
        "page",
        "set",
        "concepts/ambiguous.md",
        "resource",
        "https://example.com/auth",
    ])?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "page set must fail: {stderr}");
    assert!(stderr.contains("布局"), "the failure names the layout: {stderr}");

    let after = std::fs::read_to_string(root.join("concepts/ambiguous.md"))?;
    assert_eq!(after, before, "a rejected write leaves the page as it was");
    Ok(())
}

#[test]
fn test_check_reports_an_ambiguous_layout() -> ztest::TestResult {
    let root = ztest::temp_dir("comments_check_ambiguous")?;
    common::write_bundle_manifest(&root)?;
    std::fs::create_dir_all(root.join("logs"))?;
    std::fs::write(root.join("logs").join(".gitkeep"), "")?;
    write_page(&root, "concepts/valid.md", &commented_page("正常页面"))?;
    let before = ambiguous_page("歧义页面");
    write_page(&root, "concepts/ambiguous.md", &before)?;

    let output =
        zwiki(&["--root", &root.to_string_lossy(), "check", "--json"])?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "check must fail: {stderr}");
    assert!(stderr.contains("concepts/ambiguous.md"), "{stderr}");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let report: serde_json::Value = serde_json::from_str(&stdout)?;
    let issues = report["issues"].as_array().ok_or("issues is an array")?;
    let invalid: Vec<&serde_json::Value> =
        issues.iter().filter(|issue| issue["rule"] == "page_invalid").collect();

    assert_eq!(invalid.len(), 1, "one explicit page_invalid issue: {stdout}");
    assert_eq!(invalid[0]["path"], "concepts/ambiguous.md");
    assert!(
        invalid[0]["details"]["error"]
            .as_str()
            .is_some_and(|error| error.contains("布局")),
        "the issue names the layout: {stdout}"
    );

    let after = std::fs::read_to_string(root.join("concepts/ambiguous.md"))?;
    assert_eq!(after, before, "check must not rewrite the page");
    Ok(())
}
