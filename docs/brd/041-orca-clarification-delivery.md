# BRD-041：Orca 澄清卡内容完整化与企微可靠送达（根因修复）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-21；P0 R1–R5 + P1 R6–R7 全部落地，拍板结果见 §6；真实 Orca 样本到达后按需微调字段别名） |
| 日期 | 2026-12-21 |
| 来源 | 用户反馈（2026-12-21）：「项目中使用 orca skill 提交的任务，系统给出的澄清卡信息总是缺内容，没有通过 wecom 通道通知到用户，都是用户强调重新获取澄清信息才行，找出根因，给出优化方案到 docs/brd 需求。」 |
| 目标用户 | 管理员企微单聊（经 `orca` skill / `orca_exec` 委派 Orca 任务的用户） |
| 需求一句话 | 修复 Orca 澄清链路的「缺内容、漏送达、队列毒丸卡死、会话无上下文」四重断链：全量提取 `body/payload/gate/worker-read` 现场上下文 + 分片保真推送（不截断丢选项）+ 解耦句柄与毒丸隔离 + 派发前桥健康预检 + 澄清上下文 `router.note` 回注。 |
| 架构边界 | 聚焦 `src/ops/orca-bridge.ts`、`src/ops/serve.ts`、`src/channel/wecom.ts`（限 markdown 推送分片/回执口径）、`tools/orca-cli.ts`（派发前只读预检提示）；**不改**旁观只读原则（绝不调用 `orchestration check` 消费邮件）、**不绕过**变更审批卡、**不新增**常驻进程与外部依赖 |
| 关联 | BRD-037（Orca 编排桥本体）、BRD-038（Orca 分任务跟踪监控）、BRD-009（`router.note` 宿主事件上下文回注先例）、BRD-034（本地澄清卡对照） |

---

## 1. 现象复盘与根因定位（代码核实，2026-12-21）

用户反馈的三个现象——**① 澄清卡总缺内容 ② 未通过 WeCom 通知到用户 ③ 必须用户催促重新拉取澄清信息**——经逐行审计 `src/ops/orca-bridge.ts`、`src/ops/serve.ts`、`src/channel/wecom.ts` 与历史修复提交（`2293dde` / `51f7032` / `e88741f`），定位出 **8 个确凿根因**：

### A. 为什么澄清卡「总是缺内容」

| # | 根因 | 代码位置 / 证据 | 后果 |
|---|---|---|---|
| **RC1** | **仅渲染 `row.body`，丢弃 `row.payload` 与长正文尾部** | `src/ops/orca-bridge.ts:319-327`（仅读 `row.body`）；`bodyBudget()` 硬截断 `ask`/`escalation` 于 **900 字符**（line 282）。历史提交 `e88741f` 已承认「*ask 的选项若在 payload 而非 body，仍未渲染*」 | Orca 把结构化问题/选项/上下文放进 `payload` 时直接整段消失；正文超 900 字符时底部选项被 `…` 截断 |
| **RC2** | **`replyHint` 未兼容字符串形态 `payload`** | `payloadDispatchId()`（line 239-247）会 `JSON.parse` 字符串形态 `payload`，但 `replyHint()`（line 304-312）直接把 `row.payload` 当对象读取 | 当 Orca CLI 返回 JSON 字符串 `payload` 时，`dispatchId` / `approvalId` / `promptId` 全丢，升级卡丧失可执行 `deny` 指引 |
| **RC3** | **`agentWait` 探测卡只裁 300 字符证据，不补拉现场** | `renderAgentWaitCard()`（line 341-347）把 `observation.agentWait` 截到 300 字符，不调用 `worker-read` 也不查 `gate-list` | worker 停在人答 prompt 上时，卡片只剩一句「请执行 `worker-read` 查看现场」，逼用户手动催促 bot 重新获取 |
| **RC4** | **未对接 `gate-list` / `request-show` 补全** | `orca-bridge.ts` 仅轮询 `inbox`（line 466）、`worker-list`（line 530）、`worker-show`（line 619），从不查询 `orchestration gate-list` / `request-show` | 若澄清/决策门的正文与选项在 gate 或 request 对象里（邮箱仅携带摘要或 ID），桥永远拿不到完整问题与选项 |
| **RC5** | **卡片缺少任务归属元信息 & 字段兼容不全** | `renderOrcaCards()`（line 322）在 `subject` 缺失时只退化为 `msg_id`，不附 `task.title` / `runId` / `dispatchId` / `from`；也未归一 `body` 以外可能的文本/选项字段 | 多任务并行时用户看不出是哪一个任务在发问、为什么卡住 |

