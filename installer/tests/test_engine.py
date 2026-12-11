"""Tests for installer.engine: five-stage execution, backups, and failure gates."""

from __future__ import annotations

import json
import os
import subprocess
import tarfile

from installer.backup import BACKUP_KEEP
from installer.engine import apply_plan, collect_backup_paths, run_install
from installer.plan import (
    Check,
    CleanRule,
    InstallPlan,
    PlanError,
    PlanOutcome,
    Skip,
)
from installer.spec import InstallSpec


class _StubTarget:
    """Configurable HostTarget double for testing engine invariants."""

    def __init__(
        self,
        name: str,
        *,
        installed: bool = True,
        outcome_fn=None,
    ) -> None:
        self.name = name
        self.binary = name
        self._installed = installed
        self._outcome_fn = outcome_fn
        self.planned = False

    def detect(self) -> bool:
        return self._installed

    def plan(self, spec: InstallSpec) -> PlanOutcome:
        self.planned = True
        return self._outcome_fn(spec)


class _OkProc:
    returncode = 0
    stdout = ""
    stderr = ""


def _write_minimal_toml(tmp_path) -> str:
    cfg = tmp_path / "config.toml"
    cfg.write_text('[profiles.poly]\nagents = ["dolphin"]\n', encoding="utf-8")
    return str(cfg)


def test_collect_backup_paths_and_apply_plan(tmp_path) -> None:
    """Backs up overwritten, copied, and cleaned targets; skips cache dirs."""
    out_dir = tmp_path / "plugin"
    agents_dir = out_dir / "agents"
    skills_dir = out_dir / "agent-skills"
    old_skill = skills_dir / "demo"
    cache_dir = tmp_path / "cache"
    agents_dir.mkdir(parents=True)
    old_skill.mkdir(parents=True)
    cache_dir.mkdir(parents=True)

    keep = agents_dir / "dolphin.md"
    stale = agents_dir / "lynx.md"
    other = agents_dir / "notes.txt"
    skill_md = old_skill / "SKILL.md"
    cached = cache_dir / "state.json"
    keep.write_text("old dolphin", encoding="utf-8")
    stale.write_text("old lynx", encoding="utf-8")
    other.write_text("leave me alone", encoding="utf-8")
    skill_md.write_text("old skill", encoding="utf-8")
    cached.write_text("{}", encoding="utf-8")

    plan = InstallPlan(
        host="demo",
        writes={str(keep): "new dolphin"},
        copies={str(old_skill): str(tmp_path / "missing-src")},
        clean_rules=(
            CleanRule(directory=str(agents_dir), suffix=".md", backup=True),
            CleanRule(directory=str(skills_dir), suffix=None, backup=True),
            CleanRule(directory=str(cache_dir), suffix=None, backup=False),
        ),
    )

    to_backup = collect_backup_paths(plan)
    assert to_backup == sorted([str(skills_dir), str(keep), str(stale)])

    # Verify apply_plan with writes + suffix clean (drop failing copy).
    apply_only = InstallPlan(
        host="demo",
        writes={str(keep): "new dolphin"},
        clean_rules=plan.clean_rules,
    )
    assert apply_plan(apply_only) is None
    assert keep.read_text(encoding="utf-8") == "new dolphin"
    assert not stale.exists()
    assert other.exists()
    assert not skills_dir.exists()
    assert not cache_dir.exists()


