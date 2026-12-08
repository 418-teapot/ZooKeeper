"""Declarative installation plan types and the uniform HostTarget protocol."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from installer.spec import InstallSpec


def format_json(data: Any) -> str:
    """Serialize *data* as pretty UTF-8 JSON with a trailing newline.

    Args:
        data: JSON-serializable object.

    Returns:
        Formatted JSON string.
    """
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


@dataclass(frozen=True)
class CleanRule:
    """Declares stale files or cache directories removed before writing.

    When *suffix* is a string (e.g. ``".md"``), top-level files inside
    *directory* matching that suffix and absent from ``InstallPlan.writes``
    are removed. When *suffix* is ``None``, *directory* itself is removed
    recursively before writing (for runtime cache resets).
    """

    directory: str
    suffix: str | None = None
    backup: bool = True


@dataclass(frozen=True)
class Check:
    """Post-apply validation step for an installed host."""

    label: str
    run: Callable[[], str | None]


def json_file_check(path: str, label: str) -> Check:
    """Create a ``Check`` verifying that *path* parses as valid JSON.

    Args:
        path: File path to validate after writing.
        label: Human-readable label shown in validation output.

    Returns:
        A ``Check`` returning ``None`` on valid JSON or an error string.
    """

    def _check() -> str | None:
        try:
            with open(path, encoding="utf-8") as f:
                json.load(f)
        except (OSError, json.JSONDecodeError) as exc:
            return f"{label} 格式无效: {exc}"
        return None

    return Check(label=f"{label} 格式校验", run=_check)


@dataclass(frozen=True)
class Skip:
    """Indicates a host target intentionally skipped installation."""

    host: str
    reason: str
    warnings: tuple[str, ...] = ()


@dataclass(frozen=True)
class PlanError:
    """Indicates an unrecoverable planning error for a host target."""

    host: str
    reason: str
    warnings: tuple[str, ...] = ()


@dataclass(frozen=True)
class InstallPlan:
    """Pure declarative file plan produced by a ``HostTarget``."""

    host: str
    writes: dict[str, str]
    copies: dict[str, str] = field(default_factory=dict)
    clean_rules: tuple[CleanRule, ...] = ()
    checks: tuple[Check, ...] = ()
    notices: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()
    tips: tuple[str, ...] = ()
    written_summary: tuple[str, ...] = ()


PlanOutcome = InstallPlan | Skip | PlanError


class HostTarget(Protocol):
    """Uniform adapter contract implemented by every supported host."""

    name: str
    binary: str

    def detect(self) -> bool:
        """Return whether this host is installed on the current machine."""
        ...

    def plan(self, spec: InstallSpec) -> PlanOutcome:
        """Project *spec* into a declarative ``InstallPlan`` without writing."""
        ...
