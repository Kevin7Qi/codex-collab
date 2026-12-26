# codex-collab

[![CI](https://github.com/Kevin7Qi/codex-collab/actions/workflows/ci.yml/badge.svg)](https://github.com/Kevin7Qi/codex-collab/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.3+-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[English](README.md) | [中文](README.zh-CN.md)

在 [Claude Code](https://docs.anthropic.com/en/docs/claude-code) 中与 [Codex](https://github.com/openai/codex) 协作：派发任务、审查代码、并行研究，全程不用离开 Claude 会话。

![demo](.github/assets/demo-zh.png)

codex-collab 是一个 [Claude Code 技能](https://docs.anthropic.com/en/docs/claude-code/skills)，借助 Codex app server 的 JSON-RPC 协议驱动 Codex：从会话的维护、结构化事件的实时推送，到工具调用的审批管控与对话恢复，全部在 Claude 会话内闭环完成。

## 核心优势

- **原生跨会话消息**：工作区 broker 会将 Codex 注册进 Claude Code 的跨会话消息体系，Claude 会话可直接向 Codex 发送消息（`SendMessage`），Codex 也会以消息回复——任务中途还能通过 `collab.consult` 工具向 Claude 提问。热路径上不再经过 CLI。
- **结构化通信**：通过 Codex app-server JSON-RPC 协议通信——当 Codex 的共享 app-server 正在运行时，经由其控制 socket 接入；否则通过 stdio 启动私有实例。每个事件都有完整的类型定义，可解析、可追踪。
- **实时进度反馈**：Codex 工作时实时推送进度，Claude 随时掌握运行状态。
- **一键代码审查**：一条命令即可在只读沙箱中审查 PR、未提交更改或特定 commit。
- **会话复用**：接续先前的会话继续对话，在既有上下文基础上推进，不必从头开始。
- **审批控制**：按需为工具调用配置审批策略，可选自动批准、交互确认、拒绝，或交给 Codex 的 Guardian 自动审查（`--approval auto`）。
- **双向提问通道**：Codex 可在任务中途提问（`ask`），收到回答（`answer`）后继续执行；`next` 会持续等待，直到出现需要处理的事件。问题超时未获回答也不会阻塞任务，Codex 会自行判断并继续。
- **实时可观测**：`run --detach` 将长任务交给分离的运行进程；`follow --watch` 提供专门设计的实时视图，在终端分屏里持续跟踪每一次运行。
- **记忆隔离**：codex-collab 创建的会话默认不进入 Codex 的记忆功能，代理驱动的会话不会改变 Codex 对*你本人*工作方式的认知。可用 `--memory` 重新开启（详见选项说明）。

## 安装

需要 [Bun](https://bun.sh/) >= 1.3.14 和 [Codex CLI](https://github.com/openai/codex)（`npm install -g @openai/codex`）并加入 PATH（Goal 模式、Guardian 与记忆隔离需要 Codex >= 0.142）。已在 Linux（Ubuntu 22.04 与 26.04）、macOS 26、Windows 10 与 Windows Server 2025 上测试通过。

```bash
git clone https://github.com/Kevin7Qi/codex-collab.git
cd codex-collab
```

### Linux / macOS

```bash
./install.sh
```

### Windows

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

安装完成后运行 `codex-collab health` 验证。若提示找不到该命令，说明 `~/.local/bin` 尚未加入 PATH：可以重开终端、添加安装脚本打印的 export 语句，或直接使用完整路径 `~/.local/bin/codex-collab health`。

> [!TIP]
> 安装也可以交给智能体完成。在 Claude Code 之外运行（例如交给 Codex），下次启动 Claude 时技能即已就绪。过程中它会请求写入仓库以外目录的权限。

<details>
<summary>安装位置</summary>

安装脚本会构建一份独立 bundle 和可执行文件 shim：

- **Linux / macOS（`install.sh`）**
  - Claude Code 技能 bundle：`~/.claude/skills/codex-collab/`
  - CLI shim：`~/.local/bin/codex-collab`
  - Codex 侧技能：`~/.codex/skills/claude-collab/`（设置了 `$CODEX_HOME` 时遵循该路径）
  - 可选 exec-policy 规则：`~/.codex/rules/codex-collab.rules`（设置了 `$CODEX_HOME` 时遵循该路径；仅在启用 `codex-rule` 时写入——交互式安装会询问一次，或通过 `codex-collab config codex-rule on` 开启）
- **Windows（`install.ps1`）**
  - Claude Code 技能 bundle：`%USERPROFILE%\.claude\skills\codex-collab\`
  - CLI shim：`%USERPROFILE%\.local\bin\`（`codex-collab.cmd` 与 `codex-collab`，自动加入 PATH）
  - Codex 侧技能：`%USERPROFILE%\.codex\skills\claude-collab\`（设置了 `$CODEX_HOME` 时遵循该路径）
  - 可选 exec-policy 规则：`%USERPROFILE%\.codex\rules\codex-collab.rules`（设置了 `$CODEX_HOME` 时遵循该路径；用 `codex-collab config codex-rule on` 启用）

完成后 Claude 会自动发现该技能，正在运行中的会话同样生效。唯一的例外是首次安装技能：若 `~/.claude/skills/` 此前并不存在，需重启一次 Claude Code，新目录才会被监听。

</details>

### 升级

已安装的 codex-collab 可以自我更新，无需手动执行 `git pull`：

```bash
codex-collab update            # 显示最新版本及更新日志，确认后安装
codex-collab update --check    # 仅查看，不安装
```

`update` 会拉取最新版本，在本地重新构建并重装。任何安装动作都必须先获得同意：交互式终端中为 `y/N` 确认，无终端可询问时则需显式传入 `--yes`。存在新版本时，`run`、`review`、`health` 只会打印一行提示，绝不自行安装。

手动升级依然可行，也是开发模式安装（`install.sh --dev`）唯一的升级方式：

```bash
git pull
./install.sh    # Windows: powershell -ExecutionPolicy Bypass -File install.ps1
codex-collab health
```

<details>
<summary>升级的更多细节</summary>

`update --skip` 可屏蔽某个版本的提示，设置 `CODEX_COLLAB_NO_UPDATE_CHECK=1` 则完全关闭联网检查。本地的 SKILL.md 漂移检查无需联网，始终生效。

当已安装的 SKILL.md 与当前可执行文件或模板集不一致时，`codex-collab skill sync` 会先展示待应用的 diff，确认后写入。

两种升级方式都会替换 skill bundle 和可执行文件 shim。`~/.codex-collab/` 下的配置、模板、会话历史与运行日志均会保留。请将 `~/.claude/skills/codex-collab/` 视为安装脚本管理的目录，其中的手动修改可能在升级时被覆盖。

</details>

<details>
<summary>开发模式</summary>

使用 `--dev` 以符号链接方式安装，源码变更实时生效：

```bash
# Linux / macOS
./install.sh --dev

# Windows（可能需要启用开发者模式或使用管理员终端以创建符号链接）
powershell -ExecutionPolicy Bypass -File install.ps1 -Dev
```

运行 `bun run test:fake-models`，可在无需登录的情况下，用真实的 Codex 与 Claude Code CLI 对接脚本化的本地回环模型 API。它使用 PATH 上的 Git、Bun 和这两个 CLI（若其中的 `codex` 由 npm 安装，还需要 Node.js）；加上 `--install` 可下载并缓存固定版本的 CLI（需要 Node.js，首次运行还需能访问 npm registry）。各场景与局限见[测试工具说明](scripts/fake-models/README.md)。

</details>

### 卸载

```bash
codex-collab uninstall            # 预览并确认；保留 ~/.codex-collab/
codex-collab uninstall --purge    # 同时删除 ~/.codex-collab/（配置、日志与模板）
```

停止后台进程并移除 CLI shim、技能、hooks 与 exec-policy 规则（若有 Codex 回合或启动的 Claude 会话仍在运行则会中止；无终端可询问时传入 `--yes`）。你在 Codex 中的线程、Claude Code 中的对话以及你自己的 Codex hooks 均不受影响。

## 快速开始

```bash
# 向 Codex 提问
codex-collab run "这个项目是做什么的？" -s read-only --content-only

# 代码审查
codex-collab review --content-only

# 恢复会话继续对话
codex-collab run --resume <id> "现在检查错误处理" --content-only

# 长任务：分离运行，在另一个终端分屏实时观看
codex-collab run "大规模重构" --detach --approval auto
codex-collab follow --watch
```

## CLI 命令

| 命令 | 说明 |
|------|------|
| `run "prompt" [opts]` | 新建会话、发送提示、等待完成并输出结果（`run -` 从标准输入读取提示词） |
| `review [opts]` | 代码审查（PR、未提交更改或指定 commit） |
| `threads [--json] [--all]` | 列出会话（`--discover` 扫描 app server 并标注在 app-server 上打开或正在运行的会话，`--session` 只列当前会话期运行过的） |
| `follow [id]` | 在你自己的终端分屏中实时查看运行中的会话。不带 ID 时自动附着到活跃运行；`--watch` 会持续跟踪每一次新运行 |
| `output <id> [--last]` | 查看会话完整日志（`--last`: 只输出最近一轮的结果） |
| `kill <id> [--clear]` | 中断运行中的会话。若存在进行中的 goal 会先暂停；`--clear` 表示直接放弃 |
| `peer [up]` | 查看 Codex 在跨会话消息中的注册状态；`peer up` 启动 broker 并完成注册 |

Codex 用来联系 Claude 的命令（`peers`、`send`、`task`）见[跨会话消息](#跨会话消息)。

<details>
<summary>提问与审批</summary>

| 命令 | 说明 |
|------|------|
| `ask "question"` | 由 Codex 在任务中途调用，向协作者提问并等待回答。`--timeout <sec>` 设置等待时限（默认 600 秒）。超时不视为失败：会提示 Codex 自行判断并继续，随后以 0 退出 |
| `answer <id> "text"` | 回答待处理的问题（`answer <id> -` 从标准输入读取） |
| `questions [id]` | 列出当前工作区待处理的问题；带 ID 时显示完整内容 |
| `next` | 持续等待，直到出现需要处理的事件；完整打印内容及响应方式后退出 |
| `approve <id>` | 批准待处理的请求 |
| `approve --guardian [id]` | 推翻 Guardian 的拒绝决定并放行（不带 ID 时列出待处理的拒绝记录）；在会话下一次运行时生效 |
| `decline <id>` | 拒绝待处理的请求 |

</details>

<details>
<summary>查看与配置</summary>

| 命令 | 说明 |
|------|------|
| `progress <id>` | 查看近期活动（日志尾部） |
| `peek <id>` | 从 app server 查看最近的会话片段 |
| `config [key] [value]` | 查看或设置持久化默认值 |
| `config codex-rule --print` | 打印 Codex exec-policy 规则，但不启用也不安装它 |
| `models` | 列出可用模型 |
| `templates` | 列出可用提示词模板 |

</details>

<details>
<summary>维护</summary>

| 命令 | 说明 |
|------|------|
| `delete <id> [--purge]` | 归档会话（可用 `codex unarchive` 恢复）并删除本地文件；`--purge` 则在服务端永久删除 |
| `clean` | 清理过期日志和失效映射 |
| `skill sync [--yes]` | 当已安装的 SKILL.md 与可执行文件或模板集不一致时重新生成。先打印 diff，确认后才写入 |
| `skill render --host claude\|codex` | 打印生成的 SKILL.md（`claude`：Claude Code 加载、用于与 Codex 协作的技能；`codex`：Codex 加载、用于与 Claude Code 协作的技能）。供安装脚本使用 |
| `update` | 检查是否有新版本，确认后下载安装。详见[升级](#升级) |
| `uninstall [--yes] [--purge]` | 从本机移除 codex-collab，确认后执行；除非你要求一并删除（`--purge`），其记录会保留。详见[卸载](#卸载) |
| `health` | 检查依赖项、登录状态，显示 broker 当前连接的 app-server，并报告 Codex 端技能安装与执行策略状态 |
| `version` | 打印版本号（也可在命令前使用 `-v`/`--version`） |

</details>

<details>
<summary>选项</summary>

**通用**

| 参数 | 说明 |
|------|------|
| `-d, --dir <path>` | 工作目录 |
| `-m, --model <model>` | 模型名称（默认: 自动选择最新可用模型） |
| `-r, --reasoning <level>` | none, minimal, low, medium, high, xhigh, max, ultra（默认: 自动选择模型支持的最高级别，上限为 `xhigh`） |
| `-s, --sandbox <mode>` | read-only, workspace-write, danger-full-access（默认: workspace-write）。`review` 不接受此参数：审查始终以 read-only 运行 |
| `--resume <id>` | （仅 `run`）恢复已有会话 |
| `--approval <policy>` | 审批策略: never, on-request, on-failure, untrusted, auto（默认: never）。`auto`: Codex 的 Guardian 审查器自主批准或拒绝每个请求，绝不阻塞等待人工；决策以 Guardian 进度行的形式实时展示。`review` 不接受此参数：Codex 将审查子代理的审批策略锁定为 `never`，该参数不可能生效 |
| `--memory` | 允许 Codex 的记忆功能学习本次运行创建的会话。默认: 创建的会话会执行 `thread/memoryMode/set mode=disabled`；恢复的会话永不改动（该标记按会话持久保存，你自己创建的会话应继续进入你的记忆）。只作用于 Codex 的*本地*记忆整合（`~/.codex/memories`）；`personality` 属于显式用户配置（非学习所得），不受影响。持久化设置: `config memory true` |
| `--timeout <sec>` | 单轮超时时间，单位秒（默认: 3600，最大 2147483）。存在进行中的 goal 时，该时限约束整个 goal，超时会先暂停 goal 再退出。用于 `ask` 时为回答等待时限（默认 600）；用于 `next` 时为等待上限（默认无限期等待） |
| `--` | 选项结束标记；其后的参数一律视为提示词文本 |

**run**

| 参数 | 说明 |
|------|------|
| `--detach` | 在轮次真正开始运行后立即返回；用 `follow <id>` 观看。任务的生命周期与发起它的 shell 解耦 |
| `--template <name>` | 提示词模板（优先使用 `~/.codex-collab/templates/`，然后使用内置模板） |
| `--goal <objective>` | 在第一轮开始前为会话创建 goal（配合 `--resume` 时替换已有目标）；需要在 `~/.codex/config.toml` 中设置 `goals = true`。仍须提供 prompt：prompt 是第一轮的指令，goal 则是贯穿全程的目标。配合 `--template collab` 时，目标末尾会附加一行 ask 通道说明；由于目标文本会在每个后续轮次重新注入，这条说明在整个 goal 期间始终有效。`review` 不接受此参数：审查是临时会话上的单轮任务 |
| `--budget <tokens>` | `--goal` 的 token 预算。请预留充足余量：用量按每轮的完整上下文计算，即使很小的一轮也可能消耗约 6 万 token。`review` 不接受此参数 |
| `-` | 从标准输入读取提示词 |

**review**

| 参数 | 说明 |
|------|------|
| `--mode <mode>` | 审查模式: pr, uncommitted, commit, custom |
| `--ref <hash>` | 指定 commit 哈希（配合 `--mode commit`） |
| `--base <branch>` | PR 审查的基准分支（默认: 自动检测默认分支） |

**follow**

| 参数 | 说明 |
|------|------|
| `-w, --watch` | 运行结束后不退出，继续跟踪每一次新运行（Ctrl-C 停止） |

**skill 与 update**

| 参数 | 说明 |
|------|------|
| `--yes` | 跳过确认直接应用——供非交互式会话使用的显式同意标志 |
| `--check` | （update）仅显示最新版本及更新日志，不安装 |
| `--skip` | （update）屏蔽针对当前最新版本的更新提示；更新的版本发布后会再次提示 |

**列表与输出**

| 参数 | 说明 |
|------|------|
| `--json` | 对支持的命令输出 JSON（`threads`、`peek`、`peers`、`tasks`、`task status\|wait\|result`） |
| `--all` | 列出全部会话，不限制显示数量 |
| `--discover` | 从 Codex app server 查询本地索引中没有的会话 |
| `--limit <n>` | 限制 `threads` 或 `peek` 显示的条目数 |
| `--full` | 在 `peek` 输出中包含所有条目类型（默认只显示消息） |
| `--content-only` | 隐藏进度输出；配合 `output` 时仅返回正文内容 |
| `--last` | （output）只输出最近一轮的结果，而非整个会话历史（隐含 `--content-only`） |
| `--session` | （threads）只列当前会话期运行过的会话 |

</details>

<details>
<summary>退出码</summary>

`run` 与 `review`：

| 退出码 | 含义 |
|--------|------|
| `0` | 完成 |
| `1` | 失败 |
| `3` | 超时；进行中的 goal 会先被暂停（可恢复） |
| `4` | 被中断（`kill`） |
| `5` | 因等待审批而中止，审批请求已失效。请用更长的 `--timeout` 恢复任务或重新运行审查；`run` 也可用 `--approval auto`。 |
| `6` | broker 占用且无可用回退；瞬态问题，可重试 |
| `7` | goal 因受阻或用量/预算达到上限而结束；用 `run --resume` 恢复并给出指引，或用 `kill --clear` 放弃 |
| `8` | 该线程被其他 Codex 进程持有（桌面应用或终端会话）——等其释放或在相应界面关闭即可，不会丢失数据 |

`next`：`0` 收到事件（内容完整打印到标准输出）、`3` `--timeout` 时限内没有事件、`10` 工作区空闲（没有运行中的任务，也没有待处理的事件）。

</details>

<details>
<summary>Goal 模式</summary>

在 `~/.codex/config.toml` 中设置 `goals = true` 后，goal（由 Codex 在任务中途自行创建，或用 `run "首轮指令" --goal "objective" [--budget <tokens>]` 显式设置）会让 app server 不断启动后续轮次，直到目标完成；`run` 会在同一份运行记录和日志中跟踪整个 goal，退出码反映 goal 的最终状态。目标文本会在每个后续轮次重新注入；内容较复杂的目标，可以改为指向仓库中的规格或计划文档。`threads` 会显示每个会话最新的 goal 状态（`[goal active: 45k/100k tokens]`）。

</details>

## 跨会话消息

同一工作区的 Claude 与 Codex 会话可互发消息，macOS 和 Linux 需要 Claude Code ≥ 2.1.224；Windows 需要 Claude Code ≥ 2.1.239。

```bash
codex-collab peer up      # 启动 broker 并注册 Codex；单独执行 `peer` 查看状态
```

<details>
<summary>在 Claude 中联系 Codex</summary>

执行 `peer up` 后，`ListAgents` 列出 `codex(myproject-a1b2c3)`——向它发消息即可派发任务，Codex 完成后将结果回传。首行写 `topic: <name>` 可开启或接续某个主题，多个主题可并行；亦可在首行设置 `model:`、`effort:`、`timeout:`、`sandbox:`、`approval:`。执行中 Codex 可向 Claude 提问，无人应答时自行继续。

</details>

<details>
<summary>在 Codex 中联系 Claude</summary>

在 Codex 会话中，`codex-collab send <name> "message"` 将消息作为一项任务交给工作区内的某个 Claude Code 会话并等待回复（默认 600 秒）。等待时限只约束命令本身：发出后四小时内到达的回复同样会被保存，可用 `task wait` / `task result` 取回（退出码 0 已回复、3 仍在进行、5 停在确认提示、1 不会再有回复：失败、会话已结束或任务过期）。对于由 `send` 启动的会话，它停在你可通过 Remote Control 应答的提示上等待的时间不计入这四小时；你应答之后，它至少还有 `linger` 秒用于回复。无存活会话时 `send` 自动启动后台会话，空闲 60 分钟后停止。每次 `send` 与 `peers stop` 需经审批，`config codex-rule on`（实验性）可免除。安装脚本安装的 `claude-collab` 技能为 Codex 描述了这些命令。

每个 Codex 线程都从自己唯一的地址 `codex(<thread>-<workspace>)` 发出消息；只要与它交流过的某个 Claude Code 会话仍在运行，且每天至少有消息经过它（`config address-idle`；线程下一次 `send` 会重新打开它），这个地址就一直有效：Claude 在这里回复，之后也可以随时把该线程需要知道的事写到这里。到达的消息都为该线程保存，并出现在 `send` 与 `task` 的输出中；开启 `config codex-hook on` 后，还会在该线程自己的轮次中送达（每次工具调用之后、轮次即将结束时，或随你的下一条消息）；开启 `config codex-wake on`（需要 `codex-hook`）后，若该线程在 Codex 的共享 app-server 上处于空闲，或没有任何 app-server 持有它且 codex-collab 最近一次在其上运行的是任务（审查不算，此时以一次分离运行恢复），则会为它新开一个轮次送达。

| 命令 | 说明 |
|------|------|
| `peers [--all] [--json]` | 列出当前工作区内存活的 Claude Code 会话 |
| `send [<peer>] "message"` | 将消息作为一项任务交给某个会话并等待回复（`--no-wait` 在送达后即返回任务 ID；`--file <path>` 从文件读取消息，由 Codex 执行时只读取该 Codex 会话工作目录内的文件；`send -` 从标准输入读取） |
| `task status\|wait\|result <id>` | 查看任务状态、等待其回复或打印回复 |
| `tasks` | 列出本工作区发出的任务 |
| `messages [<id>]` | Claude Code 会话发给本 Codex 线程的消息，或完整打印其中一条 |
| `peers stop [<peer>]` | 停止由 codex-collab 启动的会话（对话内容保留）；非其启动的会话会被拒绝 |

</details>

## 默认值与配置

默认情况下，codex-collab 自动选择**最新模型**（以 app server 的默认模型为起点，沿升级链向上查找，并在存在 `-codex` 变体时优先选用）及该模型支持的**最高推理级别，上限为 `xhigh`**。无需配置，新模型发布后自动更新。

`max` 与 `ultra` 两个级别不会被自动选中，需显式启用：单次运行使用 `-r max` / `-r ultra`，或通过 `codex-collab config reasoning` 设为默认值。

使用 `codex-collab config` 持久化覆盖默认值：

```bash
codex-collab config                     # 查看当前配置
codex-collab config model gpt-5.6-sol   # 设置默认模型
codex-collab config reasoning high      # 设置默认推理级别
codex-collab config model --unset       # 取消单个设置（恢复自动检测）
codex-collab config --unset             # 取消所有设置
```

可配置项: `model`、`mode`、`server`、`reasoning`、`sandbox`、`approval`、`timeout`、`memory`、`spawn`、`linger`、`spawn-model`、`spawn-effort`、`spawn-models`、`spawn-autocompact`、`spawn-resume`、`spawn-trust`、`codex-rule`、`codex-hook`、`codex-wake`、`address-idle`

codex-collab 自身不会读取项目中的 `.env`，项目自身的程序照常读取。

**实验性功能：** `codex-rule`、`codex-hook` 与 `codex-wake` 默认关闭。开启后，`codex-rule` 使任何 Codex 会话执行 `codex-collab send` 与 `peers stop` 时都无需审批，`codex-hook` 在 Codex 线程自己的轮次中把 Claude 发来的消息交给它，`codex-wake` 则为此新开一个轮次（详见下文）。

<details><summary><code>mode</code> 与 <code>server</code></summary>

`mode` 控制 codex-collab 与 Claude 的通信方式：`auto`（默认）在平台支持时采用跨会话消息，否则走命令行路径；`peer` 强制使用跨会话消息；`cli` 则让 Claude 只使用命令行。Codex 的 `send` 在任何模式下都可用。修改后执行 `codex-collab peer up` 使之生效。

`server` 控制 broker 连接 Codex app-server 的方式：`auto`（默认）在共享 app-server 运行时（`codex app-server daemon start`）接入，否则启动私有实例；`shared` 强制使用共享 server；`private` 始终启动私有实例。`health` 显示当前连接的类型。修改后执行 `codex-collab peer up` 使之生效；`CODEX_COLLAB_SERVER` 可在单次调用中覆盖此设置。接入共享 server 时，轮次会实时显示在终端 `codex` 中，以及通过 SSH 连接到本机的 Codex 应用中。

</details>

<details><summary>Codex 启动的会话：<code>spawn</code>、<code>linger</code>、<code>spawn-*</code>、<code>codex-rule</code>、<code>codex-hook</code>、<code>codex-wake</code></summary>

`spawn`（默认 `on`；`--no-spawn` 可逐次覆盖）决定 `send` 在无存活会话时是否启动后台 Claude Code 会话。`linger` 是该会话可空闲多少秒后被停止（默认 3600）；此外，会话启动四小时后，只要手头没有工作、也没有任务在等它，同样会被停止；但只要你能通过 Remote Control 访问该会话，就不会因此被停止。被停止的会话保留其对话：在其停止后约一个月内，点名该会话的 `send` 会恢复它。未点名且没有存活会话时，`send` 指的是工作区的默认会话：若它在 `spawn-resume` 秒之内停止（默认一周；`off` 表示从不恢复）则恢复，否则新启动。`send --new` 则会新建一个会话，即使你自己的会话正在运行也可以，且绝不会把消息发给你的会话；`codex-collab send --help` 列出了每种 `send` 写法会发给哪个会话。

一个工作区（一个 git 仓库，每个 worktree 各算一个；不在仓库中时则是文件夹本身）有上述默认会话 `claude(<workspace>-…)`，旁边还可以有 Codex 启动的任意多个带标签的会话：`send --new --name <label> "…"` 会启动 `claude(<workspace>-<label>-…)`，这样两项互不相关的任务可以各有自己的上下文。标签由小写字母、数字和连字符组成，以字母开头，最长 16 个字符。之后可用标签指代该会话（`send <label> "…"`、`peers stop <label>`），也可用曾发给它的任务的 id（`send <task-id> "…"`）；`codex-collab peers` 会列出已停止的会话以及各自的恢复方式。

Codex 可通过 `send --model <model> --effort <level>` 逐条消息指定模型与推理强度；`spawn-model` 与 `spawn-effort` 设置 Codex 未指定时启动或恢复的会话所用的模型与推理强度。若发给一个由 codex-collab 启动、正处于空闲且运行在其他选择上的会话，它们会让该会话带着原有对话在新的选择上重新启动；正在轮次中的会话会被拒绝并说明原因，而你自己的会话始终保持你的选择。未设置时，模型沿用你的 Claude Code 默认值，推理强度为 `high`；`spawn-effort auto` 让推理强度也沿用你的 Claude Code 设置。`codex-collab models --claude` 列出可选项：各档位别名 `fable`、`opus`、`sonnet`（始终指向该档位的最新模型），以及你在 `spawn-models` 中列出的完整模型名（逗号分隔，如 `claude-opus-4-6`）。无论是否列出，任何模型名都可用于 `--model`。

自动启动的会话以 Claude Code 的 `auto` 权限模式运行，直接编辑与 Codex 共享的工作目录，并在上下文达到 `spawn-autocompact` 时自行压缩（100k–1M tokens，或 `auto` 沿用 Claude Code 自身的窗口；默认 500k）。这些设置只传给该会话（`claude --settings`），你自己的会话仍沿用你的设置，包括你已关闭的自动压缩。若所选模型不支持 `auto` 模式，`send` 会发现会话停在无人应答的确认提示上，将其停止并如实说明；下一次 `send` 会以其指定的模型恢复该对话。你能通过 Remote Control 应答的提示（例如你操控会话时它向你提出的问题）会留给你处理；若超过 `linger` 秒仍无人应答，会话同样会被停止。

自 Claude Code 2.1.281 起，后台会话只能在你已于 Claude Code 中信任的文件夹或其子文件夹内启动；在 git 仓库内，受信任的上级文件夹只在仓库根目录以内有效。在其他位置（例如 `/tmp` 下新建的文件夹），`send` 会被拒绝，并说明文件夹与原因；在该处运行一次 `claude` 并接受信任提示后即可使用。`codex-collab health` 会显示当前文件夹是否受信任。

`spawn-trust`（`off` / `codex`，默认 `off`）可为你已在 Codex 中信任的文件夹省去这一步。设为 `codex` 后，当 Claude Code 拒绝一个 Codex 已信任的文件夹（该文件夹本身或其所在仓库，含 worktree；信任其上级文件夹不算）时，`send` 会在 `~/.claude.json` 中将其标记为受信任，效果与在该处接受 Claude Code 的信任提示相同，然后启动会话。此后该文件夹的 Claude Code 设置、hooks 与 MCP 服务器都以你的账户运行。只有你本人能开启此项：在 macOS 与 Linux 上，安装程序会询问一次；由 Codex 执行的 `config spawn-trust codex` 会被拒绝。主目录不会以这种方式被信任，因为 Claude Code 从不保存对主目录的信任。

`codex-rule`（`on` / `off`，默认 `off`）写入或移除一条 Codex exec-policy 规则，使 Codex 执行 `codex-collab send` 与 `codex-collab peers stop` 时无需逐次审批；`off` 或 `--unset` 即可移除。Codex 只对单条普通命令应用该规则：带重定向、heredoc 或管道的写法（`send - < task.md`）是一段 shell 脚本，Codex 仍会先征求同意；`send --file task.md` 则保持为普通命令。开启后，任何 Codex 会话——包括受其所读取内容引导的会话——都可以向你的 Claude Code 会话发送消息、启动会话，并停止由其启动的会话。macOS 和 Linux 上，安装脚本会在交互式终端中询问一次并记录选择。Windows 上请运行 `codex-collab config codex-rule on` 手动开启。

`codex-hook`（`on` / `off`，默认 `off`）在 Codex 的 `~/.codex/hooks.json`（或 `$CODEX_HOME/hooks.json`）中、你自己的 hooks 之后添加三个 hook；`off` 或 `--unset` 只移除这三个；你的 hooks 保持原有位置，Codex 对它们的信任依赖于此。每次工具调用之后、轮次即将结束时，以及你给线程写消息时，它们把 Claude Code 会话发给该线程、而它尚未看到的消息交给它，每条只交一次；`send`、`task` 或 `messages` 已经打印过的消息视为已看到，开启 hook 时邮箱中已有的消息也是如此。若在轮次结束时交付，该轮次会继续，让 Codex 处理收到的内容。任务未得到回复就结束时，或会话的轮次因错误中止而任务仍未结束时，线程同样会收到通知。这些 hook 运行前，Codex 会先请你确认信任。只要 Codex 在过去一小时内在某个线程中运行过它们，且此后它们在文件中的位置和内容都没有变化，`send` 就会告诉该线程回复会自行送达，Codex 无需再去查看；`health` 会显示 Codex 上次运行它们的时间。一条 hook 容纳不下的长消息会被截断，并附上 `codex-collab messages <id>` 以打印全文。

`codex-wake`（`on` / `off`，默认 `off`）：当某个 Claude Code 会话在 Codex 线程空闲时给它发来消息，codex-collab 会以该消息在线程上新开一个轮次，沿用线程自己的设置。它需要 `codex-hook`，适用于在 Codex 共享 app-server 上处于空闲的线程（通过 SSH 使用的 Codex 应用，或接入 `codex app-server daemon` 的终端 `codex`），以及没有任何 app-server 持有、且 codex-collab 最近一次在其上运行的是任务（审查不算）的线程（以一次分离运行恢复）。在使用本地文件的 Codex 应用中打开的线程无法从外部触达，会在其下一个轮次收到消息。

`address-idle`（秒数或 `off`；默认 86400，即一天）：Codex 线程的地址在无任何消息经过时——没有发给它的消息、线程没有 `send`、也没有任务在等待回复——保持打开的时长。到时它会像与之交流过的 Claude Code 会话都已结束时那样关闭；线程下一次 `send` 会在同一个 socket 上重新打开它。`off` 表示只要这样的会话仍在运行就一直保持。

</details>

优先级: `CLI 参数 > 配置文件 > 自动检测`

配置存储于 `~/.codex-collab/config.json`。

## 参与贡献

欢迎贡献！开发环境搭建及贡献流程详见 [CONTRIBUTING.md](CONTRIBUTING.md)。本项目遵循 [Contributor Covenant](CODE_OF_CONDUCT.md) 行为准则。

## 相关链接

如果只需更轻量的交互，不妨试试官方的 [Codex MCP server](https://developers.openai.com/codex/guides/agents-sdk)。OpenAI 也提供了官方的 [Claude Code Codex 插件](https://github.com/openai/codex-plugin-cc)，以斜杠命令为主，需要你自行调用。codex-collab 要你做的更少：把需求用自己的话说给 Claude，它会在后台调用 Codex，再把结论带回给你。

感谢 [LINUX DO](https://linux.do/) 社区的反馈与支持。
