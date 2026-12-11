//! Integration test: verify `zwiki page` commands (show, set, unset, create,
//! move), path normalization, and read-only root rejection.
//!
//! Uses `env!("CARGO_BIN_EXE_zwiki")` which cargo sets for integration
//! tests, guaranteeing a freshly-built binary (no stale-binary flakiness).

use std::path::{Path, PathBuf};
use std::process::Command;

use ztest::TestResult;

pub mod common;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Create a minimal writable wiki root at `dir` with a few pages.
fn make_wiki(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    // Bundle manifest marks this as a writable bundle source.
    common::write_bundle_manifest(dir)?;
    // Domain subdirectories.
    for sub in &["concepts", "entities", "sources/adr", "analysis", "syntheses"]
    {
        std::fs::create_dir_all(dir.join(sub))?;
    }
    // A page for set/unset/show tests.
    std::fs::write(
        dir.join("concepts").join("test-page.md"),
        "---\ntitle: Test Page\ntype: concept\ndescription: 摘要\n\
         timestamp: 2026-07-01T00:00:00Z\ntags: []\n---\n\n\
         # Test Page\n\nContent here.\n",
    )?;
    // A second page that links to test-page (for backlinks).
    std::fs::write(
        dir.join("concepts").join("linker.md"),
        "---\ntitle: Linker\ntype: concept\ntags: []\n\
         timestamp: 2026-07-01T00:00:00Z\n---\n\n\
         # Linker\n\nSee [Test Page](concepts/test-page.md).\n",
    )?;
    Ok(())
}

/// `doc.md` on the read-only root, carrying `title: Doc` frontmatter so
/// `page show --property title` resolves against it.
const DOC_MD: &str = "---\ntitle: Doc\ntype: concept\ntimestamp: 2026-01-01T00:00:00Z\n---\n\n\
     # Doc\n";

/// Assert that a zwiki command succeeds (exit 0).
fn assert_ok(bin: &Path, args: &[&str], label: &str) -> std::io::Result<()> {
    let output = Command::new(bin).args(args).output()?;
    assert!(
        output.status.success(),
        "{label} should succeed.\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    Ok(())
}

/// Assert that a zwiki command fails with exit != 0 and stderr contains
/// the Chinese rejection message (for read-only root).
fn assert_rejected(
    bin: &Path,
    args: &[&str],
    label: &str,
) -> std::io::Result<()> {
    let output = Command::new(bin).args(args).output()?;
    assert!(!output.status.success(), "{label} should fail on readonly root");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("不支持"),
        "stderr for {label} should contain Chinese rejection: {stderr}"
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

#[test]
fn test_page_show_reads_full_content() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_show_reads")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
        ])
        .output()?;
    assert!(output.status.success(), "page show should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("title: Test Page"), "should show frontmatter");
    assert!(stdout.contains("# Test Page"), "should show body");
    Ok(())
}

#[test]
fn test_page_show_with_property() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_show_prop")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--property",
            "description",
        ])
        .output()?;
    assert!(output.status.success(), "page show --property should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "摘要");
    Ok(())
}

#[test]
fn test_page_show_with_outline() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_show_outline")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--outline",
        ])
        .output()?;
    assert!(output.status.success(), "page show --outline should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    // The test page has only an H1, so outline should be empty.
    assert_eq!(stdout.trim(), "");
    Ok(())
}

#[test]
fn test_page_show_with_backlinks() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_show_bl")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--backlinks",
        ])
        .output()?;
    assert!(output.status.success(), "page show --backlinks should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("Test Page"), "should mention the target page");
    assert!(stdout.contains("Linker"), "should mention the linker page");
    Ok(())
}

#[test]
fn test_page_set_and_get() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_set_get")?;
    make_wiki(&wiki)?;

    // Set the description -> a new summary.
    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "set",
            "concepts/test-page.md",
            "description",
            "新的摘要",
        ],
        "page set description",
    )?;

    // Verify via page show --property.
    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--property",
            "description",
        ])
        .output()?;
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "新的摘要", "the description should change");
    Ok(())
}

