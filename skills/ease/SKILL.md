---
name: ease
description: Ease 平台命令行工具 ease-cli（schema 5 候选 / Lynes 1.1.8 实装面＋1.1.9 增量标注，EM-096 会话家族退役后命令面）：OmniSight 项目需求查询/派工（task 族）、任务旁路定位（task locate，1.1.3 起）、项目与团队枚举（project/team 族）、跨任务「待我决策」盘点（task pending）、失败自愈审计（self-heal audit，1.1.3 起）、本地资源清扫只读两步（cleanup preview/report）、平台仓库查询（repo）、Gitee Issue 派发（issue）。当用户提到 ease-cli、EaseFlow/OmniSight 任务、Ease 平台协同、查询项目需求或任务进度、创建任务、派发 Gitee Issue 时使用。聊天内只读查询经固化入口 run_adopted_skill（scripts/cli.py）免审批直达，变更类走 bash 审批链；权威契约以 agent-context 与各命令 --help 为准。
---

# ease-cli（Ease 平台 CLI，schema 5 候选 / Lynes 1.1.8 实装）

Ease 平台命令行工具：OmniSight 项目需求（task）查询与创建/派工、任务旁路定位（1.1.3 起）、项目（project）与团队（team）枚举、跨任务「待我决策」盘点、失败自愈审计（1.1.3 起）、本地资源清扫只读盘点、平台仓库查询（repo）、Gitee Issue（issue）。**EM-096-S1 会话操作家族退役**（随 Lynes 1.0.81 部署生效，2026-12-30 实装实测）：`ask`/`chat` 族/`session` 命令族/`dpms` 与根裸参数路由整体退役，收敛 task 系单入口——NL 派工＝`task create`、会话读取＝`task messages --session-id`、问题卡发现＝`task pending`、选项卡回调＝`task choose`（六参数 argv）。**1.1.2 实装校准（2026-12-30，vendored f401658）**：`team` 族回归（list/get/sessions/create）、新增 `task pending`/`task delegation`/`task terminate`/`cleanup` 三步/`task summary --full`、`/login --reuse-only` 复用桌面登录态零扫码、未登录报 `NOT_LOGGED_IN` 结构化错误（--json 错误体，exit 2）。**1.1.3 增量（a35f52a 已出包，装机后生效）**：`task locate` 旁路定位四要素（EM-111）、`self-heal audit` 自愈审计（EM-114：派工链路 SESSION_INVALID 自动重登＋同载荷幂等重放、瞬态退避重试 ≤2 次）、`task create` 正文「提交远程任务」指令句保留 fix、服务端 riskProfile 三档/授权卡/派发闸（EM-113——**CLI --risk 透传留 P1**，CLI 建任务缺省不携带＝现状语义）。

## 连接模型（勿混用）

- **平台域（task/project/team/repo/issue/status/whoami）→「服务端」**：解析顺序 env `EASE_SERVER` → `~/.ease/config.json` → 默认 `http://127.0.0.1:13521`；登录态/配置目录 = `EASE_DIR || $HOME/.ease`，**聊天内单源 `<stateDir>/.ease`**（bash 卡 $HOME 已钉状态目录、固化入口注入 EASE_DIR 同处，见已知边界）。连接本机无需 API Key；**task/project/team 查询需登录态**——未登录报 `NOT_LOGGED_IN`（exit 2，--json 错误体）「请先执行 ease-cli /login」。登录是一次性凭据动作：聊天内让管理员走 bash 审批卡执行 `ease-cli /login --reuse-only`（1.0.81 起优先复用桌面账号登录态直写单源，零扫码；失败才扫码），登录态持久，登录一次后查询免审批直达。
- **原 chat 族（Lynes harness 网关命令组）已随 EM-096 整体退役**（bin/ease.js registerChatCommand 拆除）——连接检查回落 `ease-cli status`（本机 13521 服务端就绪探针，healthy/recovering/unreachable）。
- 全局选项：`-V, --version`；`-o, --output table|json`；`-h, --help`。

## 操作纪律

