# 架构设计：工具基础与轻量调度（BRD-008 A）

> `CHANGE_ID=001-tools-foundation` · `DOMAIN_ID=001-tools` · `TRACK=brd` · `Strict` · 完整路径 · F-AA

## 1. 需求引用（FR/AC 编号映射）

以 GATE1 PASS 的 `01-requirements.md` 为合同，SHA-256 `97746acb23025f7e6072d999e9ebd0b80b5a58c2579d44890e45cdeb562da038`。当前冻结依据为 GATE1 第 2 轮快照 `e96277b739780caedba0adab5f71d11adc2e1a988c3b03006b45f4860005edb3`，派发 GATE2 前已验证。首次设计引用的 `2f3fd6a73d7362797300f4e7b48e275b85587a141ad822c9d4a4b59b2f306624` 为历史快照。GATE2 第 1 轮复审（REWORK，1/2）证据 `3edfdf114a1f8b81608a8bf64ad81dd9def68e3d1d9fce9f61fa011960d0cde1` 已在本轮修改前验证（内含当时 02 `9b9efc230f3ca8f5747aea23d72583c7480e784fee62662aaf91f8243abbcb4f`、03 `a1b4cc9c185a647ec0a99c052ceb4e3d78491cce6bb7e4a4d8bcee8cdc24fc7e`），首审快照 `0f968b00b1e67ebb8b2e98b52e98de7f7266db01b72c44ecd47b72da812c971d` 为历史；QA-3 与 RQ-01/02 关闭结论保留，本轮按 QA-1/2/4 驳回修订，QA-1 依 SA 定向核实裁决统一口径（冻结 FR-2/4、AC-2/4 无实质修改）。本轮修改使第 1 轮快照失效，交第 2 轮（2/2，最后一轮）复审。代码证据来自只读 `feature/001-tools-foundation@7dda314b413781f747f7c984ac53ae6037fbd270`。两份 BRD 原件与首审摘要一致。 [冻结需求](01-requirements.md) · [需求评审](01-requirements-review.md) · [架构首审 §3](02-architecture-review.md#3-ta-问题裁决与最终判据) · [架构首审 §4](02-architecture-review.md#4-驳回项与复审判据) · [准入记录](../../../.eases/001-tools-foundation/checklists/admission-GATE1.json) · [BRD-008](../../brd/008-tools-module.md) · [能力对照](../../brd/008-tools-module-inventory.md)

| FR / AC | 原始需求、规则及用户操作 | 设计落点与验证 |
|---|---|---|
| FR-1 / AC-1 | R01，UC-001，BR-001/002。列目录、解释可用性及同会话披露 | §4.1 工具目录、SDK 披露及实时过滤。TC-01～05、TC-30 |
| FR-2 / AC-2 | R02，UC-001/002/003，BR-002/003/005。参数、权限、审批、执行 | §4.2 受管动作、审批绑定与委派。TC-06～10、14、16/17 |
| FR-3 / AC-3 | R02，UC-001/002/003，BR-002/004。审计、终态、取消和结果回读 | §4.2–4.3，§5.1。TC-10～14。GATE1 QA-1 由 TC-10 验证四组判定和轮转 |
| FR-4 / AC-4 | R01/R02、R09/R11 复用与现状清单。原入口和权限 | §4.4 逐入口回归。TC-15～19。GATE1 QA-2 由 TC-18 验证两条附件路径、隔离、无工具分析及取消 |
| FR-5 / AC-5 | R09，BR-002/003。技能发现、版本、操作员续办 | §4.5。TC-20/21 对应 GATE1 QA-3，覆盖四种模型拒绝、宿主操作、归档与越权 |
| FR-6 / AC-6 | R09，BR-002。私有 JSONL 检索与记忆 | §4.6。TC-22，双 Bot、双主体及终端 |
| FR-7 / AC-7 | R09，BR-002/004。澄清与跨轮 Todo | §4.6、§5.2。TC-23/24，含 TTL 回收、重启及并发修订 |
| FR-8 / AC-8 | R11 本机，UC-005，BR-002/003。管理、试跑及启停 | §4.7。TC-25～28、TC-31/32，原命令、修订确认及两种取消对应 GATE1 QA-4 |
| FR-9 / AC-9 | R11 本机，UC-005，BR-002/003/004。触发、投递、重启及重试 | §4.7–4.8、§5.3。TC-25～29、TC-31/32 覆盖 GATE1 QA-4 的确定失败、执行未知、投递失败及未确认 |

### GATE2 第 1 轮返工对照

| 审查项 | 设计落点 | TA 定稿判据 |
|---|---|---|
| QA-1 · AC-2/4 | §4.2 卡片 ID、旧命令解析与执行前复查，§4.4 旧路径 | [TC-07](03-test-cases.md#tc-07)、[TC-08](03-test-cases.md#tc-08)、[TC-17](03-test-cases.md#tc-17)。A 被 B 替换后，带新 msgid 的裸确认、旧 ID 与重复或并发确认分别验证。旧确认对 B 的后端执行及授权写入均为 0，有效的 B 确认只结算一次。 |
| QA-2 · AC-2/3、NFR-3 | §4.3 持久追加接口，§5.1 检查点、恢复与幂等投影 | [TC-10](03-test-cases.md#tc-10)、[TC-13](03-test-cases.md#tc-13)。请求、决定、开始各自注入写入失败，执行及授权写入均为 0。终态审计写失败后按检查点或同 ID 的待核实回执结算，反复恢复、短写和小轮转上限均验证。 |
| QA-3 · AC-7、RQ-01 | §4.6 独立续轮，§5.2 持久记录及原 ID | [TC-23](03-test-cases.md#tc-23)、[TC-24](03-test-cases.md#tc-24)。排在续轮之前的普通消息无法消费答复，之后的普通轮也无新增注入。未到期原 ID 在重启后可答/查，已接受未确认可显式续办一次。Todo 原修订的并发提交最多一次。 |
| QA-4 · AC-9、RQ-02 | §4.8 投递状态、资格与重试，§5.3 数据提交点 | [TC-26](03-test-cases.md#tc-26)、[TC-29](03-test-cases.md#tc-29)、[TC-32](03-test-cases.md#tc-32)。进程分别在保存结果后、认领发送失败和调用传输后退出。按状态核对原结果、首次发送次数、撤权后的零发送和零重执行。部分副作用或无充分证据的运行拒绝重试。 |

### GATE2 第 2 轮返工对照（SA 定向裁决后的统一口径；QA-1 取代第 1 轮判据）

| 审查项 | 设计落点 | TA 定稿判据 |
|---|---|---|
| QA-1 · AC-2/4（第 2 轮） | §4.2 pendingKind 双轨、归属与终态矩阵，§4.4 老路径行 | [TC-07](03-test-cases.md#tc-07)、[TC-08](03-test-cases.md#tc-08)、[TC-17](03-test-cases.md#tc-17)。老路径卡裸命令照基线结算——单张有效卡的批准/授权/取消行为不变；受管卡裸命令只回查询回执（0 执行、0 作用域写入、0 TTL 刷新）并给用法指引；显式审批 ID 对两类卡均结算，容量/替换边界内的历史 ID 回其结局。归属只依据卡内嵌一次性审批 ID 或 pendingKind 路由，SDK quote 正文与新 msgid 均不作归属证据。终态矩阵：首轮迟到新 msgid（显式旧 ID 回「已替换」、裸命令按 pendingKind 回用法指引或照基线结算）、A→B 四向替换（旧→新、新→旧、旧→旧、新→新）中 A 归属失效输入对 B 全为 0、有效确认恰 1 次执行、session/always 持久化恰 1 次、工作单 session/always 固定拒、`/deny` 不越过归属消费替代卡。第 1 轮 QA-1 行的「旧确认对 B 的后端执行及授权写入均为 0」据此收窄为「A 归属的失效输入对 B 均为 0」，老路径当前卡的基线裸命令行为不在该约束内。 |
| QA-2 · AC-2/3、NFR-3（第 2 轮） | §4.3 三处边界与授权写入断言面，§5.1 终态两分类对照 | [TC-10](03-test-cases.md#tc-10)、[TC-13](03-test-cases.md#tc-13)。申请/决定/开始任一持久确认失败：后端执行与授权写入（适用内存作用域 + 会话/永久/挂载授权存储读数）增量均为 0，正对照为正常 session/always 恰持久化 1 次。仅终态投影失败在线回原真实终态 + `degraded`，重启恢复同一终态、只补同 ID 审计事件一条；双写失败在线回 `settlement_pending`/`observedStatus`，重启恰结算一个 `unknown`（`executionStarted=null`），重复恢复新增记录/执行/授权均为 0。 |
| QA-4 · AC-9（第 2 轮） | §4.8 投递失败窗口表与首次发送锚点 | [TC-26](03-test-cases.md#tc-26)、[TC-29](03-test-cases.md#tc-29)、[TC-32](03-test-cases.md#tc-32)。成功正例固定 `pending/attempt=none`，健康认证且原授权/修订有效时首次发送恰 1（撤权/修订无效 0）；「`sending` 落盘后未调用 transport 退出」与「已调用 transport 但 ACK 未落盘退出」两变体重启均 `unconfirmed/attempt=unknown`，累计传输分别 0 与 1；全部变体保留原执行结果、已认领发生键与 `nextAt`，恢复新增 runner/运行/发送均为 0。 |

### BRD 与能力清单对账

B 从 A 的 GATE3 实际验收提交派生，C 从 B 的对应提交派生。批次按上一批的权限、取消与结果契约接续。分支整合由上游办理。每个延期条目的签收单位为原清单中的工具或适配器、动作、入口和测试证据。 [需求范围](01-requirements.md#6-范围外与来源对账) · [BRD 发布条件](../../brd/008-tools-module.md#6-发布条件与待定事项) · [原始逐项清单](../../brd/008-tools-module-inventory.md)

| 来源 | A 的落点 | 后续追踪 |
|---|---|---|
| R01/R02 · `tool_search`、`tool_describe`、`tool_call`，以及注册、披露、参数/结果、审批支撑 | SDK 搜索→下一次模型请求获取完整参数→原名调用。目录、宿主动作和产物分别见 §4.1–4.3 | B/C 将新增工具注册和执行经过相同接缝 |
| R03/R08 · `read_file`、`write_file`、`patch`、`search_files`、`terminal`、`process_manage`、`execute_code` | §4.4 回归工作区七工具、`/code`、显式 local/Docker/Bwrap 路由与失败 | B 补文件/终端、补丁、检查点、后台进程和受限代码，签 local/Docker。C 逐项签 ssh、Modal、Daytona、Vercel Sandbox 和选配后端 |
| R04 · `web_search`、`web_extract`、`x_search`、`browser_exec`、`browser_cdp`、`browser_dialog`、`browser_vault` | §4.4 回归 `fetch_url`/`/fetch`，未启用项零连接 | B 签网页搜索/提取及受控提供方。C 签浏览器及需外部账户专项。Brave Free、DDGS、Exa、Firecrawl、Keenable、OpenAI Native、Parallel、Perplexity、SearXNG、Tavily、xAI，以及 Browser Use、Browserbase、Firecrawl、CDP，逐原表供选配签收 |
| R05 · 全部 GUI、终端视图、预览与引导条目 | NFR-1 零桌面进程，UC-004 随 C | C 签 `computer_use`、`desktop_project`、`read_terminal`/`close_terminal`、`read_window_below`/`focus_pane`、`desktop_preview`/`drive_preview`/`annotate_preview`、`gui_tour`/`show_tip`/`set_theme`/`setup_beat` 及 CUA |
| R06 · MCP 动态工具、服务器附加工具、`setup_mcp`、`manage_connections`、`manage_catalog`、动态连接器 | §4.4 回归显式运营者扩展，NFR-1 验未启用零连接 | B 签 stdio/Streamable HTTP 受控装配、策略和生命周期。C 签旧 SSE、OAuth、资源/提示/事件、elicitation、sampling 和连接器；原清单 A–C、D–I、K–P、R–W 四段共 66 项 manifest 保留逐账户及动作签收 |
| R07 · `delegate_task`、A2A list/discover/call/history/orchestrate，全部 `kanban_*` | §4.4 回归 `pi_code_agent`、`a2a_call`、入站 skill 及 `/task` | B 签委派树、预算、取消及看板的查看/创建/依赖/结算/阻塞/心跳/调度/评审/评论/附件全组，C 签跨平台消息 |
| R09 · 技能、Hub、`memory`、提供方、`session_search`、`clarify`、`todo_list` | §4.5–4.6 覆盖本地条目；原 `memory_*`、本地与 Git URL 宿主入口回归 | 后续按官方选配、Hermes 索引、GitHub、ClawHub、skills.sh、LobeHub、Browse.sh、公开 URL、well-known 逐来源签 Hub，并逐实例签可选记忆/上下文提供方 |
| R10 · 图像/视频分析和生成、`xai_video_edit`/`xai_video_extend`、`text_to_speech` 与语音运行时 | §4.4 回归附件，不启用新增媒体提供方 | C 签 UC-004、真实企微媒体、TTS/STT、唤醒及麦克风，图像/视频提供方逐原表签（DeepInfra、fal、Krea、Meta AI、OpenAI、OpenAI Codex、OpenRouter、xAI） |
| R11 · `cronjob_manage`、`react_to_message`、`message_agent`、`discord`、`discord_admin`、渠道/调度运行时、Chronos | §4.7–4.8 本地调度与原 Markdown 交付 | C 逐动作签反应、跨代理/中继、Discord、Chronos；跨代理递送消费 B 的任务/授权契约 |
| 来源表的组、托管/标签/重依赖、教程和别名 | §4.1 以 A 的入口及宿主能力分组，固定源码判定上游行为 | 核心入口组合、专项及场景组随所属 R 项签收；托管网关和动态组随各适配器，批处理概率分布随 R01/R11 对应运营入口。原表 `todo`、`cronjob`、`process`、`tour`、`tip` 按相应动作追踪 |

## 2. 现状分析（相关模块与既有模式）

| 基线事实 | 实现时需处理的接缝 |
|---|---|
| `serveMain` 在 `WeComBotClient.start` 注入消息/附件回调。审批、工作流、附件、`/stop` 和系统命令在入路由前处理。`runChat` 通过 `TerminalChat` 走 `ChatRouter`，两端调用 `createChatResource`。serve 对会话信任档位的现有刷新主要处理升级。 | 在两条生产接线上构造身份和授权解析器，并给受管调用传递当前请求上下文。测试在实际消息入口注入 transport 与模型响应，在终端入口注入 I/O 与模型响应。 [serve](../../../src/ops/serve.ts) · [终端](../../../src/cli/cli.ts) · [共享装配](../../../src/chat/assembly.ts) |
| `createBotSession` 已隔离 `agentDir`、扩展与技能自动发现，`noTools: "builtin"`，`customTools` 与 memory 工具按会话熔断。`runTurn` 等 `prompt` 和 `waitForIdle`，共享模型预算已有 `model-work-budget.ts`。 | 接入受管披露、稳定 ID 预算及取消。权限作用域、模型会话和后台任务分别在宿主建立。 [会话](../../../src/agent/session.ts) · [熔断](../../../src/agent/tool-breaker.ts) · [模型预算](../../../src/agent/model-work-budget.ts) |
| `ApprovalGate` 有待批替换、TTL、人审卡、会话/永久策略与通知。`executed` 也可表示失败。现有 `serve` 的审批执行回调、shell 工具和编码后端拥有各自的执行上下文。部分路径会记录命令或错误正文。 | 受管审批增加关联 ID、绑定及结构化后端回执。最终执行使用原请求所属适配器，保留现有审批事件的通知语义。封住审批回调、工具结果及业务边界的日志和回执泄漏。 [审批](../../../src/chat/approval.ts) · [Bash](../../../tools/bash.ts) · [编码执行](../../../tools/coding-exec.ts) · [脚本](../../../tools/script-shell.ts) |
| 私有记忆使用 chatKey，持久聊天用 SDK JSONL。`SkillVersionStore` 和 `SkillEvolution` 已有试跑、激活、回退、归档、pin 及性能记录，两个生产入口当前 `skillCommand` 均未传 `evolution`。现有安装器全局安装到 `skills/`。 | 接通两端的版本处理与有权的文件来源，保持原安装、采纳和正文加载方式。独立能力用同一个运行时和受限 runner。 [安装](../../../src/chat/skill-install.ts) · [技能版本](../../../src/chat/skill-versions.ts) · [技能演进](../../../src/chat/skill-evolution.ts) · [记忆](../../../src/chat/memory.ts) |
| `WorkflowScheduler` 有按原单聊的内存草稿、串行执行、时区/DST 和先保存下次时间，但未持久化每次运行与投递状态。`createWorkflowRunner` 已支持 `publicRead`、结果检查及信号。`Scheduler` 独立维护旧本机 job。 | 新增持久化发生认领和修订授权，保留旧自然语言及 `/schedule`。诊断、试跑接到终端。投递结果通过 transport 类型回传。 [工作流](../../../src/ops/workflow-scheduler.ts) · [运行器](../../../src/ops/workflow-runner.ts) · [本机调度](../../../src/ops/scheduler.ts) · [企微](../../../src/channel/wecom.ts) |
| `buildChatToolset` 当前未装配 `claude_code`，`/code claude` 和 `/code agy` 走独立入口。实际代码存在 bwrap 按配置判定、local/Docker 与独立编码工作区。 | 当 AGENTS 历史说明与装配差异时，采用冻结 AC-4 和基线实际路由。保留章程的单进程、目录隔离、群聊边界、原权限和相关工具。 [章程](../../../memory/constitution.md) · [AGENTS](../../../AGENTS.md) · [装配](../../../src/chat/assembly.ts) · [编码沙箱](../../../tools/coding-sandbox.ts) |

### SDK 1.7.0 版本证据

`package.json`、`package-lock.json`、`deploy/pi-runtime.json` 和主检出已装 SDK 均为 1.7.0。使用 Node `v26.13.1` 从主检出实际导入 SDK，确认 `createAgentSession`、`DefaultResourceLoader`、`AgentSession.setActiveToolsByName` 及 `createToolSearchExtension`。以受限 ExtensionAPI 替身实跑原厂 `tool_search`，确认默认 inactive、`model-only`、只搜索 `deferred/codemode`、返回 `details.loaded` 并激活匹配名，过滤候选后加载数为 0。已阅读对应 SDK 文档、类型和实现的工具注册、恢复及嵌套调用路径。该探针验证工厂接缝，生产入口与真实 provider 请求的用例由 T3 落证。 [开发依赖](../../../package.json) · [私有运行时清单](../../../deploy/pi-runtime.json)

## 3. 方案总览

```mermaid
flowchart LR
  W[WeComBotClient 消息与文件] --> E[serveMain 与终端生产接线]
  T[TerminalChat 输入] --> E
  E --> C[ChatRouter 与 createChatResource]
  C --> P[Pi SDK 1.7.0 发现与声明]
  E --> H[受管动作与当前授权]
  P --> H
  J[WorkflowScheduler 认领与查询] --> H
  H --> G[ApprovalGate 与既有门禁]
  G --> H
  H --> X[现有本机工具、编码、技能及工作流 runner]
  X --> R[唯一执行终态与授权产物]
  H --> R
  J --> R
  J --> D[企微已授权目标与投递回执]
  R --> E
```

目录和动作执行由宿主工具域负责，Pi SDK 负责候选发现与工具声明。`ChatRouter` 保持队列、会话和 `/stop` 职责。工作流域拥有修订、触发认领和运行历史。通道只收发事件并报告传输结果。技能与工作流代码共用已创建的 `ModelRuntime`、既有只读 runner 和授权检查。工具域通过注入的领域函数消费这些能力，调度域不依赖聊天命令或 SDK 发现实现。A 增量使用 Node 标准库和已锁定依赖。

## 4. 模块与接口设计

### 4.1 工具目录、披露与实时失效（FR-1）

新增 `src/agent/tool-catalog.ts` 管理静态元数据和会话投影，`src/agent/tool-discovery.ts` 管 SDK 接线。`buildChatToolset` 注册一次工具元数据，`createChatResource` 用已有 `trustFor`/`chatToolsFor` 得出候选及入口特有工具；`createBotSession` 接入处理后定义，并沿用无工具和背景会话的最小装配。

- 目录契约 `ToolEntry { id, name, group, source, version, entries, exposure, parameters, check, prepare }`。使用 `minipibot/<公开名称>` 作为宿主工具稳定 ID，其他来源用运营者配置的稳定来源 ID 加工具名。SDK 名沿用现有名称。`check(scope)` 返回 `available | disabled | missing_dependency | conflict | init_failed | factory_only | restricted` 及安全原因码。`doctor --tools` 输出 ID、名称、组、来源、入口、状态和缺失依赖，可附 `--json` 供证据对账。诊断读取配置和本地元数据，不构造模型、连接外部账户或起子进程。惰性初始化失败按来源和配置代际记进诊断，运行中 `/status` 对获权者展示当前会话的汇总。配置重载后允许按需重新初始化。
- `config.json` 扩 `tools.groups.<group>=off|direct|deferred`，组为 `operations`（白名单、脚本）、`web`、`documents`、`coding`、`agents`、`skills`、`history`、`interaction`、`schedule`、`results`。组值只在既有入口和实时资格交集内生效，显式关闭优先。原工具缺省沿用原披露，新增 `session_search`、`skill_view` 缺省 `deferred`，其余新增授权工具缺省 `direct`。内部工作流和附件的授权范围由任务专用装配限定。`results` 组关闭时受管结果用授权宿主命令回读，普通单聊保持冻结矩阵。组配置沿用 `reloadHotConfig` 原子替换整个验证通过的快照，缺省 60 秒检查；终端使用其 60 秒 sweeper。非法热更新有脱敏诊断，保留最后一份有效快照；首次启动按现有 schema 拒绝错误配置。权限与已生效配置在每次执行复查。
- 工厂和目录身份与共享 SDK 名冲突时先保留宿主预留名，拒绝冲突扩展来源。新增来源同 ID 或同公开名且无宿主所有者时，相关候选都标冲突并撤下，健康项保留。显式运营者扩展继续沿用原装配边界，接入目录的新扩展注册由宿主管理元数据和执行包装。对 SDK `getExtensions().extensions[].tools` 的 `RegisteredTool` 在宿主导入边界查重，运行中注册的受管定义也从相同入口检查。运营者显式安装的独立扩展代码仍具备原有进程内权限，受管名称和其最终执行定义保留给宿主，声明/执行时检查宿主标记与来源。`claude_code` 使用 `factory_only`，无注册。
- 采用 SDK `extensionFactories` 显式挂载 `createToolSearchExtension()`。仅在获权管理员/操作员存在候选时启用。使用受限 `ExtensionAPI` 转发该工厂的 `registerTool`、`getAllTools`、`getActiveTools`、`setActiveTools`，给注册的搜索工具包同一执行守卫。只把当前有权的受管 `deferred` 元数据传给工厂。过滤激活请求为当前可见集合，并保留仍获权的已激活工具。搜索入参 `query` 去首尾空白后 1～200 字符，`limit` 1～8，省略为 8。搜索回执给出加载名，下一次模型请求的 SDK 声明包含完整参数，仍调用原工具名。A 不加载 codemode、MCP 和自动扩展发现。保持 `noTools: "builtin"`，省略空 `tools` allowlist。仅这个本地工厂需要的 API 经 `createBotSession` 接入；工厂注册本身不依赖 `session_start`，避免为了发现启动旧扩展生命周期。保留 SDK 故障时可将授权组改回直接声明的开关。
- 会话构造、JSONL 恢复、每轮提交前和 `before_agent_start` 都按会话入口重新收窄活动集合，更新系统提示及 SDK 声明。`setActiveToolsByName` 用于已存活会话；允许已搜索项随同一有权会话继续可用。重连、组启停或身份变化后过滤已激活缓存，必要时沿用 `retireIfIdle` 请求重建并在旧会话守卫保持拒绝。历史声明即使仍在 JSONL，也只能作为历史内容。SDK 的 `deferred` 项仍可能经 `ctx.executeTool()` 到达，最终守卫与直接入口公用，且嵌套调用必须是宿主允许的父子关系。测试同时捕获实际下一次模型请求的工具参数、提示和后端计数。

<a id="42-动作审批取消fr-234"></a>

### 4.2 动作、审批、取消（FR-2/3/4，GATE2 QA-1）

新增 `src/agent/tool-invocation.ts`，收口 `invoke(toolId, submitted: unknown, dispatch: HostDispatch): Promise<InvocationReceipt>`。`HostDispatch` 由入口创建，含 `scope`（Bot、主体、入口、chatKey、会话实例 ID、可选任务/父调用和轮 ID）、`requestId` 与信号。`authorize(action, scope)` 只信当前宿主事实。企微由 `botId + fromUserid + chatType` 构建，终端由 `os.userInfo` 的本地身份与私有 stateDir 构建，编码和工作单由父调用派生授权子集，定时由已签收修订派生。客户端参数无权填写或改写这些字段。`trustFor` 作为聊天资格单点，角色快照只用于装配/显示。对长期任务和审批，入口仍按当前会话、任务和工作区策略处理临时/永久授权；用户重开会话前的数据回读走 §4.3 的独立有效期。

1. **参数与动作。** SDK 验模型 schema，宿主 prepare 再验 `unknown`、参数长度/范围和动作嵌套结构。`prepare` 返回 `Action { toolId, verb, effectiveArgs, target, accountRef?, backend, version, effect }`。解析真实 cwd、规范路径、工作区约束、URL/元字符/硬拒与调用前提；确定的路径等价才做归一。包裹工具、宿主命令或子任务时，以实际后端和实际参数生成同一动作身份。宿主选择只读、原既有授权、需人审或硬拒。审批不能覆盖硬拒或缺失权限。后端不可用记录所选后端和零执行；选端显式失败。新受管只读按宿主定义，能力说明、模型、网页、扩展元数据和子代理结果均按输入资料处理。
2. **预算与权限。** 复用 `TurnToolBreaker` 的计数语义，改为按宿主稳定 ID `consume(toolId)`，`runTurn` 创建/重置轮上下文。SDK 直调、发现后调用及受管间接调用共享同一计数实例，阻止二次包装重复扣减。工作单/编码子会话继承当前调用的取消和总截止时间，也保留自身已有的更紧限制。由 `/approve` 延续的既有调用只消耗原调用额度一次。调用从参数验证、当前权限与预算校验，到副作用分类、硬拒、既有策略/人审、选定后端执行。检查和执行之间遇到 `await`、锁或外部准备时，在副作用前再校验账号、后端、授权目标、路径/版本和配置代际；变化时拒绝并提供重提回执。
3. **审批绑定。** 宿主派发边界按 `pendingKind` 区分两类卡：老路径 `command | script | mount | task`（serve 在路由前分流的原命令、编码 Bash、脚本含试跑、挂载、工作单，经既有 `request(..., kind)` 出卡）与新增/迁移受管 `managed`。两类卡都内嵌宿主生成的一次性 `approvalId`，显式审批 ID 对两类卡均结算；`managed` 另持有 `ApprovalBinding {approvalId,callId,ownerScope,slotRevision,actionDigest,expiresAt,allowedScopes}` 与只供本进程使用的执行闭包，HMAC 覆盖规范化参数、实际目标、Bot/主体/入口、会话/任务范围、账号引用、后端及工具/资源版本；老路径卡沿用既有 pending 结构、作用域存储与通知语义，不进入受管绑定，审批关联按 §4.3 记 `not_applicable`。`managed` 先完成 §4.3 的申请审计再发布卡片及 pending。宿主生成 UUID 和代际。`serveMain` 把已鉴权的原始单聊事件交给 `ApprovalGate.handleText(meta,text)`，包括 `msgid`；审批解析命中即由宿主结算。卡片直推、5 分钟缺省 TTL、替换说明和结局回注沿用原机制。同一 chatKey 的卡片按发布代际串行推送，尚未发送即已失效的卡直接跳过，推送失败沿用原反馈路径且不延长 TTL。所有卡片按适用作用域展示以下命令。

   | 入站文本 | 绑定和结果 |
   |---|---|
   | `/approve <approvalId>`、`/approve session <approvalId>`、`/approve always <approvalId>`、`/deny <approvalId>` | 只操作 ID 对应的原卡片。用户提交的 ID 必须属于当前主体、Bot、原入口与待批代际，期限及请求所支持的作用域也须匹配。同主体的已结算、过期或被替换 ID 回其结局，有限历史已淘汰或他方 ID 回统一失效提示。作用域不适用时保留同一 pending 并给一次性命令。 |
   | `/approve`、`/approve session`、`/approve always`、`/deny` | **pendingKind 双轨（SA 定向裁决；冻结 FR-2/4、AC-2/4 的兼容口径）。** 老路径当前卡（command/script/mount/task）裸命令照[基线 `handleText`](../../../src/chat/approval.ts#L324) 直接结算：单张有效卡的执行/取消、session/always 作用域写入、工作单作用域固定拒、TTL、替换与落空文案均与 `approval.ts:324-388` 一致，行为不变。受管当前卡（managed）裸命令只回查询回执——附当前待批动作安全摘要、目标、剩余期限及含 ID 用法指引；执行 0、作用域写入 0、TTL 不刷新、pending 不消费。归属只依据卡内嵌审批 ID 或 pendingKind 路由；SDK quote 正文、新 msgid 及「当前仅一件待批」均不作为归属证据。新 msgid、只有一件待批或重连后均按同一规则路由。 |
   | 未正确携带 ID 的审批文本、`/approvals list`、`/approvals clear` | 无法解析目标时返回宿主用法，`list`/`clear` 按原管理员门禁处理既有存放条目。 |

   每 `chatKey` 在同一临界段做 ID、`slotRevision`、`pending` CAS，抢占结果在第一个 `await` 前生效。替换使旧 ID 和代际失效，历史仅作回执。明确确认先锁定原续办，再完成决定/开始审计及当前授权、目标、参数版本与代际的最终复查。替换若发生在原项越过派发提交点前，该原项作废。将最终同步检查、作用域授予和交给原适配器放在同一串行提交段，异步准备后的实际副作用还要复查权限。失败直接结算原 ID，禁止按 `chatKey` 重取动作或授予替代项。企微 msgid 去重仅作入口去重。已过派发提交点的原项按自己的 callId 完成；同一明确确认只成功抢占一次。

   老路径裸命令结算沿用基线：进程重启后内存 pending 不可恢复，显式 ID 与裸命令同样按基线落空文案提示重新发起；旧持久作用域（session/always 存放、挂载授权）依原资格和 `commandScopeMatches` / 脚本精确匹配，只覆盖原动作，挂载仍用 `MountAuthority` 自身 TTL 与存储。`managed` 的 session/always 写入绑定实际动作与适用作用域，工作单、版本试跑、技能变更、调度启用/重试只允许 once；在确认已通过审计与最终复查后才允许创建作用域，授予失败返回显式失败并阻止后端启动。终端模型无人审时返回 `approval_unavailable` 和适用的显式宿主续办方式。TC-07/08/17 以真企微入站或宿主集成顺次建立 A、替换为 B，按 §4.2 终态矩阵核对：首轮迟到新 msgid——显式旧 ID 回「已替换」结局，裸命令按 pendingKind 回用法指引（受管）或照基线结算当前老路径卡；A→B 四向替换（旧→新、新→旧、旧→旧、新→新）中，A 归属的失效输入（显式旧 ID、失效引用）对 B 的启动、标记与作用域写入均为 0；有效确认恰启动 1 次——受管 B 仅由显式 ID 启动，老路径 B 可由显式 ID 或基线裸命令启动，重复/并发确认增量 0；session/always 授权持久化恰 1 次，重复批准写入增量 0；工作单 + session/always 固定拒且 pending 保留；`/deny` 不越过归属消费替代卡——显式 ID 只结算原卡，裸命令按 pendingKind 路由（老路径当前卡照基线取消、受管当前卡不消费）。新授权写入次数与后端调用分别计数，覆盖命令、脚本、挂载、工作单的原作用域和一次性限制。
4. **实际执行。** 把 `ApprovalGate` 的历史字符串回调保留为兼容通知，新适配器持有与请求配套的实际执行函数和 `AbortSignal`。命令、编码 Bash、脚本、挂载、工作单继续使用各自分类、reviewer、硬拒及后端，记录结构化执行结果；使用既有 `runShellScript`/编码执行后端的退出码、超时、失败和进程组清理。保留白名单 Bash 的原参数协议、已采纳脚本的内容哈希条件、工作单只批准整单而其阶段动作各自复查。工作单启动回执对应「启动工作单」动作，子阶段另有 `taskId`、`parentCallId` 和实际终态。后端只在守卫通过后调用一次。已批准脚本修订如果重新申请，获取新的调用/审批标识和精确内容绑定。
5. **唯一终态。** `accepted → pending_approval 或 running → 终态`，终态为 `succeeded | rejected | failed | cancelled | timed_out | unknown`，附 `reasonCode`（如 `policy_denied`、`approval_expired`、`approval_superseded`、`channel_disconnected`、`backend_unavailable`、`scope_revoked`）。`callId` 由宿主生成，SDK 调用去重键为 `(Session实例, turnId, sdkToolCallId)`，宿主事件复用入口 `requestId`，重放读原终态且不再次派发。每个调用用单一 settle 点做 CAS，先落定的成功或取消获胜。确定未提交或已确认终止时写取消/超时，已发出不可确认写入则写 `unknown` 并保留取消原因。`/stop`、会话关闭、在途超时、服务终态断连、权限失效均连接到相关控制器，链路在响应和最终清理时解绑。普通瞬断维持 SDK 重连且拒绝断线后新增发送；仅中断传输依赖的调用/投递，仍可确定完成的本机 I/O 可结算，发出且未确认传输的动作归 `unknown`。迟到回调只做关闭/清理，无法覆写终态。后端资源槽在实际完成或关闭握手后于 `finally` 释放；受控假后端应实现信号处理与显式关闭，测试等待槽数为 0。

<a id="43-审计与安全分页fr-3qa-1"></a>

### 4.3 审计与安全分页（FR-3，GATE2 QA-2）

`InvocationReceipt { callId, approvalId?, status, reasonCode?, summary, backend, executionStarted, auditStatus, observedStatus?, outputState, artifactId?, expiresAt? }`。`outputState` 为 `inline | stored | truncated | none`。`ToolDefinition.execute` 保留 SDK `content` 与 `isError`，增加 `details` 结构；宿主入口保留原 Markdown 和命令名，附可查询 ID 与明确状态。产物读入口 `tool_result_read({artifactId,cursor?})` 和 `/result <artifactId> [cursor]`（两端宿主），`/result status <callId>` 查询调用回执。当前主体必须匹配 Bot、入口、主体、授权任务及结果范围；调用工具或工作区已停用、任务撤权、版本范围失效时旧引用立即拒绝。他人和不存在 ID 返回相同无详情回执。授权者的过期引用由标记或签名到期字段给出 `expired`。读产物及查状态只做本地读取，执行计数保持 0。运营者的本机 `doctor --tool-audit <callId>` 查询脱敏检查点及轮转文件，超出留存范围或未知 ID 时回「保留范围内无记录」，存储故障另给原因码。

`src/infra/tool-audit.ts` 提供 `appendDurable(event): Promise<AuditWriteResult>`。`AuditWriteResult` 为 `{kind:"committed",eventId} | {kind:"failed",stage,reasonCode} | {kind:"uncertain",stage,reasonCode}`，阶段区分 `encode | lock | rotate | open | write | sync | directory_sync`。以 `eventId=(callId,kind)` 幂等，固定字段编码为一行 UTF-8 JSON（含 schema 版本、`eventId`、正文摘要校验和与结尾 LF），保存独立轮转序列 `logs/tool-audit.<generation>.jsonl`。普通 `RotatingLogger.write` 保持现有返回方式，结构化写入只复用日志限额与保留策略，不使用普通日志的截断、stdout 或轮转失败后清空文件的降级路径。同步边界、尾损坏与索引恢复见 §5.1。

事件为 `requested | approval_requested | approval_decided | started | settled`。每条含 `callId, approvalId|null, at, botRef, subjectRef, entry, sessionRef, taskRef?, toolId, verb, decision, backend, executionStarted`；终态含非负单调 `durationMs`、`status`、`reasonCode`。审批事件使用真实同一 `approvalId`；免审批与老路径审批（§4.2 裸命令照基线结算、无受管绑定）均写 `null` 及 `not_applicable`，老路径的批准/拒绝结局仍按固定字段记录，仅不携带受管审批 ID 关联。批准后失败仍保留 `decision=approved` 和真实后端，`status=failed`；审批拒绝为 `rejected`、`executionStarted=false`、记录指定后端。`started` 是副作用前的审计提交点，事件上 `executionStarted=false`，后端接手后才有实际启动事实。重启只有派发意图证据时该字段为 `null`，以免把待核实标为实际执行或未执行。

需人工确认的副作用依序持久化 `requested` 与 `approval_requested` 后出卡，持久化 `approval_decided` 与 `started` 后提交派发意图，再做最终复查，然后才允许授予作用域或调用后端。三处强制边界（申请、决定、开始）的任一失败或无法确认均返回原 ID 的 `audit_unavailable`，作用域写入及后端执行均为 0；授权写入面为适用内存作用域与会话/永久授权存储（含挂载授权），TA 以授权存储读数为独立断言面——只数后端会漏掉提前写授权的实现（TC-10/13 §3.2，正对照为正常 session/always 恰持久化 1 次）。老路径裸命令结算不经受管审计门，其作用域写入沿原机制、审计记 `not_applicable`，不在本断言面内。无法生成持久记录时明确返回 `auditStatus=unavailable`，待确认的写入不得解释为批准。拒绝审计异常也保持拒绝语义。现有已授权动作和免审读取记录同样的固定字段，依适用的宿主策略执行并显式报告审计故障。

先由统一 `settle` 决定唯一候选结局，再保存 §5.1 所述终态检查点并投影到审计序列。状态查询标记 `auditStatus=committed | degraded | unavailable`。后端已运行且检查点写成、终态事件追加失败时，保留实际结束状态，回执带 `degraded`，以后只补同 ID 的审计事件。连检查点都无法确认时，返回待核实的暂定状态（`status=settlement_pending`），可另附进程观察所得 `observedStatus`。最终状态以恢复判据为准。`/result status <callId>` 和 `doctor --tool-audit <callId>` 按 §5.1 读取同一证据，禁止查询驱动执行。TC-10/13 分别核对审批三处、终态投影失败、双写故障重启和日志小上限。

透过投影字段构造证据，身份用 stateDir 私有 HMAC 键生成带域的稳定别名，命令/脚本/URL/路径、模型正文及原始错误对象均由业务适配器转换为安全原因码或授权摘要。使用公共 `redact` 清理可交付业务文本、进度、审批卡、异常、路径日志和结果留存，覆盖启用凭据原值及 token/header/URL 密钥字段；受控参数或错误中的合成凭据用注册的秘密值和语义字段做断言。移除迁移路径的原文日志（含审批、编码、通道及错误对象）。授权产物逐字节保存**脱敏后的可交付结果**，敏感值截断前先处理。安全分页为 UTF-8 字节，最多 8192 字节并在代码点边界结束；`cursor` 由宿主签名，绑定产物、版本、作用域和下一字节偏移。页末返回 `nextCursor` 或 `null`。调用 `output.length` 沿用 spillover 的 UTF-16 代码单元计数，`>` 配置阈值才溢出。保留原工具的 20K 预览等更紧展示限制，有完整输出时在旧截断前交给产物存储；超总额或写盘失败返回 `truncated`，路径由宿主保管。详见 §5.1。 [日志](../../../src/infra/logger.ts) · [原溢出](../../../src/infra/spillover.ts) · [任务追踪](../../../src/ops/task-trace.ts)

### 4.4 既有入口迁移（FR-4，GATE1 QA-2）

| 生产入口 / 能力 | 接线与兼容断言 |
|---|---|
| 企微管理员及终端 | `run_whitelisted_command`、`fetch_url`、有配置的 `a2a_call`，工作区的 `read_document`、`pack_archive`、`pi_code_agent` 注册受管动作。`/fetch`、`/doc`、`/pack`、`/code pi/claude/agy` 及 workspace 命令在原路由，用相同实际目标与适配器校验。`/code` 的外部引擎仍以工作区、显式引擎和现有受控进程为边界，内部 Bash 由该引擎和所选沙箱约束。`claude_code` 只在诊断显示工厂，模型可见数 0。追踪 TC-15/16/19。 |
| 企微有审批管理员 | `run_shell_script` 和 `run_adopted_skill` 仍仅在原审批前提下装配。`request_workspace_mount` 同时要求真实工作区、活跃沙箱及审批，保持静态/动态授权与 TTL。挂载审批落到 `MountAuthority`，脚本续办仍校验原内容。命令名和原作用域保留；老路径卡（命令/脚本/挂载/工作单）裸命令照基线结算（`approval.ts:324-388` 行为不变），受管卡裸命令只回查询回执与用法指引，显式审批 ID 对两类卡均结算（§4.2 pendingKind 双轨）。TC-07～10/17。 |
| 普通单聊和群聊 | 普通单聊保留当前 chatKey 的 `memory_*`，开关额外只加原白名单 Bash。群聊模型工具和私有记忆均为 0，宿主命令按原规则。保留配对升级、退出/TTL、`/new` 及旧 JSONL。TC-02/05/15/19/22。 |
| 编码子会话和工作单 | `read/write/edit/ls/find/grep/bash` 保留工作区检查、挂载和技能显式只读边界。父作用域、后台阶段、`/task`、`/stop`、恢复通过 `runPiCodingAgent` 现有调用路径传递。工作区选择变化时禁止旧批准执行；默认 local 和显式 Docker 保留各自故障语义。TC-08/11/14/16/17。 |
| 本机 job、企微工作流 | 旧 job 只注入运营者白名单 Bash，按原 job 配置执行。工作流模型最多 `fetch_url`，或纯文本；无私有记忆、聊天管理工具及额外扩展。TC-25～29。 |
| 入站 A2A、一次性分析、显式运营者扩展 | A2A 保留 Bearer、回环绑定规则和 skill 名单，调用固定脚本时保留内容校验和适用门禁。一次性总结、审查、反思及附件分析真实装配零模型工具。显式扩展仍按私有 stateDir 的配置加载，新入受管目录按 §4.1/4.2 裹住调用。全局及项目发现保持关闭。TC-17～19。 |
| 企微附件 | `message.file → WeComBotClient.start(onFile)` 和 `/attachment <HTTPS URL> → serve → AttachmentInbox.receive` 均校验管理员单聊及本 Bot，返回原任务号，复用流式下载、分块、问答/总结与「取消」。将当前 `botId` 显式下传附件服务，存储/恢复按 Bot 分桶，旧记录仅在 `chatKey` 与 `fromUserid` 校验通过后由同 Bot 恢复。回读限定原 chatKey 与主体，异步下载/模型调用/推送前复核并采用原生产 `attachmentAsk`。下载、分析和回执样本用受控文件及 fake transport，检查系统提示将附件正文视为引用材料；普通/群聊的下载、分析均为 0，两邻主体/Bot 的正文和回执皆为 0。取消先 retire 并 abort，等待工作清理、删本任务临时文件和检查点，抑制迟到结果。TC-18 逐入口验任务号、`/attachment` 状态和实际分析输出。 |

### 4.5 本地技能与版本（FR-5，GATE1 QA-3）

新增 `src/chat/skill-catalog.ts`，复用 `installSkill` 的目录识别、名称规则、文件数/大小约束和指纹计算，以及 `SkillVersionStore`、`SkillEvolution` 的已验收版本、试跑和 pin 管理。配置 `skills.sources[]` 由运营者声明 `{ id, root, scope: "operator"|"shared"|"chat", ownerKey? }`；`chat` 必须有完整入口/Bot/主体，`operator` 限本机、`shared` 对有资格的两端可读。缺省只有已安装和该主体的已验收版本，无新增来源根。列举/预览按来源 ID 与技能名寻址，禁止任意扫描路径。对相对文件拒绝 `..`、符号链接及敏感目标，检查 realpath 包含关系，发布时复核已预览内容的文件清单 SHA-256；输入变化返回重新预览。每页最多 20 条，正文或配套文本每页 8 KiB。新技能只有获准版本进入活跃列表和相应作用域提示。

| 接口 | 动作与确认 |
|---|---|
| `skills_list({query?,sourceId?,cursor?})`、`skill_view({sourceId?,name,version?,file?,cursor?})` | 有权主体读取来源、活跃/可核对版本、指纹、正文与配套文件。查询 `version` 时允许获权历史读取。读取归档版本不产生执行权限。 |
| `skill_manage({op,sourceId?,name,expectedVersion?,candidate?,fingerprint?})` | `install` 用来源与指纹，`update` 用当前版本和已校验候选文本/配套文件，`archive` 与 `rollback` 用期望当前版本及宿主解析的准确目标。企微模型请求通过原单聊 `ApprovalGate` once 续办。模型无审批通道时四项返回 `approval_unavailable`，正式写入、存储草稿及生效变更数为 0。 |
| 既有 `/skill install <本地来源>`、`/skill trial <名称> <输入>`、`/skill enable <名称> <版本>`、`/skill archive <名称>`、`/skill rollback <名称>` | `serveMain` 和 `runChat` 真装配同一个 `SkillEvolution` 以及 `skillCommand` 的版本接线。新增显式 `/skill stage <名称> <配置来源ID>` 提交版本调整，再走现有 trial/enable。两个生产入口的显式消息持有宿主来源标记（用户键入而非模型生成）；有权终端操作员在这里续办。每个操作重验当前身份、所有者、作用域和预期版本。保留原 Git URL 安装入口及提示；A 的模型安装仅本地来源。 |

采用 `SkillVersionStore` 的事务队列，扩版本元数据 `sourceId, contentHash, filesRef, archivedAt`。安装/修改先把校验后的文件放同文件系统的隐藏 staging，按指纹提交不可变版本目录，再 CAS 更新生效状态。涉及兼容 `skills/<name>` 安装时保留原安装目录与显式加载；版本化技能的活跃正文由 `SkillEvolution` 的 scoped 提示和 `/skill run` 解析，不向全局挂载私有目录。以版本记录为去留权威：归档取消活跃引用与未发布候选，活跃目录/新会话提示按该状态过滤，已归档名称不可绕回旧目录、旧 `/skill run` 或 `run_adopted_skill`（在有权作用域保留归档标记，防止名称下落）。用现有技能刷新和 `retireIfIdle` 更新声明，调用处仍做实时检查。回退只激活上一已验收版本并校验文件指纹。既有工作流 pin 允许核对旧版本，运行只按已签收修订和原授权执行；保留兼容的已采纳固定脚本内容校验，版本化安装/修改产生的新脚本在所属已有审批试跑通过前无法直跑。发布失败丢 staging、保留旧活跃态；落地后失败的无引用版本由清理回收。启用 CAS 和归档/回退在同一所有权和版本检查下进行。TC-20/21 单独记录无通道人审拒绝、显式续办、确认前/到期/越权零写入、加载版本和归档结果。 [版本接口](../../../src/chat/skill-versions.ts) · [命令入口](../../../src/chat/commands.ts) · [已采纳脚本工具](../../../tools/script-shell.ts)

<a id="46-历史澄清与-todo-fr-67"></a>

### 4.6 历史、澄清与 Todo（FR-6/7，GATE2 QA-3）

- `session_search({query,sessionId?,cursor?,limit?})` 由 `src/chat/session-history.ts` 调用现有 `sanitizeId`/会话目录规则，仅枚举当前入口的 `sessions/<scope>` 中 `*.jsonl` 和合法的 `chat.old` 快照。指定 sessionId 必须由该目录内合法文件头映射。流式解析用户/助手文本，跳过损坏条且记录安全计数，空/纯空白查询返回 `invalid_input`。默认 10、最多 20 条，单片段 512 字符，每次最多扫描 4 MiB。按文件序及字节偏移分页并绑定范围、查询、文件身份及快照长度。轮转或权限变化时返回过期/统一拒绝，避免跨作用域计数和路径泄漏。沿用原私有 `memory_*` 及其快照，检索无后台索引和新模型。
- `src/chat/task-interaction.ts` 管 `clarify({question,choices?,taskId?})`、`todo_list` 及两端宿主命令 `/clarify reply <id> <选项或文本>`、`/clarify status <id>`、`/clarify resume <id>`、`/clarify cancel <id>`。缺任务时由宿主建 ID，传入任务号须属于当前范围。保存受限的任务上下文（触发该任务的脱敏用户请求，最多 2000 字符），供 TTL 回收或重启后识别原目标。澄清最多 8 个候选，单问答最多 2000 字符。工具返回 ID，同轮释放等待。企微 `serveMain` 的入站处理和终端 `runChat` 装配的 `TerminalChat` 输入门禁，在普通模型路由前消费这些命令。解析、身份解析和 `TaskInteraction.handleCommand` 共用，真实输入的主体/Bot/入口由宿主提供，群聊、其他主体/入口/Bot、过期或无效 ID 不返回答案或任务详情。
- `reply` 在同一 scope 的持久 CAS 中校验 `pending`、原期限、当前权限和候选后，只接受一次答复，写入不可变 `answer`、`taskId` 和接受时间，保留原 ID 与到期时间。成功后尝试 `ChatRouter.enqueueContinuation(meta,{clarificationId,taskId,dispatchId,mode})`。`mode` 为 `initial | resume`，`dispatchId` 由宿主生成。接口立即返回 `enqueued | full | closed | duplicate` 与挂接原输入响应链的 completion；在一个进程内每 ID 最多持有一个内存票据。已接受但无队列容量时返回 `accepted` 与 `/clarify resume <id>` 提示，重复 `reply` 只查询原接受状态，绝不再派发。持久写入失败返回存储故障，模型提交数为 0。
- 队列使用 `ordinary | continuation` 判别项，续轮是一项独立 FIFO 屏障。`nextBatch` 遇屏障断开普通合并，空闲首轮、常规 drain 和收尾兜底都通过同一分派函数。队列项取出即挂入 `slot` 的在途取消控制器，覆盖等待 SDK 资源、等待工作区锁及开始模型轮之间的空隙。准备好资源并取得锁后，在 `runTurn` 开始前复核当前主体、原任务、期限、票据与信号，CAS 持久化本次 dispatchId 及 `dispatching`，然后把该记录的问答作为本次输入内的引用资料，连同宿主任务标记送入本轮工具作用域。答复正文不写 `router.note`、pending 通知或共享队列字段。普通消息仍按现有方式合并。TA 按每次提交的当前输入和任务标记核对归属，同一授权会话的历史消息继续按原 JSONL 规则恢复。仅本次轮的发起输入可收到续轮答复。正常完成（`runTurn` 已 settle 且结果有效）写 `completed`，中止、异常、超时或无法确认完成写 `unconfirmed`。`completed` 表示模型轮已完成并确认保存，响应发送失败不重开已完成的续轮。
- `/stop`、关闭或建会话失败若发生在真正派发前，清内存票据并结算排队回执，持久记录仍为 `accepted`，允许原主体 `/clarify resume <id>`。发生在派发后时，中止当前轮并保留 `unconfirmed`。重启时旧 `dispatching` 在确知原持有进程已结束时收敛为 `unconfirmed`，原 `pending`/`accepted` 继续可查，自动排队、模型派发与旧动作回放均为 0。若存储故障阻止状态收敛，`status` 用旧 `dispatching` 证据显示已接受且未确认，恢复写成前无法调度。`status` 对原主体给出任务 ID、当前状态、有效期和适用续办命令，已接受时给安全答复摘要。队列内或仍在途的 ID 不接受第二张票据。`cancel` 在相同所有权和 CAS 下取消未完成记录，有在途轮则发信号，禁止迟到完成覆盖取消。
- 显式 `resume` 可在未到期且无在途票据的 `accepted | unconfirmed` 状态排队，早先只排队而未派发时使用原任务正常权限。若已有一次可能到达模型的派发，本次创建新轮和新轮 ID，仅使用当前作用域内的可审定只读工具及 Todo 查询，禁止副作用工具、委派和审批续办，避免重放已可能执行的旧动作。`initial` 与显式 `resume` 分别最多一次实际派发，只有前者从未进入 `dispatching` 时 `resume` 才可成为首个正常推进轮。对已有 dispatching/完成证据的显式续办不重复消耗，旧结果只供查询。T3 在两端的普通轮之前、其后分别插入真实续轮，并固定「接受后未派发」、「派发后完成未确认」两种边界，核对目标轮输入、旧动作零重放及查询回执。TC-23/24 与 §5.2 给出 RQ-01 的重启判据。
- Todo 的 `op` 为 `get | replace | complete`，每任务最多 32 项，条目标识、文本和状态随总修订存储，新增使用 `expectedRevision=0`。同一旧 revision 的并发更新最多提交一个，冲突返回当前修订（仅有权者）。活动 Todo 24 小时到期，更新刷新活动期限，`complete` 保留完成快照供第一次查询后清理。澄清缺省 15 分钟后清理。使用现有 sweeper 及每次访问先判断过期。见 §5.2。 [会话目录](../../../src/agent/session.ts) · [宿主路由与通知](../../../src/chat/router.ts)

### 4.7 工作流管理、修订与触发（FR-8/9，GATE1 QA-4）

以 `WorkflowScheduler` 承载工作流业务，把当前 `handleText` 解析与领域操作分离。`cronjob_manage` 和实际宿主入口共用 `manage(scope, input): Promise<WorkflowReply>`。入参为以 `op` 判别的联合类型，禁止传入 owner/Bot 信息。目标由宿主映射为 `original_dm` 或受配置允许的 `local_stdout`，运营者既有 job 通知配置继续供老调度器独立使用。A 的模型不能输入任意 chatid 或覆盖 `WECOM_NOTIFY_CHATID`。对关键字段 `schedule, timezone, prompt, checks, executionScope, target, skillPin` 作规范化，生成内容摘要。修订 ID 每次变更生成，待确认基线含原活跃修订 ID、防并发更新版本号以及该修订唯一成功试跑 ID。

| 模型操作 | 领域语义、可观察状态与宿主入口 |
|---|---|
| `create(input)`、`list`、`get(id)`、`update(id,expectedRevision,patch)` | 原单聊自然语言或 `/schedule add` 仍创建草稿。`/schedule checks`、`/schedule skill` 都新建修订并实质清除旧试跑/确认。更新已启用项创建替换草稿，旧活跃计划保持其授权，直至有效替换提交。`/schedule list` 保留既有格式并可附草稿/暂停状态。 |
| `trial(draftId,revision)` | 复用 `/schedule test` 和真 `createWorkflowRunner`。试跑用 `trial` 运行记录绑定修订、执行范围与目标，沿原单聊回报结果。试跑执行成功、记录落盘和校验通过后可确认启用，投递回执另记。终端 `local` 只准诊断和 `publicRead=false` 的无投递文本试跑，以本地 stdout 回执且不触发后台计划。 |
| `request_enable(draftId,revision,trialRunId)` | 模型返回候选与原单聊显式确认，一次性 ID 进入现有 `ApprovalGate`。用户实际键入 `/schedule enable` 继续作为宿主确认，选择当前已成功试跑的草稿，并检查同一修订/试跑键、原主体、目标、范围且只能提交一次；批准后的新 schedule 从当前时间算下次。终端模型需人审启用时拒绝且无生效任务。 |
| `pause(id,revision)`、`resume(id,revision)`、`remove(id,revision)` | 运营者有权的模型请求与原单聊 `/schedule remove <编号>` 复用领域方法。停用是持久化 `paused`，不再开始后续触发；已开始实例通过显式取消控制。恢复仅已有同修订且授权仍有效的任务，重新计算未来触发；权限或范围无效则走新草稿、试跑和确认。移除停止未来触发且抑制其在途结果的新推送，保留有限运行历史。涉及新授权的动作走原单聊确认。 |
| `cancel_draft(draftId,revision)`、`cancel_run(runId)` | `/schedule cancel` 只丢原会话当前草稿及其待确认；如有该草稿试跑，用其控制器取消并关闭通知。激活项与正式运行保持原计划。`cancel_run` 按运行 ID 仅取消指定在途实例，下一次计划仍有效。两种操作均校验所有者及引用对象，重发回原状态。 |
| `history(id?,runId?,cursor?)`、`request_retry(runId)` | 历史独立显示执行、投递、结果引用及下次计划，查询不触发 I/O 副作用。确定失败的手动重试由模型请求后一次性确认，亦可显式键入新增宿主 `/schedule retry <失败运行ID>` 后确认卡。`/schedule history [任务ID]` 列表和 `/schedule run <运行ID>` 明细提供两端授权查询。重试条件见 §4.8。 |

`minipibot setup job` 继续读写本机 `jobs.json` 和缺失时的旧 `jobs.yaml`。保持现有间隔与每 job 锁，重启从启动重新计算，不做离线补跑。企微工作流与终端草稿共用业务逻辑，终端使用其本地主体目录存储、无后台 tick 和 announce 到企微。`serveMain` 的现有 sweeper 调用 `tick`；进程内试跑、手动重试及定时运行共用一个槽，`beginRun` 保持实际服务 stateDir 单写进程语义，所有 claim/RMW 在工作流仓储内串行。频率使用 `nextWorkflowRun` 和 `advanceJob`，沿用 IANA 时区、跳过缺失 DST 分钟、只选重复本地分钟的首次。`now - occurrence < 300000` 才可补最近一次，达到边界跳过，始终推进未来 `nextAt`。已暂停任务从恢复后首个未来点继续。

<a id="48-运行认领投递及重试fr-9"></a>

### 4.8 运行认领、投递及重试（FR-9，GATE2 QA-4）

1. **认领。** `tick`、试跑和重试进入同一槽。定时认领以 `(botId,owner,jobId,scheduledAtEpochMs)` 为唯一键，重新读取权威状态和当前授权，在 §5.3 单次快照写入 `Run{execution:"claimed"}` 和新的 `nextAt`；磁盘出错时不开始执行。错过窗口、停用、撤权没有后端执行。启动前再查当前授权、工作流存在性、修订、scope、skill pin 与 target。重启恢复时，`claimed`/`running` 无完成证据归 `unknown`，保留原发生键与 `nextAt`，后续正常计时。
2. **执行。** 每次运行领自己的 `AbortController`，连接停止信号、服务关闭、角色撤权以及现有超时；从试跑/正式/重试阶段传入同一 `createWorkflowRunner`，只开放修订准许的公开读取或纯文本。先持久化 `running` 再调 runner，结果以 `succeeded | failed | cancelled | timed_out | unknown` 结算，`unknown` 依据是否已发出无法证实的运行。确定业务失败（如受控数据源失败且执行已确认退出）保留 `failureCode` 和 `retryable` 的宿主分类，网络/进程未知等按待核实结算。撤权在每次公开读取和执行/投递边界复查，已发生动作保留结果或未知。完成后留受限结果及可能的产物引用，单独处理投递。
3. **投递。** `WorkflowScheduler.deliverPending(runId)` 只处理 §5.3 中持久化为 `pending` 的投递。企微执行结算将独立的执行状态、已脱敏结果/可回读引用及投递计划写入同一快照。传输用带运行号的单帧安全摘要，超长正文走授权回读。首次投递可以在执行完成后立即尝试，也可由进程重启后首次通过资格检查的恢复路径执行。`serveMain` 在启动时先恢复 `claimed/running` 与 `sending`，再通过 `WeComBotClient` 的 `authenticated` 事件及现有 sweeper 调用 `deliverPending`。完成时的投递与恢复共用同一条串行投递路径，一次最多一个 transport 调用在途，空闲时按运行完成时间检查保留中的候选。通道未完成认证时，本批继续保留合法的 `pending`，既有定时认领继续按原时序。清理到期前可重新检查资格，每次均复查当前 Bot、原所有者管理员资格、相同任务/有效草稿修订、执行范围/skill pin、原授权目标及停止/取消状态。撤权、编辑生效、停用、移除、取消和到期都将受影响的未认领投递结算为 `not_sent`，带具体原因。试跑复查仍有效的相同草稿与相同试跑 ID，正式与重试复查仍启用的原授权修订。终端试跑为 `not_applicable`。旧本机 job 保持原 `pushMarkdown` 与日志回退。

   通过复查且通道就绪后，仓储用 `stateVersion` CAS 将 `pending → sending`，持久化 `(runId,targetRef,sendKey)`，仅返回给完成该提交的进程内持有者一次发送机会。`WeComBotClient.deliverWorkflowMarkdown(target,body,sendKey,guard)` 在实际入传输前同步调用 `guard` 复查现有授权、目标与信号。若 guard 拒绝、通道已不可用或发送前可证实本地失败，则结算 `not_sent` 并标 `attempt=none`。否则调用 `TransportLike.sendMessage` 一次，使用 SDK 1.0.7 的实际 ACK。成功 ACK → `delivered`，明确非零 ACK → `failed`，发出后断连、超时、缺少有效 ACK → `unconfirmed`。`sendKey` 是宿主记账键，企微 SDK 请求 ID 与 ACK 另行记录，重连不复用发送机会。发送前 CAS 与发送后 ACK 持久化的故障分别按下表判定，任何状态回读均只读。

   | 退出或故障窗口 | 可查询结果与重启判据 |
   |---|---|
   | 执行终态及 `pending` 已落盘，尚无发送认领 | 已保存原执行结果、`pending/attempt=none`。新进程认证并复核合法后最多调用传输 1 次，撤权、改目标、失效或过期为 0。相同运行不再交 runner，发生认领与 `nextAt` 保持原值。 |
   | `pending → sending` 写入失败且可以证明未提交 | 当次调用传输 0。尝试持久化 `not_sent/attempt=none`，原因 `delivery_claim_store_failed`。若故障持续，查询仍见已保留的执行结果与 `pending/attempt=none`，本进程附 `storage_error` 并停止本运行的自动投递尝试。重启若读到已落盘 `not_sent` 则发送 0；若仍是 `pending` 且原授权有效，按上行允许首次发送。 |
   | 发送认领提交结果不明，例如 rename 后目录同步出错 | 当次调用传输 0，查询附 `storage_error`。本进程不再认领该运行。重启以重新同步、校验过的快照为准：保留 `pending` 才可按首次发送处理，保留 `sending` 则结算 `unconfirmed/attempt=unknown`，新增发送 0。 |
   | `sending` 落盘后，在实际传输前退出，或已调用传输但 ACK 未保存便退出 | 无额外证据时，恢复 `sending → unconfirmed/attempt=unknown`。发送前退出的夹具累计调用传输 0，已调用夹具累计 1。两者重启后新增发送、runner 调用均为 0。若 ACK 已收到而最终状态写失败，进程内只允许补写原回执，查询报告存储故障及未确认。新进程读到 `sending` 才执行上面的未知结算，读到已同步确认的终态则直接保留。 |
   | `delivered`、`failed`、`unconfirmed`、`not_sent` 或 `not_applicable` 已落盘 | 保留原执行结果与投递终态，后续回读、重连、重复恢复新增发送和 runner 调用均为 0。收到明确 ACK 时 `attempt=sent`，传输已交接但无 ACK 的本进程可同样记录 `attempt=sent`。 |

TC-26/29/32 按上表持久状态固定计数锚点：成功正例为 `pending/attempt=none`，健康认证且原授权/修订有效并重复触发恢复钩子时向原目标首次发送恰 1 次（撤权或修订无效结算 `not_sent`、发送 0）；「`sending` 落盘后、实际调用 transport 前退出」与「已调用 transport 但 ACK 未落盘即退出」两变体重启均结算 `unconfirmed/attempt=unknown`，累计传输分别为 0 与 1；所有变体保留原执行结果、已认领发生键与 `nextAt`，重启、查询与重复 tick 的新增 runner 调用、运行记录与发送均为 0。

4. **重试。** `request_retry` 只受理仍在保留期、确定失败且 `retryable=true` 的运行。`createWorkflowRunner` 的结构化失败事实需由宿主判断，至少含 `exitConfirmed`、`effects`（`none | partial | unknown`）与 `messageSubmitted`（`yes | no | unknown`）；失败原因取白名单原因码。只有实际结束、有证据证明无变更、无消息提交的受管只读/纯文本运行可标为可重试。已有部分变更、已提交消息和证据缺失分别给出 `partial_effects | message_submitted | effects_unverified`，保留原 `execution=failed` 且 `retryable=false`。确定失败的旧工作流仍可按原身份推送受管失败摘要，若有待送、已送或未确认的主动回执，禁止重试；新工作流的可安全重试失败通过历史回执查询，主动投递为 `not_applicable`，显式试跑请求的直接回执沿用原入口。失败已可重试时只创建 once 确认，绑定原失败 runId、当前有效修订、已测试范围及原授权目标。入槽后再查资格与批准，原 `retriedBy` 与新 `retryOf` 原子写入，执行 1 次。原失败、发生认领和下次计划保持可查。重复确认、撤权、换目标、旧修订、无确认、执行未知、投递失败/未确认、部分副作用或无证据时，新增运行、执行和发送均为 0。TC-26/29/32 分别计数运行、授予、发送和恢复，不从回执文案推断传输次数。

## 5. 数据模型与迁移

### 5.1 调用、审计与结果

- `ActiveInvocation` 在内存持有真实动作、signal 和 scope。需人工确认的调用在写申请前以 `callId` 创建 0600 的 `<stateDir>/logs/tool-audit-active/<callId>.json`。检查点 `ActiveAudit {schemaVersion,callId,approvalId,ownerPid,ownerInstance,phase,projection}` 只含供查询及恢复的脱敏事件字段，`phase` 为 `pre_dispatch | dispatch_intent | settled`。`projection` 从申请时的固定字段更新审批判定、开始时间及已观测的单调耗时，终态时存完整的脱敏结局及可选产物引用。重启无法恢复单调时钟时，用最近持久的已观测值作为耗时下限，并标 `durationPartial=true`。最多 256 个检查点，每条最多 4 KiB。资源用尽时相应需审调用在出卡前返回 `audit_unavailable`；清理只释放已完成投影或已恢复的检查点。存留范围不提供恢复参数、执行闭包或授权。新调用 ID、审批 ID 均用随机 UUID。短期回执从这些记录及保留的审计重建，结果按当前授权访问。
- 审计存储的短事务对同一 stateDir 的服务和终端使用排他锁，沿用现有的私有锁文件模式并重读目标；锁持有者不可证明已退出时按忙/不可用处理。启动和修复只结算可证实原进程已结束的记录（同机 PID 不存在时可证实，PID 仍存在或无法确认时保留待核实且不抢占）。同进程清楚掌握失效调用的生命周期时，原持有者可继续补写。禁止以日志轮转或 TTL 驱逐仍未结算的检查点。会话/永久授权存储兼容 §4.2，旧记录不充当新审批或审计事实。
- `appendDurable` 先验证事件模式与规范化编码，超过 `min(maxBytes, 2 KiB)` 明确失败。独立序号分段按代际保留最近 N 份，淘汰旧段后再创建新段，仍须满足配置的字节和个数上限。锁内循环写完短写，`fsync` 文件，创建/移除段时另同步父目录，全部成功才返回 `committed`。任一步失败区分肯定未提交和无法确认，禁止继续用残缺帧作证。启动或不确定写后的下一次进入锁时，验证 LF、UTF-8、模式和校验和，活动段末尾不完整帧截回最后有效偏移并同步，然后才能追加。完整且校验有效的既有相同 `eventId` 和正文摘要先重新确认同步，再幂等返回。相同 ID 的不同正文是存储冲突，报告失败并保留原记录。查询使用保留文件的流式扫描或有界索引。不可归为尾部短写的损坏段禁止继续派发需审动作，查询返回存储损坏诊断。正常日志继续使用 `RotatingLogger`。配置缺省每类 3 个文件、每份配置上限 100 MiB。
- **结算权威和恢复。** `pre_dispatch` 只在 `started` 审计确认后原子变为 `dispatch_intent`，即使轮转淘汰了 `started`，该检查点仍可证明风险窗口。有持久终态检查点就用此结局，其他情况下查已确认的同 ID `settled` 审计行。两者都没有且遗留 `pre_dispatch` 时，以 `rejected`、`executionStarted=false` 结算，保留已写的拒绝/到期等原因，否则标 `interrupted_before_dispatch`。遗留 `dispatch_intent` 则同 ID 结算 `unknown`、`executionStarted=null`、`reasonCode=dispatch_unverified`，即使退出前可能已得知后端结果。没有确认检查点和审计时，回执只能报告审计不可用，禁止伪造落盘。关停、重复恢复与查询都不能执行旧动作或创建旧作用域。
- `settle` 的 CAS 将终态检查点写为 `settled` 后才追加 `eventId=(callId,settled)`。投影、既有终态校验与检查点清除在同一排他锁下按此顺序进行，先同步终态行，再移除检查点并同步目录。写入新事件前先处理已投影但未清理的终态检查点。无法确认清除时阻止轮转覆盖其终态行。这样崩溃后重复打开存储会以同 key 幂等补记，已删除的检查点无需依赖无界去重表。查询用终态行或尚未投影的检查点去重。两处证据都不可确认时显示 `settlement_pending`，持久证据修复后只产生一个终态。TC-10/13 用独立后端计数、授权存储读数及 fresh 进程分别验证三处前置审计失败、仅终态投影失败、终态检查点和终态行均未提交。后两种失败的回执与恢复结局必须可区分：仅投影失败（检查点已提交、终态行追加失败）在线回原真实终态 + `auditStatus=degraded`，重启恢复同一终态、只补同 ID 审计事件一条；双写失败（检查点与终态行均未提交、遗留 `dispatch_intent`）在线回 `settlement_pending` 与 `observedStatus`，重启恰结算同 ID 一个 `unknown`（`executionStarted=null`、`reasonCode=dispatch_unverified`），重复恢复与重放新增终态、执行及授权均为 0。进程内已知结果分别通过正式终态或暂定回执的 `observedStatus` 可见。短写、同步及轮转边界同样注入故障，以盘上可读证据核对回执。
- 受管结果使用 `<stateDir>/tmp/tool-results/` 下的不透明 ID、私有索引与 0600 文件，迁移 `spillResult` 的调用点加入托管写入/预览模式。`Artifact {id,callId,scopeRef,authorizationRef,createdAt,expiresAt,bytes,sha256,formatVersion}`，内部文件名由宿主计算；返回签名 `artifactId` 携带范围摘要与到期时间，避免保留无界墓碑。`status` 的审计记录只引用 ID，缺失索引按不可用处理。保持 64 MiB 总额（含预留与暂存），默认 3 天 TTL。按已有清理周期与访问时惰性淘汰过期产物，未到期产物在用时先保留，配额满时标注截断。申请额度、临时写入、权限复查和原子发布必须按所有者/文件实际尺寸处理，失败释放预留并删临时文件。写入结果文件后索引未提交留下的孤儿按启动/周期清理。禁止执行受管产物，保留旧 `<stateDir>/tmp/spillover` 的历史输出和原清理方式，旧路径原有合法工作区读规则继续生效，不凭路径签发新引用。
- 敏感目录、临时文件与锁沿用私有权限约定。持久检查点、互动状态变更、工作流认领与投递的原子写使用统一 `writeJsonDurable`：同目录 0600 暂存文件完整写入并同步，rename 后同步目录。现有 `writeJsonAtomic` 只有 rename。新接口显式返回 `committed | failed | uncertain`，rename 前能确认未更改目标时返回 `failed`，rename 后同步失败返回 `uncertain`。在不支持目录同步的平台，须明确存储不具备该提交契约，禁止需要持久授权/认领的新副作用，并在诊断标出。普通日志与旧数据的读取沿原路径。断电时介质能否履行同步由设备签收验证。

### 5.2 交互与技能状态

`<stateDir>/tool-interactions/<scope-hash>.json` 按入口、Bot、主体独立，`{schemaVersion,tasks,todos,clarifications}`。通过同键串行、`expectedRevision` 和 §5.1 的持久原子写提交；独立进程打开同一终端 scope 时写入使用排他锁并重读 revision。每 scope 最多 32 个任务与未决记录，完成确认/超期时回收，坏记录安全报告。`/clear` 清除相应待办交互和审批，先撤销旧票据，普通 TTL 回收只释放会话资源。

`Clarification {id,taskId,ownerScope,revision,taskContext,question,choices,answer?,expiresAt,acceptedAt?,phase,initialDispatchId?,resumeDispatchId?,dispatchOwner?}`。`phase` 为 `pending | accepted | dispatching | unconfirmed | completed | cancelled`。持久 ID 的作用域独立于 SDK 会话实例，初始化时按 ownerScope 校验并在当前权限范围内读取。`dispatchOwner` 在 CAS 时记当前进程 PID 与实例 ID，启动只收敛可证已退出的原进程记录。只有真正提交模型轮前才消耗相应 dispatchId，已接受答复永不覆盖，恢复需要原主体显式输入。恢复前置条件和队列计数见 §4.6。`Todo {taskId,items,revision,ownerScope,expiresAt,completedAt?}`，未到期原 ID、项目/状态及修订在重启后原样读取，两份相同旧修订更新最多提交一次。首次成功确认读取完成清单时 CAS 删除，存储故障给明确回执并保留待确认完成态。过期两端均拒绝恢复。仅复用原会话输入/输出与状态目录，无新 ModelRuntime。

技能使用既有 `skill-versions.json` 与 `skills/`，新文件版本内容存私有 `skill-version-files/`，新元数据可选读取。运营者显式共享的技能状态涉及跨进程读写，在版本仓储写段复用现有排他文件锁模式（独立锁文件，短事务、无模型 I/O），重读后检查 revision；锁冲突报 busy，遗留锁只有确认无活写入者才能清理。旧采纳状态、legacy 全局技能和 `memory_*` 私有存储按原规则加载。归档过滤及版本激活使用同一版本记录，不双写两套活跃指针。

### 5.3 工作流状态、兼容与撤回

`scheduled-workflows.json` 为企微工作流唯一权威，保留可读的旧 `jobs[]`，新增 `schemaVersion:2`、`managedJobs[]`、`drafts[]` 和 `runs[]`。终端私有目录复用 schema 与方法，`managedJobs` 正式运行集合为空。`ManagedJob {id,owner,botId,revision,schedule,timezone,prompt,checks,scope,target,skillPin?,trialRunId,nextAt,status,approvalRef}`；草稿额外保存 `baseRevision`、试跑绑定及 `expiresAt`。`Run {id,jobId,owner,botId,revision,phase,occurrence?,retryOf?,retriedBy?,stateVersion,execution,delivery,approvalId?,startedAt,finishedAt?,resultRef?,summary?,retryable?,retryReason?}`。目标地址从宿主授权映射而来，日志仅写脱敏标识。`delivery` 持久字段为 `{state,targetRef?,authorizationRef?,sendKey?,attempt,reasonCode?,ackRef?,settledAt?}`，`state` 为 `pending | sending | delivered | failed | unconfirmed | not_sent | not_applicable`，`attempt` 为 `none | sent | unknown`。`sent` 表示已交给 transport，实际送达由 `delivered` 独立表示。执行尚未结算时 `delivery` 为 `not_applicable`，结果与初始投递计划以同一次运行快照原子更新。`pending` 已有确定结果及固定目标/授权引用，`attempt=none`，任一发送认领生成唯一 `sendKey`。`sending` 是不可重新认领的状态，之后只有投递回执可写入。查询保持原执行状态和投递状态各自可见。每任务保留最近 20 条执行已结束的记录及唯一执行在途记录；未投递的 `pending` 仅在相同运行记录仍在保留范围且结果 3 天有效期内可恢复，淘汰或状态失效均无发送。试跑索引和手动重试键至少保留至确认过期或所引用历史淘汰，正文/产物按 NFR-3 有效期处理。暂停/移除保留近期历史至 3 天，之后清理，避免已删任务的历史长期堆积。活跃任务总数和草稿数分别沿用 32 上限，每主体最多一个工作流草稿，试跑占单执行槽。

兼容及回退规则如下。

- 旧 `jobs[]` 的 entry 只以其原 Bot、owner、时序、`fetch_url` 或纯文本能力映射 `legacy` 修订，目标只为原单聊。旧数据仍在 `jobs[]` 中续跑，认领时保存更新后的 `nextAt` 和新 `runs`。管理中的暂停或替换用单次写把该记录移出 `jobs[]` 并写 `managedJobs[]`，防旧程序把暂停或更严范围下的任务再次执行。旧普通入口仍列表/试跑/启用/移除。新记录版本或授权异常时仅冻结对应 managed 项并保留原文件证据，禁止按 legacy 执行新项。
- 每次写以同一仓储快照原子保存 `nextAt`、认领、运行替换、重试和回执，成功判定用 §5.1 持久提交契约。正式 tick 及恢复投递只由服务持有写入权，终端不写企微文件。启动先将遗留 `claimed/running` 结算 `execution=unknown`，将遗留 `sending` 结算投递待核实，后者保留原执行结果；恢复失败时只开放降级查询，阻止受影响的启动/投递直至持久证据可读写。`pending` 保留给 §4.8 的首次投递候选，依原授权及当前 transport 就绪状态处理。投递事务按 `runId, stateVersion` 串行且与运行取消/撤权复核共用仓储边界，完成/失败/恢复只改变本运行的投递字段及其版本，发生键和 `nextAt` 不随投递写回。pin 在批准提交前持有候选，提交失败有针对地 unpin 候选，成功后释放旧 pin；补偿不重跑外部动作。清理使用 `(jobId,revision)` pin 身份，启动只核对已发布修订及在途所需 pin。无有效版本/授权期间不启动新事务。
- 回退前停服务并保留当前文件快照。以最新版 `jobs[]` 中仍有旧授权的任务作为旧程序的恢复输入，保留 `managedJobs` 及运行证据供升级。需要恢复新任务时再次确认修订和目标；不从旧备份覆盖较新的 `nextAt`，也不回放已认领发生。组需回退时用 `tools.groups` 切回 direct/off。既有配置优先级、`jobs.json`/`jobs.yaml`、私有状态、会话 JSONL 与旧产物组织保持可读。后续若选择升级存储或 SDK，先用旧数据夹具双向验证并记录变更身份。 [配置加载](../../../src/config/config-files.ts) · [运行配置](../../../src/config/runtime-config.ts) · [工作流](../../../src/ops/workflow-scheduler.ts)

## 6. 测试策略建议

### 生产入口及验证命令

在指定代码 worktree 的同一个实现验收 HEAD 上运行，记录实际 SDK 安装来源。新增用例固定落在本段列出的 `test/e2e.test.ts`、`test/cli.test.ts`、`test/channel/wecom.test.ts` 与 `test/ops/workflow-scheduler.test.ts`，装配断言可放 `test/assembly.test.ts`。以下 T3 命令覆盖冻结要求的起跑文件与工作流扩展。

```bash
npm run build
npm test
MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts test/ops/workflow-scheduler.test.ts
```

- **T0/T1**。目录的状态矩阵、SDK 参数和宿主 parser、审批后重查和原命令兼容，调用终态 CAS 与关闭信号，轮转与产物字节边界、坏数据，技能文件及版本所有权与 hash，澄清/Todo 并发，以及工作流时间、盘失败、撤权、重启认领与投递状态。使用受控时钟、临时目录、故障注入和实际本地夹具，断言具体计数。每类去重和竞态分别控制两种事件先后。参照独立 F-TA-D 定稿及 §1 映射。 [用例](03-test-cases.md)
- **T2**。执行 `npm run build` 和 `npm test`。基线 Node `v26.13.1`、`7dda314` 构建 PASS；`npm test` 500 项、491 pass、4 fail、5 skip。4 失败为 `test/channel/wecom.test.ts:159` 真 SDK 工作流试跑/正式推送（启用时未读到成功试跑）、`test/chat/task-workorder.test.ts:352` 持久化 10 份（第三单仍报告待批）、`test/tools/coding-sandbox.test.ts:169` R2（遮蔽入参断言）、`:231` R3（同宿主别名断言）。逐项在实现 HEAD 对账失败签名、可复现性、变更相关性、对应 AC 及处理，T3 的核心条目必跑通过。该基线用于比较，保留失败及必要归因。 [基线日志](/tmp/minipibot-brd008-baseline.Pd8V0S/output.log:816)
- **T3 企微**。在生产 `serveMain` 装配注入 `TransportLike`、受控模型输出、时钟与所需后端 I/O。启动真实 `WeComBotClient`，经 `message.text` 及 `message.file` 触发真实路由、`createBotSession`、SDK 流式调用和 tool events。捕获模型的第一请求、搜索后请求的参数及系统提示，实际执行并有后端计数。覆盖企微批准一次、撤权后旧 schema 及引用失败、取消与迟到回调、附件分析/清理、定时运行和投递。测试接缝可把 `serveMain` 中现有回调/关闭包装为生产共用可调用生命期入口，以调用者提供 config 和 transport 作为测试边界。
- **T3 终端**。`main(["chat"])` 的 `runChat` 与 `TerminalChat` 使用注入的 `ChatIo`/readline 流和 SDK 模型响应，保持构造真实 `createBotSession`，经生产输入处理 `/skill`、`/result`、澄清和退出。核对直接/发现、当前授权变化、无人审拒绝与本机操作员续办、取消和结果回读。两端都实测模型可见性、系统提示、执行、动态撤权和资源槽回收。现有仅替换 router 的测试用于单位覆盖。真实模型 API、外部连接、时钟与受控后端可替代，双方路由、SDK 装配和领域处理取生产函数。记录平台、Node/SDK 版本、命令、退出码、同一 HEAD、测试数量/通过/失败/跳过、替身边界与核心 AC 结果。 [企微测试](../../../test/channel/wecom.test.ts) · [终端测试](../../../test/cli.test.ts) · [装配测试](../../../test/assembly.test.ts) · [端到端测试](../../../test/e2e.test.ts)

### NFR 量化与证据

| NFR | 设计上限及验证 |
|---|---|
| NFR-1 | 默认启动和普通聊天新增 `ModelRuntime=0`、常驻子进程=0、未启用 browser/desktop/MCP/远端连接=0。计 hook 构造/连接尝试数；Pi 4 兼顾 2 GB 设计和 1 GB 默认路径，设备上同机基线对比 SDK import、十轮后及峰值 RSS、SD 写入、关闭后残留进程数，记录硬件/Node/工具组和模型，350/450 MiB 仍为现有部署建议，设备验收阈值实测后签收。 |
| NFR-2 | 稳定工具 ID 每轮默认 20 次，第 21 次启动数为 0，下一轮重置；聊天缺省 120s、编码 600s、审批 5min，既有更紧限制继续。试验将 TTL/预算调低，直接与间接混合达限，取消/超时后终态=1、在途槽=0。 |
| NFR-3 | 每类日志缺省 3 份、单份上限 100 MiB；溢出默认 100000 字符、8 KiB 页、64 MiB 总额、3 天有效期。测试阈值 −1、等于和 +1、UTF-8 多字节、过期、并发预留、清理，以及强制审计三处写失败的零执行和终态恢复。合成秘密在业务日志、审计及回执原值命中数=0。 |
| NFR-4 | 工作流限 32，草稿 30min、输入上限 2000 字符、间隔 1min～366d，单槽，最近 20 条历史按记录配额。试 33 个、并行触发、补跑 `299999ms`/`300000ms`、已消费 ID、澄清 15min、Todo 24h 与完成首次查询清理。 |
| NFR-5 | Node ≥22.19、可擦除 TypeScript、私有状态目录；验证旧 jobs.json/YAML、旧工作流、会话 JSONL、旧 spillover 和批准规则。缺新授权时新动作执行=0。旧规则、配置来源与权限不扩大。 |
| NFR-6 | 同一 HEAD 的构建、T2、两条真实 SDK 离线生产链 T3，核心 AC 无跳过签收。独立环境签收按 §9，失败和替身范围见执行报告。 |

## 7. 备选方案与取舍

以下为 F-AA 提交 GATE2 的等价决策记录。D1～D5 的产品口径沿冻结需求，实施决策随 GATE2 核验。

| 决定 | 推荐、备选及证据 | 成本、验证与撤回 |
|---|---|---|
| A1 披露 · R01、AC-1、BR-001/002 | 推荐包裹 SDK 工厂的受限发现、宿主目录和最终执行守卫。备选为宿主自写搜索/参数 API，仍用 `setActiveToolsByName` 激活，便于自定义格式但需维护检索逻辑。SDK 1.7.0 包内工厂探针已核验所需方法。 | 小范围 SDK 版本耦合，T3 用真正 provider 请求核验。可把授权组切回 direct，升级 SDK 复跑探针及双入口。 |
| A2 执行 · R02、AC-2/3/4、BR-002/003/005 | 推荐同一宿主动作入口叠加既有分类、审批和后端适配器，按稳定 ID 验参复查。备选为各入口独立封装审批、靠契约测试对齐，改动局部但热撤权与确认行为容易漂移。 | 需要梳理旧审批回调和脚本/编码链。审批兼容按 pendingKind 双轨（§4.2，老路径基线行为不变）。先迁移宿主与 SDK 的同一受控动作，跑拒绝/超时/换参和审计对账后再接委派路径。降级可停用新组，旧行为有兼容门禁。 |
| A3 状态/产物 · AC-3/5～9、NFR-2～5 | 推荐有界私有文件、原子更新的工作流快照及轮转审计，复用现有 JSON、spillover 和日志。备选 SQLite 事务集中管理，用长历史查询换来新文件格式、迁移和跨 Node 版本验证成本。 | 文件 CAS 和清理有实现成本，供 A 的 32 项及每项 20 条运行历史。验证卡在磁盘失败、并发和重启，回退只保留旧授权的有效配置。该模型允许未来用同仓储契约改底层。 |
| A4 本机与调度 · R09/R11、AC-5～9、UC-005 | 推荐接通现有 `SkillEvolution` 与 `WorkflowScheduler`，保留间隔 job 独立语义，在同一调度器补修订、运行记录与回执。备选把两种调度迁到统一引擎，能共用管理界面但旧 job 重启节奏、工具/目标和授权含义需要额外迁移。 | 新仓储可读旧工作流，两个原入口均按真实运行验证。旧 job 继续原调度。可撤回新管理工具及暂停新计划，保留旧 job/工作流和回执证据。 |

GATE2 返工选择保留在 A2～A4。审批按 SA 定向核实裁决采用 pendingKind 双轨：老路径卡（command/script/mount/task）裸命令照基线结算，保住冻结 FR-2/4、AC-2/4 的既有单卡确认/取消行为；受管卡要求显式 ID，显式 ID 对两类卡通用（卡内嵌一次性审批 ID）。备选的全量显式 ID 会改变单张有效卡的既有确认/取消行为（第 1 轮复审 QA-1 驳回点）；纯裸输入方案虽能保留旧裸输入，但现有文本事件和审批接线没有可验证的原卡片标识——SDK quote 正文与新 msgid 均非归属证据，故以宿主派发边界的 pendingKind 作归属路由，受管卡裸命令只回查询回执（0 执行、0 作用域写入、0 TTL 刷新）。审计继续使用 A3 的文件方案，独立检查点提供轮转之外的在途证据，避免从 `started` 文案或普通日志推断执行。澄清采用当前会话队列的有类型屏障，独立会话也可隔离消费，但需要额外装配及同步会话配置和任务上下文。调度只恢复未认领的首次投递，另一可行选择是在重启时把所有未认领的结果结算为未发送，会丢失原授权仍有效的正常回执。取舍理由、折衷门槛与回撤约束分别由 §4.2、§4.3、§4.6、§4.8 和 §5 给出。回撤前先停止受影响入口并保留结算记录，卡片与续轮票据在进程边界自然失效，投递认领不回放。审批双轨的回撤仅停受管出卡入口，老路径行为与原版一致。

## 8. 风险、工作量与 DA 实施顺序

| 顺序与档位 | 文件及交付边界 | 主要风险与验证 |
|---|---|---|
| 1 · M | 目录、作用域、SDK adapter，调整 `session.ts`/`assembly.ts`，补 doctor 和配置。先跑真实 1.7.0 披露接缝。 | SDK 恢复或嵌套调用沿用过期声明，先实现守卫与 scope 夹具，再对候选开放披露。AC-1。 |
| 2 · L | `tool-invocation`、审批、审计、产物、熔断和取消。迁移 chat Bash/脚本/`/fetch`/doc/pack、编码/工作单与已有宿主路径。 | 最高风险为旧回调或异步间隙绕过当前授权，以及确认重放导致双执行。首测参数/目标变化、决定/回执对账、落盘失败、迟到成功与权限矩阵。AC-2/3/4。 |
| 3 · M | 生产装配和附件隔离，接通技能版本、历史、澄清与 Todo。 | 防新会话披露归档技能及附件恢复时误认另一 Bot；技能两端同时写、历史/任务引用越权须有对照。AC-4～7。 |
| 4 · L | `WorkflowScheduler` 管理/认领/运行存储，接 `workflow-runner`、企微主动投递、终端试跑及旧命令。 | 最高影响为重启重跑和错投。优先实现原子认领、修订 CAS 与执行/发送各自终态，再开放启用/重试。AC-8/9。 |
| 5 · M | 落双入口实际装配用例，运行构建、相关用例及终验 T2/T3，提供迁移及基线对账。 | 设备和真实通道的差距单列签收，不影响独立离线用例的成败记录。 |

DA 在 F-GATE2 放行后按此顺序实现，TA 的 T3 使用实现分支 HEAD 和真实入口。变更后须继续用上批 GATE3 的实际验收提交作为下批分支基线。

## 9. 对待确认问题的处置

| 决定 / 草案 OP | 设计落定与验证责任 |
|---|---|
| D1 | 固定 Hermes `2ec6d6b36735b3d67b60c638ec1df351bb88a774`、MiniPiBot `7dda314`、SDK `1.7.0`。后续升级以清单差异与真实入口重验证为准。 |
| D2、D3 | A 用企微 fake transport、真实终端、本机和受控后端，现有 Docker/外部编码维持路由和失败；桌面、非企微原生与重型后端逐适配器签收。 |
| D4 | 本地来源/数据和既有公开读取覆盖离线必签项，新增提供方及额度由对应批次依可用账户选定。 |
| D5 | 企微沿用原单聊审批和确认，终端由操作者显式宿主输入续办，工作流推送绑定原单聊或既有运营目标。后续 OAuth、平台权限和媒体回执由提供方和对应动作验证。 |
| OP-01/02/03 | §4.1–4.3 定义诊断、SDK 披露、热生效与冲突、审批与终态、UTF-8 分页与审计命令。 |
| OP-04/05 | §4.5–4.8 与 §5 定义本地技能、历史/交互、调度动作、试跑和修订、重试及回执状态。 |
| OP-06/07 | §4.4 固定显式扩展边界和 `claude_code` 零披露，§1 对账场景、别名、适配器与后续批次。 |
| RQ-01 · TC-23/24 | 有效且未到期的待答澄清与未完成 Todo 在重启后按原 ID 恢复，复查同一主体。同一有效答复只接受一次，只有指定轮消费。已接受且续轮未确认时能用 `/clarify status <id>` 查询，以 `/clarify resume <id>` 显式续办一次。启动不派发，旧动作重放为 0。用例按 §4.6/5.2 的状态及计数核验。 |
| RQ-02 · TC-29 | 按 §4.8，仅实际退出且获宿主证据确认无变更/消息提交的确定失败可申请重试。已知部分副作用保留确定失败回执、`retryable=false`，无充分证据时同样拒绝，确认或重复请求的新增运行、执行及发送均为 0。已证明安全时仅创建一笔关联运行。未知执行、投递失败与未确认各自可查，原认领和下次计划保留。 |
| Q-1 | 真实企微环境独立签收连接/重连、平台消息与 Markdown 送达。离线使用 fake transport 保持实际应用路由。 |
| Q-2 | 外部账户、外部动作、购买与后续提供方按具体授权及真实回执分别验收。A 仅使用获授权的普通应用操作、临时文件和受控实例。 |
| Q-3 | 部署、真实 Docker/Bwrap 和 Pi 4 资源由对应环境签收。现轮给出本机离线证据路径，Pi 4 以实测量定门槛。 |

A 的本地实现无待决业务语义。GATE2 对照独立 TA 定稿和本文的 FR/AC/NFR/OP/RQ 映射。独立 API、ADR、图谱与原生准入工件可由采用原生布局的后续工序按契约抽取，本次接口、决策和追溯均收录在本文。 [需求 §7](01-requirements.md#7-实施决定与待签收项) · [需求评审](01-requirements-review.md) · [RQ 裁决](02-architecture-review.md#3-ta-问题裁决与最终判据)
