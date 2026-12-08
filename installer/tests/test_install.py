"""Tests for install.py CLI entry point."""

from __future__ import annotations

import json
import subprocess

import pytest

import install
import installer.engine as engine


def _write_toml(tmp_path) -> str:
    path = tmp_path / "config.toml"
    path.write_text(
        '[zoo.mode.poly]\nagents = ["dolphin"]\n'
        '[zoo.mode.mono]\nagents = ["dolphin"]\n',
        encoding="utf-8",
    )
    return str(path)


class _FakeCompleted:
    returncode = 0
    stdout = ""
    stderr = ""


def test_mode_state_failure_aborts_before_success_output(
    tmp_path, monkeypatch, capsys
) -> None:
    """A failed mode-state write aborts install.py with a non-zero exit."""
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(install, "default_targets", lambda: ())
    monkeypatch.setattr(
        engine, "write_mode_state", lambda mode, path=None: False
    )
    monkeypatch.setattr(
        install.sys, "argv", ["install.py", _write_toml(tmp_path)]
    )

    with pytest.raises(SystemExit) as excinfo:
        install.main()

    assert excinfo.value.code != 0
    captured = capsys.readouterr()
    assert "安装完成" not in captured.out
    assert "模式状态" in captured.err


def test_successful_install_persists_selected_mode(
    tmp_path, monkeypatch, capsys
) -> None:
    """Default install persists poly; --mono persists mono."""
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(install, "default_targets", lambda: ())
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _FakeCompleted())

    toml_path = _write_toml(tmp_path)
    monkeypatch.setattr(install.sys, "argv", ["install.py", toml_path])
    install.main()
    state_path = home / ".zoo" / "mode.json"
    assert json.loads(state_path.read_text(encoding="utf-8")) == {
        "mode": "poly"
    }

    monkeypatch.setattr(
        install.sys, "argv", ["install.py", "--mono", toml_path]
    )
    install.main()
    assert json.loads(state_path.read_text(encoding="utf-8")) == {
        "mode": "mono"
    }
    assert "安装完成" in capsys.readouterr().out
