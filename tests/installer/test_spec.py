"""Tests for installer.spec: typed InstallSpec parsing and validation."""

from __future__ import annotations

from pathlib import Path

import installer.spec as spec_mod
from installer.spec import build_spec, load_spec, split_model_ref

REPO_ROOT = Path(__file__).resolve().parents[2]


def _minimal_toml() -> dict:
    return {
        "profiles": {
            "poly": {
                "agents": ["dolphin", "lynx"],
                "skills": ["git-commit"],
            },
            "mono": {
                "agents": ["dolphin"],
            },
        }
    }


def test_split_model_ref() -> None:
    """Splits valid Provider/model refs and rejects malformed strings."""
    assert split_model_ref("Cambricon/glm-5.3") == ("Cambricon", "glm-5.3")
    assert split_model_ref("Provider/nested/id") == ("Provider", "nested/id")
    assert split_model_ref("") is None
    assert split_model_ref("no-slash") is None
    assert split_model_ref("/model") is None
    assert split_model_ref("Provider/") is None


def test_mode_profile_is_mandatory_and_validated() -> None:
    """Missing, ambiguous, unknown, or malformed [profiles.*] returns error."""
    spec, _w, err = build_spec(
        {}, {}, project_dir="/p", home_dir="/h", selected_mode="poly"
    )
    assert spec is None and err is not None

    spec, _w, err = build_spec(
        _minimal_toml(),
        {},
        project_dir="/p",
        home_dir="/h",
        selected_mode=None,
    )
    assert spec is None and "多个 profile" in (err or "")

    spec, _w, err = build_spec(
        _minimal_toml(),
        {},
        project_dir="/p",
        home_dir="/h",
        selected_mode="nope",
    )
    assert spec is None and "不存在" in (err or "")

    bad_cat = {"profiles": {"poly": {"agents": "not-a-list"}}}
    spec, _w, err = build_spec(
        bad_cat, {}, project_dir="/p", home_dir="/h", selected_mode="poly"
    )
    assert spec is None and "字符串数组" in (err or "")

    single = {"profiles": {"only": {"agents": ["dolphin"]}}}
    spec, _w, err = build_spec(
        single, {}, project_dir="/p", home_dir="/h", selected_mode="ignored"
    )
    assert err is None and spec is not None
    assert spec.profile.name == "only"
    assert spec.profile.agents == ("dolphin",)
    assert spec.profile.skills == ()


