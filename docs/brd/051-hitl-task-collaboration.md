# BRD-051：人机协同任务处理增强（待人裁决统一收件箱 / 跨引擎同步澄清与延期 / 检查点软转向 / 动态检查点工作单）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **草案**（待筛选批准；建议按 P0 统一入口 + P1 协同深化 + P2 注意力治理分期） |
| 日期 | 2026-12-26 |
| 来源 | Owner 长期维护架构反思（2026-12-26）：在 BRD-049（机器在途任务统一监控）落地后，进一步审视「人机协同推进复杂任务（HITL）」中的裁决碎片化、跨引擎交互不对称、长任务中途纠偏僵局与通知疲劳问题 |
| 目标用户 | 管理员企微单聊 / 本机终端操作员（委派并协同跟进编码、运维、Orca 编排及多阶段复杂任务的用户） |
| 需求一句话 | 在 `/tasks` 看全「机器在跑什么」的基础上，用 `/inbox` 一眼看全「哪些事正卡在我身上等拍板」，把同步澄清与延期能力拉平到本机 `pi_code_agent` 与工作单，在不破坏单会话严格串行架构的前提下提供 `/steer` 检查点软转向与即兴分阶段工作单，并用静默窗分级治理多源主动推送。 |
| 架构边界 | 改动集中在：宿主只读聚合命令（新增 `/inbox`、`/todo` 及 `/tasks` 置顶联动）、澄清服务扩展（`src/chat/clarify.ts` 延期与 `pi_code_agent`/工作单可选接线）、检查点软转向缓冲槽（`src/chat/router.ts` / `coding-delivery.ts` / `task-workorder.ts` / `shell-task.ts`）、动态工作单入口（`src/chat/task-workorder.ts` / `assembly-privileged.ts`）、主动推送出口策略层（`src/ops/notify-policy.ts` 新薄层，P2）。**不动**：同 `chatKey` 严格串行与队列合并（不做 mid-LLM-stream 硬打断，坚守 BRD-049 §4 边界）、默认后台委派的 `WORKER_CHARTER` 禁问令（仅显式交互模式开放澄清）、群聊无工具、装配不变量、审批安全红线、不新增常驻进程 |
| 关联 | BRD-049（`/tasks` 五域监控与终态推送——本篇是其「人侧动作面」互补篇）、BRD-034（Claude `ask_user` 与 `ClarifyService`——R2 的直接底座，拾起其 §7 遗留的延期需求）、BRD-035（`WORKER_CHARTER` 单点）、BRD-005（任务工作单 `TaskWorkOrders`——R4 的底座）、BRD-008 FR-7（`task-panel.ts` 私有任务看板——R4 将其从模型孤岛接出宿主面）、BRD-036（反思 digest 主动通知草案——R5 可一并收口）、BRD-038/041（Orca `agentWait` 与 `pendingAsks`）、BRD-050（同批审批收口姐妹篇） |

---

## 1. 背景：代码层结构核实（五个协同断层）

BRD-049 补齐了「委派 → 过程心跳 → `/tasks` 统一查看 → 终态推送」的**机器执行可观测闭环**；但站在「机器协助人共同完成复杂任务」的协同视角核查现行代码（develop 分支，2026-12-26），**人侧的介入、拍板与纠偏**仍存在五处明显断层：