1. **调用命令前先跑 `status`**（就绪探针）：healthy 才继续；recovering 等待后重试；unreachable 先检查服务端是否启动（默认 13521）。
2. **列表只取三要素（用户定则）**：固化入口 `task-list` 默认只输出「序号 | 标题 | 状态」行——**不要在聊天里贴全量 JSON 或逐条详情**；要详情用 `task-detail <序号>` **另查**（用户显式要详情再发一次，不随列表附送）。
3. **先查后答**：回答任何任务状态前先查（task-list/task-detail/task-summary），勿凭会话记忆作答。
4. **建任务/派工 = `task create`**（自然语言文字或 `--content`，`--project` 限定项目；`--dry-run` 只预览；`--session-id S --content --client-request-id U` 在原会话派工）——变更类，聊天内走审批卡。**派工句式（2026-12-29 实测）**：EASE 连接器只转交远程任务——要真正派工，content 用「请提交远程任务到 easeflow：<任务描述>」句式；闲聊式 content 只开对话不产生任务行。回执里的「派发 <短id>」是派发 id **不是** watch 引用——任务引用以 task-list 序号列（A:短引用）为准。（1.1.3 fix：正文以「请/麻烦/帮我/帮忙/不要/禁止…提交远程(只读)任务…」开头时整段保留为任务正文，不再被项目名猜测吞掉指令句——否定词同样保留。）
5. **权威来源是 CLI 自身**：本文档按 ease-omnisight develop（2026-12-31，含 EM-120/119-S1/121-S1/122-S1）校准，装机实装可能滞后——未收录的命令/flag 先 `ease-cli <命令> --help` 探查；机器可读全量契约 `ease-cli agent-context`（schema_version＋contract〔含 EM-120 起结构化字段 `messagesCommand`/`eventTyping`，EM-122 起问卡帧原料字段 `watchQuestionFields`〔options/digest，schema 5〕〕＋compatibility；契约由 commander 运行时投影，新命令装机后自动出现；**探针权威源＝contract 结构化字段，不解析 commands 命令树**——命令面迁移须 bump schema_version＋弃用窗口〔BOT.md 契约纪律〕）。
6. **审批链「未登录」处置**：登录态单源 `<stateDir>/.ease`——bash 卡的 `$HOME` 已被宿主钉在 bot 状态目录（ease-cli 落 `$HOME/.ease` 恰为该单源），固化入口 cli.py 注入 `EASE_DIR` 指向同处。**不要 `export HOME`**（会指回真实 `~/.ease` 的旧会话存储，与单源互踢——2026-12-29 两次 /login 互踢实发）。卡片序：`ease-cli whoami` 验登录态 → 通过才执行变更命令；首次失败发生在创建前则无副作用，修正后直接重跑即可；确认真未登录才 `ease-cli /login --reuse-only` 发起登录（优先复用桌面态零扫码；复用失败才出扫码）。**1.1.3 起会话失效自愈（EM-114）**：派工链路对幂等请求（`session/send`/`question/answer` 携带 `--client-request-id`）遇 `SESSION_INVALID` 自动复用 serve 登录态换发新会话＋同载荷幂等重放（同 clientRequestId，不新建会话、无双发，回执 `duplicate:true` 复用原 messageId）；瞬态抖动退避重试 ≤2 次后如实报人。`whoami`/`status` 状态命令不自动重登（诚实分因）；`NOT_LOGGED_IN`（从未登录）仍走 /login。自愈动作留痕 `self-heal-audit.jsonl`，经 `self-heal-audit` 查询。

## 任务查询（固化入口，聊天内免审批）

`/skill solidify ease` 固化后，聊天内**只读查询**经固定入口 `scripts/cli.py` 免审批直达——`run_adopted_skill` 把子命令与参数放 `args` 数组逐项直传（python 入口 argv 直跑，不经 shell）：

