"""Tests for installer.hosts.pi: PiTarget declarative planning."""

from __future__ import annotations

import json
import os
from pathlib import Path

import installer.hosts.pi as pi_mod
from installer.hosts.pi import PiTarget
from installer.plan import InstallPlan
from installer.spec import build_spec


def _plan_pi(toml_data: dict, env: dict[str, str], tmp_path: Path):
    spec, spec_warnings, err = build_spec(
        {
            "profiles": {"poly": {"agents": ["dolphin", "beaver"]}},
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
    settings_path = os.path.join(str(pi_dir), "settings.json")
    models_path = os.path.join(str(pi_dir), "models.json")
    agents_path = os.path.join(str(pi_dir), "agents.json")
    assert set(plan.writes) == {settings_path, models_path}
    assert agents_path not in plan.writes
    assert not any("agents.json" in check.label for check in plan.checks)
    assert not any("agents.json" in line for line in plan.written_summary)
    return (
        plan,
        spec_warnings,
        json.loads(plan.writes[settings_path]),
        json.loads(plan.writes[models_path]),
    )


def test_pi_models_protocol_mapping_headers_and_body_warnings(
    tmp_path,
) -> None:
    """Maps exact protocols, keeps provider/model headers, warns on body."""
    toml_data = {
        "providers": {
            "Anth": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com/v1",
                "api_key": "k1",
                "headers": {"x-test": "{env:HDR_VAL}"},
                "body": {"extra_prov": True},
                "models": {
                    "m1": {
                        "id": "anth/m1",
                        "name": "M1",
                        "reasoning": True,
                        "thinking": "high",
                        "headers": {"x-model": "{env:MOD_HDR}"},
                        "body": {"temperature": 0.2},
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
                "protocol": "openai-compatible",
                "base_url": "https://oai.example.com/v1",
                "api_key": "k2",
                "models": {"m2": {"id": "m2", "thinking": "none"}},
            },
            "Resp": {
                "protocol": "openai-responses",
                "base_url": "https://resp.example.com/v1",
                "api_key": "k3",
                "models": {"r1": {"id": "r1"}},
            },
            "Unknown": {
                "protocol": "custom-anthropic-like",
                "base_url": "https://x",
                "api_key": "k",
            },
            "OpenAI": {
                "kind": "builtin",
                "models": {"gpt-5.5": {}},
            },
        },
        "tiers": {"whale": "Anth/m1"},
        "agents": {
            "dolphin": {"mode": "primary", "tier": "whale"},
        },
    }
    plan, _sw, settings, models = _plan_pi(
        toml_data, {"HDR_VAL": "1", "MOD_HDR": "2"}, tmp_path
    )

    assert sorted(models["providers"]) == ["Anth", "OAI", "Resp"]
    anth = models["providers"]["Anth"]
    assert anth["api"] == "anthropic-messages"
    assert anth["baseUrl"] == "https://api.example.com"
    assert anth["headers"] == {"x-test": "1"}
    assert anth["models"][0]["headers"] == {"x-model": "2"}
    assert anth["models"][0]["compat"] == {"forceAdaptiveThinking": True}
    assert anth["models"][0]["cost"]["cacheRead"] == 0.1
    assert anth["models"][0]["contextWindow"] == 128000

    oai = models["providers"]["OAI"]
    assert oai["api"] == "openai-completions"
    assert oai["baseUrl"] == "https://oai.example.com/v1"
    assert "headers" not in oai["models"][0]
    assert "compat" not in oai["models"][0]

    resp = models["providers"]["Resp"]
    assert resp["api"] == "openai-responses"
    assert resp["baseUrl"] == "https://resp.example.com/v1"

    assert settings["defaultProvider"] == "Anth"
    assert settings["defaultModel"] == "anth/m1"
    assert any("custom-anthropic-like" in w for w in plan.warnings)
    assert any("providers.Anth" in w and "body" in w for w in plan.warnings)
    assert any(
        "providers.Anth.models.m1" in w and "body" in w for w in plan.warnings
    )


def test_pi_settings_passthrough_reserved_keys_and_builtin_default(
    tmp_path,
) -> None:
    """Translates [hosts.pi], ignores reserved keys, resolves primary agent default."""
    toml_data = {
        "profiles": {"poly": {"agents": ["beaver", "dolphin", "mola"]}},
        "hosts": {
            "pi": {
                "default_thinking_level": "high",
                "retry": {"max_retries": 10},
                "theme": "dark",
                "extensions": ["/hack.ts"],
                "defaultProvider": "Bad",
                "provider_aliases": {"OpenAI": "openai-codex"},
            }
        },
        "providers": {
            "OpenAI": {
                "kind": "builtin",
                "models": {
                    "gpt-5.5": {"id": "gpt-5.5-id"},
                    "other": {"id": "other-id"},
                },
            }
        },
        "tiers": {"whale": "{env:ZOO_WHALE_MODEL}"},
        "agents": {
            "beaver": {"mode": "subagent", "model": "OpenAI/other"},
            "dolphin": {"mode": "primary", "tier": "whale"},
            "mola": {"mode": "primary", "model": "OpenAI/other"},
        },
    }
    plan, _sw, settings, _models = _plan_pi(
        toml_data, {"ZOO_WHALE_MODEL": "OpenAI/gpt-5.5"}, tmp_path
    )
    assert settings["defaultThinkingLevel"] == "high"
    assert settings["retry"] == {"maxRetries": 10}
    assert settings["theme"] == "dark"
    assert "provider_aliases" not in settings
    assert settings["extensions"] == [str(tmp_path / "repo" / "src" / "pi.ts")]
    assert settings["defaultProvider"] == "openai-codex"
    assert settings["defaultModel"] == "gpt-5.5-id"
    assert any("extensions" in w for w in plan.warnings)
    assert any("defaultProvider" in w for w in plan.warnings)


def test_pi_omits_agents_json_and_legacy_builder(tmp_path) -> None:
    """Pi target emits only settings.json and models.json without agents.json."""
    assert not hasattr(pi_mod, "_build_agents")
    toml_data = {
        "providers": {
            "P": {
                "protocol": "anthropic",
                "base_url": "https://x",
                "api_key": "k",
                "models": {"m": {"id": "p/m"}},
            }
        },
        "tiers": {"ok_tier": "P/m"},
        "agents": {
            "dolphin": {"mode": "primary", "tier": "ok_tier"},
        },
    }
    plan, _sw, settings, models = _plan_pi(toml_data, {}, tmp_path)
    assert settings["defaultProvider"] == "P"
    assert settings["defaultModel"] == "p/m"
    assert "P" in models["providers"]
    assert len(plan.checks) == 2


def test_pi_default_model_skips_with_warning_when_primary_or_model_missing(
    tmp_path,
) -> None:
    """Skips defaultProvider/defaultModel with warning when primary/model unavailable."""
    no_primary_toml = {
        "profiles": {"poly": {"agents": ["beaver"]}},
        "agents": {"beaver": {"mode": "subagent", "model": "P/m"}},
    }
    plan1, _sw1, settings1, _m1 = _plan_pi(no_primary_toml, {}, tmp_path)
    assert "defaultProvider" not in settings1
    assert "defaultModel" not in settings1
    assert any("defaultProvider/defaultModel" in w for w in plan1.warnings)

    missing_env_toml = {
        "profiles": {"poly": {"agents": ["dolphin"]}},
        "tiers": {"whale": "{env:MISSING_WHALE}"},
        "agents": {"dolphin": {"mode": "primary", "tier": "whale"}},
    }
    plan2, _sw2, settings2, _m2 = _plan_pi(missing_env_toml, {}, tmp_path)
    assert "defaultProvider" not in settings2
    assert "defaultModel" not in settings2
    assert any("defaultProvider/defaultModel" in w for w in plan2.warnings)

    unknown_model_toml = {
        "profiles": {"poly": {"agents": ["dolphin"]}},
        "providers": {
            "Cambricon": {
                "protocol": "anthropic",
                "base_url": "https://x",
                "api_key": "k",
                "models": {"glm-5.3": {"id": "glm-5.3"}},
            }
        },
        "tiers": {"whale": "Cambricon/glm-5.1"},
        "agents": {"dolphin": {"mode": "primary", "tier": "whale"}},
    }
    plan3, _sw3, settings3, _m3 = _plan_pi(unknown_model_toml, {}, tmp_path)
    assert "defaultProvider" not in settings3
    assert "defaultModel" not in settings3
    assert any("defaultProvider/defaultModel" in w for w in plan3.warnings)


def test_pi_skips_models_with_invalid_explicit_id(tmp_path) -> None:
    """Omits models whose explicit id is empty or non-string from models.json."""
    toml_data = {
        "profiles": {"poly": {"agents": ["dolphin"]}},
        "providers": {
            "P": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com/v1",
                "api_key": "k",
                "models": {
                    "good": {"id": "p/good"},
                    "bad_int": {"id": 123},
                    "bad_empty": {"id": ""},
                },
            }
        },
        "tiers": {"whale": "P/good"},
        "agents": {"dolphin": {"mode": "primary", "tier": "whale"}},
    }
    _plan, _sw, _settings, models = _plan_pi(toml_data, {}, tmp_path)
    emitted_ids = [m["id"] for m in models["providers"]["P"]["models"]]
    assert emitted_ids == ["p/good"]
