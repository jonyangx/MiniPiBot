---
name: ease-cli
description: Ease 平台命令行工具 ease-cli（0.9.2）：OmniSight 项目需求/会话查询（task/session/project/dpms）、Lynes 本机会话（chat 族）、平台仓库查询（repo）、Gitee Issue 派发（issue）。当用户提到 ease-cli、EaseFlow/OmniSight 任务、Lynes 平台协同、查询项目需求或任务进度、创建任务、派发 Gitee Issue 时使用。命令面摘自 ease-cli agent-context（0.9.2）；聊天内只读查询经固化入口 run_adopted_skill（scripts/cli.py）免审批直达，变更类走 bash 审批链；权威契约以 agent-context 与各命令 --help 为准。
---

# ease-cli（Ease 平台 CLI 0.9.2）

Ease 平台命令行工具：OmniSight 项目需求（task）查询与创建/派工、会话（session/project）查询、DPMS 编号查会话、Lynes 本机会话（chat 族）、平台仓库查询（repo）、Gitee Issue（issue）。**0.9.2 相对 0.2.2 是命令面重构**（0.9.2 新增：task watch 有界等待/task tree 委派组树/session messages --since 差量游标）：`team list` 废除（改 `project list/members`）、task/session 查询统一 `--session-id` 传参、`--wait` 内置轮询废除、`task pause/resume/terminate` 缺陷已修复（改 pause/resume/cancel/retry，`--task-id` 显式传参）。

## 连接模型（勿混用）

- **平台域（task/session/project/repo/issue/status/whoami/dpms）→「服务端」**：解析顺序 env `EASE_SERVER` → `~/.ease/config.json` → 默认 `http://127.0.0.1:13521`；登录态/配置目录 = `EASE_DIR || $HOME/.ease`，**聊天内单源 `<stateDir>/.ease`**（bash 卡 $HOME 已钉状态目录、固化入口注入 EASE_DIR 同处，见已知边界）。连接本机无需 API Key；**task/session/project 查询需登录态**——未登录报「尚未登录：请先执行 ease-cli /login」。登录是一次性凭据动作：聊天内让管理员走 bash 审批卡执行 `ease-cli /login`（serve 扫码，登录态持久），登录一次后查询免审批直达。
- **chat 族 → Lynes 桌面 harness 网关**：自动发现读 `~/.config/ease-lynes{,-dev}/harness/ease-cli.json|omnisight-cli.json`；发现文件缺失报「未发现 Lynes」。连接检查用 `ease-cli chat status`（固化入口 `chat-status` 直达）。
- 全局选项：`-V, --version`；`-o, --output table|json`（部分命令）；`-h, --help`。

## 操作纪律

1. **调用命令前先跑 `status`**（就绪探针）：healthy 才继续；recovering 等待后重试；unreachable 先检查服务端是否启动（默认 13521）。
2. **列表只取三要素（用户定则）**：固化入口 `task-list` 默认只输出「序号 | 标题 | 状态」行——**不要在聊天里贴全量 JSON 或逐条详情**；要详情用 `task-detail <序号>` / `session-get <序号>` **另查**（用户显式要详情再发一次，不随列表附送）。
3. **先查后答**：回答任何任务状态前先查（task-list/task-detail/session-get），勿凭会话记忆作答。
4. **建任务/派工 = `task create`**（自然语言 `--content`，`--project` 限定项目；`--repo` 已废除）——变更类，聊天内走审批卡；`--dry-run` 只预览。**派工句式（2026-12-29 实测）**：EASE 连接器只转交远程任务——要真正派工，content 用「请提交远程任务到 easeflow：<任务描述>」句式；闲聊式 content 只开对话不产生任务行（连接器会回复「仅转交远程任务」）。回执里的「派发 <短id>」是派发 id **不是** watch 引用——任务引用以 task-list 序号列（A:短引用）为准。
5. **权威来源是 CLI 自身**：本文档摘自 0.9.0 的 `agent-context`，可能滞后——未收录的命令/flag 先 `ease-cli <命令> --help` 探查；机器可读全量契约 `ease-cli agent-context`。
6. **审批链「未登录」处置**：登录态单源 `<stateDir>/.ease`——bash 卡的 `$HOME` 已被宿主钉在 bot 状态目录（ease-cli 落 `$HOME/.ease` 恰为该单源），固化入口 cli.py 注入 `EASE_DIR` 指向同处。**不要 `export HOME`**（会指回真实 `~/.ease` 的旧会话存储，与单源互踢——2026-12-29 两次 /login 互踢实发）。卡片序：`ease-cli whoami` 验登录态 → 通过才执行变更命令；首次失败发生在创建前则无副作用，修正后直接重跑即可；确认真未登录才 `ease-cli /login` 发起新扫码登录（发新码，不让用户扫旧码或等旧审批卡）。

