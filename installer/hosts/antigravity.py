"""Antigravity host target bridging TS plugin compilation and MCP config."""

from __future__ import annotations

import copy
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
    format_json,
)
from installer.runtime_state import build_runtime_state
from installer.spec import InstallSpec, McpSpec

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
    tier_map = spec.hosts.antigravity.tier_map
    return {
        "projectDir": spec.project_dir,
        "runtimeState": build_runtime_state(spec),
        "tierMap": dict(tier_map) if isinstance(tier_map, dict) else None,
        "version": version,
    }


def _apply_common_mcp_fields(
    mcp: McpSpec,
    entry: dict[str, Any],
    warnings: list[str],
) -> None:
    if "disabled" in mcp.raw:
        disabled = mcp.raw["disabled"]
        if isinstance(disabled, bool):
            entry["disabled"] = disabled
        else:
            warnings.append(f"mcp.{mcp.name}.disabled 需为布尔值，已忽略")

    if "disabledTools" in mcp.raw:
        disabled_tools = mcp.raw["disabledTools"]
        if isinstance(disabled_tools, list) and all(
            isinstance(item, str) for item in disabled_tools
        ):
            if disabled_tools:
                entry["disabledTools"] = list(disabled_tools)
        else:
            warnings.append(
                f"mcp.{mcp.name}.disabledTools 需为字符串数组，已忽略"
            )


def _emit_stdio_mcp(
    mcp: McpSpec,
    warnings: list[str],
) -> dict[str, Any] | None:
    command = mcp.raw.get("command")
    if not isinstance(command, str) or not command.strip():
        warnings.append(
            f"mcp.{mcp.name} 缺少有效的 command，跳过该 MCP 服务器"
        )
        return None
    entry: dict[str, Any] = {"command": command}

    if "args" in mcp.raw:
        raw_args = mcp.raw["args"]
        if isinstance(raw_args, list) and all(
            isinstance(item, str) for item in raw_args
        ):
            if raw_args:
                entry["args"] = list(raw_args)
        else:
            warnings.append(f"mcp.{mcp.name}.args 需为字符串数组，已忽略")

    if "env" in mcp.raw:
        raw_env = mcp.raw["env"]
        if not isinstance(raw_env, dict):
            warnings.append(f"mcp.{mcp.name}.env 需为表，已忽略")
        else:
            env_out: dict[str, str] = {}
            for key, val in raw_env.items():
                if isinstance(key, str) and isinstance(val, str):
                    env_out[key] = val
                else:
                    warnings.append(
                        f"mcp.{mcp.name}.env.{key} 的值需为字符串，已忽略"
                    )
            if env_out:
                entry["env"] = env_out

    if "cwd" in mcp.raw:
        raw_cwd = mcp.raw["cwd"]
        if isinstance(raw_cwd, str) and raw_cwd.strip():
            entry["cwd"] = raw_cwd
        else:
            warnings.append(f"mcp.{mcp.name}.cwd 需为非空字符串，已忽略")

    return entry


def _emit_mcp_server(
    mcp: McpSpec,
    warnings: list[str],
) -> dict[str, Any] | None:
    if "transport" in mcp.raw and not isinstance(mcp.raw["transport"], str):
        warnings.append(f"mcp.{mcp.name}.transport 无效，跳过该 MCP 服务器")
        return None

    is_remote = mcp.transport == "remote" or (
        mcp.transport is None and mcp.url is not None
    )
    is_stdio = mcp.transport in ("stdio", "local") or (
        mcp.transport is None and mcp.url is None and "command" in mcp.raw
    )

    if is_remote:
        if not mcp.url or not mcp.url.strip():
            warnings.append(
                f"mcp.{mcp.name} 缺少有效的 url，跳过该 MCP 服务器"
            )
            return None
        entry: dict[str, Any] | None = {"serverUrl": mcp.url}
        if mcp.headers:
            entry["headers"] = copy.deepcopy(mcp.headers)
    elif is_stdio:
        entry = _emit_stdio_mcp(mcp, warnings)
    else:
        if mcp.transport is not None:
            warnings.append(
                f"mcp.{mcp.name}.transport '{mcp.transport}' 不受支持，"
                "跳过该 MCP 服务器"
            )
        else:
            warnings.append(
                f"mcp.{mcp.name} 缺少 url 或 command，跳过该 MCP 服务器"
            )
        return None

    if entry is None:
        return None
    _apply_common_mcp_fields(mcp, entry, warnings)
    return entry


def _build_mcp_servers(
    mcps: dict[str, McpSpec],
    warnings: list[str],
) -> dict[str, dict[str, Any]]:
    servers: dict[str, dict[str, Any]] = {}
    for name, mcp in mcps.items():
        emitted = _emit_mcp_server(mcp, warnings)
        if emitted is not None:
            servers[name] = emitted
    return servers


class AntigravityTarget:
    """HostTarget compiling plugin assets via TS and MCP config in Python."""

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
        """Compile the Antigravity bundle and project MCP config into a plan."""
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
            if spec.mcps:
                warnings.append(
                    "未导出 Antigravity 插件主体，跳过 MCP 配置导出"
                )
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
        clean_rules = [
            CleanRule(
                directory=os.path.normpath(
                    os.path.join(plugin_dir, clean.dir)
                ),
                suffix=clean.suffix,
                backup=clean.backup,
            )
            for clean in bundle.cleans
        ]
        clean_rules.append(
            CleanRule(
                directory=plugin_dir,
                suffix="mcp_config.json",
                backup=True,
            )
        )

        notices = list(bundle.notices)
        mcp_servers = _build_mcp_servers(spec.mcps, warnings)
        if mcp_servers:
            writes[os.path.join(plugin_dir, "mcp_config.json")] = format_json(
                {"mcpServers": mcp_servers}
            )
            unit = "server" if len(mcp_servers) == 1 else "servers"
            notices.append(f"Antigravity MCP: {len(mcp_servers)} {unit}")

        validator = self._plugin_validator
        return InstallPlan(
            host=self.name,
            writes=writes,
            copies=copies,
            clean_rules=tuple(clean_rules),
            checks=(
                Check(
                    label="Antigravity 插件校验",
                    run=lambda: validator(plugin_dir),
                ),
            ),
            notices=tuple(notices),
            warnings=tuple(warnings),
            tips=(
                f"{bold('验证:')}  agy agents",
                f"{bold('插件:')}  agy plugin list",
            ),
            written_summary=(f"Antigravity 插件已写入: {plugin_dir}",),
        )
