//! Integration tests for the writability model: write commands require an
//! explicit `--root` pointing at a bundle source, store roots and installed
//! bundle copies reject writes, and `domain create` scaffolds a
//! complete domain.

use std::path::PathBuf;
use std::process::Command;

pub mod common;

fn zwiki() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_zwiki"))
}

/// Run `zwiki` with `args`; return `(success, stderr)`.
fn run(args: &[&str]) -> std::io::Result<(bool, String)> {
    let output = Command::new(zwiki()).args(args).output()?;
    Ok((
        output.status.success(),
        String::from_utf8_lossy(&output.stderr).to_string(),
    ))
}

#[test]
fn test_write_commands_require_explicit_root() -> ztest::TestResult {
    let write_commands: &[&[&str]] = &[
        &["page", "set", "a.md", "status", "draft"],
        &["page", "unset", "a.md", "status"],
        &[
            "page", "create", "--domain", "d", "--type", "concept", "--title",
            "T",
        ],
        &["page", "move", "a.md", "b.md"],
        &["supersede", "--old", "a.md", "--new", "b.md", "--reason", "r"],
        &["domain", "create", "d"],
        &["contradictions", "apply"],
    ];
    for argv in write_commands {
        let (success, stderr) = run(argv)?;
        assert!(!success, "write command without --root should fail: {argv:?}");
        assert!(
            stderr.contains("显式"),
            "stderr should require an explicit --root for {argv:?}: {stderr}"
        );
    }
    Ok(())
}

#[test]
fn test_read_commands_keep_default_root() -> ztest::TestResult {
    let (success, stderr) = run(&["page", "show", "definitely-missing.md"])?;
    assert!(!success, "missing page should fail");
    assert!(
        !stderr.contains("显式"),
        "read command should not require --root: {stderr}"
    );
    Ok(())
}

#[test]
fn test_installed_bundle_root_rejects_write_with_bundle_name()
-> ztest::TestResult {
    let root = ztest::temp_dir("bundles_write_gate")?;
    std::fs::write(root.join("zwiki.lock"), "bundles = []\n")?;
    let bundle = root.join("core");
    std::fs::create_dir_all(bundle.join("concepts"))?;
    common::write_bundle_manifest(&bundle)?;
    let bundle_arg = bundle.to_string_lossy().to_string();

    let (success, stderr) = run(&[
        "--root",
        &bundle_arg,
        "page",
        "create",
        "--domain",
        "concepts",
        "--type",
        "concept",
        "--title",
        "T",
    ])?;
    assert!(!success, "writing inside an installed bundle should fail");
    assert!(stderr.contains("core"), "error should name the bundle: {stderr}");
    assert!(!bundle.join("concepts").join("t.md").exists());
    Ok(())
}

#[test]
fn test_write_root_without_bundle_toml_rejected() -> ztest::TestResult {
    let root = ztest::temp_dir("write_no_manifest")?;
    let root_arg = root.to_string_lossy().to_string();

    let (success, stderr) = run(&[
        "--root",
        &root_arg,
        "page",
        "set",
        "concepts/a.md",
        "status",
        "draft",
    ])?;
    assert!(!success, "root without bundle.toml must reject writes");
    assert!(
        stderr.contains("bundle.toml"),
        "error should point at the missing bundle.toml: {stderr}"
    );
    Ok(())
}

#[test]
fn test_write_root_with_store_lock_rejected() -> ztest::TestResult {
    let root = ztest::temp_dir("write_store_lock")?;
    std::fs::write(root.join("zwiki.lock"), "\n")?;
    let root_arg = root.to_string_lossy().to_string();

    let (success, stderr) = run(&[
        "--root", &root_arg, "page", "create", "--domain", "d", "--type",
        "concept", "--title", "T",
    ])?;
    assert!(!success, "store root must reject writes");
    assert!(
        stderr.contains("zwiki.lock"),
        "error should name the store lock: {stderr}"
    );
    assert!(
        !root.join("d").exists(),
        "no domain should be scaffolded in a store"
    );
    Ok(())
}

#[test]
fn test_domain_create_scaffolds_full_domain() -> ztest::TestResult {
    let root = ztest::temp_dir("domain_create")?;
    common::write_bundle_manifest(&root)?;
    let root_arg = root.to_string_lossy().to_string();

    let output = Command::new(zwiki())
        .args(["--root", &root_arg, "domain", "create", "newdomain"])
        .output()?;
    assert!(
        output.status.success(),
        "domain create should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    for subdir in [
        "concepts",
        "entities",
        "sources/adr",
        "sources/rfc",
        "sources/notes",
        "analysis",
        "syntheses",
    ] {
        assert!(
            root.join("newdomain").join(subdir).join(".gitkeep").exists(),
            "missing {subdir}/.gitkeep"
        );
    }

    let index =
        std::fs::read_to_string(root.join("newdomain").join("index.md"))?;
    assert!(
        index.starts_with("---\ntitle: newdomain\n---"),
        "domain index should have seeded frontmatter:\n{index}"
    );
    Ok(())
}