| args 形态 | 等价 ease-cli 命令（只读） |
|---|---|
| `["status"]`（或 `["status","--json"]`） | `ease-cli status`（就绪探针；chat status 退役后唯一连接检查） |
| `["whoami"]` | `ease-cli whoami` |
| `["project-list","--project","<名>"]` | `ease-cli project list` |
| `["project-members","--project","<名>"]` | `ease-cli project members`（项目可用成员） |
| `["project-sessions","--project","<名>"]` | `ease-cli project sessions`（项目会话编号/标题，定位 sessionId 用） |
| `["team-list"]`（或 `["team-list","--json"]`） | `ease-cli team list`（当前账号团队；`--agent <id>` 按 EASE 成员过滤） |
| `["team-get","--team-id","<编号>"]` | `ease-cli team get --team-id <编号>`（团队和成员） |
| `["team-sessions","--team-id","<编号>"]` | `ease-cli team sessions --team-id <编号>`（团队会话；`--include-archived` 含归档） |
| `["task-list"]` | `ease-cli task list --json` → **默认裁剪为「序号(A:任务短引用) \| 标题 \| 状态」行**；`--full` 原始 JSON；支持 `--page <n>`/`--pick <示例>` |
| `["task-detail","<任务id>"]` | `ease-cli task detail <任务id>`（A:短引/T-code/全 id；sessionId 不受理） |
| `["task-progress","<任务id>"]` | `ease-cli task progress <任务id>`（同上口径；人类面分阶段 ✅/⏳） |
| `["task-summary","--project","<名>"]` | `ease-cli task summary`（一行看全局：进行中/待答复/卡住/最近事件＋执行域标记；`--full` 全景） |
| `["task-pending"]`（或 `["task-pending","--json"]`） | `ease-cli task pending`（跨任务「待我决策」盘点：问题摘要＋等待时长＋作答入口，含 CLI 提交的任务，等最久的在前；`--json` 行含 key/digest 原值，答复走审批链 `task answer`，不代答不双发） |
| `["task-messages","<sessionId>","--limit","20"]` | `ease-cli task messages --session-id <sessionId>`（id=sessionId，**必填**；`--limit` 可选整数） |
| **`["task-messages","<sessionId>","--since","<cursor>","--limit","20"]`** | **`ease-cli task messages --session-id <sessionId> --since <cursor>`（差量游标）**：每条消息带单调游标 `seq`，响应 `nextAfterSeq` 作下轮 `--since`——即桥重启断点续读；原 `session messages --since` 退役后由本形态承接。`--events-only`（EM-120 schema 4 起）滤周期心跳与用户自身消息＝事件流消费面（游标语义不变）；消息行带结构化 `subtype`（stage/heartbeat）与 terminal 行 `verdict`（任务级终态标记——步骤级交付 summary 无 verdict） |
| `["task-watch-stream","--json","--timeout","96"]`（可加 `--card`） | `ease-cli task watch-stream [--json] [--card] [--cursor N] [--project <名>] [--timeout <秒>]`（EM-121-S1 SSE 长驻事件流订阅：四型帧〔阶段/终态/问卡/健康〕，`--json` 逐帧一行原样帧对象；**`--card`（须与 `--json` 连用，EM-122-S1）逐帧输出 `{type, card, cursor, questionKey?, digest?}`——card＝渲染完成可直接推送的通知卡文本**〔问卡 1000 限宽全文＋选项逐行＋`task answer` 答复回环行；信息性事件窄口径；bot 零呈现逻辑〕，问卡帧带 `options`/`digest` 结构化原料〔schema 5 additive〕；EOF exit 0＋末帧游标回显、静默超时 exit 3、无自动重连——断线以 `--cursor <末帧游标>` 续订，`--cursor 0` 全量重放、缺省当前高水位起订；**timeout 恒显式**〔缺省补 96，钳位 1..110〕固化入口绝不无界订阅；外部 bot 接入宿主桥数据面。**1.1.9 候选面，装机 1.1.8 未含**——报未知命令时如实告知需升级，勿改用其他工具旁路） |
| `["task-locate","<远端任务编号>","--domain","remote"]` | `ease-cli task locate <id> [--domain remote\|local] [--json]`（EM-111 旁路定位四要素：进展/阻塞点＋证据/停留原因/故障原因，「在等」与「为什么在等」同交付；**id 口径＝远端任务编号：`task_` 前缀 taskKey 或数字 topicId——不是 A:短引用/T-code**，task-list `--full` 的 `providerTaskId` 字段换算，入口侧串口径直接拒；Lynes 1.1.3 起） |
| `["task-diagnose","<任务id>"]`（可 `--cursor n --limit n`） | `ease-cli task diagnose <任务id>`（EM-119-S1 旁路诊断稳定入口：一条命令六段——状态投影/E7 locate 四要素/flow 事件线带游标/本地迁移线/日志检索线索/DB 痕迹位置，纯只读零写，某段不可达如实标注不编造；id 口径同 task detail/progress/watch〔A:短引/T-code/全 id〕。**1.1.9 候选面，装机 1.1.8 未含**——同上升级口径） |
| `["self-heal-audit","--limit","50"]` | `ease-cli self-heal audit [--limit N] [--json]`（EM-114 本地自愈审计留痕只读：登录自动重登/瞬态幂等重试/超限升级人工；纯本地零 RPC；Lynes 1.1.3 起） |
| `["task-tree","--session-id","<编号>"]` | `ease-cli task tree`（委派组子任务树） |
| `["task-delegation-status","<delegationId>"]` | `ease-cli task delegation status <delegationId>`（委派组状态；`--session-id` 限定） |
| `["cleanup-preview"]` / `["cleanup-report"]` | `ease-cli cleanup preview` / `cleanup report`（EM-110 只读两步：零删除副作用盘点 / 逐项影响报告；`run` 删除类不入派发表） |
| `["repo-find","<系统名>"]` | `ease-cli repo find --system <名>` |
| `["issue-recent","--assignee","<名>","--days","14"]` | `ease-cli issue recent …` |
| `["help"]` | 固定入口用法 |

