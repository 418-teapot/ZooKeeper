"""Pi host target projecting InstallSpec into ~/.pi/agent JSON files."""

from __future__ import annotations

import copy
import os
import shutil
from typing import Any

from installer.output import bold
from installer.plan import (
    InstallPlan,
    PlanOutcome,
    format_json,
    json_file_check,
)
from installer.spec import (
    AgentSpec,
    InstallSpec,
    ProviderSpec,
    resolve_model_target,
    split_model_ref,
)

_PI_RESERVED_KEYS = ("extensions", "defaultProvider", "defaultModel")

_PROTOCOL_TO_API = {
    "anthropic": "anthropic-messages",
    "openai-compatible": "openai-completions",
    "openai-responses": "openai-responses",
}


def _convert_provider(
    prov: ProviderSpec,
    warnings: list[str],
) -> dict[str, Any] | None:
    if prov.kind == "builtin":
        return None
    if prov.protocol is None:
        warnings.append(f"providers.{prov.name} 缺少 protocol 字段，跳过")
        return None
    api_type = _PROTOCOL_TO_API.get(prov.protocol)
    if api_type is None:
        warnings.append(
            f"providers.{prov.name} 的 protocol 类型无法识别"
            f" ('{prov.protocol}')，跳过"
        )
        return None

    base_url = prov.base_url
    if not isinstance(base_url, str) or not base_url:
        warnings.append(f"providers.{prov.name} 的 base_url 缺失或无效，跳过")
        return None
    api_key = prov.api_key
    if not isinstance(api_key, str) or not api_key:
        warnings.append(f"providers.{prov.name} 的 api_key 缺失或无效，跳过")
        return None

    if api_type == "anthropic-messages":
        base_url = base_url.rstrip("/")
        if base_url.endswith("/v1"):
            base_url = base_url[:-3]

    if prov.body:
        warnings.append(
            f"providers.{prov.name} 设置了自定义 body，pi 宿主不支持该字段，已忽略"
        )

    models_list: list[dict[str, Any]] = []
    for model in prov.models.values():
        if model.registry_id is None:
            continue
        if model.body:
            warnings.append(
                f"providers.{prov.name}.models.{model.key}"
                " 设置了自定义 body，pi 宿主不支持该字段，已忽略"
            )
        entry: dict[str, Any] = {
            "id": model.registry_id,
            "name": model.name,
        }
        if model.reasoning:
            entry["reasoning"] = True
        if model.context_limit is not None:
            entry["contextWindow"] = model.context_limit
        if model.output_limit is not None:
            entry["maxTokens"] = model.output_limit
        if model.cost is not None:
            entry["cost"] = {
                "input": model.cost.input,
                "output": model.cost.output,
                "cacheRead": model.cost.cache_read,
                "cacheWrite": model.cost.cache_write,
            }
        if model.headers:
            entry["headers"] = copy.deepcopy(model.headers)
        if model.thinking is not None:
            entry["compat"] = {"forceAdaptiveThinking": True}
        models_list.append(entry)

    return {
        "baseUrl": base_url,
        "api": api_type,
        "apiKey": api_key,
        "headers": copy.deepcopy(prov.headers),
        "models": models_list,
    }


def _build_models(
    spec: InstallSpec,
    warnings: list[str],
) -> dict[str, dict[str, Any]]:
    pi_providers: dict[str, dict[str, Any]] = {}
    for prov in spec.providers.values():
        converted = _convert_provider(prov, warnings)
        if converted is not None:
            pi_providers[prov.name] = converted
    if not pi_providers:
        warnings.append("未找到可用的 provider 配置")
    return pi_providers


def _translate_retry(raw_retry: dict[str, Any]) -> dict[str, Any]:
    translated: dict[str, Any] = {}
    for key, value in raw_retry.items():
        if key == "max_retries":
            translated["maxRetries"] = value
        else:
            translated[key] = copy.deepcopy(value)
    return translated


def _find_default_primary_agent(spec: InstallSpec) -> AgentSpec | None:
    for agent_name in spec.profile.agents:
        agent = spec.agents.get(agent_name)
        if agent is not None and agent.mode == "primary":
            return agent
    return None


