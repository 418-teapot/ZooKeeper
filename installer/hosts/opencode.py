"""OpenCode host target projecting InstallSpec into OpenCode JSON files."""

from __future__ import annotations

import copy
import os
import shutil
from typing import Any

from installer.output import bold
from installer.plan import (
    CleanRule,
    InstallPlan,
    PlanError,
    PlanOutcome,
    format_json,
    json_file_check,
)
from installer.spec import InstallSpec, ProviderSpec, split_model_ref

_ANTHROPIC_NPM = "@ai-sdk/anthropic"
_OPENAI_NPM = ("@ai-sdk/openai", "@ai-sdk/openai-compatible")

_PERMISSION_KEY_DIALECT = {
    "subagent": "task",
    "ask": "question",
    "fetch": "webfetch",
}


def _translate_permission_keys(permission: dict[str, Any]) -> dict[str, Any]:
    return {
        _PERMISSION_KEY_DIALECT.get(key, key): value
        for key, value in permission.items()
    }


def _rewrite_builtin_ref(
    model: object,
    providers: dict[str, ProviderSpec],
    warnings: list[str],
) -> object:
    if not isinstance(model, str):
        return model
    parts = split_model_ref(model)
    if parts is None:
        return model
    provider, rest = parts
    prov_spec = providers.get(provider)
    if prov_spec is None or not prov_spec.builtin:
        return model
    if not prov_spec.opencode_id:
        warnings.append(
            f"builtin provider {provider} 缺少 opencode_id，"
            f"模型引用 {model} 保持原值"
        )
        return model
    return f"{prov_spec.opencode_id}/{rest}"


def _emit_provider(
    prov: ProviderSpec,
    warnings: list[str],
) -> dict[str, Any]:
    emitted = copy.deepcopy(prov.raw)
    npm_key = prov.npm.lower() if prov.npm else ""
    raw_models = emitted.get("models")
    if isinstance(raw_models, dict):
        for model_key, model_data in raw_models.items():
            if (
                not isinstance(model_data, dict)
                or "thinking" not in model_data
            ):
                continue
            model_data.pop("thinking")
            model_spec = prov.models.get(model_key)
            if model_spec is None or model_spec.thinking is None:
                continue
            if npm_key not in (_ANTHROPIC_NPM, *_OPENAI_NPM):
                warnings.append(
                    f"模型 {model_data.get('id', '')} 设了"
                    f" thinking='{model_spec.thinking}'，"
                    f"但 provider 的 npm ('{prov.npm or ''}') 不支持该翻译，跳过"
                )
                continue
            options = model_data.get("options")
            if not isinstance(options, dict):
                options = {}
            if npm_key == _ANTHROPIC_NPM:
                options["effort"] = model_spec.thinking
            else:
                options["reasoning_effort"] = model_spec.thinking
            model_data["options"] = options
    return emitted


def _missing_env_error(var_name: str) -> str:
    return (
        f"变量 {var_name} 未在 .env 中设置！"
        f'请在 .env 文件中添加 {var_name}="..."（参考 .env.example）'
    )