- **退役命令无入口**：`chat-status`/`chat-agent-list`/`chat-agent-connectors`（chat 族）、`session-list`/`session-get`/`session-messages`（session 族）、`dpms`、`ask` 一律从派发表删除——args 传退役词时固化入口报未知命令，**不要**改传旧命令试探（1.0.81 后二进制内已无该面）。
- **dpms 编号查会话＝无 CLI 等价**：EM-096-S1 注册拆除（ask 链 NL 检索机随家族退役不迁）。需求侧改走 `task detail <DPMS T-code>`（T-code 作任务 id 透传）或平台检索（omnisight 服务端 refs 检索面不动）。
- **登录前置**：task/project/team 查询未登录时 ease-cli 报 `NOT_LOGGED_IN`——这是唯一需要先走审批的查询前置；把该报错转告用户并引导审批 `/login --reuse-only`，**不要**改用其它工具绕行。
- **id 口径（实测矩阵，勿混）**：`watch`/`detail`/`progress` 吃**任务 id**（A:短引用先归一——唯一命中放行、未命中/多义明确报错不臆断；完整 id/T-code 原样透传；sessionId 不受理）；`messages` 吃 **sessionId**（`--session-id` 必填，来源 project-sessions/team-sessions/task-list --json 的 sessionId 字段）；`tree`/`delegation` 按 `--session-id` 限定；**`locate` 吃远端任务编号**（`task_` 前缀 taskKey 或数字 topicId，task-list `--full` 的 `providerTaskId` 换算——A:短引用/T-code 不受理，1.1.3 起）。
- **盯守纪律**：盯守用 `task watch <任务id> --timeout N`——终态（含失败/blocked 落终态）exit 0＋状态行／超时 exit 3＋状态行，默认 96s；一次调用替代窗口间多次查询。事件流帧消费/桥数据面对账用 `task-watch-stream`（SSE 订阅，timeout 恒显式——见派发表行；一般盯守仍用 task-watch）。全局一行用 `task-summary`（全景加 `--full`）；差量续读用上表加粗行（事件面加 `--events-only`）；跨任务视角用 `task tree`；待答盘点用 `task-pending`；单任务全景诊断用 `task-diagnose`。勿自写无界轮询（orca bounded-wait 同款）。**三个独立通知通道，按已核实状态选用，绝不在未验证时声称「已盯守」**：①平台 IM 绑定推送——会话绑定 IM 时平台自动推受理/阶段/静默跟进/终态卡（终态即停），绑定态下勿与 `task watch` 重复盯守；②宿主桥盯守——管理员在企微发 `/ease watch <任务code或A:短引用>` 登记后桥自动推问题/阶段/终态卡并终态即停（A:＝task-list 序号列短引用，A:尾位＝任务 id 尾位，唯一命中放行），登记与桥真实状态（事件档是否武装、推送目标是否配置）用 `/ease status` 现查；③两者都未启用时，派发后必须 `task watch` 有界盯守一程或明确告知用户「当前无自动通知」。错报「宿主桥已盯守」而实际未登记/事件档未武装 = 静默丢失全部任务事件。
- **边界（刻意收窄，勿放宽）**：固化入口只派发只读查询——命令词钉死在派发表，用户参数只填值位。`task create/answer/choose/pause/resume/cancel/retry/terminate`、`task delegation cancel/digest`、`cleanup run`、`team create`、`project create`、`issue create`、`init`、`/login`/`/logout` 一律不可达，聊天内走 bash 审批链出卡（终端直跑不受限）；退役的 `ask/session/chat/dpms` 同样不可达。
- 二进制解析：`EASE_CLI_BIN` → PATH `ease-cli` → 回退候选（`EASE_CLI_FALLBACK` 覆盖缺省清单；死链逐个跳过）。
- **不要为这些查询手写 `run_shell_script` 包装脚本**——固化入口存在时，纯包装会被宿主自动改道回 `run_adopted_skill`。
- ease-cli 升级命令面变化后重钉：`/skill solidify ease <SHA-256> --refresh`；SKILL.md/references 文档更新不触发指纹漂移（`.md` 是整包指纹排除项）。本 skill 目录已更名 `ease`（原 `ease-cli`）——固化账本键与 `run_adopted_skill` 的 skillName 统一用 `ease`。

