# BRD-040：`/code` 编码任务执行进度跟踪与监控优化

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-21；P0 R1–R5 + P1 R6–R8 全部落地，拍板口径见 §6） |
| 日期 | 2026-12-21 |
| 来源 | 用户反馈（2026-12-21）：「项目中 `/code` slash command 执行后，bot 无法监控跟踪进度，定位根因，给出优化方案，整理到 docs/brd 需求。」 |
| 目标用户 | 管理员企微单聊 / 终端操作员（使用 `/code`、`pi`、`claude`、`agy`、`codex` 编码任务的用户） |
| 需求一句话 | 补齐 `/code` 全链路「启动回执 → 实时遥测 → 查询旁路 → 阶段/心跳推送 → 防流过期兜底 → 终态注销」闭环，使运行期可随时查、长任务不失联、气泡过期不丢结果、空载零额外开销。 |
| 架构边界 | 新增轻量内存态注册表 + 按需 Watcher（无任务即停定时器）+ `serve-inbound.ts` 只读旁路 + `wecom.ts` 流过期降级 `pushMarkdown` + `coding-delivery.ts`/`external-coding.ts`/`progress.ts` 阶段打点；可选 `--bg` 后台化；**不引入**外部队列/数据库/常驻子进程、**不改** `workspace.run` 互斥锁与审批/门禁/硬拒语义、**不合并** Orca 存储内核 |
| 关联 | BRD-003（编码路由）、BRD-022（Claude Agent SDK）、BRD-023（验证闭环）、BRD-025（`ct-*` 任务持久化）、BRD-026（独立评审）、BRD-034（`/code claude --spec` 交互澄清）、BRD-035（流式进度转发）、BRD-038（Orca 分任务跟踪监控——本 BRD 对标其心跳/告警/终态即停设计）、BRD-039（`/code` 与 Orca 区分） |

---

## 1. 根因定位（代码核实，2026-12-21）

沿 `/code` 完整执行链（`wecom.ts → serve-inbound.ts → router.ts → commands.ts → assembly.ts → coding-delivery.ts / external-coding.ts → coding-task-store.ts`）逐层排查，定位出 **7 个结构性根因**：

| # | 根因 | 代码位置 / 证据 | 实际后果 |
|---|---|---|---|
| **RC1** | **同步阻塞同会话队列，运行期查询被自身堵死** | `/code` 声明 `barrier: true`（`src/chat/commands.ts:289-338`），在 `runOnce`（`src/chat/router.ts:504`）内同步 `await` 整轮（默认 600s）。`ChatRouter.handle`（`src/chat/router.ts:317-337`）对 `current.running === true` 的会话**把所有新消息塞进 `current.buffer` 排队**；`src/ops/serve-inbound.ts:127-230` 中只有审批/澄清/workflow/附件、`/stop`、`/clear`、`parseSystemCommand` 绕过了队列，**无只读状态查询旁路** | `/code` 运行期间发送 `/code status`、`/status` 或追问进度，全被排在 `/code` 自己后面——**跑完前永远收不到回复** |
| **RC2** | **企微流式气泡是唯一进度载体，且有 10 分钟硬过期 + 无降级** | `src/channel/wecom.ts:182,253-266` 把 `onProgress` 唯一接到 `replyStream(frame, streamId, hint, false)`（单气泡覆写，失败仅 `log.warn` 静默丢弃）。**真机实证**（`docs/brd/_digest/2026-12-19.md:21`）：服务端返回 `stream message update expired (>10 minutes), cannot update` | 默认编码预算就是 `600s`（10min），叠加审批/澄清挂起暂停计时或定向修复后极易超 10min；**过期后进度全断，连最终答复也可能丢失** |
| **RC3** | **无实时在途注册表，Bot 自身对运行中 `/code` 盲视** | `CodingTaskRecord`（`src/chat/coding-task-store.ts:87-120`）无 `engine`、`phase`、`lastEventAt`、`currentAction`、`toolCount` 等运行态字段，且仅在 `create`/`beginStep`/`endStep`/`finish` 落盘；`/status` 的 `ctx.tasks()`（`src/ops/serve.ts:401`）**只接了 `workOrders?.statusLine()`** | 无统一内存视图：思考、只读检索、跑测试、等审批、定向修复期间 `updatedAt` 静止，外部无法分辨「正常执行」还是「已卡死」 |
| **RC4** | **外部引擎（`claude`/`agy`/`codex`）缺任务落盘与统一进度** | `src/chat/assembly.ts:845-850` 调用 `runExternalCoding` **不创建 `ct-*` 记录**（BRD-034 §1.3 既有欠账）；`runLegacyCliEngine`（`tools/external-coding.ts:209-242`，未配 ACP 的 `agy` CLI 路径）**完全未接 `onProgress`**；`runClaudeEngineSdk`（`tools/external-coding.ts:118-128`）虽转发 `⚙️ <tool>` / `🤖 <text>`，但**无节流、无计数、无阶段归并** | `agy` 全程 600s 黑盒静默；`claude` 高频覆写气泡易闪屏/受限流，且无任何可查任务 ID 与历史记录 |
| **RC5** | **Pi 路径提示过度泛化，且验证/修复/评审三阶段全盲** | `src/chat/progress.ts:14-24` `toolHint()` 把工具名压成 6 个泛化词（如 `执行命令中…`），且 `TurnProgress` **同文去重**；`src/chat/coding-delivery.ts:260-344` 的宿主验证（`verifyOnce`）与定向修复循环（`repair` 轮，无轮次播报且 `onDelta: undefined`）**不发阶段进度**；`src/chat/assembly.ts:857` 调 `withPostCodingReview` **未透传 `onProgress`** | 连续跑 10 次命令或改 10 个文件，气泡死锁在同一句文字；验证/修复/评审阶段看似「毫无动静」 |
| **RC6** | **无启动回执、无心跳、无静默/卡死告警** | `runTurn` 首条提示延迟 `1200ms`（`src/agent/session.ts:598`）；无运行期 timer，也没有周期汇总、等待原因说明（审批/澄清挂起）或长静默告警 | 长思考、子进程挂死、网络重试或等待人工输入时，用户和 bot 都处于「盲等」状态 |
| **RC7** | **缺乏对标 BRD-038 的宿主跟踪器（Watcher）** | Orca 侧已有 `orca-bridge.ts`（发现 → 差分 → `agentWait` 探测 → 10min 心跳 → 6h 僵尸卡 → 终态即停），而宿主原生的 `/code` 反而没有任何等价跟踪机制 | 形成倒挂：外部 Orca 编排任务能主动盯进度推企微，本地 `/code` 任务却无法监控 |

