# BRD-039：`/code` 与 Orca 编排编码任务区分与路由优化

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-21；P0 R1–R3 + P1 R4–R6 全部落地，拍板结果见 §6） |
| 日期 | 2026-12-21 |
| 来源 | 用户反馈（2026-12-21）：「项目中 `/code` slash command 和通过 orca skill 编码任务比较难区分，有什么优化方案和建议，形成 docs/brd 需求。」 |
| 目标用户 | 管理员企微单聊 / 终端操作员（同时持有 `/code`、`pi_code_agent`、`orca_exec` 与 `orca` skill 的用户） |
| 需求一句话 | 保持两套执行内核独立不动，通过**单源定位矩阵 + 路由消歧 + 全链路通道徽章 + `/orca` 轻量只读命令 + 跨通道只读聚合 + 锁忙分流引导**，让用户与模型都能一眼分清、准确选用并统一观测「本地 `/code`」与「Orca 后台编排」。 |
| 架构边界 | 改提示/文案层（`coding-agent.ts`、`orca-cli.ts`、`skills/orca/SKILL.md`）、命令/渲染层（`commands.ts`、`clarify-cards.ts`、`orca-bridge.ts`、`coding-delivery.ts`、`ui.ts`）、锁冲突提示与只读聚合；**不合并** `CodingTaskStore` 与 `orca-bridge.json` 存储内核、**不新增**常驻进程与重依赖、**不改**信任矩阵 / 审批门禁 / `orca_exec` 安全边界 / `workspaces.ts` 互斥锁语义 |
| 关联 | BRD-003（编码路由与 `pi_code_agent`）、BRD-022（Claude Agent SDK）、BRD-025（`ct-*` 任务持久化）、BRD-034（`/code claude --spec` 交互澄清）、BRD-037（`orca-bridge` 与 `orca_exec`）、BRD-038（Orca 分任务跟踪监控）、BRD-019（符号词典 `src/chat/ui.ts`） |

---

## 1. 背景与现状盘点（代码核实，2026-12-21）

管理员单聊当前同时具备两条「都能写代码、都能跑 Claude、都能发澄清卡、都能用 ease skill」的执行通道，但在入口、提示、状态、卡片与环境五层全部缺乏显式区隔：

### 1.1 五类混淆根因

| # | 混淆点 | 现状证据（代码位置） | 用户体感 |
|---|---|---|---|
| **G1** | **路由提示单边倾斜且冲突** | `CODING_ROUTING_RULES`（`src/chat/coding-agent.ts:39-45`）绝对化规定「涉及创建/修改文件、运行代码验证、构建项目的请求是编码任务：调用 `pi_code_agent`」，**未提及** `orca_exec` / Orca 通道；同时 `capabilityPrompt`（`src/chat/assembly.ts:266-274`）又同时向模型披露 `pi_code_agent`、`orca_exec` 与已装技能 `orca` | 同样说「改个功能」，模型在本地与 Orca 间摇摆；说「用 claude 改代码」更无法判定该走哪条链 |
| **G2** | **入口命令不对称** | `/code` 是显式 slash command（`src/chat/commands.ts:289-338`），有帮助、有 `--engine`、有 `--spec`、有 `status/diff/checkpoints/rollback/resume/cancel`，但**完全不提 Orca**；Orca **没有 `/orca` slash command**，只能靠自然语言命中 `orca` skill 或运行 `skills/orca/scripts/orca-tasks` | 用户记不住怎么直达 Orca、也不知怎么查 Orca 在途任务，误把 Orca 需求敲进 `/code` |
| **G3** | **「Claude」语义碰撞与环境隐藏** | `/code --engine claude`（`tools/external-coding.ts:52-69`）用进程内 Agent SDK、`HOME=<stateDir>/coding-homes/claude`（种子源 `~/.claude/settings.json`）、`acceptEdits` + 可选 `MINIPIBOT_CLAUDE_GATE`；Orca `worker-start --agent claude`（`skills/orca/SKILL.md:119-120`）用沙箱 `HOME=<stateDir>`（`.claude/settings.json`）、`--dangerously-skip-permissions` + `bypassPermissions` | 名字里都有 `claude`，但凭据文件、权限模式、隔离方式完全不同，排障时极易改错配置 |
| **G4** | **交互卡片与回执无统一通道标识** | 本地澄清卡 `src/chat/clarify-cards.ts:35` 仅渲染 `❓ 编码任务问题 · <id>`（**未标通道/引擎**）；Orca 桥卡 `src/ops/orca-bridge.ts:289,343` 同样用 `ICON.question` 渲染 `❓ Orca 澄清` / `❓ **Orca worker 等待人工输入**`；本地 `/code` 与 `pi_code_agent` 回复也无统一来源徽章 | 企微消息流里多任务交错时，分不清卡片是本地同步直答（回数字）还是 Orca 邮箱事件（`reply` 转达） |
| **G5** | **状态面割裂 + 同步锁冲突** | `/code` (pi) 写 `<stateDir>/coding-tasks/ct-*.json`；`/code --engine claude\|agy\|codex` **不建 `ct-*` 记录**（BRD-034 §1.3）；Orca 写 `orca-bridge.json` `tracked[]`。`/code status` 看不到 Orca 任务；且 `/code` / `pi_code_agent` 占用 `workspace.run` 互斥锁（`src/infra/workspaces.ts:195-198`），并发请求直接报「工作区已有任务运行，请稍后重试」（`docs/brd/_digest/2026-12-19.md` 单日出现 5 次） | 用户问「刚才的任务跑到哪了」查不到 Orca；本地任务占用工作区时也不知道可以改走 Orca 并行 |