### B. 为什么「没有通过 WeCom 通知到用户」&「必须用户强调重新获取」

| # | 根因 | 代码位置 / 证据 | 后果 |
|---|---|---|---|
| **RC6** | **投递链路多重静默断路** | ① **句柄强耦合阻塞 inbox**（line 461-462）：`if (!handle) return;`——即使 `inbox` 轮询**根本不用 `handle`**（line 463 注释已自证），只要 `terminal create` 失败，整个桥就彻底停摆不查邮箱；<br>② **首轮基线吞没存量未读**（line 478-484）：`!state.baselined` 把当时所有存量邮件（含未处理的 `ask`/`escalation`）全部标 `seen` 且 `return` 跳过 `watchTick()`；<br>③ **`--limit 200` 无分页且 `SEEN_CAP=256`**（line 412, 466）：历史 run 不可按 run 删除（`SKILL.md:113`），邮件积压超 200 条时新 `ask` 可能掉出切片；<br>④ **推送目标静态配置 & 未启静默**（`src/ops/serve.ts:353-360`）：缺 `bridgeNotifyChatid` / `WECOM_NOTIFY_CHATID` 时桥根本不启动（仅打 warn），且不绑定实际发起任务的单聊 `chatKey` | 用户提交 Orca 任务时完全无感知推送桥不可用或已停摆；或澄清邮件被基线/切片/句柄故障静默吞掉 |
| **RC7** | **毒丸消息（HOL Blocking）+ `markSeen` 原子性缺陷** | `src/ops/orca-bridge.ts:490-500`：逐条 `await pushCard(...)` 抛错时直接跳进 `catch`，导致：① **已成功推送的前序消息未执行 `markSeen(delivered)` 与 `writeState()`**，下轮重复推送；② **失败的那一条永久阻塞队列后续所有澄清卡与 `watchTick()`**；③ `pushMarkdown`（`src/channel/wecom.ts:23,270`）按 **20480B** 分片，与历史实测 WeCom markdown **~4096B** 单条上限不一致，超长消息被拒即成毒丸！ | 一条超长或格式被拒的邮件会让整个桥陷入「反复重推前条 → 卡死在坏条 → 新澄清永不到达」的死循环 |
| **RC8** | **澄清卡未回注主会话上下文（`router.note` 缺失）** | `src/ops/serve.ts:354-358`：`orcaBridge` 仅调 `client.pushMarkdown(...)`，**完全没有**调用 `router.note(chatKey, ...)`（对照 `clarify` at `serve.ts:339`），也没持久化「当前待答澄清指针」；且 `orca_exec` 派发前不预检桥健康 | 即使澄清卡侥幸推到了企微，用户在聊天里直接回复「选 1 / 方案 A」时，**bot 主会话根本不知道刚才推过哪张卡、有哪些选项**——每次都必须让用户喊「重新获取澄清信息」 |

> **关键联动说明**：RC1–RC8 是叠加效应——例如「桥因句柄或毒丸卡住没推（RC6/RC7）→ 用户没收到 → 催 bot 去查 → bot 现拉 `inbox` 看到完整原文（RC1–RC4 被绕开）→ 用户答复完成」。这就是为什么体感上是「每次都要用户强调重新获取澄清信息才行」。

---

## 2. 优化方案比选

| 方案 | 做法 | 优点 | 缺点 / 风险 | 结论 |
|---|---|---|---|---|
| **方案 A（全链路根治：完整提取 + 字节分片 + 故障隔离 + 桥预检 + 上下文回注）** | 在既有 `orca-bridge.ts` 单进程旁观架构内逐项根治 RC1–RC8，不改 Orca 侧、不改 `inbox` 只读原则 | 改动精准收敛、零新依赖、每条 RC 都有可自动化单测的断言 | 需用真实 Orca `ask`/`gate`/`escalation` 样本复核一次字段映射 | **推荐（本 BRD 采纳）** |
| **方案 B（改用 `orchestration check` 消费邮箱）** | 由宿主桥消费式拉取邮件再转发 | 避免 `--limit 200` 扫历史 | **违反 Orca 旁观口径**（会夺走协调者/agent 自己的邮件），直接造成编排协议故障 | 禁止 |
| **方案 C（仅调大 `bodyBudget` 数字）** | 把 900 改到 3000 | 改动极小 | 治标不治本：丢 `payload`、触发 WeCom 4096B 拒发成毒丸、仍无 `router.note` 与句柄解耦 | 不采纳 |

