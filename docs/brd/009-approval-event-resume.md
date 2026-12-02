# BRD-009 宿主事件 → 模型唤醒闭环：审批结局主动续跑（event-driven resume）

| | |
|---|---|
| 状态 | **已实现（2026-12，§8 实现补录）** |
| 日期 | 2026-12-04 |
| 来源 | 一次真实使用的复盘：`/approve` 执行完成后模型停在「等待批准」心智，用户发「继续」才出结论。外部 agent 对宿主源码的全链路分析（已逐条对照代码核实） |
| 范围 | `src/chat/router.ts`（新增事件驱动续跑）、`src/chat/approval.ts`（结局分类策略 + 文案）、`src/ops/serve.ts`（接线：onOutcome → resume + 回复投递）、`src/infra/spillover.ts`（审批回执落盘复用） |
| 需求一句话 | 给宿主补上「事件驱动唤醒模型」的回路：审批执行完毕后宿主主动触发一轮续跑（resume），模型当轮给出结论/继续任务，不再等用户催；回执全文可达、文案如实、过期主动告知。 |
| 不做 | 不用 pi SDK 的 steer/followUp（既有决策：宿主层控制，见 BRD-006 §2 口径）；不唤醒 workorder 阶段汇报（宿主编排器已推进，见 D7）；不唤醒附件总结/定时任务/复盘/反思推送（纯通知，受众是用户不是模型）；不改门禁链与审批安全边界 |

## 1. 问题：链路核实（对照代码，全部属实）

外部分析的因果链在当前代码上逐条成立：

| # | 环节 | 证据 |
|---|---|---|
| 1 | 模型侧发起审批后即结束，工具结果是 `approvalAck`（「处理结果……会自动同步给你」） | `src/chat/approval.ts:98-104` |
| 2 | 用户 `/approve` 被宿主拦截**直达**，不经 `router.handle`——模型全程不被调用 | `src/ops/serve.ts:315-316`（`approvalGate?.handleText` 命中即 `return`） |
| 3 | 执行回执直接作为 `/approve` 的返回值发给用户；结局经 `onOutcome → router.note()` **只排队** | `serve.ts:93-97`、`approval.ts:231-244`（emit） |
| 4 | note 唯一消费点是 `withNotices()`，只在**下一条普通用户消息**的轮次输入前 drain——命令轮不消耗、无其他触发点 | `src/chat/router.ts:426-432`、`runOnce` 命令分支先行返回（376-420） |
| 5 | router 没有任何事件驱动唤醒方法 | `src/chat/router.ts` 全文（只有 note/drainNotes/retire/sweep） |

**结论**：「执行完 → 用户催 → 才有结论」是宿主结构的必然输出，不是模型偷懒。R1 的 note 机制（BRD-001）治的是「注入不丢」，没治「何时注入」——它是补丁，不是闭环。

**问题分解**（沿用外部分析的两分法）：

| 问题 | 责任方 | 本 BRD 对应 |
|---|---|---|
| P1 审批执行回执走 host→user 直达通道，不回流模型；宿主无事件驱动唤醒回路 | 宿主（serve/router） | R1–R3、R5（治本） |
| P2 回执注入轮模型不优先给结论（先做别的事，结论被稀释） | 模型行为（提示层可约束） | R4（提示层约束；外部 agent 自身的记忆纪律不在本仓库范围） |

## 2. 现状盘点（已实现，勿重复建设）

| 能力 | 现状 | 缺什么 |
|---|---|---|
| 结局回注（BRD-001 R1） | 四类结局经 `approvalOutcomeNote` 生成摘要，`router.note` 排队 | 只排队不触发；唤醒缺位 |
| pending 感知（R3） | `describePending` 每轮输入前注入待批摘要 | 方向相反（模型→用户），不解决用户→模型 |
| 落空解释（R6） | `/approve`//`deny` 落空带原因 | 仍是用户先说话才触发 |
| 审批卡直推（R2） | 卡片绕过模型直推通道 | 同型问题在反向：回执也绕过模型直达用户，模型失联 |
| 通知上限 | 每 key 4 条、单条 1500 字符、全局 512 key（`router.ts:64-68`） | 合理，保留 |

## 3. 缺口分析

