"""Tests for installer.hosts.antigravity: component-blind TS bridge."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

from installer.engine import apply_plan
from installer.hosts.antigravity import (
    AntigravityTarget,
    CleanSpec,
    CompiledBundle,
    compile_bundle_via_bun,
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


def test_antigravity_target_maps_bundle_into_install_plan(tmp_path) -> None:
    spec = _make_spec(tmp_path)
    captured_payload: dict = {}

    def _fake_compiler(_project_dir: str, payload: dict):
        captured_payload.update(payload)
        return (
            CompiledBundle(
                writes={
                    "plugin.json": '{"name":"zookeeper"}\n',
                    "agents/dolphin.md": "---\nname: dolphin\n---\nBody\n",
                },
                copies={"skills/git-commit": "/repo/skills/git-commit"},
                cleans=(
                    CleanSpec(dir="agents", suffix=".md", backup=True),
                    CleanSpec(dir="skills", suffix=None, backup=False),
                ),
                warnings=("compiler note",),
                notices=("Antigravity agents: 已导出 1 个",),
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
    assert captured_payload["projectDir"] == str(tmp_path / "repo")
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
    assert plan.copies == {
        str(plugin_dir / "skills" / "git-commit"): "/repo/skills/git-commit",
    }
    assert plan.notices == ("Antigravity agents: 已导出 1 个",)
    assert plan.warnings == ("compiler note",)
    assert len(plan.clean_rules) == 2
    assert plan.checks[0].run() is None


def test_antigravity_target_skips_on_compile_failure_or_empty_bundle(
    tmp_path,
) -> None:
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
            CompiledBundle(
                writes={},
                copies={},
                cleans=(),
                warnings=("skipped",),
                notices=(),
            ),
            None,
        ),
        version_resolver=lambda _d: ("0.2.21", None),
    )
    outcome2 = empty.plan(spec)
    assert isinstance(outcome2, Skip)
    assert outcome2.warnings == ("skipped",)


def test_compile_bundle_via_bun_and_version_error_paths(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    assert resolve_plugin_version(str(tmp_path))[0] is None
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/bun")
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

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
        compile_bundle_via_bun(str(tmp_path), {})[1] or ""
    )

    monkeypatch.setattr(
        subprocess, "run", lambda *a, **k: _Proc(0, out="not-json")
    )
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(0, out="{}"))
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(0))
    assert validate_plugin_dir(str(tmp_path)) is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(1, err="bad"))
    assert "bad" in (validate_plugin_dir(str(tmp_path)) or "")


def _assert_frontmatter_refs_exist(plugin_dir: Path) -> None:
    plugin_root = plugin_dir.resolve()
    for subdir in ("agents", "subagents"):
        folder = plugin_dir / subdir
        if not folder.is_dir():
            continue
        for md_file in folder.glob("*.md"):
            lines = md_file.read_text(encoding="utf-8").splitlines()
            assert lines[0] == "---"
            end = lines.index("---", 1)
            section = None
            for line in lines[1:end]:
                if line in ("agents:", "skills:"):
                    section = line[:-1]
                elif section and line.startswith("  - "):
                    ref = line[4:].strip()
                    target = (md_file.parent / ref).resolve()
                    assert target.is_relative_to(plugin_root)
                    if section == "agents":
                        assert target.is_file(), f"missing agent ref: {ref}"
                    else:
                        assert (target / "SKILL.md").is_file(), (
                            f"missing skill ref: {ref}"
                        )
                elif not line.startswith("  "):
                    section = None


def test_real_config_compiles_via_ts_and_applies_to_tmp_home(
    tmp_path,
) -> None:
    loaded = load_spec(
        str(REPO_ROOT / "config.toml"),
        str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert loaded.spec is not None
    target = AntigravityTarget(
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(loaded.spec)
    assert isinstance(plan, InstallPlan)
    assert apply_plan(plan) is None

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    manifest = json.loads(
        (plugin_dir / "plugin.json").read_text(encoding="utf-8")
    )
    assert manifest["version"] == "0.2.21"
    assert sorted(p.name for p in (plugin_dir / "agents").iterdir()) == [
        "dolphin.md",
        "mola.md",
    ]
    assert sorted(p.name for p in (plugin_dir / "subagents").iterdir()) == [
        "beaver.md",
        "eagle.md",
        "kiwi.md",
        "lynx.md",
        "spider.md",
    ]
    skill_dirs = sorted(
        p.name for p in (plugin_dir / "agent-skills").iterdir()
    )
    assert skill_dirs == sorted(loaded.spec.profile.skills)
    assert all(
        (plugin_dir / "agent-skills" / name).is_dir()
        and not (plugin_dir / "agent-skills" / name).is_symlink()
        for name in skill_dirs
    )
    copied_script = (
        plugin_dir
        / "agent-skills"
        / "git-commit"
        / "scripts"
        / "scan-secrets.sh"
    )
    assert os.stat(copied_script).st_mode & 0o111
    _assert_frontmatter_refs_exist(plugin_dir)

    loaded_mono = load_spec(
        str(REPO_ROOT / "config.toml"),
        str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(tmp_path / "home"),
        selected_mode="mono",
    )
    assert loaded_mono.spec is not None
    mono_plan = target.plan(loaded_mono.spec)
    assert isinstance(mono_plan, InstallPlan)
    assert apply_plan(mono_plan) is None
    assert sorted(p.name for p in (plugin_dir / "agents").iterdir()) == [
        "dolphin.md",
        "mola.md",
    ]
    assert list((plugin_dir / "subagents").iterdir()) == []
    assert sorted(
        p.name for p in (plugin_dir / "agent-skills").iterdir()
    ) == sorted(loaded_mono.spec.profile.skills)
    assert (REPO_ROOT / "skills" / "beaver-tdd" / "SKILL.md").is_file()
    _assert_frontmatter_refs_exist(plugin_dir)