#[test]
fn test_domain_create_registers_root_index_entry() -> ztest::TestResult {
    let root = ztest::temp_dir("domain_create_root_index")?;
    common::write_bundle_manifest(&root)?;
    std::fs::create_dir_all(root.join("alpha"))?;
    std::fs::write(
        root.join("alpha/index.md"),
        "---\ntitle: Alpha Domain\ndescription: first domain\n---\n",
    )?;
    let root_arg = root.to_string_lossy().to_string();

    let output = Command::new(zwiki())
        .args(["--root", &root_arg, "domain", "create", "beta"])
        .output()?;
    assert!(
        output.status.success(),
        "domain create should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let index = std::fs::read_to_string(root.join("index.md"))?;
    assert!(
        index.contains("- [beta](beta/index.md)"),
        "new domain should be registered in the root index:\n{index}"
    );
    assert!(
        index.contains("- [Alpha Domain](alpha/index.md) — first domain"),
        "existing domain entry preserved with its description:\n{index}"
    );
    Ok(())
}

#[test]
fn test_aggregate_root_rejects_page_write_inside_bundle() -> ztest::TestResult {
    let root = ztest::temp_dir("agg_root_page_gate")?;
    common::write_bundle_manifest(&root)?;
    let bundle = root.join("core");
    std::fs::create_dir_all(&bundle)?;
    common::write_bundle_manifest(&bundle)?;
    let bundle_concepts = bundle.join("concepts");
    std::fs::create_dir_all(&bundle_concepts)?;
    let page_path = bundle_concepts.join("page.md");
    let original = "---\ntitle: P\ntype: concept\ntimestamp: 2026-01-01T00:00:00Z\n---\n\n# P\n";
    std::fs::write(&page_path, original)?;
    let root_arg = root.to_string_lossy().to_string();

    let (success, stderr) = run(&[
        "--root",
        &root_arg,
        "page",
        "set",
        "core/concepts/page.md",
        "status",
        "stable",
    ])?;
    assert!(!success, "write into a bundle must fail");
    assert!(stderr.contains("core"), "error should name the bundle: {stderr}");
    assert_eq!(
        std::fs::read_to_string(&page_path)?,
        original,
        "bundle page must be untouched"
    );

    std::fs::create_dir_all(root.join("notes").join("concepts"))?;
    std::fs::write(
        root.join("notes/concepts/movable.md"),
        "---\ntitle: M\ntype: concept\ntimestamp: 2026-01-01T00:00:00Z\n---\n\n# M\n",
    )?;
    let (success, stderr) = run(&[
        "--root",
        &root_arg,
        "page",
        "move",
        "notes/concepts/movable.md",
        "core/concepts/moved.md",
    ])?;
    assert!(!success, "move into a bundle must fail");
    assert!(stderr.contains("core"), "error should name the bundle: {stderr}");
    assert!(
        root.join("notes/concepts/movable.md").exists(),
        "source page must remain in place"
    );

    let (success, stderr) = run(&[
        "--root", &root_arg, "page", "create", "--domain", "core", "--type",
        "concept", "--title", "T",
    ])?;
    assert!(!success, "page create into a bundle domain must fail");
    assert!(stderr.contains("core"), "error should name the bundle: {stderr}");
    Ok(())
}

#[test]
fn test_domain_create_rejects_reserved_logs() -> ztest::TestResult {
    let root = ztest::temp_dir("domain_create_logs_reserved")?;
    common::write_bundle_manifest(&root)?;
    let root_arg = root.to_string_lossy().to_string();

    let output = Command::new(zwiki())
        .args(["--root", &root_arg, "domain", "create", "logs"])
        .output()?;
    assert!(!output.status.success(), "domain create logs should be rejected");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("系统目录") || stderr.contains("无效的领域名"),
        "error should name the reserved directory: {stderr}"
    );
    assert!(
        !root.join("logs").join("index.md").exists(),
        "no logs/ domain should be scaffolded"
    );
    Ok(())
}

#[test]
fn test_bundle_install_places_content_directly_in_store() -> ztest::TestResult {
    let store = ztest::temp_dir("bundle_install_store")?;
    let src = ztest::temp_dir("bundle_install_source")?;

    std::fs::write(
        src.join("bundle.toml"),
        "[package]\nname = \"test-install-bundle\"\nversion = \"1.0.0\"\n\n[export]\ninclude = [\"**/*\"]\n",
    )?;
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let doc = "---\ntitle: Doc\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# Doc Content\n\nThis document has enough text to pass the health and lint checks that zwiki runs during bundle installation. It contains well over one hundred characters.\n"
        .replace("{{timestamp}}", &now);
    std::fs::write(
        src.join("index.md"),
        "---\ntitle: Index\ntype: concept\ntimestamp: {{timestamp}}\ntags: []\n---\n\n# Index\n\n- [Doc](doc.md)\n"
            .replace("{{timestamp}}", &now),
    )?;
    std::fs::write(src.join("doc.md"), doc)?;
    std::fs::create_dir_all(src.join("logs"))?;
    std::fs::write(src.join("logs/.gitkeep"), "")?;

    let output = Command::new(zwiki())
        .args([
            "--root",
            &store.to_string_lossy(),
            "bundle",
            "install",
            &src.to_string_lossy(),
        ])
        .output()?;
    assert!(
        output.status.success(),
        "bundle install should succeed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let installed = store.join("test-install-bundle");
    assert!(
        installed.join("doc.md").is_file(),
        "content should install under <store>/<name>/"
    );

    let lock_content = std::fs::read_to_string(store.join("zwiki.lock"))?;
    assert!(
        lock_content.contains("target = \"test-install-bundle/\""),
        "lock target should be the bundle directory: {lock_content}"
    );

    let schema_path = store.join("SCHEMA.md");
    assert!(schema_path.is_file(), "install should write <store>/SCHEMA.md");
    let schema = std::fs::read_to_string(&schema_path)?;
    let schema_cmd = Command::new(zwiki()).args(["schema"]).output()?;
    assert!(schema_cmd.status.success());
    assert_eq!(
        schema,
        String::from_utf8_lossy(&schema_cmd.stdout),
        "store SCHEMA.md should match `zwiki schema` output"
    );
    Ok(())
}
