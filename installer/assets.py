"""Shared post-install assets: Wiki bundle installation and tools symlink."""

from __future__ import annotations

import os
import shutil
import subprocess

from installer.output import header, info, warn


def install_wiki_bundle(project_dir: str, home_dir: str) -> None:
    """Install the repository wiki bundle into ``<home>/.zoo/wiki``.

    Args:
        project_dir: ZooKeeper repository root directory.
        home_dir: User home directory.
    """
    header("Wiki Bundle 安装")
    wiki_root = os.path.join(home_dir, ".zoo", "wiki")
    os.makedirs(wiki_root, exist_ok=True)

    source_wiki = os.path.join(project_dir, "wiki")
    zwiki_bin = os.path.join(project_dir, "tools", "bin", "zwiki")

    if not os.path.isdir(source_wiki):
        warn(f"Wiki 源目录不存在，跳过: {source_wiki}")
        return
    if not os.path.isfile(zwiki_bin):
        warn(
            "zwiki 未编译，跳过 bundle 安装"
            "（运行 make build 后重新执行 install.py）"
        )
        return

    result = subprocess.run(
        [zwiki_bin, "bundle", "install", source_wiki, "--force"],
        capture_output=True,
        text=True,
    )
    if result.returncode == 0:
        info(f"✓ Wiki bundle 已安装: {wiki_root}")
    else:
        detail = result.stderr.strip() or result.stdout.strip()
        warn(f"Wiki bundle 安装失败: {detail}")


def install_tools_symlink(project_dir: str, home_dir: str) -> None:
    """Link ``<home>/.zoo/tools/bin`` to ``<project>/tools/bin``.

    Args:
        project_dir: ZooKeeper repository root directory.
        home_dir: User home directory.
    """
    header("Tools 软链接")
    source_tools_bin = os.path.join(project_dir, "tools", "bin")
    zoo_tools_dir = os.path.join(home_dir, ".zoo", "tools")
    target_tools_link = os.path.join(zoo_tools_dir, "bin")

    if not os.path.isdir(source_tools_bin):
        warn(f"tools/bin 目录不存在，跳过软链接: {source_tools_bin}")
        return

    os.makedirs(zoo_tools_dir, exist_ok=True)
    if os.path.islink(target_tools_link):
        os.unlink(target_tools_link)
    elif os.path.exists(target_tools_link):
        warn(f"路径已存在，将覆盖: {target_tools_link}")
        if os.path.isdir(target_tools_link):
            shutil.rmtree(target_tools_link)
        else:
            os.remove(target_tools_link)
    os.symlink(source_tools_bin, target_tools_link)
    info(f"✓ Tools 软链接: {target_tools_link} → {source_tools_bin}")
