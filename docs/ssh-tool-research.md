# ZooKeeper SSH 远程工具技术调研报告

**日期:** 2026-12-13  
**状态:** 调研完成，待方案拍板  
**适用范围:** ZooKeeper（重点覆盖 OpenCode v2 与 pi，附 Antigravity 能力边界分析）

---

## 1. 背景与核心问题

AI 编程代理在本地工作时，通过内置工具直接调用本地操作系统的文件 API 与本地 Shell 进程。当代码库、构建环境或运维目标位于远端服务器时，未修改的本地工具无法直接访问远端磁盘，也无法在远端环境中执行命令。

为 ZooKeeper 设计 SSH 远程能力，需要解耦并回答两个正交问题：

1. **上层交互与路由**：模型通过什么接口发起远程操作（原生工具透传 `ssh://`、会话级切换、还是新增独立工具）？
2. **底层传输与执行**：本地宿主如何把文件读写、代码检索与命令执行可靠地送到远端主机，并控制安全与性能边界？

本文基于对 `oh-my-openagent`、`oh-my-pi`、OpenCode v2、pi、Antigravity 以及开源 SSH 插件生态的源码与文档核查，系统梳理各路线的能力边界与取舍，并给出适用于 ZooKeeper 的落地架构。

---

## 2. 业界与参考项目现状

### 2.1 四类主流架构模式

在编码代理生态中，远程访问方案按“工具接口位置”和“执行主体位置”分为四类：

```mermaid
flowchart LR
    subgraph M1["模式 A: 本地路径映射 (sshfs / mutagen)"]
        A1["本地宿主内置工具"] --> A2["本地挂载点 / 同步目录"]
        A2 --> A3["远端文件 (SFTP / 异步同步)"]
        A4["本地 bash"] -.->|"仍在本地 OS 执行"| A2
    end

    subgraph M2["模式 B: 内置工具包装 (oh-my-pi / OpenCode v2 / pi)"]
        B1["本地宿主内置工具 (薄包装)"] --> B2{"本地或远端?"}
        B2 -->|"本地"| B3["原内置实现"]
        B2 -->|"远端"| B4["SSH CLI / 远端 Worker"]
        B4 --> B5["远端磁盘与 Shell"]
    end

    subgraph M3["模式 C: 独立工具 / MCP Server"]
        C1["本地宿主"] --> C2["独立 ssh_* / MCP 工具"]
        C2 --> C3["远端 SSH / SFTP"]
    end

    subgraph M4["模式 D: 整宿主远端运行 (VS Code / Antigravity Remote-SSH)"]
        D1["本地薄 UI"] -->|"SSH 隧道"| D2["远端常驻服务端"]
        D2 --> D3["远端内置工具与 Shell"]
    end
```

### 2.2 重点参考项目核查