### 退役对照（旧入口 → 新入口）

| 旧入口 | 去向 |
|---|---|
| `chat-status` | 已移除（chat 族退役）；连接检查改 `["status"]` |
| `chat-agent-list --ready-only` | 已移除（chat agent 面退役，无 CLI 等价）；派工前核验改 project-members/team-list 看成员面 |
| `chat-agent-connectors` | 已移除（同上） |
| `session-list` | 已移除；任务序号来源改 `task-list`；按项目定位 sessionId 改 `project-sessions`（team 维度改 `team-sessions`） |
| `session-get <id>` | 替换为 `task-detail <任务id>`（详情/进度合并承载） |
| `session-messages <id>` | 替换为 `task-messages --session-id <sessionId>` |
| `session find`（DPMS 编号查会话） | 已移除（随 ask 链退役不迁）；改 `task detail <DPMS T-code>` 或平台检索 |
| `dpms <编号>` | 已移除；同上，无 CLI 等价 |
| `ask`（根裸参数路由） | 已移除；NL 派工改 `task create "需求描述"` |
| `choose`（根命令） | 替换为 `task choose <UUID.UUID>`（action.argv 六参数，15 分钟有效单次） |
| `issue retry-easeflow <id>` | 已移除（agent-context 0.9.2+/schema 3 均未收录） |

## 命令参考（agent-context 全量，schema 5 候选/实装 4——权威以 agent-context 实时输出为准）

### 配置与探活（只读）

| 命令 | 说明 |
|---|---|
| `status` | 本机实例就绪探针：healthy / recovering / unreachable；`--json` |
| `whoami` | 查看当前配置与连接状态 |
| `agent-context` | 机器可读命令契约（schema_version 5〔1.1.9 候选，实装 1.1.8 为 4〕 + contract 五块＋结构化能力字段 + compatibility）；默认即 JSON |
| `guide` | 离线查看 Agent 使用指南（全量 SKILL/COMMANDS，输出大，聊天内少用）；`--json` |
| `self-heal audit` | **（1.1.3 起）**本地自愈审计留痕查询（登录自动重登/瞬态幂等重试/超限升级人工）；`--limit <n>` 默认 50、`--json`。只读纯本地（读 `<EASE_DIR>/self-heal-audit.jsonl`） |
| `init` | `--server <url>` 一键配置服务端地址（默认 http://127.0.0.1:13521）。**变更类** |
| `/login` `/logout` | serve 登录（`--reuse-only` 仅复用同服务同账号不扫码）/ 退出并清除关联账号；`login`/`logout` 顶级别名同义。**凭据类，走审批** |

### project / team（查询只读；create 变更）

| 命令 | 参数与语义 |
|---|---|
| `project list` | 列出项目、目录和会话数；`--json`、`--project <名>`、`--workspace <路径>` |
| `project members` | 查看项目可用成员；同上 flags |
| `project sessions` | 查看项目会话（sessionId 定位来源）；同上 flags |
| `project create` | `--name` 必填、`--team`/`--team-id`、`--workspace`。**变更类** |
| `team list` | 当前账号团队列表（组织域）；`--agent <id>` 过滤、`--json` |
| `team get` | 查询团队和成员；`--team-id <编号>` |
| `team sessions` | 团队会话列表；`--team-id`、`--include-archived` |
| `team create` | `--name` 必填、`--project`、`--member-ids <…>`、`--execution-provider`（本人自动成为创建人，天工可 `--member-ids lead ease-tiangong`）。**变更类** |