---

## 3. 需求条目（方案 A，分两期）

### 3.1 P0：止血与完整送达（根治 RC1/RC2/RC5/RC6/RC7/RC8）

#### R1 统一 `payload` 解析与澄清内容全量提取（根治 RC1 / RC2 / RC5）

1. 抽出单一 `parseMailPayload(raw: unknown): Record<string, unknown> | undefined` helper（兼容对象与 JSON 字符串两种形态），**`payloadDispatchId` 与 `replyHint` 及正文渲染全部共用**，消灭字符串 `payload` 解析失配。
2. 构造结构化澄清抽取器 `extractClarificationContent(row)`，按优先级汇总以下全部非空字段（均经 `redactText` 脱敏）：
   - **归属头**：优先从 `tracked[]`（按 `dispatchId`）或 `payload` 补全 `taskTitle` / `runId` / `dispatchId` / `from`（无则回退 `row.id`）；
   - **问题正文**：`row.body`（若缺失则依次探测 `payload.question` / `payload.prompt` / `payload.message` / `payload.summary` / `payload.reason` / `payload.text` / `payload.content`）；
   - **选项列表**：探测 `payload.options` / `payload.choices`（数组支持字符串或 `{label/title/description}` 对象），渲染为编号行 `1. ...` / `2. ...`；
   - **上下文/补充**：`payload.context` / `payload.command` / `payload.gateId` / `payload.requestId`（仅渲染短关键值，避免 dumping 整段无关 JSON）；
   - **真实空体兜底**：若 `body` 与 `payload` 仍为空或明显为截断桩（含 `truncated` 标记），明确标注「⚠️ 原邮件正文缺失/已截断」并自动触发 R4 补全，**严禁发出空壳澄清卡**。

#### R2 WeCom 保守字节安全分片推送（消灭 900 字硬截断 + 毒丸超限）

1. **废除「超过 900 字符直接 `…` 砍掉底部选项」**：改用按 **UTF-8 字节**分片（上限常量 **`ORCA_CARD_MAX_BYTES = 3500`**，预留 WeCom `sendMessage` markdown ~4096B 硬限安全余量，且按行切分不腰斩选项/ID）。
2. 超单卡预算时拆成编号多卡：`❓ **Orca 澄清 (1/2)** · ...`、`❓ **Orca 澄清 (2/2)** · ...`——**保证问题与全部选项完整送达**，且答复指引固定在末片。
3. 保留 WeCom markdown 兼容纪律：无空行、无反引号、命令用「」纯文本包裹。
4. **纯文本降级兜底**：单卡若以 markdown 推送失败（如服务端格式/长度报错），自动降级剥离加粗/图标格式后的纯文本重试一次，仍失败才计入重试退避。
5. **同步核对 `wecom.ts` `pushMarkdown` 文档与实测上限**：在 `src/channel/wecom.ts` 注释与调用处明示 `sendMessage`（主动推送）与 `replyStream`（被动流）的字节限制差异，避免其他模块误用 `20480` 导致拒发。

#### R3 毒丸隔离与逐条 `markSeen` 持久化（根治 RC7）

1. **逐条独立结算**：每成功推送 1 条立即 `markSeen([row.id])` + `writeState()`，绝不再出现「第 2 条失败导致第 1 条无限重推」。
2. **单条异常隔离**：`for (const row of fresh)` 内对每条做独立 `try/catch`——单条失败记 warn 并进入**内存重试计数（附失败次数上限，如 3 次）**，**绝不阻塞后续澄清卡与 `watchTick()`**。
3. **死信告警而非静默卡死**：某条行动类邮件连续推送失败达到上限（如 3 次）后，发一条极简纯文本告警卡（仅含类型 + `msg_id` + 失败原因短摘要 + `orchestration inbox` 手查指引），并标记 `seen` 退出阻塞循环（防止永久毒丸）。
4. **持久化诊断**：把最近一次成功推送时刻、失败计数、未送达 ID 尾部写入内存诊断快照，供 `/orca status` 或 `doctor` 查看。

#### R4 句柄解耦、基线保底与派发前健康预检（根治 RC6）

