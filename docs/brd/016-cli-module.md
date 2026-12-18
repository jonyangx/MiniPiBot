# BRD-016 CLI 模块重构与命令体系完善：模块化收口、命令迁移与全生命周期本机运维

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-12-03，macOS 全绿：tsc 干净 + 既有套件与新增 CLI 测试通过）** |
| 日期 | 2026-12-03 |
| 目标用户 | MiniPiBot 运营者、本机终端操作员、自动化运维脚本 / CI |
| 需求一句话 | 将散落在 `src/cli/cli.ts`、`src/config/setup-cli.ts`、`src/ops/pi-runtime.ts` 及聊天侧的运维操作命令统一收口至独立、模块化的 `src/cli/`；建立零重型依赖的命令注册表与按需懒加载机制；补齐日志、更新、工作区、沙箱、技能、记忆、会话、审批、单轮问答等本机 CLI 能力，让运营者无需进入聊天即可通过 `minipibot` CLI 完成全生命周期管理 |
| 架构边界 | `src/cli/` **只做命令解析、参数校验、交互确认、输出渲染（文本 / `--json`）与退出码映射**；全部业务规则与状态读写留在 `src/{ops,config,chat,gateway,agent}/` 领域层，与聊天侧 slash 命令共享底层实现，杜绝双轨逻辑漂移 |
| 关联 | [src/cli/cli.ts](../../src/cli/cli.ts)、[src/config/setup-cli.ts](../../src/config/setup-cli.ts)、[src/ops/pi-runtime.ts](../../src/ops/pi-runtime.ts#L290-L313)、BRD-006 R6（`config.json`）、BRD-011（记忆）、BRD-012（自修复）、BRD-013（跨平台服务）、BRD-015（Gateway） |

## 1. 背景与反思结论

MiniPiBot 当前已通过 `bin/minipibot.js` 和编译二进制提供 `minipibot` CLI，但随着功能不断演进（工作区、沙箱、工作单、审批、分层记忆、技能管理、A2A/MCP Gateway、自我进化），CLI 暴露出四个明显短板：

1. **命令实现分散，CLI 模块名不副实**：`src/cli/` 下仅有 [cli.ts](../../src/cli/cli.ts)（374 行单体 switch + `TerminalChat` + 内联 `runChat` + 硬编码 `USAGE`）和 [bin-entry.ts](../../src/cli/bin-entry.ts)；而 `setup` 系列命令解析与 `console.log` 放在 [src/config/setup-cli.ts](../../src/config/setup-cli.ts)，`pi` 系列命令解析与打印放在 [src/ops/pi-runtime.ts:290-313](../../src/ops/pi-runtime.ts#L290-L313)。
2. **大量能力「只能在企微聊，不能在终端管」**：更新（`/update`）、清会话（`/clear`）、技能安装与版本管理（`/skill`）、记忆查删与索引重建（`/memory`）、审批列表清理（`/approvals`）、工作单查询取消（`/task`）、工作区与沙箱配置（`workspaces.json`/`sandbox.json`）、日志查看（`logs`）在 CLI 侧全部缺失，运营者只能手工改 JSON 或打开企微发消息。
3. **短命命令静态全量加载（Pi 4 冷启动浪费）**：[cli.ts:6-36](../../src/cli/cli.ts#L6-L36) 在文件顶层静态导入了 `serve.ts`、`assembly.ts`、`session.ts`、`router.ts`、`skill-reflection.ts` 等重型模块图——即使只是执行 `minipibot help`、`minipibot status` 或 `minipibot setup config`，也要解析整套服务端代码树。
4. **缺少统一 CLI 工程约定**：无子命令 `--help`（`minipibot setup --help` 会报未知参数）、无 `--json` 机器可读输出、无全局 `--state-dir` 选项、无统一参数解析与退出码语义、旧命令风格分裂（`setup --set` vs `setup job add`）。

## 2. 现状盘点（代码核实）

| 能力域 | 现状入口 | 代码位置 | 差距与痛点 |
|---|---|---|---|
| 服务启停 | `start / run / stop / restart / status` | [cli.ts:347-358](../../src/cli/cli.ts#L347-L358)、[service.ts](../../src/ops/service.ts) | `status` 仅输出「运行中 (pid)」或转 `systemctl`，不含版本/运行态/通道/Gateway 摘要；无 `logs`、无 `update`、无 `version` |
| 配置与安装 | `setup [--set\|job\|hook\|channel\|config]` | [setup-cli.ts:45-72](../../src/config/setup-cli.ts#L45-L72) | 位于 `src/config/` 而非 `src/cli/`；缺少 `workspace`、`sandbox`、`gateway`、`project` 管理；配对指令 `setup channel wecom pair` 嵌套 4 层；`setup --help` 报错 |
| 私有 Pi 运行时 | `pi install\|remove\|update\|uninstall\|list` | [pi-runtime.ts:290-313](../../src/ops/pi-runtime.ts#L290-L313) | CLI 参数解析与打印混在运维库文件中；无 `--json` 与子命令 `--help` |
| 体检 | `doctor [--fix]` | [cli.ts:181-209](../../src/cli/cli.ts#L181-L209)、[doctor.ts](../../src/ops/doctor.ts) | 仅人类文本输出，无法 `--json` 接入监控/CI；`printChecks` 写死在 `cli.ts` |
| 终端对话 | `chat`（交互 REPL） | [cli.ts:87-313](../../src/cli/cli.ts#L87-L313) | 仅交互模式，无法非交互单轮问答（`ask`）或管道输入；`TerminalChat` 与 `cli.ts` 耦合 |
| 技能 / 记忆 / 会话 / 审批 / 任务 | 仅聊天 slash 命令（`/skill`、`/memory`、`/clear`、`/approvals`、`/task`、`/evolution`） | [commands.ts](../../src/chat/commands.ts)、[memory-command.ts](../../src/chat/memory-command.ts)、[task-workorder.ts](../../src/chat/task-workorder.ts) | 无对应 CLI 命令；无定时任务手动试跑（`job run`）；维护期无法脱离企微排查与清理 |

## 3. 缺口分析

| 编号 | 缺口 | 后果 | 对应需求 |
|---|---|---|---|
| G1 | 无模块化命令注册表与懒加载机制 | 每加一个命令都往 `cli.ts` 塞 switch 与顶层 import，文件膨胀且 Pi 4 上短命命令启动慢、内存高 | R1 |
| G2 | CLI 逻辑散落跨模块（`config/`、`ops/`） | 边界模糊，难以统一参数解析、帮助文档、退出码与输出格式 | R2 |
| G3 | 核心运维命令缺失（`update`、`logs`、`version`、富 `status`） | SSH 登录树莓派后仍要手工找日志路径或去企微发 `/update` | R3 |
| G4 | 配置对象覆盖不全（无 `workspace`、`sandbox`、`admin` 管理） | 运营者必须手工编辑 `workspaces.json`/`sandbox.json`，易出错且绕过 schema/路径校验 | R4 |
| G5 | 缺非交互单轮执行（`ask`） | 无法把 MiniPiBot 接入本机 shell 管道、cron 诊断脚本或快捷命令 | R5 |
| G6 | 业务域本机运维入口缺失（`skill`/`memory`/`session`/`approval`/`task`/`job run`） | 企微离线或排障期间无法在本机查看/清理会话、审批、记忆索引或手动试跑定时任务 | R6 |
| G7 | 缺少机器可读输出与破坏性操作保护 | 无法用 `--json` 写监控脚本；自动化调用清空类命令缺乏 `--yes` 护栏 | R1、R8 |
| G8 | 后续 BRD（Gateway / 自修复 / 跨平台）无统一 CLI 挂载规范 | 各自新增顶层命令会导致命名混乱、帮助信息过期 | R7 |

## 4. 目标模块结构与命令树

### 4.1 `src/cli/` 模块布局

```text
src/cli/
├── index.ts                # 主入口 main(argv)：全局参数解析 → 懒加载分发 → 退出码收口
├── bin-entry.ts            # 编译二进制入口薄壳（调用 index.ts 的 main）
├── framework.ts            # 零依赖轻量 CLI 框架：CliCommand 定义、argv/flag 解析、子命令 --help 自动生成、退出码常量
├── output.ts               # 统一输出通道（stdout/stderr 注入、表格/列表渲染、--json 封套、脱敏掩码）
├── terminal-chat.ts        # 从 cli.ts 拆出的 TerminalChat REPL（可独立单测）
└── commands/
    ├── service.ts          # start / run / stop / restart / status / logs / update / version
    ├── chat.ts             # chat（交互 REPL）+ ask（非交互单轮/管道）
    ├── doctor.ts           # doctor [--fix] [--json]
    ├── pi.ts               # pi install/remove/update/uninstall/list（从 pi-runtime.ts 迁出 CLI 层）
    ├── setup.ts            # setup 兼容入口（从 config/setup-cli.ts 迁入，转发到各领域命令）
    ├── config.ts           # config / model / channel / admin / workspace / sandbox / job / hook
    ├── skill.ts            # skill list/install/show/remove/versions/rollback
    ├── memory.ts           # memory status/list/search/clear/reindex
    ├── ops-state.ts        # session list/clear、approval list/clear/revoke、task list/status/cancel
    ├── evolution.ts        # evolution list/forget（预留 reflect 挂载点，对齐 BRD-012）
    └── gateway.ts          # gateway status/mcp-stdio（对齐 BRD-015）
```

> **依赖方向不变量**：`src/cli/commands/*` 只允许单向依赖业务模块（`src/ops/`、`src/config/`、`src/chat/`、`src/gateway/`、`src/infra/`）；**业务模块禁止反向导入 `src/cli/`**。

### 4.2 命令树总览（兼容旧语法 + 一致的「名词 动词」体系）

| 分组 | 命令 | 说明 | 分期 |
|---|---|---|---|
| **服务与系统** | `start` / `run` / `stop` / `restart` / `status` / `logs` / `update` / `version` / `doctor` | 服务全生命周期、日志跟踪、本机更新、版本与体检 | P0 |
| **配置与资源** | `config` / `model` / `channel` / `admin` / `workspace` / `sandbox` / `job` / `hook` / `pi` | 统一「名词 动词」管理（同时 100% 兼容旧 `setup ...` 语法） | P0 |
| **对话与脚本** | `chat` / `ask` | 交互终端 REPL + 非交互单轮/管道问答 | P0(`chat`) / P1(`ask`) |
| **能力与状态** | `skill` / `memory` / `session` / `approval` / `task` / `evolution` | 与聊天侧能力对等的本机运维与排障命令 | P1 |
| **跨模块预留** | `gateway`（BRD-015） / `reflect`（BRD-012） / `service`（BRD-013） | 统一挂载点，保持命名与全局参数一致 | P1/P2 |

## 5. 需求条目与验收标准

### R1 轻量 CLI 框架与按需懒加载（P0，治 G1、G7）

**需求。**

1. **零重型外部依赖**：自研轻量 `src/cli/framework.ts`（不引入 `commander`/`yargs`/`oclif` 等外部包），提供声明式 `CliCommand` 接口（`name`、`aliases`、`summary`、`usage`、`options`、`subcommands`、`needsConfig`、`load: () => Promise<Handler>`）。
2. **命令级按需懒加载**：`index.ts` 只导入 `framework.ts` 与轻量命令元数据表，匹配到具体命令后才动态 `await import(...)` 对应命令模块。执行 `help`、`version`、`status`、`logs`、`config`、`doctor`（无深度探测或离线项）等短命命令时，**绝不加载 `serve.ts`、WeCom SDK 或 Pi SDK**。
3. **统一全局选项**：所有命令支持：
   - `-h, --help`：任一级命令（如 `minipibot setup --help`、`minipibot skill install --help`）自动渲染结构化用法，退出码 0；
   - `-v, --version`：打印版本信息；
   - `--state-dir <path>`：等价于临时覆写 `MINIPIBOT_STATE_DIR`（优先级高于环境变量，方便多实例运维与测试）；
   - `--json`：输出稳定 JSON 载荷（含 `{ ok, data }` 或 `{ ok: false, error }`），便于脚本与监控解析；
   - `-q, --quiet`：静默非必要提示。
4. **统一退出码契约**：
   - `0`：成功；
   - `1`：运行时错误 / 操作失败；
   - `2`：参数错误 / 未知命令或选项（同时打印对应命令用法提示）；
   - `3`：`status` 检测到服务未运行（保持 LSB 约定）或 `doctor` 存在 `error` 级项。

**验收。** 单测验证全局 flag 解析、子命令 `--help` 自动生成、未知选项返回退出码 2、`--state-dir` 优先级覆盖；冷启动测试断言执行 `minipibot version` 与 `minipibot help` 时未加载 `src/ops/serve.ts` 与 Pi SDK。

### R2 存量命令迁移与 100% 向后兼容（P0，治 G2）

**需求。**

1. **迁移 `src/config/setup-cli.ts`**：将 CLI 分发与渲染逻辑迁入 `src/cli/commands/setup.ts` 与 `src/cli/commands/config.ts`，`src/config/` 仅保留纯配置读写与校验函数（`config.ts`、`runtime-config.ts`、`setup.ts`、`pairing.ts`）。
2. **拆分 `src/ops/pi-runtime.ts` 的 CLI 层**：将 `runPiCommand` 的参数解析与 `console.log` 迁入 `src/cli/commands/pi.ts`，`pi-runtime.ts` 回归纯运行时安装/切换/卸载库。
3. **拆解 `src/cli/cli.ts`**：`TerminalChat` 抽至 `src/cli/terminal-chat.ts`，`doctor` 渲染抽至 `src/cli/commands/doctor.ts`，服务启停抽至 `src/cli/commands/service.ts`；`bin/minipibot.js` 与 `src/cli/bin-entry.ts` 指向新入口 `src/cli/index.ts`（`scripts/build-bin.sh` 同步更新，并保留 `serveForever()` 永不 resolve 约定防止编译二进制自杀）。
4. **旧命令全兼容**：所有既有命令形态（含 `setup --set/--add-provider/--add-model/--import-models/--remove`、`setup channel wecom pair <code>`、`setup job add/remove`、`setup hook add/remove`、`setup config --show/--set/--unset`、`pi install/remove/update/uninstall/list`、`doctor --fix`、`start/run/stop/restart/status/chat/help`）**行为与参数向后兼容**，既有 CLI 测试全绿。

**验收。** 原有 `test/cli.test.ts` 与 `setup-cli` / `pi-runtime` 测试全部通过；扫描确认 `src/config/` 与 `src/ops/` 不再包含命令行参数解析与 CLI 用法字符串；`npm run build:bin` 构建产物 `help` 冒烟通过。

### R3 服务与本机运维命令完善（P0，治 G3）

**需求。**

1. **`minipibot status [--json]` 增强**：在保留 LSB 退出码（运行中 0 / 停止 3）基础上，聚合展示：服务状态与 PID、服务后端（`systemd`/`daemon`）、应用版本（git 短哈希）、上次运行归因（[recovery.ts](../../src/ops/recovery.ts) 的 `clean/unclean/stale-unclean`）、当前默认模型、企微通道启用状态、Gateway 状态（如启用）、状态目录路径。
2. **`minipibot logs [-n <条数>] [-f|--follow] [--level debug|info|warn|error] [--source main|restart]`**：
   - 默认读取 `<stateDir>/logs/minipibot.log` 尾部 50 行（`--source restart` 读 `restart.log`）；
   - `--level` 过滤日志级别；`-f` 监听文件追加并持续输出（Ctrl+C 退出），支持轮转感知。
3. **`minipibot update [--dry-run] [--no-restart]`**：
   - 复用 [src/ops/ops.ts](../../src/ops/ops.ts#L101) 的 `runUpdate` 核心管线（git 干净工作树守卫、`withRuntimeLock` 互斥、`npm ci`、二进制重编、`pi-runtime` 刷新、失败回滚）；
   - `--dry-run` 仅 `git fetch` 并展示 `HEAD` 与 `origin/<ref>` 差异提交数，不修改文件；`--no-restart` 更新完不自动重启。
4. **`minipibot version [--json]`**：输出应用版本、Node 版本、OS/架构、部署形态（源码/二进制）、私有 Pi 运行时解析版本。

**验收。** 单测覆盖 `status --json` 结构与退出码、`logs -n` 与 `--level` 过滤、`update --dry-run` 零副作用、`version --json` 字段完整。

### R4 配置与资源管理命令补齐（P0，治 G4）

**需求。** 提供一致的「名词 动词」配置管理命令（全部支持 `--json` 与脱敏展示）：

1. **`minipibot workspace list|add <别名> <路径>|remove <别名>`**：读写 `<stateDir>/workspaces.json`，复用 [workspaces.ts](../../src/infra/workspaces.ts) 全部安全校验（绝对路径、realpath 存在且为目录、不覆盖 `$HOME`/`stateDir`、工作区间不互相嵌套、保留名 `scratch` 不可占用）。
2. **`minipibot sandbox status|mounts|revoke <路径>`**：查看当前沙箱模式与静态/动态/永久挂载清单（`sandbox.json` + `config.json` `sandbox.grants`），支持按路径撤销永久挂载授权。
3. **`minipibot admin list|pair <配对码>|remove <userid>`**：查看 env 与 `pairings.json` 合并后的管理员列表及来源、快捷完成企微配对（等价于 `setup channel wecom pair <code>`）、移除已配对管理员（动态生效，无需重启）。
4. **`minipibot config show|get <key>|set <key> <val>|unset <key>`**：替代冗长的 `setup config --set`，同时列出热加载键与需重启键。
5. **`minipibot model` / `channel` / `job` / `hook`**：作为 `setup` 对应子域的一级别名入口，保持语义一致。

**验收。** 单测验证 `workspace add` 拒绝嵌套与覆盖 `stateDir`、`admin pair/remove` 读写 `pairings.json`、`sandbox revoke` 精准移除永久授权、`config get/set/unset` 与 schema fail-closed 校验一致。

### R5 终端对话增强与非交互单轮问答 `ask`（P1，治 G5）

**需求。**

1. **`minipibot chat` 保持与增强**：保留持久会话、流式输出、`/exit`、忙时排队与自我进化体验；支持 `--fresh`（启动即开新会话）、`--model <provider/id>`、`--thinking <档位>`。
2. **新增 `minipibot ask [prompt]`（非交互脚本化执行）**：
   - 支持命令行参数或管道 `stdin` 组合输入（如 `cat err.log | minipibot ask "分析错误原因"`）；
   - 默认使用 `SessionManager.inMemory()` 单轮即用即弃（不污染持久聊天上下文、不写 SD 卡 JSONL），跑完即 dispose 退出；可选 `--session <name>` 复用命名持久会话；
   - 支持 `--model <provider/id>`、`--thinking <档位>`、`--no-tools`（纯文本无工具安全模式，默认按需开启，见 D3）、`--timeout <秒>`、`--json`（输出 `{ answer, usage, model, durationMs }`）；
   - 进程退出码：成功返回 0，超时/异常返回 1（stderr 输出错误信息，stdout 保持干净便于管道消费）。

**验收。** 集成测试（fake runtime/session）：验证参数输入、stdin 管道输入、`--no-tools` 零工具注入、`--json` 输出仅含合法 JSON 且 stdout 无杂乱日志、`inMemory` 模式不创建会话 JSONL 文件。

### R6 业务域本机运维命令补齐（P1，治 G3、G6）

**需求。** 补齐当前仅聊天可用的本机运维与排障命令（全部复用既有业务模块，不另造实现）：

1. **`minipibot skill list|install <目录|gitURL>|show <name>|remove <name>|versions|rollback <name>`**：复用 `skill-install.ts`、`skill-reflection.ts`、`skill-versions.ts`，支持离线安装与排查 skill 哈希状态。
2. **`minipibot memory status|list|search <关键词>|clear|reindex [--scope <chatKey>]`**：复用 BRD-011 `memory-admin.ts` / `memory-history.ts`；支持本机查看所有单聊范围的记忆条目统计、按范围搜索、重建损坏的 SQLite FTS5 派生索引（执行 `reindex`/`clear` 前检测服务进程是否存活并按 BRD-011 R7 安全规则提醒或拒绝冲突写）。
3. **`minipibot session list|clear [--scope <chatKey>|--all]`**：列出 `<stateDir>/sessions/` 下各会话目录、大小与最近活跃时间；支持按范围或全量清理（需 `--yes`；若常驻服务运行中，明示需 `/clear` 或重启服务同步释放内存槽）。
4. **`minipibot approval list|clear|revoke <编号>`**：查看与管理持久化永久审批项（与 BRD-014 规则管理衔接）。
5. **`minipibot task list|status [id]|cancel <id>` & `minipibot job run <name>`**：查看/清理 `<stateDir>/tasks/` 工作单记录；`job run <name>` 允许运营者手动立即试跑 `jobs.json` 中的指定定时任务并将结果直接打印到终端（可选 `--notify` 同时推送企微），大幅降低定时任务调试成本。
6. **`minipibot evolution list [--limit N]|forget <id>`**：本机审计与回滚进化账本。

**验收。** 每个子域均有单测覆盖（临时 `stateDir`），验证与聊天侧读写的同一份状态文件格式完全兼容；破坏性清理无 `--yes` 时在非 TTY 环境下拒绝执行。

### R7 跨模块 CLI 统一挂载规范（P1/P2，治 G8）

**需求。** 为关联 BRD 确立标准一级命令挂载点，所有新命令必须经 `src/cli/framework.ts` 注册并遵守 R1 约定：

- `minipibot gateway status|mcp-stdio`（BRD-015：其中 `mcp-stdio` 必须走懒加载且不加载 Pi SDK）；
- `minipibot reflect now|list|show|fix|rollback|status`（BRD-012 自修复闭环）；
- `minipibot service install|uninstall`（BRD-013 跨平台 systemd/launchd/Windows 服务注册）。

### R8 安全、脱敏与可测性约束（P0/P1）

**需求。**

1. **输出脱敏**：所有 `--json` 与文本展示（`config show`、`channel`、`model`、`status`、`doctor`）统一复用 `src/infra/redact.ts` 掩码凭据与 token，默认绝不打印明文密钥。
2. **破坏性操作二次确认**：`session clear`、`memory clear`、`approval clear`、`pi uninstall`、`skill remove`、`admin remove`：交互终端需确认提示，非 TTY（脚本/CI）必须显式传 `--yes` 才执行，否则以退出码 2 拒绝。
3. **日志隔离**：CLI 短命命令默认不把运行日志混入 `stdout`（避免破坏 `--json` 与管道输出），诊断信息一律走 `stderr` 或文件日志。
4. **可测性**：`main(argv, io)` 支持注入 `stdin/stdout/stderr` 与环境，全量命令单测可在内存中高速运行，不依赖频繁 fork 子进程。

**验收。** 单测断言 `config show --json` / `channel --json` 不含明文密钥；非 TTY 下执行 `session clear --all` 无 `--yes` 返回退出码 2；`--json` 命令在开启 `MINIPIBOT_LOG_LEVEL=debug` 时 stdout 仍可 `JSON.parse`。

## 6. 核心用例

| 用例 | 主流程与结果 | 追溯 |
|---|---|---|
| UC-001 树莓派 SSH 快速巡检 | ① 运营者执行 `minipibot status` 查看进程、版本、上次退出态、通道与模型。② 执行 `minipibot logs -n 50 --level error` 排查异常。③ 执行 `minipibot doctor --json` 接入监控脚本。全程零 Pi SDK 加载、毫秒级返回。 | R1、R3、R8 |
| UC-002 零手工编辑 JSON 完成初始化 | ① `minipibot model set ...` 配置模型。② `minipibot channel wecom --bot-id ... --secret ...` 配通道。③ `minipibot workspace add proj /srv/proj` 登记工作区。④ `minipibot admin pair AB12CD` 完成管理员配对。⑤ `minipibot start` 启动服务。 | R2、R4 |
| UC-003 调试定时任务与技能 | ① `minipibot skill install ./my-skill` 本机安装技能。② `minipibot job add disk-check --every 1h --prompt "检查磁盘"`。③ `minipibot job run disk-check` 立即试跑并看终端结果，无需苦等 1 小时。 | R4、R6 |
| UC-004 运维管道调用单轮问答 | ① 运营者执行 `journalctl -u minipibot -n 100 \| minipibot ask "汇总异常原因" --no-tools --json`。② 获得纯 JSON 结论，不留持久会话文件，退出码 0。 | R1、R5、R8 |
| UC-005 离线修复损坏的记忆索引 | ① `minipibot stop` 停服务。② `minipibot memory reindex` 从 JSONL 正本重建 SQLite FTS5 索引。③ `minipibot memory status` 复核无异常后 `minipibot start`。 | R6 |

## 7. 低资源与性能验收（Raspberry Pi 4）

| 指标 | 候选目标（Pi 4 实测定案） |
|---|---|
| 外部依赖增量 | 0（纯 Node 内置模块实现 CLI 框架与渲染） |
| 轻量命令冷启动（`help`/`version`/`status`/`config`/`logs`） | 不加载 Pi SDK 与 `serve.ts`；RSS 贴近裸 Node（~40–55 MiB），避免当前静态导入带来的额外模块解析耗时 |
| 编译二进制兼容 | `scripts/build-bin.sh` 入口更新至 `src/cli/bin-entry.ts`；懒加载动态 `import()` 经静态路径表显式声明，确保 `bun build` 完整打包不丢模块 |
| 双进程内存守卫 | `chat`、`ask`、`job run` 等会加载 `ModelRuntime` 的命令在检测到常驻服务运行且内存吃紧时，在文档/日志给出提示；`gateway mcp-stdio` 严禁加载 Pi SDK |

## 8. 决策定案（2026-12-03）

| 编号 | 问题 | 裁定结论 |
|---|---|---|
| **D1** | **CLI 框架选型：零依赖自研 vs `node:util` `parseArgs` vs `commander`** | ✅ **零依赖手写解析器框架（与原草案建议有别）**：原草案建议评估 `node:util` `parseArgs`，定案改为手写约 180 行 `src/cli/framework.ts`——零外部依赖，且更精确控制「遇首个非 flag 位置参数即停止全局解析」、任一级子命令自动 `--help` 渲染、全局/命令选项合并及 `confirmDestructive` 确认护栏。 |
| **D2** | **旧 `setup` 语法与新「名词 动词」体系的关系** | ✅ **长期保留 `setup` 为 100% 兼容别名（采纳建议定案）**：`dispatchSetup` 同步分发自原 `src/config/setup-cli.ts` 原样迁入 `src/cli/commands/config.ts`，与一级名词命令共享同一批领域函数；另在 `src/cli/commands/setup-compat.ts` 保留 `runSetupCommand` 函数形态兼容出口供既有测试与脚本调用。 |
| **D3** | **`minipibot ask` 默认工具权限** | ✅ **默认 `--no-tools`（采纳建议定案）**：默认纯问答安全模式（无工具 + `inMemory` 会话），管道总结日志场景零副作用；需要执行能力时显式传 `--tools`（等价 operator 工具面：白名单 bash + `adminExtraTools`）。 |
| **D4** | **运行中服务与 CLI 修改状态的同步方式** | ✅ **检测常驻服务存活即拒绝破坏性运维并指引（较原草案「仅提示」收紧）**：CLI 通过 pid 文件（`readPidEntry` + `isPidAlive`）检测服务存活时，对 `session clear` / `memory clear` / `memory reindex` / `task cancel` 直接 fail-closed 拒绝（退出码 2）并指引改经企微 `/clear`（或 `/task cancel`/`/stop`）或先 `minipibot stop` 再离线执行，防止内存槽/快照与磁盘清理互相踩踏。 |
| **D5** | **`bun build` 打包与懒加载兼容** | ✅ **`LOADERS` 字面量箭头函数映射表（采纳建议定案）**：`src/cli/index.ts` 以字面量 `() => import("./commands/<name>.ts")` 声明映射表，且重模块仅在对应命令 `run()` 内动态 `import()`，兼顾 `bun build` 静态分析完整打包与运行时按需懒加载。 |

## 8.5 实现落地记录（2026-12-03）

- **文件布局**：`src/cli/` = `index.ts`（主入口 `main(argv, io)`、`parseCommand` 兼容出口、`COMMANDS` 注册表、`LOADERS` 字面量映射、`self-repair` 配置前拦截）+ `bin-entry.ts`（编译二进制入口，保留 `gateway mcp-stdio` 最早分派）+ `framework.ts`（零依赖手写框架：`EXIT` 常量、`CliIo` 注入缝、`parseGlobalFlags`、`matchCommand`、`renderHelp`、`confirmDestructive`）+ `output.ts`（`Out` 统一输出：`{ok:true,data}`/`{ok:false,error}` 封套、自动脱敏、`renderRows`）+ `terminal-chat.ts`（拆出的 `TerminalChat` REPL）+ `commands/` 11 个模块（`service.ts`、`config.ts`、`chat.ts`、`doctor.ts`、`pi.ts`、`gateway.ts`、`skill.ts`、`memory.ts`、`ops-state.ts`、`evolution.ts`、`setup-compat.ts`）；新增 `src/infra/redact.ts` 作为脱敏单一来源；旧 `src/cli/cli.ts` 与 `src/config/setup-cli.ts` 已删除；`src/ops/pi-runtime.ts` CLI 参数解析层已迁至 `src/cli/commands/pi.ts`；`bin/minipibot.js` 改拉 `src/cli/index.ts`（保留 `gateway mcp-stdio` 最早分派直跑 `src/gateway/mcp-stdio.ts`）。
- **命令树概览**：
  - 服务与系统：`start` / `run` / `stop` / `restart [--detached]` / `status`（聚合 pid/后端/版本/上次退出/模型/企微/Gateway/stateDir）/ `logs [-n] [-f] [--level] [--source main|restart]` / `update [--dry-run] [--no-restart]` / `version` / `service <install|uninstall|start|stop|restart|status>` / `doctor [--fix]` / `pi [list|install|remove|update|uninstall]`；
  - 对话与单轮：`chat [--fresh] [--model] [--thinking]`、`ask [提问] [--tools|--no-tools] [--session <名称>] [--timeout <秒>]`（支持非 TTY stdin 管道拼接，默认 `--no-tools`）；
  - 配置与资源：`model` / `channel` / `job`（含 `job run <name> [--notify]` 手动试跑）/ `hook` / `config`（`show|get|set|unset`）/ `project` / `workspace`（`list|add|remove` 全量安全校验）/ `sandbox`（`status|mounts|revoke`）/ `admin`（`list|pair|remove`），以及 100% 兼容别名 `setup`（`dispatchSetup` + `setup-compat.ts` 的 `runSetupCommand`）；
  - 业务域本机运维：`skill`（`list|install|show|remove|versions|rollback`）、`memory`（`status|list|search|clear|reindex`）、`session`（`list|clear`）、`approval`（`list|revoke|clear`）、`task`（`list|status|cancel`）、`evolution`（`list|forget`）、`reflect`（`status|list|show` 只读，编排动作指引服务侧）、`gateway`（`status|mcp-stdio`）；
  - 配置前拦截：`self-repair boot-rollback|status`（坏配置不堵死回滚通道，零 SDK 依赖）。
- **退出码契约**：`0` 成功 / `1` 运行时错误 / `2` 参数错、未知命令、破坏性操作未确认或服务存活拒绝 / `3` `status` 服务未运行（LSB）或 `doctor` 存在 error 项。
- **懒加载不变量**：`src/cli/index.ts` 仅静态导入轻量命令模块元数据；重模块（Pi SDK、`serve.ts`、WeCom SDK、MCP SDK、`session.ts`、`assembly.ts`、`ModelRuntime`）仅在命令 `run()` 内动态 `import()`；`parseGlobalFlags` 遇首个位置参数即停止解析，**全局 flag 须置于命令动词之前**（子命令级 `-h`/`--help` 仍可在命令后触发帮助渲染并返回 0）。
- **全局选项与护栏**：`--state-dir <path>`（空格/`=` 双形态）临时覆写 `MINIPIBOT_STATE_DIR`（优先于环境变量）；`--json` 输出 `{ok:true,data}` / `{ok:false,error}` 且轻命令自动经 `quietLogs` 关闭库日志 stdout 镜像（文件日志照常落盘，诊断走 stderr）；`--yes` 跳过破坏性确认（非 TTY 无 `--yes` 一律退出码 2 拒绝，TTY 交互确认默认拒）；服务存活时 `session clear` / `memory clear` / `memory reindex` / `task cancel` 拒绝执行并给指引（D4）。
- **脱敏单源**：`src/infra/redact.ts`（`maskSecretValue`、`maskObject`、`maskSecretsInText`）统一按敏感键名（`secret`/`apiKey`/`token`/`password`/`credential`/`privateKey` 等，保尾 2 字符）+ 自由文本密钥正则掩码，`Out.json()` / `Out.error()` / `Out.diag()` 自动应用。
- **测试落点**：新增 `test/cli/{framework,commands,cold-start,ask}.test.ts` + `test/helpers/forbid-heavy.mjs` / `forbid-heavy-hooks.mjs`（Node ESM resolve hook 守卫钉死轻命令零加载 Pi SDK / `serve.ts` / WeCom SDK / MCP SDK / `session.ts`，含正向对照探针）；既有 `test/cli.test.ts`、`test/config/pairing.test.ts`、`test/config/runtime-config.test.ts` 断言不变全绿。

## 9. 建议分期实施路径

| 阶段 | 范围 | 交付物与里程碑 |
|---|---|---|
| **Phase 1（P0 骨架与迁移）** | R1（`framework.ts`、`output.ts`、懒加载、全局选项、`--help`/`--json`/退出码）、R2（迁移 `setup-cli.ts`、`pi-runtime.ts` CLI 层、拆出 `terminal-chat.ts`、`cli.ts` 瘦身） | `src/cli/` 模块边界清晰；零破坏通过全量现有 CLI 测试与 `build:bin`；短命命令不再加载 `serve.ts`/Pi SDK |
| **Phase 2（P0 核心运维与配置补齐）** | R3（增强 `status`、`logs`、`update`、`version`）、R4（`workspace`、`sandbox`、`admin`、`config` 一级命令）、R8（脱敏与 `--yes` 护栏） | 运营者可通过 CLI 完成全部安装、配置、查看日志、更新与体检，不再手改 JSON |
| **Phase 3（P1/P2 业务运维与生态收口）** | R5（`ask` 非交互单轮问答）、R6（`skill`/`memory`/`session`/`approval`/`task`/`job run`/`evolution`）、R7（对接 BRD-012/013/015 命令入口） | 本机 CLI 与聊天管理能力基本对等，全链路支持 `--json` 自动化运维 |