### 1.2 两条通道的客观差异（单一事实对照表）

| 维度 | 本地快改：`/code` / `pi_code_agent` | 本地外部引擎：`/code --engine claude\|agy\|codex [--spec]` | 编排后台：`orca` skill / `orca_exec` |
|---|---|---|---|
| **定位** | 当前工作区轻量直改 | 当前工作区单任务深改 / 需求澄清出 BRD | 独立 git worktree 后台异步编排 / 多任务并行 |
| **执行位置** | 同进程 `inMemory` 子会话 | 宿主直调 Agent SDK / CLI / ACP | 无头 Orca serve 拉起独立 worker 终端 |
| **并发与阻塞** | 同步阻塞、`workspace.run` 互斥锁（600s） | 同步阻塞、`workspace.run` 互斥锁（600s） | 审批后异步后台执行，**不锁主工作区**，可多 worktree 并行 |
| **工作区与分支** | 直接改 `/work` 当前工作区 | 直接改 `/work` 当前工作区 | 隔离 worktree + `orca/<slug>` 分支 → 人审合并 |
| **任务记录与查询** | `ct-*.json`（`/code status\|diff\|checkpoints\|resume\|cancel`） | 无 `ct-*` 记录（BRD-034 §1.3 既有欠账） | `orca-bridge.json` + Orca run/task（`orca-tasks` / `orca_exec`） |
| **回退机制** | 受管 `checkpoint` / `/code rollback` | 依赖 git 工作区现状 | 删/弃隔离 worktree 或 `orca/<slug>` 分支 |
| **澄清与审批** | bash 走门禁链/审批卡；`clarify` 工具 | `--spec` / `ask_user` 同步挂起卡片（聊天直答） | 变更命令出审批卡；worker `ask`/`escalation`/`agentWait` 经桥推企微（`reply`/`deny`） |
| **凭据与权限** | 主 Bot 模型 + 白名单/审批 | `<stateDir>/coding-homes/claude`（源 `~/.claude/settings.json`），`acceptEdits` | `<stateDir>/.claude/settings.json`（沙箱 HOME），`bypassPermissions` |
| **经验/验证注入** | 注入 BRD-027 经验 + BRD-023 验证验收 | 不注入经验；无 BRD-023 自动验收 | 靠 worker spec + ease 插件 + `/review --base develop` |
| **适用场景** | 小改动、修 bug、需要检查点回退、单文件/数文件 | 当前工作区想用 Claude 澄清需求出 BRD（`--spec`） | 大需求、多任务并行、不想阻塞聊天/污染主工作区、需要独立分支审核合并 |

---

## 2. 优化方案比选

| 方案 | 做法 | 优点 | 缺点 / 风险 | 结论 |
|---|---|---|---|---|
| **方案 A（分层显式化 + 轻量聚合）** | 保持两套执行内核独立不动；补齐「定位矩阵 + 路由消歧 + 统一通道徽章 + `/orca` 轻量只读命令 + 跨通道只读聚合 + 锁忙分流提示」 | 改动小、零新常驻内存、零耦合、不破坏 BRD-003/025/034/037/038 既有不变量；用户与模型都能立竿见影消歧 | 存在两个命令前缀（`/code` 与 `/orca`），需靠清晰命名与帮助引导心智 | **推荐（本 BRD 采纳）** |
| **方案 B（深统一：`/code --engine orca`）** | 把 Orca 作为 `/code` 的一种 engine 并入同一入口和同一任务模型 | 表面上只有单一 `/code` 入口 | **语义错位**：Orca 是异步、分钟~小时级、多 worktree/run/task/dispatch 外部编排器，强塞进同步 `workspace.run` 锁与单文件 `ct-*` 模型会扭曲生命周期、放大故障面与耦合度 | 不推荐 |
| **方案 C（仅改文档/Prompt）** | 只改 `CODING_ROUTING_RULES` 和 `SKILL.md` | 改动极小 | 解决不了「无 `/orca` 入口」「卡片混淆」「`workspace.run` 并发报错」「状态查询割裂」四个运行时痛点 | 仅作方案 A 的 P0 子集 |

