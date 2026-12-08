"""Tests for installer.hosts.antigravity: thin bridge to src/antigravity.ts."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

from installer.engine import apply_plan
from installer.hosts.antigravity import (
    AntigravityTarget,
    CompiledPlugin,
    compile_plugin_via_bun,
    resolve_plugin_version,
    validate_plugin_dir,
)
from installer.plan import InstallPlan, Skip
from installer.spec import build_spec, load_spec

REPO_ROOT = Path(__file__).resolve().parents[2]


def _make_spec(tmp_path: Path):
    spec, _warnings, err = build_spec(
        {
            "antigravity": {"model_tiers": {"ZOO_WHALE_MODEL": "pro"}},
            "zoo": {"mode": {"poly": {"agents": ["dolphin"]}}},
            "agent": {
                "dolphin": {
                    "mode": "primary",
                    "model": "{env:ZOO_WHALE_MODEL}",
                    "permission": {"websearch": "deny"},
                }
            },
        },
        {},
        project_dir=str(tmp_path / "repo"),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert err is None and spec is not None
    return spec


def test_antigravity_target_wraps_compiled_files_into_install_plan(
    tmp_path,
) -> None:
    """Bridges InstallSpec to compiler payload and maps returned files."""
    spec = _make_spec(tmp_path)
    captured_payload: dict = {}

    def _fake_compiler(_project_dir: str, payload: dict):
        captured_payload.update(payload)
        return (
            CompiledPlugin(
                files={
                    "plugin.json": '{"name":"zookeeper"}\n',
                    "agents/dolphin.md": "---\nname: dolphin\n---\nBody\n",
                },
                warnings=("compiler note",),
                agent_count=1,
            ),
            None,
        )

    target = AntigravityTarget(
        compiler=_fake_compiler,
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(spec)
    assert isinstance(plan, InstallPlan)
    assert captured_payload["version"] == "0.2.21"
    assert captured_payload["profile"]["agents"] == ["dolphin"]
    assert captured_payload["agents"]["dolphin"]["modelEnvVar"] == (
        "ZOO_WHALE_MODEL"
    )

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    assert set(plan.writes) == {
        str(plugin_dir / "plugin.json"),
        str(plugin_dir / "agents" / "dolphin.md"),
    }
    assert plan.warnings == ("compiler note",)
    assert len(plan.clean_rules) == 1
    assert plan.clean_rules[0].suffix == ".md"
    assert plan.clean_rules[0].backup is True
    assert plan.checks[0].run() is None


def test_antigravity_target_skips_on_compile_failure_or_zero_agents(
    tmp_path,
) -> None:
    """Returns Skip with warnings when TS compiler fails or emits 0 agents."""
    spec = _make_spec(tmp_path)

    failed = AntigravityTarget(
        compiler=lambda _d, _p: (None, "未检测到 bun"),
        version_resolver=lambda _d: (None, "无 git 标签"),
    )
    outcome = failed.plan(spec)
    assert isinstance(outcome, Skip)
    assert "bun" in outcome.reason
    assert outcome.warnings == ("无 git 标签",)

    empty = AntigravityTarget(
        compiler=lambda _d, _p: (
            CompiledPlugin(files={}, warnings=("skipped",), agent_count=0),
            None,
        ),
        version_resolver=lambda _d: ("0.2.21", None),
    )
    outcome2 = empty.plan(spec)
    assert isinstance(outcome2, Skip)
    assert outcome2.warnings == ("skipped",)


def test_compile_plugin_via_bun_and_version_error_paths(
    tmp_path, monkeypatch
) -> None:
    """Handles missing bun/git, missing entrypoint, and bad output."""
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    assert resolve_plugin_version(str(tmp_path))[0] is None
    assert compile_plugin_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/bun")
    assert compile_plugin_via_bun(str(tmp_path), {})[0] is None

    entry = tmp_path / "src" / "antigravity.ts"
    entry.parent.mkdir(parents=True)
    entry.write_text("", encoding="utf-8")

    class _Proc:
        def __init__(self, rc: int, out: str = "", err: str = "") -> None:
            self.returncode = rc
            self.stdout = out
            self.stderr = err

    monkeypatch.setattr(
        subprocess, "run", lambda *a, **k: _Proc(1, err="compile boom")
    )
    assert "compile boom" in (
        compile_plugin_via_bun(str(tmp_path), {})[1] or ""
    )

    monkeypatch.setattr(
        subprocess, "run", lambda *a, **k: _Proc(0, out="not-json")
    )
    assert compile_plugin_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(0, out="{}"))
    assert compile_plugin_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(0))
    assert validate_plugin_dir(str(tmp_path)) is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(1, err="bad"))
    assert "bad" in (validate_plugin_dir(str(tmp_path)) or "")


def test_real_config_compiles_via_ts_and_validates_with_agy_strict(
    tmp_path,
) -> None:
    """Real config.toml compiles via src/antigravity.ts and passes agy validate."""
    loaded = load_spec(
        str(REPO_ROOT / "config.toml"),
        str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert loaded.spec is not None
    plan = AntigravityTarget().plan(loaded.spec)
    assert isinstance(plan, InstallPlan)
    assert apply_plan(plan) is None

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    manifest = json.loads(
        (plugin_dir / "plugin.json").read_text(encoding="utf-8")
    )
    assert manifest.get("version") and not manifest["version"].startswith("v")
    assert sorted(p.name for p in (plugin_dir / "agents").iterdir()) == [
        "beaver.md",
        "dolphin.md",
        "eagle.md",
        "kiwi.md",
        "lynx.md",
        "mola.md",
        "spider.md",
    ]

    if shutil.which("agy") is not None:
        result = subprocess.run(
            ["agy", "plugin", "validate", "--strict", str(plugin_dir)],
            capture_output=True,
            text=True,
        )
        assert result.returncode == 0, result.stdout + result.stderr
