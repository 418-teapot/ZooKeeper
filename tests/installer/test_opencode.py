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


def test_opencode_v2_outputs_only_opencode_json_plugins_and_agents(
    tmp_path,
) -> None:
    """Emits opencode.json only, plugins directory URI, disabled, and permissions."""
    (tmp_path / "repo").mkdir()
    toml_data = {
        "profiles": {"poly": {"agents": ["dolphin"]}},
        "providers": {
            "P": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com",
                "api_key": "k",
                "models": {"m": {}},
            }
        },
        "tiers": {"whale": "P/m"},
        "agents": {
            "dolphin": {
                "mode": "primary",
                "tier": "whale",
                "color": "#66CCFF",
                "permissions": {
                    "deny": ["subagent", "ask", "fetch"],
                    "skills": {"*": "deny", "wiki-query": "allow"},
                    "rules": [
                        {
                            "action": "shell",
                            "resource": "rm *",
                            "effect": "ask",
                        },
                        {"action": "edit", "resource": "*", "effect": "deny"},
                        {
                            "action": "edit",
                            "resource": "**/*.md",
                            "effect": "allow",
                        },
                        {
                            "action": "fetch",
                            "resource": "https://example.com/*",
                            "effect": "allow",
                        },
                    ],
                },
            },
            "unused": {"mode": "subagent", "tier": "whale"},
        },
        "hosts": {
            "opencode": {
                "schema": "https://opencode.ai/config.json",
                "disable_builtin_agents": ["explore"],
            }
        },
    }
    spec = _make_spec(toml_data, {}, tmp_path)
    plan = OpenCodeTarget().plan(spec)
    assert isinstance(plan, InstallPlan)

    oc_path = os.path.join(
        str(tmp_path / "home"), ".config", "opencode", "opencode.json"
    )
    tui_path = os.path.join(
        str(tmp_path / "home"), ".config", "opencode", "tui.jsonc"
    )
    assert list(plan.writes) == [oc_path]
    assert tui_path not in plan.writes
    assert [c.label for c in plan.checks] == ["opencode.json 格式校验"]

    cfg = _opencode_json(plan, tmp_path / "home")
    assert cfg["$schema"] == "https://opencode.ai/config.json"
    assert cfg["plugins"] == [f"file://{tmp_path / 'repo'}"]
    assert "plugin" not in cfg
    assert sorted(cfg["agents"]) == ["dolphin", "explore"]
    assert cfg["agents"]["explore"] == {"disabled": True}
    assert cfg["agents"]["dolphin"] == {
        "mode": "primary",
        "model": "P/m",
        "color": "#66CCFF",
        "permissions": [
            {"action": "subagent", "resource": "*", "effect": "deny"},
            {"action": "question", "resource": "*", "effect": "deny"},
            {"action": "webfetch", "resource": "*", "effect": "deny"},
            {"action": "skill", "resource": "*", "effect": "deny"},
            {"action": "skill", "resource": "wiki-query", "effect": "allow"},
            {"action": "shell", "resource": "rm *", "effect": "ask"},
            {"action": "edit", "resource": "*", "effect": "deny"},
            {"action": "edit", "resource": "**/*.md", "effect": "allow"},
            {
                "action": "webfetch",
                "resource": "https://example.com/*",
                "effect": "allow",
            },
        ],
    }
    assert len(plan.clean_rules) == 1
    assert plan.clean_rules[0].backup is False