## 任务查询（固化入口，聊天内免审批）

`/skill solidify ease-cli` 固化后，聊天内**只读查询**经固定入口 `scripts/cli.py` 免审批直达——`run_adopted_skill` 把子命令与参数放 `args` 数组逐项直传（python 入口 argv 直跑，不经 shell）：

| args 形态 | 等价 ease-cli 命令（只读） |
|---|---|
| `["status"]`（或 `["status","--json"]`） | `ease-cli status`（就绪探针） |
| `["whoami"]` | `ease-cli whoami` |
| `["chat-status"]` | `ease-cli chat status`（Lynes 连接检查） |
| `["chat-agent-list","--ready-only"]` | `ease-cli chat agent list --ready-only`（Lynes 成员就绪面——派工前核验） |
| `["chat-agent-connectors"]` | `ease-cli chat agent connectors`（Lynes 连接器） |
| `["project-list","--project","<名>"]` | `ease-cli project list` |
| `["project-members","--project","<名>"]` | `ease-cli project members`（项目可用成员——team list 的 0.9.2 替代） |
| `["project-sessions","--project","<名>"]` | `ease-cli project sessions`（项目会话编号/标题） |
| `["session-list"]` | `ease-cli session list`（会话编号、项目和标题——序号来源） |
| `["session-get","<id>"]` | `ease-cli session get --session-id <id>`（详情/进度/问题卡） |
| `["session-messages","<id>","--limit","20"]` | `ease-cli session messages --session-id <id>` |
| `["task-list"]` | `ease-cli task list --json` → **默认裁剪为「序号(A:任务短引用) \| 标题 \| 状态」行**；`--full` 原始 JSON |
| `["task-detail","<任务id>"]` | `ease-cli task detail <任务id>`（A:短引/T-code/全 id；sessionId 不受理） |
| `["task-progress","<任务id>"]` | `ease-cli task progress <任务id>`（同上口径） |
| `["task-summary","--project","<名>"]` | `ease-cli task summary`（一行看全局：进行中/待答复/卡住/最近事件） |
| `["task-messages","<id>","--limit","20"]` | `ease-cli task messages --session-id <id>`（id=sessionId） |
| `["repo-find","<系统名>"]` | `ease-cli repo find --system <名>` |
| `["issue-recent","--assignee","<名>","--days","14"]` | `ease-cli issue recent …` |
| `["dpms","<编号>","--plan"]` | `ease-cli dpms <编号>`（发布计划口径） |
| `["help"]` | 固定入口用法 |