1. **解耦 `inbox` 轮询与 `handle`**：`ensureHandle()` 失败时仅记 debug/warn 日志（模型侧 `--from` 暂不可用），**绝不阻止 `inbox` 旁观轮询与 `watchTick()` 运行**——澄清卡照常推达企微。
2. **首轮基线策略修正**：首次建立基线时，**历史通知类（`worker_done`/普通 `mail`）仍跳过不风暴**；但对于 **未处理（`handled !== true`）且属行动类（`ask`/`question`/`escalation`）** 的邮件，可选按配置或时间窗（如「无明确历史基线时只推提示汇总：发现 N 条未处理待答邮件」）避免静默吞掉刚派发任务的澄清！
   - 若为全新部署（`orca-bridge.json` 不存在），保持「跳过存量」默认防止旧消息风暴，但在启动日志与首次任务预检中显式提示。
3. **派发前桥健康预检（`tools/orca-cli.ts`）**：当模型通过 `orca_exec` 提交 `worker-start` / `dispatch` 出卡时，同时读取桥状态（开关、推送目标是否配置、最近轮询是否成功/静默）：
   - 若 `orca.bridgeEnabled` 为假或缺少 `orcaNotifyChatid` → 在审批卡理由 `why` 与工具回执里**显式醒目告警**：「⚠️ 企微澄清推送桥未启用或缺少通知目标，任务澄清将不会自动推送 WeCom，需手工查询 `inbox`」；
   - 若桥已启动，派发 `onMutation` 后立即触发一次**短期加频核查**（如 10s/30s 后各触发一次快速 `tickNow`，无需死等 60s 周期）。
4. **分页/筛选健壮性**：对 `orchestration inbox --json --full` 先核实 Orca CLI 最新排序与过滤 flags（`--unhandled` / `--since` / `--limit` / `--cursor`）；若支持 cursor 翻页则做有界翻页（上限 3 页，防内存膨胀），确保新 `ask` 不被 >200 条历史记录挤出切片；同时 `SEEN_CAP` 评估适当上调或按 `unhandled` 状态辅助去重。
5. **推送目标核对**：默认优先推回**实际派发该任务的管理员单聊 `chatKey`（如已记录在 `orca-bridge.json` 的 `originChatKey`）**，缺失时回退 `orca.bridgeNotifyChatid || WECOM_NOTIFY_CHATID`（解决「在 A 单聊发起，桥却推到 B 群或未配目标」的错投问题）。

#### R5 澄清卡上下文回注主会话（根治 RC8）

对齐 `clarify`（`src/ops/serve.ts:339`）与 BRD-009 审批结局回注先例：

- 桥成功推送 `ask` / `escalation` / `agentWait` 卡片到企微时，同步调用可选回调 `onCardPushed(targetChatKey, summary)`：
  - `serve.ts` 接线至 `router.note(targetChatKey, ...)`（**仅注入上下文，不主动空转调 LLM**——避免浪费 token，除非未来另行开启）；
  - 记录内容：`Orca 澄清已推送（<msg_id> · <taskTitle>）：<问题与编号选项摘要>；用户直接回复选项或方案时，请用 orca_exec 执行 orchestration reply --id <msg_id> --body <答复>（升级拒答用 deny）。`
  - 同时写入有界 `pendingAsks[]`（最多 10 条，供 `/orca status` 与多轮答复精确定位）。
- **用户直接体验变化**：收到澄清卡后直接回「选 2，走 Redis」→ bot 立刻知道对应哪个 `msg_id` 与哪张卡的选项 2，**不再需要用户喊「重新获取澄清信息」**！

---

### 3.2 P1：主动补全现场上下文（根治 RC3 / RC4）

#### R6 缺内容时自动补拉 `gate-list` / `request-show` / `worker-read`

1. **按需补全（绝不每轮全扫，守住低开销）**：仅在命中以下任一条件时触发单次只读子命令（超时 10s、失败 fail-open 不影响发卡）：
   - 新到达 `ask`/`escalation` 邮件正文为空、含 `truncated` 标记、或 `payload` 携带 `gateId`/`requestId` → 调 `orchestration gate-list --run <runId> --json` 或 `orchestration request-show --id <id> --json` 抽取完整问题/选项/理由合并进卡片。
   - `agentWait` 探测首次命中非 null（BRD-038）→ 额外执行一次 `orchestration worker-read --dispatch <id> --source auto`（仅取尾部最后 1200 字符脱敏摘要，识别最后的问题/选项段落）并入 `agentWait` 卡片，避免发出「只有 300 字模糊证据」的空卡。
2. **去重与缓存**：补全结果与 `seen` 联动（同一 `msg_id` 仅补全一次；同一 `agentWait` 等待期仅探测一次）。

#### R7 可观测与端到端诊断

