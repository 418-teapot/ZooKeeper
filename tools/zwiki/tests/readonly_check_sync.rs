//! Integration test: `zwiki check` on an installed store (a root carrying
//! `zwiki.lock`) or on an aggregate root containing an installed bundle
//! skips derived-metadata writes inside bundles (backlinks) and notes the
//! skip.  A writable root check would instead rewrite `page_b.md` (add a
//! `## Backlinks` section), so the two behaviors are distinguishable.

use std::path::PathBuf;
use std::process::Command;

use ztest::TestResult;

pub mod common;

fn page(title: &str, body: &str) -> String {
    format!(
        "---\ntitle: {title}\ntype: concept\ntimestamp: 2026-01-01T00:00:00Z\n\
         tags: []\n\
         ---\n\n# {title}\n\n{body}\n"
    )
}

#[test]
fn test_check_on_store_root_skips_derived_sync() -> TestResult {
    let base = ztest::temp_dir("check_bundles_readonly")?;
    std::fs::write(base.join("zwiki.lock"), "bundles = []\n")?;
    let bundle = base.join("core");
    std::fs::create_dir_all(&bundle)?;
    common::write_bundle_manifest(&bundle)?;

    let page_b = page("Page B", "Body of page B.");
    std::fs::write(bundle.join("page_b.md"), &page_b)?;

    // page_a links to page_b; a writable check would add a `## Backlinks`
    // section to page_b.
    let page_a =
        page("Page A", "See [Page B](page_b.md) for related information.");
    let page_a_path = bundle.join("page_a.md");
    std::fs::write(&page_a_path, &page_a)?;

    let output = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", base.to_string_lossy().as_ref(), "check"])
        .output()?;

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("只读根"),
        "check should note the read-only root: {stderr}"
    );

    let after_a = std::fs::read_to_string(&page_a_path)?;
    assert_eq!(after_a, page_a, "read-only check must not rewrite page_a");

    let after_b = std::fs::read_to_string(bundle.join("page_b.md"))?;
    assert_eq!(after_b, page_b, "read-only check must not rewrite page_b");
    assert!(!after_b.contains("## Backlinks"), "no derived backlinks written");
    Ok(())
}

#[test]
fn test_check_on_store_root_json_marks_read_only() -> TestResult {
    let base = ztest::temp_dir("check_bundles_readonly_json")?;
    std::fs::write(base.join("zwiki.lock"), "bundles = []\n")?;
    let bundle = base.join("core");
    std::fs::create_dir_all(&bundle)?;
    common::write_bundle_manifest(&bundle)?;
    std::fs::write(bundle.join("page.md"), page("P", "Some body text."))?;

    let output = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", base.to_string_lossy().as_ref(), "check", "--json"])
        .output()?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("\"read_only\": true"),
        "json should flag a read-only root: {stdout}"
    );
    Ok(())
}

#[test]
fn test_aggregate_root_check_skips_bundle_pages() -> TestResult {
    let base = ztest::temp_dir("aggregate_readonly_pages")?;
    let bundle = base.join("core").join("concepts");
    std::fs::create_dir_all(&bundle)?;
    common::write_bundle_manifest(&base.join("core"))?;

    // Both bundle pages are link targets/sources the derived-metadata sync
    // would rewrite on a writable root.
    let page_b = page("Page B", "Body of page B with enough text.");
    let page_b_path = bundle.join("page_b.md");
    std::fs::write(&page_b_path, &page_b)?;

    let page_a = page(
        "Page A",
        "See [Page B](concepts/page_b.md) for related information.",
    );
    let page_a_path = bundle.join("page_a.md");
    std::fs::write(&page_a_path, &page_a)?;

    // A writable page outside the bundle that links into it.
    let notes_dir = base.join("notes").join("concepts");
    std::fs::create_dir_all(&notes_dir)?;
    std::fs::write(
        notes_dir.join("notes.md"),
        page("Notes", "See [Page B](concepts/page_b.md)."),
    )?;

    let output = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", base.to_string_lossy().as_ref(), "check"])
        .output()?;

    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("已跳过"),
        "check should report skipped bundle pages: {stderr}"
    );

    let after_a = std::fs::read_to_string(&page_a_path)?;
    assert_eq!(after_a, page_a, "bundle page_a must not be rewritten");
    let after_b = std::fs::read_to_string(&page_b_path)?;
    assert_eq!(after_b, page_b, "bundle page_b must not be rewritten");
    assert!(!after_b.contains("## Backlinks"), "no derived backlinks");
    Ok(())
}

