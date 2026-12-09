"""Typed installation specification parsed once from config.toml and .env."""

from __future__ import annotations

import copy
import os
from dataclasses import dataclass
from typing import Any

from installer.envfile import (
    extract_env_var,
    gather_env_vars,
    parse_env_file,
    parse_toml,
    resolve_env_deep,
    resolve_string_env,
)

THINKING_LEVELS = ("high", "max", "none")
_THINKING_ON = frozenset({"high", "max"})
_MODE_CATEGORIES = ("agents", "skills", "hooks", "tools", "commands")


@dataclass(frozen=True)
class ModelCost:
    """Validated per-million-token pricing for one model."""

    input: int | float
    output: int | float
    cache_read: int | float
    cache_write: int | float


@dataclass(frozen=True)
class ModelSpec:
    """Parsed declaration of one model inside ``[provider.<p>.models.<k>]``."""

    key: str
    registry_id: str | None
    name: str
    reasoning: bool
    thinking: str | None
    cost: ModelCost | None
    context_limit: int | None
    output_limit: int | None
    raw: dict[str, Any]


@dataclass(frozen=True)
class ProviderSpec:
    """Parsed ``[provider.<name>]`` entry after credential filtering."""

    name: str
    builtin: bool
    npm: str | None
    pi_id: str | None
    opencode_id: str | None
    options: dict[str, Any]
    models: dict[str, ModelSpec]
    raw: dict[str, Any]


@dataclass(frozen=True)
class AgentSpec:
    """Parsed ``[agent.<name>]`` entry with both raw env tier and resolved id."""

    name: str
    mode: str | None
    disable: bool
    model_raw: str | None
    model_env_var: str | None
    model_resolved: str | None
    model_missing_vars: tuple[str, ...]
    permission: dict[str, Any]
    raw: dict[str, Any]


@dataclass(frozen=True)
class DefaultsSpec:
    """Parsed ``[defaults]`` table with resolved values and missing env vars."""

    model_raw: object
    model_resolved: str | None
    model_missing_vars: tuple[str, ...]
    raw_resolved: dict[str, Any]
    missing_vars: tuple[str, ...]


@dataclass(frozen=True)
class ModeProfile:
    """Validated active ``[zoo.mode.<name>]`` selection profile."""

    name: str
    agents: tuple[str, ...]
    skills: tuple[str, ...]
    hooks: tuple[str, ...]
    tools: tuple[str, ...]
    commands: tuple[str, ...]


@dataclass(frozen=True)
class VariantsSpec:
    """Validated ``[zoo.variants]`` global and per-agent variant maps."""

    global_variants: dict[str, str]
    agent_variants: dict[str, dict[str, str]]


@dataclass(frozen=True)
class InstallSpec:
    """Immutable host-agnostic installation specification.

    Every shared parsing, filtering, and validation rule executes once when
    constructing this object; host targets project it into host-specific
    ``InstallPlan`` files without re-parsing raw TOML or ``.env``.
    """

    project_dir: str
    home_dir: str
    schema: str | None
    providers: dict[str, ProviderSpec]
    mcps: dict[str, dict[str, Any]]
    agents: dict[str, AgentSpec]
    defaults: DefaultsSpec | None
    profile: ModeProfile
    variants: VariantsSpec
    pi_section: object
    antigravity_model_tiers: object
    zoo_section: object


@dataclass(frozen=True)
class SpecLoadResult:
    """Outcome of loading ``config.toml`` + ``.env`` into an ``InstallSpec``."""

    spec: InstallSpec | None
    env_count: int
    warnings: tuple[str, ...]
    error: str | None


