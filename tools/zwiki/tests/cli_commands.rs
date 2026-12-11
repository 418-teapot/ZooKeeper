//! Integration tests: CLI dispatch across query, write, contradiction,
//! supersede, template/schema, and bundle distribution subcommands.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use ztest::TestResult;

pub mod common;

fn zwiki_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_zwiki"))
}

fn make_rich_wiki(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir.join("core/concepts"))?;
    std::fs::create_dir_all(dir.join("logs"))?;
    common::write_bundle_manifest(dir)?;
    std::fs::write(dir.join("logs/.gitkeep"), "")?;
    std::fs::write(
        dir.join("core/concepts/alpha.md"),
        "---\ntitle: Alpha Auth\ntype: concept\ntags: [security, auth]\n\
         description: Auth design\ntimestamp: 2026-07-01T00:00:00Z\n---\n\n\
         # Alpha Auth\n\nAuthentication token policy details.\n",
    )?;
    std::fs::write(
        dir.join("core/concepts/beta.md"),
        "---\ntitle: Beta Cache\ntype: concept\ntags: [cache]\n\
         timestamp: 2026-07-02T00:00:00Z\n---\n\n\
         # Beta Cache\n\nCache layer referencing [Alpha](core/concepts/alpha.md).\n",
    )?;
    Ok(())
}

fn run_ok(args: &[&str]) -> Result<String, Box<dyn std::error::Error>> {
    let output = Command::new(zwiki_bin()).args(args).output()?;
    assert!(
        output.status.success(),
        "command {args:?} failed.\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[test]
fn test_query_commands_text_and_json() -> TestResult {
    let wiki = ztest::temp_dir("cli_query_commands")?;
    make_rich_wiki(&wiki)?;
    let root = wiki.to_string_lossy().into_owned();

    let search_txt = run_ok(&["--root", &root, "search", "token"])?;
    assert!(search_txt.contains("Alpha Auth"));
    let search_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root", &root, "--json", "search", "token", "--type", "concept",
        "--tag", "security", "--domain", "core",
    ])?)?;
    assert_eq!(search_json.as_array().map(Vec::len), Some(1));

    assert!(run_ok(&["--root", &root, "list"])?.contains("Alpha Auth"));
    let list_json: serde_json::Value =
        serde_json::from_str(&run_ok(&["--root", &root, "--json", "list"])?)?;
    assert_eq!(list_json.as_array().map(Vec::len), Some(2));

    assert!(run_ok(&["--root", &root, "status"])?.contains("页面总数:"));
    let status_json: serde_json::Value =
        serde_json::from_str(&run_ok(&["--root", &root, "--json", "status"])?)?;
    assert!(status_json.is_object());

    assert!(run_ok(&["--root", &root, "tags"])?.contains("security"));
    let tags_json: serde_json::Value =
        serde_json::from_str(&run_ok(&["--root", &root, "--json", "tags"])?)?;
    assert!(tags_json.is_array());

    assert!(run_ok(&["--root", &root, "types"])?.contains("concept"));
    let types_json: serde_json::Value =
        serde_json::from_str(&run_ok(&["--root", &root, "--json", "types"])?)?;
    assert!(types_json.is_array());

    assert!(run_ok(&["--root", &root, "domains"])?.contains("core"));
    let domains_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root", &root, "--json", "domains",
    ])?)?;
    assert!(domains_json.is_array());

    let missing_domain = Command::new(zwiki_bin())
        .args(["--root", &root, "--json", "search", "x", "--domain", "nope"])
        .output()?;
    assert!(missing_domain.status.success());
    assert_eq!(String::from_utf8_lossy(&missing_domain.stdout).trim(), "[]");
    assert_eq!(
        run_ok(&["--root", &root, "--json", "search", "no_such_term_xyz"])?
            .trim(),
        "[]"
    );
    assert!(
        run_ok(&["--root", &root, "search", "no_such_term_xyz"])?
            .contains("未找到")
    );

    assert!(run_ok(&["--root", &root, "verify"])?.contains("最新来源"));
    std::fs::write(
        wiki.join("core/concepts/derived.md"),
        "---\ntitle: Derived\ntype: analysis\ntags: []\n\
         sources: [core/concepts/alpha.md]\n\
         timestamp: 2020-01-01T00:00:00Z\n---\n\n# Derived\n\nBody.\n",
    )?;
    let stale_out =
        Command::new(zwiki_bin()).args(["--root", &root, "verify"]).output()?;
    assert!(stale_out.status.success());
    assert!(String::from_utf8_lossy(&stale_out.stdout).contains("derived.md"));
    assert_eq!(
        run_ok(&[
            "--root",
            &root,
            "page",
            "show",
            "core/concepts/alpha.md",
            "--outline",
        ])?
        .trim(),
        ""
    );
    assert!(
        run_ok(&[
            "--root",
            &root,
            "page",
            "show",
            "core/concepts/alpha.md",
            "--backlinks",
        ])?
        .contains("Beta Cache")
    );
    assert!(
        run_ok(&[
            "--root",
            &root,
            "page",
            "show",
            "core/concepts/beta.md",
            "--backlinks",
        ])?
        .contains("Beta Cache")
    );
    assert!(run_ok(&["template", "concept"])?.contains("type: concept"));
    assert!(run_ok(&["schema"])?.contains("# Wiki"));
    Ok(())
}

