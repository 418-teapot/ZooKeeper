"""Tests for installer.hosts.opencode: OpenCodeTarget declarative planning."""

from __future__ import annotations

import json
import os
from pathlib import Path

from installer.hosts.opencode import OpenCodeTarget
from installer.plan import InstallPlan, PlanError
from installer.spec import build_spec, load_spec

REPO_ROOT = Path(__file__).resolve().parents[2]


def _make_spec(toml_data: dict, env: dict[str, str], tmp_path: Path):
    spec, _warnings, err = build_spec(
        toml_data,
        env,
        project_dir=str(tmp_path / "repo"),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert err is None and spec is not None
    return spec


def _opencode_json(plan: InstallPlan, home: Path) -> dict:
    path = os.path.join(str(home), ".config", "opencode", "opencode.json")
    return json.loads(plan.writes[path])


def test_opencode_filters_agents_keeps_disabled_and_translates_permissions(
    tmp_path,
) -> None:
    """Emits profile agents plus disable=true agents with host permission keys."""
    toml_data = {
        "$schema": "https://opencode.ai/config.json",
        "zoo": {"mode": {"poly": {"agents": ["dolphin"]}}},
        "provider": {
            "P": {
                "npm": "@ai-sdk/anthropic",
                "options": {
                    "baseURL": "https://api.example.com",
                    "apiKey": "k",
                },
                "models": {"m": {"id": "p/m", "thinking": "high"}},
            }
        },
        "agent": {
            "dolphin": {
                "mode": "primary",
                "model": "P/m",
                "permission": {
                    "subagent": "allow",
                    "ask": "allow",
                    "fetch": "deny",
                    "edit": "allow",
                },
            },
            "unused": {"mode": "subagent", "model": "P/m"},
            "explore": {"disable": True},
        },
        "defaults": {"model": "P/m"},
    }
    spec = _make_spec(toml_data, {}, tmp_path)
    plan = OpenCodeTarget().plan(spec)
    assert isinstance(plan, InstallPlan)

    cfg = _opencode_json(plan, tmp_path / "home")
    assert sorted(cfg["agent"]) == ["dolphin", "explore"]
    assert cfg["agent"]["dolphin"]["permission"] == {
        "task": "allow",
        "question": "allow",
        "webfetch": "deny",
        "edit": "allow",
    }
    assert cfg["provider"]["P"]["models"]["m"]["options"] == {"effort": "high"}
    assert "thinking" not in cfg["provider"]["P"]["models"]["m"]
    assert len(plan.clean_rules) == 1
    assert plan.clean_rules[0].backup is False


def test_opencode_thinking_openai_and_unsupported_npm(tmp_path) -> None:
    """Translates thinking for OpenAI SDKs and warns on unsupported npm."""
    toml_data = {
        "zoo": {"mode": {"poly": {"agents": []}}},
        "provider": {
            "OAI": {
                "npm": "@ai-sdk/openai-compatible",
                "options": {"baseURL": "https://x", "apiKey": "k"},
                "models": {
                    "a": {"id": "a", "thinking": "max"},
                    "b": {"id": "b", "thinking": "none"},
                },
            },
            "Other": {
                "npm": "@ai-sdk/google",
                "options": {"baseURL": "https://x", "apiKey": "k"},
                "models": {"g": {"id": "g", "thinking": "high"}},
            },
        },
    }
    spec = _make_spec(toml_data, {}, tmp_path)
    plan = OpenCodeTarget().plan(spec)
    assert isinstance(plan, InstallPlan)
    cfg = _opencode_json(plan, tmp_path / "home")
    assert cfg["provider"]["OAI"]["models"]["a"]["options"] == {
        "reasoning_effort": "max"
    }
    assert "options" not in cfg["provider"]["OAI"]["models"]["b"]
    assert "options" not in cfg["provider"]["Other"]["models"]["g"]
    assert any("不支持该翻译" in w for w in plan.warnings)


def test_opencode_builtin_provider_rewrites_and_variants(tmp_path) -> None:
    """Drops builtin providers, injects per-agent variants, rewrites refs."""
    toml_data = {
        "provider": {
            "OpenAI": {
                "builtin": True,
                "opencode_id": "openai",
                "models": {"gpt-5.5": {}},
            },
            "NoId": {"builtin": True, "models": {"x": {}}},
        },
        "agent": {
            "beaver": {"mode": "subagent", "model": "OpenAI/gpt-5.5"},
            "lynx": {"mode": "subagent", "model": "NoId/x"},
        },
        "defaults": {"model": "OpenAI/gpt-5.5", "small_model": "NoId/x"},
        "zoo": {
            "mode": {"poly": {"agents": ["beaver", "lynx"]}},
            "variants": {
                "OpenAI/gpt-5.5": "high",
                "beaver": {"OpenAI/gpt-5.5": "low"},
            },
        },
    }
    spec = _make_spec(toml_data, {}, tmp_path)
    plan = OpenCodeTarget().plan(spec)
    assert isinstance(plan, InstallPlan)

    cfg = _opencode_json(plan, tmp_path / "home")
    assert "provider" not in cfg
    assert cfg["model"] == "openai/gpt-5.5"
    assert cfg["small_model"] == "NoId/x"
    assert cfg["agent"]["beaver"]["model"] == "openai/gpt-5.5"
    assert cfg["agent"]["beaver"]["variant"] == "low"
    assert any("opencode_id" in w for w in plan.warnings)

    model_json = os.path.join(
        str(tmp_path / "home"), ".local", "state", "opencode", "model.json"
    )
    assert json.loads(plan.writes[model_json]) == {
        "recent": [],
        "favorite": [],
        "variant": {"openai/gpt-5.5": "high"},
    }


def test_opencode_missing_required_env_returns_plan_error(tmp_path) -> None:
    """Missing env var referenced by active agent or defaults yields PlanError."""
    toml_data = {
        "zoo": {"mode": {"poly": {"agents": ["dolphin"]}}},
        "agent": {"dolphin": {"mode": "primary", "model": "{env:MISSING_M}"}},
    }
    spec = _make_spec(toml_data, {}, tmp_path)
    outcome = OpenCodeTarget().plan(spec)
    assert isinstance(outcome, PlanError)
    assert "MISSING_M" in outcome.reason

    toml_defaults = {
        "zoo": {"mode": {"poly": {"agents": []}}},
        "defaults": {"model": "{env:MISSING_DEF}"},
    }
    spec2 = _make_spec(toml_defaults, {}, tmp_path)
    outcome2 = OpenCodeTarget().plan(spec2)
    assert isinstance(outcome2, PlanError)
    assert "MISSING_DEF" in outcome2.reason


def test_opencode_plans_real_config_mono_and_poly(tmp_path) -> None:
    """Real config.toml produces valid poly and mono plans."""
    env_file = tmp_path / ".env"
    env_file.write_text(
        "ZOO_WHALE_MODEL=OpenAI/gpt-5.5\n"
        "ZOO_HIPPO_MODEL=OpenAI/gpt-5.5\n"
        "ZOO_ANT_MODEL=OpenAI/gpt-5.5\n",
        encoding="utf-8",
    )
    for mode, expected_active in [("poly", 7), ("mono", 2)]:
        loaded = load_spec(
            str(REPO_ROOT / "config.toml"),
            str(env_file),
            project_dir=str(REPO_ROOT),
            home_dir=str(tmp_path / "home"),
            selected_mode=mode,
        )
        assert loaded.spec is not None
        plan = OpenCodeTarget().plan(loaded.spec)
        assert isinstance(plan, InstallPlan)
        cfg = _opencode_json(plan, tmp_path / "home")
        active = [
            name for name, a in cfg["agent"].items() if not a.get("disable")
        ]
        assert len(active) == expected_active
        assert cfg["agent"]["plan"]["disable"] is True