#[test]
fn test_page_set_title_keeps_colon_as_text() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_set_title_colon")?;
    make_wiki(&wiki)?;
    let page = wiki.join("concepts").join("test-page.md");

    let set_title = |value: &str| {
        Command::new(&bin)
            .args([
                "--root",
                &wiki.to_string_lossy(),
                "page",
                "set",
                "concepts/test-page.md",
                "title",
                value,
            ])
            .output()
    };
    let output = set_title("Coin: v2")?;
    assert!(
        output.status.success(),
        "title with a colon should be accepted.\nstderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let shown = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(shown.status.success(), "page show --property should succeed");
    assert_eq!(String::from_utf8_lossy(&shown.stdout).trim(), "Coin: v2");

    let text = std::fs::read_to_string(&page)?;
    assert!(
        text.contains("# Test Page\n\nContent here.\n"),
        "body should stay unchanged:\n{text}"
    );

    // The same value again leaves the bytes untouched.
    let output = set_title("Coin: v2")?;
    assert!(output.status.success(), "repeat set should succeed");
    assert_eq!(std::fs::read_to_string(&page)?, text);
    Ok(())
}

#[test]
fn test_page_set_string_field_keeps_number_shape() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_set_number_shape")?;
    make_wiki(&wiki)?;

    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "set",
            "concepts/test-page.md",
            "title",
            "12345",
        ],
        "page set number-shaped title",
    )?;
    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "set",
            "concepts/test-page.md",
            "description",
            "2026",
        ],
        "page set number-shaped description",
    )?;

    for (property, expected) in [("title", "12345"), ("description", "2026")] {
        let output = Command::new(&bin)
            .args([
                "--root",
                &wiki.to_string_lossy(),
                "page",
                "show",
                "concepts/test-page.md",
                "--property",
                property,
            ])
            .output()?;
        assert!(output.status.success(), "page show {property}");
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            expected,
            "{property} should keep the text as written"
        );
    }
    Ok(())
}

#[test]
fn test_page_set_rejects_wrong_value_types() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_set_wrong_types")?;
    make_wiki(&wiki)?;
    let page = wiki.join("concepts").join("test-page.md");
    let before = std::fs::read_to_string(&page)?;

    for (property, value) in [("tags", "not-a-list"), ("sources", "not-a-list")]
    {
        let output = Command::new(&bin)
            .args([
                "--root",
                &wiki.to_string_lossy(),
                "page",
                "set",
                "concepts/test-page.md",
                property,
                value,
            ])
            .output()?;
        assert!(
            !output.status.success(),
            "{property}={value} should be rejected"
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(property), "stderr names the field: {stderr}");
        assert_eq!(
            std::fs::read_to_string(&page)?,
            before,
            "a rejected value leaves the page unchanged"
        );
    }
    Ok(())
}

#[test]
fn test_page_set_extension_field_decodes_yaml() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_set_extension_yaml")?;
    make_wiki(&wiki)?;

    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "set",
            "concepts/test-page.md",
            "owners",
            "[team-a, team-b]",
        ],
        "page set extension list",
    )?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--property",
            "owners",
        ])
        .output()?;
    assert!(output.status.success(), "page show owners");
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "- team-a\n- team-b",
        "an extension field keeps its YAML structure"
    );
    Ok(())
}

#[test]
fn test_page_unset() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_unset")?;
    make_wiki(&wiki)?;

    // Verify the description exists first.
    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--property",
            "description",
        ])
        .output()?;
    assert!(output.status.success());
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "摘要");

    // Unset the optional field.
    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "unset",
            "concepts/test-page.md",
            "description",
        ],
        "page unset description",
    )?;

    // Verify the description is gone.
    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--property",
            "description",
        ])
        .output()?;
    assert!(
        !output.status.success(),
        "page show --property description should fail after unset"
    );
    Ok(())
}