| 项目 | 交互方式 | 底层传输 | 关键工程特征 |
| :--- | :--- | :--- | :--- |
| **`oh-my-openagent`** | 无面向 Agent 的独立 SSH 工具；远程执行通过 `bunshin-ts` SDK 对接外部闭源守护进程 | 设备纳管使用 OpenSSH CLI 短连接；通用远程走闭源 `omo-device-service` | 设备纳管模块（`ssh-target.ts`）采用参数数组、`--` 分隔符、`-T -o BatchMode=yes`、退出码 `255` 精准分类连接错误，防注入设计干净 |
| **`oh-my-pi`** | 无独立 SSH 工具；内置 `read`/`write`/`edit`/`grep`/`glob`/`find` 原生支持 `ssh://host/path`，命令由内置 `bash` 执行 `ssh` | OpenSSH CLI + `ControlMaster` 复用 | 早期曾使用自动 `sshfs` 挂载，踩坑后彻底放弃；具备 `ControlPath` 所有权检测、`sun_path` 长度预算、POSIX shell 探测、原地覆写保权限、`cksum` 乐观锁编辑 |
| **`pi-mono` / `pi-ssh`** | 覆盖本地 `read`/`write`/`edit`/`bash` 指向单一远端 | OpenSSH CLI + `ControlMaster` | 零新增工具面，适合单机会话，不支持同会话多机并行 |
| **`opencode-remote-code`** | 覆写原生工具；读写走本地镜像目录，搜索与命令走远端 | Node `ssh2`（命令池 + SFTP 池） | 避免重写编辑算法，但本地镜像对远端并发修改敏感 |
| **`classfang/ssh-mcp-server` / `SeSSHion`** | 暴露独立 `exec`、`read`/`write`/`apply_patch`、`transfer` 工具 | Node `ssh2` / Rust `russh` + SFTP | 职责与权限清晰（支持主机与路径白名单），但需新增工具面 |
| **`taigrr/ssh-mcp`** | 暴露 `ssh_send_command`、`ssh_send_keys`、`ssh_get_screen` | SSH PTY + Go `charmbracelet/x/vt` | 服务端渲染虚拟终端屏幕，适合交互式 TUI，不适合常规批处理 |
| **Cline Desktop SSH / `pi-env`** | 本地保留 UI 与大模型调用，远端部署轻量执行代理 | SSH 隧道 + 远端独立二进制 | 兼顾远端原生速度与本地密钥隔离，但要求远端允许落盘执行二进制 |

### 2.3 `oh-my-pi` 放弃自动 `sshfs` 挂载的演进教训

`oh-my-pi` 在 2026-01 最初采用“独立 `ssh` 工具 + 自动 `sshfs` 挂载到 `~/.omp/remote/<host>/`”，让内置文件工具免覆写直接访问远端。但在 2026-06 至 2026-11 的迭代中，项目彻底移除了自动 `sshfs` 挂载并转向 `ssh://` 协议，核心原因如下：

1. **检索与路径补全卡死**：本地 `rg`/`glob`/`find` 或路径不存在时的后缀模糊匹配扫入网络挂载点，产生大量串行网络 `stat()`，造成数分钟阻塞。项目不得不在读取工具和 Rust 文件遍历器中多处硬编码屏蔽 `fuse.sshfs`。
2. **跨平台依赖脆弱与断线假死**：上游 `libfuse/sshfs` 已近乎无人维护。macOS Apple Silicon 下传统 `macFUSE` 需要进入恢复模式降级启动安全策略，`macFUSE 5.x` FSKit 后端与 `sshfs` 适配尚不稳，`FUSE-T` 存在僵尸进程与网络卷权限问题；网络切换或休眠时访问进程易陷入不可中断睡眠（`D` 状态），无法用 `kill -9` 终止。
3. **审批与路径安全边界失效**：远端文件伪装为本地文件后，会绕过远程访问应有的高危审批门禁；远端绝对路径符号链接也会被本地工具错误解析到本机根目录。

---

## 3. 宿主能力与硬边界（OpenCode v2 / pi / Antigravity）

在 ZooKeeper 中，能否对模型透明扩展内置工具，取决于宿主暴露的扩展接口，而非主观设想。源码与官方文档核查结果如下：

| 能力维度 | OpenCode v2（`@opencode/plugin@^2.5.1`） | pi（`@earendil-works/pi-coding-agent@1.4.0`） | Antigravity（CLI `agy` / 插件体系） |
| :--- | :--- | :--- | :--- |
| **覆写/包装内置工具** | **支持**：`ctx.tool.transform` 的 `editor.update(id, fn)` | **支持**：`pi.registerTool` 同名覆盖 `_toolRegistry` | **不支持**：插件仅含 Skills、MCP、Agents、Rules、Hooks |
| **本地路径回退原实现** | **支持**：在回调中保存 `original = tool.execute` 直接透传 | **支持**：保存 `create*ToolDefinition(cwd)` 实例并透传 `.execute()` | 不适用 |
| **Pre-Hook 短路返回正常输出** | **不支持**：`execute.before` 只能改参数/工具名或抛错 | **不支持**：`tool_call` 的 `block: true` 固定生成错误结果 | **不支持**：`PreToolUse` 仅支持门控与参数浅合并（`overwrite`） |
| **Pre-Hook 改写工具名** | 支持（限于当前请求已注册工具） | 不支持 | **不支持**：输出 JSON 无 `toolName` 或重定向字段 |
| **子代理继承覆盖** | 自动继承（共享服务端 `Tool` 服务） | 自动继承（`buildPiSubagentExtension` 复用同一装配链） | 不适用 |
| **宿主自带 Remote-SSH** | 支持 `opencode serve` + `--server <url>` 与 `opencode machine` | 无远程 TUI 附着（`--mode rpc` 为无头 JSONL），远端通常走 `ssh + tmux` | 桌面 App（v2.33.0+）原生内置 Connect over SSH；`agy` CLI 需先手动 `ssh` 上远端再直接运行 |

