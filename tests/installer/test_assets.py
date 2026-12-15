"""Tests for installer.assets: tools symlink and wiki bundle lookup."""

from __future__ import annotations

import os
import subprocess

from installer.assets import install_tools_symlink, install_wiki_bundle


class _OkProc:
    returncode = 0
    stdout = ""
    stderr = ""


def test_install_tools_symlink_targets_build_bin(tmp_path) -> None:
    """Links <home>/.zoo/tools/bin to <project>/build/bin."""
    project = tmp_path / "project"
    home = tmp_path / "home"
    build_bin = project / "build" / "bin"
    build_bin.mkdir(parents=True)
    home.mkdir()

    install_tools_symlink(str(project), str(home))

    link = home / ".zoo" / "tools" / "bin"
    assert link.is_symlink()
    assert os.readlink(link) == str(build_bin)


def test_install_tools_symlink_skips_when_build_bin_missing(
    tmp_path, capsys
) -> None:
    """Skips symlink creation when <project>/build/bin does not exist."""
    project = tmp_path / "project"
    home = tmp_path / "home"
    (project / "tools" / "bin").mkdir(parents=True)
    home.mkdir()

    install_tools_symlink(str(project), str(home))

    link = home / ".zoo" / "tools" / "bin"
    assert not link.exists()
    assert not link.is_symlink()
    assert "build/bin" in capsys.readouterr().out


def test_install_wiki_bundle_uses_build_bin_zwiki(
    tmp_path, monkeypatch
) -> None:
    """Invokes <project>/build/bin/zwiki when installing the wiki bundle."""
    project = tmp_path / "project"
    home = tmp_path / "home"
    (project / "wiki").mkdir(parents=True)
    zwiki = project / "build" / "bin" / "zwiki"
    zwiki.parent.mkdir(parents=True)
    zwiki.write_text("#!/bin/sh\n", encoding="utf-8")
    home.mkdir()

    called: list[list[str]] = []

    def fake_run(cmd, **kwargs):
        called.append(cmd)
        return _OkProc()

    monkeypatch.setattr(subprocess, "run", fake_run)

    install_wiki_bundle(str(project), str(home))

    assert len(called) == 1
    assert called[0][0] == str(zwiki)