def test_provider_and_mcp_credential_filtering_and_model_parsing() -> None:
    """Prunes providers/MCPs with missing env vars and parses headers/body."""
    toml_data = {
        **_minimal_toml(),
        "providers": {
            "Good": {
                "protocol": "anthropic",
                "base_url": "{env:GOOD_URL}",
                "api_key": "{env:KEY}",
                "headers": {"x-org": "org-{env:ORG}"},
                "body": {"extra": {"token": "{env:KEY}"}},
                "models": {
                    "m1": {
                        "id": "good/m1",
                        "reasoning": True,
                        "thinking": "high",
                        "headers": {"x-model": "{env:MODEL_HDR}"},
                        "body": {"temperature": 0.2, "tag": "{env:ORG}"},
                        "limit": {"context": 100000, "output": 8192},
                        "cost": {
                            "input": 1.0,
                            "output": 2.0,
                            "cache_read": 0.1,
                            "cache_write": 0.2,
                        },
                    },
                    "m_low": {
                        "id": "good/m_low",
                        "thinking": "low",
                    },
                    "m_missing_env": {
                        "id": "good/m_missing",
                        "headers": {"x-secret": "{env:ABSENT_HDR}"},
                        "body": {"secret": "{env:ABSENT_BODY}"},
                    },
                    "bad_meta": {
                        "thinking": "ultra",
                        "cost": {"input": 1.0},
                        "headers": "not-a-table",
                        "body": ["not-a-table"],
                    },
                    "non_str_thinking": {
                        "thinking": 123,
                        "cost": "not-a-table",
                    },
                },
            },
            "MissingCreds": {
                "protocol": "anthropic",
                "base_url": "{env:ABSENT}",
                "api_key": "k",
            },
            "MissingHeaderCred": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com",
                "api_key": "k",
                "headers": {"x-secret": "{env:ABSENT_PROV_HDR}"},
            },
            "MissingBodyCred": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com",
                "api_key": "k",
                "body": {"token": "{env:ABSENT_PROV_BODY}"},
            },
            "OpenAI": {
                "kind": "builtin",
                "models": {"gpt-5.5": {}},
            },
        },
        "mcp": {
            "ok": {
                "transport": "remote",
                "url": "{env:GOOD_URL}",
                "headers": {"Auth": "Token {env:KEY}"},
            },
            "dropped": {"transport": "remote", "url": "{env:NO_MCP}"},
        },
    }
    spec, warnings, err = build_spec(
        toml_data,
        {
            "GOOD_URL": "https://api.example.com/v1",
            "KEY": "secret",
            "ORG": "zoo",
            "MODEL_HDR": "hdr-val",
        },
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err is None and spec is not None
    assert list(spec.providers) == ["Good", "OpenAI"]
    assert spec.providers["Good"].kind == "custom"
    assert spec.providers["Good"].headers == {"x-org": "org-zoo"}
    assert spec.providers["Good"].body == {"extra": {"token": "secret"}}
    assert spec.providers["OpenAI"].kind == "builtin"
    assert list(spec.mcps) == ["ok"]
    assert spec.mcps["ok"].transport == "remote"
    assert spec.mcps["ok"].headers["Auth"] == "Token secret"

    m1 = spec.providers["Good"].models["m1"]
    assert m1.registry_id == "good/m1"
    assert m1.thinking == "high"
    assert m1.headers == {"x-model": "hdr-val"}
    assert m1.body == {"temperature": 0.2, "tag": "zoo"}
    assert m1.cost is not None and m1.cost.input == 1.0
    assert m1.context_limit == 100000

    assert spec.providers["Good"].models["m_low"].thinking == "low"

    m_missing = spec.providers["Good"].models["m_missing_env"]
    assert m_missing.headers == {}
    assert m_missing.body is None

    bad = spec.providers["Good"].models["bad_meta"]
    assert bad.thinking is None and bad.cost is None
    assert bad.headers == {} and bad.body is None

    joined = "\n".join(warnings)
    assert "MissingCreds" in joined
    assert "MissingHeaderCred" in joined
    assert "MissingBodyCred" in joined
    assert "ABSENT_HDR" in joined
    assert "ABSENT_BODY" in joined
    assert "dropped" in joined
    assert "ultra" in joined
    assert "cache_read" in joined


def test_tiers_title_tier_and_agent_permissions_parsing() -> None:
    """Parses [tiers], [hosts.opencode].title_tier, and 3-layer permissions."""
    toml_data = {
        **_minimal_toml(),
        "tiers": {
            "whale": "{env:ZOO_WHALE_MODEL}",
            "hippo": "P/m2#medium",
            "ant": {"model": "P/m3", "thinking": "low"},
            "bad_effort": "P/m1#ultra",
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
            "mola": {
                "mode": "primary",
                "tier": "whale",
                "permissions": {
                    "rules": [
                        {"action": "edit", "resource": "*", "effect": "deny"},
                        {
                            "action": "edit",
                            "resource": "**/*.md",
                            "effect": "allow",
                        },
                    ]
                },
            },
        },
        "hosts": {
            "opencode": {
                "title_tier": "ant",
            }
        },
    }
    spec, warnings, err = build_spec(
        toml_data,
        {"ZOO_WHALE_MODEL": "P/m1#high"},
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err is None and spec is not None
    assert not hasattr(spec_mod, "DefaultsSpec")
    assert not hasattr(spec_mod, "_parse_defaults")
    assert not hasattr(spec, "defaults")

    assert spec.tiers["whale"].model_resolved == "P/m1"
    assert spec.tiers["whale"].thinking == "high"
    assert spec.tiers["hippo"].model_resolved == "P/m2"
    assert spec.tiers["hippo"].thinking == "medium"
    assert spec.tiers["ant"].model_resolved == "P/m3"
    assert spec.tiers["ant"].thinking == "low"
    assert spec.tiers["bad_effort"].model_resolved == "P/m1"
    assert spec.tiers["bad_effort"].thinking is None
    assert any("ultra" in w for w in warnings)

    assert spec.hosts.opencode.title_tier == "ant"

    empty_title_spec, _w, err2 = build_spec(
        {**_minimal_toml(), "hosts": {"opencode": {"title_tier": ""}}},
        {},
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err2 is None and empty_title_spec is not None
    assert empty_title_spec.hosts.opencode.title_tier is None

    dolphin = spec.agents["dolphin"]
    assert dolphin.tier == "whale"
    assert dolphin.color == "#66CCFF"
    assert dolphin.permissions.deny == ("websearch",)
    assert dolphin.permissions.skills == {"beaver-*": "deny"}
    assert len(dolphin.permissions.rules) == 1
    assert dolphin.permissions.rules[0].action == "shell"
    assert spec.agents["mola"].permissions.rules[1].resource == "**/*.md"


def test_opencode_host_has_no_variants_spec() -> None:
    """Removes legacy OpenCode variants parsing and VariantsSpec."""
    toml_data = {
        "profiles": {"poly": {"agents": ["beaver"]}},
        "agents": {"beaver": {"mode": "subagent", "tier": "ant"}},
        "hosts": {"opencode": {"title_tier": "ant"}},
    }
    spec, _warnings, err = build_spec(
        toml_data, {}, project_dir="/p", home_dir="/h", selected_mode="poly"
    )
    assert err is None and spec is not None
    assert not hasattr(spec_mod, "VariantsSpec")
    assert not hasattr(spec_mod, "_parse_variants")
    assert not hasattr(spec_mod, "_validate_variant_entry")
    assert not hasattr(spec.hosts.opencode, "variants")


def test_load_spec_handles_missing_and_invalid_toml(tmp_path) -> None:
    """load_spec returns structured errors instead of exiting."""
    missing = load_spec(
        str(tmp_path / "missing.toml"),
        str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(tmp_path),
        selected_mode="poly",
    )
    assert missing.spec is None and "未找到" in (missing.error or "")

    bad_toml = tmp_path / "bad.toml"
    bad_toml.write_text("not = [valid\n", encoding="utf-8")
    broken = load_spec(
        str(bad_toml),
        str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(tmp_path),
        selected_mode="poly",
    )
    assert broken.spec is None and "无法解析" in (broken.error or "")


def test_load_spec_real_repository_config(tmp_path) -> None:
    """Repository config.toml parses cleanly in both poly and mono modes."""
    for mode, expected_count in [("poly", 7), ("mono", 2)]:
        loaded = load_spec(
            str(REPO_ROOT / "config.toml"),
            str(tmp_path / "empty.env"),
            project_dir=str(REPO_ROOT),
            home_dir=str(tmp_path),
            selected_mode=mode,
        )
        assert loaded.error is None and loaded.spec is not None
        assert loaded.spec.profile.name == mode
        assert len(loaded.spec.profile.agents) == expected_count
        assert loaded.spec.agents["dolphin"].tier == "whale"
        assert loaded.spec.hosts.opencode.title_tier == "ant"
        assert isinstance(loaded.spec.runtime, dict)
        assert loaded.spec.runtime["validation"] == {
            "context_word_limit": 200,
            "prompt_word_limit": 500,
        }


def test_runtime_section_passthrough() -> None:
    """Captures the full [runtime] table as-is for downstream adapters."""
    raw_runtime = {
        "validation": {"context_word_limit": 150},
        "context": {"active_messages": 10},
    }
    spec, _w, err = build_spec(
        {**_minimal_toml(), "runtime": raw_runtime},
        {},
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err is None and spec is not None
    assert spec.runtime == raw_runtime
    raw_runtime["validation"]["context_word_limit"] = 999
    assert spec.runtime["validation"]["context_word_limit"] == 150


def test_model_limit_ignores_booleans() -> None:
    """Rejects boolean context/output values in [providers.<p>.models.<m>.limit]."""
    toml_data = {
        **_minimal_toml(),
        "providers": {
            "P": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com",
                "api_key": "k",
                "models": {
                    "bool_both": {
                        "limit": {"context": True, "output": False},
                    },
                    "mixed": {
                        "limit": {"context": 64000, "output": True},
                    },
                },
            }
        },
    }
    spec, _warnings, err = build_spec(
        toml_data, {}, project_dir="/p", home_dir="/h", selected_mode="poly"
    )
    assert err is None and spec is not None
    models = spec.providers["P"].models
    assert models["bool_both"].context_limit is None
    assert models["bool_both"].output_limit is None
    assert models["mixed"].context_limit == 64000
    assert models["mixed"].output_limit is None


def test_headers_reject_non_string_values_while_body_allows_them() -> None:
    """Drops non-string header values with warnings across provider, model, MCP."""
    toml_data = {
        **_minimal_toml(),
        "providers": {
            "P": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com",
                "api_key": "k",
                "headers": {
                    "x-str": "ok-{env:V}",
                    "x-num": 123,
                    "x-bool": True,
                },
                "body": {"stream": True, "nested": {"count": 2}},
                "models": {
                    "m": {
                        "headers": {
                            "x-mod-str": "yes",
                            "x-mod-arr": ["a", "b"],
                        },
                        "body": {"temperature": 0.5},
                    }
                },
            }
        },
        "mcp": {
            "bad_val": {
                "transport": "remote",
                "url": "https://mcp1.example.com",
                "headers": {"Auth": "Bearer {env:V}", "Timeout": 30},
            },
            "bad_table": {
                "transport": "remote",
                "url": "https://mcp2.example.com",
                "headers": "not-a-table",
            },
        },
    }
    spec, warnings, err = build_spec(
        toml_data,
        {"V": "tok"},
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err is None and spec is not None

    prov = spec.providers["P"]
    assert prov.headers == {"x-str": "ok-tok"}
    assert prov.body == {"stream": True, "nested": {"count": 2}}

    model = prov.models["m"]
    assert model.headers == {"x-mod-str": "yes"}
    assert model.body == {"temperature": 0.5}

    assert spec.mcps["bad_val"].headers == {"Auth": "Bearer tok"}
    assert spec.mcps["bad_table"].headers == {}

    joined = "\n".join(warnings)
    assert "providers.P.headers.x-num" in joined
    assert "providers.P.headers.x-bool" in joined
    assert "providers.P.models.m.headers.x-mod-arr" in joined
    assert "mcp.bad_val.headers.Timeout" in joined
    assert "mcp.bad_table.headers" in joined


def test_model_explicit_invalid_id_warns_and_leaves_registry_id_none() -> None:
    """Warns when explicit model id is empty or non-string."""
    toml_data = {
        **_minimal_toml(),
        "providers": {
            "P": {
                "protocol": "anthropic",
                "base_url": "https://api.example.com",
                "api_key": "k",
                "models": {
                    "bad_int": {"id": 123},
                    "bad_empty": {"id": ""},
                    "omitted": {},
                },
            }
        },
    }
    spec, warnings, err = build_spec(
        toml_data, {}, project_dir="/p", home_dir="/h", selected_mode="poly"
    )
    assert err is None and spec is not None
    models = spec.providers["P"].models
    assert models["bad_int"].registry_id is None
    assert models["bad_empty"].registry_id is None
    assert models["omitted"].registry_id == "omitted"

    joined = "\n".join(warnings)
    assert "providers.P.models.bad_int.id" in joined
    assert "providers.P.models.bad_empty.id" in joined
    assert "omitted" not in joined