### 3.1 各宿主关键实现细节

- **OpenCode v2**（注意与社区常见 OpenCode v1 资料区分，v1 无法回退原内置实现）：
  - 内置文件与命令工具名为 `read`（含列目录）、`write`、`edit`、`grep`、`glob`、`shell`（非 `bash`），GPT-5+ 模型会将 `edit`/`write` 切换为 `patch`。
  - 所有内置工具均声明了 `output` Schema；远程分支必须返回匹配结构，否则触发运行时校验失败。
  - 通过 Promise `editor.update` 替换 `shell.execute` 会丢失 `DurableKey` 元数据；普通工具调用不受影响，但启用 Code Mode durable runner 时会报错。
- **pi**：
  - 内置工具名为 `read`、`write`、`edit`、`grep`、`find`、`ls`、`bash`（无 `glob`）。
  - 若采用 `ssh://` 路径，**不可**直接传给内置工厂的 `operations` 选项：`read`/`write`/`edit`/`find`/`ls` 会先调用 `resolveToCwd`，将 `"ssh://host/path"` 拼接为 `"<cwd>/ssh:/host/path"`；`grep` 硬编码调用本地 `rg`。必须在自定义外层 `execute` 入口完成分流。
  - 若采用会话级切换（路径保持标准 POSIX 形态），则无上述路径改写冲突。
  - 覆写时不自定义 `renderCall`/`renderResult` 且返回兼容 `details`，可保留原生 TUI 渲染。
- **Antigravity**：
  - `PreToolUse` 输出仅包含 `decision`、`reason`、`overwrite`（仅顶层浅合并到 `toolCall.args`）与 `permissionOverrides`，无法将 `read_file` 重定向为 MCP 工具。
  - 桌面端 Connect over SSH 与 `agy` CLI 共享同一底层 Go 引擎，但进程模型不同：桌面端是“本地 UI + 远端 `~/.antigravity-hub-server/`”的 C/S 架构，本地浏览器经 SSH 隧道中继完成 OAuth 并将凭据保存于远端主机；远端直接运行的 `agy` CLI 是孤立进程，各主机密钥环相互隔离，因此需要逐机 OAuth（或统一改用 `GEMINI_API_KEY` / Google Cloud ADC）。

---

## 4. 关键技术路线剖析

### 4.1 为什么不将本地路径映射作为通用底座

除 `sshfs` 的稳定性缺陷外，双向同步工具（如 `mutagen`）虽然免除 FUSE 依赖且本地搜索极快，但仍存在三类结构性限制：

1. **只适用单项目目录**：无法覆盖临时查看系统日志、修改 `/etc/` 配置或跨多台主机随手读写。
2. **语义与一致性损耗**：存在 1–2 秒异步同步窗口，远端并发写入易引发冲突停摆，丢失完整 POSIX 权限位，且 macOS 默认大小写不敏感的 APFS 与 Linux ext4 存在文件名碰撞。
3. **执行环境分裂**：文件操作落在本地目录，但原生 `bash`/`shell` 仍在本地 OS 执行，无法使用远端工具链、GPU 与内网环境，且本地映射路径与远端报错路径不一致。