| # | 协同断层 | 代码层结构核实（精确锚点） | 真实摩擦后果 |
|---|---|---|---|
| H1 | **「待人裁决项」散落 6 个孤立入口，无统一行动收件箱** | `/tasks`（`src/ops/tasks-status.ts`）聚焦五域机器运行态；而需要人拍板的挂起项分散在：① `/approvals`（`ApprovalGate.pendingsOf`）② `/clarify`（`TaskInteractionStore.listPendingClarifications`）③ `/orca status`（`orca-bridge.json` 的 `pendingAsks` + 跟踪表活跃 `agentWait`）④ `/reflect`（自修 Gate-2 `kind="repair"` 审阅卡）⑤ `/memory` 待确认候选 ⑥ `/experience` 与 `/skill` 待采纳/试跑提案。且审批与澄清并存时，裸数字因防撞车守卫拒绝猜测（`src/chat/clarify.ts:186-188`）。 | 用户暂离企微回来后卡片被心跳流冲走，不知道有几件事卡在自己身上，必须在多个 slash 命令间盲查 |
| H2 | **三大执行引擎协同能力严重不对称，且澄清缺延期机制** | ① `/code claude` 有同步 `ask_user` 卡片 + `--spec` 规格流（`tools/external-coding.ts`）；Orca 有邮箱 `ask` + `agentWait` 盲区告警；**唯独原生主力 `pi_code_agent`（`src/chat/coding-agent.ts`）恒注入 `WORKER_CHARTER`「不反问发起方」（`src/chat/worker-charter.ts:14`），无同步提问通道**——遇到真业务歧义只能硬猜，猜错整轮重来。<br>② `ClarifyService`（`src/chat/clarify.ts:84`）固定 15min 超时作废，无 `/approve later` 同款延期命令（`docs/brd/034` §7 明确遗留）——用户开会/午休 20 分钟回来，规格流已按 `unconfirmed` 中止。 | 本机主力引擎无法处理需边问边做的模糊任务；15min 硬超时对移动办公过紧 |
| H3 | **长任务途中纠偏只有「干等错完」或「`/stop` 硬杀清零」两极** | `src/chat/router.ts:317-337` 同会话严格串行，在途轮（最长 600s）期间新消息进 `buffer` 等整轮 settle 后才合并提交；`src/chat/delegate-tasks.ts:30` 明文「一次性子会话不可中途注入」。发现任务方向偏离时，发 `/stop` 会触发 `AbortController` 直接销毁 `inMemory` 子会话，已读文件上下文与前序推理全部白费。 | 中途微调成本极高，Token 与时间双重浪费 |
| H4 | **工作单门槛过高（强绑预装 SKILL.md），`task_panel` 沦为无入口孤岛** | ① `src/chat/task-workorder.ts:209-237` `/task run` 强制要求 `--skill <name>` 从磁盘读已装 `SKILL.md` 的 `## Steps`——日常即兴多步任务（「帮我按模块分三步重构，每步完停一下让我核对」）用不上工作单。<br>② `src/chat/task-panel.ts` 已实现完整的 `todo→in_progress→blocked→review→done` CAS 状态机与 `due` 提醒，但 `serve-inbound.ts` / `commands.ts` **无任何宿主直答查看命令**，也未与 `ct-*` / `st-*` / Orca 终态打通。 | 现成的分阶段编排器与任务看板沉淀在代码里，日常协作却用不起来 |
| H5 | **多源主动推送无分级与静默窗治理** | 主动推送源已达近 10 类：定时任务、工作流、Orca 邮箱/10min 心跳/6h 僵尸、编码 2min 心跳、后台作业 10min 卡住告警（BRD-049 R4）、审批到期前 1min 提醒、承诺到期、经验/Skill 提案、以及待落地的反思 digest（BRD-036）。目前各自直调 `pushMarkdown` / `sendMessage`，无统一紧急度分级与免打扰时段收敛。 | 深夜低峰（04:00 复盘）或多任务并行时零散推送打扰休息，易诱发通知麻木 |

---

## 2. 需求总表

| 编号 | 主题 | 一句话概述 | 建议优先级 |
|---|---|---|---|
| R1 | 待人裁决统一收件箱（`/inbox` + `/tasks` 置顶） | 一条宿主直答命令只读聚合全部卡在人身上的审批、澄清、Orca 等待与待审提案，每行附剩余 TTL 与精确答复指令 | **P0（最高频刚需）** |
| R2 | 跨引擎同步澄清对称化与 `/clarify later` 延期 | 补齐 `/clarify later [30m]` 延期；为显式交互模式的 `pi_code_agent` 与工作单开放 `ClarifyService` 同步卡片提问 | **P0（延期）/ P1（pi 接线）** |
| R3 | 严格串行架构下的检查点软转向（`/steer`） | 不破串行与低内存模型，宿主在工具返回/验证修复回合/工作单阶段/shell 步骤四处自然检查点注入用户中途纠偏指令 | **P1（协同体验跃迁）** |
| R4 | 动态检查点工作单与 `/todo` 看板联动 | 支持免预装 skill 创建带 `[gate:human]` 暂停点的即兴分阶段工作单；增 `/todo` 宿主直答并联动执行域终态自动转 `review` | **P1（释放既有底座价值）** |
| R5 | 主动推送注意力分级与免打扰静默窗 | 区分 P0 阻塞直推与 P2 知情/提案暂存，`notify.quietHours` 内低优推送落盘合并为早间单卡简报（一并收口 BRD-036） | **P2（长期运行治理）** |

