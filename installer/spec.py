"""Typed installation specification parsed once from config.toml and .env."""

from __future__ import annotations

import copy
import os
from dataclasses import dataclass
from typing import Any

from installer.envfile import (
    gather_env_vars,
    parse_env_file,
    parse_toml,
    resolve_env_deep,
    resolve_string_env,
)

THINKING_LEVELS = ("none", "low", "medium", "high", "max")
_THINKING_ON = frozenset({"low", "medium", "high", "max"})
PROVIDER_PROTOCOLS = ("anthropic", "openai-compatible", "openai-responses")
_MODE_CATEGORIES = ("agents", "skills", "hooks", "tools", "commands")
_VALID_RULE_EFFECTS = frozenset({"allow", "ask", "deny"})


@dataclass(frozen=True)
class ModelCost:
    """Validated per-million-token pricing for one model."""

    input: int | float
    output: int | float
    cache_read: int | float
    cache_write: int | float


@dataclass(frozen=True)
class ModelSpec:
    """Parsed declaration of one model inside ``[providers.<p>.models.<k>]``."""

    key: str
    registry_id: str | None
    name: str
    reasoning: bool
    thinking: str | None
    cost: ModelCost | None
    context_limit: int | None
    output_limit: int | None
    headers: dict[str, Any]
    body: dict[str, Any] | None
    explicit_keys: frozenset[str]


@dataclass(frozen=True)
class ProviderSpec:
    """Parsed ``[providers.<name>]`` entry after credential filtering."""

    name: str
    kind: str
    protocol: str | None
    base_url: str | None
    api_key: str | None
    headers: dict[str, Any]
    body: dict[str, Any] | None
    models: dict[str, ModelSpec]


@dataclass(frozen=True)
class TierSpec:
    """Parsed ``[tiers.<name>]`` entry."""

    name: str
    model_raw: str | None
    model_resolved: str | None
    thinking: str | None
    missing_vars: tuple[str, ...]


@dataclass(frozen=True)
class PermissionRule:
    """One scoped permission rule inside ``[agents.<name>.permissions.rules]``."""

    action: str
    resource: str
    effect: str


@dataclass(frozen=True)
class AgentPermissionsSpec:
    """Normalized three-layer permissions for one agent."""

    deny: tuple[str, ...]
    skills: dict[str, str] | None
    rules: tuple[PermissionRule, ...]


@dataclass(frozen=True)
class AgentSpec:
    """Parsed ``[agents.<name>]`` entry."""

    name: str
    mode: str | None
    tier: str | None
    model_raw: str | None
    model_resolved: str | None
    thinking: str | None
    model_missing_vars: tuple[str, ...]
    color: str | None
    permissions: AgentPermissionsSpec


@dataclass(frozen=True)
class ModeProfile:
    """Validated active ``[profiles.<name>]`` selection profile."""

    name: str
    agents: tuple[str, ...]
    skills: tuple[str, ...]
    hooks: tuple[str, ...]
    tools: tuple[str, ...]
    commands: tuple[str, ...]


@dataclass(frozen=True)
class McpSpec:
    """Parsed ``[mcp.<name>]`` entry."""

    name: str
    transport: str | None
    url: str | None
    headers: dict[str, Any]
    raw: dict[str, Any]


@dataclass(frozen=True)
class OpenCodeHostSpec:
    """Parsed ``[hosts.opencode]`` configuration."""

    schema: str | None
    disable_builtin_agents: tuple[str, ...]
    provider_aliases: dict[str, str]
    title_tier: str | None = None


@dataclass(frozen=True)
class PiHostSpec:
    """Parsed ``[hosts.pi]`` configuration."""

    configured: bool
    default_thinking_level: str | None
    retry: dict[str, Any] | None
    provider_aliases: dict[str, str]
    extra: dict[str, Any]
    invalid_section: object


@dataclass(frozen=True)
class AntigravityHostSpec:
    """Parsed ``[hosts.antigravity]`` configuration."""

    tier_map: object