### 4.2 非 PTY 管道执行与 PTY 虚拟终端

普通 SSH 命令执行（`ssh -T`）使用独立的 `stdin`/`stdout`/`stderr` 字节管道，输出无终端控制码，具备准确的退出码与结束边界。

PTY（Pseudo-Terminal，伪终端）在远端分配带固定行列的伪终端设备，使交互式程序（如 `vim`、`htop`、`gdb`、`psql`）认为运行在真实终端中。由于 PTY 输出包含大量 ANSI 控制序列，PTY 虚拟终端工具需要在服务端运行无头终端状态机（如 `charmbracelet/x/vt`），将字节流渲染为纯文本屏幕网格，再向模型提供输入按键与读取屏幕的接口。

PTY 存在四项固有代价：缺少自然的命令结束信号与退出码、`stdout` 与 `stderr` 混流、回显与重绘噪声大、单终端无法并发执行。因此，**默认命令执行应始终使用非 PTY 管道**；偶发交互与后台驻留需求可通过远端 `tmux`（`send-keys` + `capture-pane`）零额外依赖覆盖，仅在明确需要原生交互终端时才将其作为可选能力补充。

### 4.3 纯 OpenSSH CLI 与远端 Rust Worker（`zremote`）

两种底层后端均应调用本机 OpenSSH（`spawn("ssh", [...])`），避免使用 `ssh2` 或 `russh` 协议库——后者对 `~/.ssh/config` 复杂 `Include`、`ProxyJump` 跳板机与桌面 Keychain 兼容性较差。

| 对比维度 | 纯 OpenSSH CLI + `ControlMaster` | 远端 Rust Worker（`zremote`） |
| :--- | :--- | :--- |
| **目标机门槛** | **零落盘、不挑架构**（Linux/macOS/BSD/精简容器全通） | 目标机须允许落盘并执行二进制；需预编译 Linux `x86_64`/`aarch64` 产物（可按低版本 `glibc` 动态链接，如 `gnu.2.17`，或按需选 `musl` 静态链接） |
| **通信机制** | 复用 OpenSSH `ControlMaster` 持久通道逐次执行受控 POSIX 命令 | 通过 SSH stdin/stdout 跑单一 JSON-RPC 长连接（不开端口、不依赖 `AllowTcpForwarding`） |
| **大仓库搜索（`grep`/`glob`）** | 依赖远端是否安装 `rg`/`fd`，缺失时降级 `grep`/`find` | **原生本地速**：内嵌 Rust 搜索与目录遍历库，零文件级网络往返 |
| **长命令与取消控制** | 取消与子进程树清理能力有限 | 远端原生管理进程组，超时或取消时可精确强杀进程树 |
| **维护成本** | 低（纯 TypeScript，无交叉编译与分发链路） | 中（需维护 Rust crate、交叉编译产物与按校验和自动上传更新） |

---

## 5. ZooKeeper 推荐架构与备选方案

暂不将 Antigravity 纳入透明包装范围（必要时可在同一核心上外挂薄 MCP 入口），面向 **OpenCode v2 + pi**，建议将“上层交互路由”与“底层执行后端”彻底解耦。

### 5.1 架构与路由设计

```mermaid
flowchart LR
    subgraph Hosts["宿主适配层 (极薄)"]
        OC["OpenCode v2 (editor.update 包装)"]
        PI["pi (registerTool 包装)"]
        AG["Antigravity 可选 (薄 MCP Server)"]
    end

    subgraph Core["框架无关核心 src/core/ssh/"]
        TOOL["ssh 工具 (connect / disconnect / status)"]
        ROUTER["会话路由与安全校验 (sessionID 隔离)"]
        IFACE["RemoteBackend 接口 (读写 / 搜索 / 执行)"]
    end

    subgraph Backends["可插拔底层后端"]
        B1["后端 1: OpenSSH CLI + ControlMaster (零落盘)"]
        B2["后端 2: Rust zremote (SSH stdio RPC)"]
    end

    OC --> ROUTER
    PI --> ROUTER
    AG --> ROUTER
    TOOL --> ROUTER
    ROUTER -->|"未绑定且本地路径"| LOCAL["宿主原生本地工具"]
    ROUTER -->|"命中远程"| IFACE
    IFACE --> B1
    IFACE --> B2
```