#[test]
fn test_page_show_property_reads_a_list() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_show_prop_list")?;
    make_wiki(&wiki)?;
    std::fs::write(
        wiki.join("concepts").join("listed.md"),
        "---\ntitle: Listed\ntype: concept\ntags: [a, b]\n\
         timestamp: 2026-07-01T00:00:00Z\n---\n\n# Listed\n",
    )?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/listed.md",
            "--property",
            "tags",
        ])
        .output()?;
    assert!(output.status.success(), "list property should be readable");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "- a\n- b");
    Ok(())
}

#[test]
fn test_page_show_property_reads_page_without_required_fields() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_show_prop_partial")?;
    make_wiki(&wiki)?;
    std::fs::write(
        wiki.join("concepts").join("partial.md"),
        "---\ntitle: Partial\n---\n\n# Partial\n",
    )?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/partial.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "a partial page should still show a field.\nstderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Partial");
    Ok(())
}

#[test]
fn test_page_unset_required_field_rejected() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_unset_required")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "unset",
            "concepts/test-page.md",
            "timestamp",
        ])
        .output()?;
    assert!(!output.status.success(), "unsetting a required field should fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("timestamp"),
        "stderr should name the field: {stderr}"
    );
    let page =
        std::fs::read_to_string(wiki.join("concepts").join("test-page.md"))?;
    assert!(
        page.contains("timestamp: 2026-07-01T00:00:00Z"),
        "page must stay unchanged:\n{page}"
    );
    Ok(())
}

#[test]
fn test_page_set_rejects_wrong_field_type() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_set_wrong_type")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "set",
            "concepts/test-page.md",
            "tags",
            "permission",
        ])
        .output()?;
    assert!(
        !output.status.success(),
        "a scalar value for a list field should fail"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("tags"), "stderr should name the field: {stderr}");
    let page =
        std::fs::read_to_string(wiki.join("concepts").join("test-page.md"))?;
    assert!(page.contains("tags: []"), "page must stay unchanged:\n{page}");
    Ok(())
}

#[test]
fn test_page_create_and_move() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_create_move")?;
    make_wiki(&wiki)?;

    // Create a page: domain "concepts" + type "concept" -> concepts/concepts/<slug>.md.
    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "create",
            "--domain",
            "concepts",
            "--type",
            "concept",
            "--title",
            "New Concept",
        ],
        "page create",
    )?;

    let page_path =
        wiki.join("concepts").join("concepts").join("new-concept.md");
    assert!(
        page_path.exists(),
        "created page should exist at {}",
        page_path.display()
    );

    // Move the page within the same domain.
    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "move",
            "concepts/concepts/new-concept.md",
            "concepts/concepts/moved-concept.md",
        ],
        "page move",
    )?;

    assert!(!page_path.exists(), "old path should not exist after move");
    let moved_path =
        wiki.join("concepts").join("concepts").join("moved-concept.md");
    assert!(
        moved_path.exists(),
        "new path should exist after move at {}",
        moved_path.display()
    );
    Ok(())
}

#[test]
fn test_page_show_path_normalization_dot_prefix() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("norm_dot")?;
    make_wiki(&wiki)?;

    // `page show ./concepts/test-page.md` should work (strip ./ prefix).
    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "./concepts/test-page.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(output.status.success(), "normalized ./ prefix should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Test Page");
    Ok(())
}

#[test]
fn test_page_show_path_normalization_missing_md() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("norm_md")?;
    make_wiki(&wiki)?;

    // Without .md extension.
    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page",
            "--property",
            "title",
        ])
        .output()?;
    assert!(output.status.success(), "normalized missing .md should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Test Page");
    Ok(())
}

#[test]
fn test_page_set_path_normalization() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("norm_set")?;
    make_wiki(&wiki)?;

    // Set with ./ prefix.
    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "set",
            "./concepts/test-page",
            "status",
            "review",
        ],
        "page set with normalized path",
    )?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--property",
            "status",
        ])
        .output()?;
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "review");
    Ok(())
}