---

## 3. 需求详述

### R1 待人裁决统一收件箱（`/inbox` 宿主直答 + `/tasks` 行动置顶）（P0）

- **预期行为**：
  1. **新增 `/inbox` 宿主固定命令**（`src/ops/serve-inbound.ts` stage-0 拦截，与 `/tasks` 同级单聊管理员门禁 = `env ∪ pairings.json`；**不经 LLM、服务忙时同样秒回、零新增持久化文件**）：
     - **第一区「⚡ 阻塞等待你裁决（Action Required）」**（按剩余过期时间升序排列）：
       - `ApprovalGate` 当前会话待批项（含常规命令/脚本/计划/工作单/自修 `repair`/受管 `managed`）：展示 `#seq`、风险徽章、目标摘要、剩余秒数、**一键答复语法**（如 `/approve 2` 或 `/deny 2 <意见>`）；
       - `ClarifyService` 挂起问题：展示短 ID、问题首行、选项数、剩余分钟、**显式答复语法**（`/clarify <短ID> <序号>` 或 `/clarify later 30m`）；
       - Orca 待办（桥启用时现读 `orca-bridge.json`）：未结算 `pendingAsks`（`ask`/`escalation`）与跟踪表中 `lastAgentWait` 非空的盲区等待 worker，展示任务名与答复语法（联动 BRD-050 R1 的 `/orca reply|allow|deny <短ID>`）。
     - **第二区「📋 待审阅候选（非阻塞）」**（紧凑计数折叠，不刷屏）：
       - 记忆待确认候选数（`→ /memory`）、编码经验候选数（`→ /experience`）、Skill 草稿/待复核版本数（`→ /skill draft|review`）、待处理自修 Issue 数（`→ /reflect`）；计数为 0 的项自动省略。
     - 全部为空时明确回执 `当前没有任何待你裁决或审阅的事项`（绝不静默留白）；所有摘要统一过 `redactText` + `scrubTaskText`。
  2. **`/tasks` 顶部联动提示**：当第一区「阻塞等待裁决」总计 `N > 0` 时，`/tasks` 输出首行下方自动置顶一行醒目提示：`⚡ 当前有 N 项待你裁决阻塞任务推进（发 /inbox 查看并处理）`。
- **涉及模块**：新增 `src/ops/inbox-status.ts`（纯函数只读聚合渲染，同 `tasks-status.ts` 模式）、`src/ops/serve-inbound.ts`、`src/ops/tasks-status.ts`、`src/cli/terminal-chat.ts`（终端同享）。
- **验收标准**：
  - 同时构造 1 张待批卡 + 1 个挂起澄清 + 1 条 Orca `pendingAsk` + 2 条经验候选：忙时发送 `/inbox` 秒回两区聚合视图，每条阻塞项带精确可复制命令与时效；清空后返回空态明示；
  - e2e 装配级断言 `/inbox` 在非管理员/群聊下拒绝，在管理员单聊忙时绕过 router 队列直答。

### R2 跨引擎同步澄清对称化与 `/clarify later` 延期（P0 / P1）