def test_skipped_host_produces_no_backup_or_files(
    tmp_path, monkeypatch
) -> None:
    """A host returning Skip never touches backups or target files."""
    home = tmp_path / "home"
    existing = home / "demo.json"
    existing.parent.mkdir(parents=True)
    existing.write_text("old", encoding="utf-8")

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _OkProc())
    target = _StubTarget(
        "demo",
        outcome_fn=lambda _spec: Skip(host="demo", reason="missing dep"),
    )

    ok = run_install(
        toml_path=_write_minimal_toml(tmp_path),
        env_path=str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(home),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is True
    assert not (home / ".zoo" / "backups" / "demo").exists()
    assert existing.read_text(encoding="utf-8") == "old"
    assert not (home / ".zoo" / "mode.json").exists()
    runtime_state = json.loads(
        (home / ".zoo" / "runtime.json").read_text(encoding="utf-8")
    )
    assert runtime_state["schemaVersion"] == 2
    assert runtime_state["mode"] == "poly"
    assert runtime_state["profile"]["agents"] == ["dolphin"]


def test_validation_failure_aborts_before_runtime_commit(
    tmp_path, capsys
) -> None:
    """Failed post-apply check aborts before writing runtime.json."""
    home = tmp_path / "home"
    target = _StubTarget(
        "demo",
        outcome_fn=lambda spec: InstallPlan(
            host="demo",
            writes={os.path.join(spec.home_dir, "out.txt"): "hello"},
            checks=(Check("demo check", lambda: "broken output"),),
        ),
    )

    ok = run_install(
        toml_path=_write_minimal_toml(tmp_path),
        env_path=str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(home),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is False
    assert not (home / ".zoo" / "runtime.json").exists()
    assert not (home / ".zoo" / "mode.json").exists()
    captured = capsys.readouterr()
    assert "安装完成" not in captured.out
    assert "broken output" in captured.err


def test_plan_error_aborts_before_any_writes(tmp_path, capsys) -> None:
    """A PlanError from any host aborts before touching disk for any host."""
    home = tmp_path / "home"
    first = _StubTarget(
        "first",
        outcome_fn=lambda spec: InstallPlan(
            host="first",
            writes={os.path.join(spec.home_dir, "first.txt"): "data"},
        ),
    )
    second = _StubTarget(
        "second",
        outcome_fn=lambda _spec: PlanError(host="second", reason="bad env"),
    )

    ok = run_install(
        toml_path=_write_minimal_toml(tmp_path),
        env_path=str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(home),
        selected_mode="poly",
        targets=[first, second],
    )
    assert ok is False
    assert not (home / "first.txt").exists()
    assert not (home / ".zoo" / "runtime.json").exists()
    assert not (home / ".zoo" / "mode.json").exists()
    assert "bad env" in capsys.readouterr().err


def test_missing_mode_profile_aborts_before_detecting_or_planning(
    tmp_path, capsys
) -> None:
    """Invalid or missing [profiles.*] aborts in stage 1."""
    bad_cfg = tmp_path / "config.toml"
    bad_cfg.write_text("[tiers]\nwhale = 'P/m'\n", encoding="utf-8")
    target = _StubTarget(
        "demo",
        outcome_fn=lambda _spec: Skip(host="demo", reason="never called"),
    )

    ok = run_install(
        toml_path=str(bad_cfg),
        env_path=str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is False
    assert target.planned is False
    assert "[profiles.*]" in capsys.readouterr().err


def test_backups_rotated_and_applied_for_overwritten_files(
    tmp_path, monkeypatch, capsys
) -> None:
    """Existing configs are archived into one .tar.gz while caches skip."""
    home = tmp_path / "home"
    cfg_dir = home / ".config" / "opencode"
    cfg_dir.mkdir(parents=True)
    out_file = cfg_dir / "opencode.json"
    out_file.write_text('{"v": 1}\n', encoding="utf-8")
    tui_file = cfg_dir / "tui.jsonc"
    tui_file.write_text('{"plugin": []}\n', encoding="utf-8")
    state_dir = home / ".local" / "state" / "opencode"
    state_dir.mkdir(parents=True)
    (state_dir / "cache.json").write_text(
        '{"cached": true}\n', encoding="utf-8"
    )

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _OkProc())
    target = _StubTarget(
        "opencode",
        outcome_fn=lambda spec: InstallPlan(
            host="opencode",
            writes={
                os.path.join(
                    spec.home_dir, ".config", "opencode", "opencode.json"
                ): '{"v": 2}\n',
                os.path.join(
                    spec.home_dir, ".config", "opencode", "tui.jsonc"
                ): '{"plugin": ["x"]}\n',
            },
            clean_rules=(
                CleanRule(directory=str(state_dir), suffix=None, backup=False),
            ),
            checks=(Check("cfg", lambda: None),),
        ),
    )

    ok = run_install(
        toml_path=_write_minimal_toml(tmp_path),
        env_path=str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(home),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is True
    assert json.loads(out_file.read_text(encoding="utf-8")) == {"v": 2}
    out = capsys.readouterr().out
    assert "✓ 已备份 opencode → " in out

    backups = list((home / ".zoo" / "backups" / "opencode").glob("*.tar.gz"))
    assert len(backups) == 1
    with tarfile.open(backups[0], "r:gz") as tar:
        assert sorted(tar.getnames()) == [
            ".config/opencode/opencode.json",
            ".config/opencode/tui.jsonc",
        ]
        member = tar.extractfile(".config/opencode/opencode.json")
        assert member is not None
        assert json.loads(member.read().decode("utf-8")) == {"v": 1}


def test_apply_plan_copies_directories_and_files(tmp_path) -> None:
    src_dir = tmp_path / "src_skill"
    scripts = src_dir / "scripts"
    scripts.mkdir(parents=True)
    (src_dir / "SKILL.md").write_text("skill-body", encoding="utf-8")
    script = scripts / "run.sh"
    script.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
    os.chmod(script, 0o755)

    src_file = tmp_path / "single.txt"
    src_file.write_text("hello", encoding="utf-8")

    dest_dir = tmp_path / "plugin" / "skills" / "demo"
    dest_dir.mkdir(parents=True)
    (dest_dir / "stale.txt").write_text("old", encoding="utf-8")
    dest_single = tmp_path / "plugin" / "copied.txt"

    plan = InstallPlan(
        host="demo",
        writes={},
        copies={
            str(dest_dir): str(src_dir),
            str(dest_single): str(src_file),
        },
    )

    assert apply_plan(plan) is None
    assert dest_dir.is_dir() and not dest_dir.is_symlink()
    assert (dest_dir / "SKILL.md").read_text(encoding="utf-8") == "skill-body"
    assert not (dest_dir / "stale.txt").exists()
    assert os.stat(dest_dir / "scripts" / "run.sh").st_mode & 0o111
    assert dest_single.read_text(encoding="utf-8") == "hello"

    bad_plan = InstallPlan(
        host="demo",
        writes={},
        copies={str(tmp_path / "out"): str(tmp_path / "missing-src")},
    )
    err = apply_plan(bad_plan)
    assert err is not None and "复制源路径不存在" in err


def test_collect_backup_paths_converges_parent_child_and_keeps_siblings(
    tmp_path,
) -> None:
    """Ancestor directories absorb child entries while sibling paths stay."""
    plugin_dir = tmp_path / "plugin"
    skills_dir = plugin_dir / "agent-skills"
    skill_tdd = skills_dir / "tdd"
    (plugin_dir / "agents").mkdir(parents=True)
    skill_tdd.mkdir(parents=True)
    (plugin_dir / "plugin.json").write_text("old", encoding="utf-8")
    (plugin_dir / "agents" / "stale.md").write_text("stale", encoding="utf-8")
    (skill_tdd / "SKILL.md").write_text("skill", encoding="utf-8")

    sibling_dir = tmp_path / "plugin-extra"
    sibling_dir.mkdir()
    outside = sibling_dir / "outside.txt"
    outside.write_text("keep", encoding="utf-8")

    plan = InstallPlan(
        host="demo",
        writes={
            str(plugin_dir / "plugin.json"): "new",
            str(skill_tdd / "SKILL.md"): "new-skill",
            str(outside): "new-outside",
        },
        copies={str(skill_tdd): "unused"},
        clean_rules=(
            CleanRule(
                directory=str(plugin_dir / "agents"),
                suffix=".md",
                backup=True,
            ),
            CleanRule(
                directory=f"{skills_dir}{os.sep}",
                suffix=None,
                backup=True,
            ),
        ),
    )

    assert collect_backup_paths(plan) == sorted(
        [
            str(outside),
            str(skills_dir),
            str(plugin_dir / "agents" / "stale.md"),
            str(plugin_dir / "plugin.json"),
        ]
    )


def test_run_install_backs_up_tree_snapshot_and_rotates(
    tmp_path, monkeypatch, capsys
) -> None:
    """run_install writes one .tar.gz snapshot, rotates, and preserves legacy."""
    home = tmp_path / "home"
    plugin_dir = home / "plugins" / "zookeeper"
    (plugin_dir / "agents").mkdir(parents=True)
    (plugin_dir / "subagents").mkdir()
    (plugin_dir / "agent-skills" / "tdd").mkdir(parents=True)
    (plugin_dir / "plugin.json").write_text('{"v": 1}', encoding="utf-8")
    (plugin_dir / "agents" / "dolphin.md").write_text("a", encoding="utf-8")
    (plugin_dir / "subagents" / "dolphin.md").write_text("s", encoding="utf-8")
    (plugin_dir / "agent-skills" / "tdd" / "SKILL.md").write_text(
        "skill", encoding="utf-8"
    )

    backup_host_dir = home / ".zoo" / "backups" / "demo"
    backup_host_dir.mkdir(parents=True)
    for i in range(BACKUP_KEEP):
        (backup_host_dir / f"202601010000{i:02d}.tar.gz").write_bytes(b"old")
    legacy = backup_host_dir / "zookeeper.bak.20260101000000"
    legacy.mkdir()

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _OkProc())
    target = _StubTarget(
        "demo",
        outcome_fn=lambda _spec: InstallPlan(
            host="demo",
            writes={str(plugin_dir / "plugin.json"): '{"v": 2}'},
            copies={
                str(plugin_dir / "agent-skills" / "tdd"): str(tmp_path / "src")
            },
            clean_rules=(
                CleanRule(
                    directory=str(plugin_dir / "agents"),
                    suffix=".md",
                    backup=True,
                ),
                CleanRule(
                    directory=str(plugin_dir / "subagents"),
                    suffix=".md",
                    backup=True,
                ),
                CleanRule(
                    directory=str(plugin_dir / "agent-skills"),
                    suffix=None,
                    backup=True,
                ),
            ),
            checks=(Check("ok", lambda: None),),
        ),
    )
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "SKILL.md").write_text("new-skill", encoding="utf-8")

    ok = run_install(
        toml_path=_write_minimal_toml(tmp_path),
        env_path=str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(home),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is True
    out = capsys.readouterr().out
    assert "✓ 已备份 demo → " in out

    snaps = sorted(backup_host_dir.glob("*.tar.gz"))
    assert len(snaps) == BACKUP_KEEP
    assert not (backup_host_dir / "20260101000000.tar.gz").exists()
    assert legacy.is_dir()

    with tarfile.open(snaps[-1], "r:gz") as tar:
        names = tar.getnames()
        assert len(names) == len(set(names))
        assert "plugins/zookeeper/plugin.json" in names
        assert "plugins/zookeeper/agents/dolphin.md" in names
        assert "plugins/zookeeper/subagents/dolphin.md" in names
        assert "plugins/zookeeper/agent-skills/tdd/SKILL.md" in names


def test_run_install_reports_no_existing_config_when_targets_missing(
    tmp_path, monkeypatch, capsys
) -> None:
    """Missing target files with no existing paths logs 无已有配置."""
    home = tmp_path / "home"
    plugin_dir = home / "plugins" / "zookeeper"
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _OkProc())
    target = _StubTarget(
        "demo",
        outcome_fn=lambda _spec: InstallPlan(
            host="demo",
            writes={str(plugin_dir / "plugin.json"): '{"v": 1}'},
        ),
    )

    ok = run_install(
        toml_path=_write_minimal_toml(tmp_path),
        env_path=str(tmp_path / ".env"),
        project_dir=str(tmp_path),
        home_dir=str(home),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is True
    assert "✓ demo: 无已有配置" in capsys.readouterr().out
    assert not (home / ".zoo" / "backups" / "demo").exists()