#[test]
fn test_query_and_write_error_exits() -> TestResult {
    let wiki = ztest::temp_dir("cli_error_exits")?;
    make_rich_wiki(&wiki)?;
    let root = wiki.to_string_lossy().into_owned();

    for bad in [
        &["--root", &root, "list", "--domain", "nope"][..],
        &["--root", &root, "--json", "list", "--domain", "nope"][..],
        &["--root", &root, "status", "--domain", "nope"][..],
        &["--root", &root, "--json", "status", "--domain", "nope"][..],
        &["--root", &root, "tags", "--domain", "nope"][..],
        &["--root", &root, "--json", "tags", "--domain", "nope"][..],
    ] {
        let out = Command::new(zwiki_bin()).args(bad).output()?;
        assert!(out.status.success());
    }
    for fail in [
        &[
            "--root",
            &root,
            "page",
            "show",
            "core/concepts/alpha.md",
            "--property",
            "missing",
        ][..],
        &["--root", &root, "page", "set", "core/concepts/alpha.md", "title"][..],
        &["--root", &root, "page", "unset", "core/concepts/alpha.md", "title"]
            [..],
        &[
            "--root", &root, "page", "create", "--domain", "core", "--type",
            "bogus", "--title", "X",
        ][..],
        &[
            "--root",
            &root,
            "page",
            "create",
            "--domain",
            "core",
            "--type",
            "source",
            "--title",
            "MissingSourceType",
        ][..],
        &["--root", &root, "domain", "create", "logs"][..],
        &[
            "--root",
            &root,
            "supersede",
            "--old",
            "missing.md",
            "--new",
            "b.md",
            "--reason",
            "r",
        ][..],
        &["template", "bogus"][..],
    ] {
        let out = Command::new(zwiki_bin()).args(fail).output()?;
        assert!(!out.status.success(), "expected failure for {fail:?}");
    }
    Ok(())
}

#[test]
fn test_broken_wiki_error_exits() -> TestResult {
    let broken = ztest::temp_dir("cli_broken_wiki")?;
    std::fs::create_dir_all(broken.join("concepts"))?;
    common::write_bundle_manifest(&broken)?;
    std::fs::write(broken.join("concepts/bad.md"), "# No frontmatter\n")?;
    std::fs::write(
        broken.join("concepts/ok.md"),
        "---\ntitle: Ok\ntype: concept\ntags: []\n\
         timestamp: 2026-07-01T00:00:00Z\n---\n\n# Ok\n\nBody.\n",
    )?;
    let broot = broken.to_string_lossy().into_owned();
    for fail in [
        &["--root", &broot, "search", "foo"][..],
        &["--root", &broot, "list"][..],
        &["--root", &broot, "status"][..],
        &["--root", &broot, "tags"][..],
        &["--root", &broot, "types"][..],
        &["--root", &broot, "domains"][..],
        &["--root", &broot, "verify"][..],
        &["--root", &broot, "contradictions", "list"][..],
        &["--root", &broot, "page", "show", "concepts/bad.md", "--backlinks"][..],
        &["--root", &broot, "page", "show", "concepts/missing.md"][..],
        &["--root", &broot, "page", "set", "concepts/ok.md", "tags", "bad"][..],
        &[
            "--root",
            &broot,
            "page",
            "move",
            "concepts/ok.md",
            "concepts/ok2.md",
        ][..],
        &["--root", "/no/such/wiki/root", "status"][..],
        &["--json", "page", "set", "concepts/ok.md", "title", "x"][..],
        &[
            "--root",
            &broot,
            "page",
            "show",
            "concepts/bad.md",
            "--property",
            "title",
        ][..],
        &["--root", &broot, "page", "unset", "concepts/bad.md", "description"]
            [..],
        &[
            "--root", &broot, "page", "create", "--domain", "core", "--type",
            "concept", "--title", "测试",
        ][..],
        &["--root", &broot, "check"][..],
        &["--root", &broot, "--json", "check"][..],
        &["--root", &broot, "domain", "create", "tools"][..],
        &[
            "--root",
            &broot,
            "page",
            "move",
            "concepts/missing.md",
            "concepts/x.md",
        ][..],
        &["--root", &broot, "page", "set", "concepts/bad.md", "title", "X"][..],
        &["--root", "/no/such/wiki/root", "--json", "status"][..],
        &[
            "--root",
            &broot,
            "supersede",
            "--old",
            "concepts/ok.md",
            "--new",
            "concepts/bad.md",
            "--reason",
            "r",
        ][..],
    ] {
        let out = Command::new(zwiki_bin()).args(fail).output()?;
        assert!(!out.status.success(), "expected failure for {fail:?}");
    }
    Ok(())
}

