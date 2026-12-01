# BRD-005 长任务工作单：宿主编排、一次审批、阶段汇报（Task Work Order）

| | |
|---|---|
| 状态 | 已实现（2026-12-02，R1–R6 全部落地；单测 15 例 + e2e 装配级 2 例） |
| 日期 | 2026-12-02 |
| 范围 | 新增 `src/chat/task-workorder.ts`（工作单解析/持久化/编排器）、`src/chat/commands.ts`（/task 命令 + /status Tasks 行）、`src/chat/approval.ts`（task kind：executeTask/自定义卡片/一次性作用域）、`src/chat/router.ts`（taskStatus 注入）、`src/ops/serve.ts`（编排循环接线 + /stop 联动 + 关停收尾）、`src/chat/assembly.ts`（createCodingBashGate 抽出共享） |
| 需求一句话 | 大型多阶段任务（如 ease-code-review 全项目评审）由**宿主侧编排器**驱动：一次工作单审批（含目标目录挂载）→ 宿主逐阶段调度编码子会话 → 每阶段边界向用户推送汇报 → 产物按 skill 要求写入目标项目 docs/——把「人当调度器」换成「宿主当调度器」，人只做审批与验收 |
| 参照 | Hermes Agent 的 plan-execute 循环；MiniPiBot 自有先例：企微定时工作流（宿主解析草稿→持久化→定时执行→推送结果）与本仓库 workflow-runner 的 notify 通道 |

## 1. 背景与复盘结论（为什么需要工作单）

BRD-003/004 落地后的真实 code-review 任务复盤（2026-12-02）暴露：审批解决的是**准入**，没人解决**续航**。四个机制把大任务切成片段，用户被迫反复「继续」：

| 机制 | 现状 | 后果 |
|---|---|---|
| 轮预算 | 主会话 120s / 编码 600s | 全项目评审远超单轮预算，超时 abort 交半成品 |
| 工具熔断 | 每轮每工具 20 次（`MINIPIBOT_TOOL_CALL_LIMIT`） | 评审读几十个文件，`read`/`grep` 第 21 次被熔断强制收尾 |
| 委派形态 | 一次委派=一个任务=一个 inMemory 子会话（文件即状态） | 多阶段任务每阶段重新委派，阶段间靠文件传递 |
| 轮生命周期 | 一条消息=一轮，模型停手即收尾 | 无宿主驱动继续——「继续」是用户在给架构打补丁 |

流程确定性同理：方案一已把 SKILL.md 正文**注入**委派提示（不再依赖模型自觉检索），但「按步骤执行」仍是模型自由裁量——只有**宿主代码**做编排，流程才有确定性保证。

## 2. 现状复盘（已实现，勿重复建设）

| 能力 | 现状 | 代码位置 |
|---|---|---|
| skill 正文注入 | 任务引用已安装 skill → 宿主读 SKILL.md 剥 frontmatter 注入委派提示（上限 3 个/正文 8KB） | `src/chat/coding-agent.ts`（skillWorkflowPrompt） |
| 子会话技能挂载 | `loadSkills: true` + pi-coding 对 `<stateDir>/skills` 只读放行（read/access 可达、write 拒绝，e2e 双面钉死） | `tools/pi-coding.ts`、`src/chat/coding-agent.ts` |
| 外部目录挂载 | `request_workspace_mount` + 审批卡三级作用域（once/session/always），rw 挂载 `/ext/<alias>` | BRD-004（`tools/coding-sandbox.ts`） |
| 宿主推送通道 | `pushMarkdown`（审批卡直推、工作流结果推送、反思推送均复用） | `src/channel/wecom.ts` |
| 宿主编排先例 | 企微定时工作流：宿主解析草稿 → 持久化 → 定时执行 → 推送结果 | `src/ops/workflow-runner.ts`、`src/ops/workflow-scheduler.ts` |
| 门禁与降噪 | 敏感/硬拒→reviewer（判决缓存）→审批卡；只读免审清单 | `tools/coding-exec.ts`、`tools/exec-reviewer.ts` |
| 委派互斥 | workspace.run 锁（同 workspace 任务串行） | `src/infra/workspaces.ts` |

## 3. 缺口分析

**G1：无跨轮编排。** 没有任何机制在轮结束后自主续跑——续跑需要宿主在阶段边界重新驱动，而这个驱动点不存在。
**G2：无工作单级审批。** 一次任务要多次出卡（挂载卡 + 各阶段命令审批），审批碎片化；工作单语义（「批准这个计划」）没有承载物。
**G3：编码任务无阶段汇报。** 委派结果一次性返回；阶段边界（每模块评审完成、报告写出）没有推送点。
**G4：产物落点不受控。** 评审报告写哪里由模型即兴决定；skill 要求写入目标项目 `docs/` 时，需要挂载 + 明确指令的组合被工作流引导（方案一注入正文后模型**可能**做到，但编排器可以**保证**做到）。