---

## 2. 优化方案比选

| 方案 | 做法 | 优点 | 缺点 / 风险 | 结论 |
|---|---|---|---|---|
| **方案 A（分级闭环：实时遥测 + 查询旁路 + 流过期兜底 + 按需 Watcher + 可选后台化）** | 分 P0（零架构反转，先止血）与 P1（主动跟踪 + 可选 `--bg` 后台秒回）两期落地；全部在单 Node 进程内实现，复用 `CodingTaskStore` / `pushMarkdown` / `ui.ts` | 直击全部 7 个根因；空载零 timer 零内存开销；不破现有锁/门禁/审批不变量；渐进可回滚 | 企微侧在流过期或 `--bg` 时改为 `pushMarkdown` 主动推新消息，需做好节流避免打扰 | **推荐（本 BRD 采纳）** |
| **方案 B（仅优化 `replyStream` 文案）** | 只改进 `progress.ts` 提示文字，不加旁路/降级/Watcher | 改动最小 | 无法解决 **RC1（查询死锁）**、**RC2（10min 过期丢答复）**、**RC3（无实时态）**、**RC6（无心跳告警）** | 不足，仅作 R4 子集 |
| **方案 C（外部队列 / 独立守护进程）** | 引入 Redis / worker 子进程托管 `/code` | 理论上支持跨重启强续跑 | 违背树莓派 1–2GB 档单进程低内存定位；过度设计 | 不采纳 |

---

## 3. 需求条目（方案 A，分两期）

### 3.1 P0：立即止血（破除盲视、队列死锁与 10 分钟丢结果）

#### R1 轻量内存态在途注册表（`ActiveCodingTracker`）

新增单进程轻量模块（例如 `src/chat/coding-tracker.ts`，零依赖、零常驻 timer）：

- **登记快照结构（有界）**：
  - `taskId`（`ct-*` 或外部运行 ID）
  - `chatKey`、`owner`、`workspaceRoot`
  - `engine`（`pi | claude | agy | codex | <custom>`）
  - `phase`（`starting | running | verifying | fixing | reviewing | waiting_approval | waiting_clarify | settling`）
  - `startedAt`、`lastEventAt`、`phaseChangedAt`
  - `toolCount`、`turnCount`、`fixRound`（含 `maxFixAttempts`）
  - `currentAction`（单行脱敏摘要，≤120 字符，如 `运行测试 npm test` / `Edit src/a.ts`）
  - `waitReason`（等待审批/澄清时记录简短原因与卡片 ID）
  - `abort`（仅宿主内部调用，不序列化暴露）