---

## 3. 需求条目（方案 A，分三期）

### 3.1 P0：消歧义与可视化标识（立竿见影，零架构破坏）

#### R1 单源路由判定与 Prompt 消歧

在宿主提示与技能文档建立**一致的路由判定规则**，消除「所有写文件都必须走 `pi_code_agent`」的冲突指令：

1. **`CODING_ROUTING_RULES`（`src/chat/coding-agent.ts`）改为动态感知 Orca 可用性**：
   - 未启用 `orca` 桥（或会话无 `orca_exec`）时：保持现状（认知与能力一致，对齐 `capabilityPrompt` 不变量）。
   - 同时持有 `pi_code_agent` 与 `orca_exec`（且 `orca.bridgeEnabled` 为真）时，注入精简三分流规则：
     - **明确小改 / 当前工作区直改 / 需检查点回退** → `pi_code_agent`（`[本地 · pi]`）。
     - **明确要求「后台 / 异步 / 并行 / 隔离分支 / worktree / 长期挂机」或点名「orca」** → `orca` 编排（经 `orca_exec` 提交，变更命令走审批卡，派发后宿主桥自动跟进）。
     - **仅说「用 claude 写/改代码」且未指定通道**：不得静默任选——先按任务大小给建议并做一次 2 选 1 短问（本地 `/code --engine claude [--spec]` vs Orca 后台隔离分支 `worker-start --agent claude`）。
     - **纯代码问答 / 解释 / 评审**：直答不写文件。
2. **工具提示同口径对齐**：
   - `pi_code_agent` 的 `promptGuidelines`（`src/chat/coding-agent.ts:293-296`）补一句：「仅用于当前工作区同步快改；若用户明确要求后台并行或隔离 worktree（且本会话可用 `orca_exec`），改走 Orca 编排。」
   - `orca_exec` 的 `promptGuidelines`（`tools/orca-cli.ts:180-186`）补一句：「适用于隔离分支/异步后台/多任务并行；当前工作区小改请优先 `pi_code_agent`。」
   - `skills/orca/SKILL.md` 首屏增加 3–5 行「什么时候用 Orca vs `/code`」速查表，避免仅凭技能触发词误路由。

#### R2 全链路通道徽章（Channel Tag）

收敛到单一格式化 helper（复用于 `src/chat/ui.ts` 符号词典规范，不散落裸 emoji）：

- 规范标签集（§6 已拍板英文紧凑短标签，IM 手机端一眼可扫）：
  - `[local:pi]`
  - `[local:claude]` / `[local:claude:spec]` / `[local:agy]` / `[local:codex]`
  - `[orca]`（有 `runId` / `dispatchId` 时附短 ID，如 `[orca:ctx_1234]`）
- **强制覆盖五类输出面**：
  1. 澄清问题卡标题：`src/chat/clarify-cards.ts:35` 由 `❓ 编码任务问题 · <id>` 改为 `❓ [local:claude] 编码任务问题 · <id>`（并保留「直接回复序号即可」交互提示）；Orca 桥卡使用 `[orca]` 并明确「回复需经 `orchestration reply` 转达」。
  2. `/code` 与 `pi_code_agent` 的开工/终态回执与交付报告（`src/chat/coding-delivery.ts`、`tools/external-coding.ts` 入口收口处标注，不改内部业务逻辑）。
  3. Orca 桥的所有推送卡（`src/ops/orca-bridge.ts:288-375`）：邮箱通知、agentWait 卡、心跳卡、僵尸卡、终态卡、丢失卡统一带 `[Orca · ...]` 标签。
  4. `orca_exec` 提交变更审批卡时的 `why` 摘要前缀（`[Orca]`）。
  5. 通道帮助文案与 `/status` 状态行。
- 兼容既有 `ui-guard` 守卫测试（所有新增图标仅从 `src/chat/ui.ts` 的 `ICON` 取值）。

#### R3 `/orca` 轻量只读命令 + `/code` 帮助显式分流