- **登录前置**：task/session/project 查询未登录时 ease-cli 报「尚未登录」——这是唯一需要先走审批的查询前置；把该报错转告用户并引导审批 `/login`，**不要**改用其它工具绕行。
- **详情查询用完整 sessionId**：`session-get`/`session-messages` 的 `<id>` 需完整 UUID（0.9.2 实测：列表短引用 `S:xxxx` 与数字序号均报「未找到可见会话」）——UUID 来源 `session-list --json` 的 `sessionId` 字段；task 族同口径按 session-id 传参。
- **盯守纪律（0.9.2 有界等待）**：盯守用 `task watch <任务id> --timeout N`——终态（含失败/blocked 落终态）exit 0＋状态行／超时 exit 3＋状态行，默认 96s；一次调用替代窗口间多次查询。**id 口径（0.9.2 实测矩阵，勿混）**：`watch`/`detail`/`progress` 吃**任务 id**（A:短引用/T-code/全 id，序号来源 task-list；sessionId 不受理）；`tree`/`messages` 吃 **sessionId**（session-list --json）。全局一行用 `task-summary`（进行中/待答复/卡住/最近事件）；差量续读用 `session messages --since <cursor>`（取响应 nextAfterSeq 下轮续读）；跨任务视角用 `task tree`（委派组树）。勿自写无界轮询（orca bounded-wait 同款）。
- **边界（刻意收窄，勿放宽）**：固化入口只派发只读查询——命令词钉死在派发表，用户参数只填值位。`task create/answer/pause/resume/cancel/retry`、`session send/answer`、`chat session send`、`chat workspace switch/mkdir`、`chat question answer`、`issue create`、`init`、`/login`/`/logout`、`choose`、`ask` 一律不可达，聊天内走 bash 审批链出卡（终端直跑不受限）。
- 二进制解析：`EASE_CLI_BIN` → PATH `ease-cli` → 回退候选（`EASE_CLI_FALLBACK` 覆盖缺省清单；死链逐个跳过）。
- **不要为这些查询手写 `run_shell_script` 包装脚本**——固化入口存在时，纯包装会被宿主自动改道回 `run_adopted_skill`。
- ease-cli 升级命令面变化后重钉：`/skill solidify ease-cli <SHA-256> --refresh`；SKILL.md/references 文档更新不触发指纹漂移（`.md` 是整包指纹排除项）。

## 命令参考（0.9.0 agent-context 全量）

### 配置与探活（只读）

| 命令 | 说明 |
|---|---|
| `status` | 本机实例就绪探针：healthy / recovering / unreachable；`--json` |
| `whoami` | 查看当前配置与连接状态 |
| `agent-context` | 机器可读命令契约（schema_version 1 + 全量命令/参数）；默认即 JSON |
| `init` | `--server <url>` 一键配置服务端地址（默认 http://127.0.0.1:13521）。**变更类** |
| `/login` `/logout` | serve 扫码登录（优先复用登录态免扫码）/ 退出并清除关联账号。**凭据类，走审批** |

### project / session（查询只读；send/answer 变更）

| 命令 | 参数与语义 |
|---|---|
| `project list` | 列出项目、目录和会话数；`--json`、`--project <名>`、`--workspace <路径>` |
| `project members` | 查看项目可用成员；同上 flags |
| `project sessions` | 查看项目会话；同上 flags |
| `session list` | 查看会话编号、项目和标题；`--json`、`--project`、`--workspace` |
| `session get <session_id>` | 会话详情、进度和问题卡；`--json`、`--session-id` |
| `session messages <session_id>` | 会话消息；`--json`、`--session-id`、`--limit` |
| `session find` | 按 DPMS 编号查历史会话（只读）；`--json`、`--project` |
| `session send` / `session answer` | 原会话补充需求 / 回答问题卡。**变更类，走审批** |
| `dpms <编号>` | 按系统需求/发布计划编号查询会话；`--plan`（发布计划口径）、`--json` |

### task（OmniSight 项目需求；list/detail/progress/messages 只读，其余变更）

| 命令 | 参数与语义 |
|---|---|
| `task list` | 查看项目需求；`--session-id`、`--project`、`--workspace`、组级 `--json` |
| `task detail <任务id>` | 查询需求详情；`--session-id`、组级 `--json`（agent-context 记 session_id——0.9.2 实测位置参数实为**任务 id**，sessionId 报未找到） |
| `task progress <任务id>` | 查询需求进度；`--session-id`（同上，实为任务 id） |
| `task messages <session_id>` | 读取指定会话的消息；`--session-id`、`--limit` |
| `task create` | 自然语言新建会话/派工：`--project`、`--content`、`--agent <id>`、`--dry-run`、`--task-id`、`--client-request-id`。**变更类** |
| `task answer` | 按问题卡回答：`--key`、`--digest`、`--session-id` 三者必填 + `--answer`。**变更类** |
| `task pause`/`resume`/`cancel`/`retry` | `--session-id`、`--task-id`、`--revision`。**变更类**（0.2.2 的 task_id 缺陷已修复） |

