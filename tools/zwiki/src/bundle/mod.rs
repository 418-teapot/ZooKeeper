//! Bundle distribution — bundle manifest struct, validation, and CLI commands.
//!
//! A bundle is a distributable collection of wiki pages and assets, described
//! by a `bundle.toml` manifest with `[package]` and `[export]` sections.
//!
//! Bundles can be exported to `.tar.gz` archives and installed into the wiki
//! store as `<name>/` directories.  A `zwiki.lock` file tracks installed
//! bundles with integrity hashing.

pub mod args;
pub mod check;
pub mod export;
pub mod http;
pub mod index;
pub mod init;
pub mod install;
pub mod list;
pub mod lock;
pub mod manifest;
pub mod source;
pub mod tar;
#[cfg(test)]
pub mod testutil;
pub mod uninstall;
pub mod update;

// Re-export public API (what main.rs and tests import from bundle::).
pub use args::BundleCommand;
pub use index::check_root_index;
pub use lock::{ZwikiLock, ZwikiLockEntry, read_lock_at};
pub use source::check_bundle_structure;

use std::path::Path;

// ---------------------------------------------------------------------------
// Command dispatch
// ---------------------------------------------------------------------------

/// Dispatch a `BundleCommand` from the CLI.
pub fn dispatch(cmd: &BundleCommand, global_json: bool, wiki_root: &Path) {
    match cmd {
        BundleCommand::Init(args) => init::cmd_init(args.as_ref(), global_json),
        BundleCommand::Export(args) => export::cmd_export(args, global_json),
        BundleCommand::Install(args) => {
            install::cmd_install(args, global_json, wiki_root);
        }
        BundleCommand::List(args) => {
            list::cmd_list_installed(args, global_json, wiki_root);
        }
        BundleCommand::Check(args) => {
            check::cmd_check(args, global_json, wiki_root);
        }
        BundleCommand::Update(args) => {
            update::cmd_update(args, global_json, wiki_root);
        }
        BundleCommand::Uninstall(args) => {
            uninstall::cmd_uninstall(args, global_json, wiki_root);
        }
    }
}

// ---------------------------------------------------------------------------
// Shared helper functions
// ---------------------------------------------------------------------------

/// Read and parse `bundle.toml` from the given path.
pub fn read_manifest(
    manifest_path: &Path,
    use_json: bool,
) -> Result<(String, manifest::BundleManifest), String> {
    let content = std::fs::read_to_string(manifest_path).map_err(|e| {
        if use_json {
            format!("cannot read bundle.toml: {e}")
        } else {
            format!("无法读取 bundle.toml: {e}")
        }
    })?;

    let manifest =
        manifest::BundleManifest::from_toml_str(&content).map_err(|e| {
            if use_json {
                format!("invalid bundle.toml: {e}")
            } else {
                format!("无效的 bundle.toml: {e}")
            }
        })?;

    Ok((content, manifest))
}

/// Reject any key in `table` that is not in `allowed`.
pub fn reject_unknown_toml_fields(
    table: &toml::Table,
    allowed: &[&str],
    context: &str,
) -> Result<(), String> {
    for key in table.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unknown field `{key}` in {context}"));
        }
    }
    Ok(())
}

/// Extract a required string field from a TOML table.
pub fn req_toml_str(
    table: &toml::Table,
    key: &str,
    context: &str,
) -> Result<String, String> {
    match table.get(key) {
        Some(toml::Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(format!(
            "invalid type for `{key}` in {context}: expected string"
        )),
        None => Err(format!("missing field `{key}` in {context}")),
    }
}

/// Extract an optional string field from a TOML table.
pub fn opt_toml_str(
    table: &toml::Table,
    key: &str,
    context: &str,
) -> Result<Option<String>, String> {
    match table.get(key) {
        Some(toml::Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(format!(
            "invalid type for `{key}` in {context}: expected string"
        )),
        None => Ok(None),
    }
}

/// Extract a required subtable from a TOML table.
pub fn req_toml_table<'a>(
    table: &'a toml::Table,
    key: &str,
    context: &str,
) -> Result<&'a toml::Table, String> {
    match table.get(key) {
        Some(toml::Value::Table(sub)) => Ok(sub),
        Some(_) => Err(format!(
            "invalid type for `{key}` in {context}: expected table"
        )),
        None => Err(format!("missing section `[{key}]` in {context}")),
    }
}

/// Extract a required array of strings from a TOML table.
pub fn req_toml_str_list(
    table: &toml::Table,
    key: &str,
    context: &str,
) -> Result<Vec<String>, String> {
    let Some(val) = table.get(key) else {
        return Err(format!("missing field `{key}` in {context}"));
    };
    parse_toml_str_array(val, key, context)
}

