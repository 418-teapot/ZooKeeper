"""Pi host target projecting InstallSpec into ~/.pi/agent JSON files."""

from __future__ import annotations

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
    InstallSpec,
    ProviderSpec,
    split_model_ref,
)

_PI_RESERVED_KEYS = ("extensions", "defaultProvider", "defaultModel")


def _npm_to_api_type(npm: str) -> str | None:
    lower = npm.lower()
    if "anthropic" in lower:
        return "anthropic-messages"
    if "openai" in lower:
        return "openai-completions"
    return None


def _convert_provider(
    prov: ProviderSpec,
    warnings: list[str],
) -> dict[str, Any] | None:
    if prov.builtin:
        return None
    if prov.npm is None:
        warnings.append(f"provider.{prov.name} 缺少 npm 字段，跳过")
        return None
    api_type = _npm_to_api_type(prov.npm)
    if api_type is None:
        warnings.append(
            f"provider.{prov.name} 的 npm 类型无法识别 ('{prov.npm}')，跳过"
        )
        return None

    base_url = prov.options.get("baseURL")
    if not isinstance(base_url, str) or not base_url:
        warnings.append(f"provider.{prov.name} 的 baseURL 缺失或无效，跳过")
        return None
    api_key = prov.options.get("apiKey")
    if not isinstance(api_key, str) or not api_key:
        warnings.append(f"provider.{prov.name} 的 apiKey 缺失或无效，跳过")
        return None

    if api_type == "anthropic-messages":
        base_url = base_url.rstrip("/")
        if base_url.endswith("/v1"):
            base_url = base_url[:-3]

    headers = prov.options.get("headers")
    headers_map = headers if isinstance(headers, dict) else {}

    models_list: list[dict[str, Any]] = []
    for model in prov.models.values():
        entry: dict[str, Any] = {
            "id": model.registry_id if model.registry_id else model.key,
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
        if model.thinking is not None:
            entry["compat"] = {"forceAdaptiveThinking": True}
        models_list.append(entry)

    return {
        "baseUrl": base_url,
        "api": api_type,
        "apiKey": api_key,
        "headers": headers_map,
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


def _build_settings(
    spec: InstallSpec,
    pi_provider_names: set[str],
    warnings: list[str],
) -> dict[str, Any]:
    extension_path = os.path.join(spec.project_dir, "src", "pi.ts")
    settings: dict[str, Any] = {"extensions": [extension_path]}

    if isinstance(spec.pi_section, dict):
        for reserved in _PI_RESERVED_KEYS:
            if reserved in spec.pi_section:
                warnings.append(f"pi.{reserved} 由安装器管理，配置值被忽略")
        settings.update(
            {
                key: value
                for key, value in spec.pi_section.items()
                if key not in _PI_RESERVED_KEYS
            }
        )
    elif spec.pi_section is not None:
        warnings.append(f"pi 节值 {spec.pi_section!r} 无效（需为表），跳过")

    resolved = spec.defaults.model_resolved if spec.defaults else None
    if resolved is None:
        warnings.append(
            "defaults.model 缺失、不是字符串、解析后为空"
            "或引用的环境变量未设置，跳过 defaultProvider/defaultModel"
        )
        return settings

    parts = split_model_ref(resolved)
    if parts is None:
        warnings.append(
            f"defaults.model 值 '{resolved}' 无效"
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

    if prov_spec is not None and prov_spec.builtin:
        if not prov_spec.pi_id:
            warnings.append(
                f"默认模型 provider '{provider}' 是内置 provider"
                "但缺少 pi_id 字段，跳过 defaultProvider/defaultModel"
            )
            return settings
        provider = prov_spec.pi_id
    elif provider not in pi_provider_names:
        warnings.append(
            f"默认模型 provider '{provider}' 不在本次生成的 pi providers 中"
            "（可能因凭据缺失被跳过），仍写入 defaultProvider/defaultModel"
        )

    settings["defaultProvider"] = provider
    settings["defaultModel"] = model_id
    return settings


def _build_agents(
    spec: InstallSpec,
    warnings: list[str],
) -> dict[str, dict[str, str]]:
    resolved_agents: dict[str, dict[str, str]] = {}
    for agent in spec.agents.values():
        if agent.model_raw is None:
            continue
        if agent.model_resolved is None:
            warnings.append(
                f"agent.{agent.name} 的 model 缺失或解析后为空，跳过"
            )
            continue
        parts = split_model_ref(agent.model_resolved)
        if parts is None:
            warnings.append(
                f"agent.{agent.name} 的 model 值 '{agent.model_resolved}' 无效"
                "（空或缺少 '/' 分隔），跳过"
            )
            continue
        provider, model_key = parts
        prov_spec = spec.providers.get(provider)
        if prov_spec is None:
            warnings.append(
                f"agent.{agent.name} 的 provider '{provider}' 不在 [provider] 中"
                f"（来自 model 值 '{agent.model_resolved}'），跳过"
            )
            continue
        if not prov_spec.models:
            warnings.append(
                f"agent.{agent.name} 的 provider '{provider}' 没有 models 表"
                f"（来自 model 值 '{agent.model_resolved}'），跳过"
            )
            continue
        model_spec = prov_spec.models.get(model_key)
        if model_spec is None:
            warnings.append(
                f"agent.{agent.name} 的模型 key '{model_key}' 不在 provider"
                f" '{provider}' 的 models 下（来自 model 值"
                f" '{agent.model_resolved}'），跳过"
            )
            continue
        if model_spec.registry_id is None:
            warnings.append(
                f"agent.{agent.name} 的模型 '{provider}/{model_key}'"
                " id 字段不是字符串，跳过"
            )
            continue

        resolved_provider = provider
        if prov_spec.builtin:
            if not prov_spec.pi_id:
                warnings.append(
                    f"agent.{agent.name} 的 provider '{provider}' 是内置"
                    " provider 但缺少 pi_id 字段，跳过"
                )
                continue
            resolved_provider = prov_spec.pi_id

        resolved_agents[agent.name] = {
            "provider": resolved_provider,
            "model": model_spec.registry_id,
        }
    return resolved_agents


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
        pi_agents = _build_agents(spec, warnings)

        pi_dir = os.path.join(spec.home_dir, ".pi", "agent")
        settings_path = os.path.join(pi_dir, "settings.json")
        models_path = os.path.join(pi_dir, "models.json")
        agents_path = os.path.join(pi_dir, "agents.json")

        writes = {
            settings_path: format_json(pi_settings),
            models_path: format_json({"providers": pi_providers}),
            agents_path: format_json({"agents": pi_agents}),
        }
        return InstallPlan(
            host=self.name,
            writes=writes,
            checks=(
                json_file_check(settings_path, "settings.json"),
                json_file_check(models_path, "models.json"),
                json_file_check(agents_path, "agents.json"),
            ),
            notices=("Pi 扩展: src/pi.ts",),
            warnings=tuple(warnings),
            tips=(f"{bold('验证:')}  pi --list-models",),
            written_summary=(
                f"配置已写入: {settings_path}, {models_path}, {agents_path}",
            ),
        )
