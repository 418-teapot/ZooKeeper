"""Tests for installer.spec: typed InstallSpec parsing and validation."""

from __future__ import annotations

from pathlib import Path

from installer.spec import build_spec, load_spec, split_model_ref

REPO_ROOT = Path(__file__).resolve().parents[2]


def _minimal_toml() -> dict:
    return {
        "zoo": {
            "mode": {
                "poly": {
                    "agents": ["dolphin", "lynx"],
                    "skills": ["git-commit"],
                },
                "mono": {
                    "agents": ["dolphin"],
                },
            }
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
    """Missing, ambiguous, unknown, or malformed [zoo.mode.*] returns error."""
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

    bad_cat = {"zoo": {"mode": {"poly": {"agents": "not-a-list"}}}}
    spec, _w, err = build_spec(
        bad_cat, {}, project_dir="/p", home_dir="/h", selected_mode="poly"
    )
    assert spec is None and "字符串数组" in (err or "")

    single = {"zoo": {"mode": {"only": {"agents": ["dolphin"]}}}}
    spec, _w, err = build_spec(
        single, {}, project_dir="/p", home_dir="/h", selected_mode="ignored"
    )
    assert err is None and spec is not None
    assert spec.profile.name == "only"
    assert spec.profile.agents == ("dolphin",)
    assert spec.profile.skills == ()


def test_provider_and_mcp_credential_filtering_and_model_parsing() -> None:
    """Prunes providers/MCPs with missing env vars and validates thinking/cost."""
    toml_data = {
        **_minimal_toml(),
        "provider": {
            "Good": {
                "npm": "@ai-sdk/anthropic",
                "options": {
                    "baseURL": "{env:GOOD_URL}",
                    "apiKey": "{env:KEY}",
                },
                "models": {
                    "m1": {
                        "id": "good/m1",
                        "reasoning": True,
                        "thinking": "high",
                        "limit": {"context": 100000, "output": 8192},
                        "cost": {
                            "input": 1.0,
                            "output": 2.0,
                            "cache_read": 0.1,
                            "cache_write": 0.2,
                        },
                    },
                    "bad_meta": {
                        "thinking": "ultra",
                        "cost": {"input": 1.0},
                    },
                    "non_str_thinking": {
                        "thinking": 123,
                        "cost": "not-a-table",
                    },
                },
            },
            "MissingCreds": {
                "npm": "@ai-sdk/anthropic",
                "options": {"baseURL": "{env:ABSENT}", "apiKey": "k"},
            },
        },
        "mcp": {
            "ok": {
                "type": "remote",
                "url": "{env:GOOD_URL}",
                "headers": {"Auth": "Token {env:KEY}"},
            },
            "dropped": {"type": "remote", "url": "{env:NO_MCP}"},
        },
    }
    spec, warnings, err = build_spec(
        toml_data,
        {"GOOD_URL": "https://api.example.com/v1", "KEY": "secret"},
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err is None and spec is not None
    assert list(spec.providers) == ["Good"]
    assert list(spec.mcps) == ["ok"]
    assert spec.mcps["ok"]["headers"]["Auth"] == "Token secret"

    m1 = spec.providers["Good"].models["m1"]
    assert m1.registry_id == "good/m1"
    assert m1.thinking == "high"
    assert m1.cost is not None and m1.cost.input == 1.0
    assert m1.context_limit == 100000

    bad = spec.providers["Good"].models["bad_meta"]
    assert bad.thinking is None and bad.cost is None
    joined = "\n".join(warnings)
    assert "MissingCreds" in joined
    assert "dropped" in joined
    assert "ultra" in joined
    assert "cache_read" in joined


def test_variants_validation_global_and_per_agent() -> None:
    """Validates global and per-agent variants against declared providers/agents."""
    toml_data = {
        **_minimal_toml(),
        "provider": {
            "P": {
                "npm": "@ai-sdk/anthropic",
                "options": {"baseURL": "https://x", "apiKey": "k"},
                "models": {"m": {}},
            }
        },
        "agent": {"beaver": {"mode": "subagent", "model": "P/m"}},
        "zoo": {
            "mode": {"poly": {"agents": ["beaver"]}},
            "variants": {
                "P/m": "high",
                "badkey": "high",
                "NoProv/m": "high",
                "P/nomodel": "high",
                "P/m_empty": "",
                "num": 123,
                "beaver": {"P/m": "low", "P/missing": "low"},
                "ghost": {"P/m": "low"},
            },
        },
    }
    spec, warnings, err = build_spec(
        toml_data, {}, project_dir="/p", home_dir="/h", selected_mode="poly"
    )
    assert err is None and spec is not None
    assert spec.variants.global_variants == {"P/m": "high"}
    assert spec.variants.agent_variants == {"beaver": {"P/m": "low"}}
    assert any("ghost" in w for w in warnings)
    assert any("NoProv" in w for w in warnings)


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
        assert loaded.spec.agents["dolphin"].model_env_var == "ZOO_WHALE_MODEL"
        assert isinstance(loaded.spec.zoo_section, dict)
        assert loaded.spec.zoo_section["validation"] == {
            "context_word_limit": 200,
            "prompt_word_limit": 500,
        }


def test_zoo_section_passthrough() -> None:
    """Captures the full [zoo] table as-is for downstream adapters."""
    raw_zoo = {
        "mode": {"poly": {"agents": ["dolphin"]}},
        "validation": {"context_word_limit": 150},
        "context": {"active_messages": 10},
    }
    spec, _w, err = build_spec(
        {"zoo": raw_zoo},
        {},
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err is None and spec is not None
    assert spec.zoo_section == raw_zoo
    raw_zoo["validation"]["context_word_limit"] = 999
    assert spec.zoo_section["validation"]["context_word_limit"] == 150

    spec_bad_val, _w2, err2 = build_spec(
        {
            "zoo": {
                "mode": {"poly": {"agents": ["dolphin"]}},
                "validation": 123,
            }
        },
        {},
        project_dir="/p",
        home_dir="/h",
        selected_mode="poly",
    )
    assert err2 is None and spec_bad_val is not None
    assert spec_bad_val.zoo_section == {
        "mode": {"poly": {"agents": ["dolphin"]}},
        "validation": 123,
    }
