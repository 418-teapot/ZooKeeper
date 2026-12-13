"""Tests for installer.hosts.antigravity: TS bridge and MCP export."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tarfile
from datetime import datetime
from pathlib import Path

import installer.backup as backup_mod
import installer.hosts.antigravity as antigravity_mod
from installer.backup import BACKUP_KEEP
from installer.engine import apply_plan, run_install
from installer.hosts.antigravity import (
    AntigravityTarget,
    CleanSpec,
    CompiledBundle,
    compile_bundle_via_bun,
    resolve_plugin_version,
    validate_plugin_dir,
)
from installer.plan import CleanRule, InstallPlan, Skip
from installer.runtime_state import build_runtime_state
from installer.spec import build_spec, load_spec

REPO_ROOT = Path(__file__).resolve().parents[2]


def _make_spec(tmp_path: Path, *, mcp: dict | None = None):
    raw: dict = {
        "hosts": {"antigravity": {"tier_map": {"whale": "pro"}}},
        "profiles": {
            "poly": {
                "agents": ["dolphin"],
                "hooks": ["subagent-prompt"],
            }
        },
        "runtime": {
            "validation": {
                "context_word_limit": 200,
                "prompt_word_limit": 500,
            },
        },
        "agents": {
            "dolphin": {
                "mode": "primary",
                "tier": "whale",
                "permissions": {"deny": ["websearch"]},
            }
        },
    }
    if mcp is not None:
        raw["mcp"] = mcp
    spec, _warnings, err = build_spec(
        raw,
        {},
        project_dir=str(tmp_path / "repo"),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert err is None and spec is not None
    return spec


def test_antigravity_target_maps_bundle_into_install_plan(tmp_path) -> None:
    spec = _make_spec(tmp_path)
    captured_payload: dict = {}

    def _fake_compiler(_project_dir: str, payload: dict):
        captured_payload.update(payload)
        return (
            CompiledBundle(
                writes={
                    "plugin.json": '{"name":"zookeeper"}\n',
                    "agents/dolphin.md": "---\nname: dolphin\n---\nBody\n",
                },
                copies={"skills/git-commit": "/repo/skills/git-commit"},
                cleans=(
                    CleanSpec(dir="agents", suffix=".md", backup=True),
                    CleanSpec(dir="skills", suffix=None, backup=False),
                    CleanSpec(dir=".", suffix="hooks.json", backup=True),
                    CleanSpec(dir="hooks", suffix=None, backup=False),
                ),
                warnings=("compiler note",),
                notices=("Antigravity 插件: 1 agent",),
            ),
            None,
        )

    target = AntigravityTarget(
        compiler=_fake_compiler,
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(spec)
    assert isinstance(plan, InstallPlan)
    assert not hasattr(antigravity_mod, "_serialize_permissions")
    assert set(captured_payload) == {
        "projectDir",
        "runtimeState",
        "tierMap",
        "version",
    }
    assert captured_payload["projectDir"] == str(tmp_path / "repo")
    assert captured_payload["version"] == "0.2.21"
    assert captured_payload["tierMap"] == {"whale": "pro"}
    assert captured_payload["runtimeState"] == build_runtime_state(spec)

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    assert set(plan.writes) == {
        str(plugin_dir / "plugin.json"),
        str(plugin_dir / "agents" / "dolphin.md"),
    }
    assert plan.copies == {
        str(plugin_dir / "skills" / "git-commit"): "/repo/skills/git-commit",
    }
    assert plan.notices == ("Antigravity 插件: 1 agent",)
    assert plan.warnings == ("compiler note",)
    assert len(plan.clean_rules) == 5
    assert plan.clean_rules[2].directory == str(plugin_dir)
    assert plan.clean_rules[2].suffix == "hooks.json"
    assert plan.clean_rules[3].directory == str(plugin_dir / "hooks")
    assert plan.clean_rules[3].suffix is None
    assert plan.clean_rules[4] == CleanRule(
        directory=str(plugin_dir),
        suffix="mcp_config.json",
        backup=True,
    )
    assert not hasattr(plan, "backup_dirs")
    assert plan.checks[0].run() is None


def test_antigravity_target_exports_remote_mcp_and_omits_empty_headers(
    tmp_path,
) -> None:
    spec = _make_spec(
        tmp_path,
        mcp={
            "gitlab": {
                "transport": "remote",
                "url": "https://gitlab.example.com/mcp",
                "headers": {"Private-Token": "secret-tok"},
                "extra_key": "ignored",
            },
            "public": {
                "url": "https://public.example.com/mcp",
                "headers": {},
            },
        },
    )
    captured_payload: dict = {}

    def _fake_compiler(_project_dir: str, payload: dict):
        captured_payload.update(payload)
        return (
            CompiledBundle(
                writes={"plugin.json": '{"name":"zookeeper"}\n'},
                copies={},
                cleans=(),
                warnings=(),
                notices=("Antigravity 插件: 1 agent",),
            ),
            None,
        )

    target = AntigravityTarget(
        compiler=_fake_compiler,
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(spec)
    assert isinstance(plan, InstallPlan)
    assert "mcp" not in captured_payload
    assert "mcp" not in captured_payload["runtimeState"]

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    mcp_path = str(plugin_dir / "mcp_config.json")
    assert mcp_path in plan.writes
    assert json.loads(plan.writes[mcp_path]) == {
        "mcpServers": {
            "gitlab": {
                "serverUrl": "https://gitlab.example.com/mcp",
                "headers": {"Private-Token": "secret-tok"},
            },
            "public": {
                "serverUrl": "https://public.example.com/mcp",
            },
        }
    }
    assert plan.notices == (
        "Antigravity 插件: 1 agent",
        "Antigravity MCP: 2 servers",
    )
    assert (
        CleanRule(
            directory=str(plugin_dir),
            suffix="mcp_config.json",
            backup=True,
        )
        in plan.clean_rules
    )


def test_antigravity_target_exports_stdio_local_mcp_and_common_fields(
    tmp_path,
) -> None:
    spec = _make_spec(
        tmp_path,
        mcp={
            "fs": {
                "transport": "stdio",
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-filesystem"],
                "env": {"NODE_ENV": "production"},
                "cwd": "/tmp",
                "disabled": False,
                "disabledTools": ["delete_file"],
                "timeout": 30,
            },
            "local_inferred": {
                "command": "python3",
                "args": [],
                "env": {},
                "disabled": True,
                "disabledTools": [],
            },
            "local_explicit": {
                "transport": "local",
                "command": "uvx",
                "args": ["mcp-server-git"],
            },
        },
    )
    target = AntigravityTarget(
        compiler=lambda _d, _p: (
            CompiledBundle(
                writes={"plugin.json": '{"name":"zookeeper"}\n'},
                copies={},
                cleans=(),
                warnings=(),
                notices=(),
            ),
            None,
        ),
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(spec)
    assert isinstance(plan, InstallPlan)
    assert plan.warnings == ()

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    mcp_path = str(plugin_dir / "mcp_config.json")
    assert json.loads(plan.writes[mcp_path]) == {
        "mcpServers": {
            "fs": {
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-filesystem"],
                "env": {"NODE_ENV": "production"},
                "cwd": "/tmp",
                "disabled": False,
                "disabledTools": ["delete_file"],
            },
            "local_inferred": {
                "command": "python3",
                "disabled": True,
            },
            "local_explicit": {
                "command": "uvx",
                "args": ["mcp-server-git"],
            },
        }
    }
    assert plan.notices == ("Antigravity MCP: 3 servers",)


def test_antigravity_target_warns_and_skips_invalid_mcp_entries(
    tmp_path,
) -> None:
    spec = _make_spec(
        tmp_path,
        mcp={
            "bad_remote": {"transport": "remote", "url": "   "},
            "bad_stdio": {"transport": "stdio", "command": ""},
            "bad_transport": {"transport": "sse", "url": "https://x.test"},
            "bad_transport_type": {"transport": 123, "url": "https://x.test"},
            "empty_entry": {},
            "partial_stdio": {
                "transport": "stdio",
                "command": "node",
                "args": ["ok", 1],
                "env": {"GOOD": "1", "BAD": 2},
                "cwd": "  ",
                "disabled": "yes",
                "disabledTools": "toolA",
            },
            "bad_env_table": {
                "transport": "stdio",
                "command": "python3",
                "env": "not-a-dict",
            },
        },
    )
    target = AntigravityTarget(
        compiler=lambda _d, _p: (
            CompiledBundle(
                writes={"plugin.json": '{"name":"zookeeper"}\n'},
                copies={},
                cleans=(),
                warnings=(),
                notices=(),
            ),
            None,
        ),
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(spec)
    assert isinstance(plan, InstallPlan)

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    mcp_path = str(plugin_dir / "mcp_config.json")
    assert json.loads(plan.writes[mcp_path]) == {
        "mcpServers": {
            "partial_stdio": {
                "command": "node",
                "env": {"GOOD": "1"},
            },
            "bad_env_table": {
                "command": "python3",
            },
        }
    }
    assert plan.notices == ("Antigravity MCP: 2 servers",)
    joined_warnings = "\n".join(plan.warnings)
    assert "mcp.bad_remote" in joined_warnings
    assert "mcp.bad_stdio" in joined_warnings
    assert "mcp.bad_transport" in joined_warnings
    assert "mcp.bad_transport_type" in joined_warnings
    assert "mcp.empty_entry" in joined_warnings
    assert "mcp.partial_stdio.args" in joined_warnings
    assert "mcp.partial_stdio.env.BAD" in joined_warnings
    assert "mcp.partial_stdio.cwd" in joined_warnings
    assert "mcp.partial_stdio.disabled " in joined_warnings
    assert "mcp.partial_stdio.disabledTools" in joined_warnings
    assert "mcp.bad_env_table.env" in joined_warnings


def test_antigravity_target_omits_mcp_config_when_all_mcp_invalid(
    tmp_path,
) -> None:
    spec = _make_spec(tmp_path, mcp={"broken": {"transport": "remote"}})
    target = AntigravityTarget(
        compiler=lambda _d, _p: (
            CompiledBundle(
                writes={"plugin.json": '{"name":"zookeeper"}\n'},
                copies={},
                cleans=(),
                warnings=(),
                notices=("Antigravity 插件: 1 agent",),
            ),
            None,
        ),
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(spec)
    assert isinstance(plan, InstallPlan)
    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    assert str(plugin_dir / "mcp_config.json") not in plan.writes
    assert plan.notices == ("Antigravity 插件: 1 agent",)
    assert len(plan.warnings) == 1
    assert "mcp.broken" in plan.warnings[0]
    assert (
        CleanRule(
            directory=str(plugin_dir),
            suffix="mcp_config.json",
            backup=True,
        )
        in plan.clean_rules
    )


def test_antigravity_target_skips_on_compile_failure_or_empty_bundle(
    tmp_path,
) -> None:
    spec = _make_spec(tmp_path)

    failed = AntigravityTarget(
        compiler=lambda _d, _p: (None, "未检测到 bun"),
        version_resolver=lambda _d: (None, "无 git 标签"),
    )
    outcome = failed.plan(spec)
    assert isinstance(outcome, Skip)
    assert "bun" in outcome.reason
    assert outcome.warnings == ("无 git 标签",)

    empty = AntigravityTarget(
        compiler=lambda _d, _p: (
            CompiledBundle(
                writes={},
                copies={},
                cleans=(),
                warnings=("skipped",),
                notices=(),
            ),
            None,
        ),
        version_resolver=lambda _d: ("0.2.21", None),
    )
    outcome2 = empty.plan(spec)
    assert isinstance(outcome2, Skip)
    assert outcome2.warnings == ("skipped",)

    spec_with_mcp = _make_spec(
        tmp_path,
        mcp={"gitlab": {"transport": "remote", "url": "https://x.test"}},
    )
    outcome3 = empty.plan(spec_with_mcp)
    assert isinstance(outcome3, Skip)
    assert outcome3.warnings[0] == "skipped"
    assert len(outcome3.warnings) == 2
    assert "MCP" in outcome3.warnings[1]


def test_compile_bundle_via_bun_and_version_error_paths(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    assert resolve_plugin_version(str(tmp_path))[0] is None
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/bun")
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    entry = tmp_path / "src" / "antigravity.ts"
    entry.parent.mkdir(parents=True)
    entry.write_text("", encoding="utf-8")

    class _Proc:
        def __init__(self, rc: int, out: str = "", err: str = "") -> None:
            self.returncode = rc
            self.stdout = out
            self.stderr = err

    monkeypatch.setattr(
        subprocess, "run", lambda *a, **k: _Proc(1, err="compile boom")
    )
    assert "compile boom" in (
        compile_bundle_via_bun(str(tmp_path), {})[1] or ""
    )

    monkeypatch.setattr(
        subprocess, "run", lambda *a, **k: _Proc(0, out="not-json")
    )
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(0, out="{}"))
    assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    for bad_clean in [
        {"dir": "..", "suffix": None, "backup": False},
        {"dir": "/tmp", "suffix": ".json", "backup": False},
        {"dir": ".", "suffix": None, "backup": False},
    ]:
        bad_payload = json.dumps(
            {
                "writes": {},
                "copies": {},
                "cleans": [bad_clean],
                "warnings": [],
                "notices": [],
            }
        )
        monkeypatch.setattr(
            subprocess, "run", lambda *a, **k: _Proc(0, out=bad_payload)
        )
        assert compile_bundle_via_bun(str(tmp_path), {})[0] is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(0))
    assert validate_plugin_dir(str(tmp_path)) is None

    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _Proc(1, err="bad"))
    assert "bad" in (validate_plugin_dir(str(tmp_path)) or "")


def test_resolve_plugin_version_prefers_version_file(
    tmp_path, monkeypatch
) -> None:
    version_file = tmp_path / "VERSION"
    version_file.write_text("1.2.3\n", encoding="utf-8")
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    assert resolve_plugin_version(str(tmp_path)) == ("1.2.3", None)

    version_file.write_text("  v2.0.0 \n", encoding="utf-8")
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/git")

    def _fail_if_git_called(*_args, **_kwargs):
        raise AssertionError("git should not be called when VERSION exists")

    monkeypatch.setattr(subprocess, "run", _fail_if_git_called)
    assert resolve_plugin_version(str(tmp_path)) == ("2.0.0", None)


def test_resolve_plugin_version_invalid_version_file_does_not_fallback(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/git")

    def _fail_if_git_called(*_args, **_kwargs):
        raise AssertionError("git should not be called when VERSION exists")

    monkeypatch.setattr(subprocess, "run", _fail_if_git_called)

    version_file = tmp_path / "VERSION"
    for raw in ("", "   \n\t ", "v", " v \n"):
        version_file.write_text(raw, encoding="utf-8")
        ver, warn = resolve_plugin_version(str(tmp_path))
        assert ver is None
        assert warn is not None and "VERSION" in warn

    def _raise_oserror(*_args, **_kwargs):
        raise OSError("permission denied")

    monkeypatch.setattr("builtins.open", _raise_oserror)
    ver, warn = resolve_plugin_version(str(tmp_path))
    assert ver is None
    assert warn is not None and "VERSION" in warn


def test_resolve_plugin_version_falls_back_to_git_tag(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/git")

    class _Proc:
        def __init__(self, rc: int, out: str = "") -> None:
            self.returncode = rc
            self.stdout = out

    seen_cmds: list[list[str]] = []

    def _run_tag_ok(cmd, **_kwargs):
        seen_cmds.append(cmd)
        return _Proc(0, out="v0.3.1\n")

    monkeypatch.setattr(subprocess, "run", _run_tag_ok)
    assert resolve_plugin_version(str(tmp_path)) == ("0.3.1", None)
    assert seen_cmds == [
        [
            "/usr/bin/git",
            "-C",
            str(tmp_path),
            "describe",
            "--tags",
            "--abbrev=0",
        ]
    ]

    (tmp_path / "VERSION").mkdir()
    assert resolve_plugin_version(str(tmp_path)) == ("0.3.1", None)

    monkeypatch.setattr(
        subprocess, "run", lambda *_a, **_k: _Proc(128, out="")
    )
    ver, warn = resolve_plugin_version(str(tmp_path))
    assert ver is None
    assert warn is not None and "Git 标签" in warn

    monkeypatch.setattr(
        subprocess, "run", lambda *_a, **_k: _Proc(0, out="v\n")
    )
    ver, warn = resolve_plugin_version(str(tmp_path))
    assert ver is None
    assert warn is not None and "Git 标签" in warn


def _assert_frontmatter_refs_exist(plugin_dir: Path) -> None:
    plugin_root = plugin_dir.resolve()
    for subdir in ("agents", "subagents"):
        folder = plugin_dir / subdir
        if not folder.is_dir():
            continue
        for md_file in folder.glob("*.md"):
            lines = md_file.read_text(encoding="utf-8").splitlines()
            assert lines[0] == "---"
            end = lines.index("---", 1)
            section = None
            for line in lines[1:end]:
                if line in ("agents:", "skills:", "hooks:"):
                    section = line[:-1]
                elif section and line.startswith("  - "):
                    ref = line[4:].strip()
                    target = (md_file.parent / ref).resolve()
                    assert target.is_relative_to(plugin_root)
                    if section in ("agents", "hooks"):
                        assert target.is_file(), (
                            f"missing {section} ref: {ref}"
                        )
                    else:
                        assert (target / "SKILL.md").is_file(), (
                            f"missing skill ref: {ref}"
                        )
                elif not line.startswith("  "):
                    section = None


def _assert_agy_strict_valid(plugin_dir: Path) -> None:
    if shutil.which("agy") is None:
        return
    res = subprocess.run(
        [
            "agy",
            "plugin",
            "validate",
            "--strict",
            "--json",
            str(plugin_dir),
        ],
        capture_output=True,
        text=True,
    )
    assert res.returncode == 0, res.stderr or res.stdout
    report = json.loads(res.stdout)
    for finding in report.get("findings", []):
        assert finding["severity"] == "note"
        assert "no logo" in finding["message"]


def test_real_config_compiles_via_ts_and_applies_to_tmp_home(
    tmp_path,
) -> None:
    loaded = load_spec(
        str(REPO_ROOT / "config.toml"),
        str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert loaded.spec is not None
    target = AntigravityTarget(
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(loaded.spec)
    assert isinstance(plan, InstallPlan)
    assert apply_plan(plan) is None

    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    manifest = json.loads(
        (plugin_dir / "plugin.json").read_text(encoding="utf-8")
    )
    assert manifest["version"] == "0.2.21"
    assert sorted(p.name for p in (plugin_dir / "agents").iterdir()) == [
        "dolphin.md",
        "mola.md",
    ]
    assert sorted(p.name for p in (plugin_dir / "subagents").iterdir()) == [
        "beaver.md",
        "eagle.md",
        "kiwi.md",
        "lynx.md",
        "spider.md",
    ]
    gated_skills = {"compress-usage"}
    assert gated_skills <= set(loaded.spec.profile.skills)
    assert "auto-debug" in loaded.spec.profile.skills
    skill_dirs = sorted(
        p.name for p in (plugin_dir / "agent-skills").iterdir()
    )
    assert skill_dirs == sorted(
        s for s in loaded.spec.profile.skills if s not in gated_skills
    )
    assert "../agent-skills/auto-debug" in (
        plugin_dir / "agents" / "dolphin.md"
    ).read_text(encoding="utf-8")
    for gated in gated_skills:
        assert not (plugin_dir / "agent-skills" / gated).exists()
        assert gated not in (plugin_dir / "agents" / "dolphin.md").read_text(
            encoding="utf-8"
        )
    assert all(
        (plugin_dir / "agent-skills" / name).is_dir()
        and not (plugin_dir / "agent-skills" / name).is_symlink()
        for name in skill_dirs
    )
    copied_script = (
        plugin_dir
        / "agent-skills"
        / "git-commit"
        / "scripts"
        / "scan-secrets.sh"
    )
    assert os.stat(copied_script).st_mode & 0o111
    _assert_frontmatter_refs_exist(plugin_dir)

    assert not (plugin_dir / "hooks.json").exists()
    assert (plugin_dir / "hooks" / "zoo-hook.js").is_file()
    agent_hooks_dir = plugin_dir / "agent-hooks"
    assert sorted(p.name for p in agent_hooks_dir.iterdir()) == [
        "beaver.json",
        "dolphin.json",
        "eagle.json",
        "kiwi.json",
        "lynx.json",
        "mola.json",
        "spider.json",
    ]
    assert "hooks:\n  - ../agent-hooks/spider.json" in (
        plugin_dir / "subagents" / "spider.md"
    ).read_text(encoding="utf-8")

    json_err_matcher = (
        "^(write_file|edit_file|ask_question|update_steps|"
        "manage_task|manage_subagents|send_message|mcp_.*)$"
    )

    def _group(name: str) -> dict:
        cfg = json.loads((agent_hooks_dir / f"{name}.json").read_text("utf-8"))
        return cfg[f"zookeeper-{name}"]

    def _matchers(name: str, event: str = "PreToolUse") -> list[str]:
        return [e["matcher"] for e in _group(name).get(event, [])]

    assert _matchers("dolphin") == ["^invoke_subagent$", "^run_command$"]
    assert _matchers("mola") == [
        "^invoke_subagent$",
        "^run_command$",
        "^(write_file|edit_file)$",
    ]
    assert _matchers("beaver") == ["^invoke_subagent$", "^run_command$"]
    assert _matchers("lynx") == ["^run_command$"]
    assert _matchers("eagle") == ["^run_command$"]
    assert _matchers("kiwi") == ["^run_command$"]
    assert "PreToolUse" not in _group("spider")

    for name in (
        "dolphin",
        "mola",
        "beaver",
        "lynx",
        "eagle",
        "kiwi",
        "spider",
    ):
        assert _matchers(name, "PostToolUse") == [json_err_matcher]

    for name in ("dolphin", "mola", "beaver"):
        assert _group(name)["PreInvocation"] == [
            {
                "type": "command",
                "command": f"bun ../hooks/zoo-hook.js --agent {name}",
                "timeout": 10,
            }
        ]
    for name in ("lynx", "eagle", "kiwi", "spider"):
        assert "PreInvocation" not in _group(name)

    for name in ("dolphin", "mola"):
        assert _group(name)["Stop"] == [
            {
                "type": "command",
                "command": f"bun ../hooks/zoo-hook.js --agent {name}",
                "timeout": 300,
            }
        ]
    for name in ("beaver", "lynx", "eagle", "kiwi", "spider"):
        assert "Stop" not in _group(name)

    hook_cmd_res = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "dolphin"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PreToolUse",
                "toolCall": {
                    "id": "1",
                    "name": "invoke_subagent",
                    "args": {"Prompt": "Missing sections"},
                },
            }
        ),
        capture_output=True,
        text=True,
    )
    assert hook_cmd_res.returncode == 0
    assert json.loads(hook_cmd_res.stdout)["decision"] == "deny"

    dolphin_shell_res = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "dolphin"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PreToolUse",
                "toolCall": {
                    "id": "2",
                    "name": "run_command",
                    "args": {"CommandLine": "rm -rf /tmp/x"},
                },
            }
        ),
        capture_output=True,
        text=True,
    )
    assert dolphin_shell_res.returncode == 0
    assert json.loads(dolphin_shell_res.stdout)["decision"] == "ask"

    mola_edit_deny = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "mola"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PreToolUse",
                "cwd": "/repo",
                "toolCall": {
                    "id": "3",
                    "name": "write_file",
                    "args": {"Path": "/repo/src/app.ts"},
                },
            }
        ),
        capture_output=True,
        text=True,
    )
    assert mola_edit_deny.returncode == 0
    assert json.loads(mola_edit_deny.stdout)["decision"] == "deny"

    mola_edit_allow = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "mola"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PreToolUse",
                "cwd": "/repo",
                "toolCall": {
                    "id": "4",
                    "name": "edit_file",
                    "args": {"Path": "/repo/.zoo/plans/spec.md"},
                },
            }
        ),
        capture_output=True,
        text=True,
    )
    assert mola_edit_allow.returncode == 0
    assert json.loads(mola_edit_allow.stdout)["decision"] == "allow"

    transcript_file = tmp_path / "transcript_full.jsonl"
    transcript_file.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "type": "PLANNER_RESPONSE",
                        "tool_calls": [
                            {
                                "name": "invoke_subagent",
                                "args": {"TypeName": "beaver"},
                            }
                        ],
                    }
                ),
                json.dumps(
                    {
                        "type": "SYSTEM_MESSAGE",
                        "content": "[Message] sender=beaver-1 content=done",
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    dolphin_post = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "dolphin"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PostToolUse",
                "cwd": str(tmp_path),
                "transcriptPath": str(transcript_file),
                "result": "Updated file",
                "error": "",
                "toolCall": {"id": "5", "name": "edit_file", "args": {}},
            }
        ),
        capture_output=True,
        text=True,
    )
    assert dolphin_post.returncode == 0
    assert dolphin_post.stderr == ""
    assert (
        "你刚刚直接修改了文件"
        in json.loads(dolphin_post.stdout)["overwriteResult"]
    )

    mola_post = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "mola"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PostToolUse",
                "cwd": str(tmp_path),
                "transcriptPath": str(transcript_file),
                "result": "Updated file",
                "error": "",
                "toolCall": {"id": "6", "name": "edit_file", "args": {}},
            }
        ),
        capture_output=True,
        text=True,
    )
    assert mola_post.returncode == 0
    assert mola_post.stderr == ""
    assert json.loads(mola_post.stdout) == {}

    dolphin_pre_inv = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "dolphin"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PreInvocation",
                "cwd": str(tmp_path),
                "transcriptPath": str(transcript_file),
            }
        ),
        capture_output=True,
        text=True,
    )
    assert dolphin_pre_inv.returncode == 0
    assert dolphin_pre_inv.stderr == ""
    pre_inv_data = json.loads(dolphin_pre_inv.stdout)
    assert (
        "子 agent 声称完成了工作"
        in (pre_inv_data["injectSteps"][0]["systemMessage"]["systemMessage"])
    )

    stop_transcript = tmp_path / "stop_transcript.jsonl"
    stop_transcript.write_text(
        json.dumps(
            {
                "type": "PLANNER_RESPONSE",
                "tool_calls": [
                    {
                        "name": "update_steps",
                        "args": {
                            "steps": [
                                {"title": "Real step", "status": "pending"}
                            ]
                        },
                    }
                ],
            }
        )
        + "\n",
        encoding="utf-8",
    )
    dolphin_stop_continue = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "dolphin"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "Stop",
                "executionNum": 2,
                "fullyIdle": True,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(tmp_path),
                "transcriptPath": str(stop_transcript),
            }
        ),
        capture_output=True,
        text=True,
    )
    assert dolphin_stop_continue.returncode == 0
    assert dolphin_stop_continue.stderr == ""
    stop_data = json.loads(dolphin_stop_continue.stdout)
    assert stop_data["decision"] == "continue"
    assert "Real step" in stop_data["reason"]

    dolphin_stop_allow = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "dolphin"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "Stop",
                "executionNum": 3,
                "fullyIdle": True,
                "terminationReason": "NO_TOOL_CALL",
                "cwd": str(tmp_path),
                "transcriptPath": str(stop_transcript),
            }
        ),
        capture_output=True,
        text=True,
    )
    assert dolphin_stop_allow.returncode == 0
    assert dolphin_stop_allow.stderr == ""
    assert json.loads(dolphin_stop_allow.stdout) == {"decision": "allow"}
    _assert_agy_strict_valid(plugin_dir)

    loaded_mono = load_spec(
        str(REPO_ROOT / "config.toml"),
        str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(tmp_path / "home"),
        selected_mode="mono",
    )
    assert loaded_mono.spec is not None
    mono_plan = target.plan(loaded_mono.spec)
    assert isinstance(mono_plan, InstallPlan)
    assert apply_plan(mono_plan) is None
    assert (plugin_dir / "plugin.json").is_file()
    assert not (plugin_dir / "hooks.json").exists()
    assert (plugin_dir / "hooks" / "zoo-hook.js").is_file()
    assert sorted(p.name for p in agent_hooks_dir.iterdir()) == [
        "dolphin.json",
        "mola.json",
    ]
    assert _matchers("dolphin") == ["^run_command$"]
    assert _matchers("mola") == ["^run_command$", "^(write_file|edit_file)$"]
    for name in ("dolphin", "mola"):
        assert _matchers(name, "PostToolUse") == [json_err_matcher]
        assert "PreInvocation" not in _group(name)
        assert _group(name)["Stop"] == [
            {
                "type": "command",
                "command": f"bun ../hooks/zoo-hook.js --agent {name}",
                "timeout": 300,
            }
        ]
    mono_dolphin_post = subprocess.run(
        ["bun", "../hooks/zoo-hook.js", "--agent", "dolphin"],
        cwd=str(agent_hooks_dir),
        input=json.dumps(
            {
                "hookEventName": "PostToolUse",
                "cwd": str(tmp_path),
                "result": "Updated file",
                "error": "",
                "toolCall": {"id": "7", "name": "edit_file", "args": {}},
            }
        ),
        capture_output=True,
        text=True,
    )
    assert mono_dolphin_post.returncode == 0
    assert json.loads(mono_dolphin_post.stdout) == {}
    _assert_agy_strict_valid(plugin_dir)
    assert sorted(p.name for p in (plugin_dir / "agents").iterdir()) == [
        "dolphin.md",
        "mola.md",
    ]
    assert list((plugin_dir / "subagents").iterdir()) == []
    assert gated_skills <= set(loaded_mono.spec.profile.skills)
    assert sorted(
        p.name for p in (plugin_dir / "agent-skills").iterdir()
    ) == sorted(
        s for s in loaded_mono.spec.profile.skills if s not in gated_skills
    )
    assert (REPO_ROOT / "skills" / "beaver-tdd" / "SKILL.md").is_file()
    _assert_frontmatter_refs_exist(plugin_dir)


def test_antigravity_run_install_creates_tar_snapshot_and_poly_to_mono(
    tmp_path, monkeypatch, capsys
) -> None:
    """Antigravity install cleans legacy hooks.json and rotates poly->mono."""
    home = tmp_path / "home"
    plugin_dir = home / ".gemini" / "config" / "plugins" / "zookeeper"
    for rel, body in {
        "plugin.json": '{"name":"zookeeper","version":"0.1.0"}\n',
        "hooks.json": '{"zookeeper":{"enabled":true}}\n',
        "agent-hooks/old.json": '{"zookeeper-old":{"enabled":true}}\n',
        "agents/old-agent.md": "old-agent",
        "subagents/old-sub.md": "old-sub",
        "hooks/old-hook.js": "console.log('old');\n",
        "agent-skills/old-skill/SKILL.md": "old-skill",
    }.items():
        path = plugin_dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")

    backup_root = home / ".zoo" / "backups" / "antigravity"
    backup_root.mkdir(parents=True)
    for i in range(BACKUP_KEEP):
        (backup_root / f"202601010000{i:02d}.tar.gz").write_bytes(b"old")
    legacy_dir = backup_root / "zookeeper.bak.20260101000000"
    legacy_dir.mkdir()

    target = AntigravityTarget(
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    monkeypatch.setattr(target, "detect", lambda: True)

    stamps = iter(["20261209010101", "20261209010102"])

    class _FakeDatetime:
        @staticmethod
        def now() -> datetime:
            return datetime.strptime(next(stamps), "%Y%m%d%H%M%S")

    monkeypatch.setattr(backup_mod, "datetime", _FakeDatetime)

    ok = run_install(
        toml_path=str(REPO_ROOT / "config.toml"),
        env_path=str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(home),
        selected_mode="poly",
        targets=[target],
    )
    assert ok is True
    assert not (plugin_dir / "hooks.json").exists()
    assert not (plugin_dir / "agent-hooks" / "old.json").exists()

    out = capsys.readouterr().out
    assert "✓ 已备份 antigravity → " in out
    assert "✓ 已备份: plugin.json" not in out
    assert "✓ 已备份: hooks.json" not in out

    snaps = sorted(p.name for p in backup_root.glob("*.tar.gz"))
    assert len(snaps) == BACKUP_KEEP
    assert "20260101000000.tar.gz" not in snaps
    assert snaps[-1] == "20261209010101.tar.gz"
    assert legacy_dir.is_dir()

    prefix = ".gemini/config/plugins/zookeeper"
    with tarfile.open(backup_root / "20261209010101.tar.gz", "r:gz") as tar:
        names = tar.getnames()
        assert len(names) == len(set(names))
        assert f"{prefix}/plugin.json" in names
        assert f"{prefix}/hooks.json" in names
        assert f"{prefix}/agent-hooks/old.json" in names
        assert f"{prefix}/agents/old-agent.md" in names
        assert f"{prefix}/subagents/old-sub.md" in names
        assert f"{prefix}/hooks/old-hook.js" in names
        assert f"{prefix}/agent-skills/old-skill/SKILL.md" in names
        assert (
            tar.extractfile(f"{prefix}/plugin.json").read().decode("utf-8")
            == '{"name":"zookeeper","version":"0.1.0"}\n'
        )

    ok_mono = run_install(
        toml_path=str(REPO_ROOT / "config.toml"),
        env_path=str(tmp_path / "empty.env"),
        project_dir=str(REPO_ROOT),
        home_dir=str(home),
        selected_mode="mono",
        targets=[target],
    )
    assert ok_mono is True
    assert not (plugin_dir / "hooks.json").exists()
    assert (plugin_dir / "hooks" / "zoo-hook.js").is_file()
    assert sorted(p.name for p in (plugin_dir / "agent-hooks").iterdir()) == [
        "dolphin.json",
        "mola.json",
    ]

    mono_snap = backup_root / "20261209010102.tar.gz"
    assert mono_snap.is_file()
    with tarfile.open(mono_snap, "r:gz") as tar:
        names = tar.getnames()
        assert len(names) == len(set(names))
        assert f"{prefix}/plugin.json" in names
        assert f"{prefix}/hooks.json" not in names
        assert f"{prefix}/agent-hooks/beaver.json" in names
        assert f"{prefix}/agent-hooks/dolphin.json" in names
        assert f"{prefix}/hooks/zoo-hook.js" in names
        assert f"{prefix}/agents/dolphin.md" in names
        assert f"{prefix}/subagents/beaver.md" in names
        assert f"{prefix}/agent-skills/beaver-tdd/SKILL.md" in names


def test_antigravity_run_install_backs_up_and_cleans_stale_mcp_config(
    tmp_path, monkeypatch
) -> None:
    """Reinstalling without MCP backs up and removes old mcp_config.json."""
    home = tmp_path / "home"
    plugin_dir = home / ".gemini" / "config" / "plugins" / "zookeeper"
    backup_root = home / ".zoo" / "backups" / "antigravity"

    env_with_mcp = tmp_path / "with_mcp.env"
    env_with_mcp.write_text(
        "\n".join(
            [
                "GITLAB_MCP_URL=https://gitlab.example.test/mcp",
                "GITLAB_ACCESS_TOKEN=glpat-test-secret",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    empty_env = tmp_path / "empty.env"
    empty_env.write_text("", encoding="utf-8")

    target = AntigravityTarget(
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    monkeypatch.setattr(target, "detect", lambda: True)

    stamps = iter(["20261213010101", "20261213010102"])

    class _FakeDatetime:
        @staticmethod
        def now() -> datetime:
            return datetime.strptime(next(stamps), "%Y%m%d%H%M%S")

    monkeypatch.setattr(backup_mod, "datetime", _FakeDatetime)

    assert (
        run_install(
            toml_path=str(REPO_ROOT / "config.toml"),
            env_path=str(env_with_mcp),
            project_dir=str(REPO_ROOT),
            home_dir=str(home),
            selected_mode="poly",
            targets=[target],
        )
        is True
    )
    mcp_file = plugin_dir / "mcp_config.json"
    assert mcp_file.is_file()
    written_mcp = mcp_file.read_text(encoding="utf-8")
    assert "glpat-test-secret" in written_mcp

    assert (
        run_install(
            toml_path=str(REPO_ROOT / "config.toml"),
            env_path=str(empty_env),
            project_dir=str(REPO_ROOT),
            home_dir=str(home),
            selected_mode="poly",
            targets=[target],
        )
        is True
    )
    assert not mcp_file.exists()

    snap = backup_root / "20261213010101.tar.gz"
    assert snap.is_file()
    mcp_member = ".gemini/config/plugins/zookeeper/mcp_config.json"
    with tarfile.open(snap, "r:gz") as tar:
        assert mcp_member in tar.getnames()
        archived = tar.extractfile(mcp_member).read().decode("utf-8")
        assert archived == written_mcp


def test_real_config_mcp_integration_isolates_secrets_and_validates_agy(
    tmp_path,
) -> None:
    """Real config.toml + .env exports mcp_config.json without leaking to TS."""
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join(
            [
                "GITLAB_MCP_URL=https://gitlab.example.test/mcp",
                "GITLAB_ACCESS_TOKEN=secret-gitlab-tok",
                "JIRA_MCP_URL=https://jira.example.test/mcp",
                "JIRA_ACCESS_TOKEN=secret-jira-tok",
                "WIKI_MCP_URL=https://wiki.example.test/mcp",
                "WIKI_BASIC_AUTH=secret-wiki-auth",
                "JSD_MCP_URL=https://jsd.example.test/mcp",
                "JSD_BASIC_AUTH=secret-jsd-auth",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    loaded = load_spec(
        str(REPO_ROOT / "config.toml"),
        str(env_file),
        project_dir=str(REPO_ROOT),
        home_dir=str(tmp_path / "home"),
        selected_mode="poly",
    )
    assert loaded.spec is not None

    captured_payloads: list[dict] = []

    def _spy_compiler(project_dir: str, payload: dict):
        captured_payloads.append(payload)
        return compile_bundle_via_bun(project_dir, payload)

    target = AntigravityTarget(
        compiler=_spy_compiler,
        version_resolver=lambda _dir: ("0.2.21", None),
        plugin_validator=lambda _dir: None,
    )
    plan = target.plan(loaded.spec)
    assert isinstance(plan, InstallPlan)
    assert len(captured_payloads) == 1
    payload_text = json.dumps(captured_payloads[0], ensure_ascii=False)
    for secret in (
        "secret-gitlab-tok",
        "secret-jira-tok",
        "secret-wiki-auth",
        "secret-jsd-auth",
        "gitlab.example.test",
    ):
        assert secret not in payload_text
    assert "mcp" not in captured_payloads[0]
    assert "mcp" not in captured_payloads[0]["runtimeState"]

    assert apply_plan(plan) is None
    plugin_dir = (
        tmp_path / "home" / ".gemini" / "config" / "plugins" / "zookeeper"
    )
    mcp_data = json.loads(
        (plugin_dir / "mcp_config.json").read_text(encoding="utf-8")
    )
    assert mcp_data == {
        "mcpServers": {
            "gitlab": {
                "serverUrl": "https://gitlab.example.test/mcp",
                "headers": {"Private-Token": "secret-gitlab-tok"},
            },
            "jira": {
                "serverUrl": "https://jira.example.test/mcp",
                "headers": {"Authorization": "Token secret-jira-tok"},
            },
            "wiki": {
                "serverUrl": "https://wiki.example.test/mcp",
                "headers": {"Authorization": "Basic secret-wiki-auth"},
            },
            "jsd": {
                "serverUrl": "https://jsd.example.test/mcp",
                "headers": {"Authorization": "Basic secret-jsd-auth"},
            },
        }
    }
    assert "Antigravity MCP: 4 servers" in plan.notices

    if shutil.which("agy") is not None:
        res = subprocess.run(
            [
                "agy",
                "plugin",
                "validate",
                "--strict",
                "--json",
                str(plugin_dir),
            ],
            capture_output=True,
            text=True,
        )
        assert res.returncode == 0, res.stderr or res.stdout
        report = json.loads(res.stdout)
        assert report["components"]["mcpServers"] == 4
        findings = report.get("findings", [])
        for finding in findings:
            assert finding["severity"] == "note"
            assert "no logo" in finding["message"]