def split_model_ref(model: str) -> tuple[str, str] | None:
    """Split a ``Provider/model`` reference on the first ``/``.

    Args:
        model: Resolved model reference string.

    Returns:
        ``(provider, model_key)`` with both halves stripped and non-empty, or
        ``None`` when invalid.
    """
    if not model or "/" not in model:
        return None
    provider, _, model_key = model.partition("/")
    provider = provider.strip()
    model_key = model_key.strip()
    if not provider or not model_key:
        return None
    return provider, model_key


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _parse_model(
    prov_name: str,
    model_key: str,
    model_data: dict[str, Any],
    warnings: list[str],
) -> ModelSpec:
    raw_id = model_data.get("id", model_key)
    registry_id = raw_id if isinstance(raw_id, str) and raw_id else None

    raw_name = model_data.get("name", model_key)
    name = raw_name if isinstance(raw_name, str) and raw_name else model_key

    thinking: str | None = None
    if "thinking" in model_data:
        raw_thinking = model_data["thinking"]
        label = f"provider.{prov_name}.models.{model_key}"
        if not isinstance(raw_thinking, str):
            warnings.append(
                f"{label} 的 thinking 必须为字符串"
                f"（{'/'.join(THINKING_LEVELS)}），已忽略"
            )
        elif raw_thinking not in THINKING_LEVELS:
            warnings.append(
                f"{label} 的 thinking 取值无效: {raw_thinking}"
                f"（可选 {'/'.join(THINKING_LEVELS)}），已忽略"
            )
        elif raw_thinking in _THINKING_ON:
            thinking = raw_thinking

    cost_spec: ModelCost | None = None
    raw_cost = model_data.get("cost")
    if raw_cost is not None and not isinstance(raw_cost, dict):
        warnings.append(
            f"provider.{prov_name} 的模型 {model_key} 的 cost 需为表，跳过 cost"
        )
    elif isinstance(raw_cost, dict):
        fields = {
            "input": raw_cost.get("input"),
            "output": raw_cost.get("output"),
            "cache_read": raw_cost.get("cache_read"),
            "cache_write": raw_cost.get("cache_write"),
        }
        invalid = [k for k, v in fields.items() if not _is_number(v)]
        if invalid:
            warnings.append(
                f"provider.{prov_name} 的模型 {model_key} 的 cost 字段 "
                f"{'、'.join(invalid)} 缺失或不是数字，跳过 cost"
            )
        else:
            cost_spec = ModelCost(
                input=fields["input"],
                output=fields["output"],
                cache_read=fields["cache_read"],
                cache_write=fields["cache_write"],
            )

    raw_limit = model_data.get("limit")
    context_limit: int | None = None
    output_limit: int | None = None
    if isinstance(raw_limit, dict):
        if isinstance(raw_limit.get("context"), int):
            context_limit = raw_limit["context"]
        if isinstance(raw_limit.get("output"), int):
            output_limit = raw_limit["output"]

    return ModelSpec(
        key=model_key,
        registry_id=registry_id,
        name=name,
        reasoning=model_data.get("reasoning") is True,
        thinking=thinking,
        cost=cost_spec,
        context_limit=context_limit,
        output_limit=output_limit,
        raw=copy.deepcopy(model_data),
    )


def _parse_providers(
    toml_data: dict[str, Any],
    env: dict[str, str],
    warnings: list[str],
) -> dict[str, ProviderSpec]:
    raw_providers = toml_data.get("provider")
    if not isinstance(raw_providers, dict):
        return {}

    providers: dict[str, ProviderSpec] = {}
    for prov_name, entry in raw_providers.items():
        if not isinstance(entry, dict):
            continue

        raw_options = entry.get("options")
        if isinstance(raw_options, dict):
            missing = sorted(
                var for var in gather_env_vars(raw_options) if var not in env
            )
            if missing:
                warnings.append(
                    f"provider {prov_name} 的环境变量未配置"
                    f"（{', '.join(missing)}），跳过"
                )
                continue

        resolved_entry, _ = resolve_env_deep(entry, env)
        options = (
            resolved_entry["options"]
            if isinstance(resolved_entry.get("options"), dict)
            else {}
        )
        models: dict[str, ModelSpec] = {}
        raw_models = resolved_entry.get("models")
        if isinstance(raw_models, dict):
            for model_key, model_data in raw_models.items():
                if isinstance(model_data, dict):
                    models[model_key] = _parse_model(
                        prov_name, model_key, model_data, warnings
                    )

        npm_raw = resolved_entry.get("npm")
        pi_id_raw = resolved_entry.get("pi_id")
        oc_id_raw = resolved_entry.get("opencode_id")
        providers[prov_name] = ProviderSpec(
            name=prov_name,
            builtin=resolved_entry.get("builtin") is True,
            npm=npm_raw if isinstance(npm_raw, str) else None,
            pi_id=pi_id_raw if isinstance(pi_id_raw, str) else None,
            opencode_id=oc_id_raw if isinstance(oc_id_raw, str) else None,
            options=options,
            models=models,
            raw=resolved_entry,
        )
    return providers


def _parse_mcps(
    toml_data: dict[str, Any],
    env: dict[str, str],
    warnings: list[str],
) -> dict[str, dict[str, Any]]:
    raw_mcps = toml_data.get("mcp")
    if not isinstance(raw_mcps, dict):
        return {}

    mcps: dict[str, dict[str, Any]] = {}
    for name, entry in raw_mcps.items():
        if not isinstance(entry, dict):
            continue
        missing = sorted(
            var for var in gather_env_vars(entry) if var not in env
        )
        if missing:
            warnings.append(
                f"MCP 服务器 {name} 的环境变量未配置"
                f"（{', '.join(missing)}），跳过"
            )
            continue
        resolved, _ = resolve_env_deep(entry, env)
        mcps[name] = resolved
    return mcps