- **G1 无唤醒回路（本 BRD 主缺口）**：宿主事件（审批结局）没有任何路径能主动拉起一轮 LLM。模型侧 `approvalAck` 承诺「处理结果会自动同步给你」（`approval.ts:102`），实际语义是「下一条用户消息到达时才注入」——**文案失实**。
- **G2 回执三级截断链，模型看不到全文**：审批执行输出经三刀——`execute` 内联截 2 万字符（`serve.ts:124`）→ `emit` 截 1200（`approval.ts:239`）→ `approvalOutcomeNote` 截 800（`approval.ts:123`）。模型最终只见 ≤800 字符，无法对长输出充分推理；且 BRD-006 R4 的 spillover **未接入审批执行路径**（serve 的 `execute` 直用 `execP` + slice，无落盘桩），chat 会话又无 `read` 工具（只有白名单 bash）——全文不可达。
- **G3 expired 静默丢失**：pending 超时由 60s sweeper 的 `approvalGate.sweep()` 静默 emit（`serve.ts:404`），用户不主动 `/approve` 撞落空文案就永远不知道审批已超时取消。`approvalOutcomeNote` 的 expired 分支写着「请先告知用户审批已超时」——但没人唤醒模型去告知。
- **G4 mount 授权后编码任务停摆**：编码子会话请求 `request_workspace_mount` → 主轮以 ack 结束 → 用户 `/approve` 授权落盘 → 结局 note 被动排队 → **模型不知道可以继续委派编码任务了**，等用户催。这是审批闭环缺口里业务代价最大的一条（整条编码链停转）。
- **G5 同型模式盘点（明确不纳入本轮）**：workorder 阶段汇报（`task-workorder.ts:630-632` notify → note）同为被动注入，但编排器是宿主驱动、逐阶段推进**不需要模型动作**，note 只为上下文认知服务——唤醒是纯成本（见 D7）。附件全文总结完成、定时任务结果、失败复盘提议、skill 反思推送均为「最终内容直推用户」，模型无后续动作，不在范围。

## 4. 需求条目

### R1 ChatRouter 事件驱动续跑：`resume(key)`（P0，治 G1）

**需求**：ChatRouter 新增宿主触发的一轮 LLM 续跑。语义约束：

1. **单点注入**：宿主先 `note(key, text)` 再 `resume(key)`；resume 轮走既有 `runOnce → withNotices` 路径，synthetic 输入是一个固定信封（「宿主事件通知到达：请基于本轮注入的系统通知直接给出结论或继续任务；若无待处理事项，简短确认即可」），通知正文仍由 `withNotices` 唯一注入——**不出现双注入**。
2. **空通知守卫**：resume 轮开始时 drain 为空（被并发的用户消息先消费）→ 不调 LLM，直接结束。用户消息与 resume 天然去重：谁先到谁消费 note，另一方空转退出。
3. **与用户轮串行**：resume 复用 slot 的 `running/buffer/queue` 既有机制——slot 忙时 resume 不出卡不入队，挂到 slot.queue 结算链之后：当前轮 + 缓冲批次全部 settle 后，若该 key 仍有未消费 note 且 slot 空闲，再跑 resume 轮（每 key 同时最多一个挂起 resume，合并语义）。slot 空闲则立即起轮。
4. **不占用户队列**：resume 是宿主轮，不受 `queueMax` 约束、不计入 `slot.pending` 的用户消息计数；但 `lastUsed` 照常刷新（TTL 一致）。
5. **轮语义等同普通轮**：走 `runTurn` + 单轮超时（coding 会话用 `codingTimeoutMs`——mount 续跑继续委派编码任务就是 coding 轮）+ tool-breaker 单轮计数重置 + `onTurnResult` 采集（失败复盘输入）+ `/stop` 可中止（`slot.abort`）。
6. **无活跃会话则跳过**：slot 不存在（TTL 已 dispose）→ 不唤醒、不冷启动重建会话（成本与「用户可能根本不在」的浪费，见 D3）；note 留在队列，被动注入保底（现状语义）。
7. **回复投递**：resume 轮的答复由宿主投递通道（serve 接线，pushMarkdown 一次性推送，见 D4）；投递失败仅记日志。
8. **审计**：resume 触发/跳过（含原因：no-slot/no-note/busy-deferred）记 `log.info`；resume 轮 settle 后同样触发 `turn_end` hooks（与普通轮口径一致）。

