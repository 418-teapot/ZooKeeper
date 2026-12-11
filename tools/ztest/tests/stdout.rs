//! Contract tests for [`ztest::parse_stdout_json`].

use ztest::{TestEnv, TestResult};

#[test]
fn parses_trimmed_stdout_as_json() -> TestResult {
    let env = TestEnv::new()?;
    let output =
        env.command("sh").args(["-c", "printf '  {\"a\": 1}\\n'"]).output()?;
    let value = ztest::parse_stdout_json(&output)?;
    assert_eq!(value["a"], 1);
    Ok(())
}

#[test]
fn errors_when_stdout_is_not_json() -> TestResult {
    let env = TestEnv::new()?;
    let output =
        env.command("sh").args(["-c", "printf 'not json'"]).output()?;
    assert!(ztest::parse_stdout_json(&output).is_err());
    Ok(())
}