#[test]
fn test_page_text_mutations_and_source_create() -> TestResult {
    let wiki = ztest::temp_dir("cli_text_mutations")?;
    make_rich_wiki(&wiki)?;
    let root = wiki.to_string_lossy().into_owned();

    run_ok(&[
        "--root",
        &root,
        "page",
        "create",
        "--domain",
        "core",
        "--type",
        "source",
        "--title",
        "ADR Three",
        "--slug",
        "adr-three",
        "--source-type",
        "adr",
        "--note",
        "init",
    ])?;
    run_ok(&[
        "--root",
        &root,
        "page",
        "set",
        "core/concepts/alpha.md",
        "title",
        "Alpha Two",
        "--note",
        "edit",
    ])?;
    run_ok(&[
        "--root",
        &root,
        "page",
        "unset",
        "core/concepts/alpha.md",
        "description",
        "--note",
        "drop",
    ])?;
    Ok(())
}

#[test]
fn test_template_schema_supersede_domain_and_contradictions() -> TestResult {
    let wiki = ztest::temp_dir("cli_write_commands")?;
    make_rich_wiki(&wiki)?;
    let root = wiki.to_string_lossy().into_owned();

    let tmpl: serde_json::Value =
        serde_json::from_str(&run_ok(&["--json", "template", "concept"])?)?;
    assert_eq!(tmpl["type"], "concept");

    let bad_tmpl = Command::new(zwiki_bin())
        .args(["--json", "template", "unknown-kind"])
        .output()?;
    assert!(!bad_tmpl.status.success());
    let err_json: serde_json::Value = serde_json::from_slice(&bad_tmpl.stdout)?;
    assert_eq!(err_json["status"], "error");

    let schema: serde_json::Value =
        serde_json::from_str(&run_ok(&["--json", "schema"])?)?;
    assert!(schema["content"].as_str().is_some_and(|s| s.contains("# Wiki")));

    let domain_out = run_ok(&[
        "--root", &root, "domain", "create", "guides", "--note", "init",
    ])?;
    assert!(domain_out.contains("guides"));

    let move_out: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root",
        &root,
        "--json",
        "page",
        "move",
        "core/concepts/beta.md",
        "core/concepts/beta2.md",
    ])?)?;
    assert!(
        move_out["moved"]
            .as_str()
            .is_some_and(|s| s.contains("core/concepts/beta2.md"))
    );

    let sup_out = run_ok(&[
        "--root",
        &root,
        "supersede",
        "--old",
        "core/concepts/alpha.md",
        "--new",
        "core/concepts/beta2.md",
        "--reason",
        "replaced",
        "--note",
        "sup",
    ])?;
    assert!(sup_out.contains("已记录取代关系"));

    let payload = r#"[{"page_a":"core/concepts/alpha.md","page_b":"core/concepts/beta2.md","claims":["c1","c2"],"detected":"2026-07-05","resolution":"unresolved"}]"#;
    let mut child = Command::new(zwiki_bin())
        .args([
            "--root",
            &root,
            "--json",
            "contradictions",
            "apply",
            "--note",
            "sync",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(payload.as_bytes())?;
    }
    let apply_out = child.wait_with_output()?;
    assert!(apply_out.status.success());
    let apply_json: serde_json::Value =
        serde_json::from_slice(&apply_out.stdout)?;
    assert_eq!(apply_json["applied"], 1);

    let list_txt = run_ok(&["--root", &root, "contradictions", "list"])?;
    assert!(list_txt.contains("alpha.md"));
    let list_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root",
        &root,
        "--json",
        "contradictions",
        "list",
    ])?)?;
    assert_eq!(list_json.as_array().map(Vec::len), Some(2));

    for bad_stdin in [
        "not-json",
        r#"[{"page_a":"missing.md","page_b":"core/concepts/alpha.md","claims":["c"],"detected":"2026-07-05","resolution":"unresolved"}]"#,
        r#"[{"page_a":"core/concepts/alpha.md","page_b":"missing.md","claims":["c"],"detected":"2026-07-05","resolution":"unresolved"}]"#,
    ] {
        let mut c = Command::new(zwiki_bin())
            .args(["--root", &root, "contradictions", "apply"])
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        if let Some(mut s) = c.stdin.take() {
            s.write_all(bad_stdin.as_bytes())?;
        }
        assert!(!c.wait_with_output()?.status.success());
    }
    Ok(())
}