**验收**：单测（fake session）——resume 起轮且输入含「系统通知」信封与 note 正文；空通知不调 LLM；slot 忙时 defer 到结算后且只挂一个；slot 不存在直接跳过不建会话；`/stop` 中止 resume 轮。e2e（真会话）——真实审批执行完成后 resume 轮自动运行、答复推送通道、下一轮 LLM 输入不再重复注入同一 note。

### R2 审批结局分类唤醒策略（P0，治 G3/G4）

**需求**：`onOutcome` 按 (kind, pendingKind) 决定「note + resume」还是「仅 note」：

| 结局 | pendingKind | 策略 | 理由 |
|---|---|---|---|
| executed | command / script | **note + resume** | 执行回执到达，模型当轮给结论（成功/失败/输出要点）——主场景 |
| executed | mount | **note + resume** | 授权生效即继续编码任务（G4，resume 轮是 coding 轮） |
| executed | task | 仅 note | 工作单批准回执只是「编排启动 ack」，推进由宿主编排器负责（D7） |
| expired | 全部 | **note + resume** | 模型主动告知用户「审批超时已取消」（G3，治静默丢失） |
| denied | 全部 | 仅 note | 用户自己取消的，用户知情；唤醒一轮说「好的」是噪声 |
| superseded | 全部 | 仅 note | 旧请求被新请求替换，`describePending` 已覆盖新卡感知 |

**预算口径**：唤醒频率上界 = 管理员审批频率（人工逐次批准），天然低频；每次唤醒一轮 LLM（云 API 成本），开关与默认值见 R5。

**验收**：单测——六行策略表逐格断言（note 总是入队；resume 仅 executed(command/script/mount) 与 expired 触发）。

### R3 审批执行回执溢出落盘（P1，治 G2）

**需求**：BRD-006 R4 的 `spillResult` 接入审批执行路径——serve 的 `execute`/`executeScript` 输出超过 `MINIPIBOT_TOOL_RESULT_MAX_CHARS`（同一阈值）时落盘 `<stateDir>/tmp/spillover/approval-<UTC戳>-<hash8>.txt`（0600、纳入 tmp-cleanup，既有机制零新增）。回执链路调整：

- 用户看到的 `/approve` 直达回复：保持现状形态（内联摘要，超长截断）——用户侧已有 20K 内联，够读；
- 模型侧 `emit` 的 result：截断阈值内取原文，超阈值取「落盘路径 + 首 400 字符 + 全文行数/字节数」；`approvalOutcomeNote` 的 executed 分支把该路径写进 note，并提示「可用白名单只读命令（cat）分页查看全文」（chat 会话无 read 工具，`cat` 在 `matchesReadOnly` 内置只读清单内可达）。

**验收**：单测——10K 输出 note 含原文；200K 输出 note 含路径+预览且文件落盘、字节数一致；阈值内零写盘（不放大 SD 写）。

### R4 文案如实化 + 输出纪律（P1，治 G1 文案失实 + P2 提示层）

**需求**：

1. `approvalAck`（`approval.ts:98-104`）的「处理结果……会自动同步给你」改为与 R1 一致的如实表述：「处理结果会以系统通知注入你的会话，并在通知到达时自动唤醒你一轮——届时请**当轮直接给出执行结论**（成功/失败/输出要点），不要等待用户催促，也不要先处理无关话题」。
2. `approvalOutcomeNote` 的 executed 分支结尾追加同款输出纪律一句（防「回执注入轮先做别的事」——问题 P2 的提示层约束；note 是宿主注入的权威指令，越权无效，语义与 skillWorkflowPrompt 注入同信任模型）。
3. expired 分支追加「本轮请直接告知用户审批已超时取消」。

**验收**：单测断言新文案含唤醒与输出纪律关键词；无行为断言（纯文案）。

### R5 配置开关（P2）

**需求**：`MINIPIBOT_APPROVAL_RESUME`（默认 `1`）总开关，`0` = 全部结局退回纯被动 note（现状行为逐字节一致）。挂 config.json `approval.resume` 热加载键（60s sweeper 重读，同 bash.allowlist 机制）——关唤醒不需要重启。kind 级细分不做（策略表已够细，见 D6）。

**验收**：单测——开关 off 时 resume 零触发；热加载切换生效（retire 不需要——resume 策略读点每次取值）。

## 5. 决策点

