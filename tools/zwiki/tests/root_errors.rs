//! Integration test: verify that `--json` mode produces JSON error output
//! for invalid --root, and that bundle subcommands on Temp root are rejected
//! with a friendly Chinese message.

use std::path::PathBuf;
use std::process::Command;

pub mod common;

#[test]
fn test_json_mode_invalid_root_outputs_json_error() -> ztest::TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));

    let output = Command::new(&bin)
        .args([
            "--json",
            "--root",
            "/zwiki-inttest-nonexistent-path-xyzzy",
            "check",
        ])
        .output()?;
    assert!(!output.status.success(), "invalid root should fail");

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stdout.contains("\"status\""),
        "json mode should produce JSON on stdout, got: {stdout}"
    );
    assert!(
        stdout.contains("\"error\""),
        "json error should contain 'error' field, got: {stdout}"
    );
    assert!(
        stderr.is_empty(),
        "json mode should not write error text to stderr: {stderr}"
    );
    Ok(())
}

#[test]
fn test_bundle_subcommand_on_temp_root_rejected() -> ztest::TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let tar = common::make_bundle_tar("root_err_list_bundle", "# Doc\n")?;

    let output = Command::new(&bin)
        .args(["--root", &tar.to_string_lossy(), "bundle", "list"])
        .output()?;
    assert!(!output.status.success(), "bundle list on temp root should fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("bundle"),
        "stderr should mention 'bundle', got: {stderr}"
    );
    assert!(
        stderr.contains("--root"),
        "stderr should guide user to --root, got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_bundle_check_on_temp_root_rejected() -> ztest::TestResult {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));
    let tar = common::make_bundle_tar("root_err_check_bundle", "# Doc\n")?;

    let output = Command::new(&bin)
        .args(["--root", &tar.to_string_lossy(), "bundle", "check"])
        .output()?;
    assert!(!output.status.success(), "bundle check on temp root should fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("bundle"),
        "stderr should mention 'bundle', got: {stderr}"
    );
    Ok(())
}

#[test]
fn test_cli_exit_codes_no_subcommand_help_and_parse_error() -> ztest::TestResult
{
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_zwiki"));

    let empty = Command::new(&bin).output()?;
    assert_eq!(empty.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&empty.stdout).contains("Usage:"));
    assert_eq!(String::from_utf8_lossy(&empty.stderr), "");

    for flag in ["--help", "-h"] {
        let help = Command::new(&bin).arg(flag).output()?;
        assert_eq!(help.status.code(), Some(0));
        assert!(String::from_utf8_lossy(&help.stdout).contains("Usage:"));
        assert_eq!(String::from_utf8_lossy(&help.stderr), "");
    }

    for bad_args in [&["bogus"][..], &["page"][..]] {
        let err = Command::new(&bin).args(bad_args).output()?;
        assert_eq!(err.status.code(), Some(2));
        assert_ne!(String::from_utf8_lossy(&err.stderr), "");
    }
    Ok(())
}