def test_opencode_v2_providers_models_cost_capabilities_and_thinking(
    tmp_path,
) -> None:
    """Emits V2 provider package, settings, headers/body, and model fields."""
    toml_data = {
        "profiles": {"poly": {"agents": []}},
        "providers": {
            "Anth": {
                "protocol": "anthropic",
                "base_url": "https://anth.example.com",
                "api_key": "k-anth",
                "headers": {"x-prov": "{env:PROV_HDR}"},
                "body": {"stream": True, "trace": {"id": "{env:TRACE_ID}"}},
                "models": {
                    "m": {
                        "id": "anth/m-real",
                        "name": "Anth M",
                        "reasoning": True,
                        "thinking": "high",
                        "cost": {
                            "input": 2.5,
                            "output": 10,
                            "cache_read": 0.25,
                            "cache_write": 1.25,
                        },
                        "limit": {"context": 200000, "output": 16000},
                        "headers": {"x-model": "{env:MOD_HDR}"},
                        "body": {"temperature": 0.3},
                    }
                },
            },
            "OAI": {
                "protocol": "openai-compatible",
                "models": {
                    "a": {"id": "a", "thinking": "max"},
                    "b": {"id": "b", "thinking": "none"},
                },
            },
            "Resp": {
                "protocol": "openai-responses",
                "base_url": "https://r.example.com",
                "api_key": "k-resp",
                "models": {
                    "c": {"id": "c", "thinking": "low"},
                },
            },
            "Other": {
                "protocol": "google",
                "base_url": "https://x.example.com",
                "api_key": "k-other",
                "models": {"g": {"id": "g", "thinking": "high"}},
            },
        },
    }
    spec = _make_spec(
        toml_data,
        {"PROV_HDR": "pv", "TRACE_ID": "t1", "MOD_HDR": "mv"},
        tmp_path,
    )
    plan = OpenCodeTarget().plan(spec)
    assert isinstance(plan, InstallPlan)
    cfg = _opencode_json(plan, tmp_path / "home")

    assert cfg["providers"]["Anth"] == {
        "package": "@opencode/ai/providers/anthropic",
        "settings": {
            "baseURL": "https://anth.example.com",
            "apiKey": "k-anth",
        },
        "headers": {"x-prov": "pv"},
        "body": {"stream": True, "trace": {"id": "t1"}},
        "models": {
            "m": {
                "modelID": "anth/m-real",
                "name": "Anth M",
                "capabilities": {
                    "reasoning": {
                        "supported": True,
                        "effort": ["low", "medium", "high", "max"],
                    }
                },
                "cost": {
                    "input": 2.5,
                    "output": 10,
                    "cache": {"read": 0.25, "write": 1.25},
                },
                "limit": {"context": 200000, "output": 16000},
                "headers": {"x-model": "mv"},
                "body": {"temperature": 0.3},
                "settings": {"effort": "high"},
            }
        },
    }
    assert cfg["providers"]["OAI"] == {
        "package": "@opencode/ai/providers/openai-compatible",
        "models": {
            "a": {
                "modelID": "a",
                "name": "a",
                "settings": {"reasoningEffort": "max"},
            },
            "b": {
                "modelID": "b",
                "name": "b",
            },
        },
    }
    assert "settings" not in cfg["providers"]["OAI"]
    assert (
        cfg["providers"]["Resp"]["package"]
        == "@opencode/ai/providers/openai-compatible-responses"
    )
    assert cfg["providers"]["Resp"]["models"]["c"]["settings"] == {
        "reasoningEffort": "low"
    }
    assert "Other" not in cfg["providers"]
    assert any("protocol" in w for w in plan.warnings)


def test_opencode_v2_reasoning_capabilities_explicit_vs_omitted(
    tmp_path,
) -> None:
    """Emits capabilities.reasoning only when explicitly configured."""
    toml_data = {
        "profiles": {"poly": {"agents": []}},
        "providers": {
            "P": {
                "protocol": "openai-compatible",
                "models": {
                    "on": {"id": "on", "reasoning": True},
                    "off": {"id": "off", "reasoning": False},
                    "omitted": {"id": "omitted"},
                },
            }
        },
    }
    plan = OpenCodeTarget().plan(_make_spec(toml_data, {}, tmp_path))
    assert isinstance(plan, InstallPlan)
    models = _opencode_json(plan, tmp_path / "home")["providers"]["P"][
        "models"
    ]

    assert models["on"]["capabilities"] == {
        "reasoning": {
            "supported": True,
            "effort": ["low", "medium", "high", "max"],
        }
    }
    assert models["off"]["capabilities"] == {"reasoning": {"supported": False}}
    assert "capabilities" not in models["omitted"]


def test_opencode_v2_skips_models_with_invalid_explicit_id(tmp_path) -> None:
    """Omits models whose explicit id is empty or non-string from opencode.json."""
    toml_data = {
        "profiles": {"poly": {"agents": []}},
        "providers": {
            "P": {
                "protocol": "openai-compatible",
                "models": {
                    "good": {"id": "p/good"},
                    "bad_int": {"id": 123},
                    "bad_empty": {"id": ""},
                },
            }
        },
    }
    plan = OpenCodeTarget().plan(_make_spec(toml_data, {}, tmp_path))
    assert isinstance(plan, InstallPlan)
    models = _opencode_json(plan, tmp_path / "home")["providers"]["P"][
        "models"
    ]
    assert list(models) == ["good"]
    assert models["good"]["modelID"] == "p/good"