### task（OmniSight 项目需求；list/detail/progress/messages/summary/pending/tree/watch/delegation status 只读，其余变更）

| 命令 | 参数与语义 |
|---|---|
| `task list` | 查看项目需求；`--session-id`、`--project`、`--workspace`、`--page <n>`、`--pick <选项>`、组级 `--json` |
| `task detail <id>` | 查询需求详情；A:短引（归一）/全 id/T-code；`--session-id/--project/--workspace` 限定、组级 `--json` |
| `task progress <id>` | 查询需求进度（分阶段 ✅/⏳ 人类面）；同上口径 |
| `task summary` | 一行看全局＋执行域标记；`--project`、`--workspace`、`--full` 全景（每任务阶段/最近动作/分支/完成度/等待信号） |
| `task pending` | 跨任务「待我决策」盘点（EM-109 纯投影，等最久的在前）；`--json`（key/digest 原值） |
| `task messages` | 读取指定会话消息：`--session-id <S>` **必填**、`--since <整数游标>` 增量、`--limit <n>`、`--json`（每条带 `type` 与 `seq` 游标；响应含 `cursor/hasMore/nextBeforeSeq/nextAfterSeq`）；`type=question_card` 内嵌 question（key/digest/text/options）。只读旁观：不置已读、不消费人类通道消息 |
| `task watch <id>` | 有界等待终态；`--timeout <秒>` 默认 96；exit 0 终态／exit 3 超时／130 Ctrl-C |
| `task locate <id>` | **（1.1.3 起）**旁路定位四要素：进展/阻塞点＋证据/停留原因/故障原因一次拿齐（等待证据化：pendingAskMessageId/auditEventId 证据引用原值透传，可经 task messages/事件线复核）；`--domain remote（缺省）/local`；id=远端任务编号（`task_` taskKey 或数字 topicId，task-list --json 的 providerTaskId 换算） |
| `task tree` | 委派组子任务树；`--session-id/--project/--workspace`、`--json` |
| `task delegation status\|cancel\|digest <delegationId>` | 委派组操作；`--session-id` 限定（status/digest 只读，cancel **变更类**） |
| `task create [文字...]` | NL 派发入口：`--project`、`--workspace`、`--agent`、`--content`、`--dry-run`、`--session-id`（原会话派工）、`--client-request-id`、`--task-id`、`--no-push`、`--json`。**变更类** |
| `task answer` | 按问题卡回答：`--key`、`--digest`、`--session-id` + `--answer` + `--client-request-id`。**变更类** |
| `task choose <UUID.UUID>` | 选项卡回调：needs_clarification 卡 action.argv 形态，15 分钟有效单次。**变更类** |
| `task pause`/`resume`/`cancel`/`retry` | `--task-id`、`--revision`（resume/retry 必填整数）、`--project/--workspace` 限定。**变更类**（retry：EaseFlow 委派＝续做——远端断点续做未完步骤、已完成不重放；本地任务＝整步重跑） |
| `task terminate` | `--task-id A --yes`（不可逆硬终止；非交互必须 `--yes`）。**变更类**——与 cancel 分层：cancel=安全中止、terminate=不可逆 |

### cleanup / repo / issue

- `cleanup preview` → `cleanup report` → `cleanup run --yes`（EM-110 三步：只读盘点→逐项影响报告→确认后删除；删除前备份至 cleanup-backup 可恢复；现役登录态与未过期活跃资源永不清理；纯本地零 RPC）——preview/report 只读，**run 删除类走审批**。
- `repo find --system <name>`（模糊匹配）——按系统名查仓库 git 地址。
- `issue recent --assignee <名> --days <n>`（默认 7）——查询近期已派发到 EaseFlow 的 Issue。
- `issue create`（`--title` 必填；`--project <名>` 或 `--project-id <编号>` 二选一；`--desc`/`--branch`/`--issue-type`/`--work-order-no`/`--system-name`/`--system-version`/`--tag`）——**变更类，走审批**。

## 输出与 JSON

