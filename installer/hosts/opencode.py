"""OpenCode host target projecting InstallSpec into OpenCode 2 config."""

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
from installer.spec import (
    AgentPermissionsSpec,
    InstallSpec,
    McpSpec,
    ProviderSpec,
    resolve_model_target,
    split_model_ref,
)

_PROTOCOL_TO_PACKAGE = {
    "anthropic": "@opencode/ai/providers/anthropic",
    "openai-compatible": "@opencode/ai/providers/openai-compatible",
    "openai-responses": "@opencode/ai/providers/openai-compatible-responses",
}

_CANONICAL_TO_OPENCODE_ACTION = {
    "fetch": "webfetch",
    "ask": "question",
}


def _translate_permissions(
    permissions: AgentPermissionsSpec,
) -> list[dict[str, str]]:
    rules: list[dict[str, str]] = []
    for verb in permissions.deny:
        rules.append(
            {
                "action": _CANONICAL_TO_OPENCODE_ACTION.get(verb, verb),
                "resource": "*",
                "effect": "deny",
            }
        )
    if permissions.skills is not None:
        for pattern, effect in permissions.skills.items():
            rules.append(
                {
                    "action": "skill",
                    "resource": pattern,
                    "effect": effect,
                }
            )
    for rule in permissions.rules:
        rules.append(
            {
                "action": _CANONICAL_TO_OPENCODE_ACTION.get(
                    rule.action, rule.action
                ),
                "resource": rule.resource,
                "effect": rule.effect,
            }
        )
    return rules


def _rewrite_provider_ref(
    model: str,
    providers: dict[str, ProviderSpec],
    aliases: dict[str, str],
    warnings: list[str],
) -> str:
    parts = split_model_ref(model)
    if parts is None:
        return model
    provider, rest = parts
    if provider in aliases:
        return f"{aliases[provider]}/{rest}"
    prov_spec = providers.get(provider)
    if prov_spec is not None and prov_spec.kind == "builtin":
        warnings.append(
            f"builtin provider {provider} 缺少 hosts.opencode.provider_aliases"
            f" 映射，模型引用 {model} 保持原值"
        )
    return model


def _emit_provider(
    prov: ProviderSpec,
    warnings: list[str],
) -> dict[str, Any] | None:
    if not prov.protocol or prov.protocol not in _PROTOCOL_TO_PACKAGE:
        warnings.append(
            f"providers.{prov.name} 的 protocol 无效或缺失"
            f" ('{prov.protocol or ''}')，跳过"
        )
        return None

    out: dict[str, Any] = {"package": _PROTOCOL_TO_PACKAGE[prov.protocol]}
    settings: dict[str, Any] = {}
    if prov.base_url:
        settings["baseURL"] = prov.base_url
    if prov.api_key:
        settings["apiKey"] = prov.api_key
    if settings:
        out["settings"] = settings
    if prov.headers:
        out["headers"] = copy.deepcopy(prov.headers)
    if prov.body:
        out["body"] = copy.deepcopy(prov.body)

    models_out: dict[str, dict[str, Any]] = {}
    for model_key, model in prov.models.items():
        if model.registry_id is None:
            continue
        m_entry: dict[str, Any] = {"modelID": model.registry_id}
        if model.name:
            m_entry["name"] = model.name
        if "reasoning" in model.explicit_keys:
            if model.reasoning:
                m_entry["capabilities"] = {
                    "reasoning": {
                        "supported": True,
                        "effort": ["low", "medium", "high", "max"],
                    }
                }
            else:
                m_entry["capabilities"] = {"reasoning": {"supported": False}}
        if model.cost is not None:
            m_entry["cost"] = {
                "input": model.cost.input,
                "output": model.cost.output,
                "cache": {
                    "read": model.cost.cache_read,
                    "write": model.cost.cache_write,
                },
            }
        if model.context_limit is not None or model.output_limit is not None:
            limit: dict[str, int] = {}
            if model.context_limit is not None:
                limit["context"] = model.context_limit
            if model.output_limit is not None:
                limit["output"] = model.output_limit
            m_entry["limit"] = limit
        if model.headers:
            m_entry["headers"] = copy.deepcopy(model.headers)
        if model.body:
            m_entry["body"] = copy.deepcopy(model.body)
        if model.thinking is not None:
            thinking_key = (
                "effort" if prov.protocol == "anthropic" else "reasoningEffort"
            )
            m_entry["settings"] = {thinking_key: model.thinking}
        models_out[model_key] = m_entry
    out["models"] = models_out
    return out


def _emit_mcp(mcp: McpSpec) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if mcp.transport is not None:
        out["type"] = mcp.transport
    if mcp.url is not None:
        out["url"] = mcp.url
    if mcp.headers:
        out["headers"] = copy.deepcopy(mcp.headers)
    for key, value in mcp.raw.items():
        if key not in ("transport", "url", "headers"):
            out[key] = copy.deepcopy(value)
    return out


def _missing_env_error(var_name: str) -> str:
    return (
        f"变量 {var_name} 未在 .env 中设置！"
        f'请在 .env 文件中添加 {var_name}="..."（参考 .env.example）'
    )