class OpenCodeTarget:
    """HostTarget implementation for OpenCode."""

    name = "opencode"
    binary = "opencode"

    def detect(self) -> bool:
        """Return whether ``opencode`` is available on ``PATH``."""
        return shutil.which(self.binary) is not None

    def plan(self, spec: InstallSpec) -> PlanOutcome:
        """Build the declarative OpenCode file plan from *spec*."""
        warnings: list[str] = []
        notices: list[str] = []

        plugin_abs = os.path.join(spec.project_dir, "src", "opencode.ts")
        if os.path.exists(plugin_abs):
            notices.append("OpenCode 扩展: src/opencode.ts")
        else:
            warnings.append(f"插件文件不存在 → {plugin_abs}")

        config: dict[str, Any] = {}
        if spec.schema is not None:
            config["$schema"] = spec.schema
        config["plugin"] = [f"file://{plugin_abs}"]

        emitted_providers = {
            name: _emit_provider(prov, warnings)
            for name, prov in spec.providers.items()
            if not prov.builtin
        }
        if emitted_providers:
            config["provider"] = emitted_providers

        profile_agents = set(spec.profile.agents)
        emitted_agents: dict[str, dict[str, Any]] = {}
        for name, agent in spec.agents.items():
            if name not in profile_agents and not agent.disable:
                continue
            if agent.model_missing_vars:
                return PlanError(
                    host=self.name,
                    reason=_missing_env_error(agent.model_missing_vars[0]),
                    warnings=tuple(warnings),
                )
            data = copy.deepcopy(agent.raw)
            if agent.model_resolved is not None:
                data["model"] = agent.model_resolved
            if isinstance(data.get("permission"), dict):
                data["permission"] = _translate_permission_keys(
                    data["permission"]
                )

            # Match per-agent variants in config-space before builtin rewrite.
            if isinstance(data.get("model"), str):
                subtable = spec.variants.agent_variants.get(name, {})
                variant = subtable.get(data["model"])
                if variant:
                    data["variant"] = variant
                data["model"] = _rewrite_builtin_ref(
                    data["model"], spec.providers, warnings
                )
            emitted_agents[name] = data

        if emitted_agents:
            config["agent"] = emitted_agents

        if spec.defaults is not None:
            if spec.defaults.missing_vars:
                return PlanError(
                    host=self.name,
                    reason=_missing_env_error(spec.defaults.missing_vars[0]),
                    warnings=tuple(warnings),
                )
            for key, value in spec.defaults.raw_resolved.items():
                if key in ("model", "small_model"):
                    config[key] = _rewrite_builtin_ref(
                        value, spec.providers, warnings
                    )
                else:
                    config[key] = copy.deepcopy(value)

        if spec.mcps:
            config["mcp"] = copy.deepcopy(spec.mcps)

        opencode_dir = os.path.join(spec.home_dir, ".config", "opencode")
        opencode_json = os.path.join(opencode_dir, "opencode.json")
        tui_jsonc = os.path.join(opencode_dir, "tui.jsonc")
        tui_entry = "file://" + os.path.join(
            spec.project_dir,
            "src",
            "adapters",
            "opencode",
            "tui",
            "index.tsx",
        )
        notices.append("TUI 扩展: src/adapters/opencode/tui/index.tsx")

        writes: dict[str, str] = {
            opencode_json: format_json(config),
            tui_jsonc: format_json({"plugin": [tui_entry]}),
        }
        checks = [
            json_file_check(opencode_json, "opencode.json"),
            json_file_check(tui_jsonc, "tui.jsonc"),
        ]
        summary = [
            f"配置已写入: {opencode_json}",
            f"TUI 配置已写入: {tui_jsonc}",
        ]

        state_dir = os.path.join(spec.home_dir, ".local", "state", "opencode")
        if spec.variants.global_variants:
            rewritten = {
                str(_rewrite_builtin_ref(key, spec.providers, warnings)): val
                for key, val in spec.variants.global_variants.items()
            }
            model_json = os.path.join(state_dir, "model.json")
            writes[model_json] = format_json(
                {"recent": [], "favorite": [], "variant": rewritten}
            )
            checks.append(json_file_check(model_json, "model.json"))
            summary.append(f"模型 variants 已写入: {model_json}")

        return InstallPlan(
            host=self.name,
            writes=writes,
            clean_rules=(
                CleanRule(directory=state_dir, suffix=None, backup=False),
            ),
            checks=tuple(checks),
            notices=tuple(notices),
            warnings=tuple(warnings),
            tips=(
                f"{bold('查看:')}  opencode config --path",
                f"{bold('验证:')}  opencode config --json",
                f"{bold('状态:')}  状态缓存已清理，需重启 opencode",
            ),
            written_summary=tuple(summary),
        )