- **预期行为**：
  1. **`/clarify later [时长]` 延期（P0）**：
     - 对齐 `/approve later` 契约：支持 `/clarify later [30m]`（或指定问题 `/clarify later <短ID> [30m]`；无 ID 时作用于本 `chatKey` 全部挂起问题）。
     - 单次缺省延期 30 分钟，每问题最多延期 2 次，总生命周期自创建起不超过 2 小时；延期同步更新 `TaskInteractionStore` 持久化 `expiresAt` 并重置内存 `ClarifyWaiter` 的 `setTimeout`（挂起中的引擎超时计时继续保持 `suspended`）。
     - 问题到期前 2 分钟推送一次到期提醒（同问题最多一次，提示可答复或 `/clarify later 30m`）。
  2. **`pi_code_agent` 与工作单可选同步澄清（P1）**：
     - **默认姿态零回归**：普通后台委派、定时/非交互路径、以及未开启交互澄清的常规 `pi_code_agent` 调用，**原样保留 `WORKER_CHARTER` 禁问令**（避免简单编码任务频繁停下来反问用户）。
     - **显式协同/规格模式开放**：当用户以 `/code --spec <需求>` 或 `/code --clarify <任务>`（缺省 `--engine pi` 亦生效）发起、或主会话委派复杂模糊需求显式传 `allowClarify: true` 时，编码子会话注入 `ask_user` customTool（底层直连同一 `ClarifyService.ask()` + `suspendTurnTimeouts()`），并将委派头部宪法中的「不反问发起方」切换为单点受控条款「工作区可读事实严禁提问；仅需求目标歧义或不可逆架构取舍可调 `ask_user`（每轮上限 `MINIPIBOT_CLARIFY_MAX_PER_RUN`）」。
- **涉及模块**：`src/chat/clarify.ts`、`src/chat/task-interaction.ts`、`src/chat/coding-agent.ts`、`src/chat/worker-charter.ts`、`src/chat/commands.ts`。
- **验收标准**：
  - 挂起澄清在 14 分钟时执行 `/clarify later 30m`：原 15min 定时器不触发作废，25 分钟后答复仍成功唤醒引擎继续执行；第 3 次延期或超 2h 上限被确定性拒绝并明示；
  - `/code --engine pi --clarify <模糊任务>` 子会话调用 `ask_user` 成功推卡挂起（期间 600s 编码轮超时暂停），用户答复后在同一 `inMemory` 子会话内继续完成编码；未带 `--clarify/--spec` 时子会话工具集不含 `ask_user` 且 `WORKER_CHARTER` 原文不变（既有 e2e 零回归）。

### R3 严格串行架构下的检查点软转向（`/steer`）（P1）

- **设计约束**：严格遵守 BRD-049 §4 架构定案——**不做 mid-LLM-stream 硬打断、不破坏同 `chatKey` 严格串行**，不在单进程内引入并发竞争。
- **预期行为**：
  1. **宿主直答入队 `/steer <补充/纠偏指令>`**：
     - `serve-inbound.ts` 在忙时拦截管理员单聊的 `/steer <文本>`（单条 ≤500 字，过 `redactText`；每 `chatKey` 有界 FIFO 上限 3 条，`/stop` 与 `/clear` 联动清空）。
     - 若当前 `chatKey` 无任何在途任务（router 空闲、无活跃 `codingTracker` / 工作单 / `shell_task`），直接回执 `当前无在途任务，请直接发送消息即可`（不入槽防残留污染下一轮无关对话）。
     - 若有在途任务，立即秒回 `已记录转向指令，将在当前步骤/工具边界注入执行（如需立即强停请发 /stop）`。
  2. **四处确定性宿主检查点消费（一次消费即出队，绝不重复注入）**：
     - **检查点 A（编码子会话工具边界）**：在 `pi_code_agent` 子会话工具包装层（与 `TurnToolBreaker` 同层 wrapper），当任意工具调用返回结果给模型前，若该 `chatKey` 有待消费 steer，将该条 steer 以 `【宿主通知 · 用户中途转向要求】…（请立即按此调整后续步骤）` 追加在工具返回文本尾部；
     - **检查点 B（编码交付验证/修复边界）**：`src/chat/coding-delivery.ts` 首轮委派结束进验证前、或验证失败进定向修复轮（fix-loop）的 prompt 中消费并注入；
     - **检查点 C（工作单阶段边界）**：`src/chat/task-workorder.ts` 上一 Phase 结束、下一 Phase 委派启动前消费（若指令为 `pause` / `暂停`，直接将工作单置为 `paused` 并汇报现场，等用户 `/task resume`）；
     - **检查点 D（`shell_task` 步骤边界）**：`src/chat/shell-task.ts` 步骤间切换前检查——有 steer 时安全停止后续未执行步骤（标 `partial` 并回注用户转向要求交主会话重排，不在确定性多步脚本中途盲改命令参数）。
  3. **外部引擎诚实边界**：对无法在工具层拦截内部循环的外部 CLI/ACP 引擎（或后台 Orca worker），`/steer` 明确回执「当前在途任务运行在外部引擎 `<engine>`，不支持轮内注入；可发 `/stop` 中止重派，或对 Orca 任务使用 `orca_exec` 发邮件追补」。