- **覆盖入口**：`/code`（全引擎：`pi`、`claude`、`agy`、`codex`）及 `pi_code_agent` 委派均纳入登记；`finally` 必注销（异常/取消/超时不残留幽灵任务）。
- **只读接口**：`listByChat(chatKey)`、`get(taskId, chatKey)`、`activeCount()`、`snapshotLine(chatKey?)`——授权严格按 `chatKey` 隔离（跨主体返回空）。
- **敏感信息守卫**：写入 `currentAction` 与对外渲染前统一经 `src/infra/redact.ts` `redactText()` 脱敏。

#### R2 `serve-inbound.ts` 只读监控旁路（根治 RC1 队列自锁）

在 `src/ops/serve-inbound.ts` 的 `router.handle()` **之前**（与 `/stop` 同层）增加窄范围只读拦截：

- **仅当该 `chatKey` 存在在途 `/code` 任务（`router.isBusy(chatKey)` 且 `tracker.listByChat(chatKey).length > 0`）** 时拦截以下纯只读命令：
  - `/code status`（无参或匹配在途 `taskId`）
  - `/status`（仅在途摘要增强，不触碰需要会话锁的内部状态时可直接返回精简实时版，或附注「当前会话正在执行 `/code`，以下为实时任务快照」）
- **安全与权限**：
  - 仅单聊且通过 `trustFor(m, config) === "admin"`（与现有 `/code` 权限一致）；群聊与未配对单聊**不放行、不泄漏**任务存在性。
  - 旁路**绝不获取** `workspace.run` 锁、**绝不调用** LLM、**绝不修改**任何磁盘状态。
- **回复内容示例**：
  ```text
  📊 [本地 · claude] 进行中 · ct-xxxx（已运行 3分18秒）
  阶段：定向修复（第 1/2 轮） · 工具调用 14 次
  最近事件：12 秒前 · ⚙️ Bash（npm test）
  状态：正常运行中（发送 /stop 可中止）
  ```
  等待审批或澄清时明示：`状态：⏸ 等待人工确认（审批/澄清卡已推送，轮超时已暂停）`。

#### R3 企微 10 分钟流式气泡防过期熔断降级（根治 RC2 丢答复）

在 `src/channel/wecom.ts` 的 `runTextFlow` / `streamHint` / `replyText` 中增加流生命周期保护：

1. 记录每个 `streamId` 的 `createdAt` 与 `expired` 状态（纯局部对象，零全局内存累积）。
2. **主动降级**：距 `createdAt` 达到 **`STREAM_SAFE_WINDOW_MS`（建议 `8 * 60_000` = 8 分钟，留 2 分钟安全余量）** 时，自动标记该流进入 `pushFallback` 模式。
3. **被动熔断**：`replyStream` 捕获错误文本含 `stream message update expired`（或等效过期 errcode）时，立即置 `expired = true`。
4. **降级动作**：一旦进入 `pushFallback`：
   - 后续进度提示**停止调用** `replyStream`（避免持续报错刷 warn 日志），改为仅在阶段切换/心跳时走 `pushMarkdown(userid, ...)`（限单聊且有 `userid`）；
   - 最终答复 `replyText` 直接走 `pushMarkdown(userid, answer)` 投递（保证结果不丢），并在日志记录 `[wecom] stream expired, delivered via pushMarkdown`。
   - 保持 `chunkUtf8(text, STREAM_CHUNK_BYTES)` 既有分片上限不变。

#### R4 全链路结构化进度与阶段打点（根治 RC4 / RC5）

1. **`TurnProgress` 增强（`src/chat/progress.ts`，向后兼容）**：
   - 增加可选 `minIntervalMs`（企微建议 **3000–5000ms** 节流，防闪屏与限流）和 `force` 标志（阶段切换立即发出，不受节流吞没）。
   - **打破同文假死**：携带递增计数与精简动作名，如 `💻 [#7] 执行命令中…` / `📝 [#8] 写入中（src/a.ts）`，避免连续同族工具调用被去重静音。
2. **启动即回执（消除 1.2s 沉默）**：
   - `/code` 执行开始立即发首条进度（绕过 `PROGRESS_FIRST_DELAY_MS`）：`🚀 [本地 · <engine>] 已启动 · <taskId>（预算 10min，可发 /code status 查进度或 /stop 中止）`。
