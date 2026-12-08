"""Tests for installer.hosts.pi: PiTarget declarative planning."""

from __future__ import annotations

import json
import os
from pathlib import Path

from installer.hosts.pi import PiTarget
from installer.plan import InstallPlan
from installer.spec import build_spec


def _plan_pi(toml_data: dict, env: dict[str, str], tmp_path: Path):
    spec, _warnings, err = build_spec(
        {
            "zoo": {"mode": {"poly": {"agents": ["dolphin", "beaver"]}}},
            **toml_data,
        },
        env,
        project_dir=str(tmp_path / "repo"),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert err is None and spec is not None
    plan = PiTarget().plan(spec)
    assert isinstance(plan, InstallPlan)
    pi_dir = tmp_path / "home" / ".pi" / "agent"
    return (
        plan,
        json.loads(plan.writes[os.path.join(str(pi_dir), "settings.json")]),
        json.loads(plan.writes[os.path.join(str(pi_dir), "models.json")]),
        json.loads(plan.writes[os.path.join(str(pi_dir), "agents.json")]),
    )


def test_pi_models_anthropic_v1_strip_openai_and_thinking(tmp_path) -> None:
    """Converts Anthropic/OpenAI providers, strips /v1, maps cost and compat."""
    toml_data = {
        "provider": {
            "Anth": {
                "npm": "@ai-sdk/anthropic",
                "options": {
                    "baseURL": "https://api.example.com/v1",
                    "apiKey": "k1",
                    "headers": {"x-test": "1"},
                },
                "models": {
                    "m1": {
                        "id": "anth/m1",
                        "name": "M1",
                        "reasoning": True,
                        "thinking": "high",
                        "limit": {"context": 128000, "output": 32000},
                        "cost": {
                            "input": 1,
                            "output": 2,
                            "cache_read": 0.1,
                            "cache_write": 0.2,
                        },
                    }
                },
            },
            "OAI": {
                "npm": "@ai-sdk/openai-compatible",
                "options": {
                    "baseURL": "https://oai.example.com/v1",
                    "apiKey": "k2",
                },
                "models": {"m2": {"id": "m2", "thinking": "none"}},
            },
            "Unknown": {
                "npm": "@ai-sdk/unknown",
                "options": {"baseURL": "https://x", "apiKey": "k"},
            },
            "OpenAI": {
                "builtin": True,
                "pi_id": "openai-codex",
                "models": {"gpt-5.5": {}},
            },
        },
        "defaults": {"model": "Anth/m1"},
    }
    plan, settings, models, _agents = _plan_pi(toml_data, {}, tmp_path)

    assert sorted(models["providers"]) == ["Anth", "OAI"]
    anth = models["providers"]["Anth"]
    assert anth["api"] == "anthropic-messages"
    assert anth["baseUrl"] == "https://api.example.com"
    assert anth["models"][0]["compat"] == {"forceAdaptiveThinking": True}
    assert anth["models"][0]["cost"]["cacheRead"] == 0.1
    assert anth["models"][0]["contextWindow"] == 128000

    oai = models["providers"]["OAI"]
    assert oai["api"] == "openai-completions"
    assert oai["baseUrl"] == "https://oai.example.com/v1"
    assert "compat" not in oai["models"][0]

    assert settings["defaultProvider"] == "Anth"
    assert settings["defaultModel"] == "anth/m1"
    assert any("@ai-sdk/unknown" in w for w in plan.warnings)


def test_pi_settings_passthrough_reserved_keys_and_builtin_default(
    tmp_path,
) -> None:
    """Merges [pi] options, ignores reserved keys, resolves builtin pi_id."""
    toml_data = {
        "pi": {
            "defaultThinkingLevel": "high",
            "retry": {"maxRetries": 10},
            "extensions": ["/hack.ts"],
            "defaultProvider": "Bad",
        },
        "provider": {
            "OpenAI": {
                "builtin": True,
                "pi_id": "openai-codex",
                "models": {"gpt-5.5": {"id": "gpt-5.5-id"}},
            }
        },
        "defaults": {"model": "{env:ZOO_WHALE_MODEL}"},
    }
    plan, settings, _models, _agents = _plan_pi(
        toml_data, {"ZOO_WHALE_MODEL": "OpenAI/gpt-5.5"}, tmp_path
    )
    assert settings["defaultThinkingLevel"] == "high"
    assert settings["retry"] == {"maxRetries": 10}
    assert settings["extensions"] == [str(tmp_path / "repo" / "src" / "pi.ts")]
    assert settings["defaultProvider"] == "openai-codex"
    assert settings["defaultModel"] == "gpt-5.5-id"
    assert any("pi.extensions" in w for w in plan.warnings)
    assert any("pi.defaultProvider" in w for w in plan.warnings)


def test_pi_agents_resolution_and_fail_closed_warnings(tmp_path) -> None:
    """Resolves valid agents (including builtin pi_id) and skips bad entries."""
    toml_data = {
        "provider": {
            "P": {
                "npm": "@ai-sdk/anthropic",
                "options": {"baseURL": "https://x", "apiKey": "k"},
                "models": {
                    "m": {"id": "p/m"},
                    "bad_id": {"id": 123},
                },
            },
            "OpenAI": {
                "builtin": True,
                "pi_id": "openai-codex",
                "models": {"gpt-5.5": {}},
            },
            "BadBuiltin": {
                "builtin": True,
                "models": {"x": {}},
            },
        },
        "agent": {
            "dolphin": {"mode": "primary", "model": "{env:M_OK}"},
            "beaver": {"mode": "subagent", "model": "OpenAI/gpt-5.5"},
            "missing_env": {"mode": "subagent", "model": "{env:NO_ENV}"},
            "bad_ref": {"mode": "subagent", "model": "no-slash"},
            "unknown_prov": {"mode": "subagent", "model": "Ghost/m"},
            "unknown_model": {"mode": "subagent", "model": "P/nope"},
            "bad_id": {"mode": "subagent", "model": "P/bad_id"},
            "bad_builtin": {"mode": "subagent", "model": "BadBuiltin/x"},
        },
    }
    plan, _settings, _models, agents = _plan_pi(
        toml_data, {"M_OK": "P/m"}, tmp_path
    )
    assert agents == {
        "agents": {
            "dolphin": {"provider": "P", "model": "p/m"},
            "beaver": {"provider": "openai-codex", "model": "gpt-5.5"},
        }
    }
    assert len(plan.warnings) >= 6