def _resolve_model_ref(
    *,
    host_name: str,
    tier_label: str,
    model_raw: str | None,
    model_resolved: str | None,
    model_missing_vars: tuple[str, ...],
    thinking: str | None,
    tier_name: str | None,
    spec: InstallSpec,
    warnings: list[str],
) -> str | PlanError | None:
    resolved_model, missing_vars, target_thinking, unknown_tier = (
        resolve_model_target(
            model_raw=model_raw,
            model_resolved=model_resolved,
            model_missing_vars=model_missing_vars,
            thinking=thinking,
            tier_name=tier_name,
            tiers=spec.tiers,
        )
    )
    if missing_vars:
        return PlanError(
            host=host_name,
            reason=_missing_env_error(missing_vars[0]),
            warnings=tuple(warnings),
        )
    if unknown_tier is not None:
        return PlanError(
            host=host_name,
            reason=f"{tier_label} '{unknown_tier}' 未在 [tiers] 中定义",
            warnings=tuple(warnings),
        )
    if resolved_model is None:
        return None
    rewritten = _rewrite_provider_ref(
        resolved_model,
        spec.providers,
        spec.hosts.opencode.provider_aliases,
        warnings,
    )
    if target_thinking:
        return f"{rewritten}#{target_thinking}"
    return rewritten


class OpenCodeTarget:
    """HostTarget implementation for OpenCode 2."""

    name = "opencode"
    binary = "opencode"

    def detect(self) -> bool:
        """Return whether ``opencode`` is available on ``PATH``."""
        return shutil.which(self.binary) is not None

    def plan(self, spec: InstallSpec) -> PlanOutcome:
        """Build the declarative OpenCode 2 file plan from *spec*."""
        warnings: list[str] = []
        notices: list[str] = []

        if os.path.isdir(spec.project_dir):
            notices.append(f"OpenCode 插件目录: {spec.project_dir}")
        else:
            warnings.append(f"插件目录不存在 → {spec.project_dir}")

        oc_host = spec.hosts.opencode
        config: dict[str, Any] = {}
        if oc_host.schema:
            config["$schema"] = oc_host.schema
        config["plugins"] = [f"file://{spec.project_dir}"]

        emitted_providers: dict[str, dict[str, Any]] = {}
        for name, prov in spec.providers.items():
            if prov.kind == "builtin":
                continue
            emitted = _emit_provider(prov, warnings)
            if emitted is not None:
                emitted_providers[name] = emitted
        if emitted_providers:
            config["providers"] = emitted_providers

        profile_agents = set(spec.profile.agents)
        emitted_agents: dict[str, dict[str, Any]] = {}
        for name, agent in spec.agents.items():
            if name not in profile_agents:
                continue
            model_ref = _resolve_model_ref(
                host_name=self.name,
                tier_label=f"agents.{name} 引用的 tier",
                model_raw=agent.model_raw,
                model_resolved=agent.model_resolved,
                model_missing_vars=agent.model_missing_vars,
                thinking=agent.thinking,
                tier_name=agent.tier,
                spec=spec,
                warnings=warnings,
            )
            if isinstance(model_ref, PlanError):
                return model_ref

            data: dict[str, Any] = {}
            if agent.mode is not None:
                data["mode"] = agent.mode
            if model_ref is not None:
                data["model"] = model_ref
            if agent.color is not None:
                data["color"] = agent.color

            perm = _translate_permissions(agent.permissions)
            if perm:
                data["permissions"] = perm

            emitted_agents[name] = data

        for disabled_name in oc_host.disable_builtin_agents:
            emitted_agents[disabled_name] = {"disabled": True}

        if oc_host.title_tier:
            title_model = _resolve_model_ref(
                host_name=self.name,
                tier_label="hosts.opencode.title_tier",
                model_raw=None,
                model_resolved=None,
                model_missing_vars=(),
                thinking=None,
                tier_name=oc_host.title_tier,
                spec=spec,
                warnings=warnings,
            )
            if isinstance(title_model, PlanError):
                return title_model
            if title_model is not None:
                emitted_agents["title"] = {"model": title_model}

        if emitted_agents:
            config["agents"] = emitted_agents

        if spec.mcps:
            config["mcp"] = {
                "servers": {
                    name: _emit_mcp(mcp) for name, mcp in spec.mcps.items()
                }
            }

        opencode_dir = os.path.join(spec.home_dir, ".config", "opencode")
        opencode_json = os.path.join(opencode_dir, "opencode.json")
        state_dir = os.path.join(spec.home_dir, ".local", "state", "opencode")

        return InstallPlan(
            host=self.name,
            writes={opencode_json: format_json(config)},
            clean_rules=(
                CleanRule(directory=state_dir, suffix=None, backup=False),
            ),
            checks=(json_file_check(opencode_json, "opencode.json"),),
            notices=tuple(notices),
            warnings=tuple(warnings),
            tips=(
                f"{bold('查看:')}  opencode config --path",
                f"{bold('验证:')}  opencode config --json",
                f"{bold('状态:')}  状态缓存已清理，需重启 opencode",
            ),
            written_summary=(f"配置已写入: {opencode_json}",),
        )