#[test]
fn test_bundle_cli_workflow() -> TestResult {
    let src = ztest::temp_dir("cli_bundle_src")?;
    let store = ztest::temp_dir("cli_bundle_store")?;
    let archive = src.join("demo-0.1.0.tar.gz");
    let manifest_path = src.join("bundle.toml");
    std::fs::create_dir_all(src.join("concepts"))?;
    std::fs::create_dir_all(src.join("logs"))?;
    std::fs::write(src.join("logs/.gitkeep"), "")?;
    std::fs::write(
        src.join("index.md"),
        "---\ntitle: Demo Bundle\n---\n\n# Demo Bundle\n\n\
         - [Note](concepts/note.md)\n",
    )?;
    std::fs::write(
        src.join("concepts/note.md"),
        "---\ntitle: Note\ntype: concept\ntags:\n  - demo\n\
         timestamp: 2026-07-01T00:00:00Z\n---\n\n# Note\n\n\
         This fixture page carries enough body text to describe the \
         scenario in one full sentence, so no stub rule applies to it.\n",
    )?;

    let init_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--json",
        "bundle",
        "init",
        "--name",
        "demo-bundle",
        "--version",
        "0.1.0",
        "--okf-version",
        "0.1",
        "--include",
        "**/*.md",
        "--exclude",
        "drafts/**",
    ])?)?;
    assert_eq!(init_json["package"]["name"], "demo-bundle");

    run_ok(&[
        "bundle",
        "init",
        "--name",
        "demo-bundle",
        "--version",
        "0.1.0",
        "--okf-version",
        "0.1",
        "--include",
        "**/*",
        "--exclude",
        "drafts/**",
        "-o",
        &manifest_path.to_string_lossy(),
    ])?;

    let export_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--json",
        "bundle",
        "export",
        &src.to_string_lossy(),
        "--output",
        &archive.to_string_lossy(),
    ])?)?;
    assert_eq!(export_json["status"], "ok");
    assert!(archive.is_file());

    let store_s = store.to_string_lossy().into_owned();
    let dry: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root",
        &store_s,
        "--json",
        "bundle",
        "install",
        &src.to_string_lossy(),
        "--dry-run",
    ])?)?;
    assert_eq!(dry["status"], "dry-run");
    assert!(
        run_ok(&[
            "--root",
            &store_s,
            "bundle",
            "install",
            &src.to_string_lossy(),
            "--dry-run",
        ])?
        .contains("DRY RUN")
    );

    run_ok(&["--root", &store_s, "bundle", "install", &src.to_string_lossy()])?;
    assert!(
        run_ok(&[
            "--root",
            &store_s,
            "bundle",
            "install",
            &src.to_string_lossy(),
            "--force",
        ])?
        .contains("已安装")
    );
    assert!(
        run_ok(&["--root", &store_s, "bundle", "check"])?
            .contains("demo-bundle")
    );
    let chk_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root",
        &store_s,
        "--json",
        "bundle",
        "check",
        "--fix",
        "--dry-run",
    ])?)?;
    assert!(chk_json["results"].is_array());

    let list_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root", &store_s, "--json", "bundle", "list",
    ])?)?;
    assert_eq!(list_json["bundles"].as_array().map(Vec::len), Some(1));
    assert!(
        run_ok(&["--root", &store_s, "bundle", "list"])?
            .contains("demo-bundle")
    );

    let upd_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root", &store_s, "--json", "bundle", "update",
    ])?)?;
    assert!(upd_json.is_array());
    let upd_missing: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root",
        &store_s,
        "--json",
        "bundle",
        "update",
        "--name",
        "no-such-bundle",
    ])?)?;
    assert_eq!(upd_missing["status"], "not-found");
    assert!(
        run_ok(&["--root", &store_s, "bundle", "uninstall", "demo-bundle"])?
            .contains("已卸载")
    );
    run_ok(&[
        "--root",
        &store_s,
        "bundle",
        "install",
        &archive.to_string_lossy(),
    ])?;

    let uninst_json: serde_json::Value = serde_json::from_str(&run_ok(&[
        "--root",
        &store_s,
        "--json",
        "bundle",
        "uninstall",
        "demo-bundle",
    ])?)?;
    assert_eq!(uninst_json["status"], "ok");
    Ok(())
}