| | 问题 | 建议 |
|---|---|---|
| D1 | resume 放哪一层 | ✅ 建议 ChatRouter——唯一持有 slot 串行化/TTL/abort 的单点；ApprovalGate 直驱 runTurn 会绕过串行链，否决 |
| D2 | 唤醒范围 | ✅ 建议 R2 策略表（executed: command/script/mount + expired；denied/superseded/task 仅 note） |
| D3 | 会话已 dispose（TTL 后）是否冷启动唤醒 | ✅ 建议**跳过**：用户在 `/approve` 回复里已看到原始回执，模型结论是增强不是必需；为可能不在场的用户冷启动 SDK 会话（内存尖峰 + 一轮 API 费）违背资源纪律；note 被动注入保底不丢 |
| D4 | resume 回复投递方式 | ✅ 建议 pushMarkdown 一次性推送（带 📋 类图标前缀，走 `ui.ts` ICON 目录），不走流式气泡——resume 答复到达时刻与用户输入无关，避免与用户正在进行的对话气泡互覆 |
| D5 | 防环 | ✅ resume 轮内模型再次发起审批 → 卡片照发（人工批准是天然环卡点，无自发环）；每 key 同时最多一个挂起 resume（合并）；不需要深度计数器 |
| D6 | 开关粒度 | ✅ 总开关一档（R5）；kind 级细分等真实使用反馈再说，避免过早配置化 |
| D7 | workorder 阶段汇报是否唤醒 | ✅ 建议**不唤醒**：编排器宿主驱动、无需模型动作，唤醒是纯成本；`/task resume` 已覆盖编排停摆场景。若未来阶段需要模型决策再立项 |
| D8 | note 注入语义 | ✅ resume 复用 `withNotices` 单点注入（R1.1）；禁止 resume 自带正文旁路 |

## 6. 已知边界与不做的事

- **D3 的残余缺口**：会话 dispose 后执行的审批，模型结论延后到用户下一条消息（被动注入）。接受：直达回执已保证用户知情。
- **resume 轮自身超时/空回复**：走 `onTurnResult` 采集进失败复盘；不重试（重试放大成本，复盘机制兜底）。
- **群聊不适用**：审批仅管理员单聊存在，resume 天然只在单聊 chatKey 触发，无需额外门禁。
- **多 bot**：chatKey 含 botId 前缀，resume 按 key 隔离，无跨 bot 串扰。
- **外部 agent（问题 P2 的原始责任方）自身的行为纪律**：那是该 agent 会话的记忆/提示问题，不在本仓库范围——本 BRD 只治 MiniPiBot 自己的 bot 模型侧等价物（R4）。

## 7. 术语

| 术语 | 含义 |
|---|---|
| 事件驱动续跑（resume） | 宿主在事件（审批结局）发生后主动拉起的一轮 LLM：通知经 withNotices 注入，模型当轮给结论或继续任务 |
| 被动注入（现状） | note 排队，等下一条普通用户消息的轮次才 drain 进输入——本 BRD 之前的唯一通道 |
| 合并（coalesce） | 同一 key 的多个结局/多个 resume 触发收敛为一轮；忙时挂到结算链之后只挂一个 |
| 空通知守卫 | resume 轮开始时无可消费 note 即不调 LLM——用户消息抢先消费后 resume 空转退出 |

## 8. 实现补录（2026-12）

**R1 `src/chat/router.ts`**：`resume(key)` 公开方法 + 私有 `fireResume`/`startResume`；固定信封 `RESUME_ENVELOPE`（「宿主事件通知到达：……简短确认即可。」）与输入标签 `RESUME_INPUT_LABEL`（「【宿主事件 · 自动续跑，非用户发言】」）；`withNotices`/`runOnce` 增加可选 `inputLabel` 参数（默认仍「【用户消息】」）——通知正文仍由 withNotices 唯一注入，无双注入（D8）。语义约束逐条落地：无 slot → `null` 不冷启动（D3）；slot 忙 → 挂 `slot.queue` 结算链后 `fireResume`（每 key 最多一个挂起）；空闲 → 立即 `startResume`；resume 轮设 `slot.running`、走 `runOnce`（单轮超时/tool-breaker 重置/onTurnResult 采集/`/stop` 可中止全继承）、结束排空同款 buffer、**不减 `slot.pending`**（不占用户队列）、`lastUsed` 照常刷新；空通知守卫在 `fireResume`（note 队列空 → `null` 不调 LLM）。`handle()` 的驱逐过滤同步收紧为 `pending === 0 && !running`（防挂起 resume 的会话被消息驱逐误判）。已知行为细节：忙时 defer 的 resume 在结算后典型命中「no-note」分支（用户消息抢先消费）——与 R1.2 空转退出同语义，仅日志分支归属不同。