1. **新增 `/orca` slash command（`src/chat/commands.ts`，宿主直答不经 LLM，`barrier: true`，仅 admin/operator 单聊）**：
   - `/orca` 或 `/orca help`：一句话定位 + 与 `/code` 的区别 + 子命令清单。
   - `/orca status`：直读 `<stateDir>/orca-bridge.json`（桥开关状态、句柄是否就绪、当前跟踪任务 `tracked[]` 列表与已运行分钟、最近 mutation 时刻）；**不触网、不阻塞**；若 `orca.bridgeEnabled` 为假，明示未启用及配置方式。
   - `/orca tasks [running|done|failed|all] [--date YYYY-MM-DD|all]`：复用 `skills/orca/scripts/orca-tasks` 只读查询（带 `ORCA_USER_DATA_PATH` 环境前缀与超时上限，fail-open 返回可读错误）；免进 LLM 拼命令。
   - **明确不做**：一期不设 `/orca start` / `/orca reply` 等变更子命令——变更类仍经自然语言 + `orca_exec` 审批卡（避免在 slash 解析器里复刻复杂 worktree/repo/spec 参数，且守住审批语义）。
2. **`/code` 帮助文案补分流行**（`src/chat/commands.ts:296` 与 `CODE_SUB_USAGE`）：
   - 无参 `/code` 末尾追加：「需要后台异步 / 隔离分支 / 多任务并行？请用 `/orca`（或直接说明『用 orca 后台开发』）。」
   - 帮助中补注 `/code --engine claude` 的定位：「当前工作区直改；可加 `--spec` 澄清出 BRD」。

---

### 3.2 P1：统一观测与降低误用摩擦

#### R4 跨通道任务只读聚合视图

**不合并存储、不统一任务 ID**，仅在只读展示层聚合两个独立数据源：

1. **`/code status`（无参时）**：先输出本地 `ct-*` 任务恢复面（现有行为不变）；若 `orca.bridgeEnabled` 且 `orca-bridge.json` 存在跟踪任务，在文末追加只读区块：
   ```text
   ── 关联：Orca 后台在途任务（N 个，详情 /orca status）──
   - [Orca] <title>（ctx_xxxx · 已运行 X 分钟）
   ```
   有参 `/code status <ct-...>` 维持单任务视图不掺杂 Orca 信息。
2. **`/status` 概览行**：在现有 `Tasks:` 行（或紧随的 `Orca:` 行，保持 `/status` 精简原则）当 `orca.bridgeEnabled` 时追加 `Orca: 桥运行中（跟踪 N）`；桥未启用时不输出（避免噪音，对齐 commit `27dfea1` `/status` 精简纪律）。

#### R5 `workspace.run` 锁冲突分流引导

当本地编码请求撞上工作区互斥锁报错（`src/infra/workspaces.ts:195-198`：`工作区已有任务运行，请稍后重试。`）时：

- **硬约束**：必须保留原核心子串「`工作区已有任务运行`」（`src/chat/delegate-tasks.ts:127` 与 `src/chat/task-workorder.ts:166` 均依赖该子串做分支判定，不得改坏）。
- **追加指引**（在 `commands.ts` `/code` 或 `coding-agent.ts` `pi_code_agent` 捕获层处理，不污染底层 `workspaces.ts` 锁原语）：当 `orca.bridgeEnabled` 时追加一句：「若为独立需求且不想等待当前本地任务，可改走 Orca 隔离 worktree 并行（发 `/orca` 查看）。」

#### R6 双 Claude 环境差异显式自检

在 `/orca status`（及现有 `doctor` 对应段）显式披露两套 Claude 的关键事实差异，降低「配错 `settings.json`」的排查成本：

| 项 | 本地 `/code --engine claude` | Orca Claude worker |
|---|---|---|
| HOME | `<stateDir>/coding-homes/claude` | `<stateDir>`（沙箱） |
| 凭据文件 | 复制自用户 `~/.claude/settings.json` | 直接读 `<stateDir>/.claude/settings.json` |
| 权限模式 | `acceptEdits`（+ 可选 `MINIPIBOT_CLAUDE_GATE`） | `--dangerously-skip-permissions` + `bypassPermissions` |

- `doctor` 仅做只读路径存在性检查，不读取或打印密钥值（对齐 `src/infra/redact.ts` 脱敏要求）。

---

### 3.3 P2：后继演进候选（本期不实施，保留设计接口）