## 4. 需求澄清

### 4.1 信任模型

- **编排器是宿主代码，不是模型自治**：阶段清单由宿主从 SKILL.md 解析（或用户显式给出），模型只在每个阶段内执行——「严格按 ease skill 走流程」由代码保证，这是与方案一的本质区别；
- **一次审批 = 工作单卡**：批准的对象是「计划」（阶段清单 + 目标目录 rw 挂载 + 预算），不是「全权委托」——阶段内的每条命令仍过门禁链（敏感/硬拒/只读免审/reviewer 缓存照旧），挂载授权复用 BRD-004 三级作用域；
- **人随时可介入**：`/stop` 中止工作单（同轮中止语义）；阶段汇报即检查点，用户可随时插话调整（工作单状态持久化，插话不影响已批准计划）；
- **非目标**：不做模型自主生成多步计划再自我执行（那是 agent 自治，成本与失控面不可接受）；不做并行多工作单（单 chatKey 串行）；不改变轮预算模型（工作单阶段内仍受 600s 委派预算约束）。

### 4.2 目标

`/task run --skill ease-code-review --target ~/opensource/a` → 一张工作单卡 → 批准后 bot 自主完成全部阶段 → 每阶段推送汇报 → 评审报告落在 `~/opensource/a/docs/`。全程用户操作：**一次批准 + 最终验收**。

## 5. 需求条目

### R1 工作单解析与审批（P0）

**需求**：`/task run --skill <name> --target <dir>`：宿主读取 `<stateDir>/skills/<name>/SKILL.md`，按**结构化步骤约定**解析阶段清单（skill 作者以 `## Steps` 节 + `- [ ]` 复选框列表声明步骤，每行一句阶段指令；无该节则整份正文为单阶段）。宿主构造**工作单卡**：阶段清单（编号+指令摘要）+ 目标目录（rw 挂载预览，`request_workspace_mount` 同款校验）+ 预算（阶段数×委派超时）。一次 `/approve` 批准整单；`/deny` 取消。目标挂载授权随工作单批准自动生效（session 作用域，工作单生命周期内有效）。

**验收**：e2e——/task run 出工作单卡（含阶段清单与目标目录）→ /approve → 目标目录进入沙箱授权表、编排器开始执行；/deny 无编排。

### R2 宿主编排执行器（P0）

**需求**：批准后宿主逐阶段执行：每阶段 = 一次 `runPiCodingAgent` 委派（阶段指令 + skill 正文注入 + 上阶段产物摘要），workspace.run 锁内跑完即 dispose；阶段间状态经工作区/目标目录文件传递（文件即状态不变）。任一阶段委派超时/空回复 → 可配置策略（默认终止并汇报已完成的阶段与产物）。

**验收**：三阶段 fake-skill 工作单全链路——每阶段 stub 委派被调用且收到阶段指令+上阶段产物摘要；全部完成后最终汇报含各阶段产物。

### R3 阶段汇报与中止（P0）

**需求**：每阶段边界 `pushMarkdown`：`⏳ 阶段 2/5「逐模块评审」完成，产物：…，下一步：…`；开始与最终汇报同理。编排中用户发 `/stop` → 当前阶段委派 abort、工作单标记 cancelled、推送中止汇报。阶段汇报同时 `router.note` 回注主会话（模型上下文与用户同步知情）。

**验收**：e2e——fake 推送捕获每阶段汇报；/stop 后当前阶段 abort、无后续阶段、有中止汇报。

### R4 工作单持久化与恢复（P1）

**需求**：`<stateDir>/tasks/<chatKey>-<seq>.json` 持久化工作单（阶段清单/状态/产物摘要/时间戳，原子写惯例）；服务重启后 `/task resume` 从最近未完成工作单继续（已完成阶段不重跑）。上限：每 chatKey 同时 1 个活动工作单、磁盘保留最近 10 份。

**验收**：e2e——中断后 resume 从第 N 阶段继续；/task 列表显示状态。

### R5 预算与限额（P1）

**需求**：工作单总预算 = 阶段数 × `MINIPIBOT_CODING_TIMEOUT_MS`（工作单卡展示）；超总预算终止并汇报。单 chatKey 活动工作单数 1（重叠请求拒绝并提示 /task status）。阶段内委派照常受 workspace 锁互斥（与其他编码请求冲突时报忙并暂停编排，等锁释放续跑）。

**验收**：预算耗尽终止有汇报；重叠 /task run 被拒。

### R6 可观测（P2）