- 需要结构化输出时优先用命令自带 `--json`；固化入口 `task-list` 默认已裁剪为三要素行（`--full` 取原始 JSON）。
- 全局 `-o json` 并非所有命令都生效——解析失败别硬猜字段，改用 `--json` 或 `agent-context`。
- **机器面错误码**（--json 失败时 `{"code","layer","message",...}`）：`NOT_LOGGED_IN`（未登录，请 /login）、`SESSION_INVALID`（会话失效；1.1.3 起派工链路幂等请求自动重登＋幂等重放，超限才浮出）、`SERVICE_UNREACHABLE`（等待重试）、`PARSE_FAILED`（含 schema_version 提示）、`HTTP_REJECTED`（details.status 为状态码）、`INTERNAL`（兜底）。
- **派发回执三层口径**（送达→受理→终态）：`accepted`＝远端已受理；`message_sent`＝已送达、受理确认超时，须按原会话核对；拒发终态＝退出码 4＋`--json` 错误体 `DISPATCH_REFUSED`（`accepted:false`，含拒因），不得视为派发成功。同一 `--client-request-id` 加同一内容重试返回 `duplicate:true`（安全重试）；同键不同内容 409。

## 已知边界

- 终态任务不可再 pause/resume/cancel/retry；问题卡用 answer 恢复，不要用 cancel 兜底。
- **A: 短引用归一依赖 tasks/list（limit 500）**——列表超 500 条时短引用可能未命中，报错面要求改用完整 ID 或 `--session-id` 限定。
- 双 HOME 执行面已收敛（2026-12-29 钉实并修复）：宿主 bash 卡经 hostShellEnv 拿最小 env（`HOME=<stateDir>`），python 固化入口继承 serve 进程 HOME（真实 home）——ease-cli 按 `EASE_DIR || $HOME/.ease` 找登录态，两路径曾各看一边（2026-12-29 两次 /login 互踢实发）。修复 = 固化入口注入 `EASE_DIR=<stateDir>/.ease`（setdefault，显式 env 优先），bash 卡天然落同处，单源 `<stateDir>/.ease`；`EASE_DIR` 是 ease-cli 二进制内建变量但未见于 --help/agent-context——CLI 升级后需复核仍生效（1.0.81 已复核）。处置见操作纪律第 6 条。
- ease-cli 二进制随 ease-lynes 桌面应用升级（`/usr/local/bin/ease-cli` → `/opt/ease-lynes/resources/ease-cli/`）；升级后命令面可能再变，以 agent-context（schema_version）为准并重跑 solidify。当前实装 **1.1.8**（2026-12-31 装机，含 1.1.3 task-locate/self-heal-audit；schema 4）；**1.1.9 候选面待前滚**——`task-diagnose`（EM-119-S1）、`task-watch-stream`＋`--card` 通知卡面（EM-121-S1/EM-122-S1）、问卡帧 `options`/`digest` 结构化原料（EM-122-S1，schema 5）装机前 ease-cli 报未知命令/旗标属预期，如实告知需升级勿旁路。CLI `--version` 输出 0.9.2 是 CLI 内部版本单源（非包版本），判别包版本看 dpkg。
- **EM-113 riskProfile/授权卡/派发闸（1.1.3 服务端面）**：任务风险三档（readonly/write/publish＋预授权清单）经服务端 API 声明，声明未确认不启动（排队等待）——**CLI `--risk` 透传留 P1 未实现**，`task create` 勿臆造 risk 相关参数（缺省不携带＝现状语义零变化）。

## 待核实（以 agent-context/实测为准）

- `task messages --limit` 缺省值：缺省由服务端 session/history 定——按实际返回页宽固化参数。
- `task detail/progress` 受理 T-code（DPMS T 编号）：源码保证非 A: 前缀透传，服务端解析未直接可见——沿用 0.9.2 实测口径（吃 T-code）。

## 执行通道（免审批）

本 skill 已固化（`/skill solidify`），固定脚本入口 `scripts/cli.py`。请用宿主工具 `run_adopted_skill` 执行该固定脚本，子命令与参数放 `args` 数组逐项直传（如 `{"skillName":"ease","args":["子命令","--参数","值"]}`）。**不要**用 `run_shell_script` 包装执行——固化入口即可免审批直达，包装会重新触发审批卡。

<!-- minipibot-solidify:adopted-exec-channel:scripts/cli.py:python:solidified -->
