"""Centralized host backups stored as atomic .tar.gz snapshots.

Each installation writes at most one timestamped archive under
``~/.zoo/backups/<host>/<YYYYmmddHHMMSS>.tar.gz``.  Paths inside ``home`` are
stored with home-relative POSIX arcnames so ``tar -xzf <archive> -C ~``
restores them directly; paths outside ``home`` are stored under ``_abs/``.
"""

from __future__ import annotations

import os
import re
import tarfile
import tempfile
from datetime import datetime
from typing import Iterable, Optional

from installer.output import warn

BACKUP_KEEP = 10
_SNAPSHOT_RE = re.compile(r"^\d{14}\.tar\.gz$")


def backups_root(home: Optional[str] = None) -> str:
    """Return the default backup root directory (``~/.zoo/backups``).

    Args:
        home: Override for the user's home directory; defaults to ``~``.

    Returns:
        The absolute path of the backup root under the user's home.
    """
    base = home if home is not None else os.path.expanduser("~")
    return os.path.join(base, ".zoo", "backups")


def _host_backup_dir(host: str, root: Optional[str] = None) -> str:
    """Return the backup directory for *host* under the backup root.

    Args:
        host: Host name, e.g. ``"opencode"`` or ``"pi"``.
        root: Backup root directory; defaults to ``~/.zoo/backups``.

    Returns:
        The per-host backup directory path (``<root>/<host>``).
    """
    return os.path.join(root or backups_root(), host)


def converge_paths(paths: Iterable[str]) -> list[str]:
    """Filter existing paths, normalize, deduplicate, and collapse subtrees.

    Only paths where ``os.path.lexists`` holds are retained.  When a real
    directory (not a symlink) appears in the set, any descendant path under it
    is omitted so archives contain no duplicate entries.

    Args:
        paths: Candidate file or directory paths.

    Returns:
        Sorted list of converged absolute paths.
    """
    unique = sorted(
        {os.path.abspath(p) for p in paths if p and os.path.lexists(p)}
    )
    converged: list[str] = []
    ancestor_dirs: list[str] = []
    for path in unique:
        if any(_is_same_or_child(path, root) for root in ancestor_dirs):
            continue
        converged.append(path)
        if os.path.isdir(path) and not os.path.islink(path):
            ancestor_dirs.append(path)
    return converged


def _is_same_or_child(path: str, directory: str) -> bool:
    try:
        return os.path.commonpath([path, directory]) == directory
    except ValueError:
        return False


def _to_arcname(norm_path: str, norm_home: str) -> str:
    if _is_same_or_child(norm_path, norm_home):
        rel = os.path.relpath(norm_path, norm_home)
        return rel.replace(os.sep, "/")
    _drive, tail = os.path.splitdrive(norm_path)
    stripped = tail.lstrip("/\\").replace(os.sep, "/")
    return f"_abs/{stripped}" if stripped else "_abs"


def backup_snapshot(
    paths: Iterable[str],
    host: str,
    *,
    home: Optional[str] = None,
    root: Optional[str] = None,
    timestamp: Optional[str] = None,
) -> Optional[str]:
    """Create an atomic ``.tar.gz`` snapshot of existing *paths* for *host*.

    Non-existent paths are ignored; if no existing paths remain after
    parent-child convergence, ``None`` is returned without creating any
    directory or archive.  Symlinks are preserved without dereferencing.

    Args:
        paths: Candidate file or directory paths to include in the archive.
        host: Host name used for the subdirectory, e.g. ``"antigravity"``.
        home: User home directory used to compute relative arcnames; defaults
            to ``~``.
        root: Backup root directory; defaults to ``~/.zoo/backups``.
        timestamp: Snapshot filename stem; defaults to ``%Y%m%d%H%M%S``.

    Returns:
        Path to the created ``.tar.gz`` snapshot, or ``None`` when empty.
    """
    targets = converge_paths(paths)
    if not targets:
        return None

    norm_home = os.path.abspath(
        home if home is not None else os.path.expanduser("~")
    )
    stamp = timestamp or datetime.now().strftime("%Y%m%d%H%M%S")
    dest_dir = _host_backup_dir(host, root=root)
    os.makedirs(dest_dir, exist_ok=True)
    dest_path = os.path.join(dest_dir, f"{stamp}.tar.gz")

    fd, tmp_path = tempfile.mkstemp(
        prefix=f".{stamp}.", suffix=".tmp", dir=dest_dir
    )
    os.close(fd)
    try:
        with tarfile.open(tmp_path, "w:gz") as tar:
            for path in targets:
                tar.add(
                    path,
                    arcname=_to_arcname(path, norm_home),
                    recursive=True,
                )
        os.replace(tmp_path, dest_path)
    except BaseException:
        if os.path.lexists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise
    return dest_path


def prune_snapshots(
    host: str,
    *,
    root: Optional[str] = None,
    keep: int = BACKUP_KEEP,
) -> int:
    """Delete the oldest timestamped ``.tar.gz`` snapshots beyond *keep*.

    Only regular files or symlinks matching ``YYYYmmddHHMMSS.tar.gz`` under
    ``<root>/<host>/`` are considered; legacy ``.bak.*`` entries and
    unrelated files are left untouched.

    Args:
        host: Host name used for the subdirectory, e.g. ``"opencode"``.
        root: Backup root directory; defaults to ``~/.zoo/backups``.
        keep: Maximum number of snapshots to retain.

    Returns:
        The number of snapshot files removed.
    """
    host_dir = _host_backup_dir(host, root=root)
    if not os.path.isdir(host_dir):
        return 0

    snapshots: list[str] = []
    for name in sorted(os.listdir(host_dir)):
        if not _SNAPSHOT_RE.match(name):
            continue
        full_path = os.path.join(host_dir, name)
        if os.path.isfile(full_path) or os.path.islink(full_path):
            snapshots.append(full_path)

    keep_count = max(keep, 0)
    if len(snapshots) <= keep_count:
        return 0

    stale = snapshots[: len(snapshots) - keep_count]
    removed = 0
    for path in stale:
        try:
            os.remove(path)
            removed += 1
        except OSError as exc:
            warn(f"删除旧备份失败: {path}: {exc}")
    return removed