**需求**：`/task status`（当前工作单阶段/状态/已耗预算）；编排事件审计日志（workorder 开始/阶段完成/终止，含阶段耗时）。/status 增加 Tasks 行（活动工作单数）。

**验收**：/task status 与 /status 行正确；日志留痕可复盘。

## 6. 决策点（评审定夺）

| | 问题 | 选项与推荐 |
|---|---|---|
| D1 | 阶段清单来源 | **推荐 SKILL.md 结构化约定（`## Steps` + 复选框）**：宿主确定性解析，skill 作者可控；备选 LLM 预解析（不可靠、多一次调用） |
| D2 | 执行粒度 | **推荐每阶段一次委派**（阶段间文件传递、单阶段失败不影响已完成产物）vs 单长委派+checkpoint（600s 内跑不完大任务） |
| D3 | 阶段内命令审批 | **推荐保持现状门禁链**（只读免审 + reviewer 缓存已把噪声压到最低；工作单批准≠命令豁免——审批防意外、沙箱防盲批的分层不破坏）vs 工作单卡豁免全部命令审批（一次盲批面过大，否决） |

## 7. 已知边界与不做的事

- 工作单只在 **privileged 会话 + 审批模式**可用（复用编码执行面同款门禁）；
- 阶段指令是自然语言，阶段产物质量仍取决于模型——编排器保证**流程确定性**（步骤必走、产物必报），不保证单阶段智能；
- 企微推送 20KB 分帧限制对阶段汇报足够（每阶段摘要 < 2KB）；
- 服务重启时进行中的阶段丢失（委派是进程内会话）——resume 从未完成阶段重跑，幂等性由 skill 步骤自查（写文件前先读现状）；
- 与 /update、定时任务互不相干（工作单是聊天侧交互任务）；
- 优先级依据：R1–R3 是「一次审批+自主完成+阶段汇报」最小闭环；R4/R5 是可靠性；R6 是运维打磨。

## 8. 术语

| 术语 | 含义 |
|---|---|
| 工作单（work order） | 一次 /task run 的承载物：阶段清单+目标挂载+预算+状态，持久化于 `<stateDir>/tasks/` |
| 阶段（phase） | SKILL.md `## Steps` 中的一条复选框步骤 = 一次 pi_code_agent 委派 |
| 工作单卡 | 工作单审批卡：阶段清单+目标目录+预算，一次 /approve 批准整单 |
| 阶段汇报 | 每阶段边界推送给用户的 Markdown 摘要（产物+下一步），并经 router.note 回注模型 |

## 9. 实现补录（2026-12-02，评审后落地差异）

- **审批复用 ApprovalGate 的 task kind**（而非另建 pending 队列）：工作单卡生命周期（TTL/直推/覆盖/结局回注）与命令/脚本/挂载卡单点一致；`request()` 新增 `opts.card` 自定义卡片主体（宿主构造工作单卡，门追加 TTL 尾注）。**一次性语义**：`/approve session|always` 对工作单返回解释且保留 pending（计划批准无作用域概念）；`scopeGranted` 对 task 恒 false。
- **/deny/超时/替换联动**：`ApprovalGate.onOutcome → workOrders.handleApprovalOutcome`——未批准的工作单直接转 cancelled（终态，不可 resume），治「deny 后工作单还挂着」。
- **目标挂载按阶段续期**：session 作用域 30min TTL，编排器每阶段开始前 `authority.grant(target, "rw", { scope: "session" })` 续期——工作单结束自然过期，不写 sandbox-grants.json（无持久残留）。
- **阶段委派门禁链**：`createCodingBashGate`（assembly 抽出共享）按工作单 chatKey/owner 构造——阶段内命令审批卡路由到发起人会话，与主会话同款链（敏感/硬拒 → reviewer 缓存 → 审批卡）。
- **锁忙暂停**：阶段委派撞 workspace 锁 → 5s × 24 重试（约 2 分钟）→ 仍忙转 `paused`（推送说明 + `/task resume` 继续）；不阻塞也不丢弃。
- **/task cancel**（补录命令）：取消未完成工作单（含中止在途编排）——防卡死单永久占据「单 chatKey 一个活动工作单」配额。
- **已知边界**：阶段产物落目标目录经 bash（沙箱内 /ext/<别名> 或宿主路径）——文件工具仍限工作区（pi-coding 边界不变）；工作单卡与阶段汇报走 pushMarkdown 直推，单帧 20KB 内截断。
- **测试**：`test/chat/task-workorder.test.ts` 15 例（解析/卡/批准/编排/失败/预算/重叠/锁忙/resume/限额/关停/可观测）；`test/e2e.test.ts` 2 例（真 skill Steps 解析 + 真 ApprovalGate 批准 + 目标目录进授权表 + 三阶段编排推送；/stop 中止）。
