"""Tests for installer.backup: atomic .tar.gz snapshots and rotation."""

from __future__ import annotations

import os
import tarfile

import pytest

from installer.backup import (
    BACKUP_KEEP,
    backup_snapshot,
    backups_root,
    prune_snapshots,
)


def _seed_snapshots(
    src_path: str, host: str, home: str, root: str, count: int
) -> None:
    """Create *count* snapshots with increasing timestamps."""
    for i in range(count):
        backup_snapshot(
            [src_path],
            host,
            home=home,
            root=root,
            timestamp=f"202608111500{i:02d}",
        )


def test_backups_root_defaults_to_home() -> None:
    """The default backup root is ~/.zoo/backups."""
    assert backups_root() == os.path.join(
        os.path.expanduser("~"), ".zoo", "backups"
    )


def test_backup_snapshot_archives_home_relative_paths_and_symlinks(
    tmp_path,
) -> None:
    """Paths under home are archived with home-relative POSIX arcnames."""
    home = tmp_path / "home"
    cfg = home / ".config" / "opencode" / "opencode.json"
    cfg.parent.mkdir(parents=True)
    cfg.write_text('{"v": 1}', encoding="utf-8")

    plugin = home / ".gemini" / "config" / "plugins" / "zookeeper"
    (plugin / "agents").mkdir(parents=True)
    (plugin / "agents" / "dolphin.md").write_text("agent", encoding="utf-8")
    os.symlink("agents/dolphin.md", plugin / "link.md")

    root = tmp_path / "backups"
    dest = backup_snapshot(
        [str(cfg), f"{plugin}{os.sep}"],
        "mixed",
        home=str(home),
        root=str(root),
        timestamp="20260811150000",
    )

    expected = root / "mixed" / "20260811150000.tar.gz"
    assert dest == str(expected)
    assert expected.is_file()

    with tarfile.open(expected, "r:gz") as tar:
        names = tar.getnames()
        assert len(names) == len(set(names))
        assert ".config/opencode/opencode.json" in names
        assert ".gemini/config/plugins/zookeeper/agents/dolphin.md" in names
        link_info = tar.getmember(".gemini/config/plugins/zookeeper/link.md")
        assert link_info.issym()
        assert link_info.linkname == "agents/dolphin.md"

    restore_dir = tmp_path / "restore"
    restore_dir.mkdir()
    with tarfile.open(expected, "r:gz") as tar:
        tar.extractall(restore_dir, filter="tar")
    assert (restore_dir / ".config" / "opencode" / "opencode.json").read_text(
        encoding="utf-8"
    ) == '{"v": 1}'
    assert (
        restore_dir
        / ".gemini"
        / "config"
        / "plugins"
        / "zookeeper"
        / "agents"
        / "dolphin.md"
    ).read_text(encoding="utf-8") == "agent"


def test_backup_snapshot_maps_paths_outside_home_under_abs_prefix(
    tmp_path,
) -> None:
    """Paths outside home are stored under _abs/ without leading slashes."""
    home = tmp_path / "home"
    home.mkdir()
    outside = tmp_path / "etc" / "zoo.json"
    outside.parent.mkdir()
    outside.write_text('{"ext": true}', encoding="utf-8")

    root = tmp_path / "backups"
    dest = backup_snapshot(
        [str(outside)],
        "pi",
        home=str(home),
        root=str(root),
        timestamp="20260811150001",
    )
    assert dest is not None

    expected_arc = f"_abs/{str(outside).lstrip(os.sep)}"
    with tarfile.open(dest, "r:gz") as tar:
        assert tar.getnames() == [expected_arc]
        member = tar.extractfile(expected_arc)
        assert member is not None
        assert member.read().decode("utf-8") == '{"ext": true}'


def test_backup_snapshot_converges_parent_child_and_duplicates(
    tmp_path,
) -> None:
    """Ancestor directories absorb descendants; no duplicate tar members."""
    home = tmp_path / "home"
    plugin = home / "plugins" / "zookeeper"
    (plugin / "agents").mkdir(parents=True)
    nested = plugin / "agents" / "dolphin.md"
    nested.write_text("agent", encoding="utf-8")
    sibling = home / "plugins" / "zookeeper-extra" / "note.txt"
    sibling.parent.mkdir(parents=True)
    sibling.write_text("extra", encoding="utf-8")

    root = tmp_path / "backups"
    dest = backup_snapshot(
        [
            str(nested),
            f"{plugin}{os.sep}",
            str(plugin),
            str(plugin / "agents"),
            str(sibling),
        ],
        "antigravity",
        home=str(home),
        root=str(root),
        timestamp="20260811150002",
    )
    assert dest is not None

    with tarfile.open(dest, "r:gz") as tar:
        names = tar.getnames()
        assert len(names) == len(set(names))
        assert sorted(names) == [
            "plugins/zookeeper",
            "plugins/zookeeper-extra/note.txt",
            "plugins/zookeeper/agents",
            "plugins/zookeeper/agents/dolphin.md",
        ]


