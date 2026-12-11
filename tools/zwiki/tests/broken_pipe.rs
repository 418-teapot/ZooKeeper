//! Integration test: commands that print large output must exit cleanly when
//! the reader closes the pipe early (EPIPE) instead of panicking.

use std::process::{Command, Stdio};

pub mod common;

/// Run `zwiki` with `args`, close the stdout read end immediately, and assert
/// the process exits cleanly without a panic on stderr.
fn assert_clean_broken_pipe(args: &[&str]) -> ztest::TestResult {
    let mut child = Command::new(env!("CARGO_BIN_EXE_zwiki"))
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;

    drop(child.stdout.take());

    let output = child.wait_with_output()?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        !stderr.contains("panicked") && !stderr.contains("Broken pipe"),
        "stderr must be clean for {args:?}, got: {stderr}"
    );
    assert_eq!(
        output.status.code(),
        Some(0),
        "expected exit 0 for {args:?}, got {:?} (stderr: {stderr})",
        output.status
    );
    Ok(())
}

#[test]
fn schema_exits_cleanly_on_broken_pipe() -> ztest::TestResult {
    assert_clean_broken_pipe(&["schema"])
}

#[test]
fn template_exits_cleanly_on_broken_pipe() -> ztest::TestResult {
    assert_clean_broken_pipe(&["template", "concept"])
}

#[test]
fn check_exits_cleanly_on_broken_pipe() -> ztest::TestResult {
    let root = ztest::temp_dir("check")?;
    common::write_bundle_manifest(&root)?;
    assert_clean_broken_pipe(&[
        "--root",
        root.to_string_lossy().as_ref(),
        "check",
    ])
}

#[test]
fn page_show_exits_cleanly_on_broken_pipe() -> ztest::TestResult {
    let root = ztest::temp_dir("page_show")?;
    common::write_bundle_manifest(&root)?;
    let concepts = root.join("concepts");
    std::fs::create_dir_all(&concepts)?;
    std::fs::write(
        concepts.join("foo.md"),
        "---\ntitle: Foo\ntype: concept\ntags: []\n\
         timestamp: 2026-07-01T00:00:00Z\n---\n\n# Foo\n",
    )?;
    assert_clean_broken_pipe(&[
        "--root",
        root.to_string_lossy().as_ref(),
        "page",
        "show",
        "concepts/foo.md",
        "--backlinks",
    ])
}
