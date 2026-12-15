"""Tests for installer.envfile: .env parsing and {env:VAR} resolution."""

from __future__ import annotations

from installer.envfile import (
    extract_env_var,
    gather_env_vars,
    parse_env_file,
    parse_toml,
    resolve_env_deep,
    resolve_string_env,
)


def test_parse_env_file_quotes_duplicates_and_warnings(tmp_path) -> None:
    """Strips quotes, keeps first duplicate, and reports malformed lines."""
    env_file = tmp_path / ".env"
    env_file.write_text(
        "# comment\n"
        "\n"
        'FOO="bar"\n'
        "SINGLE='baz'\n"
        "FOO=second\n"
        "bad-line-without-equals\n"
        "=empty-key\n",
        encoding="utf-8",
    )
    env, warnings = parse_env_file(str(env_file))
    assert env == {"FOO": "bar", "SINGLE": "baz"}
    assert len(warnings) == 2
    assert "忽略无效行" in warnings[0]
    assert "忽略空键名" in warnings[1]


def test_parse_env_file_missing_returns_empty(tmp_path) -> None:
    """Missing .env file yields empty dict and no warnings."""
    env, warnings = parse_env_file(str(tmp_path / "missing.env"))
    assert env == {}
    assert warnings == ()


def test_extract_and_gather_env_vars() -> None:
    """Extracts standalone placeholders and gathers nested references."""
    assert extract_env_var("{env:ZOO_WHALE_MODEL}") == "ZOO_WHALE_MODEL"
    assert extract_env_var("Token {env:JIRA}") is None
    assert extract_env_var(123) is None

    nested = {
        "a": "{env:ONE}",
        "b": ["Token {env:TWO}", {"c": "{env:ONE}"}],
        "d": 42,
    }
    assert gather_env_vars(nested) == {"ONE", "TWO"}


def test_resolve_string_and_deep_without_mutating() -> None:
    """Resolves standalone and embedded refs and reports missing vars."""
    env = {"HOST": "example.com", "TOKEN": "secret"}
    assert resolve_string_env("{env:TOKEN}", env) == ("secret", ())
    assert resolve_string_env("Bearer {env:TOKEN}", env) == (
        "Bearer secret",
        (),
    )
    assert resolve_string_env("{env:MISSING}", env) == (None, ("MISSING",))
    assert resolve_string_env("https://{env:HOST}/{env:NONE}", env) == (
        None,
        ("NONE",),
    )
    assert resolve_string_env(None, env) == (None, ())

    original = {
        "url": "https://{env:HOST}",
        "items": ["{env:TOKEN}", "{env:ABSENT}"],
    }
    resolved, missing = resolve_env_deep(original, env)
    assert resolved == {
        "url": "https://example.com",
        "items": ["secret", "{env:ABSENT}"],
    }
    assert missing == ("ABSENT",)
    assert original["url"] == "https://{env:HOST}"


def test_parse_toml_reads_file(tmp_path) -> None:
    """Parses valid TOML into a dictionary."""
    cfg = tmp_path / "config.toml"
    cfg.write_text('[defaults]\nmodel = "P/m"\n', encoding="utf-8")
    assert parse_toml(str(cfg)) == {"defaults": {"model": "P/m"}}