### 5.2 三种上层交互路由对比

| 路由策略 | 工作方式 | 同会话多机并行 | 单机深度开发体验 |
| :--- | :--- | :---: | :---: |
| **方案 1：纯 `ssh://` 协议**（`oh-my-pi` 路线） | 不新增 `ssh` 工具；文件与检索传 `ssh://host/path`，命令由 `shell`/`bash` 执行 `ssh` | **强**（无状态、无竞态，可同时对比本地与多台远端） | 中（每次路径需带前缀，命令需手工拼 `ssh`） |
| **方案 2：会话级切换**（`ssh` 工具 + `zremote`） | 调用 `ssh(connect, host, workdir)` 绑定当前会话；后续原生 `read`/`edit`/`grep`/`bash` 自动转发远端 | **弱**（同会话同一时刻仅绑一台；多机并行需派发多个 `subagent` 或增加 `ssh.exec(host, cmd)`） | **强**（零路径前缀，命令与文件同处远端环境） |
| **方案 3：混合路由**（方案 2 + `ssh://` 覆盖） | 未连接时走本地（写 `ssh://` 走远端）；已连接 `hostA` 时普通路径与 `bash` 走 `hostA`，显式 `ssh://hostB/path` 可跨机读另一台 | **强**（兼容单机附着与临时跨机读写） | **强**（包装层入口仅多一步协议头判断） |

### 5.3 会话附着模式的状态约束

若采用方案 2 或方案 3，必须严格执行以下状态机——**远端通道中断后绝不静默回退到本地执行**，防止模型误改本机文件：

```mermaid
stateDiagram-v2
    [*] --> Local
    Local --> Connecting : ssh.connect(host, workdir)
    Connecting --> Local : 校验或建连失败
    Connecting --> RemoteAttached : zremote 或 ControlMaster 就绪
    RemoteAttached --> RemoteError : 网络中断或远端进程退出
    RemoteError --> RemoteError : read/edit/bash 直接报错，禁止回退本地
    RemoteError --> Connecting : ssh.connect 重新连接
    RemoteError --> Local : ssh.disconnect 显式断开
    RemoteAttached --> Local : ssh.disconnect 或会话结束
```

### 5.4 两条推荐实施路径

- **路径一（体验优先，面向固定 64 位 Linux 开发/GPU 机）**：直接实现 **`tools/zremote`（远端 Rust Worker）+ `src/core/ssh/` 连接池 + 混合路由（方案 3）**。平时用 `ssh connect` 专心连单机，全工具（含 `bash`/`shell`）在远端原生执行；偶发跨机读取直接写 `ssh://host/path`。
- **路径二（轻量优先，分两阶段演进）**：第一阶段用 **纯 OpenSSH CLI + `ControlMaster`** 实现 `RemoteBackend` 与双宿主包装层，零目标机落盘即可全平台可用；第二阶段按同一 `RemoteBackend` 接口补充 `tools/zremote`，在受支持的 Linux 主机上无感升级为本地速检索与原生远端执行。

### 5.5 必须守住的 ZooKeeper 工程红线