/// Extract an optional array of strings from a TOML table.
pub fn opt_toml_str_list(
    table: &toml::Table,
    key: &str,
    context: &str,
) -> Result<Vec<String>, String> {
    table.get(key).map_or_else(
        || Ok(Vec::new()),
        |val| parse_toml_str_array(val, key, context),
    )
}

/// Parse a TOML value as a list of strings.
fn parse_toml_str_array(
    val: &toml::Value,
    key: &str,
    context: &str,
) -> Result<Vec<String>, String> {
    let toml::Value::Array(items) = val else {
        return Err(format!(
            "invalid type for `{key}` in {context}: expected array"
        ));
    };
    items
        .iter()
        .map(|item| match item {
            toml::Value::String(s) => Ok(s.clone()),
            _ => Err(format!(
                "invalid element in `{key}` in {context}: expected string"
            )),
        })
        .collect()
}

/// Validate the manifest, print errors, and return whether the caller
/// should exit.  Returns `true` when there are `Fatal` errors
/// (`Warning` alone does not cause exit).
pub fn report_manifest_errors(
    errors: &[manifest::ValidationError],
    use_json: bool,
) -> bool {
    let has_fatal =
        errors.iter().any(|e| e.severity == manifest::Severity::Fatal);

    if !errors.is_empty() {
        if use_json {
            if has_fatal {
                let errs: Vec<serde_json::Value> = errors
                    .iter()
                    .map(|err| {
                        serde_json::json!({
                            "field": err.field,
                            "message": err.message,
                        })
                    })
                    .collect();
                let summary = errors
                    .iter()
                    .map(|err| format!("[{}] {}", err.field, err.message))
                    .collect::<Vec<_>>()
                    .join("; ");
                let output = serde_json::json!({
                    "status": "fatal",
                    "error": summary,
                    "errors": errs,
                });
                crate::print_json(&output);
            } else {
                let warnings: Vec<serde_json::Value> = errors
                    .iter()
                    .map(|err| {
                        serde_json::json!({
                            "field": err.field,
                            "message": err.message,
                        })
                    })
                    .collect();
                let output = serde_json::json!({
                    "status": "ok",
                    "warnings": warnings,
                });
                crate::print_json(&output);
            }
        } else {
            for err in errors {
                match err.severity {
                    manifest::Severity::Fatal => {
                        eprintln!("错误: [{}] {}", err.field, err.message);
                    }
                    manifest::Severity::Warning => {
                        eprintln!("提醒: [{}] {}", err.field, err.message);
                    }
                }
            }
        }
    }

    has_fatal
}

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::args::{
        ExportArgs, InitArgs, InstallArgs, ListArgs, UninstallArgs,
    };
    use crate::bundle::testutil::{DOC_M0, IDX0, RDM0, temp_dir, w};

    /// End-to-end lifecycle: init → export → install → check → list → uninstall
    /// using default parameters (empty `include` triggers `["**/*"]`).
    #[test]
    fn test_bundle_lifecycle_default_path() -> ztest::TestResult {
        // 1. Create temp source bundle directory.
        let source_dir = temp_dir("integration_source")?;

        // 2. Write source files (index.md, doc.md, logs/).
        w(source_dir.join("index.md"), IDX0)?;
        w(source_dir.join("doc.md"), DOC_M0)?;
        w(source_dir.join("readme.md"), RDM0)?;
        std::fs::create_dir_all(source_dir.join("logs"))?;
        w(source_dir.join("logs/2026-07.md"), "# Log\n")?;

        // 3. Create temp wiki root.
        let wiki_root = temp_dir("integration_wiki")?;

        // 4. InitArgs — empty include triggers default ["**/*"].
        let init_args = InitArgs {
            name: Some("test-bundle".to_string()),
            version: "1.0.0".to_string(),
            okf_version: "0.1".to_string(),
            registry: None,
            description: None,
            include: Vec::new(), // empty → triggers default
            exclude: Vec::new(),
            output: Some(
                source_dir.join("bundle.toml").to_string_lossy().to_string(),
            ),
            json: false,
        };

        // 5. Init — generates bundle.toml with default include pattern.
        crate::bundle::init::cmd_init_inner(&init_args, false)?;

        // 6. Assert the generated bundle.toml contains the default pattern.
        let bundle_toml_content =
            std::fs::read_to_string(source_dir.join("bundle.toml"))
                .map_err(|e| format!("cannot read bundle.toml: {e}"))?;
        assert!(
            bundle_toml_content.contains(r#"include = ["**/*"]"#),
            "bundle.toml should contain default include pattern, got: \
             {bundle_toml_content}",
        );

        // 7. ExportArgs.
        let tar_gz_path = source_dir.join("test-bundle-1.0.0.tar.gz");
        let export_args = ExportArgs {
            dir: source_dir.to_string_lossy().to_string(),
            output: Some(tar_gz_path.to_string_lossy().to_string()),
            json: false,
        };

        // 8. Export — creates tar.gz archive.
        crate::bundle::export::cmd_export_inner(&export_args, false)?;
        assert!(tar_gz_path.exists(), "tar.gz should exist at {tar_gz_path:?}");

        // 9. Verify bundle.toml appears exactly ONCE in the tar.gz (bug #3).
        let tar_output = std::process::Command::new("tar")
            .args(["-tzf", &tar_gz_path.to_string_lossy()])
            .output()
            .map_err(|e| format!("tar command failed: {e}"))?;
        assert!(
            tar_output.status.success(),
            "tar -tzf exited with status: {}",
            tar_output.status,
        );
        let tar_entries = String::from_utf8_lossy(&tar_output.stdout);
        let bundle_toml_count = tar_entries
            .lines()
            .filter(|line| line.trim() == "bundle.toml")
            .count();
        assert_eq!(
            bundle_toml_count, 1,
            "bundle.toml should appear exactly once in tar.gz, got \
             {bundle_toml_count}",
        );

        // 10. InstallArgs.
        let install_args = InstallArgs {
            source: tar_gz_path.to_string_lossy().to_string(),
            force: false,
            json: false,
            dry_run: false,
        };

        // 11. Install from tar.gz.
        crate::bundle::install::cmd_install_at_inner(
            &install_args,
            false,
            &wiki_root,
        )?;

        // 12. Read lock — verify bundle is installed.
        let lock = crate::bundle::lock::read_lock_at(&wiki_root)?;
        assert_eq!(
            lock.entries.len(),
            1,
            "lock should have 1 bundle after install",
        );
        assert_eq!(lock.entries[0].name, "test-bundle");

        // 13. Check — integrity should pass.
        crate::bundle::check::cmd_check_inner(false, &wiki_root, false, false)?;

        // 14. List — should succeed.
        let list_args = ListArgs { json: false };
        crate::bundle::list::cmd_list_installed_inner(
            &list_args, false, &wiki_root,
        )?;

        // 15. Uninstall.
        let uninstall_args =
            UninstallArgs { name: "test-bundle".to_string(), json: false };
        crate::bundle::uninstall::cmd_uninstall_inner(
            &uninstall_args,
            false,
            &wiki_root,
        )?;

        // 16. Read lock — verify empty.
        let lock = crate::bundle::lock::read_lock_at(&wiki_root)?;
        assert!(
            lock.entries.is_empty(),
            "lock should be empty after uninstall",
        );

        // 17. Assert target directory is removed.
        let target_dir = wiki_root.join("test-bundle");
        assert!(
            !target_dir.exists(),
            "target directory should be removed after uninstall: \
             {target_dir:?}",
        );

        Ok(())
    }

    #[test]
    fn test_manifest_error_reporting_and_toml_helpers() -> ztest::TestResult {
        let fatal = manifest::ValidationError {
            severity: manifest::Severity::Fatal,
            field: "package.name".to_string(),
            message: "empty".to_string(),
        };
        let warn = manifest::ValidationError {
            severity: manifest::Severity::Warning,
            field: "package.okf_version".to_string(),
            message: "old".to_string(),
        };
        assert!(report_manifest_errors(std::slice::from_ref(&fatal), true));
        assert!(report_manifest_errors(std::slice::from_ref(&fatal), false));
        assert!(!report_manifest_errors(std::slice::from_ref(&warn), true));
        assert!(!report_manifest_errors(std::slice::from_ref(&warn), false));
        assert!(!report_manifest_errors(&[], false));

        let tbl: toml::Table = toml::from_str("num = 42\narr = [\"ok\", 1]\n")?;
        assert!(req_toml_str(&tbl, "num", "t").is_err());
        assert!(req_toml_str(&tbl, "missing", "t").is_err());
        assert!(opt_toml_str(&tbl, "num", "t").is_err());
        assert_eq!(opt_toml_str(&tbl, "missing", "t")?, None);
        assert!(req_toml_table(&tbl, "num", "t").is_err());
        assert!(req_toml_table(&tbl, "missing", "t").is_err());
        assert!(req_toml_str_list(&tbl, "missing", "t").is_err());
        assert!(opt_toml_str_list(&tbl, "num", "t").is_err());
        assert!(opt_toml_str_list(&tbl, "arr", "t").is_err());
        Ok(())
    }
}