#[test]
fn test_page_show_nonexistent_page_error() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("nonexistent")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/no-such-page.md",
        ])
        .output()?;
    assert!(!output.status.success(), "nonexistent page should fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("不存在"),
        "should mention page not found: {stderr}"
    );
    Ok(())
}

#[test]
fn test_readonly_root_rejects_page_set() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let tar_path = common::make_bundle_tar("ro_page_set", DOC_MD)?;

    assert_rejected(
        &bin,
        &[
            "--root",
            &tar_path.to_string_lossy(),
            "page",
            "set",
            "doc.md",
            "status",
            "draft",
        ],
        "readonly page set",
    )?;
    Ok(())
}

#[test]
fn test_readonly_root_rejects_page_unset() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let tar_path = common::make_bundle_tar("ro_page_unset", DOC_MD)?;

    assert_rejected(
        &bin,
        &[
            "--root",
            &tar_path.to_string_lossy(),
            "page",
            "unset",
            "doc.md",
            "status",
        ],
        "readonly page unset",
    )?;
    Ok(())
}

#[test]
fn test_readonly_root_rejects_page_create() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let tar_path = common::make_bundle_tar("ro_page_create", DOC_MD)?;

    assert_rejected(
        &bin,
        &[
            "--root",
            &tar_path.to_string_lossy(),
            "page",
            "create",
            "--domain",
            "test",
            "--type",
            "concept",
            "--title",
            "New",
        ],
        "readonly page create",
    )?;
    Ok(())
}

#[test]
fn test_readonly_root_rejects_page_move() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let tar_path = common::make_bundle_tar("ro_page_move", DOC_MD)?;

    assert_rejected(
        &bin,
        &[
            "--root",
            &tar_path.to_string_lossy(),
            "page",
            "move",
            "doc.md",
            "doc-moved.md",
        ],
        "readonly page move",
    )?;
    Ok(())
}

#[test]
fn test_page_show_exact_after_md_append() -> TestResult {
    // Exercises step 4 of normalize_page_path: "concepts/test-page" (no .md)
    // gets .md appended then matches via exact file existence.
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("exact_after_md")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page",
            "--property",
            "title",
        ])
        .output()?;
    assert!(output.status.success(), "exact after .md append should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Test Page");
    Ok(())
}

#[test]
fn test_page_show_suffix_step5() -> TestResult {
    // Exercises step 5 (unique-suffix fallback): a page at a nested path
    // is found by querying only its filename suffix.
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("suffix_step5")?;
    make_wiki(&wiki)?;

    // Create a deeply nested page.
    std::fs::create_dir_all(wiki.join("concepts").join("deep"))?;
    std::fs::write(
        wiki.join("concepts").join("deep").join("nested-page.md"),
        "---\ntitle: Nested Page\ntype: concept\n\
         timestamp: 2026-01-01T00:00:00Z\n---\n\n# Nested\n",
    )?;

    // Query bare "nested-page.md" — step 4 fails (no exact match under root),
    // step 5 should find concepts/deep/nested-page.md as the unique suffix.
    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "nested-page.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(output.status.success(), "step-5 suffix match should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Nested Page");
    Ok(())
}

#[test]
fn test_page_show_ambiguous_suffix_error() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("ambig_suffix")?;
    make_wiki(&wiki)?;

    // Create two pages with the same filename suffix "test-page.md"
    // in different directories.
    std::fs::create_dir_all(wiki.join("entities"))?;
    std::fs::write(
        wiki.join("entities").join("test-page.md"),
        "---\ntitle: Entity Page\n---\n\n# Entity\n",
    )?;

    // Also write a page in a subdir of concepts.
    std::fs::create_dir_all(wiki.join("concepts").join("sub"))?;
    std::fs::write(
        wiki.join("concepts").join("sub").join("test-page.md"),
        "---\ntitle: Sub Page\n---\n\n# Sub\n",
    )?;

    // Now "test-page.md" should be ambiguous (matches concepts/test-page.md
    // and entities/test-page.md and concepts/sub/test-page.md).
    // Use just "test-page.md" as the path -> should be ambiguous.
    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "test-page.md",
        ])
        .output()?;
    assert!(!output.status.success(), "ambiguous suffix should fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("不明确") || stderr.contains("多个匹配"),
        "ambiguous error should mention multiple matches: {stderr}"
    );
    Ok(())
}

