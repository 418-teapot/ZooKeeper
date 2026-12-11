"""Host-agnostic five-stage installation execution engine."""

from __future__ import annotations

import os
import shutil
from typing import Sequence

from installer.assets import install_tools_symlink, install_wiki_bundle
from installer.backup import (
    backup_snapshot,
    backups_root,
    converge_paths,
    prune_snapshots,
)
from installer.output import bold, error, header, info, warn
from installer.plan import HostTarget, InstallPlan, PlanError, Skip
from installer.runtime_state import runtime_state_path, write_runtime_state
from installer.spec import load_spec


def collect_backup_paths(plan: InstallPlan) -> list[str]:
    """Collect existing files and directories that *plan* will alter.

    Excludes ``CleanRule`` entries marked ``backup=False`` (runtime caches)
    and collapses descendants when an ancestor directory is already included.

    Args:
        plan: A validated ``InstallPlan`` about to be applied.

    Returns:
        Sorted, converged list of existing absolute paths to back up.
    """
    candidates: list[str] = []

    for target_path in plan.writes:
        if target_path and os.path.lexists(target_path):
            candidates.append(target_path)

    for copy_dest in plan.copies:
        if copy_dest and os.path.lexists(copy_dest):
            candidates.append(copy_dest)

    for rule in plan.clean_rules:
        if not rule.backup or not os.path.isdir(rule.directory):
            continue
        if rule.suffix is None:
            candidates.append(rule.directory)
        else:
            for name in sorted(os.listdir(rule.directory)):
                if not name.endswith(rule.suffix):
                    continue
                full_path = os.path.join(rule.directory, name)
                if os.path.isfile(full_path):
                    candidates.append(full_path)

    return converge_paths(candidates)


def _remove_existing(path: str) -> None:
    if os.path.islink(path):
        os.unlink(path)
    elif os.path.isdir(path):
        shutil.rmtree(path)
    elif os.path.exists(path):
        os.remove(path)