#[test]
fn test_bundle_empty_store_and_errors() -> TestResult {
    let empty_store = ztest::temp_dir("cli_empty_store")?;
    let empty_s = empty_store.to_string_lossy().into_owned();
    std::fs::write(empty_store.join("zwiki.lock"), "bundles = []\n")?;
    for ok in [
        &["--root", &empty_s, "bundle", "list"][..],
        &["--root", &empty_s, "--json", "bundle", "list"][..],
        &["--root", &empty_s, "bundle", "check"][..],
        &["--root", &empty_s, "--json", "bundle", "check"][..],
        &["--root", &empty_s, "bundle", "update"][..],
        &["--root", &empty_s, "--json", "bundle", "update"][..],
        &["--root", &empty_s, "bundle", "update", "--name", "nope"][..],
    ] {
        let out = Command::new(zwiki_bin()).args(ok).output()?;
        assert!(out.status.success(), "expected ok for {ok:?}");
    }
    let bsrc = ztest::temp_dir("cli_fix_src")?;
    std::fs::create_dir_all(bsrc.join("logs"))?;
    std::fs::write(bsrc.join("logs/.gitkeep"), "")?;
    std::fs::write(
        bsrc.join("bundle.toml"),
        "[package]\nname = \"fix-b\"\nversion = \"1.0.0\"\n\
         [export]\ninclude = [\"**/*\"]\n",
    )?;
    std::fs::write(
        bsrc.join("index.md"),
        "---\ntitle: F\n---\n\n# F\n\n- [P](p.md)\n",
    )?;
    std::fs::write(
        bsrc.join("p.md"),
        "---\ntitle: P\ntype: concept\ntags: []\n\
         timestamp: 2026-07-01T00:00:00Z\n---\n\n# P\n\n\
         Body text long enough to clear all stub thresholds cleanly. \
         It contains well over one hundred characters to satisfy the \
         minimum page content requirement during bundle validation.\n",
    )?;
    let bsrc_s = bsrc.to_string_lossy().into_owned();
    run_ok(&["--root", &empty_s, "--json", "bundle", "install", &bsrc_s])?;
    run_ok(&[
        "--root", &empty_s, "--json", "bundle", "install", &bsrc_s, "--force",
    ])?;
    std::fs::remove_file(empty_store.join("index.md"))?;
    let check_txt = Command::new(zwiki_bin())
        .args(["--root", &empty_s, "bundle", "check"])
        .output()?;
    assert_eq!(check_txt.status.code(), Some(1));
    assert_eq!(check_txt.stdout, [] as [u8; 0]);
    assert!(
        String::from_utf8_lossy(&check_txt.stderr)
            .contains("root index.md 不存在")
    );
    let check_json = Command::new(zwiki_bin())
        .args(["--root", &empty_s, "--json", "bundle", "check"])
        .output()?;
    assert_eq!(check_json.status.code(), Some(1));
    assert_eq!(check_json.stdout, [] as [u8; 0]);
    assert_eq!(check_json.stderr, [] as [u8; 0]);
    run_ok(&["--root", &empty_s, "bundle", "check", "--fix"])?;
    std::fs::remove_file(empty_store.join("index.md"))?;
    run_ok(&["--root", &empty_s, "--json", "bundle", "check", "--fix"])?;
    run_ok(&["--root", &empty_s, "bundle", "update"])?;
    for fail in [
        &["bundle", "init", "--name", ""][..],
        &["bundle", "export", "/no/such/bundle/dir"][..],
        &["--root", &empty_s, "bundle", "install", "/no/such/bundle/dir"][..],
        &["--root", &empty_s, "bundle", "uninstall", "no-such-bundle"][..],
        &[
            "--root",
            &empty_s,
            "--json",
            "bundle",
            "uninstall",
            "no-such-bundle",
        ][..],
    ] {
        let out = Command::new(zwiki_bin()).args(fail).output()?;
        assert!(!out.status.success(), "expected failure for {fail:?}");
    }
    Ok(())
}