#[test]
fn test_page_show_rejects_dotdot() -> TestResult {
    // Paths containing `..` must be rejected to prevent directory traversal.
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("reject_dotdot")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "../secret.txt",
        ])
        .output()?;
    assert!(!output.status.success(), ".. path should be rejected");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains(".."),
        "stderr should mention the rejected '..': {stderr}"
    );
    Ok(())
}

#[test]
fn test_page_show_component_boundary_suffix() -> TestResult {
    // "page.md" must NOT match "otherpage.md" (component-boundary suffix).
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("comp_boundary")?;
    make_wiki(&wiki)?;

    // Create a page named "otherpage.md" alongside "test-page.md".
    std::fs::write(
        wiki.join("concepts").join("otherpage.md"),
        "---\ntitle: Other Page\ntype: concept\n\
         timestamp: 2026-01-01T00:00:00Z\n---\n\n# Other\n",
    )?;

    // Query "page.md" — should NOT match "otherpage.md".
    let output = Command::new(&bin)
        .args(["--root", &wiki.to_string_lossy(), "page", "show", "page.md"])
        .output()?;
    assert!(!output.status.success(), "page.md should not match otherpage.md");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("不存在"),
        "should report page not found: {stderr}"
    );
    Ok(())
}

#[test]
fn test_page_show_repeated_dot_slash() -> TestResult {
    // "././x.md" must strip both ./ prefixes and resolve correctly.
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("repeated_dot")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "././concepts/test-page.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(output.status.success(), "repeated ./ should be stripped");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Test Page");
    Ok(())
}

#[test]
fn test_page_show_backlinks_json() -> TestResult {
    // --backlinks --json must produce valid JSON containing "backlinks" key.
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("bl_json")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "show",
            "concepts/test-page.md",
            "--backlinks",
            "--json",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "page show --backlinks --json should succeed"
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: serde_json::Value = serde_json::from_str(&stdout)?;
    assert!(
        parsed.get("backlinks").is_some(),
        "JSON output must contain 'backlinks' key"
    );
    let backlinks =
        parsed["backlinks"].as_object().ok_or("backlinks object")?;
    // The test-page.md should be a key in backlinks, with at least one source.
    assert!(!backlinks.is_empty(), "backlinks should have at least one entry");
    // Verify that the linker page appears as a source.
    let has_linker = backlinks.values().any(|v| {
        v.get("sources").and_then(|s| s.as_array()).is_some_and(|arr| {
            arr.iter().any(|src| {
                src.get("path")
                    .and_then(|p| p.as_str())
                    .is_some_and(|p| p.contains("linker"))
            })
        })
    });
    assert!(has_linker, "backlinks should include the linker page source");
    Ok(())
}