- **R7 通道选择决策卡（软引导）**：当主会话判定为中大编码任务且两条通道均可用、用户未显式指明时，输出轻量 2 选 1 卡片（`1️⃣ 本地 /code` / `2️⃣ Orca 后台隔离分支`），记住本次选择不落全局状态；需小心避免与审批卡/clarify 卡的裸数字答复产生误绑（参照 BRD-034 G5）。
- **R8 `/code --engine claude|agy|codex` 轻量运行记录**（承接 BRD-034 §1.3 既有欠账）：仅记录元信息/耗时/结果摘要/通道标签（不强行构造文件 sha 检查点），使 `/code status` 能一并呈现本地外部引擎最近执行记录。
- **R9 常用快捷命令评估**：若实际高频使用，再评估是否开放 `/orca reply <id> <答复>`（仍须过审批或显式确认，不绕过现有安全边界）。

---

## 4. 非目标（明确不做）

- **不合并执行内核**：不把 Orca 塞进 `CodingTaskStore` / `workspace.run` 锁，也不把 `/code` 改造成 Orca 子命令。
- **不新增 `/code --engine orca`**：语义冲突（同步锁 vs 异步编排）。
- **不改变既有权限与审批语义**：变更类 Orca 命令（`worker-start`/`reply`/`deny`/`gate-resolve`/`worktree rm`）仍一律走审批卡；`orchestration check` 仍禁入白名单。
- **不新增配置键与常驻定时器**：全部复用既有 `orca.bridgeEnabled`、`orca-bridge.json`、`coding-tasks/` 与 `scripts/orca-tasks`；不增加 Pi 4 稳态内存预算。
- **不改动群聊与普通单聊边界**：`/orca` 与 `/code` 同样仅管理员单聊与终端操作员可用。

---

## 5. 验收标准（分期）

### P0 验收（R1–R3）

- **R1 装配断言**：
  - `orca.bridgeEnabled=true` 且持有 `orca_exec` 的管理员会话，系统提示含三分流规则且禁止对「用 claude 改代码」静默任选；
  - `orca.bridgeEnabled=false`（或无 `orca_exec`）的会话，系统提示**不**推荐 Orca；
  - `pi_code_agent` / `orca_exec` 的 `promptGuidelines` 含互指边界说明。
- **R2 标签断言**：
  - `clarify-cards` 渲染含 `[local:claude]`（及直答说明）；
  - `orca-bridge` 所有卡类型（ask/escalation/worker_done/agentWait/心跳/僵尸/终态/丢失）均含 `[orca` 标签；
  - `ui-guard` 测试全绿。
- **R3 命令断言**：
  - `/orca`、`/orca help`、`/orca status` 宿主直答、不经 LLM；群聊与未配对单聊拒绝；
  - `/orca status` 在桥未启用 / 文件缺失 / 有在途任务三态均返回可读结果且不抛错；
  - `/orca tasks` 正确透传只读查询并受超时保护，不调用变更类命令；
  - `/code` 无参帮助包含 Orca 分流提示。

### P1 验收（R4–R6）

- **R4 聚合断言**：
  - 无参 `/code status` 在有 Orca 跟踪任务时追加只读区块，且不与 `ct-*` 任务 ID 混淆；有参 `/code status <ct-...>` 不输出 Orca 区块；
  - `/status` 在 `orca.bridgeEnabled=false` 时零新增行；启用时输出简短一行。
- **R5 锁忙引导断言**：
  - 模拟 `workspace.run` 锁冲突时，`/code` / `pi_code_agent` 返回文案**保留**「`工作区已有任务运行`」子串，且仅在 `orca.bridgeEnabled=true` 时追加 Orca 并行引导；`delegate-tasks` / `task-workorder` 既有锁冲突判定测试不回归。
- **R6 自检断言**：
  - `/orca status` / `doctor` 输出双 Claude 环境差异摘要且不包含任何密钥值。

---

## 6. 评审拍板结果（2026-12-21 已确认并实施）

1. **命名风格**：已拍板——采用**英文紧凑**通道徽章：`[local:pi]` / `[local:claude]` / `[local:claude:spec]` / `[local:agy]` / `[local:codex]` / `[orca]` / `[orca:<shortId>]`（单点 `channelTag()` in `src/chat/ui.ts`）。
2. **`/orca` 与 `orca` skill 范围**：已拍板——**保留全部 `orca` skill 能力**；`/orca` slash command 一期提供只读子命令（`help` / `status` / `tasks`），全部变更编排仍经自然语言 + `orca_exec` 审批卡。
3. **`/code status` 聚合**：已拍板——挂在无参 `/code status` 文末追加 `[orca]` 在途区块（不另起顶层 `/tasks` 命令）。
4. **R1「用 claude 改代码」未指定通道时**：已拍板——**给推荐选项 + 2 选 1 短问**（不得静默二选一）。
5. **实施节奏**：已拍板——**P0 + P1（R1–R6）同批实施**。
