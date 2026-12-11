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
        '[profiles.poly]\nagents = ["dolphin"]\n'
        '[profiles.mono]\nagents = ["dolphin"]\n',
        encoding="utf-8",
    )
    return str(path)


class _FakeCompleted:
    returncode = 0
    stdout = ""
    stderr = ""


def test_runtime_state_failure_aborts_before_success_output(
    tmp_path, monkeypatch, capsys
) -> None:
    """A failed runtime-state write aborts install.py with a non-zero exit."""
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(install, "default_targets", lambda: ())
    monkeypatch.setattr(
        engine, "write_runtime_state", lambda spec, path=None: False
    )
    monkeypatch.setattr(
        install.sys, "argv", ["install.py", _write_toml(tmp_path)]
    )

    with pytest.raises(SystemExit) as excinfo:
        install.main()

    assert excinfo.value.code != 0
    captured = capsys.readouterr()
    assert "安装完成" not in captured.out
    assert "运行态" in captured.err


def test_successful_install_persists_runtime_state(
    tmp_path, monkeypatch, capsys
) -> None:
    """Default install persists poly; --mono persists mono in runtime.json."""
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(install, "default_targets", lambda: ())
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _FakeCompleted())

    toml_path = _write_toml(tmp_path)
    monkeypatch.setattr(install.sys, "argv", ["install.py", toml_path])
    install.main()
    state_path = home / ".zoo" / "runtime.json"
    assert not (home / ".zoo" / "mode.json").exists()
    poly_state = json.loads(state_path.read_text(encoding="utf-8"))
    assert poly_state["schemaVersion"] == 2
    assert poly_state["mode"] == "poly"

    monkeypatch.setattr(
        install.sys, "argv", ["install.py", "--mono", toml_path]
    )
    install.main()
    mono_state = json.loads(state_path.read_text(encoding="utf-8"))
    assert mono_state["schemaVersion"] == 2
    assert mono_state["mode"] == "mono"
    assert not (home / ".zoo" / "mode.json").exists()
    assert "安装完成" in capsys.readouterr().out