#[test]
fn test_page_show_cwd_relative_path_with_root_dir_component() -> TestResult {
    // When --root is a relative path (e.g. ./wiki/) and the page path
    // includes the root directory component (e.g. ./wiki/concepts/test-page.md
    // or wiki/concepts/test-page.md), step 2 of normalize_page_path must
    // resolve the path relative to cwd and strip the root prefix.
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let base = ztest::temp_dir("cwd_rel")?;
    let wiki_root = base.join("wiki");
    make_wiki(&wiki_root)?;

    // Test with ./ prefix: ./wiki/concepts/test-page.md
    let output = Command::new(&bin)
        .current_dir(&base)
        .args([
            "--root",
            "./wiki/",
            "page",
            "show",
            "./wiki/concepts/test-page.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "cwd-relative with ./ prefix should resolve.\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Test Page");

    // Test without ./ prefix: wiki/concepts/test-page.md
    let output = Command::new(&bin)
        .current_dir(&base)
        .args([
            "--root",
            "./wiki/",
            "page",
            "show",
            "wiki/concepts/test-page.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "cwd-relative without ./ prefix should resolve.\n\
         stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Test Page");
    Ok(())
}

#[test]
fn test_readonly_root_allows_page_show() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let tar_path = common::make_bundle_tar("ro_page_show", DOC_MD)?;

    // page show is read-only and should work on readonly root.
    let output = Command::new(&bin)
        .args([
            "--root",
            &tar_path.to_string_lossy(),
            "page",
            "show",
            "doc.md",
            "--property",
            "title",
        ])
        .output()?;
    assert!(
        output.status.success(),
        "page show on readonly root should succeed"
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(stdout.trim(), "Doc");
    Ok(())
}

// ---------------------------------------------------------------------------
// Automatic change-log entries
// ---------------------------------------------------------------------------

/// Read the single monthly log file under `<wiki>/logs`.
fn read_monthly_log(wiki: &Path) -> Result<String, Box<dyn std::error::Error>> {
    let log_file = std::fs::read_dir(wiki.join("logs"))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|e| e == "md"))
        .ok_or("monthly log file should exist")?;
    Ok(std::fs::read_to_string(&log_file)?)
}

#[test]
fn test_page_create_writes_create_log_with_note() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_create_log")?;
    make_wiki(&wiki)?;

    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "create",
            "--domain",
            "research",
            "--type",
            "concept",
            "--title",
            "New Page",
            "--slug",
            "new-page",
            "--note",
            "首次录入",
        ],
        "page create with note",
    )?;

    let content = read_monthly_log(&wiki)?;
    assert!(
        content
            .contains("* **创建**: research/concepts/new-page.md — 首次录入"),
        "page create should auto-log with the note:\n{content}"
    );
    Ok(())
}

#[test]
fn test_page_set_writes_edit_log_with_note() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_set_log")?;
    make_wiki(&wiki)?;

    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "set",
            "concepts/test-page.md",
            "status",
            "stable",
            "--note",
            "评审通过",
        ],
        "page set with note",
    )?;

    let content = read_monthly_log(&wiki)?;
    assert!(
        content.contains("* **编辑**: concepts/test-page.md — 评审通过"),
        "page set should auto-log an edit entry with the note:\n{content}"
    );
    Ok(())
}

#[test]
fn test_page_unset_writes_edit_log_with_note() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_unset_log")?;
    make_wiki(&wiki)?;

    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "unset",
            "concepts/test-page.md",
            "description",
            "--note",
            "清理属性",
        ],
        "page unset with note",
    )?;

    let content = read_monthly_log(&wiki)?;
    assert!(
        content.contains("* **编辑**: concepts/test-page.md — 清理属性"),
        "page unset should auto-log an edit entry with the note:\n{content}"
    );
    Ok(())
}

#[test]
fn test_page_move_writes_move_log_with_note() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_move_log")?;
    make_wiki(&wiki)?;

    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "move",
            "concepts/test-page.md",
            "concepts/renamed-page.md",
            "--note",
            "重命名",
        ],
        "page move with note",
    )?;

    let content = read_monthly_log(&wiki)?;
    assert!(
        content.contains(
            "* **移动**: concepts/test-page.md → \
             concepts/renamed-page.md — 重命名"
        ),
        "page move should auto-log a structured move entry with the note:\n\
         {content}"
    );
    Ok(())
}

#[test]
fn test_log_subcommand_rejected() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("log_removed")?;
    make_wiki(&wiki)?;

    let output = Command::new(&bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "log",
            "--path",
            "concepts/test-page.md",
            "--action",
            "create",
        ])
        .output()?;
    assert!(
        !output.status.success(),
        "zwiki log must no longer be a recognized subcommand"
    );
    Ok(())
}

/// Run `check --json` and return the pages flagged as missing a log entry.
fn coverage_pages(
    bin: &Path,
    wiki: &Path,
) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let output = Command::new(bin)
        .args(["--root", &wiki.to_string_lossy(), "check", "--json"])
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let value: serde_json::Value = serde_json::from_str(&stdout)?;
    let issues = value["issues"].as_array().ok_or("issues array")?;
    Ok(issues
        .iter()
        .filter(|issue| issue["rule"] == "log_missing")
        .filter_map(|issue| issue["path"].as_str().map(ToString::to_string))
        .collect())
}