- **涉及模块**：新增轻量 `src/chat/steer-buffer.ts`（纯内存有界 Map）、`src/ops/serve-inbound.ts`、`src/chat/coding-agent.ts`、`src/chat/coding-delivery.ts`、`src/chat/task-workorder.ts`、`src/chat/shell-task.ts`。
- **验收标准**：
  - `pi_code_agent` 子会话第 1 次 `read` 工具执行期间用户发 `/steer 不要改 A 文件，只改 B 文件` → 第 1 次 `read` 返回结果尾部即携带该转向指令 → 模型第 2 步直接转向改 B 文件，全程同一子会话不断点、不重读；
  - 工作单 Phase 1 运行中发 `/steer pause` → Phase 1 正常收尾落盘后工作单停在 `paused` 不启动 Phase 2；
  - 空闲态发 `/steer` 不残留；`/stop` 清空未消费 steer。

### R4 动态检查点工作单（Plan-to-WorkOrder）与 `/todo` 看板联动（P1）

- **预期行为**：
  1. **即兴多步任务的动态工作单（免预装 SKILL.md）**：
     - 扩展 `TaskWorkOrders`（`src/chat/task-workorder.ts`）支持 `source: { kind: "skill", name } | { kind: "plan", goal }` 双来源（向后兼容既有 `tasks/*.json` schema）。
     - 新增受管工具或扩展 `propose_plan` 的 `mode: "workorder"`：当用户要求「分步执行、每步停下来让我确认」或阶段 ≥2 的长任务时，模型可提交有序阶段列表（≤10 阶段，每阶段可声明 `humanCheckpoint?: boolean`）生成一张**工作单审批卡**。
     - 批准后由宿主 `TaskWorkOrders` 逐阶段调度：凡标记 `humanCheckpoint: true` 的阶段完成后，宿主自动推送该阶段结论 + 工作区变更统计（`git diff --stat` 只读摘要），将工作单置为 `paused` 并提示 `回复 /task resume 继续下一阶段，或发修正说明`——把「人当全程盯盘侠」升级为「人在关键里程碑验印」。
  2. **`/todo` 宿主直答与执行终态自动推进 `review`**：
     - 新增 `/todo`（`list|done <id>|cancel <id>`）宿主直答命令，将 `src/chat/task-panel.ts` 私有看板直接暴露给管理员查看与快捷销项；`/tasks` 概览底部附一行看板摘要（仅当存在 `in_progress / blocked / review` 或 24h 内 `due` 条目时展示，空看板零噪音）。
     - `PanelTask` 新增可选 `linkedExec?: { domain: "coding" | "shell" | "orca"; refId: string }`：模型委派长任务登记面板卡片时可关联 `ct-*` / `st-*` / `dispatchId`；当宿主 `TaskNotify`（BRD-049 R2 单写点）捕获对应任务成功终态时，自动将该面板卡片状态 CAS 推进至 `review`（失败终态推进至 `blocked` 并记 `blockReason`），形成「立项→委派→机器跑完→看板跳入待人验收」的完整闭环。
- **涉及模块**：`src/chat/task-workorder.ts`、`src/chat/workorder-report.ts`、`src/chat/assembly-privileged.ts`、`src/chat/task-panel.ts`、`src/chat/commands.ts`、`src/ops/tasks-status.ts`。
- **验收标准**：
  - 无需安装任何 skill，提交 2 阶段动态工作单（阶段 1 `humanCheckpoint: true`）→ `/approve` → 阶段 1 跑完自动推摘要并停在 `paused` → `/task resume` 跑完阶段 2 结算 `completed`；重启后仍可从 `tasks/` 断点恢复；
  - 面板任务关联 `ct-*` 后，编码任务验收通过自动将面板任务从 `in_progress` 推进为 `review`，`/todo` 可直接查看并 `/todo done <id>` 归档。

