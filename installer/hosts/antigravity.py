"""Antigravity host target bridging InstallSpec to src/antigravity.ts."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass
from typing import Any, Callable

from installer.output import bold
from installer.plan import (
    Check,
    CleanRule,
    InstallPlan,
    PlanOutcome,
    Skip,
)
from installer.spec import InstallSpec

PLUGIN_NAME = "zookeeper"
_COMPILER_ENTRY_REL = os.path.join("src", "antigravity.ts")


@dataclass(frozen=True)
class CompiledPlugin:
    """Output returned by the TS Antigravity compiler."""

    files: dict[str, str]
    warnings: tuple[str, ...]
    agent_count: int


PluginCompiler = Callable[
    [str, dict[str, Any]], tuple[CompiledPlugin | None, str | None]
]
VersionResolver = Callable[[str], tuple[str | None, str | None]]
PluginValidator = Callable[[str], str | None]


def resolve_plugin_version(project_dir: str) -> tuple[str | None, str | None]:
    """Read the plugin version from the nearest git tag in *project_dir*.

    Args:
        project_dir: Repository root directory.

    Returns:
        ``(version, warning)``. Strips a leading ``v`` prefix when present.
    """
    git_bin = shutil.which("git")
    if git_bin is None:
        return None, "未检测到 git，跳过 plugin.json 的 version 字段"

    result = subprocess.run(
        [
            git_bin,
            "-C",
            project_dir,
            "describe",
            "--tags",
            "--abbrev=0",
        ],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        return None, "未找到 Git 标签，跳过 plugin.json 的 version 字段"

    version = result.stdout.strip().removeprefix("v")
    if not version:
        return None, "Git 标签为空，跳过 plugin.json 的 version 字段"
    return version, None


def compile_plugin_via_bun(
    project_dir: str,
    payload: dict[str, Any],
) -> tuple[CompiledPlugin | None, str | None]:
    """Invoke ``src/antigravity.ts`` via ``bun`` with JSON on stdin."""
    bun_bin = shutil.which("bun")
    if bun_bin is None:
        return None, "未检测到 bun，跳过 Antigravity 插件编译"

    entry_path = os.path.join(project_dir, _COMPILER_ENTRY_REL)
    if not os.path.isfile(entry_path):
        return None, f"Antigravity 编译入口不存在: {entry_path}"

    result = subprocess.run(
        [bun_bin, "run", entry_path],
        input=json.dumps(payload, ensure_ascii=False),
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip()
        return None, f"Antigravity 插件编译失败: {detail}"

    try:
        parsed = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        return None, f"Antigravity 编译输出不是合法 JSON: {exc}"

    if (
        not isinstance(parsed, dict)
        or not isinstance(parsed.get("files"), dict)
        or not isinstance(parsed.get("warnings"), list)
        or not isinstance(parsed.get("agentCount"), int)
        or not all(
            isinstance(k, str) and isinstance(v, str)
            for k, v in parsed["files"].items()
        )
        or not all(isinstance(w, str) for w in parsed["warnings"])
    ):
        return None, "Antigravity 编译输出格式无效"

    return (
        CompiledPlugin(
            files=parsed["files"],
            warnings=tuple(parsed["warnings"]),
            agent_count=parsed["agentCount"],
        ),
        None,
    )


def validate_plugin_dir(plugin_dir: str) -> str | None:
    """Validate *plugin_dir* with ``agy plugin validate``."""
    result = subprocess.run(
        ["agy", "plugin", "validate", plugin_dir],
        capture_output=True,
        text=True,
    )
    if result.returncode == 0:
        return None
    detail = result.stderr.strip() or result.stdout.strip()
    return f"Antigravity 插件校验失败: {detail}"


def _build_compile_payload(
    spec: InstallSpec,
    version: str | None,
) -> dict[str, Any]:
    return {
        "profile": {
            "name": spec.profile.name,
            "agents": list(spec.profile.agents),
            "skills": list(spec.profile.skills),
            "hooks": list(spec.profile.hooks),
            "tools": list(spec.profile.tools),
            "commands": list(spec.profile.commands),
        },
        "agents": {
            name: {
                "mode": agent.mode,
                "disable": agent.disable,
                "modelRaw": agent.model_raw,
                "modelEnvVar": agent.model_env_var,
                "permission": agent.permission,
            }
            for name, agent in spec.agents.items()
        },
        "modelTiers": (
            spec.antigravity_model_tiers
            if isinstance(spec.antigravity_model_tiers, dict)
            else None
        ),
        "version": version,
    }


class AntigravityTarget:
    """Thin HostTarget bridge delegating plugin compilation to TS."""

    name = "antigravity"
    binary = "agy"

    def __init__(
        self,
        *,
        compiler: PluginCompiler = compile_plugin_via_bun,
        version_resolver: VersionResolver = resolve_plugin_version,
        plugin_validator: PluginValidator = validate_plugin_dir,
    ) -> None:
        self._compiler = compiler
        self._version_resolver = version_resolver
        self._plugin_validator = plugin_validator

    def detect(self) -> bool:
        """Return whether ``agy`` is available on ``PATH``."""
        return shutil.which(self.binary) is not None

    def plan(self, spec: InstallSpec) -> PlanOutcome:
        """Compile the Antigravity plugin via TS and wrap into InstallPlan."""
        warnings: list[str] = []
        version, ver_warning = self._version_resolver(spec.project_dir)
        if ver_warning is not None:
            warnings.append(ver_warning)

        payload = _build_compile_payload(spec, version)
        compiled, err = self._compiler(spec.project_dir, payload)
        if compiled is None:
            return Skip(
                host=self.name,
                reason=err or "Antigravity 插件编译失败",
                warnings=tuple(warnings),
            )

        warnings.extend(compiled.warnings)
        if compiled.agent_count == 0 or not compiled.files:
            return Skip(
                host=self.name,
                reason="没有可导出的 Antigravity agent",
                warnings=tuple(warnings),
            )

        plugin_dir = os.path.join(
            spec.home_dir, ".gemini", "config", "plugins", PLUGIN_NAME
        )
        agents_dir = os.path.join(plugin_dir, "agents")
        writes = {
            os.path.join(plugin_dir, rel_path): content
            for rel_path, content in compiled.files.items()
        }

        validator = self._plugin_validator
        return InstallPlan(
            host=self.name,
            writes=writes,
            clean_rules=(
                CleanRule(directory=agents_dir, suffix=".md", backup=True),
            ),
            checks=(
                Check(
                    label="Antigravity 插件校验",
                    run=lambda: validator(plugin_dir),
                ),
            ),
            notices=(
                f"Antigravity 插件: 已导出 {compiled.agent_count} 个 agent",
            ),
            warnings=tuple(warnings),
            tips=(
                f"{bold('验证:')}  agy agents",
                f"{bold('插件:')}  agy plugin list",
            ),
            written_summary=(f"Antigravity 插件已写入: {plugin_dir}",),
        )