#[test]
fn test_log_coverage_tracks_tool_created_sources() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("log_coverage_auto")?;
    make_wiki(&wiki)?;

    // A tool-created source page is auto-logged, so coverage must pass.
    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "create",
            "--domain",
            "research",
            "--type",
            "source",
            "--title",
            "ADR One",
            "--slug",
            "adr-001",
            "--source-type",
            "adr",
            "--note",
            "tool created",
        ],
        "page create source",
    )?;

    let created = "research/sources/adr/adr-001.md";
    assert!(
        !coverage_pages(&bin, &wiki)?.contains(&created.to_string()),
        "tool-created source page must not be flagged as missing coverage"
    );

    // A hand-dropped source page has no log entry and must be flagged.
    let hand = "research/sources/adr/hand-dropped.md";
    std::fs::write(
        wiki.join(hand),
        "---\ntitle: Hand Dropped\ntype: source\ntags: []\n\
         timestamp: 2026-01-01T00:00:00Z\n---\nBody.\n",
    )?;

    assert!(
        coverage_pages(&bin, &wiki)?.contains(&hand.to_string()),
        "hand-dropped source page must be flagged as missing coverage"
    );
    Ok(())
}

#[test]
fn test_page_create_new_domain_creates_index() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_create_new_domain_index")?;
    make_wiki(&wiki)?;

    assert_ok(
        &bin,
        &[
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "create",
            "--domain",
            "freshdomain",
            "--type",
            "concept",
            "--title",
            "Fresh",
        ],
        "page create in new domain",
    )?;

    let index = wiki.join("freshdomain").join("index.md");
    assert!(
        index.is_file(),
        "page create into a new domain should write index.md"
    );
    let content = std::fs::read_to_string(&index)?;
    assert!(
        content.starts_with("---\ntitle: freshdomain\n---"),
        "index.md should be generated with seeded frontmatter:\n{content}"
    );
    assert!(
        content.contains("- [Fresh](concepts/fresh.md)"),
        "index.md should list the created page:\n{content}"
    );
    Ok(())
}

#[test]
fn test_template_command_prints_embedded_template() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let output = Command::new(&bin).args(["template", "concept"]).output()?;
    assert!(output.status.success(), "template command should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("type: concept"), "should be the concept template");
    assert!(stdout.contains("<概念名称>"), "should contain the placeholder");
    Ok(())
}

#[test]
fn test_template_command_unknown_type_fails() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let output = Command::new(&bin).args(["template", "bogus"]).output()?;
    assert!(!output.status.success(), "unknown type should fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("未知的模板类型") && stderr.contains("concept"),
        "error should list valid types: {stderr}"
    );
    Ok(())
}

#[test]
fn test_schema_command_prints_embedded_schema() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let output = Command::new(&bin).args(["schema"]).output()?;
    assert!(output.status.success(), "schema command should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.starts_with("# Wiki Schema"), "should print SCHEMA.md");
    Ok(())
}

#[test]
fn test_page_move_names_a_load_failure_once() -> TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let wiki = ztest::temp_dir("page_move_load_error")?;
    make_wiki(&wiki)?;
    std::fs::write(
        wiki.join("concepts").join("broken.md"),
        "# 缺少 frontmatter\n",
    )?;

    let output = Command::new(bin)
        .args([
            "--root",
            &wiki.to_string_lossy(),
            "page",
            "move",
            "concepts/test-page.md",
            "concepts/renamed-page.md",
        ])
        .output()?;
    let stderr = String::from_utf8_lossy(&output.stderr);

    assert!(!output.status.success(), "move must fail: {stderr}");
    assert!(stderr.contains("concepts/broken.md"), "{stderr}");
    assert_eq!(stderr.matches("无法加载页面").count(), 1, "{stderr}");
    Ok(())
}