1. **配置单源无默认值**：遵循仓库约束，所有超时、主机白名单（`allowed_hosts`）、主机指纹策略（`strict_host_key_checking` 仅允许 `yes` 或 `accept-new`）、大小上限全部配置于 `config.toml` 的 `[runtime.ssh]`，经 `install.py` 写入无密钥的 `~/.zoo/runtime.json`。配置缺失或本机无 `ssh` 时自动跳过装配。
2. **SSH 安全基线**：固定 `-T -o BatchMode=yes` 防止交互挂起；严禁密码入参；严格校验主机名与用户名格式并使用 `--` 分隔选项与目标，防范 `-oProxyCommand` 参数注入；仅退出码 `255` 时按 `stderr` 区分连接/鉴权故障。
3. **文件写入正确性**：远程写入通过 `stdin` 传字节流至同目录 `077` 临时文件；已有常规文件采用原地覆写保留 inode 与权限位，新文件原子 `mv`；编辑前计算远端校验和，写回前在同一命令中复核未变更，冲突直接报错。
4. **多代理隔离与继承**：连接绑定按 `sessionID` 维护；主代理连接远端后，派发的子代理自动继承父会话连接，同时继续受原有 `permissions.deny` 角色权限限制。每次远端工具返回显式标注当前远程上下文（如 `[remote: host:workdir]`）。

---

## 6. 进入实现前的待确认项

1. **落地路径**：直接从路径一（`zremote` Rust Worker）起步，还是先走路径二（纯 OpenSSH 后端）再按需升级？
2. **上层路由**：选方案 1（纯 `ssh://`）、方案 2（纯会话切换）还是方案 3（混合路由）？
3. **目标平台与构建**（若选 `zremote`）：首期仅编译 Linux `x86_64` + `aarch64`（可选低版本 `glibc` 动态链接或 `musl` 静态链接），还是同时包含 macOS 远端？交叉编译倾向 `cargo-zigbuild` 还是 Docker/`cross`？
4. **OpenCode `patch` 工具**：首期是否一并包装 GPT-5+ 模型启用的 `patch` 工具？

---

## 7. 参考来源

### 核查源码模块
- `oh-my-openagent`：`packages/omo-senpi/src/components/omo-sdk/enroll/ssh-target.ts`、`packages/omo-senpi/vendor/bunshin-ts/types/bunshin-ts/src/types.d.ts`
- `oh-my-pi`：`packages/coding-agent/src/ssh/connection-manager.ts`、`packages/coding-agent/src/ssh/file-transfer.ts`、`packages/coding-agent/src/internal-urls/ssh-protocol.ts`、`crates/xfs/src/fs/mounts.rs`
- `opencode`（v2）：`packages/core/src/tool.ts`、`packages/plugin/src/promise/adapter.ts`、`packages/cli/src/commands/handlers/serve.ts`、`packages/core/src/machine/machines.ts`
- `oh-my-opencode-slim`：`src/v2/setup.ts`
- `pi`：`packages/coding-agent/src/core/agent-session.ts`、`packages/coding-agent/src/core/tools/read.ts`、`packages/coding-agent/src/core/tools/grep.ts`、`packages/coding-agent/examples/extensions/ssh.ts`、`packages/env/src/ssh.ts`
- `ZooKeeper`：`src/registry.ts`、`src/tools/fetch.ts`、`src/adapters/opencode/transforms.ts`、`src/adapters/pi/wire.ts`、`src/adapters/antigravity/`、`config.toml`

### 官方文档与开源项目
- Antigravity 文档：[CLI](https://antigravity.google/docs/cli)、[Connect over SSH](https://antigravity.google/docs/ssh)、[Hooks](https://antigravity.google/docs/hooks)、[Authentication](https://antigravity.google/docs/authentication)、[Changelog](https://antigravity.google/docs/changelog)
- pi 扩展文档与示例：[pi-mono extensions](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md)、[ssh.ts](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/ssh.ts)、[pi-ssh](https://github.com/hjanuschka/pi-ssh)
- 开源 SSH 工具与远程方案：[opencode-remote-code](https://github.com/zz6zz666/opencode-remote-code)、[Cline Desktop SSH](https://docs.cline.bot/usage/cline-desktop-ssh)、[classfang/ssh-mcp-server](https://github.com/classfang/ssh-mcp-server)、[0FL01/SeSSHion](https://github.com/0FL01/SeSSHion)、[taigrr/ssh-mcp](https://github.com/taigrr/ssh-mcp)、[Mutagen](https://mutagen.io)