def _parse_agents(
    toml_data: dict[str, Any],
    env: dict[str, str],
) -> dict[str, AgentSpec]:
    raw_agents = toml_data.get("agent")
    if not isinstance(raw_agents, dict):
        return {}

    agents: dict[str, AgentSpec] = {}
    for name, entry in raw_agents.items():
        if not isinstance(entry, dict):
            continue
        raw_model = entry.get("model")
        model_raw = raw_model if isinstance(raw_model, str) else None
        model_env_var = extract_env_var(model_raw)
        model_resolved, missing = resolve_string_env(model_raw, env)
        if model_resolved is not None and not model_resolved.strip():
            model_resolved = None

        raw_mode = entry.get("mode")
        mode = raw_mode if isinstance(raw_mode, str) else None
        raw_perm = entry.get("permission")
        permission = (
            copy.deepcopy(raw_perm) if isinstance(raw_perm, dict) else {}
        )
        agents[name] = AgentSpec(
            name=name,
            mode=mode,
            disable=entry.get("disable") is True,
            model_raw=model_raw,
            model_env_var=model_env_var,
            model_resolved=model_resolved,
            model_missing_vars=missing,
            permission=permission,
            raw=copy.deepcopy(entry),
        )
    return agents


def _parse_defaults(
    toml_data: dict[str, Any],
    env: dict[str, str],
) -> DefaultsSpec | None:
    raw_defaults = toml_data.get("defaults")
    if not isinstance(raw_defaults, dict):
        return None
    model_raw = raw_defaults.get("model")
    model_resolved, model_missing = resolve_string_env(model_raw, env)
    if model_resolved is not None and not model_resolved.strip():
        model_resolved = None
    raw_resolved, missing_vars = resolve_env_deep(raw_defaults, env)
    return DefaultsSpec(
        model_raw=model_raw,
        model_resolved=model_resolved,
        model_missing_vars=model_missing,
        raw_resolved=raw_resolved,
        missing_vars=missing_vars,
    )


def _parse_mode_profile(
    toml_data: dict[str, Any],
    selected: str | None,
) -> tuple[ModeProfile | None, str | None]:
    zoo = toml_data.get("zoo")
    if not isinstance(zoo, dict):
        return None, "[zoo.mode.*] 未配置，无法确定安装模式"
    mode_table = zoo.get("mode")
    if not isinstance(mode_table, dict) or not mode_table:
        return None, "[zoo.mode.*] 未配置或为空，无法确定安装模式"

    if len(mode_table) > 1:
        if selected is None:
            choices = ", ".join(sorted(mode_table))
            return (
                None,
                f"[zoo.mode.*] 存在多个 profile（{choices}），请用 --mono/--poly 指定",
            )
        if selected not in mode_table:
            choices = ", ".join(sorted(mode_table))
            return (
                None,
                f"[zoo.mode.{selected}] 不存在（可用: {choices}）",
            )
        name = selected
    else:
        name = next(iter(mode_table))

    raw_profile = mode_table[name]
    if not isinstance(raw_profile, dict):
        return None, f"[zoo.mode.{name}] 不是子表"

    categories: dict[str, tuple[str, ...]] = {}
    for category in _MODE_CATEGORIES:
        values = raw_profile.get(category)
        if values is None:
            categories[category] = ()
            continue
        if not isinstance(values, list) or not all(
            isinstance(v, str) for v in values
        ):
            return (
                None,
                f"[zoo.mode.{name}] 的 {category} 必须是字符串数组",
            )
        categories[category] = tuple(values)

    return (
        ModeProfile(
            name=name,
            agents=categories["agents"],
            skills=categories["skills"],
            hooks=categories["hooks"],
            tools=categories["tools"],
            commands=categories["commands"],
        ),
        None,
    )


def _validate_variant_entry(
    key: object,
    variant_name: object,
    providers: dict[str, ProviderSpec],
    context_label: str,
    warnings: list[str],
) -> bool:
    parts = key.split("/") if isinstance(key, str) else []
    if len(parts) != 2 or not parts[0] or not parts[1]:
        warnings.append(
            f'{context_label} 键格式无效（应为 "Provider/model"）: {key}，跳过'
        )
        return False
    provider, model = parts
    prov_spec = providers.get(provider)
    if prov_spec is None:
        warnings.append(
            f"{context_label} 中 provider 不存在: {provider}（{key}），跳过"
        )
        return False
    if model not in prov_spec.models:
        warnings.append(
            f"{context_label} 中模型不存在: {model}（{key}），跳过"
        )
        return False
    if not isinstance(variant_name, str) or not variant_name:
        warnings.append(
            f"{context_label} 的 variant 名为空或非字符串（{key}），跳过"
        )
        return False
    return True