3. **补齐交付管线三阶段播报（`src/chat/coding-delivery.ts` + `src/chat/assembly.ts`）**：
   - 委派轮 → 宿主验证：`🔍 [验证] 运行宿主检查（N 项）`（更新 tracker `phase="verifying"`）
   - 定向修复循环：`🔧 [修复 k/max] 针对失败检查定向修复`（更新 tracker `phase="fixing"`, `fixRound=k`）
   - 独立评审：`src/chat/assembly.ts:857` 透传 `onProgress` 给 `withPostCodingReview` → `🔎 [评审] 独立代码评审中`（更新 tracker `phase="reviewing"`）
   - 审批/澄清挂起：经现有 `timeoutPause` / `askUser` 回调同步切换 tracker `phase="waiting_approval" | "waiting_clarify"` 与 `waitReason`，恢复后切回原阶段。
4. **外部引擎统一接入（`tools/external-coding.ts`）**：
   - `claude`：经同一节流器发出工具名与阶段摘要（同时更新 tracker `toolCount`/`turnCount`/`currentAction`），不再逐块裸覆写气泡。
   - `acp` / `codex-exec`：透传并更新 tracker。
   - `runLegacyCliEngine`（`agy` 旧 CLI）：在无流式输出前提下，发出启动回执 + 标注「该 CLI 无流式事件，执行中由心跳报耗时」，避免伪装成黑盒沉默。

#### R5 外部引擎最小运行记录（补齐 RC4 磁盘盲区）

- 为 `CodingTaskRecord`（`src/chat/coding-task-store.ts`）增加可选字段（**保持 `schemaVersion: 1` 向后兼容**）：
  - `engine?: string`（缺省按 `pi` 展示）
  - `trackMode?: "full" | "lite"`（`full` = `pi` 含文件 sha/检查点；`lite` = 外部引擎仅记录目标/状态/起止时间/耗时/错误或结果摘要/阶段历史尾部，**不伪造文件检查点或回退承诺**）
  - `lastPhase?: string`
- `/code --engine claude|agy|codex` 开始时 `create`（`trackMode: "lite"`），结束时 `finish`；`/code status` 可统一看到最近一次任意引擎的 `/code` 任务；`rollback`/`diff` 对 `lite` 记录返回清晰提示「外部引擎仅记录运行元数据，请用 git 查看差异或回退」。

---

### 3.2 P1：主动跟踪闭环与后台化（对标 BRD-038）

#### R6 按需心跳与静默/卡死告警（`CodingTaskWatcher`，零任务零开销）

复用 BRD-038 已验证的「按需启动、终态即停」设计：

- **零开销不变量**：无常驻后台轮询；仅在 `ActiveCodingTracker` 从 `0 → 1` 时 `setInterval`（建议节拍 **30s**），从 `1 → 0` 时立即 `clearInterval`。
- **心跳汇总推送**（经 `pushMarkdown` 单聊直推发起人，不依赖易过期的 `replyStream`）：
  - 当任务持续运行且距上次用户可见消息 > `CODING_HEARTBEAT_MS`（建议 **3 分钟**，比 Orca 的 10 分钟更紧，适配 `/code` 默认 10 分钟预算）→ 推一条紧凑进度卡（任务 ID/引擎/阶段/已耗时/距上次事件/工具次数/当前动作）；
  - 等待审批/澄清期间**不触发卡死告警**，仅在心跳中注明「⏸ 等待人工答复中，超时已暂停」。
- **长静默/卡死告警**：
  - 非等待态下距 `lastEventAt` 超过 `CODING_STALL_MS`（建议 **3 分钟**）→ 每任务（或每静默期）推一次告警卡（含可能原因：长思考/命令阻塞/网络重试，以及 `/code status` 与 `/stop` 指引；**不自动杀任务**）。
  - 恢复新事件后复位告警标记。
- **失败隔离**：推送失败仅记 warn，绝不抛错中断正在执行的编码任务；`serve` 优雅关停时 `stop()` 清理 timer 并把残留 `running` 快照落盘为 `paused`（`unverifiedRuntime: true`）。

#### R7 `/code` 异步后台模式（`--bg`，或经 §6 拍板设为默认）

- 支持在单聊企微通道异步执行 `/code`：
  - 命令收到后先做权限与 `workspace.run` 忙检（若被占，直接报**占用任务 ID、引擎、阶段与已耗时**，若启用 Orca 则附并行引导，衔接 BRD-039 R5）；
  - 校验通过后立即登记 tracker + 落盘 `running` 记录，**秒回启动卡**并释放 `router.handle()` 主聊天队列（用户可以继续正常聊天、问进度、发 `/orca` 或再发 `/code status`）；
  - 后台完成后经 `pushMarkdown` 主动投递完整交付报告 + 验收状态 + `ct-*` ID；
  - 停止机制：`/stop` 保留中止当前会话在途任务；新增 `/code cancel <id>` 同时支持取消正在后台运行中的 `taskId`（触发对应 `AbortController` 并终止子进程组）。