def test_backup_snapshot_missing_or_empty_returns_none(tmp_path) -> None:
    """Empty or non-existent paths return None and create no directory."""
    home = tmp_path / "home"
    root = tmp_path / "backups"

    assert (
        backup_snapshot(
            [],
            "opencode",
            home=str(home),
            root=str(root),
        )
        is None
    )
    assert (
        backup_snapshot(
            [str(home / "missing.json"), ""],
            "opencode",
            home=str(home),
            root=str(root),
        )
        is None
    )
    assert not (root / "opencode").exists()


def test_backup_snapshot_same_timestamp_replaces_atomically_and_cleans_tmp(
    tmp_path, monkeypatch
) -> None:
    """Same-timestamp overwrite replaces snapshot; failures clean temp file."""
    home = tmp_path / "home"
    cfg = home / ".pi" / "agent" / "settings.json"
    cfg.parent.mkdir(parents=True)
    cfg.write_text('{"v": 1}', encoding="utf-8")
    root = tmp_path / "backups"

    first = backup_snapshot(
        [str(cfg)],
        "pi",
        home=str(home),
        root=str(root),
        timestamp="20260811150000",
    )
    assert first is not None

    cfg.write_text('{"v": 2}', encoding="utf-8")
    second = backup_snapshot(
        [str(cfg)],
        "pi",
        home=str(home),
        root=str(root),
        timestamp="20260811150000",
    )
    assert second == first
    assert [p.name for p in (root / "pi").iterdir()] == [
        "20260811150000.tar.gz"
    ]
    with tarfile.open(second, "r:gz") as tar:
        member = tar.extractfile(".pi/agent/settings.json")
        assert member is not None
        assert member.read().decode("utf-8") == '{"v": 2}'

    def _boom(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(tarfile.TarFile, "add", _boom)
    with pytest.raises(OSError, match="disk full"):
        backup_snapshot(
            [str(cfg)],
            "pi",
            home=str(home),
            root=str(root),
            timestamp="20260811150009",
        )
    assert [p.name for p in (root / "pi").iterdir()] == [
        "20260811150000.tar.gz"
    ]


def test_prune_snapshots_rotates_only_14_digit_archives(tmp_path) -> None:
    """Only YYYYmmddHHMMSS.tar.gz files are pruned; legacy files stay."""
    home = tmp_path / "home"
    src = home / ".pi" / "agent" / "settings.json"
    src.parent.mkdir(parents=True)
    src.write_text("{}", encoding="utf-8")
    root = tmp_path / "backups"
    _seed_snapshots(str(src), "pi", str(home), str(root), 12)

    host_dir = root / "pi"
    legacy_file = host_dir / "settings.json.bak.20260101000000"
    legacy_file.write_text("legacy", encoding="utf-8")
    unrelated_tar = host_dir / "manual.tar.gz"
    unrelated_tar.write_text("keep", encoding="utf-8")
    short_digits = host_dir / "20260101.tar.gz"
    short_digits.write_text("keep", encoding="utf-8")
    dir_named_like_snap = host_dir / "20260101000000.tar.gz"
    dir_named_like_snap.mkdir()

    removed = prune_snapshots("pi", root=str(root))
    assert removed == 2

    remaining_snaps = sorted(
        p.name
        for p in host_dir.iterdir()
        if p.is_file() and p.name.startswith("20260811")
    )
    assert len(remaining_snaps) == BACKUP_KEEP
    assert remaining_snaps[0] == "20260811150002.tar.gz"
    assert remaining_snaps[-1] == "20260811150011.tar.gz"
    assert legacy_file.exists()
    assert unrelated_tar.exists()
    assert short_digits.exists()
    assert dir_named_like_snap.is_dir()


def test_prune_snapshots_missing_dir_and_delete_failure(
    tmp_path, monkeypatch, capsys
) -> None:
    """Missing host dir returns 0; remove failure warns and continues."""
    root = tmp_path / "backups"
    assert prune_snapshots("opencode", root=str(root)) == 0

    home = tmp_path / "home"
    src = home / "cfg.json"
    src.parent.mkdir(parents=True)
    src.write_text("{}", encoding="utf-8")
    _seed_snapshots(str(src), "pi", str(home), str(root), 4)

    def _deny(_path: str) -> None:
        raise OSError("permission denied")

    monkeypatch.setattr(os, "remove", _deny)
    assert prune_snapshots("pi", root=str(root), keep=2) == 0
    out = capsys.readouterr().out
    assert "删除旧备份失败" in out
    assert len(list((root / "pi").glob("*.tar.gz"))) == 4