def test_opencode_v2_builtin_provider_aliases_thinking_suffix_and_title_agent(
    tmp_path,
) -> None:
    """Skips builtin providers, appends #thinking, and emits agents.title."""
    toml_data = {
        "providers": {
            "OpenAI": {"kind": "builtin", "models": {"gpt-5.5": {}}},
            "NoId": {"kind": "builtin", "models": {"x": {}}},
        },
        "tiers": {
            "whale": "OpenAI/gpt-5.5#high",
            "hippo": "OpenAI/gpt-5.5#none",
            "ant": "NoId/x#low",
        },
        "agents": {
            "beaver": {"mode": "subagent", "tier": "whale"},
            "lynx": {"mode": "subagent", "tier": "hippo"},
            "eagle": {
                "mode": "subagent",
                "tier": "whale",
                "model": {"model": "OpenAI/gpt-5.5", "thinking": "medium"},
            },
        },
        "profiles": {"poly": {"agents": ["beaver", "lynx", "eagle"]}},
        "hosts": {
            "opencode": {
                "title_tier": "ant",
                "provider_aliases": {"OpenAI": "openai"},
            }
        },
    }
    spec = _make_spec(toml_data, {}, tmp_path)
    plan = OpenCodeTarget().plan(spec)
    assert isinstance(plan, InstallPlan)
    cfg = _opencode_json(plan, tmp_path / "home")

    assert "providers" not in cfg
    assert "small_model" not in cfg
    assert cfg["agents"]["beaver"]["model"] == "openai/gpt-5.5#high"
    assert cfg["agents"]["lynx"]["model"] == "openai/gpt-5.5"
    assert cfg["agents"]["eagle"]["model"] == "openai/gpt-5.5#medium"
    assert cfg["agents"]["title"] == {"model": "NoId/x#low"}
    assert any("provider_aliases" in w for w in plan.warnings)


def test_opencode_v2_mcp_servers_nested_and_headers_omitted_when_empty(
    tmp_path,
) -> None:
    """Emits mcp.servers with type/url and omits empty headers."""
    toml_data = {
        "profiles": {"poly": {"agents": []}},
        "mcp": {
            "gitlab": {
                "transport": "remote",
                "url": "{env:GITLAB_URL}",
                "headers": {"Private-Token": "{env:GITLAB_TOKEN}"},
            },
            "wiki": {
                "transport": "remote",
                "url": "https://wiki.example.com/mcp",
                "headers": {},
            },
        },
    }
    spec = _make_spec(
        toml_data,
        {"GITLAB_URL": "https://gl.example.com", "GITLAB_TOKEN": "tok-1"},
        tmp_path,
    )
    plan = OpenCodeTarget().plan(spec)
    assert isinstance(plan, InstallPlan)
    cfg = _opencode_json(plan, tmp_path / "home")

    assert cfg["mcp"] == {
        "servers": {
            "gitlab": {
                "type": "remote",
                "url": "https://gl.example.com",
                "headers": {"Private-Token": "tok-1"},
            },
            "wiki": {
                "type": "remote",
                "url": "https://wiki.example.com/mcp",
            },
        }
    }


def test_opencode_v2_error_paths_missing_env_and_unknown_tier(
    tmp_path,
) -> None:
    """Missing env or unknown tier on active agent or title_tier yields PlanError."""
    toml_agent_env = {
        "profiles": {"poly": {"agents": ["dolphin"]}},
        "tiers": {"whale": "{env:MISSING_M}"},
        "agents": {"dolphin": {"mode": "primary", "tier": "whale"}},
    }
    outcome = OpenCodeTarget().plan(_make_spec(toml_agent_env, {}, tmp_path))
    assert isinstance(outcome, PlanError)
    assert "MISSING_M" in outcome.reason

    toml_agent_tier = {
        "profiles": {"poly": {"agents": ["dolphin"]}},
        "tiers": {},
        "agents": {"dolphin": {"mode": "primary", "tier": "ghost"}},
    }
    outcome2 = OpenCodeTarget().plan(_make_spec(toml_agent_tier, {}, tmp_path))
    assert isinstance(outcome2, PlanError)
    assert "ghost" in outcome2.reason

    toml_title_env = {
        "profiles": {"poly": {"agents": []}},
        "tiers": {"ant": "{env:MISSING_TITLE}"},
        "hosts": {"opencode": {"title_tier": "ant"}},
    }
    outcome3 = OpenCodeTarget().plan(_make_spec(toml_title_env, {}, tmp_path))
    assert isinstance(outcome3, PlanError)
    assert "MISSING_TITLE" in outcome3.reason

    toml_title_tier = {
        "profiles": {"poly": {"agents": []}},
        "tiers": {},
        "hosts": {"opencode": {"title_tier": "missing_ant"}},
    }
    outcome4 = OpenCodeTarget().plan(_make_spec(toml_title_tier, {}, tmp_path))
    assert isinstance(outcome4, PlanError)
    assert "missing_ant" in outcome4.reason


def test_opencode_v2_plans_real_config_mono_and_poly(tmp_path) -> None:
    """Real config.toml produces valid V2 poly and mono plans."""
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

        oc_path = os.path.join(
            str(tmp_path / "home"), ".config", "opencode", "opencode.json"
        )
        assert list(plan.writes) == [oc_path]

        cfg = _opencode_json(plan, tmp_path / "home")
        assert cfg["plugins"] == [f"file://{REPO_ROOT}"]
        assert "small_model" not in cfg
        assert cfg["agents"]["title"] == {"model": "openai/gpt-5.5"}
        assert cfg["agents"]["plan"] == {"disabled": True}
        active = [
            name
            for name, a in cfg["agents"].items()
            if not a.get("disabled") and name != "title"
        ]
        assert len(active) == expected_active