- **边界保护**：
  - `workspace.run` 锁语义不变（同工作区仍严格串行）；
  - 终端交互形态（CLI `chat`）默认维持同步流式输出体验，不受异步切换影响；
  - 若无主动推送通道（非企微单聊），自动回退同步模式。

#### R8 `/status` 精简摘要联动（衔接 BRD-039 R4）

- `/status`（`src/chat/commands.ts:224-226`）现有 `Tasks:` 行只显示工作单，新增可选 `Coding:` 行（**仅在存在在途 `/code` 任务时输出**，无任务零噪音，遵守 commit `27dfea1` 精简纪律）：
  - 例：`Coding:      1 进行中（ct-xxxx [local:claude] verifying 2m15s）`

---

## 4. 非目标（明确不做）

- **不引入外部基础设施**：不加 Redis / SQLite / MQ / 独立监控 daemon。
- **不打破 `workspace.run` 锁语义**：不做同工作区并发写；并发行走 Orca 独立 worktree（见 BRD-039）。
- **不改动安全与审批边界**：不绕过门禁链、审批卡、敏感/硬拒规则；progress/watcher 全量脱敏。
- **不破坏终端体验**：CLI `chat` 仍可实时流式打印，不强制切异步推送。
- **不强改 `CodingTaskRecord` 的 `schemaVersion`**：新字段全部可选，旧 JSON 记录无缝读取。

---

## 5. 验收标准

### P0 验收（R1–R5）

- **R1**：`/code` 全引擎（`pi` / `claude` / `agy` / `codex`）与 `pi_code_agent` 均能在启动时登记、阶段变更时更新、正常/异常/中止/超时四态必注销；跨 `chatKey` 查询零泄漏；`currentAction` 脱敏。
- **R2**：模拟 `/code` 阻塞运行中时，管理员单聊发送 `/code status` **立即返回实时快照**（不等 `/code` 结束，响应延迟 <100ms，不调用 LLM）；群聊与未配对单聊被拒且无存在性泄漏。
- **R3**：模拟 `replyStream` 超过 8 分钟阈值或返回 `stream message update expired` → 熔断后续 `replyStream`，进度与最终答复改由 `pushMarkdown` 成功送达且无持续报错循环。
- **R4**：验证/修复/评审三阶段均可观测到独立进度与 tracker `phase` 变更；`TurnProgress` 节流生效且连续同族工具调用显示递增计数；`agy` 旧 CLI 有明确启动回执与无流边界说明。
- **R5**：`/code --engine claude` 完成后生成 `trackMode: "lite"` 记录，`/code status` 可查；对其执行 `/code diff` / `/code rollback` 返回清晰提示而非报错或空数据。

### P1 验收（R6–R8）

- **R6**：无在途任务时 `setInterval` 未激活（零开销）；在途任务超心跳阈值推 1 次紧凑卡；等待审批/澄清不触发卡死告警；超静默阈值仅告警 1 次且新事件后复位；推送异常不中断任务。
- **R7**：`--bg` 模式下 `/code` 秒回任务卡并释放主聊天队列，期间普通消息可正常应答；完成/失败/超时经 `pushMarkdown` 主动推达；`/code cancel <id>` 能终止在途任务且不留孤儿进程；锁忙报错含占用任务 ID 与阶段。
- **R8**：无在途 `/code` 任务时 `/status` 不新增行；有在途时输出精简 `Coding:` 行。

---

## 6. 实施口径（2026-12-21 按推荐方案落地）

1. **同步 vs 异步默认行为**：保持默认同步，新增 `--bg` 后台异步模式（秒回启动卡、释放主队列、完成后经 `pushMarkdown` 主动推达；`/code cancel <id>` 与 `/stop` 可精确中止）。
2. **心跳与静默阈值**：心跳 `3min`、静默告警 `3min`（适配 `/code` 默认 10min 预算；等待审批/澄清期间免静默告警）。
3. **外部引擎记录形态**：复用 `CodingTaskRecord`（保持 `schemaVersion: 1`）并增可选 `engine` / `trackMode: "lite"` / `lastPhase` 字段。
4. **企微防过期安全窗口**：`STREAM_SAFE_WINDOW_MS = 8 * 60_000`（比服务端 10min 硬限留 2min 安全余量）+ 过期错误被动熔断，自动切 `pushMarkdown`。
5. **实施节奏**：P0（R1–R5）+ P1（R6 Watcher / R7 `--bg` / R8 `/status` 联动）已一次落地。