def _build_settings(
    spec: InstallSpec,
    pi_provider_names: set[str],
    warnings: list[str],
) -> dict[str, Any]:
    extension_path = os.path.join(spec.project_dir, "src", "pi.ts")
    settings: dict[str, Any] = {"extensions": [extension_path]}

    pi_host = spec.hosts.pi
    if pi_host.invalid_section is not None:
        warnings.append(
            f"hosts.pi 节值 {pi_host.invalid_section!r} 无效（需为表），跳过"
        )
    elif pi_host.configured:
        for reserved in _PI_RESERVED_KEYS:
            if reserved in pi_host.extra:
                warnings.append(
                    f"hosts.pi.{reserved} 由安装器管理，配置值被忽略"
                )
        if pi_host.default_thinking_level is not None:
            settings["defaultThinkingLevel"] = pi_host.default_thinking_level
        if pi_host.retry is not None:
            settings["retry"] = _translate_retry(pi_host.retry)
        for key, value in pi_host.extra.items():
            if key not in _PI_RESERVED_KEYS:
                settings[key] = copy.deepcopy(value)

    primary_agent = _find_default_primary_agent(spec)
    if primary_agent is None:
        warnings.append(
            "当前激活 profile 缺少 mode = 'primary' 的默认主代理，"
            "跳过 defaultProvider/defaultModel"
        )
        return settings

    resolved, _missing, _thinking, unknown_tier = resolve_model_target(
        model_raw=primary_agent.model_raw,
        model_resolved=primary_agent.model_resolved,
        model_missing_vars=primary_agent.model_missing_vars,
        thinking=primary_agent.thinking,
        tier_name=primary_agent.tier,
        tiers=spec.tiers,
    )
    if unknown_tier is not None:
        warnings.append(
            f"默认主代理 agents.{primary_agent.name} 的 tier '{unknown_tier}'"
            " 未在 [tiers] 中定义，跳过 defaultProvider/defaultModel"
        )
        return settings
    if resolved is None:
        warnings.append(
            f"默认主代理 agents.{primary_agent.name} 的模型缺失、"
            "解析后为空或引用的环境变量未设置，跳过 defaultProvider/defaultModel"
        )
        return settings

    parts = split_model_ref(resolved)
    if parts is None:
        warnings.append(
            f"默认主代理 agents.{primary_agent.name} 的模型值 '{resolved}' 无效"
            "（空或缺少 '/' 分隔），跳过 defaultProvider/defaultModel"
        )
        return settings

    provider, model_key = parts
    model_id = model_key
    prov_spec = spec.providers.get(provider)
    if prov_spec is not None:
        model_spec = prov_spec.models.get(model_key)
        if model_spec is None:
            warnings.append(
                f"默认模型 key '{model_key}' 不在 provider '{provider}'"
                " 的 models 下，跳过 defaultProvider/defaultModel"
            )
            return settings
        if model_spec.registry_id is None:
            warnings.append(
                f"默认模型 '{provider}/{model_key}' 的 id 字段不是字符串"
                "，跳过 defaultProvider/defaultModel"
            )
            return settings
        model_id = model_spec.registry_id

    if provider in pi_host.provider_aliases:
        provider = pi_host.provider_aliases[provider]
    elif prov_spec is not None and prov_spec.kind == "builtin":
        warnings.append(
            f"默认模型 provider '{provider}' 是内置 provider"
            " 但缺少 hosts.pi.provider_aliases 映射，"
            "跳过 defaultProvider/defaultModel"
        )
        return settings
    elif provider not in pi_provider_names:
        warnings.append(
            f"默认模型 provider '{provider}' 不在本次生成的 pi providers 中"
            "（可能因凭据缺失被跳过），仍写入 defaultProvider/defaultModel"
        )

    settings["defaultProvider"] = provider
    settings["defaultModel"] = model_id
    return settings


class PiTarget:
    """HostTarget implementation for pi."""

    name = "pi"
    binary = "pi"

    def detect(self) -> bool:
        """Return whether ``pi`` is available on ``PATH``."""
        return shutil.which(self.binary) is not None

    def plan(self, spec: InstallSpec) -> PlanOutcome:
        """Build the declarative pi file plan from *spec*."""
        warnings: list[str] = []
        pi_providers = _build_models(spec, warnings)
        pi_settings = _build_settings(spec, set(pi_providers), warnings)

        pi_dir = os.path.join(spec.home_dir, ".pi", "agent")
        settings_path = os.path.join(pi_dir, "settings.json")
        models_path = os.path.join(pi_dir, "models.json")

        writes = {
            settings_path: format_json(pi_settings),
            models_path: format_json({"providers": pi_providers}),
        }
        return InstallPlan(
            host=self.name,
            writes=writes,
            checks=(
                json_file_check(settings_path, "settings.json"),
                json_file_check(models_path, "models.json"),
            ),
            notices=("Pi 扩展: src/pi.ts",),
            warnings=tuple(warnings),
            tips=(f"{bold('验证:')}  pi --list-models",),
            written_summary=(f"配置已写入: {settings_path}, {models_path}",),
        )
