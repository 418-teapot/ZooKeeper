"""Tests for installer.hosts.antigravity: component-blind TS bridge."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tarfile
from datetime import datetime
from pathlib import Path

import installer.backup as backup_mod
import installer.hosts.antigravity as antigravity_mod
from installer.backup import BACKUP_KEEP
from installer.engine import apply_plan, run_install
from installer.hosts.antigravity import (
    AntigravityTarget,
    CleanSpec,
    CompiledBundle,
    compile_bundle_via_bun,
    resolve_plugin_version,
    validate_plugin_dir,
)
from installer.plan import InstallPlan, Skip
from installer.runtime_state import build_runtime_state
from installer.spec import build_spec, load_spec

REPO_ROOT = Path(__file__).resolve().parents[2]


def _make_spec(tmp_path: Path):
    spec, _warnings, err = build_spec(
        {
            "hosts": {"antigravity": {"tier_map": {"whale": "pro"}}},
            "profiles": {
                "poly": {
                    "agents": ["dolphin"],
                    "hooks": ["subagent-prompt"],
                }
            },
            "runtime": {
                "validation": {
                    "context_word_limit": 200,
                    "prompt_word_limit": 500,
                },
            },
            "agents": {
                "dolphin": {
                    "mode": "primary",
                    "tier": "whale",
                    "permissions": {"deny": ["websearch"]},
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
                    CleanSpec(dir=".", suffix="hooks.json", backup=True),
                    CleanSpec(dir="hooks", suffix=None, backup=False),
                ),
                warnings=("compiler note",),
                notices=("Antigravity 插件: 1 agent",),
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
    assert not hasattr(antigravity_mod, "_serialize_permissions")
    assert set(captured_payload) == {
        "projectDir",
        "runtimeState",
        "tierMap",
        "version",
    }
    assert captured_payload["projectDir"] == str(tmp_path / "repo")
    assert captured_payload["version"] == "0.2.21"
    assert captured_payload["tierMap"] == {"whale": "pro"}
    assert captured_payload["runtimeState"] == build_runtime_state(spec)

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
    assert plan.notices == ("Antigravity 插件: 1 agent",)
    assert plan.warnings == ("compiler note",)
    assert len(plan.clean_rules) == 4
    assert plan.clean_rules[2].directory == str(plugin_dir)
    assert plan.clean_rules[2].suffix == "hooks.json"
    assert plan.clean_rules[3].directory == str(plugin_dir / "hooks")
    assert plan.clean_rules[3].suffix is None
    assert not hasattr(plan, "backup_dirs")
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

    for bad_clean in [
        {"dir": "..", "suffix": None, "backup": False},
        {"dir": "/tmp", "suffix": ".json", "backup": False},
        {"dir": ".", "suffix": None, "backup": False},
    ]:
        bad_payload = json.dumps(
            {
                "writes": {},
                "copies": {},
                "cleans": [bad_clean],
                "warnings": [],
                "notices": [],
            }
        )
        monkeypatch.setattr(
            subprocess, "run", lambda *a, **k: _Proc(0, out=bad_payload)
        )
        assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(0))
    assert validate_plugin_dir(str(tmp_path)) is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(1, err="bad"))
    assert "bad" in (validate_plugin_dir(str(tmp_path)) or "")


def test_resolve_plugin_version_prefers_version_file(
    tmp_path, monkeypatch
) -> None:
    version_file = tmp_path / "VERSION"
    version_file.write_text("1.2.3\n", encoding="utf-8")
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    assert resolve_plugin_version(str(tmp_path)) == ("1.2.3", None)

    version_file.write_text("  v2.0.0 \n", encoding="utf-8")
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/git")

    def _fail_if_git_called(*_args, **_kwargs):
        raise AssertionError("git should not be called when VERSION exists")

    monkeypatch.setattr(subprocess, "run", _fail_if_git_called)
    assert resolve_plugin_version(str(tmp_path)) == ("2.0.0", None)


def test_resolve_plugin_version_invalid_version_file_does_not_fallback(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/git")

    def _fail_if_git_called(*_args, **_kwargs):
        raise AssertionError("git should not be called when VERSION exists")

    monkeypatch.setattr(subprocess, "run", _fail_if_git_called)

    version_file = tmp_path / "VERSION"
    for raw in ("", "   \n\t ", "v", " v \n"):
        version_file.write_text(raw, encoding="utf-8")
        ver, warn = resolve_plugin_version(str(tmp_path))
        assert ver is None
        assert warn is not None and "VERSION" in warn

    def _raise_oserror(*_args, **_kwargs):
        raise OSError("permission denied")

    monkeypatch.setattr("builtins.open", _raise_oserror)
    ver, warn = resolve_plugin_version(str(tmp_path))
    assert ver is None
    assert warn is not None and "VERSION" in warn


def test_resolve_plugin_version_falls_back_to_git_tag(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/git")

    class _Proc:
        def __init__(self, rc: int, out: str = "") -> None:
            self.returncode = rc
            self.stdout = out

    seen_cmds: list[list[str]] = []

    def _run_tag_ok(cmd, **_kwargs):
        seen_cmds.append(cmd)
        return _Proc(0, out="v0.3.1\n")

    monkeypatch.setattr(subprocess, "run", _run_tag_ok)
    assert resolve_plugin_version(str(tmp_path)) == ("0.3.1", None)
    assert seen_cmds == [
        [
            "/usr/bin/git",
            "-C",
            str(tmp_path),
            "describe",
            "--tags",
            "--abbrev=0",
        ]
    ]

    (tmp_path / "VERSION").mkdir()
    assert resolve_plugin_version(str(tmp_path)) == ("0.3.1", None)

    monkeypatch.setattr(
        subprocess, "run", lambda *_a, **_k: _Proc(128, out="")
    )
    ver, warn = resolve_plugin_version(str(tmp_path))
    assert ver is None
    assert warn is not None and "Git 标签" in warn

    monkeypatch.setattr(
        subprocess, "run", lambda *_a, **_k: _Proc(0, out="v\n")
    )
    ver, warn = resolve_plugin_version(str(tmp_path))
    assert ver is None
    assert warn is not None and "Git 标签" in warn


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
    gated_skills = {"auto-debug", "compress-usage"}
    assert gated_skills <= set(loaded.spec.profile.skills)
    skill_dirs = sorted(
        p.name for p in (plugin_dir / "agent-skills").iterdir()
    )
    assert skill_dirs == sorted(
        s for s in loaded.spec.profile.skills if s not in gated_skills
    )
    for gated in gated_skills:
        assert not (plugin_dir / "agent-skills" / gated).exists()
        assert gated not in (plugin_dir / "agents" / "dolphin.md").read_text(
            encoding="utf-8"
        )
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

    assert (plugin_dir / "hooks.json").is_file()
    assert (plugin_dir / "hooks" / "zoo-hook.js").is_file()
    hooks_cfg = json.loads(
        (plugin_dir / "hooks.json").read_text(encoding="utf-8")
    )
    assert hooks_cfg["zookeeper"]["enabled"] is True
    assert hooks_cfg["zookeeper"]["PreToolUse"][0]["matcher"] == (
        "^invoke_subagent$"
    )
    hook_cmd_res = subprocess.run(
        ["bun", "./hooks/zoo-hook.js"],
        cwd=str(plugin_dir),
        input=json.dumps(
            {
                "hookEventName": "PreToolUse",
                "toolCall": {
                    "id": "1",
                    "name": "invoke_subagent",
                    "args": {"Prompt": "Missing sections"},
                },
            }
        ),
        capture_output=True,
        text=True,
    )
    assert hook_cmd_res.returncode == 0
    assert json.loads(hook_cmd_res.stdout)["decision"] == "deny"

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
    assert (plugin_dir / "plugin.json").is_file()
    assert not (plugin_dir / "hooks.json").exists()
    assert not (plugin_dir / "hooks").exists()
    assert sorted(p.name for p in (plugin_dir / "agents").iterdir()) == [
        "dolphin.md",
        "mola.md",
    ]
    assert list((plugin_dir / "subagents").iterdir()) == []
    assert gated_skills <= set(loaded_mono.spec.profile.skills)
    assert sorted(
        p.name for p in (plugin_dir / "agent-skills").iterdir()
    ) == sorted(
        s for s in loaded_mono.spec.profile.skills if s not in gated_skills
    )
    assert (REPO_ROOT / "skills" / "beaver-tdd" / "SKILL.md").is_file()
    _assert_frontmatter_refs_exist(plugin_dir)


def test_antigravity_run_install_creates_tar_snapshot_and_poly_to_mono(
    tmp_path, monkeypatch, capsys
) -> None:
    """Antigravity install archives full tree, rotates, and backs up poly->mono."""
    home = tmp_path / "home"
    plugin_dir = home / ".gemini" / "config" / "plugins" / "zookeeper"
    for rel, body in {
        "plugin.json": '{"name":"zookeeper","version":"0.1.0"}\n',
        "hooks.json": '{"zookeeper":{"enabled":true}}\n',
        "agents/old-agent.md": "old-agent",
        "subagents/old-sub.md": "old-sub",
        "hooks/old-hook.js": "console.log('old');\n",
        "agent-skills/old-skill/SKILL.md": "old-skill",
    }.items():
        path = plugin_dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")

    backup_root = home / ".zoo" / "backups" / "antigravity"
    backup_root.mkdir(parents=True)
    for i in range(BACKUP_KEEP):
        (backup_root / f"202601010000{i:02d}.tar.gz").write_bytes(b"old")
    legacy_dir = backup_root / "zookeeper.bak.20260101000000"
    legacy_dir.mkdir()

    target = AntigravityTarget(
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    monkeypatch.setattr(target, "detect", lambda: True)

    stamps = iter(["20261209010101", "20261209010102"])

    class _FakeDatetime:
        @staticmethod
        def now() -> datetime:
            return datetime.strptime(next(stamps), "%Y%m%d%H%M%S")

    monkeypatch.setattr(backup_mod, "datetime", _FakeDatetime)

    ok = run_install(
        toml_path=str(REPO_ROOT / "config.toml"),
        env_path=str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(home),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is True

    out = capsys.readouterr().out
    assert "✓ 已备份 antigravity → " in out
    assert "✓ 已备份: plugin.json" not in out
    assert "✓ 已备份: hooks.json" not in out

    snaps = sorted(p.name for p in backup_root.glob("*.tar.gz"))
    assert len(snaps) == BACKUP_KEEP
    assert "20260101000000.tar.gz" not in snaps
    assert snaps[-1] == "20261209010101.tar.gz"
    assert legacy_dir.is_dir()

    prefix = ".gemini/config/plugins/zookeeper"
    with tarfile.open(backup_root / "20261209010101.tar.gz", "r:gz") as tar:
        names = tar.getnames()
        assert len(names) == len(set(names))
        assert f"{prefix}/plugin.json" in names
        assert f"{prefix}/hooks.json" in names
        assert f"{prefix}/agents/old-agent.md" in names
        assert f"{prefix}/subagents/old-sub.md" in names
        assert f"{prefix}/hooks/old-hook.js" in names
        assert f"{prefix}/agent-skills/old-skill/SKILL.md" in names
        assert (
            tar.extractfile(f"{prefix}/plugin.json").read().decode("utf-8")
            == '{"name":"zookeeper","version":"0.1.0"}\n'
        )

    ok_mono = run_install(
        toml_path=str(REPO_ROOT / "config.toml"),
        env_path=str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(home),
        selected_mode="mono",
        targets=[target],
    )
    assert ok_mono is True
    assert not (plugin_dir / "hooks.json").exists()
    assert not (plugin_dir / "hooks").exists()

    mono_snap = backup_root / "20261209010102.tar.gz"
    assert mono_snap.is_file()
    with tarfile.open(mono_snap, "r:gz") as tar:
        names = tar.getnames()
        assert len(names) == len(set(names))
        assert f"{prefix}/plugin.json" in names
        assert f"{prefix}/hooks.json" in names
        assert f"{prefix}/hooks/zoo-hook.js" in names
        assert f"{prefix}/agents/dolphin.md" in names
        assert f"{prefix}/subagents/beaver.md" in names
        assert f"{prefix}/agent-skills/beaver-tdd/SKILL.md" in names
