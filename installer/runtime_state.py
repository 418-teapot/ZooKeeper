"""Unified non-secret runtime state materialization (~/.zoo/runtime.json)."""

from __future__ import annotations

import copy
import os
import tempfile
from typing import Any

from installer.output import warn
from installer.plan import format_json
from installer.spec import (
    InstallSpec,
    resolve_model_target,
    split_model_ref,
)

SCHEMA_VERSION = 2


def runtime_state_path(home: str | None = None) -> str:
    """Return the unified runtime state file path (``~/.zoo/runtime.json``).

    Args:
        home: Override for the user's home directory; defaults to ``~``.

    Returns:
        The absolute path of the runtime state file under *home*.
    """
    base = home if home is not None else os.path.expanduser("~")
    return os.path.join(base, ".zoo", "runtime.json")


def _resolve_model_descriptor(
    spec: InstallSpec,
    *,
    model_raw: str | None,
    model_resolved: str | None,
    model_missing_vars: tuple[str, ...],
    thinking: str | None,
    tier_name: str | None,
) -> dict[str, Any] | None:
    resolved, missing, target_thinking, unknown_tier = resolve_model_target(
        model_raw=model_raw,
        model_resolved=model_resolved,
        model_missing_vars=model_missing_vars,
        thinking=thinking,
        tier_name=tier_name,
        tiers=spec.tiers,
    )
    if unknown_tier is not None or missing or resolved is None:
        return None

    parts = split_model_ref(resolved)
    if parts is None:
        return None
    provider, model_key = parts

    prov_spec = spec.providers.get(provider)
    if prov_spec is None:
        return None
    model_spec = prov_spec.models.get(model_key)
    if model_spec is None or not model_spec.registry_id:
        return None

    resolved_thinking = (
        target_thinking if target_thinking is not None else model_spec.thinking
    )
    return {
        "provider": provider,
        "key": model_key,
        "id": model_spec.registry_id,
        "kind": prov_spec.kind,
        "thinking": resolved_thinking,
    }


def build_runtime_state(spec: InstallSpec) -> dict[str, Any]:
    """Project *spec* into the secret-free schema-v2 runtime state payload.

    Provider credentials (``api_key``, ``base_url``, ``headers``, ``body``)
    and ``mcp`` entries are intentionally excluded so host runtimes never
    receive plaintext secrets through ``runtime.json``.

    Args:
        spec: Parsed installation specification.

    Returns:
        A JSON-serializable dictionary matching the ``runtime.json`` contract.
    """
    tiers: dict[str, dict[str, Any] | None] = {}
    for tier_name, tier in spec.tiers.items():
        tiers[tier_name] = _resolve_model_descriptor(
            spec,
            model_raw=tier.model_raw,
            model_resolved=tier.model_resolved,
            model_missing_vars=tier.missing_vars,
            thinking=tier.thinking,
            tier_name=None,
        )

    agents: dict[str, dict[str, Any]] = {}
    for agent_name, agent in spec.agents.items():
        agents[agent_name] = {
            "mode": agent.mode,
            "tier": agent.tier,
            "color": agent.color or None,
            "model": _resolve_model_descriptor(
                spec,
                model_raw=agent.model_raw,
                model_resolved=agent.model_resolved,
                model_missing_vars=agent.model_missing_vars,
                thinking=agent.thinking,
                tier_name=agent.tier,
            ),
            "permissions": {
                "deny": list(agent.permissions.deny),
                "skills": (
                    dict(agent.permissions.skills)
                    if agent.permissions.skills is not None
                    else {}
                ),
                "rules": [
                    {
                        "action": rule.action,
                        "resource": rule.resource,
                        "effect": rule.effect,
                    }
                    for rule in agent.permissions.rules
                ],
            },
        }

    return {
        "schemaVersion": SCHEMA_VERSION,
        "mode": spec.profile.name,
        "profile": {
            "agents": list(spec.profile.agents),
            "skills": list(spec.profile.skills),
            "hooks": list(spec.profile.hooks),
            "tools": list(spec.profile.tools),
            "commands": list(spec.profile.commands),
        },
        "tiers": tiers,
        "agents": agents,
        "hostAliases": {
            "opencode": dict(spec.hosts.opencode.provider_aliases),
            "pi": dict(spec.hosts.pi.provider_aliases),
        },
        "runtime": (
            copy.deepcopy(spec.runtime) if spec.runtime is not None else {}
        ),
    }


def write_runtime_state(spec: InstallSpec, path: str | None = None) -> bool:
    """Atomically write *spec*'s runtime state as formatted UTF-8 JSON.

    Creates parent directories as needed. On failure, prints a Chinese warning
    and returns ``False`` so the caller can abort installation.

    Args:
        spec: Parsed installation specification.
        path: Target file path; defaults to ``~/.zoo/runtime.json``.

    Returns:
        ``True`` on success, ``False`` otherwise.
    """
    state_path = path or runtime_state_path(spec.home_dir)
    payload = format_json(build_runtime_state(spec))
    parent = os.path.dirname(os.path.abspath(state_path))
    tmp_path: str | None = None
    try:
        os.makedirs(parent, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(
            prefix=".runtime.", suffix=".tmp", dir=parent
        )
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.replace(tmp_path, state_path)
    except OSError as exc:
        if tmp_path is not None and os.path.lexists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        warn(f"写入运行态文件失败: {state_path}: {exc}")
        return False
    return True