**R2 `src/chat/approval.ts`**：`shouldResumeOnApproval(event)` = `expired || (executed && pendingKind !== "task")`——策略表六行收敛为一个谓词；serve 接线处先查 R5 总开关再查谓词。

**R3 `src/infra/spillover.ts` + `src/chat/approval.ts` + `src/ops/serve.ts`**：`spillResult` 增加 `previewChars?/hint?` 选项（审批用紧凑桩：400 字符预览 + cat 提示，桩长 ~1.1K < emit 1500 / note 1400 截断链，不二次截断）；新增 `formatExecutedReply({command, output, ok, reason?, stateDir, maxChars})` 返回 `{reply, modelResult?}` 双形态——`reply` 保持历史用户直答形态（内联截 2 万字符），`modelResult` 阈值内 `undefined`（走既有 emit 截断链、零落盘）、超阈值取紧凑桩（落盘 `tmp/spillover/approval-<UTC戳>-<hash8>.txt`，0600、纳入 tmp-cleanup）；`ApprovalGate.execute` 签名放宽为 `string | ExecutedReply`，`run()` 的 emit 用 `modelResult ?? reply`；`approvalOutcomeNote` executed 分支：`result.slice(0, 1400)` + 输出纪律句，result 含 `tmp/spillover/` 时追加「cat / head / tail 分页查看」提示（chat 会话无 read 工具，cat 在 R5 内置只读清单）；emit 截断 1200→1500。serve 的 execute 成功/失败两分支改用 `formatExecutedReply`（killed 超时保持原字符串路径）。

**R4 `src/chat/approval.ts`**：`approvalAck(command, kind, wakeup)` 增加唤醒态参数——开：「处理结果会自动唤醒你一轮」「届时请当轮直接给出执行结论」；关：「处理结果会随下一条用户消息注入你的会话并生效」（如实描述被动注入）；expired 分支 note 追加「请本轮直接告知用户审批已超时取消」。

**R5 `src/config/config.ts` + `src/config/runtime-config.ts` + `src/config/setup-cli.ts`**：`MINIPIBOT_APPROVAL_RESUME`（默认 `1`，layeredBool）；config.json `approval.resume`（schema `BOOL` fail-closed）+ `HOT_ENV` 热加载键（60s sweeper，env 显式设置永远赢）——`reloadHotConfig` 参数面加 `approvalResume`；`setup config --set approval.resume <0|1>`；关闭时 resume 零触发、行为与历史逐字节一致。

**serve 接线 `src/ops/serve.ts`**：gate 选项 `resumeNotify: () => config.approvalResume`（读点每次取值，热加载即时生效无需 retire）；`onOutcome` = note + workOrders.handleApprovalOutcome + `（总开关 && shouldResumeOnApproval）→ router.resume(key)` → 有答复则 `pushMarkdown(chatKey, icon(reply, "resume"))`（📋 前缀，一次性推送不走流式气泡，D4）+ `emitHook turn_end`（`[approval-resume]`，与普通轮口径一致）；失败仅记日志。`src/chat/ui.ts` 增 `ICON.resume`。

**测试**：`test/chat/router.test.ts` +6（起轮注入/空通知守卫/无 slot 不冷启动/忙时 defer/用户消息抢先竞速///stop 中止）；`test/chat/approval.test.ts` +5（策略表全组合/R3 阈值内零落盘/超阈值落盘逐字节一致/失败回执落盘/R4 文案三态 + note 纪律与 cat 提示）；`test/config/runtime-config.test.ts` +2（热加载三层/schema fail-closed + env > config.json）；`test/e2e.test.ts` +1（装配级闭环：真 SDK 会话工具触发审批卡 → /approve → formatExecutedReply 双形态 → onOutcome → resume 起轮 → transcript JSONL 断言信封+结局 note+续跑标签进真实会话；denied 仅被动 note、transcript 零新增）。全部绿；全量 `npm test` 3 例既有失败（wecom workflow + coding-sandbox R2/R3，干净 HEAD 对照复现，非本 BRD 回归）。
