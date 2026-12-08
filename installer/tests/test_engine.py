"""Tests for installer.engine: five-stage execution, backups, and failure gates."""

from __future__ import annotations

import json
import os
import subprocess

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
    cfg.write_text('[zoo.mode.poly]\nagents = ["dolphin"]\n', encoding="utf-8")
    return str(cfg)


def test_collect_backup_paths_and_apply_plan(tmp_path) -> None:
    """Backs up overwritten and cleaned files, skips backup=False caches."""
    out_dir = tmp_path / "plugin"
    agents_dir = out_dir / "agents"
    cache_dir = tmp_path / "cache"
    agents_dir.mkdir(parents=True)
    cache_dir.mkdir(parents=True)

    keep = agents_dir / "dolphin.md"
    stale = agents_dir / "lynx.md"
    other = agents_dir / "notes.txt"
    cached = cache_dir / "state.json"
    keep.write_text("old dolphin", encoding="utf-8")
    stale.write_text("old lynx", encoding="utf-8")
    other.write_text("leave me alone", encoding="utf-8")
    cached.write_text("{}", encoding="utf-8")

    plan = InstallPlan(
        host="demo",
        writes={str(keep): "new dolphin"},
        clean_rules=(
            CleanRule(directory=str(agents_dir), suffix=".md", backup=True),
            CleanRule(directory=str(cache_dir), suffix=None, backup=False),
        ),
    )

    to_backup = collect_backup_paths(plan)
    assert to_backup == [str(keep), str(stale)]

    assert apply_plan(plan) is None
    assert keep.read_text(encoding="utf-8") == "new dolphin"
    assert not stale.exists()
    assert other.exists()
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
    assert json.loads(
        (home / ".zoo" / "mode.json").read_text(encoding="utf-8")
    ) == {"mode": "poly"}


def test_validation_failure_aborts_before_mode_commit(
    tmp_path, capsys
) -> None:
    """Failed post-apply check aborts before writing mode.json."""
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
    assert not (home / ".zoo" / "mode.json").exists()
    assert "bad env" in capsys.readouterr().err


def test_missing_mode_profile_aborts_before_detecting_or_planning(
    tmp_path, capsys
) -> None:
    """Invalid or missing [zoo.mode.*] aborts in stage 1."""
    bad_cfg = tmp_path / "config.toml"
    bad_cfg.write_text("[defaults]\nmodel = 'P/m'\n", encoding="utf-8")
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
    assert "[zoo.mode.*]" in capsys.readouterr().err


def test_backups_rotated_and_applied_for_overwritten_files(
    tmp_path, monkeypatch
) -> None:
    """Existing files are backed up before apply_plan overwrites them."""
    home = tmp_path / "home"
    out_file = home / "cfg.json"
    out_file.parent.mkdir(parents=True)
    out_file.write_text('{"v": 1}\n', encoding="utf-8")

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _OkProc())
    target = _StubTarget(
        "demo",
        outcome_fn=lambda spec: InstallPlan(
            host="demo",
            writes={os.path.join(spec.home_dir, "cfg.json"): '{"v": 2}\n'},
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
    backups = list((home / ".zoo" / "backups" / "demo").glob("cfg.json.bak.*"))
    assert len(backups) == 1
    assert json.loads(backups[0].read_text(encoding="utf-8")) == {"v": 1}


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
