#!/usr/bin/env python3
"""
ZooKeeper installer CLI entry point.

Usage:
    python3 install.py                    # Use config.toml + .env
    python3 install.py /path/to.toml      # Specify a TOML file
    python3 install.py --mono             # Select the mono mode profile
    python3 install.py --poly             # Select the poly mode profile

Only depends on Python standard library.
"""

from __future__ import annotations

import argparse
import os
import sys

from installer.engine import run_install
from installer.hosts import default_targets


def main() -> None:
    """Parse CLI arguments and run the host-agnostic installation engine."""
    parser = argparse.ArgumentParser(
        description=(
            "ZooKeeper 安装脚本：读取 config.toml + .env，"
            "为已安装的宿主生成配置"
        )
    )
    parser.add_argument(
        "toml_path",
        nargs="?",
        default=None,
        help="配置文件路径（默认: 仓库根目录 config.toml）",
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--mono",
        action="store_true",
        help="使用 mono 模式 profile（单 agent）",
    )
    mode_group.add_argument(
        "--poly",
        action="store_true",
        help="使用 poly 模式 profile（多 agent）",
    )
    args = parser.parse_args()

    project_dir = os.path.dirname(os.path.abspath(__file__))
    toml_path = os.path.abspath(
        args.toml_path
        if args.toml_path
        else os.path.join(project_dir, "config.toml")
    )
    env_path = os.path.join(project_dir, ".env")
    selected_mode = "mono" if args.mono else "poly"

    ok = run_install(
        toml_path=toml_path,
        env_path=env_path,
        project_dir=project_dir,
        home_dir=os.path.expanduser("~"),
        selected_mode=selected_mode,
        targets=default_targets(),
    )
    if not ok:
        sys.exit(1)


if __name__ == "__main__":
    main()