### R5 主动推送注意力分级与免打扰静默窗（P2，一并收口 BRD-036）

- **预期行为**：
  1. **推送分级契约**：新增极薄宿主策略层 `src/ops/notify-policy.ts`，将所有后台/异步主动推送分为两级：
     - **`urgent`（P0 阻塞/告警级，永不静默、即时直推）**：审批卡与到期提醒、澄清问题卡与到期提醒、Orca `ask`/`escalation`/`agentWait` 高优卡、通道/自修回滚严重故障告警；
     - **`digest`（P2 知情/提案级，受静默窗约束）**：BRD-049 R2 非紧急任务终态离线推送、Skill/经验/任务复盘每日提案（BRD-027/029/030）、承诺普通提醒、以及 **BRD-036 `lessons.md` 反思素材生成通知**。
  2. **免打扰静默窗与早间合并简报**：
     - 新增配置键 `notify.quietHours`（格式 `"HH:MM-HH:MM"`，按 `MINIPIBOT_WORKFLOW_TIMEZONE` 本地时区解析；**缺省为空串 = 关闭静默窗，行为与现状逐字节一致**）。
     - 静默窗内产生的 `digest` 级消息不直推企微，原子追加至 `<stateDir>/notify-deferred.json`（0600、有界上限 ≤32 条，超限按来源聚合并保留最新计数，防爆盘）；既有 60s sweeper 检测到离开静默窗时刻，将暂存条目按域合并渲染为**单张「🌅 免打扰期间待阅简报（共 N 项）」**一次推出并清空暂存（推送失败保留下轮重试，最多重试 3 次防死信）。
     - **顺带收口 BRD-036**：sweeper 每日检查 `<stateDir>/lessons.md` 当日 `## YYYY-MM-DD` 节首次出现（游标记入 `run-state.json` 幂等防重）时，向 `notify` 通道投递一条 `digest` 级反思就绪通知（无需 `reflect-digest.sh` 碰企微凭据或新增进程间协议，直接化解 BRD-036 §6 选型难题）。
- **涉及模块**：新增 `src/ops/notify-policy.ts`、`src/ops/serve-background.ts`、`src/config/config.ts`（`notify.quietHours` / `MINIPIBOT_NOTIFY_QUIET_HOURS`）。
- **验收标准**：
  - `notify.quietHours` 未配置时全链路推送与现状逐字节一致；
  - 配置 `"23:00-08:00"` 后，凌晨 04:00 产生的复盘提案与 `lessons.md` 更新通知入暂存队列不推企微，而凌晨 04:10 触发的 `ApprovalGate` 审批卡仍即时直推；08:00 后首拍 sweeper 合并发出 1 张简报卡且不重复推送。

---

## 4. 安全红线与关联边界（本 BRD 不动清单）

1. **串行与内存预算红线不动**：R3 `/steer` 只在宿主确定性检查点消费缓冲，绝不引入并发子会话或 mid-stream 抢占；`CLARIFY_WAIT_SLOTS`（默认 1）与 `approval.waitLimit`（默认 1）在完成树莓派三点 RSS 实测前不调大缺省值。
2. **默认委派纪律不动**：R2 仅在显式交互标志（`--clarify`/`--spec`/`allowClarify`）下向 `pi_code_agent` 注入 `ask_user`，默认委派仍严格保持 `WORKER_CHARTER`「禁问令」与既有 prompt cache 前缀稳定。
3. **跨主体零数据泄漏不动**：`/inbox`、`/todo`、`/steer` 严格绑定当前管理员 `chatKey` / `ownerScope`，绝不聚合或操作其他主体的数据；群聊恒不可用。
4. **宿主直答与推送脱敏不动**：`/inbox`、`/todo` 与 R5 合并简报卡全部走 `redactText` + `scrubTaskText` 单源擦除凭据形态与 `/tmp` 路径，绝不贴命令原文或完整输出。
5. **与姐妹篇 [BRD-050](050-approval-protocol-convergence.md) 的分工**：050 管「审批网关协议、确认/打回语法、脚本卡面与信封」；051 管「待办聚合视图、提问澄清、途中转向、分阶段工作单与推送节奏」——两篇正交互补，可独立分批实施。

