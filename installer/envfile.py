"""Parse config.toml and .env files and resolve ``{env:VAR}`` placeholders."""

from __future__ import annotations

import os
import re
from typing import Any

try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - Python < 3.11 fallback
    import tomli as tomllib

ENV_REF_RE = re.compile(r"^\{env:([^}]+)\}$")
ENV_REF_SEARCH_RE = re.compile(r"\{env:([^}]+)\}")


def parse_toml(filepath: str) -> dict[str, Any]:
    """Parse a TOML file into a Python dictionary.

    Args:
        filepath: Path to the TOML file.

    Returns:
        The parsed dictionary structure.
    """
    with open(filepath, "rb") as f:
        return tomllib.load(f)


def parse_env_file(env_path: str) -> tuple[dict[str, str], tuple[str, ...]]:
    """Parse a ``.env`` file into key-value pairs plus diagnostic warnings.

    Supports single- and double-quoted values, ignores blank lines and ``#``
    comments, and keeps the first value for duplicate keys. Returns an empty
    dict with no warnings when *env_path* does not exist.

    Args:
        env_path: Path to the ``.env`` file.

    Returns:
        A ``(env, warnings)`` tuple.
    """
    env: dict[str, str] = {}
    warnings: list[str] = []
    if not os.path.isfile(env_path):
        return env, ()

    with open(env_path, encoding="utf-8") as f:
        for lineno, raw_line in enumerate(f, start=1):
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if "=" not in line:
                warnings.append(f".env:{lineno}: 忽略无效行: {line}")
                continue
            key, _, value = line.partition("=")
            key = key.strip()
            if not key:
                warnings.append(f".env:{lineno}: 忽略空键名")
                continue
            value = value.strip()
            if (
                len(value) >= 2
                and value[0] == value[-1]
                and value[0] in ('"', "'")
            ):
                value = value[1:-1]
            if key not in env:
                env[key] = value

    return env, tuple(warnings)


def extract_env_var(raw: object) -> str | None:
    """Return ``VAR`` when *raw* is a standalone ``{env:VAR}`` string.

    Args:
        raw: Arbitrary parsed TOML value.

    Returns:
        The referenced variable name, or ``None`` for any other value.
    """
    if not isinstance(raw, str):
        return None
    match = ENV_REF_RE.match(raw.strip())
    return match.group(1) if match else None


def gather_env_vars(obj: object) -> set[str]:
    """Recursively collect all ``{env:VAR}`` variable names inside *obj*.

    Args:
        obj: A dict, list, string, or primitive value.

    Returns:
        Set of all referenced variable names.
    """
    found: set[str] = set()
    if isinstance(obj, dict):
        for value in obj.values():
            found |= gather_env_vars(value)
    elif isinstance(obj, list):
        for item in obj:
            found |= gather_env_vars(item)
    elif isinstance(obj, str):
        found.update(ENV_REF_SEARCH_RE.findall(obj))
    return found


def resolve_string_env(
    raw: object,
    env: dict[str, str],
) -> tuple[str | None, tuple[str, ...]]:
    """Resolve ``{env:VAR}`` references in a single string value.

    Args:
        raw: Raw value from parsed TOML.
        env: Loaded environment mapping.

    Returns:
        ``(resolved_value, missing_vars)``. Non-string values yield
        ``(None, ())``. When any referenced variable is absent from *env*,
        ``resolved_value`` is ``None`` and ``missing_vars`` lists the sorted
        missing variable names.
    """
    if not isinstance(raw, str):
        return None, ()

    standalone = extract_env_var(raw)
    if standalone is not None:
        if standalone not in env:
            return None, (standalone,)
        return env[standalone], ()

    refs = ENV_REF_SEARCH_RE.findall(raw)
    if not refs:
        return raw, ()

    missing = sorted({var for var in refs if var not in env})
    if missing:
        return None, tuple(missing)

    result = raw
    for var in refs:
        result = result.replace(f"{{env:{var}}}", env[var])
    return result, ()


def resolve_env_deep(
    obj: Any,
    env: dict[str, str],
) -> tuple[Any, tuple[str, ...]]:
    """Recursively resolve all ``{env:VAR}`` placeholders in *obj*.

    Never mutates *obj* or exits the process. Any missing variable is
    collected in the returned tuple so callers decide how to handle it.

    Args:
        obj: Nested dict/list/primitive structure.
        env: Loaded environment mapping.

    Returns:
        ``(resolved_copy, sorted_missing_vars)``.
    """
    missing: set[str] = set()

    def _walk(value: Any) -> Any:
        if isinstance(value, dict):
            return {k: _walk(v) for k, v in value.items()}
        if isinstance(value, list):
            return [_walk(item) for item in value]
        if isinstance(value, str):
            resolved, absent = resolve_string_env(value, env)
            if absent:
                missing.update(absent)
                return value
            return resolved
        return value

    return _walk(obj), tuple(sorted(missing))
