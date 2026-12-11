"""Tests for installer.runtime_state: ~/.zoo/runtime.json materialization."""

from __future__ import annotations

import json
from pathlib import Path

from installer.runtime_state import (
    build_runtime_state,
    runtime_state_path,
    write_runtime_state,
)
from installer.spec import build_spec

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_runtime_state_path_uses_home_or_default(
    tmp_path, monkeypatch
) -> None:
    """Returns <home>/.zoo/runtime.json and expands ~ when home is omitted."""
    assert runtime_state_path(str(tmp_path)) == str(
        tmp_path / ".zoo" / "runtime.json"
    )
    monkeypatch.setenv("HOME", str(tmp_path))
    assert runtime_state_path() == str(tmp_path / ".zoo" / "runtime.json")


def test_build_runtime_state_projects_schema_v2_without_secrets(
    tmp_path,
) -> None:
    """Projects profile, tiers, agents, aliases, and runtime without secrets."""
    toml_data = {
        "profiles": {
            "poly": {
                "agents": ["dolphin", "beaver"],
                "skills": ["beaver-tdd"],
                "hooks": ["auto-debug"],
                "tools": ["ask"],
                "commands": ["go"],
            }
        },
        "providers": {
            "Anth": {
                "protocol": "anthropic",
                "base_url": "https://secret-gateway.example.com/v1",
                "api_key": "sk-super-secret-api-key",
                "headers": {"x-provider-secret": "prov-secret-hdr"},
                "body": {"secret_body_flag": "prov-secret-body"},
                "models": {
                    "m1": {
                        "id": "anth/m1-id",
                        "thinking": "medium",
                        "headers": {"x-model-secret": "mod-secret-hdr"},
                        "body": {"secret_model_flag": "mod-secret-body"},
                    },
                    "m2": {
                        "id": "anth/m2-id",
                        "thinking": "high",
                    },
                },
            },
            "OpenAI": {
                "kind": "builtin",
                "models": {
                    "gpt-5.5": {},
                },
            },
        },
        "tiers": {
            "whale": "Anth/m1#high",
            "hippo": "Anth/m2",
            "ant": "OpenAI/gpt-5.5",
        },
        "agents": {
            "dolphin": {
                "mode": "primary",
                "tier": "whale",
                "color": "#66CCFF",
                "permissions": {
                    "deny": ["websearch"],
                    "skills": {"beaver-*": "deny"},
                    "rules": [
                        {
                            "action": "shell",
                            "resource": "rm *",
                            "effect": "ask",
                        }
                    ],
                },
            },
            "beaver": {
                "mode": "subagent",
                "tier": "ant",
                "model": "Anth/m1",
            },
        },
        "mcp": {
            "gitlab": {
                "transport": "remote",
                "url": "https://mcp.secret.example.com",
                "headers": {"Private-Token": "glpat-secret-token"},
            }
        },
        "hosts": {
            "opencode": {"provider_aliases": {"OpenAI": "openai"}},
            "pi": {"provider_aliases": {"OpenAI": "openai-codex"}},
        },
        "runtime": {
            "validation": {"context_word_limit": 200},
            "ask": {"timeout": 1200},
        },
    }
    spec, _warnings, err = build_spec(
        toml_data,
        {},
        project_dir=str(tmp_path / "repo"),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert err is None and spec is not None

    state = build_runtime_state(spec)
    assert state == {
        "schemaVersion": 2,
        "mode": "poly",
        "profile": {
            "agents": ["dolphin", "beaver"],
            "skills": ["beaver-tdd"],
            "hooks": ["auto-debug"],
            "tools": ["ask"],
            "commands": ["go"],
        },
        "tiers": {
            "whale": {
                "provider": "Anth",
                "key": "m1",
                "id": "anth/m1-id",
                "kind": "custom",
                "thinking": "high",
            },
            "hippo": {
                "provider": "Anth",
                "key": "m2",
                "id": "anth/m2-id",
                "kind": "custom",
                "thinking": "high",
            },
            "ant": {
                "provider": "OpenAI",
                "key": "gpt-5.5",
                "id": "gpt-5.5",
                "kind": "builtin",
                "thinking": None,
            },
        },
        "agents": {
            "dolphin": {
                "mode": "primary",
                "tier": "whale",
                "color": "#66CCFF",
                "model": {
                    "provider": "Anth",
                    "key": "m1",
                    "id": "anth/m1-id",
                    "kind": "custom",
                    "thinking": "high",
                },
                "permissions": {
                    "deny": ["websearch"],
                    "skills": {"beaver-*": "deny"},
                    "rules": [
                        {
                            "action": "shell",
                            "resource": "rm *",
                            "effect": "ask",
                        }
                    ],
                },
            },
            "beaver": {
                "mode": "subagent",
                "tier": "ant",
                "color": None,
                "model": {
                    "provider": "Anth",
                    "key": "m1",
                    "id": "anth/m1-id",
                    "kind": "custom",
                    "thinking": "medium",
                },
                "permissions": {
                    "deny": [],
                    "skills": {},
                    "rules": [],
                },
            },
        },
        "hostAliases": {
            "opencode": {"OpenAI": "openai"},
            "pi": {"OpenAI": "openai-codex"},
        },
        "runtime": {
            "validation": {"context_word_limit": 200},
            "ask": {"timeout": 1200},
        },
    }

    serialized = json.dumps(state, ensure_ascii=False)
    for forbidden in (
        "sk-super-secret-api-key",
        "secret-gateway.example.com",
        "prov-secret-hdr",
        "prov-secret-body",
        "mod-secret-hdr",
        "mod-secret-body",
        "mcp.secret.example.com",
        "glpat-secret-token",
        "api_key",
        "base_url",
        "headers",
        "body",
        "mcp",
    ):
        assert forbidden not in serialized


def test_build_runtime_state_fail_closed_model_resolution(tmp_path) -> None:
    """Unresolvable providers, models, tiers, or credentials yield None."""
    toml_data = {
        "profiles": {"poly": {"agents": ["dolphin"]}},
        "providers": {
            "P": {
                "protocol": "anthropic",
                "base_url": "https://p.example.com",
                "api_key": "k",
                "models": {
                    "ok": {"id": "p/ok"},
                    "bad_id": {"id": 123},
                },
            },
            "NoCred": {
                "protocol": "anthropic",
                "base_url": "{env:MISSING_URL}",
                "api_key": "{env:MISSING_KEY}",
                "models": {"m": {"id": "m"}},
            },
        },
        "tiers": {
            "ok": "P/ok",
            "missing_env": "{env:NO_MODEL_ENV}",
            "missing_cred": "NoCred/m",
            "bad_ref": "no-slash",
            "unknown_prov": "Ghost/m",
            "unknown_model": "P/missing",
            "bad_id": "P/bad_id",
        },
        "agents": {
            "dolphin": {"mode": "primary", "tier": "ok"},
            "bad_tier": {"mode": "subagent", "tier": "ghost_tier"},
            "no_model": {"mode": "subagent"},
            "bad_override": {"mode": "subagent", "model": "NoCred/m"},
        },
    }
    spec, _warnings, err = build_spec(
        toml_data,
        {},
        project_dir=str(tmp_path / "repo"),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert err is None and spec is not None

    state = build_runtime_state(spec)
    assert state["tiers"]["ok"] == {
        "provider": "P",
        "key": "ok",
        "id": "p/ok",
        "kind": "custom",
        "thinking": None,
    }
    for bad_tier in (
        "missing_env",
        "missing_cred",
        "bad_ref",
        "unknown_prov",
        "unknown_model",
        "bad_id",
    ):
        assert state["tiers"][bad_tier] is None

    assert state["agents"]["dolphin"]["model"] == state["tiers"]["ok"]
    assert state["agents"]["bad_tier"]["model"] is None
    assert state["agents"]["no_model"]["model"] is None
    assert state["agents"]["bad_override"]["model"] is None
    assert state["runtime"] == {}


def test_build_runtime_state_real_config_excludes_all_secrets(
    tmp_path,
) -> None:
    """Real config.toml compiles to runtime.json with zero .env secrets."""
    toml_path = REPO_ROOT / "config.toml"
    from installer.envfile import parse_toml

    toml_data = parse_toml(str(toml_path))
    env = {
        "CAMBRICON_BASE_URL": "https://cambricon.secret.invalid/v1",
        "CAMBRICON_API_KEY": "secret-cambricon-key-999",
        "DEEPSEEK_BASE_URL": "https://deepseek.secret.invalid/v1",
        "DEEPSEEK_API_KEY": "secret-deepseek-key-999",
        "MOONSHOT_BASE_URL": "https://moonshot.secret.invalid/v1",
        "MOONSHOT_API_KEY": "secret-moonshot-key-999",
        "OPENCODEGO_BASE_URL": "https://opencodego.secret.invalid/v1",
        "OPENCODEGO_API_KEY": "secret-opencodego-key-999",
        "ZOO_WHALE_MODEL": "Cambricon/glm-5.3",
        "ZOO_HIPPO_MODEL": "OpenAI/gpt-5.6-sol",
        "ZOO_ANT_MODEL": "Cambricon/deepseek-v4-flash",
        "GITLAB_MCP_URL": "https://gitlab.secret.invalid/mcp",
        "GITLAB_ACCESS_TOKEN": "glpat-secret-999",
        "JIRA_MCP_URL": "https://jira.secret.invalid/mcp",
        "JIRA_ACCESS_TOKEN": "jira-secret-999",
        "WIKI_MCP_URL": "https://wiki.secret.invalid/mcp",
        "WIKI_BASIC_AUTH": "wiki-secret-999",
        "JSD_MCP_URL": "https://jsd.secret.invalid/mcp",
        "JSD_BASIC_AUTH": "jsd-secret-999",
    }

    for mode, expected_agents in (("poly", 7), ("mono", 2)):
        spec, _warnings, err = build_spec(
            toml_data,
            env,
            project_dir=str(REPO_ROOT),
            home_dir=str(tmp_path),
            selected_mode=mode,
        )
        assert err is None and spec is not None
        state = build_runtime_state(spec)

        assert state["schemaVersion"] == 2
        assert state["mode"] == mode
        assert len(state["profile"]["agents"]) == expected_agents
        assert state["tiers"]["whale"] == {
            "provider": "Cambricon",
            "key": "glm-5.3",
            "id": "glm-5.3",
            "kind": "custom",
            "thinking": None,
        }
        assert state["tiers"]["hippo"] == {
            "provider": "OpenAI",
            "key": "gpt-5.6-sol",
            "id": "gpt-5.6-sol",
            "kind": "builtin",
            "thinking": None,
        }
        assert state["tiers"]["ant"] == {
            "provider": "Cambricon",
            "key": "deepseek-v4-flash",
            "id": "deepseek-v4-flash",
            "kind": "custom",
            "thinking": "high",
        }
        assert state["hostAliases"] == {
            "opencode": {"OpenAI": "openai"},
            "pi": {"OpenAI": "openai-codex"},
        }
        assert state["agents"]["dolphin"]["permissions"]["deny"] == [
            "websearch"
        ]
        assert state["runtime"]["validation"] == {
            "context_word_limit": 200,
            "prompt_word_limit": 500,
        }

        serialized = json.dumps(state, ensure_ascii=False)
        for secret_val in (
            "secret-cambricon-key-999",
            "secret-deepseek-key-999",
            "secret-moonshot-key-999",
            "secret-opencodego-key-999",
            "cambricon.secret.invalid",
            "gitlab.secret.invalid",
            "glpat-secret-999",
            "jira-secret-999",
            "wiki-secret-999",
            "jsd-secret-999",
            "api_key",
            "base_url",
        ):
            assert secret_val not in serialized


def test_write_runtime_state_creates_dir_and_handles_error(
    tmp_path, capsys
) -> None:
    """Writes formatted UTF-8 JSON with trailing newline and warns on error."""
    home = tmp_path / "home"
    spec, _w, err = build_spec(
        {"profiles": {"mono": {"agents": ["dolphin"]}}},
        {},
        project_dir=str(tmp_path / "repo"),
        home_dir=str(home),
        selected_mode="mono",
    )
    assert err is None and spec is not None

    assert write_runtime_state(spec) is True
    out_path = home / ".zoo" / "runtime.json"
    raw = out_path.read_text(encoding="utf-8")
    assert raw.endswith("\n")
    assert json.loads(raw)["mode"] == "mono"

    blocked_dir = tmp_path / "blocked"
    blocked_dir.mkdir()
    assert write_runtime_state(spec, path=str(blocked_dir)) is False
    assert "写入运行态文件失败" in capsys.readouterr().out
    assert list(tmp_path.glob(".runtime.*.tmp")) == []
