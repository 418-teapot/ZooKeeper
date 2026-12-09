"""Component-blind Antigravity host target bridging InstallSpec to TS."""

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
class CleanSpec:
    dir: str
    suffix: str | None
    backup: bool


@dataclass(frozen=True)
class CompiledBundle:
    writes: dict[str, str]
    copies: dict[str, str]
    cleans: tuple[CleanSpec, ...]
    warnings: tuple[str, ...]
    notices: tuple[str, ...]


BundleCompiler = Callable[
    [str, dict[str, Any]], tuple[CompiledBundle | None, str | None]
]
VersionResolver = Callable[[str], tuple[str | None, str | None]]
PluginValidator = Callable[[str], str | None]


def resolve_plugin_version(project_dir: str) -> tuple[str | None, str | None]:
    """Read the plugin version from ``VERSION`` or the nearest git tag.

    Args:
        project_dir: Project or unpacked release root directory.

    Returns:
        ``(version, warning)``. Strips a leading ``v`` prefix when present.
        Does not fall back to git when ``VERSION`` exists.
    """
    version_path = os.path.join(project_dir, "VERSION")
    if os.path.isfile(version_path):
        try:
            with open(version_path, encoding="utf-8") as handle:
                version = handle.read().strip().removeprefix("v")
        except OSError:
            return (
                None,
                "读取 VERSION 文件失败，跳过 plugin.json 的 version 字段",
            )
        if not version:
            return None, "VERSION 文件为空，跳过 plugin.json 的 version 字段"
        return version, None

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


def _is_str_dict(value: object) -> bool:
    return isinstance(value, dict) and all(
        isinstance(k, str) and isinstance(v, str) for k, v in value.items()
    )


def _is_str_list(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(v, str) for v in value)


def _is_safe_clean_spec(rel_dir: str, suffix: str | None) -> bool:
    if not rel_dir or os.path.isabs(rel_dir):
        return False
    norm_dir = os.path.normpath(rel_dir)
    if norm_dir == ".." or norm_dir.startswith(".." + os.sep):
        return False
    if suffix is None and norm_dir == ".":
        return False
    return True


def _parse_cleans(raw: object) -> tuple[CleanSpec, ...] | None:
    if not isinstance(raw, list):
        return None
    specs: list[CleanSpec] = []
    for item in raw:
        if (
            not isinstance(item, dict)
            or "dir" not in item
            or "suffix" not in item
            or "backup" not in item
        ):
            return None
        rel_dir = item["dir"]
        suffix = item["suffix"]
        backup = item["backup"]
        if (
            not isinstance(rel_dir, str)
            or (
                suffix is not None
                and (not isinstance(suffix, str) or not suffix)
            )
            or not isinstance(backup, bool)
            or not _is_safe_clean_spec(rel_dir, suffix)
        ):
            return None
        specs.append(CleanSpec(dir=rel_dir, suffix=suffix, backup=backup))
    return tuple(specs)


def _parse_bundle(parsed: object) -> CompiledBundle | None:
    if not isinstance(parsed, dict):
        return None
    writes = parsed.get("writes")
    copies = parsed.get("copies")
    cleans = _parse_cleans(parsed.get("cleans"))
    warnings = parsed.get("warnings")
    notices = parsed.get("notices")
    if (
        not _is_str_dict(writes)
        or not _is_str_dict(copies)
        or cleans is None
        or not _is_str_list(warnings)
        or not _is_str_list(notices)
    ):
        return None
    assert isinstance(writes, dict)
    assert isinstance(copies, dict)
    assert isinstance(warnings, list)
    assert isinstance(notices, list)
    return CompiledBundle(
        writes=writes,
        copies=copies,
        cleans=cleans,
        warnings=tuple(warnings),
        notices=tuple(notices),
    )


def compile_bundle_via_bun(
    project_dir: str,
    payload: dict[str, Any],
) -> tuple[CompiledBundle | None, str | None]:
    """Invoke ``src/antigravity.ts`` via ``bun`` with JSON on stdin.

    Args:
        project_dir: Repository root directory containing ``src/antigravity.ts``.
        payload: JSON-serializable compiler input payload.

    Returns:
        ``(bundle, error)`` where *bundle* is ``None`` on failure.
    """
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

    bundle = _parse_bundle(parsed)
    if bundle is None:
        return None, "Antigravity 编译输出格式无效"
    return bundle, None


def validate_plugin_dir(plugin_dir: str) -> str | None:
    """Validate *plugin_dir* with ``agy plugin validate``.

    Args:
        plugin_dir: Installed Antigravity plugin directory.

    Returns:
        ``None`` when validation passes, or a Chinese error description.
    """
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
        "projectDir": spec.project_dir,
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
        "zoo": (
            spec.zoo_section if isinstance(spec.zoo_section, dict) else None
        ),
        "version": version,
    }


class AntigravityTarget:
    """Component-blind HostTarget delegating plugin compilation to TS."""

    name = "antigravity"
    binary = "agy"

    def __init__(
        self,
        *,
        compiler: BundleCompiler = compile_bundle_via_bun,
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
        """Compile the Antigravity bundle via TS and wrap into InstallPlan."""
        warnings: list[str] = []
        version, ver_warning = self._version_resolver(spec.project_dir)
        if ver_warning is not None:
            warnings.append(ver_warning)

        payload = _build_compile_payload(spec, version)
        bundle, err = self._compiler(spec.project_dir, payload)
        if bundle is None:
            return Skip(
                host=self.name,
                reason=err or "Antigravity 插件编译失败",
                warnings=tuple(warnings),
            )

        warnings.extend(bundle.warnings)
        if not bundle.writes and not bundle.copies:
            return Skip(
                host=self.name,
                reason="没有可导出的 Antigravity 插件内容",
                warnings=tuple(warnings),
            )

        plugin_dir = os.path.join(
            spec.home_dir, ".gemini", "config", "plugins", PLUGIN_NAME
        )
        writes = {
            os.path.join(plugin_dir, rel_path): content
            for rel_path, content in bundle.writes.items()
        }
        copies = {
            os.path.join(plugin_dir, rel_path): source
            for rel_path, source in bundle.copies.items()
        }
        clean_rules = tuple(
            CleanRule(
                directory=os.path.normpath(
                    os.path.join(plugin_dir, clean.dir)
                ),
                suffix=clean.suffix,
                backup=clean.backup,
            )
            for clean in bundle.cleans
        )

        validator = self._plugin_validator
        return InstallPlan(
            host=self.name,
            writes=writes,
            copies=copies,
            clean_rules=clean_rules,
            checks=(
                Check(
                    label="Antigravity 插件校验",
                    run=lambda: validator(plugin_dir),
                ),
            ),
            notices=bundle.notices,
            warnings=tuple(warnings),
            tips=(
                f"{bold('验证:')}  agy agents",
                f"{bold('插件:')}  agy plugin list",
            ),
            written_summary=(f"Antigravity 插件已写入: {plugin_dir}",),
        )
