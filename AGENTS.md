# AGENTS.md

本文件为 AI 编码代理（Claude Code 等）提供本仓库的工作指南（单一来源，CLAUDE.md 指向此文件）。记述原则：只写**现行行为契约与硬约束**；历史决策与修复过程看 git log / `docs/brd/`。

## 项目定位

MiniPiBot：基于 **pi coding agent SDK** 的、面向**树莓派**长期运行的**低资源占用 Bot**。

- 硬件基准：**Raspberry Pi 4**（4 核 A72 @1.5GHz，ARM64，microSD）。默认按 **2GB 档**设计、保证 1GB 档可用。
- 产品形态（单 Node 进程承载全部）：① 企微双向对话（单聊/群聊）② 定时自主任务/主动推送 ③ 系统运维助手（管理员专属 + 白名单 bash）④ Gateway 对外服务（A2A/MCP）。
- 通道：**企业微信·智能机器人（AI Bot API），官方 `@wecom/aibot-node-sdk`，WebSocket 长连接**——纯出站、无需公网 IP/回调 URL（用户拍板，不做 webhook）；LAN Web UI 不做。
- LLM：**云端大模型 API** 为主（局域网 Ollama/vLLM 经 models.json 亦可），Pi 只做轻客户端。
- Agent 底座：**完整 coding-agent SDK**，按「装配不变量」最小化装配控内存。
- **复用原则（用户确认）**：能用开源/官方现成件满足的能力不重复开发（memory 用 `@amaster.ai/pi-memory`、企微通道用官方 SDK）；自研仅限生态中没有、过重或不安全的部件；每引入一个扩展都评估内存与依赖代价。
- 外部模型：`<stateDir>/models.json`（pi 原生 `modelsPath` 机制，示例 `deploy/models.example.json`），支持任意 OpenAI 兼容端点；`apiKey` 支持 `$ENV` 插值；**启动时加载一次，改文件需重启**。
- 多轮对话：ChatRouter 按会话 key（`<botId>:u:<userid>` / `<botId>:g:<chatid>`）维持会话；闲置 TTL（默认 15min）dispose 只释放内存——JSONL 持久化，重开恢复完整上下文；跨 TTL/重启长期记忆由 memory 扩展承接。
- 技术栈：Node.js + TypeScript **erasable 语法**（禁 enum/namespace/参数属性），Node `--experimental-strip-types` 直接运行（engines `>=22.19`；Pi 上装 Node 24 LTS）。

## Pi Agent 基础

依赖 `@earendil-works/pi-coding-agent`（开发依赖与私有运行时清单均锁定 1.11.0）。集成方式：完整 SDK headless 进程内嵌：

```typescript
import { createAgentSession } from "@earendil-works/pi-coding-agent";
const { session } = await createAgentSession();
```

- 本地权威文档：`/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/docs/`（重点 `sdk.md`/`extensions.md`/`packages.md`/`configuration.md`/`providers.md`/`cli-integration.md`）。
- 子包：`pi-ai`（LLM 抽象）、`pi-agent-core`（agent 循环）、`pi-tui`（终端 UI——本 Bot 不使用）。
- 资源要点：
  - `SessionManager.inMemory()` 完全不落盘（定时任务用）；聊天用 `SessionManager.continueRecent(stateDir, dir)` 续接 JSONL。
  - SDK 会话**不会**自动加载 CLI 默认扩展（codemode/tool_search/MCP），按需显式添加即省内存。
  - 凭据与配置目录经 `agentDir` 指到 bot 自己的状态目录，勿用用户 `~/.pi/agent`。
  - 若必须进程隔离，用 `docs/cli-integration.md` 的 RPC 子进程方式，不要拉起 TUI。
- 工作区内 `../pi-ease-harness` 是 pi 的开发流程 harness 包，与本 Bot 运行时无关，勿引用。

## 架构设计（已实现）

单 Node 进程；pi SDK 进程内嵌一次，**进程级唯一 ModelRuntime**（`src/agent/session.ts` `createBotRuntime`）。超预算退路：RPC 子进程隔离（pi 导出 `./rpc-entry`）。

### 模型接入

- 凭据：`authPath = <stateDir>/.pi/auth.json`；外部模型 `modelsPath = <stateDir>/models.json`（`MINIPIBOT_MODELS_JSON` 可改）——**文件不存在时必须显式传 `null`**（省略会静默回退全局 `~/.pi/agent/models.json`，破坏隔离）。
- 默认模型：`MINIPIBOT_MODEL_PROVIDER`（默认 anthropic）+ `MINIPIBOT_MODEL_ID`（默认 claude-haiku-4-5）；API key 取 `<PROVIDER>_API_KEY` 或 auth.json。找不到配置回退第一个可用模型；**模型目录加载异常为致命错误**（`createBotRuntime` throw）。
- 模型目录/角色键启动加载一次，改配置需重启。

### 多模型角色与故障转移（`src/chat/model-roles.ts`）

- 角色键：config.json `models.vision` / `models.imageGen` / `models.fallback` / `models.review`（值 = `provider/id`，schema fail-closed）+ env `MINIPIBOT_VISION_MODEL` / `MINIPIBOT_IMAGEGEN_MODEL` / `MINIPIBOT_FALLBACK_MODEL` / `MINIPIBOT_REVIEW_MODEL` 覆盖；`minipibot model set-vision|set-image|set-fallback|set-review|clear-*` 写 config.json。视觉条目必须显式 `"input": ["text","image"]`；review 供 BRD-026 评审子会话整轮使用（无额外能力要求）。
- 解析语义：**配置期 fail-closed**（loadConfig 拒非法格式），**运行期 fail-open**（键缺失/目录无此模型/无 image 声明 → warn + undefined，调用方回退现状）。
- **图片理解**：管理员单聊 mixed（图+caption）经附件 inbox `onVisionHandoff` → 主会话带图轮整轮切 vision 模型（`setModel persist:false`，失败仅 warn），`finally` 恢复基线；纯图走附件菜单（见「通道·附件图片」）。忙时合并批图片只随批内第一条生效。
- **图片生成/编辑 = media 工具**：`resolveImagesMediaProvider`（imageGen 键 + models.json baseUrl/apiKey）→ `openai-images` provider；`media.enabled` 是独立计费门（缺省 false）。
- **故障转移（BRD-020）**：配置 fallback 时注册 `minipibot/failover` 虚拟模型并设为默认——SDK 路由缝：主模型请求失败（retry 理由；aborted 与上下文溢出除外）→ 转 fallback；**黏贴语义**：轮内黏 previous，轮间黏 fallback（路由状态持久化在会话分支），5min 冷却后下一用户轮探测主模型；fallback 自己失败单级链继续黏贴。未配置/目录无此模型/与主模型同键 → 不注册（行为与历史一致）。显式 `/model` 切物理模型即绕过。
- 可观测：`/status` Model 行显示 failover 主/回退真实模型名（虚拟模型展示名由注册点 `BotRuntime.failover` 单源给出，无法解析显示 `unknown`）；角色键体检走 doctor `model-roles`。

### Token 效率层（P1/P2/P3）

- **P1 codemode 编排**：privileged 会话与编码子会话挂 SDK 原厂 `createCodemodeExtension({mode:"on"})`——模型写 QuickJS 沙盒 JS 并发调工具，只回传输出。关键装配事实：**激活不走 defaultTools**（`noTools` 传参时被 SDK 忽略），须在 discovery 收窄**之后** `setActiveToolsByName` 按名追加；沙盒 worker 首次调用才加载；沙盒无 Node API，`tools.<name>()` 经会话执行链（门禁/审批/熔断全继承）。群聊/普通单聊/定时任务恒关。开关：`MINIPIBOT_CODEMODE=0` / config.json `tools.codemode: false`。
- **P2 deferred 宽化**：低频重 schema 工具（`tool_result_read`/`cronjob_manage` + 六族 browser/browser_vault/desktop/media/connectors/message_agent）缺省 exposure=deferred——注册但不声明，tool_search（BM25）检索激活后同会话持续可用。高频/管理工具保持 direct。
- **P3 compaction 水位**：`session.compactionReserveTokens`（默认 16384，2048..131072）——触发线 = contextWindow − reserve；等于缺省时 settings 不下发该键（`createSessionSettings` 单源）。
- **P0 提示词单点承载**：一条纪律只在它的宿主段陈述一次——`SESSION_RULES`（回复纪律）、`SHELL_OUTPUT_REPORT_RULE`（输出只给摘要）、编码任务路由段（纯问答边界/转述交付）各自拥有其规则，**工具 `promptGuidelines` 不得复述**（重复陈述白烧 token 且稀释注意力）。判断标准是"渲染后的系统提示"：同一句话只出现一次。执行者 = `test/e2e.test.ts`「提示词单点承载」断言（按子串计数，重复即失败）。

### 会话策略

| 形态 | 会话与持久化 | 工具/记忆 |
|---|---|---|
| 双向对话 | 每 chatKey 一会话，JSONL 持久化 `<stateDir>/sessions/<sanitizeId(chatKey)>/`；TTL dispose 只释放内存；`MINIPIBOT_SESSION_MAX_BYTES`（2MB）重开轮转 `chat.old` + 运行中 sweep retire | 单聊 memory_*；admin/操作员单聊 = 白名单 bash+a2a+claude_code；TOOLS_FOR_ALL_USERS 普通单聊 = 仅白名单 bash；群聊无工具无 memory |
| 本机定时任务 | 每 job 每次新建 `inMemory()` 会话即用即弃 | 白名单 bash / fetch_url；结果推 `WECOM_NOTIFY_CHATID`；不支持编码任务（BRD-003 R5） |
| 企微定时工作流 | 管理员单聊自然语言创建，试跑后启用；`scheduled-workflows.json` 持久化 | 独立无记忆会话，仅 fetch_url；到期免重复审批 |

- 同 chatKey 严格串行：`prompt()` + `waitForIdle()` 到 `agent_settled` 才算完成；忙时新消息进宿主缓冲队列（上限 `MINIPIBOT_QUEUE_MAX`=8），settle 后合并为 `[第 n 条] …` 提交。单轮超时 `MINIPIBOT_TURN_TIMEOUT_MS`（120s）abort；编码轮独立 `MINIPIBOT_CODING_TIMEOUT_MS`（600s）。会话内 `/stop` 中止在途轮。

### 变化订阅