@dataclass(frozen=True)
class HostsSpec:
    """Host-specific configurations under ``[hosts]``."""

    opencode: OpenCodeHostSpec
    pi: PiHostSpec
    antigravity: AntigravityHostSpec


@dataclass(frozen=True)
class InstallSpec:
    """Immutable host-agnostic installation specification.

    Every shared parsing, filtering, and validation rule executes once when
    constructing this object; host targets project it into host-specific
    ``InstallPlan`` files without re-parsing raw TOML or ``.env``.
    """

    project_dir: str
    home_dir: str
    providers: dict[str, ProviderSpec]
    tiers: dict[str, TierSpec]
    agents: dict[str, AgentSpec]
    profile: ModeProfile
    mcps: dict[str, McpSpec]
    runtime: dict[str, Any] | None
    hosts: HostsSpec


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


def resolve_model_target(
    *,
    model_raw: str | None,
    model_resolved: str | None,
    model_missing_vars: tuple[str, ...],
    thinking: str | None,
    tier_name: str | None,
    tiers: dict[str, TierSpec],
) -> tuple[str | None, tuple[str, ...], str | None, str | None]:
    """Resolve an explicit model override or a named ``[tiers]`` reference.

    Args:
        model_raw: Raw ``model`` string if directly configured.
        model_resolved: Env-expanded model reference string.
        model_missing_vars: Missing env vars referenced by *model_raw*.
        thinking: Explicit or shorthand thinking level from *model_raw*.
        tier_name: Tier key in ``[tiers]`` when no direct override is set.
        tiers: Parsed ``[tiers]`` mapping.

    Returns:
        ``(resolved_model, missing_vars, thinking, unknown_tier_name)``.
    """
    if model_raw is not None:
        return model_resolved, model_missing_vars, thinking, None
    if tier_name is not None:
        tier = tiers.get(tier_name)
        if tier is None:
            return None, (), None, tier_name
        return tier.model_resolved, tier.missing_vars, tier.thinking, None
    return None, (), None, None


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _validate_thinking(
    raw_thinking: object,
    label: str,
    warnings: list[str],
) -> str | None:
    if not isinstance(raw_thinking, str):
        warnings.append(
            f"{label} 的 thinking 必须为字符串"
            f"（{'/'.join(THINKING_LEVELS)}），已忽略"
        )
        return None
    if raw_thinking not in THINKING_LEVELS:
        warnings.append(
            f"{label} 的 thinking 取值无效: {raw_thinking}"
            f"（可选 {'/'.join(THINKING_LEVELS)}），已忽略"
        )
        return None
    return raw_thinking if raw_thinking in _THINKING_ON else None


def _parse_model_ref_entry(
    raw_entry: object,
    env: dict[str, str],
    label: str,
    warnings: list[str],
) -> tuple[str | None, str | None, str | None, tuple[str, ...]]:
    raw_model: object = None
    explicit_thinking: object = None
    has_explicit_thinking = False

    if isinstance(raw_entry, str):
        raw_model = raw_entry
    elif isinstance(raw_entry, dict):
        raw_model = raw_entry.get("model")
        if "thinking" in raw_entry:
            has_explicit_thinking = True
            explicit_thinking = raw_entry["thinking"]
    else:
        return None, None, None, ()

    model_raw = raw_model if isinstance(raw_model, str) else None
    resolved, missing = resolve_string_env(model_raw, env)
    if resolved is not None and not resolved.strip():
        resolved = None

    thinking: str | None = None
    if resolved is not None and "#" in resolved:
        model_part, _, effort_part = resolved.partition("#")
        resolved = model_part.strip() or None
        effort = effort_part.strip()
        if effort:
            thinking = _validate_thinking(effort, label, warnings)

    if has_explicit_thinking:
        thinking = _validate_thinking(explicit_thinking, label, warnings)

    return model_raw, resolved, thinking, missing


def _filter_str_headers(
    table: dict[str, Any],
    label: str,
    warnings: list[str],
) -> dict[str, str]:
    filtered: dict[str, str] = {}
    for key, val in table.items():
        if isinstance(val, str):
            filtered[key] = val
        else:
            warnings.append(f"{label}.{key} 的值需为字符串，已忽略")
    return filtered