### chat（Lynes 本机会话；status/查询只读，send/switch/mkdir 变更）

| 族 | 命令 |
|---|---|
| `chat status` | 连接检查（harness 凭据自动发现是否就绪） |
| `chat agent list --ready-only` / `chat agent connectors` | 成员/连接器查询 |
| `chat session get` / `chat session history --limit` | 会话查询 |
| `chat tasks list --task-id` / `chat tasks get` | Lynes 任务查询（`--session-id` 只查原会话） |
| `chat workspace git --path` / `chat workspace branches --path` | 工作区 git 查询 |
| `chat session send` / `chat workspace switch`/`mkdir` / `chat question answer` | **变更类，走审批** |

### repo / issue

- `repo find --system <name>`（模糊匹配，如 omnisight）——按系统名查仓库 git 地址。
- `issue recent --assignee <名> --days <n>`（默认 7）——查询近期已派发到 EaseFlow 的 Issue。
- `issue create`（`--title` 必填；`--project <名>` 或 `--project-id <编号>` 二选一；`--desc`/`--branch`/`--issue-type`/`--work-order-no`/`--system-name`/`--system-version`/`--tag`）、`issue retry-easeflow <issue_id>`——**变更类，走审批**。

## 输出与 JSON

- 需要结构化输出时优先用命令自带 `--json`；固化入口 `task-list` 默认已裁剪为三要素行（`--full` 取原始 JSON）。
- 全局 `-o json` 并非所有命令都生效——解析失败别硬猜字段，改用 `--json` 或 `agent-context`。

## 已知边界

- 终态任务不可再 pause/resume/cancel/retry；问题卡用 answer 恢复，不要用 cancel 兜底。
- session-list 的状态列（如「进行中」）反映会话生命周期，**任务状态以 task-list/task-summary 为权威**（2026-12-29 实测两者可不一致：会话进行中而任务已 blocked/failed）。
- 双 HOME 执行面已收敛（2026-12-29 钉实并修复）：宿主 bash 卡经 hostShellEnv 拿最小 env（`HOME=<stateDir>`），python 固化入口继承 serve 进程 HOME（真实 home）——ease-cli 按 `EASE_DIR || $HOME/.ease` 找登录态，两路径曾各看一边（2026-12-29 两次 /login 互踢实发）。修复 = 固化入口注入 `EASE_DIR=<stateDir>/.ease`（setdefault，显式 env 优先），bash 卡天然落同处，单源 `<stateDir>/.ease`；`EASE_DIR` 是 ease-cli 二进制内建变量但未见于 --help/agent-context（0.9.2 反编译核实）——CLI 升级后需复核仍生效。处置见操作纪律第 6 条。
- 0.2.2 的「`--repo` 创建后无法补绑」「team list 选 group_id」流程已随 0.9.0 命令面废除——建任务现在走 `--project`。
- ease-cli 二进制随 ease-lynes 桌面应用升级（`/usr/local/bin/ease-cli` → `/opt/ease-lynes/resources/ease-cli/`）；升级后命令面可能再变，以 agent-context 为准并重跑 solidify。

## 执行通道（免审批）

本 skill 已固化（`/skill solidify`），固定脚本入口 `scripts/cli.py`。请用宿主工具 `run_adopted_skill` 执行该固定脚本，子命令与参数放 `args` 数组逐项直传（如 `{"skillName":"ease-cli","args":["子命令","--参数","值"]}`）。**不要**用 `run_shell_script` 包装执行——固化入口即可免审批直达，包装会重新触发审批卡。

<!-- minipibot-solidify:adopted-exec-channel:scripts/cli.py:python:solidified -->