---

## 5. 待决决策点（拍板汇总）

| # | 决策点 | 选项与推荐 |
|---|---|---|
| D0 | 分期范围 | **推荐三期**：一期 P0（R1 `/inbox` + R2① `/clarify later`，纯宿主低风险立竿见影）；二期 P1（R2② `pi` 同步澄清 + R3 `/steer` + R4 动态工作单与 `/todo`）；三期 P2（R5 静默窗与 BRD-036 收口） |
| D1 | R1 入口形态：独立 `/inbox` + `/tasks` 顶部提示 vs 仅 `/tasks inbox` 子命令 | **推荐双入口同源**：`/inbox` 作为高频一级短命令直达，同时 `/tasks` 在有阻塞项时首行置顶一行提醒（无阻塞项时不占行） |
| D2 | R2② `pi_code_agent` 澄清的触发门槛 | **推荐显式 opt-in**：CLI/聊天命令用 `/code --clarify` 或 `/code --spec` 显式开启；主会话模型调 `pi_code_agent` 工具增加可选参数 `allowClarify?: boolean`（缺省 `false`，promptGuidelines 约束仅在用户需求明显未定型且需边探查边问时置 `true`） |
| D3 | R3 `/steer` 遇到 `shell_task` 在途时的处置 | **推荐保守停步（`partial`）**：`shell_task` 是带确定性验收条件的结构化命令序列，中途注入自然语言无法修改后续已编码的 argv 步骤——消费到 steer 后安全停下未跑步骤并把 steer 回注主会话重新规划 |
| D4 | R4 动态工作单是否仍需一张整单审批卡 | **推荐保留整单审批卡（`kind="task"`）**：与既有 `/task run` 一致——先由用户 1 卡确认阶段划分与检查点，阶段内有副作用命令仍照常走门禁链（工作单批准 ≠ 命令豁免，BRD-005 不变量） |
| D5 | R5 收口 BRD-036 的方式 | **推荐由守护进程 sweeper 监测 `<stateDir>/lessons.md` 当日节游标直推**：复用进程内现成 WeCom 连接与 `NotificationPolicy` 静默窗，彻底免去外部 bash 脚本读取 `channels.json` 凭据（一举消除 BRD-036 §6 的凭据与双通道纠结）；批准后可将 BRD-036 状态标为「并入 BRD-051 R5」 |

---

## 6. 验收口径

- **装配级 e2e 断言（AGENTS.md 集成判断方法）**：
  - `/inbox`、`/todo`、`/steer` 命令注册与管理员单聊门禁断言；
  - `pi_code_agent` 默认调用（无 `allowClarify`）工具清单不含 `ask_user` 且 system prompt 含完整 `WORKER_CHARTER` 标志句；显式 `allowClarify: true` 时 `ask_user` 可见且同步等待挂起轮超时生效。
- **行为与边界单测**：
  - `/inbox` 六源聚合、空态明示、凭据/临时路径脱敏、忙时旁路不阻塞；
  - `/clarify later` 延期上限（≤2 次 / ≤2h）、到期前提醒去重、重启后过期清理；
  - `/steer` 四处检查点单次消费语义、空闲不残留、`/stop` 清理、外部引擎诚实回执；
  - 动态工作单 `[gate:human]` 自动 `paused` → `/task resume` 续跑及跨重启恢复；`task_panel` 关联任务终态 CAS 转 `review`；
  - `NotificationPolicy` `quietHours` 关闭态零行为变化、窗口内 `urgent` 直推 vs `digest` 暂存合并、跨午夜时间窗（如 `"23:00-08:00"`）时区边界计算。
- **全量门禁**：`npm run build`、`npm run build:strict`、`npm run lint`、`npm test` 全绿；冷启动懒加载守卫不回退。