def _parse_variants(
    toml_data: dict[str, Any],
    providers: dict[str, ProviderSpec],
    agents: dict[str, AgentSpec],
    warnings: list[str],
) -> VariantsSpec:
    zoo = toml_data.get("zoo")
    if not isinstance(zoo, dict):
        return VariantsSpec(global_variants={}, agent_variants={})
    raw_variants = zoo.get("variants")
    if not isinstance(raw_variants, dict):
        return VariantsSpec(global_variants={}, agent_variants={})

    global_variants: dict[str, str] = {}
    agent_variants: dict[str, dict[str, str]] = {}

    for key, value in raw_variants.items():
        if isinstance(value, dict):
            if key not in agents:
                warnings.append(
                    f"zoo.variants.{key} 不是已声明的 agent，跳过整个子表"
                )
                continue
            valid_sub: dict[str, str] = {}
            for model_key, variant_name in value.items():
                if _validate_variant_entry(
                    model_key,
                    variant_name,
                    providers,
                    f"zoo.variants.{key}",
                    warnings,
                ):
                    valid_sub[model_key] = variant_name
            agent_variants[key] = valid_sub
            continue

        if not isinstance(value, str):
            warnings.append(
                f"zoo.variants 条目 {key} 的值既非字符串也非子表，跳过"
            )
            continue
        if _validate_variant_entry(
            key, value, providers, "zoo.variants", warnings
        ):
            global_variants[key] = value

    return VariantsSpec(
        global_variants=global_variants,
        agent_variants=agent_variants,
    )


def build_spec(
    toml_data: dict[str, Any],
    env: dict[str, str],
    *,
    project_dir: str,
    home_dir: str,
    selected_mode: str | None = None,
) -> tuple[InstallSpec | None, tuple[str, ...], str | None]:
    """Build a typed ``InstallSpec`` from already-parsed TOML and env dicts.

    Args:
        toml_data: Dictionary parsed from ``config.toml``.
        env: Dictionary parsed from ``.env``.
        project_dir: Absolute path to the ZooKeeper repository root.
        home_dir: Absolute path to the target user home directory.
        selected_mode: Requested profile name (e.g. ``"poly"`` or ``"mono"``).

    Returns:
        ``(spec, warnings, error)``. ``spec`` is ``None`` if and only if
        ``error`` is non-None.
    """
    warnings: list[str] = []
    profile, profile_err = _parse_mode_profile(toml_data, selected_mode)
    if profile is None:
        return None, tuple(warnings), profile_err

    providers = _parse_providers(toml_data, env, warnings)
    mcps = _parse_mcps(toml_data, env, warnings)
    agents = _parse_agents(toml_data, env)
    defaults = _parse_defaults(toml_data, env)
    variants = _parse_variants(toml_data, providers, agents, warnings)

    schema_raw = toml_data.get("$schema")
    schema = schema_raw if isinstance(schema_raw, str) else None

    agy_section = toml_data.get("antigravity")
    agy_tiers = (
        agy_section.get("model_tiers")
        if isinstance(agy_section, dict)
        else None
    )

    spec = InstallSpec(
        project_dir=os.path.abspath(project_dir),
        home_dir=os.path.abspath(home_dir),
        schema=schema,
        providers=providers,
        mcps=mcps,
        agents=agents,
        defaults=defaults,
        profile=profile,
        variants=variants,
        pi_section=toml_data.get("pi"),
        antigravity_model_tiers=agy_tiers,
        zoo_section=copy.deepcopy(toml_data.get("zoo")),
    )
    return spec, tuple(warnings), None


def load_spec(
    toml_path: str,
    env_path: str,
    *,
    project_dir: str,
    home_dir: str,
    selected_mode: str | None = None,
) -> SpecLoadResult:
    """Load ``.env`` and ``config.toml`` from disk into a ``SpecLoadResult``.

    Args:
        toml_path: Path to ``config.toml``.
        env_path: Path to ``.env`` (optional; missing file yields empty env).
        project_dir: Absolute path to the ZooKeeper repository root.
        home_dir: Absolute path to the target user home directory.
        selected_mode: Requested mode profile name.

    Returns:
        A ``SpecLoadResult`` carrying the spec, env count, warnings, or error.
    """
    env, env_warnings = parse_env_file(env_path)
    if not os.path.isfile(toml_path):
        return SpecLoadResult(
            spec=None,
            env_count=len(env),
            warnings=env_warnings,
            error=f"配置文件未找到: {toml_path}",
        )
    try:
        toml_data = parse_toml(toml_path)
    except Exception as exc:
        return SpecLoadResult(
            spec=None,
            env_count=len(env),
            warnings=env_warnings,
            error=f"无法解析 {toml_path}: {exc}",
        )

    spec, spec_warnings, spec_error = build_spec(
        toml_data,
        env,
        project_dir=project_dir,
        home_dir=home_dir,
        selected_mode=selected_mode,
    )
    return SpecLoadResult(
        spec=spec,
        env_count=len(env),
        warnings=(*env_warnings, *spec_warnings),
        error=spec_error,
    )