- `/watch` 仅企微管理员单聊宿主直答，按 botId 和 userid 隔离。命令见 [README](README.md#变化订阅)。`src/ops/change-watch.ts` 复用 60s sweeper 串行检查，创建、检查、推送时复查权限。公网读取走 `tools/fetch-url.ts` 校验每跳 DNS 和 IP。状态以 `watches.json` 原子持久化，正文只存摘要，变化先提交后推送，失败标记供查询。

### 统一任务生命周期监控与反馈（BRD-049）

- **`/tasks` 宿主直答**（仅单聊管理员；serve-inbound stage-0 同 /trash 门禁 = env ∪ pairings.json，不经模型、不排队）：五域在途只读聚合——本机编码（ActiveCodingTracker + 任务记录在途项）、shell_task（在途 + 等审批步，拾起 BRD-028 R8 面板语义）、orca（桥状态文件跟踪表 + worker 在途，桥未启用明示「未启用」）、workflow（WorkflowManager overview：active 计数 + 在途运行 + 下次触发）、定时任务（Scheduler 调度态：下次触发 + 最近结果）。渲染单点 `src/ops/tasks-status.ts`（parseTasksCommand / renderTasksOverview / renderTasksDomain）；每行「域徽章 + 目标标签 + 阶段 + 已耗时 + 数据截至时刻」（时效标注沿 043 R7③ 纪律）；标签统一 redactText（凭据形态）+ scrubTaskText（临时路径擦除，`src/ops/task-notify.ts` 单点）+ clip，不贴命令原文/输出；`/tasks <域>` 下钻单域详情。只读聚合不新增状态存储；各域空态/未启用/未接入均明示，绝不静默留白。
- **R2 终态离线推送双通道**（`task.notifyEnabled` 缺省 false + `task.notifyChatid` 缺省回落 `WECOM_NOTIFY_CHATID`，仿 `orca.bridgeNotifyChatid` 先例；task.* 需重启）：各域终态单写点（编码宿主验收 completed / shell_task onTerminal 进程内去重 / workflow 运行终态「非终态→终态」CAS / 后台作业 settle 先落定者胜）挂同一 `TaskNotify`（`src/ops/task-notify.ts`）——会话回注恒有之外的可选推送；内容 = 终态徽章 + 目标标签 + 关键数值一行 + 续查指引（/tasks），绝不含命令原文/脚本/完整输出/临时路径；去重键（有界 FIFO）+ 各域终态唯一 CAS 双保险（同终态只推一次）；推送失败不阻塞结算、不重试轰炸；off = 现状逐字节一致零推送。
- **R3 pi 委派进度心跳**（保底层，确定性）：`src/chat/coding-heartbeat.ts` 宿主 timer——编码委派在途每 `task.heartbeatMinutes`（缺省 2，钳位 1..60）分钟经 onProgress 播报「编码进行中：已 M 分钟（任务 <id>，/tasks 查看）」（复用 035 企微流式气泡形态）；纯宿主 timer 不依赖 SDK 事件流（增强层待 D4 上机评估，不可行则保底层为最终形态）；**播报绝不进主 transcript**（走推送通道不走会话轮）；无 onProgress 通道（离线/--bg）零 timer 空转；完成即停。
- **R4 本机长任务卡住检测**（挂既有 sweeper，复用 038 心跳/僵尸提醒模式）：后台作业（process_manage）「无输出/无状态变化 ≥ `task.stallMinutes`（缺省 10，钳位 1..1440）分钟」推提醒卡（同任务一次、恢复活动即复位、**不自动终止**）；`--bg` 编码任务静默告警由 BRD-040 R6 watcher 承接（本 BRD 不重复建）；证据只存脱敏计数与时间戳（同 029 纪律，不存输出内容）。检测实现：JobRegistry.lastActivityAt（每输出 chunk 推进）+ `stalledJobs` 现读，serve-background sweeper 内 checkStalledJobs（jobId→已提醒 lastActivityAt 有界 Map，活动推进即复位）。

### 运行事件日志与 harness 指纹（BRD-059 P1）

- **运行事件日志**（`src/ops/run-log.ts`，编码类 run 专用，缺省开）：`<stateDir>/runs/<sanitizeId(runId)>/events.jsonl`
  追加式记录宿主可见的决策/工具/验收边界——`seq` 严格递增、`state` 标签、`detail` **只存标签级摘要**
  （经 `redactText` + `scrubTaskText`，绝不存命令原文/输出/脚本体）、大对象只留 `payloadRef`。
  编码子会话仍为 `inMemory`（装配不变量不变），因此时间线精度是**工具/终态边界**，不是逐 token。
- **有界**：单文件 ≤20MiB，保留 3 份（`.1/.2` 轮转，写入前轮转）；读取按「最老→最新」串接并标注
  `rotated`（更早事件已按上限丢弃，不假装完整）。总量由 `pruneRuns` 每日低峰清理（按
  `sessionRetentionDays`（缺省 30 天）/`maxRuns` 50）——**轮转只挡单 run 体积，总量靠保留期**。
- **CLI（只读）**：`minipibot runlog <list [--limit N] | show <runId> [--from N] | replay <runId> [--from N]>`；
  `replay` 缺省做**重放预演**（重建该步之前的骨架，不执行任何动作）；`--confirm`（CLI 全局 `--yes`）
  才做**只读重跑**——固定走编码子会话只读工具面（写/执行工具物理不在册）、提示词来源可追溯
  （`--prompt` > 任务记录 goal > run_start 摘要）、**必须有工作区身份**（无记录即拒绝，绝不在未知目录只读执行）、
  不取工作区锁（只读、可能读到在途变更的半成品状态，回执已标注）。
  属 P2，绝不让回放变成第二个执行面。`run` 命令名已被服务前台入口占用，故用 `runlog`。
- **R2 卡死规则**（`task.stuckRule`，缺省 false = 现状逐字节一致）：开启后在定向修复循环里按轮记
  「失败检查数」（`verify.checks` 非 pass 计数），**连续 3 次不降且仍 >0** ⇒ `no_progress` 停止
  （与 `repeat_fingerprint` 互补：后者判同样失败重复，本条判失败在变但数量不减的原地打转）；
  数据不足（<4 个采样）一律不判（fail-open，绝不把无法测量误判成卡死）。
- **R3 Run 预算池**（env-only，缺省关）：`MINIPIBOT_RUN_BUDGET_USD/TOKENS/MS`——同一 runId 跨步骤
  **累加**（子步骤不另开配额，修复轮同池），超限只在「进入下一步」时给可读拒绝文案，**不杀在途**；
  未配置时 `runBudgetLimits()` 返回 undefined，全链路零行为变化；记账失败 fail-open。
- **R5 评审器校准**（check-the-checker，只读、零模型调用）：`minipibot review audit [--limit N]` 扫
  `<stateDir>/tmp/reviews/*.md`（BRD-026 回执），按评审契约统计**报告缺陷**——缺首行三值结论、
  缺证据等级标注、缺 `文件:行号` 指认、缺 Dropped 清单、首末结论不一致；输出合规率/结论分布/最值得
  人工复核的 5 份。「拿已知正确结果跑漏报率」需重放历史变更 + 模型调用，属人工触发面，本命令不做。
- **R8 降级可见化**：memory 初始化失败不再只留日志——会话注入段加「记忆不可用（降级运行）」，
  要求模型在回复末尾**如实告知用户**（不隐瞒不夸大）；恢复后该段自动消失（无记忆/群聊不受影响）。
- **R4 计划 DAG 静态校验**（P3-1，纯收紧，缺省生效于「给了 nodes 时」）：`propose_plan` 可选 `nodes[]`
  （id/goal/depends_on/done_condition/tool/input_ref），宿主侧 fail-closed 校验（`src/chat/plan-nodes.ts`
  纯函数）——id 唯一且小写、**depends_on 只允许引用更早节点**（一条约束同时排除环与引用后文）、
  声明 `tool` 的节点必须在会话可用工具内且**必须有 done_condition**、节点 ≤10。不合法直接拒绝出卡
  （零副作用）；未给 `nodes` 时行为与历史逐字节一致。**波次披露**（P3-2 的静态子集）：`planWaves` 由依赖推出执行波次——
无依赖且只读的节点同波**可并行**、**声明变更工具的节点恒独占一波**（不引入任何新写协调，One Writer 原样保留）；
缺省不给只读集时一律按变更节点处理（fail-safe，不谎报可并行）。当前**仍串行执行**，波次只作披露与后续接线输入。
- **预算池跨子任务继承**（R3 继承面）：`withRunBudgetContext`（AsyncLocalStorage，嵌套保留**最外层**
  runId）——编码委派的 `runTurn` 整体在根 run 上下文里执行，`delegate_task` 的 spawn 开新子任务前
  先查根预算（超限拒绝新 spawn，不打断在途），子任务记账并入根池。
- **harness 四位一体指纹**（`src/chat/harness-fingerprint.ts`，纯记录，缺省开）：`model + promptHash +
  toolsHash + rulesHash`（prompt 只哈希注入段，**不含**记忆快照/SOUL 正文等数据；rules 含信任档/审批模式/
  白名单/敏感与硬拒/沙箱/编码后端/codemode）。随 `ChatResource.harness` 下发，经 `onTurnUsage` 落
  `sessions/<…>/index.json` 的 `harness` 字段，**同指纹不重写**（不制造逐轮写盘）。指纹不参与任何准入判定。

### 会话派生索引与保留期（BRD-017）

- **派生索引**（`src/chat/session-index.ts`）：`sessions/<…>/index.json`（0600 原子写）承载 turns/tokens/costUsd/model/lineage；`runTurn` 返回 usage → `onTurnUsage` 采集；60s 节流 flush + 关停兜底；fail-open。正本 JSONL 不动。
- **保留期**（`src/ops/session-retention.ts`）：每日随 tmp-cleanup 时刻清理 transcript mtime 早于 `session.retentionDays`（默认 90，0=关）的会话目录；index.json 不续命；活跃会话跳过；CLI `session prune` 默认 dry-run。
- 测试隔离守卫：测试进程 stateDir 指向真实 `~/.minipibot` 直接抛错（`test/helpers.ts`）。

### 装配不变量（省内存硬规则，违反即评审不通过）

1. 最小装配（`src/agent/session.ts`）：`DefaultResourceLoader` 显式 `noExtensions/noSkills/noPromptTemplates/noThemes/noContextFiles`；内建工具全关（`noTools: "builtin"`），能力一律经 `customTools` 注入。**不能传 `tools: []`**（显式空 allowlist 连 customTools 一起过滤）。新能力优先复用开源 pi 扩展，逐个评估内存与依赖。
2. `SettingsManager.inMemory()`；`cacheWarming: "off"`；thinkingLevel 默认 `medium`（`/thinking` 可切）；`compaction: { enabled: true }` 仅兜底。
3. 工具按信任档位注入（单点 `src/chat/assembly.ts` `trustFor`/`chatToolsFor`，勿在别处复制判断）：admin = `MINIPIBOT_ADMIN_USERIDS` ∪ `pairings.json` 已配对（动态并集，配对即时生效 + 信任提升自动回收空闲会话重建）。
4. **工具循环熔断**（`src/agent/tool-breaker.ts`）：全部 customTools 单轮同工具超 `MINIPIBOT_TOOL_CALL_LIMIT`（20）即熔断返回引导信息强制止损；runTurn 开始重置。
5. 聊天 JSONL + TTL dispose；定时任务 inMemory 即用即弃；不靠 compaction 续命。
6. retry 默认 3 次；runTurn 内置单轮超时 abort；`prompt()` 真正 settle 后才返回。
7. `agentDir`/`authPath`/`modelsPath` 全指向 bot 状态目录；models.json 缺失显式 `null`。
8. 完成判定以 `agent_settled` 为准；本轮文本只取**本轮** `message_end`——勿用 `getLastAssistantText()`（失败轮会漏回上一轮答案）。

### 资源预算（Pi 4；除标注外均为估算，无实测）

| 项 | 数值 | 状态 |
|---|---|---|
| 裸 Node RSS | ~35–50MB | 估算 |
| SDK import RSS | 92.5MB 实测(macOS)；Pi ~120–150MB | 估算 |
| Pi 4 稳态 | 150–200MB+，贴近 200MB 预算线 | 估算 |
| systemd 护栏 | MemoryHigh=350M / MemoryMax=450M | 建议值 |

**上机待办三点实测**：import 后 RSS、10 轮会话后 RSS、峰值 RSS（含 QuickJS worker / MCP SDK 懒加载增量）。实测前上述数字不得对外表述为实测结论。

### 内存预算守卫（BRD-054，`src/ops/memory-guard.ts`，缺省开）

- **定位**：systemd MemoryHigh/MemoryMax 是进程外唯一防线（超限直接 cgroup OOM kill，进程无感知无自救）——本守卫在超水位**前**给进程留出自救窗口，纯保护性护栏缺省开（与工具熔断/轮超时同列；`memory.guardEnabled=0` = 现状逐字节一致）。
- **水位判定**：挂 60s sweeper（`MemoryGuard.tick()` 与 `health.sample()` 同采样周期）。`memory.warnMib`（缺省 300）/ `memory.maxMib`（缺省 400，按 systemd 建议值 −50 推导；≥ warn+16 fail-closed 拒启）。滞回：进 high 需连续 3 tick ≥ warn（3 分钟），回落需连续 5 tick < warn−16（5 分钟），进 critical 立即（安全优先）。**度量源对齐（BRD-056）**：判定值优先 cgroup 执法量（v2 `memory.current` / v1 `usage_in_bytes`，与 systemd MemoryHigh/Max 同口径，含 page cache——RSS 自报正常而 cache 顶高执法量时内核先动手，守卫自救窗口不能落空），读不到回退 RSS（fail-open，行为与 BRD-054 一致）；cgroup 读取单源 `src/infra/cgroup.ts`（doctor 限值对照共用）；`/status` 水位行/提醒卡/L3 文本/diag/doctor 标注度量源，`rssMib` 恒报真实 RSS 同屏对照。
- **动作阶梯**：L1 告警 = log + diag `memory-pressure` 采集点 + 推送提醒卡（回落 `WECOM_NOTIFY_CHATID`，orca/ease/task 桥同先例；同水位期同档位一次，失败重试封顶 3 次，回落不推恢复卡）；L2 降载 = `router.retireAllIdle()` 回收全部空闲会话（在途会话不受影响——router 既有语义；JSONL 持久化重开自动恢复；升级 critical 再卸一轮）；L3 限流 = critical 且 `memory.shedCoding` 显式开（缺省关）时 `pi_code_agent` 工具入口返回可读拒绝文本（进程内单例缝 `codingShedReason()`，`createPiCodeAgentTool` opts.guard 注入——未注入/undefined 行为与现状逐字节一致）。**边界**：管理员显式 `/code` 与外部引擎不受 L3（人是最终决策者，告警卡已提醒）；不做 GC 提示/杀在途轮/降 compaction（BRD-049 红线与装配不变量）。
- **可观测**：`/status` 健康报告尾行内存水位（正常/高压/临界三态，守卫关闭或缺席时与现状一致）；doctor `memory` 体检组（off 单行 info；on 水位展示 + serve 在跑时实时压力 + cgroup MemoryMax 对照——`maxMib ≥ cgroup 限值` error、余量 <10% warn、非 cgroup 环境跳过不误报）。

### 通道：企业微信·智能机器人（`src/channel/wecom.ts`）

- 收信：`message.text` 事件 → 归一化（单聊 key=`from.userid`、群聊 key=`chatid`，统一加 botId 前缀）。msgid 去重：进程内 LRU（512）。
- 回信：`replyStream` Markdown，单帧 ≤20480 字节，超限按 UTF-8 码点切分多条。主动推送 `sendMessage(chatid, markdown)` → `WECOM_NOTIFY_CHATID`。
- SDK 内置认证/心跳/指数退避重连；debug 日志会打印完整消息帧，注入静音 logger。瞬断只记日志交 SDK 重连；**终态才退出进程**交 systemd Restart：`WS_AUTH_FAILURE_EXHAUSTED` / `WS_RECONNECT_EXHAUSTED` / 被新连接踢下线。
- **新 bot 配对**（`src/config/pairing.ts`）：单聊发「配对」→ 6 位配对码（10min）→ 运营者执行 `minipibot admin pair <code>` 写入 pairings.json；配对后下一条消息自动升级管理员（回收空闲会话重建，免 /new）。

### 通道·ease 桥（BRD-052，`src/ops/ease-bridge.ts`，默认关；2027-01-01 流面重构）

- **用途**：ease-cli/OmniSight 任务事件反向通知——仿 orca 桥「确定性判定、零模型参与发现」。上游 0.9.2（schema 5）已把事件面下沉进 CLI（`task watch-stream --json --card`＝账号级 SSE 事件流，逐帧自带渲染完成的通知卡文本——EM-121/122「bot 零呈现逻辑」），本桥两平面：
  - **monitor 面**（poller 60s 档）：`status --json` 三态探针——`healthy` 静默运行／`recovering`（服务可达但未登录）推「需要 /login」提醒卡（同一失效期一次、持久化 `loginNotified`、healthy 复位；推送失败重试 3 次封顶防毒丸）／`unreachable` 与未知状态静默待恢复不猜（diag 静默因恢复即清）＋**执行中平安卡 watchdog**（10min 无成功推送且存在在途任务〔非终态、非待人态〕时聚合播报——流静默期用户零感知的兜底）。
  - **stream 面**（能力探针门控：`agent-context` schema ≥5＝watch-stream --card 契约在位；schema ≤4 不武装 diag 明示 `eventsMode: legacy`，每 10 tick 复探、CLI 升级无需重启自动跟进）：长驻 `watch-stream --json --card --timeout 96` 子进程逐行消费（`runCliStream` 流式原语）——CLI 预渲染卡原样直达推送（经 markdown 降级链）；**游标＝最近一次推送成功的帧游标**（推送失败＝窗口冻结＋首帧行回填「失败帧游标−1」，下窗重放即重试——少量重复换不丢帧）；正常退窗（exit 0/3）秒级重订、短命退窗降频防 EOF 循环；错误退窗（auth 401/NOT_LOGGED_IN 等）退避 pollMs，登录分型提醒由 monitor 面承接。
- **事件推送全自动**（账号级流全量覆盖，无需登记）：`/ease status` 只读排障（活内存快照：事件档 stream/legacy、流面游标/帧计数/退窗形态、推送目标缺失明示）；`/ease watch/unwatch` 登记面已随消息差量轮询桥退役（落 help 说明不静默）。单点 `src/ops/ease-watch.ts`，serve-inbound stage-0 装配（仅单聊管理员，/tasks 同款门禁）。
- **聊天内只读查询**：经 bash 内置只读免审直达（`tools/bash.ts` `EASE_CLI_READONLY_*` 只读族——task/project/team/repo/issue/self-heal/cleanup 查询子命令白名单，全局 flag 剥离、变更面 fail-closed 走审批链）——替代已删除的 vendored `skills/ease` Python 派发表；skill 知识面改用上游 deb 自带 `omnisight/ease-cli` skill 包（`/opt/ease-lynes/resources/skills/omnisight/ease-cli/`，与装机 CLI 版本同源，升级后重装一次即同步）。
- **配置**：`ease.bridgeEnabled/bridgePollMs(60s)/bridgeNotifyChatid/bin`（env `MINIPIBOT_EASE_BRIDGE*` / `MINIPIBOT_EASE_BIN` 同义；缺省回落 `WECOM_NOTIFY_CHATID`；off = 零启动零推送；`bridgeActivePollMs` 已随流面重构移除）；状态 `<stateDir>/ease-bridge.json`（0600 原子写；cursor/capability/diag，旧版会话登记字段读取即退役）。CLI 解析 `src/ops/ease-cli-resolve.ts`（`MINIPIBOT_EASE_BIN`/`EASE_CLI_BIN` → PATH → 安装位置）。
- **架构合并（BRD-052）**：桥骨架机械件（CLI 子进程截断捕获、**流式逐行子进程**、字节分片、markdown 降级、轮询器单 timer/重入/读时对账、状态文件读写）单点 `src/ops/bridge-runtime.ts`——orca-bridge 复用（公开 API 零改动），ease-bridge 同源；**timer 与状态文件两桥各自独立**（两编排域生命周期不同，合并 timer 属过度设计）。

### 通道·Orca 编排桥（BRD-037，`src/ops/orca-bridge.ts`，默认关）

- **用途**：bot 经 orca-ide CLI 委派 Orca 跑 agent 任务后，Orca 邮箱事件（澄清 ask / 权限升级 escalation / worker 完成）由桥轮询并推送企微（`orca.bridgeNotifyChatid`，缺省回落 `WECOM_NOTIFY_CHATID`）；答复由会话内模型执行 `orchestration reply/gate-resolve/deny`（编排知识在 `skills/orca` SKILL.md）。
- **旁观口径**：只读 `orchestration inbox --json`（绝不 `check`——消费式会夺走 agent 的邮件）；worker 间邮件（`to: dispatch:*`）不推；首轮基线跳过（存量不推）；Orca 不可达/CLI 缺失静默待恢复。
- **句柄保活自愈**：每 5 轮 `terminal list` 验活——serve 重启会以新句柄恢复终端（空壳 tab `verdict: exited`）、空闲终端会被回收，句柄消亡即重建并更新状态文件（模型侧现读永得活句柄；运营者固定句柄只告警不重建）。
- **模型侧执行入口 = `orca_exec` 受管工具**（`tools/orca-cli.ts`）：args 数组直传（长文本免引号）、`from:"@bridge"` 执行时现读活句柄注入 `--from`（仅 schema 声明接受的 orchestration 子命令）——模型永不手填 `term_*` 句柄与 env 前缀（2026-12-20 三次同型事故的根治层）。
- **专属终端句柄**：`terminal create` 一次落 `<stateDir>/orca-bridge.json`（0600 原子写），模型侧编排命令统一 `--from <该句柄>`；运营者可用 `orca.bridgeTerminalHandle` 固定。
- **数据根单源**：`orca.userDataPath`（env `MINIPIBOT_ORCA_USER_DATA_PATH`）→ 桥子进程注入 `ORCA_USER_DATA_PATH`（无头 serve 独立 profile）；模型侧经 `env ORCA_USER_DATA_PATH=… orca-ide …` 前缀（bash 工具 argv 直跑，`VAR=x cmd` 语法不可用）。
- 推送失败不标 seen（下轮重试）；tick 异常绝不外抛；`orca.*` 需重启。
- **任务分任务跟踪监控（BRD-038，随桥启用，无新配置键）**：orca_exec 派发 `worker-start`/`dispatch` 出卡前注记 → 30min 发现窗口内 tick 经 `worker-list` 注册跟踪（title 经 `task-list` 补）→ 跟踪期差分状态 + 主动探测 `worker-show` 的 `observation.agentWait`（停在人答 prompt 是邮箱永远看不到的盲区，非 null 推高优卡、同一等待期一次、null 复位、absent 不计）→ 终态结算即注销（邮箱 worker_done payload 命中 dispatchId 先结算免重推；差分发现延迟 2 tick 给邮箱让路）→ 跟踪表清空回纯邮箱桥（零开销）；心跳汇总卡 10min（`lastPushAt` 含邮箱通道）、僵尸 6h 每任务一次「长时间无进展」（不自动停）、行消失 3 tick 经 task-list 定性（完成结算/否则丢失卡）；跟踪表 + lastMutationAt 持久化 `orca-bridge.json`（跨重启恢复）；已知边界：隔夜批准的审批卡在窗口外执行则不注册（邮箱通道仍推终态）。
- **实战复盘改进（BRD-043，2026-12-24，R1–R9 全量）**：
  - **R1 CLI 多路径回退**（`src/ops/orca-cli-resolve.ts` 单点，桥/orca_exec/doctor 共用）：显式 `orca.bin` → env `ORCA_BIN`/`ORCA_IDE_BIN` → PATH 双名 `orca`/`orca-ide` → 常见安装位置（与 skill 侧 orca-tasks 同口径）；候选死链（ENOENT/EACCES）逐个跳过，全部失败报错含探测清单；成功候选进程内短缓存（失败不缓存——修复后免重启恢复）。doctor 新增 orca 体检组（`src/ops/doctor-orca.ts`：CLI 候选/`--version` 自检/数据根可写/serve 可达——serve 不可达按 warn 口径）；`/orca status` 静默态按 `diag.quietReason` 分类（cli-missing ≠ runtime-unavailable，附修复指引）。
  - **R2 僵死 worker 一键清理**：`/orca cleanup <dispatch>` 复合宏（审批模式管理员单聊）——检测（worker-show 只读，**非 failed/异常态拒绝，防误杀在途**）→ 一张 managed 宏卡（展示完整序列 worker-abandon→worker-stop→terminal close + dispatchId）→ 批准后 `executeManaged` 内宿主按序执行（逐条审计留痕）→ 复验 worker-list 无该行，回执含已执行/失败清单与手工续清命令。
  - **R3 派发前置校验**：worker-start/dispatch 出卡前只读查 `agent list --json` 比对 `--agent`（不匹配零卡零副作用拦截 + 列出全部可用别名）；查询失败 fail-open；结果 60s 短缓存；变更执行返回 stderr 命中 agent 类错误自动补查清单（错误增强）。
  - **R4 轻量预评估**（`src/chat/orca-preflight.ts`，缺省关 `orca.preflight`）：worker-start 出卡前一次性无工具 LLM 判定（viable/not-viable/split-suggested），not-viable 直接把结论回给用户（0 卡 0 worker；文案明示「强制派发」用户显式意愿不被阻断）；fail-open 走现状派发；结论进日志 `[orca-preflight] decision`。
  - **R6 orca 派发计划信封**：`propose_orca_plan` 工具（审批模式管理员，与 propose_plan 同注入面）提交计划卡 → 批准后注册 orca 信封（`ApprovalEnvelopes.registerOrca`——族仅 worker-start/reply/gate-resolve，`deny/computer/send/terminal send` 结构性排除）→ 窗口内（30min 对齐）命中族的 orca_exec 变更直接执行并计数审计；`/stop` 同时作废 bash + orca 两类信封。
  - **R7 结算窗口期消除**：①读时对账——`/orca status` 等经 `tickNow()` 去抖触发即时结算（inFlight 重入保护已有）；②在途自适应加频——单 timer 变频（跟踪非空 → `orca.bridgeActivePollMs` 短档 15s，清空回落 60s；不新增常驻 timer）；③时效标注——`/orca status` 与 `/code status` 区块每行附「数据截至 <时刻>」。
  - **R8 跨会话任务快照**：②「状态先查」纪律注入 orca_exec promptGuidelines（回答任何 orca 任务状态前必须先查 worker-list/task-list，禁止凭会话记忆作答——e2e 装配级断言钉死）；③结算回注（邮箱全卡与差分简卡两路径均触发 `onSettled` → `router.note` 向发起会话回注含终态与 dispatchId 的最新事实——compact 摘要里的「进行中」叙述被显式覆盖）。
  - **R5 只读脚本快速通道**（`tools/risk.ts` `isReadonlyScript` + `tools/script-shell.ts` 接入，缺省关 `approval.readonlyAuto`）：开启后 run_shell_script 提交的脚本经 `parseCommandSegments` 每段判定——命令族在只读清单（matchesReadOnly 同源，jq 已扩展入清单）+ 无写重定向/副作用结构/子 shell → 确定性 0 卡执行（审计 `[script] readonly-autoallow`）；任何一段不满足维持完整审批链；敏感/硬拒先行完全不变；开关关行为与现状逐字节一致。
- **会话链路压缩（BRD-044，2026-12-24，A1–A3/B1–B4/C1–C2 全量）**：
  - **A1 只读白名单扩容**（`tools/orca-cli.ts` READONLY 清单数据扩充，fail-closed 语义不变）：orchestration 之外组的纯只读子命令首批入列——`worktree list/show/current/ps`、`repo show/search-refs`、`project list/setups`、`tab list/show/current/annotations`（全部经 `agent-context --json` v1.4.320 schema 逐条核实无副作用；Orca 升级时按 schema 核对更新）。
  - **A2 桥句柄三态与报错指引**（净增量——043 R1 已覆盖 CLI 回退/doctor 组/quietReason，不重复）：`orca-bridge.json` 增 `handleLostAt`/`handleRebuiltAt`/`handleFailStreak`（validateHandle 判亡即记、createTerminal 成功复位）；`/orca status` 句柄行三态渲染——「自愈中（失效于 <ts>，重建窗口 ≤N 秒，连续失败计数）」vs「未初始化（从未创建）」vs「就绪」；orca_exec 句柄类报错统一附「预计 ≤N 秒后重试，勿改配置」（N = 5 轮 × bridgePollMs，`LIVENESS_EVERY_N_TICKS` 导出单源）。
  - **A3 回执溢出落盘接线**（BRD-006 R4 spillResult 原语）：orca_exec 结果超 20K 与 `/orca tasks` 超 12K 均落盘 `tmp/spillover/`——桩含首尾预览（尾部行不再丢失）+ 截断点标注（字符/行）+ 聊天会话续读指引（`--limit/--cursor` 分页）；大 JSON 超阈值先 compact 重试（缩进膨胀 2–3× 回内联）；阈值内输出逐字节不变、落盘失败回退纯截断。
  - **B1 一键全景 status**（`skills/orca/scripts/orca-status` 新 sibling，cli.py 增 `status` 子命令派发）：一条只读命令输出 runs 概要 + 当日/在途 tasks（在途跨日期恒收录）+ workers 全景 + 桥状态（读 orca-bridge.json，缺失降级明示）；头部「活跃 worker：N 个」判定行（非终态行数，agentWait 算在途）；`run_adopted_skill args=["status"]` 免审批直达——**新增 sibling 改变整包指纹，已固化环境需 `/skill solidify orca <hash> --refresh` 重钉**。
  - **B2 命令存在性预检**（`tools/orca-cli.ts`，与 043 R3 共用出卡前 preflight 缝）：变更路径提交审批卡前经 `agent-context --json` schema（60s 有界缓存，fail-open）核实「组+子命令」存在——臆造子命令/未知组零卡拦截并附有效清单（ORCHESTRATION_SUBS 语义推广到全组，#112/#113 废卡根治）；Unknown flag 类 stderr 报错增强附 usage 指引；SKILL.md「先查后跑」补纪律条（e2e 装配级断言）。
  - **B3 worker-start 重复派发检测**（确定性零模型，fail-open）：出卡前只读查 worker-list 在途行 → task-list 富化任务文本（worker-list 行本身无 objective/spec，schema 实测）→ 规范化比对（首 80 字符互为子串且双方 ≥40 字符，或公共前缀 ≥60 字符）→ 相似回确认提示不静默双开（模型向用户确认后重提交走原审批链，复用既有问句形态不新增卡型）。
  - **B4 有界等待模板**（`skills/orca/SKILL.md`「有界等待」节单点 + promptGuidelines 纪律）：等待任务结果一律用有界模板——窗口 ≤96s（120s 预算减余量）+ 每 ~15s 心跳输出 + 到期未达终态即退出报告现状与续查指引；勿自写无界轮询（#114 被 120s 强杀）；playbook 终端闭环节互链一行。
  - **C1/C2 派发 spec 约定**（`skills/orca/references/playbook.md`「派发 spec 约定」节单点 + SKILL.md 互链）：同步/批量任务 spec 开头固定两步——①网络可达性预检（浅探测带超时上限，不可达标注 unreachable 跳过不中途提问，产出汇总可达结论；**环境类降级标注、决策类才升级提问**）②换行符噪音判别（脏仓库先 `git diff --ignore-all-space --stat` 区分噪音与真实冲突再定同步策略）。

### 通道·bot-swarm-dsh 出站桥（BRD-053，`src/ops/swarm-bridge.ts`，默认关）

- **用途**：接入 `bot-swarm-dsh` 中心网关（多 MiniPiBot 协同编排）——纯出站 WSS（Node 内置 `WebSocket`/`fetch` 零新依赖，**不引入 swarm SDK**，hub 侧改兼容）、hello 能力注册、任务执行回执、断线 resume burst 幂等恢复（账本 `(namespace, messageId, attemptId)` 持久化 `<stateDir>/swarm-bridge.json` 0600 原子写；重启后在途任务报 `interrupted` 不重放）、大输出 artifact 上传（sha256）+ `redactText` 脱敏、`usage` 回传。
- **配置**：`swarm.enabled/url/botName/tokenEnv/namespaces/tlsPinFile/caFile/trustMode/maxConcurrent(1..8)/skills/heartbeatMs/reconnectMaxMs`（env `MINIPIBOT_SWARM_*` 同义，见 env 表；token **仅 env** 明文入 config.json 即拒；TOFU 指纹库/CA 强制落 `<stateDir>`；skills 空名单 fail-closed 全拒）；`swarm.*` 需重启。
- **信任档 `swarm.trustMode`（默认 `solidified-only`）**：`solidified-only`（固化技能 + 无工具 prompt）/ `readonly-plus-solidified`（+ 只读诊断）/ `local-admin-approval`（变更类经企微审批桥）/ `agent-session`（完整 agent 会话）。**信任红线不回退**：远端消息永不写 memory_*、永不触发 skill-reflection、永不继承管理员会话；coding 模式恒 `rejected_policy`（D3）；远端「代批」指令绝不接受；`approvalPolicy: "local-admin-only"` 仅 local-admin-approval 档生效。
- **agent-session 档（2026-12-28 用户拍板）**：prompt/`readonly-diag`/legacy 纯文本任务交 **Claude Agent SDK 会话**执行（`src/ops/swarm-agent.ts` `createSwarmAgentAsk` 复用 `tools/claude-sdk.ts`：懒加载、超时/中止贯通）；**配置参考 `~/.claude/settings.json`**——`settingSources` 显式 `["user","project","local"]`（R3 单源），用户 settings 的 env（模型端点/凭据）、`permissions`（allow/deny/defaultMode，危险命令防线）与 model 全部继承 claude code 原生语义，不另建 canUseTool 门禁；能力边界声明经 preset `systemPrompt append`（`SWARM_AGENT_BOUNDARY_PROMPT`：无 MiniPiBot 管理员工具/不可信数据围栏/不虚报执行，e2e 装配级断言钉死）；每任务一次性 query，草稿 cwd `<stateDir>/tmp/swarm-agent/`（用后即删，tmp 总账 ❌ 登记）；**未装配执行器 → `rejected_policy` fail-closed，绝不静默降级 one-shot**。
- **可观测**：`/tasks` swarm 域（连接态/在途/待审批，未启用明示）；doctor swarm 组（url/TLS/tokenEnv/hub 连通/skills 漂移核查）；CLI `minipibot swarm status|test`。

### 通道·附件与图片（`src/channel/attachments.ts` + `attachment-service.ts`）

- 仅管理员单聊可发文件或 `/attachment <HTTPS 链接>`；先回任务号后台下载（SSRF 校验流式接收，默认上限 100MiB）；每进程 ≤2 下载、8 保留附件、1 全文总结；普通附件 15min 过期、总结 24h；启动恢复已落盘任务。Markdown/TXT/文本层 PDF 分块问答 + 后台全文总结（PDF 用 pdftotext）；无效附件事件回错误提示不静默丢弃。
- **纯图菜单与选项 A 路由（2026-12）**：
  - 菜单：`1` 提取 Markdown / `2` 总结 / `3` 直接提问 / `4` 保存知识库 / **`5` 编辑·换背景（canEdit=isMediaEditReady 时展示：media.enabled 且生效 provider 声明 edit_image）** / `0` 取消。
  - **选项 A 分流**（`handleText`）：`0/取消`、`1/2/4/保存` 维持确定性附件流；`3/5` 引导文案；**其余自由文本统一经 `onVisionHandoff` 交接主会话**（模型自动判断回答图片问题或调 media `edit_image`），交接 null/异常无缝回退附件问答。
  - 交接成功置 `handedOffToMain`：后续普通文本全部放回主会话（**连续多轮精修**），仅 保存/取消/`/attachment` 留附件流；`inbox.resolveImage` 受控查找并顺延 15min TTL。
  - serve `visionTurn`：vision 已配置 → 带图整轮；无 vision 但 canEdit → 注入 `att:<id>` 宿主指引（tool_search → media edit_image，兼容 P2 deferred）。
- **media edit_image 安全收口**（`tools/batch-tools.ts`）：`sourceImage` 仅接受 `latest` / `att:<id>`（用户上传原图）/ `media:<文件名>`（本会话生成/编辑产物），经 `confineAttachmentImage` 附件目录围栏（拒符号链接/越界/任意路径与 URL）；产物记 `ref=media:<文件名>` 支持连续精修；额度内免审批与自动投递同 generate_image。
- **provider 双协议**（`tools/media-minimax.ts` / `media.ts`）：MiniMax 端点走 JSON data URI `/images/edits`（`isMinimaxImagesEndpoint` 识别），标准 OpenAI 兼容端点走 multipart/form-data；GIF 拒绝；`media.maxUploadBytes`（1..100MiB，缺省 10MiB）峰值内存护栏。

### Gateway 对外服务网关（BRD-015，`src/gateway/`）

- **按协议分端口**：A2A（`MINIPIBOT_A2A_SERVER_PORT`，默认 0=关）与 MCP（`MINIPIBOT_MCP_SERVER_PORT`）独立 bind/token/名单；冲突 fail-fast、监听失败全量回滚；`GET /healthz` 免认证。
- **统一安全中间件**：恒定时间 Bearer；**非 loopback 绑定无 token fail-closed 拒启**；Origin 校验；跨协议共享并发槽（默认 1，满即拒不排队）；固定窗口限流（60/min）；结构化审计（绝不记 token 原文与请求参数）。
- **多 caller 凭据（R7.1）**：`MINIPIBOT_GATEWAY_CALLERS`（仅 env）named caller 命中即认证并携带命名身份（审计 `caller:<name>`），protocols/skills 按调用方投影裁剪（agent card / tools list / 调用门同视野，越权与名单外同路径拒绝不泄漏存在性，caller 配置不可扩权超出协议名单——取交集）；未命中走公共 token 兜底（存量零改动）；token 仅经 tokenEnv 现读 env（撤销即时生效），明文凭据键解析即拒，配置非法在 Gateway 启用时 fail-closed 拒启。
- **CapabilityCatalog 单一真相源**：仅白名单内 skill 暴露（**空名单=全拒**）；script skill = 哈希 pin 校验；prompt skill = SKILL.md 正文 ≤16KiB + 一次性无工具 LLM；**绝不暴露内置工具/私有记忆/自由 bash/审批面**，无「一键暴露」开关。
- **A2A**：0.3 JSON-RPC over HTTP；agent-card 双路径；`message/send` 同步终态；消息 `skill <name> <指令>`。
- **MCP**：官方 SDK StreamableHTTP `/mcp`（无状态 JSON 模式）；工具 `skill_<name>`；**端口 0 时零加载零内存**；MCP 2026-07-28 前向兼容（BRD-021：版本门禁 -32022 / `server/discover` 宿主直答 / 缓存提示注入 / SDK 未知版本头改写；`npm run check:mcp-sdk` 钉 Phase 2）。
- **mcp-stdio 薄壳**：`minipibot gateway mcp-stdio`（bin 最早分派直跑）stdin↔loopback 纯转发，绝不加载 Pi SDK。
- token 仅允许环境变量提供（明文写 config.json 拒绝）；`minipibot gateway status` / doctor 体检；测试 `test/gateway/`。

### 受管工具体系（BRD-008）

宿主工具统一「目录 → 投影 → 受管 invoke 收口」三段管道；装配不变量不回退。

- **目录**（`src/agent/tool-catalog.ts`）：稳定 ID `minipibot/<名称>`；`tools.groups.<group>=off|direct|deferred` 现读；冲突候选撤下；诊断不连外部。
- **发现**（`tool-discovery.ts`）：SDK 原厂 tool_search 扩展；deferred 激活请求过滤为当前可见集合；deferred 工具经 ctx.executeTool 到达也实时复查资格。
- **invoke 收口**（`tool-invocation.ts`）：callId+检查点 → audit:requested → authorize → ApprovalGate(kind=managed) → audit → dispatch 检查点 → 最终复查 → 后端；三处强制审计边界任一失败 → audit_unavailable 且后端执行 0；重启恢复恰结算一个终态。
- **持久原语**：`writeJsonDurable` 三态；受管审计独立轮转 JSONL（尾校验和、排他锁）；受管结果 = tmp/tool-results 不透明 ID + HMAC（跨主体零路径泄漏）。
- **宿主工具集**（`src/chat/host-tools.ts` + `tool-assembly.ts` 装配单点）：session_search/skills_list/skill_view/skill_manage/clarify/todo_list/tool_result_read/cronjob_manage + delegate_task/task_panel/message_agent + web_search/web_extract + desktop/media/connectors + browser/browser_vault + **orca_exec**（BRD-037：Orca CLI 受管入口——数据根/桥句柄自动注入、`--from` 仅 schema 声明接受的 orchestration 子命令注入、`--wait` 拒收、长文本参数免引号直传；**只读白名单直跑，变更类经审批卡由宿主执行（passthrough 旁路已封死），敏感/硬拒先行不可经审批放行**；会话级注入：privileged 只读版 + 审批模式管理员审批版）。
- **MCP 受控装配**（`mcp-assembly.ts`）：config.json `mcp.servers` 单源；缺省 exposure=deferred；宿主守卫在 hook 层收口授权/审批（armed-retry：首调 block 出卡 → /approve 武装 HMAC 绑定 → 原样重发恰放行一次）/审计/熔断；结构变更 60s sweeper 重建生效。
- **delegate_task** 有界子任务委派（并行度默认 2，第 3 个排队；独立 inMemory 子会话；/stop 贯通）；**task_panel** 私有任务面板（CAS 状态机）；**workflow**（`cronjob_manage`）：模型侧入口 + 原单聊确认启用 + claimOccurrence 唯一键 + 投递状态机。
- 可观测：`minipibot doctor --tools`（目录矩阵）/ `--tool-audit <callId>`（审计对账）。

### CLI 模块化（BRD-016，`src/cli/`）

- `index.ts`（main + COMMANDS 注册表 + LOADERS 懒加载）+ `framework.ts`（零依赖解析框架）+ `output.ts`（Out 封套 + 自动脱敏）+ `terminal-chat.ts` + `commands/*`；只做解析/校验/渲染/退出码，业务规则留领域层。
- 命令树：服务与系统（start/run/stop/restart/status/logs/update/version/service/doctor/pi）、对话（chat/ask）、配置（model/channel/job/hook/config/project/workspace/sandbox/admin）、业务域（skill/memory/session/approval/task/tmp/evolution/reflect/gateway）；**`setup` 100% 兼容别名**；`self-repair` 在 loadConfig 前拦截。
- 退出码：0 成功 / 1 运行时错 / 2 参数错·未确认·服务存活拒绝 / 3 status 未运行或 doctor 有 error。全局选项须置动词前；任一级 `--help`。
- **懒加载不变量**：重模块（Pi SDK/serve/WeCom SDK/MCP SDK）仅在命令 run() 内动态 import；冷启动守卫测试钉死轻命令零加载重模块。
- `ask [提问]` 默认 `--no-tools` + inMemory（纯问答零副作用）；显式 `--tools` 放开 operator 工具面。
- 破坏性操作经 `confirmDestructive`（非 TTY 无 `--yes` 拒绝）；服务存活时 `session clear`/`memory clear` 等直接拒绝（防内存态与磁盘互踩）。
- 脱敏单源 `src/infra/redact.ts`；`--json` stdout 恒为合法 JSON。
- setup 分步向导（TTY）：`minipibot setup` 交互配 provider/模型/角色键/media 计费门，每步即时落盘；非 TTY 保持旧一次性命令行为。

### 记忆与权限策略

**memory（按 chatKey 私有）**

- `@amaster.ai/pi-memory` Mode 2 宿主控制。每单聊一个私有 MemoryStore（`memories/<sanitizeId(chatKey)>/`），MEMORY/USER.md 按当前文件版本生成过滤快照，由 SDK 当轮提示投影注入。更正、删除和新增下一轮生效。**群聊无 memory**。
- 60s sweeper 检查 SOUL.md/corrections/skills 并回收受影响的空闲会话。单聊记忆文件在模型轮开始时检查版本。记忆变更前按宿主入口规则轮换备份。
- BRD-011 的 `/memory` 是宿主直答入口（status/list/search/accept/reject/clear 和「记住/更正/忘掉」）。基础模式只向模型提供脱敏 `memory_read`，写路径由宿主独占。历史检索和待确认候选默认关。
- `MINIPIBOT_MEMORY_ROUTER=1` 或 `memory.router` 启用单聊按需召回（缺省关，需重启）。候选限当前私有范围，以逻辑文件名、短描述和所属文件 mtime 传给无工具选择模型。严格校验返回名单，最多五条，同一 JSONL 分支去重。按需模式撤下全量 `memory_read`，选择为空或失败则本轮无记忆注入。`/memory status` 显示最近召回结果。可通过 `MINIPIBOT_MEMORY_ROUTER_MODEL` 或 `memory.routerModel` 配置文本模型。

**bash 白名单与 shell 安全（用户定则：自由 shell 必须零风险）**

- 单点 `tools/bash.ts`：模式白名单（`*` 通配线性 glob，无正则回溯）+ **不经 shell**（argv 直跑 execFile，无引号/变量/glob 展开）；含 shell 元字符一律拒；**硬拒清单**匹配 argv 全词+basename（`nice dd` 等任意深度包装器均拦）；`..` 穿越拒；超 4096 字符拒；超时 120s SIGKILL；输出截断 2 万字符（超阈值 spill 落盘）。
- **shell 方言（2026-12 用户拍板：win32 弃 git-bash）**：白名单命令恒 argv 直跑（不经任何 shell）；脚本与命令串执行按平台方言，单点 `src/infra/platform.ts` `resolveShell`/`shellScriptSpec`/`shellCommandSpec`/`checkShellReady`——POSIX 固定 `/bin/bash`（逐字节不变）；win32 = **cmd.exe（ComSpec）** 优先、失效回退 **powershell.exe**。win32 脚本自动 `.cmd` 落盘 + `@echo off` 静默 + CRLF + 尾部 `exit /b %errorlevel%` 显式透传退出码（`scriptFileContent`/`writeCommandBatchFile`）；命令串经临时批处理（`mpb-cmd-*.cmd`，结算后删除）而非内联 `/c` 引号拼接（规避 `%`/换行转义陷阱）；执行前 `checkShellReady` 校验 shell 本体与脚本文件（PATH/ComSpec 缺失 fail-closed 给可读原因）。编码/作业/技能脚本同口径。
- **敏感目标与硬拒先行且不可经审批放行**；SENSITIVE/HARD_DENY 均 union 语义（env 只增不减）。
- 注入分档（`assembly.ts` trustFor/chatToolsFor 单点）：admin/终端操作员 = 白名单 bash + a2a + claude_code（审批模式另注入 `run_shell_script`）；TOOLS_FOR_ALL_USERS 普通单聊 = 仅白名单 bash；**群聊恒无工具**（不受任何开关影响）；定时任务 = 白名单 bash。
- 内置只读免审（`matchesReadOnly` 三层清单：简单只读/子命令白名单/token 守卫）——读文件不付 reviewer/审批；有副作用的命令刻意不收录。
- 高危运维只以**宿主固定 slash 命令**提供（`src/ops/ops.ts`，内容不经模型生成）：`/update`（git 守卫 + 更新互斥 + 下载/编译/落位/运行时刷新/按部署形态重启，失败回滚；**运行时刷新经新构建二进制子进程执行**——`<candidate> pi update --manifest … --in-update`，杜绝修复 installRuntime 自身时被旧进程内存态代码拖累的「修复无法自我投递」缺口，2026-12-22 E404 两次实发；无新二进制时回退进程内安装；**步骤进度经 OpsDeps.onStep 播报到流式气泡**（serve-inbound 接 onProgress，首帧秒回）——2026-12-22 实发：全程静默 2 分钟被误判未生效而重发；**dev 依赖保留（BRD-042 R5）**：`update.preserveDevDependencies` / `MINIPIBOT_UPDATE_PRESERVE_DEV=1` → `npm ci --include=dev`，兼做开发机的盒子用，防 /update 清掉 tsc）与 `/clear`（清空所有会话+审批 pending）与 `/restart`（先 ack，**触发时懒解析部署形态**：systemd 优雅退出 / 脚本托管执行 restart.sh / 其余 Node 重启器）；仅单聊管理员，宿主直答不经 LLM。

**命令审批（BRD-001 + BRD-014 Smart Approve）**

- 审批模式（`MINIPIBOT_APPROVAL_MODE=admin`）下管理员单聊白名单外命令出审批卡；判决链 = 元字符→硬拒→敏感→白名单→内置只读→**autoAllow（信封/规则）**→**auto-reviewer LLM 判决**（allow 一次/deny 带理由/ask 转卡；副作用后置校验——allow 只对只读成立）→ 人工卡；审查失败一律 ask（fail-closed）。reviewer 判决缓存 10min + 审计留痕。BRD-031 R2：reviewer 的 allow 恒为推断（确定性白名单/只读命中在更早分类器，到不了本层），判决 note 带证据前缀区分「推断·只读形态/推断·无副作用/推断」，prompt 要求指认不出依据就判 ask；deny 无理由（不可核查）fail-closed 转 ask。
- BRD-001 六项：审批结局回注会话（宿主通知注入）；审批卡宿主直推通道（用户最后看到的卡==pending）；pending 对模型可见注入；作用域放行抗文本方差（规范化匹配，刻意 fail-closed——换文件/加参数必重新出卡）；内置只读免审；落空文案永有解释。
- **BRD-014 Smart Approve**（`docs/brd/014`，安全不变量不变——敏感/硬拒先行、删除与网络外发永不自动放行）：
  - R1 执行快照：批准后按 pending 时快照的工作区执行；R2 同步等待 `requestAndWait`（编码子会话原工具调用内 await 决策；挂起上限默认 1，超出回退异步卡；TimeoutPause 暂停轮超时）；
  - R3 多请求编号队列（`/approve <n>|all`、数字快捷回复 1/2/0）；R4 计划信封（`propose_plan` → 批准注册命令族+路径前缀，链式命令全段校验；TTL 30min，任务绑定生命周期见下方 BRD-050 R4 条）；
  - R5 结构化副作用判定（`tools/risk.ts` 分段解析——tee/重定向/sed -i 精确判定）；R6 风险分级+影响预览+`/undo`（删除/覆盖写执行前快照，10min 窗口撤销）；
  - R7 规则学习（同族 7 天 3 批准 0 拒绝 → 建议卡 → `/approve rule` 确认；规则存 config.json）；R8 韧性（到期提醒/`/approve later` 延期/pending 持久化重启恢复；传统审批在派发前持久认领，认领未结算的请求重启后报结果待核对）；R9 统计+出卡限流+盲批检测（`/approvals stats`）；**BRD-042 R4 复批升格建议**：同款脚本（sha256，与 pending 规范化同源）第 2+ 次批准起卡尾经 `why` 通道提示升格（技能包装 → `/skill solidify`、命令族 → `propose_plan`；计数即时持久化于 approval-stats `scriptApprovals` 段，≤64 条插入序淘汰，deny/超时/替换不计）。
  - **任务绑定信封生命周期（BRD-050 R4，todos P1 审批减负）**：`ApprovalEnvelopes` 经任务活跃探针绑定会话在途编码任务（serve late-bound holder——`taskActive = tracker.listByChat(chatKey).length > 0`，探针持引用注入，装配序信封早于 tracker 不失效；不绑死单个 taskId——工作单跨阶段轮换不杀信封于阶段边界）。**allows 判定序：探针先于过期判定**——任务活跃 = 信封随任务活着（静默 >TTL 的长任务不因中途无命中撞过期早退丢信封；命中结算时顺延 30min，校验失败的探测命令不续命）；**绝对总寿命 4h（`MAX_ENVELOPE_LIFETIME_MS`）+ 命中上限 50 次（`MAX_ENVELOPE_HITS`）**双护栏（D5 拍板：常量先行不进 config.json），达上限即焚回退逐条审批（`/status` describe 10min 窗口展示焚毁/上限说明，新注册清旧说明）；**命中时任务不活跃 → 即焚**（终态自愈 fail-closed——`end()` 异常路径未达或计划批准迟到于任务结算，都在下一次命中尝试回收，绝不留悬空自动放行面）；终态确定性入口 = 委派 finally `tracker.end` 先行、`envelopes.end` 后行（pi 包装与 bg 路径同序）；`/stop` 即刻撤销 = void/voidAll（既有）。`active()`/`describe()` 与 allows 同口径（活跃期内视为生效，展示有效失效时刻）；orca 信封同命中上限护栏（无活跃探针——worker 域与编码注册表不同域）；未注入探针（终端/单测）行为与现状一致（仅 TTL）。
  - **脚本卡风险预览与修订增量（BRD-050 R3，todos P1 审批减负）**：脚本 kind 审批卡接入风险预览——`assessScriptRisk`（`tools/risk.ts` 单点）逐行（跳过空行/注释）静态聚合最高档 + 删除/移动行影响预览（trash 可恢复性标注与命令卡同源单点，≤3 行）+ 动态路径（`$var`/`${}`/`$()`/反引号）诚实标注「静态预览不完整」（fail-closed 不因解析不出目标虚报低风险）；卡面与命令卡同一 riskLine 形态，低风险脚本零新增文案（现状逐字节）；非本地后端不逐行展开影响预览（保留风险档与动态标注）。**superseded 修订增量**：同 chatKey 新脚本替换未结算旧脚本时——变更占比 ≤50% 且 ≤20 行 → 卡头内联 -/+ 行级 diff，否则给「新增 N 行 / 删除 N 行」；完整脚本恒在卡内保留（绝不摘要省略正文）。diff 原语单点 `src/chat/line-diff.ts`（与 skill-evolution 草稿 diff 同一 LCS 实现，防两份漂移）。
  - **门禁自改写永不自动放行（BRD-035 R4）**：写门禁载体（`config.json`/`pairings.json`/`approvals-pending.json`/`sandbox-grants.json`/`channels.json`/`models.enabled.json`/`projects.json`/`skill-proposals.json`/`skill-versions.json`——唯一名 basename 命中即判、通用名需 `.minipibot`/`$MINIPIBOT_STATE_DIR` 路径线索；只看写目标，读不受影响）→ `requiresIndividualApproval` 强制人工卡，信封/规则/reviewer/scope 放行全排除（单点 `tools/risk.ts`）；**command / script 两审批通道同口径**（2026-12 对抗审查 P0-1 修复：`requiresIndividualForPending` 单点谓词，approval request 与 `/approve` 两端共用——写门禁载体的脚本拒绝 always/session 放行，杜绝「一次批准终身免审」）；免审批脚本（`run_adopted_skill`）经 `scriptTouchesGateCarrier` 拒并引导显式卡；宿主固定 slash 命令不经门禁链，不受影响。
  - 配置键：`approval.pendingMax/waitLimit/cardRatePerMin`（schema POSITIVE_INT，需重启）。
- **删除可逆化（BRD-045，默认关 `delete.trash.enabled`）**：人工批准后的删除执行前经宿主 trash 原语（`src/infra/trash.ts` 单点，EXDEV 复制回退 + manifest 0600 原子写 + symlink 只本体化）入桶 `<stateDir>/tmp/trash/`——**有界边界**：仅声明安全根内（当前 workspace / stateDir 业务容器 / Orca 数据根（`orca.userDataPath` 单源）/ config.json `delete.trash.roots` 追加 ≤16 项），realpath 判定；**敏感目标/硬拒清单/系统路径任何配置不可 trash 化**。入桶失败=删除失败 fail-closed（绝不退化物理删除）；卡面影响预览界内标「♻ 可恢复 N 天」、界外明示不可恢复（`tools/risk.ts` trashVerdict 与分类同源）；`/undo` 快照 TTL/discard/sweep 结算后移交 trash 持久窗（10min 卡面撤销窗 + N 天恢复窗双窗，注册表 API 不变）；恢复入口 `/trash list|restore` 宿主直答（仅单聊管理员，**模型侧无 restore 工具**）+ CLI `minipibot trash list|restore|purge`（purge 默认 dry-run、服务存活拒绝）；保留期清扫/容量驱逐挂 tmp-cleanup 每日串行；**off（或缺省）全链路与现状逐字节一致**；红线不动：删除类永不自动放行、无交互通道删除仍 deny。

**编码委派与执行**

- **委派**（BRD-003，`src/chat/coding-agent.ts`）：privileged 主会话收敛为单一 `pi_code_agent(task)`——宿主建临时 inMemory 子会话挂全套编码工具，workspace 锁内一轮跑完即 dispose（编码过程不进主 transcript）。**workspace 锁同异步链可重入**（AsyncLocalStorage 沿执行链传播；跨链/跨进程 wx fail-fast）。普通单聊/群聊注入 CODING_BOUNDARY_RULES（无执行面、不贴脚本）。编码子会话挂载 `<stateDir>/skills` 技能（read 只读放行、write 拒绝）；任务文本引用已装 skill 时宿主读正文注入委派提示。委派提示头部恒注入**子代理宪法 + 编码纪律五条 + 反捷径披露条款**（BRD-035 R1/R2/R5，单点 `src/chat/worker-charter.ts`——bar 上限/阻塞两分/禁问令/新鲜子代理、prove-it-works 等五条纪律、验证器改动强制披露；claude 引擎 BASE_RULES 前同注入；禁复制文本，标志句被 e2e 装配级断言钉死）。**显式交互（BRD-051 R2②）**：`/code --clarify`（pi 引擎）子会话注入 `ask_user` 直连 ClarifyService——缺省/只读/无通道不注入，禁问令经 `workerCharter({allowClarify})` 单点换受控提问条款；同步等待挂起轮超时（suspendTurnTimeouts，与 shell-task 审批等待同机制），四态（answered/unconfirmed/aborted/fallback）映射引导文案回子会话继续；claude 引擎交互恒开（--clarify 为 no-op），其 prompt 交互 sink 在场时经同一 `workerCharter` 单点换受控条款（消除禁问令与 ask_user 纪律同 prompt 的矛盾）。**中途转向（BRD-051 R3，检查点 A+B 本期）**：`/steer <指令>` serve-inbound stage-0 宿主直答（仅单聊管理员；≤500 字脱敏入槽，每 chatKey FIFO ≤3，`src/chat/steer-buffer.ts` 纯内存不落盘）；空闲态拒入槽防残留，在途全为外部引擎诚实回执不支持轮内注入；消费点=编码子会话工具返回边界（结果尾部宿主通知，一次即出队）+ 定向修复轮 prompt（首轮委派提示恒不掺杂）；/stop drain 该会话、/clear clearAll、交付结算 drain 残余并披露「未消费的转向指令已随任务结束移除」；绝不 mid-stream 硬打断（BRD-049 红线）；工作单/shell_task 边界（检查点 C/D）沿 BRD 后续。**验收与交付（BRD-051 R2③）**：pi 交付报告三段分别展示（变更摘要·模型自述/【交付验收】/独立评审）；后台推送头行按验收语义细分（`piDeliveryVerdict` 单点——验证失败/阻塞/范围篡改暂停不冒充「完成」，头行直给原因）；外部引擎回执附宿主验证确认卡（`externalVerifyOffer`：建议范围+基线，无检查集不出卡），执行入口 `/code verify [任务id] [--confirm]`（范围/基线漂移 fail-closed、命令过审批门禁、验收入档）。
- **任务工作单**（BRD-005，`task-workorder.ts`）：`/task run --skill <name>` → SKILL.md Steps 解析 → 工作单卡（task kind 审批）→ 逐阶段委派 + 阶段推送；`/task resume|status|list|cancel`；断点续跑；工作单批准 ≠ 命令豁免。**动态检查点工作单（BRD-051 R4，Plan-to-WorkOrder）**：`propose_plan` 扩展 `mode:"workorder"` + `humanCheckpoints`（1-based；required 放宽为 goal+steps；workOrders 未注入诚实回执不可用）→ `startPlanRequest`（≤10 阶段 fail-closed 校验；`WorkOrderRecord.source:{kind:"plan",goal}`，skill 改 optional，`sourceLabel` 渲染单点）→ 整单审批卡（D4 拍板保留）→ 批准走既有 executeTask→start。orchestrate 检查点阶段完成即 paused：推 `checkpointReport`（阶段结论+verifySummary+git diff --stat 变更统计+resume 指引）替代 phaseReport/phaseNotice；**末阶段检查点同样暂停**（结算前确认，resume 即结算不重跑）；checkpointReport 已推则 finally 跳过重复 finalReport（模型 finalNotice 照发）；重启从 tasks/ 盘上记录 resume 恢复。
- **任务看板与终态联动（BRD-051 R4）**：`task_panel` 扩展 `link_exec`/`create linkedDomain+linkedRefId`（`PanelTask.linkedExec:{domain:"coding"|"shell"|"orca",refId,settledAt?}`）；serve-inbound stage-0 `/todo` 宿主直答（/trash 同款门禁三态，仅单聊管理员 env∪pairings；ownerScope 与模型侧 panel 同构 scopeRef 同一状态机；`parseTodoCommand` 非 /todo 文本回 undefined 放行——help 形态 truthy 会截胡全部普通消息）；`settleLinkedExecTasks`（`src/chat/task-panel.ts`）宿主特权直读 panel 文件：成功→review、失败→blocked（非法直达先前置 in_progress——宿主事实优先）；**重复事件只结算一次 = linkedExec.settledAt 先查后写**；终态卡跳过；持久化失败 fail-closed（返回 0 下轮重结算）。结算接线三显式终态站点（不走 TaskNotify.history 钩子——job onStarted「执行中」非终态会误结算）：coding=codingRecords onTerminal / shell=shellTaskStore.onTerminal / orca=orcaBridge onSettled（serve.ts 单点 `settlePanelLink`）。`/tasks` 总览底部 `panelBoardSummary` 摘要行（活跃计数+24h 内到期；空看板 undefined 零噪音）。
- **执行后端**（`tools/coding-backend.ts`）：`local`（默认，宿主 shell 直跑——POSIX bash -c / win32 cmd.exe 批处理，`shellCommandSpec` 单点）/ `wsl`（Windows 经 WSL，Linux 语义）/ `ssh`（远端）；**docker 已移除**（残留配置启动报错）。后台作业 `process_manage`（`tools/job-process.ts`）win32 本地亦支持（命令经 cmd.exe 批处理，临时文件在作业结算时删除；仅非 local 后端拒绝）。
- **门禁链 + bwrap 沙箱（BRD-004，现行状态）**：门禁链在前（准入：敏感/硬拒扫描 → 只读免审 → 信封/规则 autoAllow → reviewer → 同步等待 → 异步审批卡）+ bwrap 沙箱在后（视图：Linux+bwrap 可用时四层挂载——基础只读系统层→workspace→外部授权 `/ext/<alias>`→敏感遮蔽最后；`MINIPIBOT_SANDBOX=auto|on|off`，macOS 降级 gate-only 并在 /status/doctor 明示）。敏感遮蔽不因授权失效；`request_workspace_mount` 动态授权卡复用三级作用域（once 10min/session 30min/always 持久化 `<stateDir>/sandbox-grants.json`）。
- **外部引擎 `/code <engine>`**（`tools/external-coding.ts`）：claude 走 BRD-022 Agent SDK；**agy/codex 走官方 ACP SDK**（`tools/acp-client.ts`；config.json `acp.engines` 显式配置 protocol acp|codex-exec，`minipibot setup acp` 配置；未配置时 agy 保持旧 CLI 向后兼容；`MINIPIBOT_CODING_CODEX_BIN` 兜底 codex-exec）；引擎内部命令不经门禁链（既有已知边界，workdir/沙箱挂载表约束）。
- **claude 引擎交互澄清（BRD-034，`src/chat/clarify.ts` + `src/chat/clarify-cards.ts`）**：交互缝 = SDK 顶层 `mcpServers` in-process server 的 `mcp__minipibot__ask_user` 工具（SDK server 工具免提示经 allowedTools 追加；入参宿主侧 fail-closed 校验；zod 惰性 import 保持懒加载不变量）。澄清服务在 `TaskInteractionStore` 之上加 waiter 层，**不进 ApprovalGate 队列**（审批裸数字 1/2/0 与澄清序号撞车=误批风险；serve-inbound 审批先行、并存时裸数字一律不猜，要求 `/clarify <ID> <序号>` 显式寻址）。ask 四态：answered（同步等待内答复）/ unconfirmed（timeout/cancelled——引擎不得臆测）/ aborted（/stop）/ fallback（等待槽满或单次运行额度用尽——标注假设继续或收尾）；同步等待期间挂起引擎超时计时（deadline 簿记 + suspend/resume，挂起下限 1s）。`/clarify` 直答族（列表/详情/序号/自由答复 `其他：`/cancel）+ 裸数字快捷答复（答最新挂起）；已结算问题可寻址给「此前已答复不重复派发」反馈；无 waiter 答复（pi 路径历史形态）经 `onUnwaitedAnswer` 宿主续投（note+resume）。重启语义：启动时 `expireAbandoned()` 作废全部 `engine:` 前缀挂起问题（waiter 随进程消亡不可复活）。prompt 契约单点 `tools/claude-engine-prompt.ts`（工作约定 + ask_user 纪律 + `--spec` 规格流三节，`---` 分隔任务原文）；`--spec`（需求澄清 → BRD 文档落盘 → BRD 确认卡 → 设计/编码）仅 claude 引擎且澄清通道可用时生效，未确认不进设计/编码。env 三键：`MINIPIBOT_CLARIFY_WAIT_MS`（900000）/`_WAIT_SLOTS`（1）/`_MAX_PER_RUN`（6）——env-only 不进 config.json。doctor `claude-clarify` 体检。
- **claude 引擎流式汇报与权限确认（BRD-035，`tools/claude-sdk.ts` onEvent + `runClaudeEngineSdk`）**：`runClaudeSdkTask` 新增 `onEvent` 流式缝——子 claude 的 assistant 文本块/工具调用名逐条转发；`/code` 命令经 `CommandContext.onProgress`（router 命令分支注入，WeCom 流式气泡覆写展示）贯通到引擎。**交互权限确认**：交互通道（clarify）在场时引擎 canUseTool 恒启用（不依赖 `MINIPIBOT_CLAUDE_GATE`）并撤 Bash 预授权——白名单/只读自动放行、敏感/硬拒先行拒绝（不可经确认放行）、白名单外 Bash 出确认卡（选项「允许本次/拒绝」+ 命令上下文），同步等待用户裁决（挂起引擎超时计时），确认后继续、拒绝把拒绝理由回给引擎；等待超时/中止/通道不可用一律 deny（fail-closed）。`MINIPIBOT_CLAUDE_GATE=1` 无交互通道时保持既有 fail-closed 语义。
- **claude_code 工具**（BRD-022，`tools/claude-sdk.ts`）：官方 `@anthropic-ai/claude-agent-sdk` 进程内 query；懒加载（未用零加载）；`settingSources` 显式常量；隔离 HOME 种子凭据；SDK 缺失 fail-open 装配（工具不注入 + doctor 披露），**绝不静默回退 CLI**。门禁缝 `MINIPIBOT_CLAUDE_GATE=1`：撤 Bash 预授权改 canUseTool 接宿主门禁链（reviewer ask 无转人工通道，fail-closed 拒）；默认关。仍绝不随 TOOLS_FOR_ALL_USERS 放开。
- **编码交付验收**（BRD-023）：首轮检查前、定向修复前后以及采纳成功结果前复核受监控的测试文件快照与检查集。范围变化时暂停交付，管理员审阅后可显式确认当前范围。
- **编码任务持久化**（BRD-025，`src/chat/coding-task-store.ts`）：非只读编码委派自动建任务记录 `<stateDir>/coding-tasks/<id>.json`（0600 原子写；≤256KiB 上限含裁剪；chatKey 绑定授权——跨主体统一「任务不存在或无权访问」零数据）。记录任务 ID/主体/目标/工作区身份/git 基线/步骤/变更清单（pre·post sha256）/检查点引用/宿主验收状态与回执/剩余工作；修复回合和续跑复用同一任务记录，宿主验收后结算终态，已配置检查失败或受阻时保留续跑；受管写入经 journal 记 pending→written 两态，中断后按 sha 三态推断（=postSha 推断已写 / =preSha 未写 / 其余冲突）。**/code 任务子命令**：`list|status|diff|checkpoints|resume|cancel|rollback|verify`（id 形态 `ct-*` 分派任务流，非 id 参数回落 `/code` 自由任务文本；verify=BRD-051 R2③ 宿主验证入口——范围/基线漂移需 `--confirm`）；**任务定位（BRD-051）**：`/code list` 本会话清单（纯 store 读取忙时可查；行含状态·引擎/验证列（以 acceptance 为唯一口径）/下一步/数据截至），`nextCodingCommand` 单点做状态→收尾命令映射（status/list 共用），status 增「最近动作」与「待批审批（本会话）：#n」行（审批 chat 级不绑定任务）；**历史任务（终态）status/diff 绕过工作区锁**（只读对账，忙时可定位；在途记录保持锁内）；**续跑核账**（`resumeCodingTask`）：权限→工作区身份（realpath）→基线漂移（git HEAD）→在途副作用未知→冲突全拦，逐项给可读原因与下一步，`--confirm` 可放行基线漂移/未知副作用；冲突受阻列漂移文件明细（≤5 带状态标签）与确认范围；**验证配置对账**——记录绑定验收命令集 setDigest ≠ 当前解析 → 列当前范围 fail-closed 需 `--confirm`（一次确认贯通交付链同源 digest 守卫），验证器/范围确认仅管理员宿主入口可用、模型工具不能代批；只续跑已确认步骤，无确认边界即阻断；**lite 记录续跑拒绝附现场核对指引**（git status + git diff --stat vs 基线），禁止套用 Pi 检查点。**coding_resume** 模型侧工具 + 编码子会话 `multi_patch`（多文件变更集全目标预校验后顺序写，journal 必须 fail-closed）/`checkpoint_manage`（list/preview/rollback 走持久化视图）；检查点回退保留用户后改内容、新建文件只列出不动、实体过 tmp 清理期明示「仅存变更记录无法回退」。保留期 `codingTasks.retentionDays`（默认 30 天，0=关）+ `maxPerChat`（默认 10）每日随 sweeper 清理。
- **编码经验学习**（BRD-027，`src/chat/coding-experience.ts`，默认关 `codingExperience.enabled`）：宿主验证通过的编码任务（BRD-025 记录 completed 且带结构化验收回执）在 finalize 后 fire-and-forget 提取经验候选（一次性无工具 LLM，绝不占用聊天轮）——类别 build-test/linkage/environment/failure-handling，含来源（任务 id/人工更正）与验证时间；候选过滤凭据形态/代码围栏/过短（与记忆候选同款 `credentialLike` 防线），**一次执行的令牌、完整日志、无适用范围的猜测不进库**。R2 复用记忆候选确认方式：宿主内存 pending（24h TTL、每 chat ≤8）→ `/experience` 直答候选与已接受条目**分别呈现**，accept <序号> [修改]（修正后接受重捕锚）/reject（去重账本永不再重提）/forget 删除。R3 隔离与注入：记录 `<stateDir>/coding-experiences/<sanitizeId(项目根)>/<sanitizeId(chatKey)>.json`（项目×主体双隔离，跨主体/跨项目零数据）；非只读编码委派 `experiencesPrompt` 注入子会话（≤6 条/≤2KiB），锚=锁文件内容摘要（pnpm-lock.yaml 等十种）+ 项目 HEAD（BRD-031 R3 起双锚），锚漂移**二分**（`classifyAnchorDrift`）：锁文件漂移而代码未变 = 经验过时（标「可能过时：先核实」）；锁文件与代码 HEAD 同变 = 目标语义变更（注入升级标注「目标已变，很可能整体失效」进入修订分析输入 + 宿主 log 留痕，overview 建议修正或删除）并声明「冲突以当前证据为准」——**经验只是提示资料，不改变工具/审批/配置边界**。R4 节奏：同 chat 冷却 60min + 每日 2 次提案 + 规范化去重账本（256 条封顶）；保留期 `codingExperience.retentionDays`（默认 90，0=关）每日 pruner（与任务记录同款低峰去重）。

- **独立代码评审**（BRD-026，`src/chat/code-review.ts`）：`/review` 宿主直答 + 受管工具 `code_review`（privileged 编码面，与 pi_code_agent 同注入面免审批——评审只读无副作用）。目标四形态：空=当前变更（暂存+未暂存+未跟踪）／`--staged`=仅暂存／`--base <引用>`=差异基线／`<提交引用>`=指定提交／`<文件>`=单文件；**范围由宿主 git 采集单点保证**（读取范围与请求一致），报告头部为确定性范围声明（实际基线@sha、三类计数、截断时未读文件清单，差异总量上限 80K 按文件粒度截断）。评审在只读子会话（runPiCodingTurn readOnly，仅 read/ls/find/grep 检索，即用即弃）；R3 输出契约注入提示：发现按严重度排序（文件:行号/触发条件/后果/建议，禁虚构行号），**每条发现必须标注证据等级**（BRD-031 R1：`run-proven`=引用宿主验证回执条目 / `code-pointed`=file:line+触发条件 / `inferred`=显式推断；无标注=报告缺陷，纯猜测不进发现列表），无发现时输出审阅范围/检查局限/未验证项；报告头 = 确定性范围声明 + **证据声明**（`reviewEvidenceDeclaration`：只读评审未运行任何代码，run-proven 只能引用回执——Pi 侧恒无回执时相关测试状态为未验证）；关注面：业务逻辑/异常处理/并发与资源释放/兼容性/测试缺口/Pi 资源影响。只有默认当前变更评审可附运行级回执，宿主核对主体、工作区、HEAD、索引和工作区摘要；无匹配回执标记「未验证」；BRD-035 R3：评审提示增证据正面标准（「核实过」=亲读 file:line 上下文或引回执）+ **Dropped 清单（必给）** + 首行三值终态 `结论：PASS/ISSUES/BLOCKED`（末行 `评审结论` 保留对应）；`delegate_task` spawn 结果同口径（`[验收 <acceptance>·三值]`，宿主映射单点 worker-charter.ts）。评审回执落盘 `tmp/reviews/`（随 tmp 清理）。可选独立模型角色 `models.review`（env `MINIPIBOT_REVIEW_MODEL`，`model set-review` 写 config.json）；`review.afterCoding`（env `MINIPIBOT_REVIEW_AFTER_CODING`，缺省关）编码验证成功后自动评审当前变更，与编码串行（workspace 锁）。

- **Shell 运维任务执行与验收**（BRD-028，`src/chat/shell-task.ts`）：受管工具 `shell_task`（privileged 管理面）——模型一次提交结构化多步任务（goal ≤500 字、≤8 步、command/script 二选一、dependsOn 先决、受限 check：output-contains/exit-zero/numeric-ge|le（label+target±unit，正则禁用），fail-closed 解析）。**统一启动器**（`tools/shell-launcher.ts` `launchValidatedCommand`）：直跑与审批后执行共用同一 argv 直跑路径（不经 shell 解释），结构化 exitCode/aborted/killed/truncated——退出码非零/信号终止/截断绝不判成功。八类结果判定（verified/acceptance_failed/executed_unverified/partial/not_executed/launch_failed/exec_failed/terminated）**单终态一次写入**（先到先得不被覆盖）；诊断任务构造性零变更（每步必须 matchesReadOnly）；verifyCommand 过只读门禁（curl 等拒后保留未验证项，不虚报）；只读步超时原预算内自动重试恰一次；硬拒/敏感/无审批通道 → not_executed + 明示禁止换工具拆段重试；脚本审批卡只出一次、超时 → terminated + 核对现场；任务 ID `st-*` 跨主体零数据（chatKey 绑定）。记录 `<stateDir>/shell-tasks/<id>.json`（fail-open、保留 30 天每日随 sweeper 清理）；等待审批步由 serve-approval `onOutcome` 全局对账结算（deny/expire → not_executed）。R7 结论四段渲染（结论/关键数值/未完成项/下一步）。R8 任务面板接入（/shell status|stop）P1 延后。

- **任务复盘与建议分流**（BRD-029，`src/chat/task-reflection.ts`，默认关 `reflection.taskReflection` / env `MINIPIBOT_TASK_REFLECTION`）：Shell 任务终态（BRD-028 store `onTerminal`，进程内同终态重放只计一次）→ TaskPerformance 证据（**TaskTrace/TaskPerformance 扩展 shell 主体**——owner 强制绑定 chatKey 私有记录，禁全局聚合；TaskFailure 扩展 goal-unmet/unverified/denied/cancelled/launch-failed，denied/cancelled 单列不是待消除失败；证据只存脱敏目标标签+检查标签+终态+计数，**绝不存命令原文/脚本/输出**）。每日低峰（postmortemHour 后）跨进程认领复盘：同目标分组 → 14 天 ≥3 次已验证只读流程 → 私有 Skill 提案（一次性无工具 LLM，**全进程每日 ≤2 次模型调用**、每次 ≤8 条摘要/4000 字符，命中才调用；经 `SkillReflection.offerExternal` 沿用 /skill adopt|skip|never 与每日提案上限）；7 天 ≥2 次同类未达成 → 运维建议（零模型调用，7 天冷却）；拒绝/中止/未验证单列零推送。R6 `/evolution feedback <任务ID> <有用|需要修正> [说明]`（按任务 ID 关联，一任务一份有效反馈，补充评价不覆盖宿主事实）；R7 `/evolution summary`（本会话摘要：处理数/单列过滤原因/待决/已采纳）+ `/evolution pause|resume`（暂停自动分析不影响执行与手动管理）。R1：企微形态补齐 corrections 传入会话装配 + `/correct` `/evolution` 命令注册（终端原已有，双入口同权）。状态 `<stateDir>/task-reflection.json`；sweeper 60s 驱动 `maybeRun`。

**脚本与技能**

- `run_shell_script`（审批模式管理员单聊）：模型提交完整 shell 脚本（≤16KB；**win32 按 cmd/PowerShell 方言编写**）→ 审批卡 → 0600 临时脚本按平台方言落盘执行（POSIX `.sh` / win32 `.cmd`，`@echo off` 静默；超时 SIGKILL/截断/执行后删除）；敏感/硬拒扫描不可经审批放行（`classifyScript` 按平台分类器）。**拒绝判据披露（2026-12-22 6ceab423）**：敏感/硬拒拒绝文案披露首个命中 pattern+1 基行号 / argv 全词（`describeSensitiveHit`/`describeHardDenyHit` 与 matches* 同一判定语义）；**固化包装改道**：`run_whitelisted_command`、`run_shell_script`、`shell_task` 变更步骤共用 `solidifiedWrapperHint` 与 `executeAdoptedSkill`。唯一固定入口调用按 argv 免审批执行，支持状态目录下的相对路径、绝对路径、`$HOME` 和 `$MINIPIBOT_STATE_DIR` 前缀。已固化 `ease-cli` 的已知只读查询、`orca` 的 tasks/status/help 脚本映射至各自 `scripts/cli.py`；裸命令名和 cli-bin 声明本身不授予执行权限。漂移、错误目录和临时环境覆盖拒绝改道并返回处理指引。复合脚本、未固化入口与未映射的操作走原门禁，提示经 `why` 落卡。任务步骤以真实进程输出、退出码和截断标记验收，诊断任务仍限内置只读命令。
- `run_adopted_skill`：反思采纳时提取脚本围栏（POSIX ```bash/```sh；win32 优先 ```cmd/```powershell、回退 bash）落盘 `script.<sh|cmd|ps1>`（按当前平台）+ sha256 pin；执行前验哈希（漂移即拒）→ 免审批（采纳即审批）；敏感/硬拒仍生效。**参数透传（2026-12-21 实发）**：python 入口支持 `args` 数组 argv 直传（≤16 个、单参 ≤4096 字符、敏感/硬拒对参数同口径先行）——CLI 型固化 skill（`cli.py list` 等）免审批直达；shell 方言内容（固化 shell 入口/版本化围栏脚本）带参即拒（内容经平台 shell 执行，参数拼接即注入面）。**固化 env 声明契约（BRD-042 R1）**：SKILL.md frontmatter `requires-env: KEY[,KEY]`（≤8 键）→ solidify 一并入账并在预览披露配置状态 → python 入口执行前缺键即拒（列全部缺失键 + `<stateDir>/.env` 指引；env 继承维持全量进程环境，R1 是声明+校验层非注入收窄）。**固化正文敏感扫描精确化（BRD-042 R2）**：solidified 授权的脚本正文不再过敏感扫描（授权绑定已审内容，漂移由哈希+整包指纹拒绝兜底）——args 扫描、正文硬拒、门禁载体（BRD-035 R4）、legacy 采纳/版本化/任意脚本全扫语义不变。接入版本库（BRD-030）后经 `resolveVersion` 解析该 chatKey 生效版本的固化脚本（按版本内容哈希 pin），结果经 `scriptOutcome` 记录验收（subject=skill 版本）。
- **skill 反思**（`skill-reflection.ts`）：轮数节奏（默认 20 轮）+ 复杂轮轨迹复盘（≥15 工具调用）双车道 → 提案推送 → `/skill adopt|skip|never`；提频三道闸（轨迹冷却 120min/每日 2 提案上限/skip 冷却 24h，全部热键）。反思提示注入已安装 skills（name+description），与已有 skill 同名/近名的提案跳过（换名/拆子步骤也不重复提案）。`/skill install <目录|git URL>`：宿主固定动作（clone/复制、frontmatter 校验、同名冲突拒、SHA-256 指纹报告；**SKILL.md 引用包内非固定入口脚本时装时即警**——聊天内无免审批通道，2026-12-22 orca 断头路实发）；仅 admin/operator。**已安装 skill 固化（solidify）**：`/skill solidify <name>` 展示固定脚本，管理员用 `/skill solidify <name> <SHA-256> [--refresh]` 确认来源路径、脚本哈希与**整包指纹**（`skillPackageFingerprint`：钉的是「已授权代码包」——入口 + import/shell-out 的 sibling；**跳过 cache//__pycache__ 运行时生成数据与 `.md` 文档类**（SKILL.md/references 编辑不撤销执行授权——2026-12-23 orca「模型与档位」节文档更新实发缺口：旧规则计入 SKILL.md，一次文档更新即静默撤销授权 → run_adopted_skill 失效、模型回落审批路径）；sibling 代码漂移执行前复查即拒、还原即恢复；2026-12-22 weoa-todo api_client.py 实发缺口；旧账本无指纹记录按入口哈希单点旧语义；`--refresh` 显式重钉账本（重算整包指纹，规则升级/合法更新后的恢复路径——入口哈希/来源未变也重写，旧逻辑短路返回 already 导致账本永不重写、漂移后无法恢复，同批修复））；旧自动固化记录需要重新确认。**授权成功时自动改写 SKILL.md 追加「执行通道（免审批）」段落**（幂等锚点 `<!-- minipibot-solidify:adopted-exec-channel -->`，重复固化不重复插入；实现随 solidify 单点在 `skill-script-trust.ts`；SKILL.md 属整包指纹排除项，改写不撤销 packageHash pin）：固定脚本经宿主工具 `run_adopted_skill` 执行（子命令与参数放 `args` 数组逐项直传），明确禁止 `run_shell_script` 包装执行（固化入口带参即可免审批直达，包装会重新触发审批卡）。解析失败文案经 `skillAuthorizationIssue` 分类（package-drift/entry-drift/not-solidified 等），run_adopted_skill 拒绝信息直接引导 `--refresh` 恢复。固定脚本入口判定单点 `resolveSkillScriptEntry`：根目录约定入口（平台方言 `script.<ext>` → legacy `script.sh`，既有优先级不变）→ `scripts/cli.py` → `scripts/` 下唯一 `.py`（多 `.py` 无 cli.py 歧义不认）；prompt 型/无入口 skill 不适用 solidify；**orca 为混合形态**（2026-12-22 em065 手写 worker-show 诊断脚本弹审批卡事故后补 `scripts/cli.py` 只读查询派发入口：`tasks`→orca-tasks / `help`→orca-help，python 链 argv 直传、ORCA_USER_DATA_PATH 缺省自动补 `<stateDir>/.config/orca`；**刻意不透传 orca-ide 命令面**——变更类仍走 `orca_exec` 只读白名单/审批卡，开放透传即绕过 BRD-037 审批语义）——固化后聊天内任务进度查询走 `run_adopted_skill` 免审批，手写 cli.py 包装脚本经 #568 改道自动引导；python 入口执行 = `python3 <真实文件>`（sibling import 依赖真实路径，不复制 tmp；cwd=skill 根；env 继承 bot 进程环境承接 SKILL.md 运行约定；执行前按真实文件字节复核解析层验证内容，漂移即拒）；shell 入口维持内容写 tmp 经平台 shell 执行。受管安装绑定可见来源、具体目录和完整包指纹，发布同一份已核对快照。固定脚本执行前复查权限和哈希，归档版本禁止回退到同名安装脚本；Gateway 固定脚本仅认历史采纳记录。
- **Skill 版本生命周期与效果评估**（BRD-030，`skill-evolution.ts` + `skill-versions.ts`，serve/cli 双入口接线）：版本库 `<stateDir>/skill-versions.json`（单文件 ≤4MiB，128 skills × 8 版本，工作流版本 pin 绑定 ≤32）。
  - 生命周期 draft→trial→enable：`/skill adopt` 经 `stage` 钩子**暂存私有草稿版本**（不再直接发布；`skill-staged` 入账本）；`/skill draft <名>` 展示与生效版差异（LCS 行级 diff）/证据来源/验收规则/撤销方式；`/skill trial <名> <样例>` 试跑——提示型=一次性无工具会话按草稿执行+验收检查；**固定脚本=管理员单聊单独审批**（`requestScriptTrial` 展示脚本全文、版本和验收条件，只接受凭卡片 ID 单次批准；执行前复核待试跑版本；无审批通道拒绝）；**无有效验收规则试跑被拒**（fail-closed，不标已验证）；`/skill enable <名> <版本>` 显式启用已试跑版本（activate 只放行 tested；脚本启用时明示授权范围：按内容哈希免审批、不全局分享、不进定时工作流、硬拒/敏感仍生效）。
  - 反思提案的 Python 文件随私有版本暂存（最多 6 个单层 .py 文件，序列化总量 ≤16 KiB，入口为 cli.py 或唯一 .py），文件内容和验收规则纳入版本指纹。`/skill draft` 展示完整文件，`/skill trial <名> ["子命令","参数"]` 在管理员单聊发单次审批卡，执行前复查待试跑版本与指纹。试跑和启用后的 `run_adopted_skill` 从版本快照还原到 `tmp/scripts/` 独立目录，执行后清理。所有模块与参数均过门禁，试跑验收只看真实输出，截断不通过。私有脚本禁止全局分享和工作流绑定。固定入口改道在工具结果标记 `details.adoptedSkill`，反思统计排除该次临时脚本计数。
  - 修订与下线：`/skill checks <JSON>` 定义验收规则（变化→新版本、旧试跑失效）；`/skill rollback` 回退上一生效版（只切指针，不撤历史外部影响）；无旧版 `/skill archive` 归档（工作流绑定保留、会话调用禁止）；`/skill share` 全局候选（admin/operator、脚本禁全局）；`/skill versions|draft|stats|feedback|review` 版本列表/草稿/按版本统计（BRD-030 §4 口径：正式达成率=已验证/已启动、取消/拒绝出分母单列、trial 单列、retry 顶替同任务 scheduled、中位耗时/首次即过辅助指标、同主体多版本新旧对比——各取最近 10 次正式运行、任一 <5 次证据不足、新版达成率低于旧版随行给回退建议）/反馈（绑定运行 ID，一运行一份）/复核提示（30 天闲置或 reviewDue）。
  - 运行记录与修订分析：`/skill run` 与工作流运行经 `runWorkflow` 按绑定版本执行（无绑定语义不变）并记录 TaskPerformance（subject kind=skill/workflow，owner 绑定 chatKey；跨主体零数据）；每日低峰 `maybeDailyReview` 按 TaskPerformance 复核信号（连续 2 次失败/同类纠正，游标先行防重放）——**skill 主体先走回退建议车道**（存在更早版本且其正式达成率严格更高（双方各 ≥5 次正式运行，§4 口径）→ 确定性推送回退建议，零模型调用、不自动回退，环境变化提示先行），无对照数据再走一次性无工具 LLM 最小修订 → 暂存新版本 notify（**不自动启用**；修订只针对 Markdown 正文——脚本型版本 scripts 冻结，prompt 与通知双向披露（BRD-055 R3），脚本变更走显式审批通道）；workflow 主体推复核建议卡（零自动变更）。账本事件 skill-staged/enabled/rolled-back/archived（R8：`/evolution forget` 只删记录不撤销对象）。关停 `close()` 中止在途分析并等待结算。
  - 固化只读查询（BRD-057，`src/chat/skill-query.ts`）：审批模式管理员单聊中，明确的 Ease 服务状态、任务列表、任务进度/详情、会话详情和 Orca 全景由宿主直答。仅限已固化的 `scripts/cli.py`，复用 `executeAdoptedSkill` 权限与指纹复查。带图、合并消息、待注入通知和复合请求走常规会话。Ease 查询前检查 ID 与服务状态，明确临时连接故障最多重试一次。一次用户查询只记一次 `TaskPerformance`，`/skill stats` 按规则版本、整包指纹和动作显示首次通过与失败原因，参数和输出不入查询统计。`/skill stats runs` 列出本会话可反馈的运行 ID。每日复核按动作识别连续三次同类问题或两次独立同类纠正，通知成功后只确认对应证据。授权拒绝、取消和缺少完整版本信息的历史记录不触发建议。
  - Ease 进度精简答复（BRD-057）：同一动作两次「精简输出」纠正可触发私有规则草稿，沿用反思配额。通过 `/skill draft ease-cli --query task-progress` 查看，单次审批试跑通过后显式启用。规则只作用于本单聊当前授权包，保留任务 ID 和状态。`/skill stats` 按同一包对照两版各最近 10 次正式查询，每版至少 5 次才给趋势建议。命令与验收见 [BRD-057](docs/brd/057-skill-execution-evolution.md)。
- **自我进化**：SOUL 人格（SOUL.md 注入）+ 纠错学习（每 N 轮自动提取 + `/correct`）+ 能力自述（实际注入工具×技能×记忆）+ 承诺跟踪（到期主动推送）+ 失败复盘（每日低峰）+ 进化账本（evolution.jsonl 可回滚）。**摩擦信号回流（BRD-042 R6）**：脚本拒绝/硬拒/包装改道经固定契约日志（`[script] sensitive-rejected` 等）由 `reflect-digest.sh` 按本地日聚合计数回流 `<stateDir>/lessons.md` 当日节（幂等、零噪声）。宪法约束：进化产物全部是提示层/数据层，不可触碰工具/审批/配置；自动学习 notify 用户。

**能力说明与输出规范**

- CAPABILITY_HINT：无工具会话（群聊/普通单聊）注入能力边界——不得编造实时信息、不得把可执行脚本交给用户、引导配对。
- SHELL_OUTPUT_REPORT_RULE：skill / CLI / shell 执行结果原样进模型上下文，但**给用户的回复只给关键摘要**——不返回原始 JSON/完整 Markdown 原文，不展示临时结果/中间文件/临时路径（例外：用户明确要原始输出）；审批直答宿主侧同纪律（成功只发简短回执，失败只补关键摘要行，输出经 modelResult 进结局 note；摘要自动剔除 /tmp 等临时路径）；bash/script/skill_view/shell_task 工具 promptGuidelines 同步要求。
- memory 初始化失败会使该单聊本轮失败（scope 目录惰性创建）。

### 日志与临时目录

- 零依赖轮转日志 `<stateDir>/logs/minipibot.log` + `.1..N`（默认 100MiB×3）；级别 env 控制；默认镜像 stdout。
- **工具结果溢出落盘**（`src/infra/spillover.ts`）：超 `MINIPIBOT_TOOL_RESULT_MAX_CHARS`（100K）原文落 `tmp/spillover/`（3 天过期），上下文留桩；写盘失败回退纯截断。
- **tmp 清理**（`src/ops/tmp-cleanup.ts`，BRD-018）：每日 `MINIPIBOT_TMP_CLEANUP_HOUR`（默认 4）清 mtime 早于 3 天的 `<stateDir>/tmp`；symlink 绝不跟随；STRUCTURAL_ROOTS 十容器（coding/wecom-attachments/tool-results/media/approval-undo/scripts/checkpoints/npm-cache/self-repair/trash）绝不整树删除（新生产者准入契约 + 扫描守卫 `test/ops/tmp-cleanup-ledger.test.ts`）；容量护栏 `tmp.maxTotalMiB`（热键，默认关——超限按 mtime 升序驱逐，无新鲜下限的最后手段阀门）；CLI `tmp status|clean`（默认 dry-run）；doctor tmp 体检。

### 反思驱动自我修复（BRD-012，`MINIPIBOT_SELF_REPAIR=1` 开启）

设计原则：**宿主做调度器与看门人**（诊断/Issue 仓库/worktree/门禁/红线/事务/重启/回滚全宿主代码），模型只在 analyze/fix 两阶段干活；与 /update 共用 `withRuntimeLock` 互斥；不新增常驻进程。

- **诊断流**（`src/infra/diagnostics.ts`）：events.jsonl（脱敏、256KiB 轮转）；采集点：轮次异常/工具熔断/编码委派失败/工作单失败/非正常退出/显式上报。
- **反思分流**（`self-repair/reflection.ts`）：每日低峰或 `/reflect now` → 一次性无工具 LLM 三路分流：behavior（建议规则）/ ops（排查建议）/ code-defect（结构化 Issue）；Issue 仓库同指纹合并、dismiss 冷却。
- **修复编排**（`self-repair/repair.ts`）：`/reflect fix <id>` 闸门 1 → worktree 隔离修复（analyze 只读 → fix 聚焦最小改动）→ 宿主确定性门禁（build→test，≤2 次自修重试）→ 红线扫描（受保护路径标红禁免审）→ 闸门 2 审阅卡（kind="repair"，diff+门禁+安装计划+回滚基线）→ 原子安装（源码 ff 合入 / 二进制备份替换 / 外部项目 cmd）→ 受控重启。**失败前证据（BRD-035 R8）**：fix 阶段前探针（worktree 基线态跑一次 test 命令，预算 ≤ 剩余 1/3 且 ≤300s，脱敏 ≤10 行）记入记录 optional `failingBefore`（fail-open；审阅卡/patch 消息缺失时明示「未采集」）；评审对修复类差异缺失该证据时声明「无失败前证据」。
- **防变砖**：事务单 active.json + boot-ready 握手 + `scripts/boot-guard.sh` 看门狗（超时 → boot-rollback → 重拉服务）；重启后验收（doctor+通道健康+定向回归）失败自动回滚基线。
- **治理熔断**：每日配额 3（真实发布才扣）、同指纹上限 2、连续 2 次回滚冻结（`/reflect resume` 解冻）；`/reflect rollback` 人工回滚。self 项目默认 **patch-only**（仅交付分支与补丁，不自动安装）。
- 项目注册表 `<stateDir>/projects.json`（`setup project` 管理，模型不可改写）。

### 跨平台支持（BRD-013 + BRD-032）

- **平台抽象层**（`src/infra/platform.ts` 唯一来源）：executable/spawnSpec 解析（win32 默认读 `PATH`/`PATHEXT` + cmd.exe 引号规则）、**shell 方言单点**（`resolveShell` ComSpec→PowerShell 兜底；`shellScriptSpec`/`shellCommandSpec`/`checkShellReady`/`scriptFileExt`/`scriptFileContent`/`writeCommandBatchFile`，win32 弃 git-bash）、killTree、owner 权限（win32 跨语言 SDDL 优先 + icacls 兜底）、nofollow 打开（分隔符与盘符归一）、原子替换（win32 退避）、mergeEnv（win32 大小写去重）、syncDirIfSupported（持久化/审计目录 fsync 降级单点收口，doctor `win-durability` 明示）、编码 env 最小白名单（win32 PATH 追加 git cmd 段，`windowsGitCmdDir` 标准位置→git-bash→PATH 三路解析）、processIdentity（修 pid 复用盲杀）、路径互转与外部依赖按平台安装提示。**除白名单与测试外禁读 `process.platform` 及硬编码 `/bin/bash`、`/bin/sh`**（`test/infra/platform-guard.test.ts` 扫描守卫）。
- **门禁平台化**（`tools/guard-defaults.ts` 单点）：硬拒/敏感/白名单/只读清单「通用 ∪ 平台专属」；Windows 分类器 `\` 合法分隔符、剥 .exe 等；`shell-launcher`/`job-process` 均走平台层解析、代码页解码与 `killTree`。
- **服务托管与跨平台脚本**（`service-install.ts` + `scripts/`）：systemd / launchd / 任务计划程序 / daemon；**控制通道**优雅关停（POSIX unix socket / win32 命名管道 + token，含 `start.ps1` 优先走控制通道）；pid 文件 `<pid> <identity>` 身份校验。`/restart`/`/update` 末尾按部署形态分发（含 Windows `schtasks`、`start.ps1` 托管与平台分集 `OPS_SCRIPTS`），**触发时懒解析**；`boot-guard.mjs` 提供跨平台自修看门狗（POSIX 留 `boot-guard.sh` 纯 shell 兜底）。开发/构建脚本以 `dev.mjs`/`dev-deps.mjs`/`build.mjs` 为单一真相源（`.sh` 薄包装转发），`package.json` `test`/`dev` 零 POSIX 内联语法，`install-windows.ps1` 保持默认 SSH（支持 `-RepoUrl`）+ UTF-8 BOM + `>=22.19` 校验 + `pi install`。
- **编码面**：Windows 原生默认关闭（`MINIPIBOT_CODING_NATIVE_CONFIRM=1` 显式开放）；wsl 后端探测失败 fail-closed 不回退。
- 体检：doctor 平台分组（服务后端/沙箱能力/控制通道/win32 专属含 `win-durability`）；`/status` Platform 行。
- 定案：Windows 服务=任务计划程序零依赖；macOS 沙箱=gate-only（**用户定则不用 docker**，容器后端不做）；状态目录 `~/.minipibot`；**win32 shell 方言 = cmd.exe（ComSpec）优先、PowerShell 兜底，弃 git-bash**（脚本/命令/作业/编码同口径，见「bash 白名单与 shell 安全」）；官方 Docker 镜像不做。

### 部署要点

- Node 24 LTS 经 NodeSource apt（OS 自带太旧）；`npm ci --omit=dev` + `minipibot pi install`（SDK 与扩展装 `<stateDir>/runtime`，stage 冒烟后原子激活）；手动按清单升运行时（`pi update --manifest`，直连 npmjs 不受镜像滞后影响）见 `docs/ops/runtime-manual-update.md`。
- systemd：Type=simple 起步；Restart=always/5s（通道终态退出靠它拉起）；MemoryHigh=350M/MemoryMax=450M；硬件看门狗。
- SD 保护：journald volatile + noatime + 禁 swap；进程写盘点均有界（JSONL 轮转/memory/日志轮转/tmp 每日清理）。
- 更新流：`/update` 更新应用+私有运行时+扩展后按形态重启；配置 `MINIPIBOT_UPDATE_ARTIFACT_URL` 时先拉与目标 commit 全等（REV 校验+SHA-256）的预构建二进制跳过设备端编译，不可用回退本地编译（两种来源都过 node 冒烟）；自修启用时 start.sh/systemd ExecStartPost 拉起 boot-guard 看门狗。
- 主要风险：断电坏 SD（第一故障源）、OOM 杀进行中会话（聊天可从 JSONL 恢复，进行中一轮会丢）。

### 复用清单（复用原则的落实账本）

| 能力 | 方案 | 说明 |
|---|---|---|
| 跨会话 memory | `@amaster.ai/pi-memory@0.1.47`（Mode 2 宿主控制） | 不换 pi-memory@0.4.2：extension 单例无 per-scope、qmd 依赖外部二进制、hook 注入与最小装配冲突；**0.1.48 暂缓**：其新传递依赖 @amaster.ai/pi-shared@0.1.48 内网镜像未同步（2026-12-24 实发 E404），镜像同步后随 pi 升版窗口一起升 |
| compaction | SDK 内建 | `createSessionSettings` 单源；短会话靠 dispose，compaction 仅兜底 |
| Session 管理 | SDK 内建 + 宿主路由 | 聊天 continueRecent JSONL + TTL dispose；定时任务 inMemory 即用即弃 |
| 权限 | 自研白名单 | pi-permission-system 评估后未引入（headless 下 ask 降级全拒、allow/deny 等价但更重） |
| 定时调度 | `src/ops/scheduler.ts` + `workflow-scheduler.ts` | 进程内调度 |
| 企微通道 | 官方 `@wecom/aibot-node-sdk` | WebSocket 长连接；弃用早期自研 KF 轮询 |
| ease 通道 skill/事件面 | 上游 deb 自带 `omnisight/ease-cli` skill 包＋`task watch-stream --card` 事件流 | 2027-01-01 迁移：删 vendored `skills/ease`（1014 行 Python 派发表——每版 CLI 重校准的维护负担）；只读零审批面收口 bash 只读族、桥呈现层交上游卡渲染 |
| MCP Server | 官方 `@modelcontextprotocol/sdk` | 懒加载——端口 0 零加载；Pi RSS 增量待实测 |

## 验证状态（重要：勿把估算当实测）

- **已验证（macOS）**：`npm run build` 干净；全量 `npm test` 全绿（数量不写入文档避免过时）；离线冒烟（`MINIPIBOT_WECOM_ENABLED=0`）确认启动/日志/SIGTERM 优雅退出；compaction 行为级全链路脚本 `npm run verify:compaction`（真实 LLM，产生计费，**实机冒烟尚未跑**）。
- **已验证（Windows 开发机）**：tsc 干净；本机 15 个环境性失败（EPERM symlink、文件 mode、claude CLI ENOENT 等）经干净 HEAD 对照确认为平台限制非回归；`pi install` 全链路可用（npm 直跑 npm-cli.js、junction 指针、replace-registry-host=never）。
- **集成 e2e**（`test/e2e*.test.ts`，真实 SDK 装配、无网络）：工具可见性/system prompt 内容/审批闭环/编码门禁/选项 A 路由/进化注入等装配级断言。**集成判断方法：新增集成能力时必须在 e2e 加装配级断言（工具可见性 + system prompt 内容），库接缝单测不算数。**
- **未验证**：真实企业微信联通（SDK 交互经 fake transport）；**未在树莓派运行**（资源预算与护栏数值除 macOS SDK import RSS 92.5MB 外均为估算，不得表述为 Pi 实测）；MiniMax 真实端点联通（fetch 注入测试口径）；真实局域网 MCP 客户端（仅 loopback 验证）。
- **实测记录纪律（BRD-031 R4）**：上机实测/性能数字采纳七问清单（见 `deploy/onboard-verify.md`：limiter、两侧调优对齐、算术界、错误计数、≥5 次交替 A/B 取中位与极差、端到端占比、工作确实发生）；实测记录必须带**单位+次数+波动范围+limiter**，缺任一项按「不可测差异/inconclusive」表述，不得表述为实测结论。
- **对抗性安全评审（2026-11-29）**：无 critical；已修复项与**已知未修**（markdown 直通固有；selectedModels 有界增长；/update 互斥为进程内；SIGKILL 后孙进程 stdio 理论延迟）记录在 git history 与原评审文档。

## 开发守卫规范（BRD-031 R5 + BRD-035 R7）

- 新增检查/守卫测试（schema 校验、扫描守卫、回执对账等）必须在**真实历史错误**上失败过才算落地：提交时附该检查捕获的那次错误的复现证据（测试用例或 issue 指针）。没抓过真错误的检查是装饰。
- 同类错误**发生两次才算一类**（一次是事故，两次是模式）；单次错误先修复本身，重复出现再建守卫。
- 修复优先级（从高到低）：**架构消除 → 类型强制 → lint/CI（错误信息点名替换方案）→ 行为测试 → 文档最后**（agent/开发者会跳过文档，但跳不过 lint）。能用结构防住的不写更多文字；例外写在违规行旁并带理由与期限。
- 每条规则注明**执行者**（lint / 测试 / 评审 checklist / 人）——无执行者的规则标记「仅约定」；规则文本与执行者必须成对出现（对照表纪律）。
- 无强制的规则**复发即提级**：同一违规第二次发生时，必须配强制（lint/测试/守卫）或升级红线，不得第三次口头重申。
- 结构已消除的错误（类型/lint 使其不可再发生）→ **删除**对应的行为测试与规则文本——规则留下的唯一理由是「它还能再发生」。
- 纠正日志记「发生了什么 + 判据」，不记叙事故事；文档同一事实只写一处，**绝不留重复散文**（改一处漏一处的温床）。

## Git 工作流

- 远程 `git@github.com:jonyangx/MiniPiBot.git`；日常开发在 **develop**，稳定后合入 main。
- 开发在 macOS 本机；设备端验证部署到树莓派（systemd 常驻，见「部署要点」与 `deploy/minipibot.service`）。
- 本仓库位于多项目工作区 `/Users/jon/opensource` 内；父目录另有独立 git 仓库（origin 指向 claude-evolver），互不相干勿混淆。
- 提交消息末尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。

## 构建与测试

```bash
npm install        # 依赖
npm run build      # tsc --noEmit 类型检查（必须过）
npm run build:bin  # 独立产物 dist/minipibot（node shebang JS 全平台单文件 ~3.6MB；bun 仅构建期打包器；Pi 端 /update 重编译需要）
npm test           # node --test（含真实本地 SDK 装配用例，非全部 fake）
npm start          # 本地运行；MINIPIBOT_WECOM_ENABLED=0 离线跑调度器
```

- 跑单个：`node --experimental-strip-types --test test/wecom.test.ts`
- **服务重启一律 `dist/minipibot restart`**：stop→start 由 CLI 统一编排（控制通道优雅停机、pid 文件、干净环境）。**统一入口 `dist/minipibot`**（`npm run build:bin` 产物，全平台单一文件；npm bin 同指此路径——**`bin/minipibot.js` shim 已移除**，不再有任何 wrapper 层；dist 是 gitignore 的构建产物，fresh clone 先跑 `npm run build:bin`）。dev 面跑源码（`scripts/dev.mjs` 直拉 `src/cli/index.ts`，绝不跑 dist 防陈旧 bundle）。改代码后先 `npm run build:bin` 再 restart。不要直接后台拉 `node dist/minipibot run`——会继承当前 shell/会话的环境变量进 bot 进程，旧实例也未经控制通道停机（2026-12 两次实发：直接 spawn 导致 pid 文件缺失、后续 restart 实例冲突 exit 1；serve 已改为控制通道就绪后自写 pid 文件兜底）。
- 会话内命令：`/models` `/model <p>/<id>` `/thinking <档位>` `/status` `/stop` `/new`；CLI 模型配置 `minipibot model [list|set|add-provider|add-model|import|remove]`（生效列表 `models.enabled.json`）。
- 配置文件统一 JSON（channels/jobs/models/hooks）；`.env` 保持 dotenv；`<stateDir>/config.json` 承载运营参数与运行状态。分层优先级 env > .env > config.json > 默认。运行段经 `updateRuntimeSection` 更新，CLI 写入前在配置锁内复用启动校验。文件和开关见 `minipibot config files` 与 `minipibot config switches [键名]`，热键清单以 `HOT_ENV` 为准，60s 重读。布尔热键删除后回落默认，环境覆盖优先。详见 [BRD-058](docs/brd/058-config-inventory-and-switches.md)。

## env 变量表

| env 变量 | 默认 | 说明 |
|---|---|---|
| `MINIPIBOT_STATE_DIR` | `~/.minipibot` | 状态根目录：skills/commands/logs/memories/tmp/sessions（含 index.json）/coding-tasks/coding-experiences/shell-tasks/task-traces（task-performance.json/task-reflection.json）/config.json/models.json/hooks.json/jobs.json/channels.json/tasks/projects.json/diagnostics/approvals-pending.json/approval-stats.json/self-repair/orca-bridge.json/.pi；启动自动创建；测试守卫拒指真实目录 |
| `MINIPIBOT_WORKFLOW_TIMEZONE` | `Asia/Shanghai` | 企微定时工作流 IANA 时区 |
| `MINIPIBOT_WECOM_ENABLED` | `1` | `0`=离线模式（不连企微，仅跑定时任务） |
| `WECOM_BOT_ID` / `WECOM_BOT_SECRET` | 空 | 企微智能机器人凭据（channels.json 可持久化，真实 env 优先；勿入库） |
| `WECOM_NOTIFY_CHATID` | 空 | 定时任务推送目标（单聊 userid / 群聊 chatid） |
| `MINIPIBOT_MODELS_JSON` | `<stateDir>/models.json` | pi 原生外部模型配置；存在才加载，启动读一次 |
| `MINIPIBOT_MODEL_PROVIDER` / `MINIPIBOT_MODEL_ID` | `anthropic` / `claude-haiku-4-5` | 默认模型 |
| `MINIPIBOT_VISION_MODEL` | 空 | 视觉角色键 `provider/id`（config.json `models.vision` 同义）：管理员单聊带图轮切该模型；条目须 `"input":["text","image"]` |
| `MINIPIBOT_IMAGEGEN_MODEL` | 空 | 图片生成角色键（config.json `models.imageGen` 同义）：指向有 baseUrl/apiKey 的条目；配合 `media.enabled=true` 注入 media 工具 |
| `MINIPIBOT_FALLBACK_MODEL` | 空 | 故障转移角色键（config.json `models.fallback` 同义）：主模型失败转移并按会话黏贴，5min 冷却探测恢复 |
| `MINIPIBOT_REVIEW_MODEL` | 空 | 独立评审角色键（config.json `models.review` 同义，BRD-026）：代码评审子会话整轮用该模型；未配置回退当前模型 |
| `MINIPIBOT_REVIEW_AFTER_CODING` | `0` | `1`=编码验证成功后自动评审当前变更（config.json `review.afterCoding` 同义；缺省关，与编码串行） |
| `<PROVIDER>_API_KEY` | 空 | 运行时凭据（写 `<stateDir>/.env` 亦生效） |
| `MINIPIBOT_SESSION_IDLE_TTL_MS` | `900000` | 聊天会话闲置 TTL |
| `MINIPIBOT_TURN_TIMEOUT_MS` / `MINIPIBOT_CODING_TIMEOUT_MS` | `120000` / `600000` | 单轮对话 / 编码任务超时 |
| `MINIPIBOT_CODING_BACKEND` | `local` | 编码执行后端：`local`/`wsl`/`ssh`；`docker` 已移除（残留配置启动报错） |
| `MINIPIBOT_WSL_DISTRO` | 空 | wsl 后端发行版名 |
| `MINIPIBOT_CODING_NATIVE_CONFIRM` | 空 | `1`=显式开放 Windows 原生编码执行面（默认关闭） |
| `MINIPIBOT_CODING_ENV_ALLOW` | 空 | Windows 编码 env 白名单追加键名（union 只增不减） |
| `MINIPIBOT_SANDBOX` | `auto` | 编码沙箱：auto=Linux+bwrap 可用即开（否则 gate-only 并明示）；`off` 关闭 |
| `MINIPIBOT_SANDBOX_NET` | `1` | `0`=沙箱 --unshare-net |
| `MINIPIBOT_MAX_ACTIVE_SESSIONS` / `MINIPIBOT_QUEUE_MAX` | `16` / `8` | 活跃会话上限 / 单会话排队上限 |
| `MINIPIBOT_A2A_AGENTS` | 空 | A2A 远端 agent：`name=url[@token]` 逗号分隔；注入 `a2a_call` |
| `MINIPIBOT_A2A_SERVER_PORT` / `_BIND` / `_TOKEN` / `_SKILLS` | `0` / `127.0.0.1` / 空 / 空 | Gateway A2A 端口（0=关）/绑定/token（仅 env）/skill 名单 |
| `MINIPIBOT_MCP_SERVER_PORT` / `_BIND` / `_TOKEN` / `_SKILLS` | `0` / `127.0.0.1` / 空 / 空 | Gateway MCP 端口（0=关且零加载）/绑定/token/skill 名单（工具名 `skill_<name>`） |
| `MINIPIBOT_MCP_EXPOSE_PROMPTS` | `0` | `1`=MCP Prompts 投影（SKILL.md 只读模板） |
| `MINIPIBOT_MCP_ALLOWED_ORIGINS` | 空 | Gateway Origin 白名单 |
| `MINIPIBOT_GATEWAY_TOKEN` / `_SKILLS` | 空 | Gateway 公共 token/名单（协议独立未配置时兜底） |
| `MINIPIBOT_GATEWAY_MAX_CONCURRENCY` / `_RATE_LIMIT` / `_REQUEST_TIMEOUT_MS` | `1` / `60` / `600000` | 共享并发槽（1..4）/每分钟限流/入站单请求超时 |
| `MINIPIBOT_GATEWAY_CALLERS` | 空 | Gateway 多 caller 凭据（R7.1，仅 env）：JSON 数组 `[{name, tokenEnv, protocols?, skills?}]`；token 仅经 tokenEnv 引用 env；非法配置在 Gateway 启用时 fail-closed 拒启 |
| `MINIPIBOT_CODING_CLAUDE_BIN` / `_AGY_BIN` / `_CODEX_BIN` | 空 | claude=SDK 逃生舱（不再必填）；agy/codex=CLI 兜底路径 |
| `MINIPIBOT_CLAUDE_GATE` | `0` | `1`=claude 两接入点撤 Bash 预授权改 canUseTool 门禁缝（reviewer ask fail-closed 拒） |
| `MINIPIBOT_CLAUDE_ALLOWED_TOOLS` | `Bash` | claude 引擎额外放行给子 claude 的预授权工具（BRD-035 R2 起 gate 模式下撤 Bash 预授权） |
| `MINIPIBOT_CLAUDE_MAX_TURNS` | `200` | claude Agent SDK 最大 agent 轮数（/code claude 与 claude_code 共用；config.json `claude.maxTurns` 同义） |
| `MINIPIBOT_CLARIFY_WAIT_MS` / `_WAIT_SLOTS` / `_MAX_PER_RUN` | `900000` / `1` / `6` | BRD-034 澄清同步等待预算 / 全进程等待槽 / 单次运行问题额度（env-only 不进 config.json，需重启） |
| `MINIPIBOT_SESSION_MAX_BYTES` | `2000000` | 会话重开轮转阈值 |
| `MINIPIBOT_SESSION_RETENTION_DAYS` | `90` | 会话目录保留天数（0=关；config.json `session.retentionDays` 同义） |
| `MINIPIBOT_CODING_TASK_RETENTION_DAYS` / `_MAX_PER_CHAT` | `30` / `10` | 编码任务记录保留天数（0=关；config.json `codingTasks.retentionDays`）/ 每 chat 上限（超限淘汰最旧已完成） |
| `MINIPIBOT_CODING_EXPERIENCE` / `_RETENTION_DAYS` / `_MAX_PER_PROJECT` | `0` / `90` / `64` | BRD-027 编码经验学习开关（config.json `codingExperience.enabled`）/ 保留天数（0=关）/ 每项目×主体上限 |
| `MINIPIBOT_CODEMODE` | `1` | `0`=关 codemode 编排（config.json `tools.codemode` 同义） |
| `MINIPIBOT_COMPACTION_RESERVE_TOKENS` | `16384` | compaction 水位（2048..131072；需重启） |
| `MINIPIBOT_MEMORY_CANDIDATES` / `_HISTORY` | `0` | 记忆候选/历史检索（均默认关） |
| `MINIPIBOT_MEMORY_GUARD` | `1` | BRD-054 内存预算守卫开关（config.json `memory.guardEnabled` 同义；`0`=现状逐字节一致，systemd 为唯一防线） |
| `MINIPIBOT_MEMORY_WARN_MIB` / `_MAX_MIB` | `300` / `400` | 守卫告警线/临界线（MiB；128..4096，max ≥ warn+16 fail-closed；config.json `memory.warnMib`/`maxMib` 同义，需重启） |
| `MINIPIBOT_MEMORY_SHED_CODING` | `0` | L3 临界拒新编码委派开关（config.json `memory.shedCoding` 同义，缺省关） |
| `MINIPIBOT_THINKING_LEVEL` | `medium` | 默认思考档位；`/thinking` 即时切换按 chatKey 记忆 |
| `MINIPIBOT_TOOL_CALL_LIMIT` / `_TOOL_RESULT_MAX_CHARS` | `20` / `100000` | 单轮同工具熔断阈值 / 溢出落盘阈值 |
| `MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS` | 空 | reviewer allow 副作用后置校验追加清单（union） |
| `MINIPIBOT_ADMIN_USERIDS` | 空 | 管理员 userid（逗号分隔；与 pairings.json 并集） |
| `MINIPIBOT_TOOLS_FOR_ALL_USERS` | `0` | `1`=所有单聊注入白名单 bash（不含 a2a/claude_code；群聊不受影响） |
| `MINIPIBOT_BASH_ALLOWLIST` | `uptime,free -m,df -h,vcgencmd measure_temp` | 白名单命令模式（`*` 通配） |
| `MINIPIBOT_SENSITIVE_PATTERNS` | `.env,.pem,id_rsa,.ssh,auth.json,shadow,channels.json,credential,models.json,models-store.json` | 敏感目标子串硬拒（union：默认 ∪ config.json `bash.sensitivePatterns` ∪ env，只增不减；config.json 路径需重启——2026-12 对抗审查 P0-3 修复前该键 schema 声明可写但 loader 从不读取；白名单也不可越；`.` 开头模式命中后不随字母——`os.environ` 类 API 子串不误伤，`.env`/`.env.local` 文件形态照拒） |
| `MINIPIBOT_SHELL_HARD_DENY` | `mkfs*,dd,shutdown,reboot,halt,poweroff,fdisk,sfdisk,parted,blkdiscard` | 硬拒清单（argv 全词+basename；union：默认 ∪ config.json `bash.hardDeny` ∪ env，config.json 路径需重启——与 sensitivePatterns 同为 P0-3 修复面；任何配置不可越） |
| `MINIPIBOT_APPROVAL_MODE` / `MINIPIBOT_EXEC_REVIEWER` | `admin` / `1` | 审批模式 / LLM 自动审查开关 |
| `MINIPIBOT_ATTACHMENT_MAX_MIB` / `_MAX_CHARS` | `100` / `200000` | 附件大小 / 兼容解析器字符上限 |
| `MINIPIBOT_CORRECTION_LEARNING` / `_CORRECTION_TURNS` | `1` / `5` | 纠错学习开关 / 提取周期 |
| `MINIPIBOT_SKILL_REFLECTION`（`_TURNS`/`_TOOL_CALLS`/`_TRACE_COOLDOWN_MIN`/`_DAILY_PROPOSALS`/`_SKIP_COOLDOWN_HOURS`） | `1`（`20`/`15`/`120`/`2`/`24`） | skill 反思总开关与节奏（config.json `reflection.*` 热键） |
| `MINIPIBOT_TASK_REFLECTION` | `0` | BRD-029 Shell 任务复盘与建议分流开关（config.json `reflection.taskReflection` 同义；证据记录恒开，提案默认关） |
| `MINIPIBOT_COMMITMENT_TRACKING` | `1` | 承诺跟踪 |
| `MINIPIBOT_POSTMORTEM_HOUR` | `4` | 失败复盘时刻（self-repair 启用时接管） |
| `MINIPIBOT_SELF_REPAIR` | `0` | `1`=反思驱动自我修复闭环（BRD-012） |
| `MINIPIBOT_REPAIR_SELF_APPLY_MODE` | `patch-only` | self 项目发布形态 |
| `MINIPIBOT_REPAIR_TIMEOUT_MS` / `_BOOT_TIMEOUT_S` / `_REVIEW_TTL_MS` / `_DAILY_QUOTA` / `_COOLDOWN_DAYS` / `_MAX_PER_FINGERPRINT` / `_VERIFY_TIMEOUT_S` / `_STRICT_PROTECTED_DENY` | `1200000`/`30`/`900000`/`3`/`7`/`2`/`60`/`0` | 自修编排预算/看门狗窗口/审阅卡 TTL/每日配额/冷却/指纹上限/验收预算/受保护路径硬拒 |
| `MINIPIBOT_REPO_DIR` / `MINIPIBOT_UPDATE_REF` | cwd / `main` | `/update` 仓库目录 / 远端 ref |
| `MINIPIBOT_UPDATE_PRESERVE_DEV` | 空 | `1`=`/update` 保留 devDependencies（config.json `update.preserveDevDependencies` 同义；兼做开发机的盒子用，防 /update 清掉 dev 工具链，需重启） |
| `MINIPIBOT_UPDATE_ARTIFACT_URL` | 空 | `/update` 预构建产物源（BRD-013 R7.4）：`<base>/<platform>/` 布局（minipibot + sha256 + REV）；可用时跳过本地编译，不可用回退 |
| `MINIPIBOT_LOG_LEVEL` / `_LOG_MAX_BYTES` / `_LOG_FILES` | `info` / `104857600` / `3` | 日志级别 / 单文件上限 / 保留数 |
| `MINIPIBOT_TMP_CLEANUP`（`_DAYS`/`_HOUR`/`_MAX_MIB`） | `1`（`3`/`4`/`0`） | tmp 清理开关/天数/时刻/容量护栏（config.json `tmp.*` 热键） |
| `MINIPIBOT_ORCA_BRIDGE` | `0` | `1`=开启 Orca 编排桥（config.json `orca.bridgeEnabled` 同义；需重启） |
| `MINIPIBOT_ORCA_BIN` / `MINIPIBOT_ORCA_USER_DATA_PATH` | `orca-ide` / 空 | Orca CLI 路径 / 无头 serve 数据根（config.json `orca.bin`/`orca.userDataPath`；桥注入 ORCA_USER_DATA_PATH，skill 侧 `env` 前缀同口径） |
| `MINIPIBOT_ORCA_BRIDGE_POLL_MS` | `60000` | Orca 桥轮询间隔（15000..3600000；config.json `orca.bridgePollMs`） |
| `MINIPIBOT_ORCA_BRIDGE_ACTIVE_POLL_MS` | `15000` | BRD-043 R7② 在途短档轮询（跟踪表非空时生效、清空回落；5000..60000；config.json `orca.bridgeActivePollMs`，需重启） |
| `MINIPIBOT_ORCA_PREFLIGHT` | `0` | BRD-043 R4 orca 派发前轻量可行性预评估（config.json `orca.preflight` 同义；热键 60s 重读） |
| `MINIPIBOT_EASE_BRIDGE` | `0` | BRD-052 ease 桥开关（config.json `ease.bridgeEnabled` 同义；需重启；off=零启动零推送） |
| `MINIPIBOT_EASE_BRIDGE_POLL_MS` | `60000` | ease 桥 monitor 面轮询间隔／流面错误退窗退避（15000..3600000；config.json `ease.bridgePollMs` 同义，需重启） |
| `MINIPIBOT_EASE_BRIDGE_NOTIFY` | 空 | ease 桥推送目标（config.json `ease.bridgeNotifyChatid` 同义；缺省回落 `WECOM_NOTIFY_CHATID`） |
| `MINIPIBOT_EASE_BIN` | 空 | ease-cli 路径（config.json `ease.bin` 同义；缺省 PATH `ease-cli` → 安装位置回退，`EASE_CLI_BIN` 同名兼容） |
| `MINIPIBOT_APPROVAL_READONLY_AUTO` | `0` | BRD-043 R5 只读脚本确定性自动放行（config.json `approval.readonlyAuto` 同义；热键 60s 重读；敏感/硬拒先行不变） |
| `MINIPIBOT_TRASH_ENABLED` | `0` | BRD-045 删除可逆化开关（config.json `delete.trash.enabled` 同义；门禁面语义，需重启；off=现状逐字节一致） |
| `MINIPIBOT_TRASH_RETENTION_DAYS` | `7` | trash 保留天数（0..365；0=不启用 trash 语义；config.json `delete.trash.retentionDays` 同义） |
| `MINIPIBOT_TRASH_MAX_TOTAL_MIB` | `0` | trash 总量护栏（0=关，超限按 mtime 升序驱逐；config.json `delete.trash.maxTotalMiB` 同义） |
| `MINIPIBOT_TRASH_ROOTS` | 空 | trash 追加安全根（绝对路径，≤16 项，union 只增不减，需重启；config.json `delete.trash.roots` 同义） |
| `MINIPIBOT_TASK_NOTIFY_ENABLED` | `0` | BRD-049 R2 终态离线推送总开关（config.json `task.notifyEnabled` 同义；需重启；off = 现状逐字节一致零推送） |
| `MINIPIBOT_TASK_NOTIFY_CHATID` | 空 | R2 推送目标（config.json `task.notifyChatid` 同义；缺省回落 `WECOM_NOTIFY_CHATID`，仿 orca 桥先例） |
| `MINIPIBOT_TASK_HEARTBEAT_MINUTES` | `2` | R3 pi 编码委派进度心跳间隔（分钟，1..60；config.json `task.heartbeatMinutes` 同义，需重启） |
| `MINIPIBOT_TASK_STALL_MINUTES` | `10` | R4 本机长任务无进展检测阈值（分钟，1..1440；config.json `task.stallMinutes` 同义，需重启） |
| `MINIPIBOT_SWARM_ENABLED` | `0` | BRD-053 bot-swarm-dsh 出站桥开关（config.json `swarm.enabled` 同义；需重启；off=零启动零推送） |
| `MINIPIBOT_SWARM_URL` / `_BOT_NAME` | 空 / 空 | Hub WSS 地址（非 loopback 禁明文 `ws://`）/ 节点注册名（config.json `swarm.url`/`swarm.botName` 同义） |
| `MINIPIBOT_SWARM_TOKEN` / `_TOKEN_ENV` | 空 / `MINIPIBOT_SWARM_TOKEN` | 配对凭据（**仅 env，禁入 config.json**）/ 凭据 env 键名改写（config.json `swarm.tokenEnv` 同义） |
| `MINIPIBOT_SWARM_NAMESPACES` | 空 | 订阅命名空间（逗号分隔；空=全部） |
| `MINIPIBOT_SWARM_TLS_PIN_FILE` / `_CA_FILE` | 空 | TOFU 指纹库 / CA 证书（必须位于 stateDir 内，禁 `..` 穿越；config.json `swarm.tlsPinFile`/`swarm.caFile` 同义） |
| `MINIPIBOT_SWARM_TRUST_MODE` | `solidified-only` | 信任档：`solidified-only` / `readonly-plus-solidified` / `local-admin-approval` / `agent-session`（config.json `swarm.trustMode` 同义，需重启） |
| `MINIPIBOT_SWARM_MAX_CONCURRENT` | `1` | 桥内并发任务上限（1..8；超限回 `busy_deferred`） |
| `MINIPIBOT_SWARM_SKILLS` | 空 | 暴露技能白名单（逗号分隔；空名单 fail-closed 全拒） |
| `MINIPIBOT_SWARM_HEARTBEAT_MS` / `_RECONNECT_MAX_MS` | `15000` / `60000` | 心跳间隔（5000..60000）/ 重连退避上限（5000..300000） |
| `MINIPIBOT_TASK_STUCK_RULE` | `0` | BRD-059 R2 卡死规则（config.json `task.stuckRule` 同义，开关注册于 `src/config/switches.ts`）：连续 3 轮失败检查数不降 ⇒ 停修复（`no_progress`） |
| `MINIPIBOT_RUN_BUDGET_USD` / `_TOKENS` / `_MS` | 空 | BRD-059 R3 Run 预算池（env-only 不进 config.json）：同一 runId 跨步骤累加，超限只拦新一步、不杀在途；三者皆空 = 关闭 |

## 目录布局

- `src/{agent,channel,gateway,chat,config,infra,ops,cli}`：agent=运行时/会话/工具目录熔断；channel=企微与附件；gateway=BRD-015 网关；chat=路由/命令/审批/装配/UI/反思/编码任务持久化（coding-task-store.ts，BRD-025）/编码经验学习（coding-experience.ts，BRD-027）；config=配置与 setup 领域读写；infra=logger/sdk/redact/workspaces/diagnostics；ops=运维生命周期（serve/doctor/scheduler/self-repair/service）；cli=BRD-016 框架与命令。
- `tools/`：宿主工具模块（bash/script-shell/exec-reviewer/fetch-url/archives/ooxml/pdf-text/doc-read/pi-coding/external-coding/acp-client/coding-exec/coding-backend/coding-sandbox/risk/agent-calls/claude-sdk/batch-tools/media/media-minimax/desktop-adapter/connectors）。
- `src/chat/` 审批域：approval.ts + approval-{envelope,rules,stats,undo}.ts。
- 根部仅入口薄壳 `src/index.ts`（package.json start / systemd ExecStart / bin 引用）；测试镜像同布局于 `test/{agent,channel,gateway,chat,config,infra,ops,tools,cli}`（+ `test/helpers/` 冷启动守卫）。