#[test]
fn test_check_on_store_root_skips_all_writes() -> TestResult {
    // A store root carries `zwiki.lock`, so `check` must never write derived
    // metadata or regenerate indexes for stray non-hidden directories.
    let store = ztest::temp_dir("check_store_readonly")?;
    std::fs::create_dir_all(store.join("concepts"))?;
    let bundle = store.join("core");
    std::fs::create_dir_all(bundle.join("concepts"))?;
    common::write_bundle_manifest(&bundle)?;
    std::fs::write(
        bundle.join("concepts/linker.md"),
        page("Linker", "See [Target](concepts/target.md)."),
    )?;
    std::fs::write(
        bundle.join("concepts/target.md"),
        page("Target", "Body of target page."),
    )?;
    std::fs::write(store.join("zwiki.lock"), "bundles = []\n")?;

    let before = snapshot(&store)?;

    let output = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", store.to_string_lossy().as_ref(), "check", "--json"])
        .output()?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("\"read_only\": true"),
        "store root must be reported read-only: {stdout}"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("只读根"),
        "check should note the read-only store root: {stderr}"
    );

    assert_eq!(snapshot(&store)?, before, "store root must not be written");
    assert!(
        !store.join("concepts/index.md").exists(),
        "no index should be generated in a store root"
    );
    Ok(())
}

/// Snapshot every file under `dir` as `(relative path, contents)` pairs.
fn snapshot(dir: &std::path::Path) -> std::io::Result<Vec<(PathBuf, String)>> {
    let mut files: Vec<(PathBuf, String)> = walk(dir, dir)?;
    files.sort();
    Ok(files)
}

fn walk(
    root: &std::path::Path,
    dir: &std::path::Path,
) -> std::io::Result<Vec<(PathBuf, String)>> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk(root, &path)?);
        } else {
            let rel = path
                .strip_prefix(root)
                .map_err(std::io::Error::other)?
                .to_path_buf();
            let contents = std::fs::read_to_string(&path).unwrap_or_default();
            out.push((rel, contents));
        }
    }
    Ok(out)
}

#[test]
fn test_check_places_backlinks_without_old_anchors() -> TestResult {
    let root = ztest::temp_dir("check_backlinks_no_anchors")?;
    common::write_bundle_manifest(&root)?;
    std::fs::create_dir_all(root.join("concepts"))?;
    // Neither page carries a `## Details` / `## References` anchor.
    std::fs::write(
        root.join("concepts/target.md"),
        page("Target", "Some body text."),
    )?;
    std::fs::write(
        root.join("concepts/linker.md"),
        page("Linker", "See [Target](concepts/target.md)."),
    )?;

    let plain = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", root.to_string_lossy().as_ref(), "check"])
        .output()?;
    let plain_stdout = String::from_utf8_lossy(&plain.stdout);
    assert!(
        plain_stdout.contains("`concepts/target.md` — 反向链接"),
        "plain check should report the sync: {plain_stdout}"
    );

    // The generated region sits at the end of the body, with no invented
    // anchor section.
    let synced = std::fs::read_to_string(root.join("concepts/target.md"))?;
    assert!(
        synced.contains("## Backlinks"),
        "backlinks region should be written: {synced}"
    );
    assert!(
        synced.contains("- [Linker](concepts/linker.md)"),
        "backlinks region should list the referrer: {synced}"
    );
    assert!(
        !synced.contains("## Details") && !synced.contains("## References"),
        "check must not invent an anchor section: {synced}"
    );

    // A second run finds nothing to write.
    let again = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", root.to_string_lossy().as_ref(), "check"])
        .output()?;
    let again_stdout = String::from_utf8_lossy(&again.stdout);
    assert!(
        !again_stdout.contains("变更（"),
        "an unchanged sync must not rewrite pages: {again_stdout}"
    );

    // A synchronized root reports no applied change.
    let json = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(["--root", root.to_string_lossy().as_ref(), "check", "--json"])
        .output()?;
    let json_stdout = String::from_utf8_lossy(&json.stdout);
    assert!(
        json_stdout.contains("\"read_only\": false"),
        "json check reports a writable root: {json_stdout}"
    );
    assert!(
        json_stdout.contains("\"changes\": []"),
        "a synchronized root lists no change: {json_stdout}"
    );
    Ok(())
}