def _parse_request_table(
    raw_val: object,
    env: dict[str, str],
    label: str,
    warnings: list[str],
    *,
    require_str_values: bool = False,
) -> dict[str, Any] | None:
    if raw_val is None:
        return None
    if not isinstance(raw_val, dict):
        warnings.append(f"{label} 需为表，已忽略")
        return None
    missing = sorted(var for var in gather_env_vars(raw_val) if var not in env)
    if missing:
        warnings.append(
            f"{label} 的环境变量未配置（{', '.join(missing)}），已忽略"
        )
        return None
    resolved, _ = resolve_env_deep(raw_val, env)
    if require_str_values:
        return _filter_str_headers(resolved, label, warnings)
    return resolved


def _parse_model(
    prov_name: str,
    model_key: str,
    model_data: dict[str, Any],
    env: dict[str, str],
    warnings: list[str],
) -> ModelSpec:
    label = f"providers.{prov_name}.models.{model_key}"
    raw_id = model_data.get("id", model_key)
    registry_id = raw_id if isinstance(raw_id, str) and raw_id else None
    if "id" in model_data and registry_id is None:
        warnings.append(f"{label}.id 必须为非空字符串，已忽略")

    raw_name = model_data.get("name", model_key)
    name = raw_name if isinstance(raw_name, str) and raw_name else model_key

    thinking: str | None = None
    if "thinking" in model_data:
        thinking = _validate_thinking(model_data["thinking"], label, warnings)

    cost_spec: ModelCost | None = None
    raw_cost = model_data.get("cost")
    if raw_cost is not None and not isinstance(raw_cost, dict):
        warnings.append(
            f"providers.{prov_name} 的模型 {model_key} 的 cost 需为表，跳过 cost"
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
                f"providers.{prov_name} 的模型 {model_key} 的 cost 字段 "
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
        raw_context = raw_limit.get("context")
        if isinstance(raw_context, int) and not isinstance(raw_context, bool):
            context_limit = raw_context
        raw_output = raw_limit.get("output")
        if isinstance(raw_output, int) and not isinstance(raw_output, bool):
            output_limit = raw_output

    headers = (
        _parse_request_table(
            model_data.get("headers"),
            env,
            f"{label}.headers",
            warnings,
            require_str_values=True,
        )
        or {}
    )
    body = _parse_request_table(
        model_data.get("body"), env, f"{label}.body", warnings
    )

    return ModelSpec(
        key=model_key,
        registry_id=registry_id,
        name=name,
        reasoning=model_data.get("reasoning") is True,
        thinking=thinking,
        cost=cost_spec,
        context_limit=context_limit,
        output_limit=output_limit,
        headers=headers,
        body=body,
        explicit_keys=frozenset(model_data.keys()),
    )


def _parse_providers(
    toml_data: dict[str, Any],
    env: dict[str, str],
    warnings: list[str],
) -> dict[str, ProviderSpec]:
    raw_providers = toml_data.get("providers")
    if not isinstance(raw_providers, dict):
        return {}

    providers: dict[str, ProviderSpec] = {}
    for prov_name, entry in raw_providers.items():
        if not isinstance(entry, dict):
            continue

        raw_kind = entry.get("kind")
        if raw_kind is not None and raw_kind not in ("builtin", "custom"):
            warnings.append(
                f"providers.{prov_name} 的 kind 无效 ('{raw_kind}')，跳过"
            )
            continue
        kind = raw_kind if isinstance(raw_kind, str) else "custom"

        protocol: str | None = None
        base_url: str | None = None
        api_key: str | None = None
        headers: dict[str, Any] = {}
        body: dict[str, Any] | None = None

        if kind != "builtin":
            cred_fields = {
                k: entry[k]
                for k in ("base_url", "api_key", "headers", "body")
                if k in entry
            }
            missing = sorted(
                var for var in gather_env_vars(cred_fields) if var not in env
            )
            if missing:
                warnings.append(
                    f"provider {prov_name} 的环境变量未配置"
                    f"（{', '.join(missing)}），跳过"
                )
                continue

            raw_protocol = entry.get("protocol")
            protocol = raw_protocol if isinstance(raw_protocol, str) else None

            raw_url = entry.get("base_url")
            if isinstance(raw_url, str):
                resolved_url, _ = resolve_string_env(raw_url, env)
                base_url = resolved_url

            raw_key = entry.get("api_key")
            if isinstance(raw_key, str):
                resolved_key, _ = resolve_string_env(raw_key, env)
                api_key = resolved_key

            headers = (
                _parse_request_table(
                    entry.get("headers"),
                    env,
                    f"providers.{prov_name}.headers",
                    warnings,
                    require_str_values=True,
                )
                or {}
            )
            body = _parse_request_table(
                entry.get("body"),
                env,
                f"providers.{prov_name}.body",
                warnings,
            )

        models: dict[str, ModelSpec] = {}
        raw_models = entry.get("models")
        if isinstance(raw_models, dict):
            for model_key, model_data in raw_models.items():
                if isinstance(model_data, dict):
                    models[model_key] = _parse_model(
                        prov_name, model_key, model_data, env, warnings
                    )

        providers[prov_name] = ProviderSpec(
            name=prov_name,
            kind=kind,
            protocol=protocol,
            base_url=base_url,
            api_key=api_key,
            headers=headers,
            body=body,
            models=models,
        )
    return providers


def _parse_tiers(
    toml_data: dict[str, Any],
    env: dict[str, str],
    warnings: list[str],
) -> dict[str, TierSpec]:
    raw_tiers = toml_data.get("tiers")
    if not isinstance(raw_tiers, dict):
        return {}

    tiers: dict[str, TierSpec] = {}
    for name, entry in raw_tiers.items():
        if not isinstance(entry, (str, dict)):
            warnings.append(f"tiers.{name} 必须为字符串或表，跳过")
            continue
        model_raw, model_resolved, thinking, missing = _parse_model_ref_entry(
            entry, env, f"tiers.{name}", warnings
        )
        tiers[name] = TierSpec(
            name=name,
            model_raw=model_raw,
            model_resolved=model_resolved,
            thinking=thinking,
            missing_vars=missing,
        )
    return tiers


def _parse_mcps(
    toml_data: dict[str, Any],
    env: dict[str, str],
    warnings: list[str],
) -> dict[str, McpSpec]:
    raw_mcps = toml_data.get("mcp")
    if not isinstance(raw_mcps, dict):
        return {}

    mcps: dict[str, McpSpec] = {}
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
        raw_transport = resolved.get("transport")
        raw_url = resolved.get("url")
        raw_headers = resolved.get("headers")
        headers: dict[str, Any] = {}
        if raw_headers is not None:
            if not isinstance(raw_headers, dict):
                warnings.append(f"mcp.{name}.headers 需为表，已忽略")
            else:
                headers = _filter_str_headers(
                    raw_headers, f"mcp.{name}.headers", warnings
                )
        mcps[name] = McpSpec(
            name=name,
            transport=raw_transport
            if isinstance(raw_transport, str)
            else None,
            url=raw_url if isinstance(raw_url, str) else None,
            headers=headers,
            raw=resolved,
        )
    return mcps


def _parse_agent_permissions(
    name: str,
    raw_perm: object,
    warnings: list[str],
) -> AgentPermissionsSpec:
    if not isinstance(raw_perm, dict):
        return AgentPermissionsSpec(deny=(), skills=None, rules=())

    deny: list[str] = []
    raw_deny = raw_perm.get("deny")
    if raw_deny is not None:
        if isinstance(raw_deny, list) and all(
            isinstance(item, str) for item in raw_deny
        ):
            deny = list(raw_deny)
        else:
            warnings.append(
                f"agents.{name}.permissions.deny 必须为字符串数组，已忽略"
            )

    skills: dict[str, str] | None = None
    if "skills" in raw_perm:
        raw_skills = raw_perm["skills"]
        if isinstance(raw_skills, dict):
            skills = {}
            for glob_key, effect in raw_skills.items():
                if effect in ("allow", "deny"):
                    skills[glob_key] = effect
                else:
                    warnings.append(
                        f"agents.{name}.permissions.skills.{glob_key}"
                        " 的值无效，跳过"
                    )
        else:
            warnings.append(
                f"agents.{name}.permissions.skills 需为表，按全部拒绝处理"
            )
            skills = {"*": "deny"}

    rules: list[PermissionRule] = []
    raw_rules = raw_perm.get("rules")
    if raw_rules is not None:
        if not isinstance(raw_rules, list):
            warnings.append(
                f"agents.{name}.permissions.rules 需为数组，已忽略"
            )
        else:
            for idx, item in enumerate(raw_rules):
                if not isinstance(item, dict):
                    warnings.append(
                        f"agents.{name}.permissions.rules[{idx}] 需为表，跳过"
                    )
                    continue
                action = item.get("action")
                resource = item.get("resource")
                effect = item.get("effect")
                if (
                    not isinstance(action, str)
                    or not action
                    or not isinstance(resource, str)
                    or not resource
                    or effect not in _VALID_RULE_EFFECTS
                ):
                    warnings.append(
                        f"agents.{name}.permissions.rules[{idx}]"
                        " 字段缺失或无效，跳过"
                    )
                    continue
                rules.append(
                    PermissionRule(
                        action=action, resource=resource, effect=effect
                    )
                )

    return AgentPermissionsSpec(
        deny=tuple(deny),
        skills=skills,
        rules=tuple(rules),
    )


def _parse_agents(
    toml_data: dict[str, Any],
    env: dict[str, str],
    warnings: list[str],
) -> dict[str, AgentSpec]:
    raw_agents = toml_data.get("agents")
    if not isinstance(raw_agents, dict):
        return {}

    agents: dict[str, AgentSpec] = {}
    for name, entry in raw_agents.items():
        if not isinstance(entry, dict):
            continue
        raw_mode = entry.get("mode")
        mode = raw_mode if isinstance(raw_mode, str) else None
        raw_tier = entry.get("tier")
        tier = raw_tier if isinstance(raw_tier, str) else None
        raw_color = entry.get("color")
        color = raw_color if isinstance(raw_color, str) else None

        model_raw, model_resolved, thinking, missing = _parse_model_ref_entry(
            entry.get("model"), env, f"agents.{name}.model", warnings
        )
        permissions = _parse_agent_permissions(
            name, entry.get("permissions"), warnings
        )
        agents[name] = AgentSpec(
            name=name,
            mode=mode,
            tier=tier,
            model_raw=model_raw,
            model_resolved=model_resolved,
            thinking=thinking,
            model_missing_vars=missing,
            color=color,
            permissions=permissions,
        )
    return agents


def _parse_mode_profile(
    toml_data: dict[str, Any],
    selected: str | None,
) -> tuple[ModeProfile | None, str | None]:
    profiles_table = toml_data.get("profiles")
    if not isinstance(profiles_table, dict) or not profiles_table:
        return None, "[profiles.*] 未配置或为空，无法确定安装模式"

    if len(profiles_table) > 1:
        if selected is None:
            choices = ", ".join(sorted(profiles_table))
            return (
                None,
                f"[profiles.*] 存在多个 profile（{choices}），请用 --mono/--poly 指定",
            )
        if selected not in profiles_table:
            choices = ", ".join(sorted(profiles_table))
            return (
                None,
                f"[profiles.{selected}] 不存在（可用: {choices}）",
            )
        name = selected
    else:
        name = next(iter(profiles_table))

    raw_profile = profiles_table[name]
    if not isinstance(raw_profile, dict):
        return None, f"[profiles.{name}] 不是子表"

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
                f"[profiles.{name}] 的 {category} 必须是字符串数组",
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


def _parse_aliases(
    raw_aliases: object,
    label: str,
    warnings: list[str],
) -> dict[str, str]:
    if raw_aliases is None:
        return {}
    if not isinstance(raw_aliases, dict):
        warnings.append(f"{label} 需为表，已忽略")
        return {}
    aliases: dict[str, str] = {}
    for key, value in raw_aliases.items():
        if isinstance(value, str) and value:
            aliases[key] = value
        else:
            warnings.append(f"{label}.{key} 需为非空字符串，已忽略")
    return aliases


def _parse_hosts(
    toml_data: dict[str, Any],
    warnings: list[str],
) -> HostsSpec:
    raw_hosts = toml_data.get("hosts")
    hosts_dict = raw_hosts if isinstance(raw_hosts, dict) else {}

    raw_oc = hosts_dict.get("opencode")
    oc_dict = raw_oc if isinstance(raw_oc, dict) else {}
    schema_raw = oc_dict.get("schema")
    schema = schema_raw if isinstance(schema_raw, str) else None
    raw_title_tier = oc_dict.get("title_tier")
    title_tier = (
        raw_title_tier.strip()
        if isinstance(raw_title_tier, str) and raw_title_tier.strip()
        else None
    )

    raw_disabled = oc_dict.get("disable_builtin_agents")
    disabled: tuple[str, ...] = ()
    if raw_disabled is not None:
        if isinstance(raw_disabled, list) and all(
            isinstance(v, str) for v in raw_disabled
        ):
            disabled = tuple(raw_disabled)
        else:
            warnings.append(
                "hosts.opencode.disable_builtin_agents 必须为字符串数组，已忽略"
            )

    oc_aliases = _parse_aliases(
        oc_dict.get("provider_aliases"),
        "hosts.opencode.provider_aliases",
        warnings,
    )
    opencode_host = OpenCodeHostSpec(
        schema=schema,
        disable_builtin_agents=disabled,
        provider_aliases=oc_aliases,
        title_tier=title_tier,
    )

    raw_pi = hosts_dict.get("pi")
    if raw_pi is None:
        pi_host = PiHostSpec(
            configured=False,
            default_thinking_level=None,
            retry=None,
            provider_aliases={},
            extra={},
            invalid_section=None,
        )
    elif not isinstance(raw_pi, dict):
        pi_host = PiHostSpec(
            configured=True,
            default_thinking_level=None,
            retry=None,
            provider_aliases={},
            extra={},
            invalid_section=raw_pi,
        )
    else:
        pi_aliases = _parse_aliases(
            raw_pi.get("provider_aliases"),
            "hosts.pi.provider_aliases",
            warnings,
        )
        raw_dtl = raw_pi.get("default_thinking_level")
        dtl = raw_dtl if isinstance(raw_dtl, str) else None
        raw_retry = raw_pi.get("retry")
        retry = (
            copy.deepcopy(raw_retry) if isinstance(raw_retry, dict) else None
        )
        extra = {
            k: copy.deepcopy(v)
            for k, v in raw_pi.items()
            if k not in ("default_thinking_level", "retry", "provider_aliases")
        }
        pi_host = PiHostSpec(
            configured=True,
            default_thinking_level=dtl,
            retry=retry,
            provider_aliases=pi_aliases,
            extra=extra,
            invalid_section=None,
        )

    raw_agy = hosts_dict.get("antigravity")
    agy_tiers = (
        copy.deepcopy(raw_agy.get("tier_map"))
        if isinstance(raw_agy, dict)
        else None
    )
    antigravity_host = AntigravityHostSpec(tier_map=agy_tiers)

    return HostsSpec(
        opencode=opencode_host,
        pi=pi_host,
        antigravity=antigravity_host,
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
    tiers = _parse_tiers(toml_data, env, warnings)
    agents = _parse_agents(toml_data, env, warnings)
    mcps = _parse_mcps(toml_data, env, warnings)
    hosts = _parse_hosts(toml_data, warnings)

    raw_runtime = toml_data.get("runtime")
    runtime = (
        copy.deepcopy(raw_runtime) if isinstance(raw_runtime, dict) else None
    )

    spec = InstallSpec(
        project_dir=os.path.abspath(project_dir),
        home_dir=os.path.abspath(home_dir),
        providers=providers,
        tiers=tiers,
        agents=agents,
        profile=profile,
        mcps=mcps,
        runtime=runtime,
        hosts=hosts,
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