- `orca-bridge` 每次推送澄清卡记录结构化日志：`{ msgId, type, targetChatid, chunks, bodyLen, payloadKeys, hydratedFrom, ok }`（**严禁打印正文敏感值**）。
- `/orca status`（衔接 BRD-039 R3）与 `doctor` 展示桥健康三态：`运行中 / 静默（Orca 不可达）/ 未启动（缺目标或未开）` + 最近推送成功/失败时刻 + 当前待答 `pendingAsks` 列表 + 死信数。

---

## 4. 非目标（明确不做）

- **绝不使用 `orchestration check`**：保持 BRD-037 旁观只读口径，不夺走协调者/worker 自己的邮件。
- **不自动批准权限升级（`escalation`）**：不绕过人工审批；`deny` / `reply` / `gate-resolve` 变更执行仍走既有审批语义。
- **不主动空转调 LLM 复述卡片**：`router.note` 只注入会话上下文（被动等待用户答复时消费），零额外 token 消耗。
- **不引入外部消息队列或新配置键集群**：优先复用既有 `orca.*`、`orca-bridge.json`、`router.note` 与 `pushMarkdown`。

---

## 5. 验收标准

### 自动化单测（`test/ops/orca-bridge.test.ts` 扩展）

- **RC1/RC2**：
  - `payload` 为对象或 JSON 字符串时，均能正确解析 `dispatchId` / `approvalId` / `promptId` / `question` / `options`；
  - 正文空但 `payload` 含问题+选项 → 完整渲染编号选项，不发空壳卡；
  - 长澄清（>2000 CJK 字符含 5 个选项）→ 按字节拆成 `(1/N)…(N/N)` 多卡送达，**末项选项完整可见**，每片 UTF-8 字节 ≤ 3500。
- **RC6**：
  - `terminal create` 失败（无 `handle`）时，`inbox` 轮询仍正常执行并推送新澄清；
  - 派发预检：桥未启/无推送目标时 `orca_exec` 提交 `worker-start` 的理由/回执含明确告警。
- **RC7**：
  - 同 tick 三条消息，第 2 条推送抛错 → 第 1 条仍立即 `markSeen`（下轮不重推），第 3 条正常送达（不被阻塞）；第 2 条先 markdown→纯文本降级重试，超限后发死信简卡并退出阻塞。
- **RC8**：
  - 推送 `ask` 成功后触发 `onCardPushed` 回调，摘要含 `msg_id` / 任务名 / 关键问题 / `reply` 指引。
- **R6（P1）**：
  - `body` 为空/截断且带 `gateId`/`requestId` 时触发一次补拉并合并；
  - `agentWait` 命中时触发一次 `worker-read` 尾部摘取并脱敏展示。
- **脱敏**：所有测试样本含模拟密钥/token 时，卡片正文与 `router.note` 均不泄漏原文。

### 真机联调复验（BRD-031 R4 口径）

- 真实 Orca 环境触发一次含长正文 + 多选项的 `ask`（以及一次 `agentWait`），抓样本确认 `inbox --json --full` 真实字段形态；
- 确认企微单聊 15–30s 内收到**完整不截断**的澄清卡；
- 用户不喊「重新获取」，直接在聊天回复「选 2」→ bot 准确识别 `msg_id` 与选项 2 并构造 `orchestration reply` 审批卡。

---

## 6. 评审拍板结果（2026-12-21 已确认）

1. **推送目标优先级**：已拍板——优先推回发起任务的单聊 `originChatKey`（`:u:<userid>`），缺省回落 `bridgeNotifyChatid || WECOM_NOTIFY_CHATID`。
2. **首轮基线遇未处理 `ask`/`escalation`**：已拍板——跳过逐条风暴，**汇总推一条提醒**（「发现 N 条存量待答澄清/升级，请查看 inbox 或发 /orca status」）。
3. **单卡字节上限**：已拍板——采用保守值 **`3500B`**（`ORCA_CARD_MAX_BYTES`）按行分片，不截断末尾选项。
4. **分期实施**：已拍板并完成——P0（R1–R5）+ P1（R6 按需补拉 `gate-list`/`request-show`/`worker-read`、R7 三态诊断视图与任务级 `originChatKey` 隔离）均已落地，后续随真实 `ask` 样本持续校准字段别名。
5. **`pendingAsks` 答复方式**：已拍板——本期仅经 `router.note` 回注主会话上下文（不做 `serve-inbound.ts` 裸数字快捷路由，避免与审批卡/本地澄清卡冲突）。