def apply_plan(plan: InstallPlan) -> str | None:
    """Apply *plan*'s clean rules, file writes, and file/directory copies.

    Args:
        plan: Declarative file plan to execute.

    Returns:
        ``None`` on success, or a Chinese error description on failure.
    """
    try:
        for rule in plan.clean_rules:
            if not os.path.isdir(rule.directory):
                continue
            if rule.suffix is None:
                shutil.rmtree(rule.directory)
            else:
                for name in sorted(os.listdir(rule.directory)):
                    if not name.endswith(rule.suffix):
                        continue
                    full_path = os.path.join(rule.directory, name)
                    if full_path not in plan.writes and os.path.isfile(
                        full_path
                    ):
                        os.remove(full_path)

        for path, content in plan.writes.items():
            parent = os.path.dirname(path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(content)

        for dest_path, source_path in plan.copies.items():
            parent = os.path.dirname(dest_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            _remove_existing(dest_path)
            if os.path.isdir(source_path):
                shutil.copytree(source_path, dest_path)
            elif os.path.isfile(source_path):
                shutil.copy2(source_path, dest_path)
            else:
                return f"写入 {plan.host} 配置失败: 复制源路径不存在: {source_path}"
    except OSError as exc:
        return f"写入 {plan.host} 配置失败: {exc}"
    return None


def _backup_plan(plan: InstallPlan, backup_dir: str, home_dir: str) -> None:
    targets = collect_backup_paths(plan)
    dest = backup_snapshot(targets, plan.host, home=home_dir, root=backup_dir)
    if dest is None:
        info(f"✓ {plan.host}: 无已有配置")
        return
    prune_snapshots(plan.host, root=backup_dir)
    info(f"✓ 已备份 {plan.host} → {dest}")


def _validate_plans(plans: Sequence[InstallPlan]) -> bool:
    header("验证配置")
    for plan in plans:
        for check in plan.checks:
            err = check.run()
            if err is not None:
                error(err)
                return False
            info(f"✓ {check.label}通过")
    return True


def run_install(
    *,
    toml_path: str,
    env_path: str,
    project_dir: str,
    home_dir: str,
    selected_mode: str,
    targets: Sequence[HostTarget],
) -> bool:
    """Execute the five-stage host-agnostic installation pipeline.

    Stages:
        1. Parse ``.env`` + ``config.toml`` into an immutable ``InstallSpec``
           and detect installed hosts.
        2. Plan each detected host purely (no disk writes, no backups).
        3. Back up affected files and apply every ``InstallPlan``.
        4. Run every ``InstallPlan``'s post-apply validation checks.
        5. Persist ``~/.zoo/runtime.json``, install shared assets, and report.

    Args:
        toml_path: Absolute path to ``config.toml``.
        env_path: Absolute path to ``.env``.
        project_dir: Absolute path to the repository root.
        home_dir: Target user home directory.
        selected_mode: Requested profile name (``"poly"`` or ``"mono"``).
        targets: Ordered sequence of registered ``HostTarget`` adapters.

    Returns:
        ``True`` if installation succeeded, ``False`` on fatal error.
    """
    header("检查环境")
    loaded = load_spec(
        toml_path,
        env_path,
        project_dir=project_dir,
        home_dir=home_dir,
        selected_mode=selected_mode,
    )
    if loaded.env_count:
        info(f"✓ 已从 .env 加载 {loaded.env_count} 个变量")
    if loaded.error is not None or loaded.spec is None:
        for msg in loaded.warnings:
            warn(msg)
        error(loaded.error or "配置解析失败")
        return False

    spec = loaded.spec
    info(f"✓ 配置: {toml_path}")

    detected: list[HostTarget] = []
    for target in targets:
        if target.detect():
            info(f"✓ 检测到 {target.binary}")
            detected.append(target)
        else:
            warn(f"未检测到 {target.binary}，跳过 {target.name} 配置")

    # ── Stage 2: Pure planning ───────────────────────────────────────
    header("规划配置")
    for msg in loaded.warnings:
        warn(msg)
    info(
        f"✓ 模式 profile: {spec.profile.name}"
        f"（{len(spec.profile.agents)} 个 agent）"
    )

    plans: list[InstallPlan] = []
    for target in detected:
        outcome = target.plan(spec)
        for msg in outcome.warnings:
            warn(msg)
        if isinstance(outcome, PlanError):
            error(outcome.reason)
            return False
        if isinstance(outcome, Skip):
            warn(f"{outcome.host}: {outcome.reason}，跳过")
            continue
        if (
            not outcome.writes
            and not outcome.copies
            and not outcome.clean_rules
        ):
            warn(f"{outcome.host}: 无可写入内容，跳过")
            continue
        for notice in outcome.notices:
            info(f"✓ {notice}")
        plans.append(outcome)

    # ── Stage 3: Back up and apply ───────────────────────────────────
    header("备份已有配置")
    backup_root = backups_root(home_dir)
    for plan in plans:
        _backup_plan(plan, backup_root, home_dir)

    for plan in plans:
        err = apply_plan(plan)
        if err is not None:
            error(err)
            return False

    # ── Stage 4: Validate ────────────────────────────────────────────
    if not _validate_plans(plans):
        return False

    # ── Stage 5: Commit shared runtime state & install shared assets ─
    state_path = runtime_state_path(home_dir)
    if not write_runtime_state(spec, path=state_path):
        error("运行态文件保存失败，安装中止")
        return False

    header("安装完成")
    info(f"✓ 运行态已保存: {state_path} → {spec.profile.name}")
    for plan in plans:
        if plan.written_summary:
            for line in plan.written_summary:
                info(f"✅ {line}")
        else:
            targets_list = [*plan.writes, *plan.copies]
            if targets_list:
                info(f"✅ 配置已写入: {', '.join(targets_list)}")
            else:
                info(f"✅ 已完成 {plan.host} 配置清理")

    install_wiki_bundle(spec.project_dir, spec.home_dir)
    install_tools_symlink(spec.project_dir, spec.home_dir)

    tips = [tip for plan in plans for tip in plan.tips]
    if tips:
        print("")
        for tip in tips:
            print(f"  {tip}")
    print(
        f"  {bold('.env:')}  参考 {os.path.join(spec.project_dir, '.env.example')}"
    )
    if tips:
        print("")
    return True
