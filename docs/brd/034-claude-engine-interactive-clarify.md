# BRD-034：`/code claude` 需求分析与交互澄清（BRD 文档产出 + 卡片式问题 + 同步等待）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-18；R1–R7 落地 + e2e 装配级断言） |
| 日期 | 2026-12-18 |
| 来源 | 用户需求：「增强 /code --engine claude 能力，可以需求分析，澄清需求整理成brd需求文档，同时设计/编码过程，出现需要用户确认的问题，形成卡片式问题，也可以通过消息通道通知用户，同步等待用户选择方案，确认消息。」 |
| 目标用户 | 管理员（企微单聊 `/code claude` 使用者；终端操作员同机制、呈现适配） |
| 需求一句话 | 给 `/code --engine claude` 增加两条能力：①**规格流**——引擎先做多轮需求澄清并把结论整理成结构化 BRD 需求文档写入目标工作区，经用户确认后才进入设计/编码；②**交互确认**——设计/编码中途遇到需要用户拍板的问题时，形成卡片式问题经消息通道直推，引擎轮同步挂起等待用户选定方案后原地继续。 |
| 架构边界 | 只改「宿主 ↔ Claude SDK 子进程」的交互缝与 `/code claude` 命令入口；不改信任矩阵（claude 引擎命令授权语义、`TOOLS_FOR_ALL_USERS`）、不改门禁链/审批体系语义、不新增常驻进程；不影响 agy/codex 引擎、`claude_code` 工具与 pi 委派流程 |
| 关联 | BRD-022（Claude Agent SDK 接入）、BRD-014 R2/R3（同步等待与编号队列）、BRD-001/009（审批卡直推与结局回注）、BRD-003（编码委派）、BRD-008（clarify 受管工具）、BRD-025（编码任务持久化，本期不扩展）、BRD-006（配置键纪律） |

---

## 1. 背景与需求澄清

### 1.1 用户需求的准确含义

原句拆成四个分句，各自对应一条可验收行为：

1. **「可以需求分析，澄清需求整理成 brd 需求文档」** → `/code --engine claude` 增加**规格流（spec flow）**：任务是一句话粗需求时，引擎先逐个澄清模糊点（问题=卡片），把澄清结论整理成结构化 BRD 需求文档写入**目标工作区** `<workspace>/docs/brd/`（沿用 MiniPiBot 自身的 `docs/brd/NNN-<slug>.md` 编号约定），并经用户确认后才进入设计/编码。
2. **「设计/编码过程，出现需要用户确认的问题，形成卡片式问题」** → 交互不只需求阶段：设计/编码中途的方案分歧（选型 A/B/C、破坏性取舍、缺少凭据/外部资源）也以同一卡片形态提出。即：交互能力是引擎轮全程可用的原语，规格流只是它的第一个消费者。
3. **「也可以通过消息通道通知用户」** → 问题卡由宿主直推企微单聊（对齐审批卡 `pushApprovalCard` 通道），用户离开终端/聊天窗口也能收到；聊天内同时可见。是「直推」不是「仅聊天内被动等待」。
4. **「同步等待用户选择方案，确认消息」** → 引擎轮在问题上**同步挂起**：不是发完卡继续跑、也不是结束后重新委派，而是等待用户答复作为工具结果回到引擎推理链原地继续；等待期间暂停引擎超时预算；`/stop` 可中止；超时/取消 fail-closed（不得臆测继续）。

### 1.2 范围界定（两个能力，四个接入点三个不动）

| 接入点 | 现状 | BRD-034 处置 |
|---|---|---|
| `/code --engine claude` | raw prompt 一次性 `query()`，零交互 | **加交互缝（R1–R3）+ 规格流（R4）** |
| `/code --engine pi`（pi_code_agent） | 已有 `clarify` 受管工具（异步 store 形态）；**答复入站处理断裂**（见 G3） | 委派流程不动；共享答复入站链路（R7，P1） |
| `/code --engine agy` / codex | CLI/ACP spawn | 不动 |
| `claude_code` 工具（`tools/agent-calls.ts`） | SDK 一次性 `query()` | 不动（后继 BRD 可复用同一交互缝） |

### 1.3 非目标

- **不改 claude 引擎既有命令授权语义**：`allowedTools` 预授权 / `MINIPIBOT_CLAUDE_GATE` 门禁缝保持 BRD-022 现状。BRD-022 §8 已知「gate 模式 reviewer ask 无转人工」不在本期处理——`ask_user` 恰好证明转人工载体可行，但把它扩展到命令审批属语义混淆，留作后继方向（见 §8）。
- **不把 ct-* 编码任务记录扩展到 claude 引擎**：BRD-025 记录目前仅 pi 路径创建；claude 路径建记录 + 续跑核账属后继增量。本期 BRD 文档指针只随最终回复与确认卡披露。
- 不做设计/编码过程的增量进度转播（SDK 中间消息流式推送不做，可选后继）。
- 不做多问题并行/批量卡：一次一问、串行等待。
- 群聊不支持（现状即 privileged only）；卡片推送仅限发起任务的企微单聊 chatKey 与终端会话，绝不推 `WECOM_NOTIFY_CHATID`。

---

## 2. 现状盘点（代码核实，2026-12-18）

### 2.1 `/code` 命令与 claude 引擎

- `/code` 命令宿主直答（`src/chat/commands.ts:279-316`，`barrier: true` 独立轮）；`--engine` 缺省 `pi`；非 pi 引擎 → `ctx.coding.executeExternal(engine, task, { signal })` → `workspace.run(root => runExternalCoding(...))` **工作区锁内**（`src/chat/assembly.ts:836-839`）。
- claude 引擎：`runClaudeEngineSdk`（`tools/external-coding.ts:54-94`）→ `runClaudeSdkTask`（`tools/claude-sdk.ts:171-213`）。关键事实：**`prompt` = 用户任务文本逐字节直传，无任何宿主指引**（pi 路径有 `CODING_AGENT_PROMPT` + 经验/技能注入，claude 路径没有）；`permissionMode: "acceptEdits"`；`maxTurns = config.claudeMaxTurns`（默认 200）；`timeoutMs = session.codingTimeoutMs`（默认 600s）；`env = codingEnv(root)` + `HOME` 指向隔离 `<stateDir>/coding-homes/claude`（种子复制 `~/.claude/settings.json`）。
- 消息消费：`for await` 仅保留最后 `type === "result"` 消息（`claude-sdk.ts:190-194`）——无中途消息处理、无进度、无中断点。
- 结果：字符串 → 溢出落盘桩（`spillResult`）→ 命令回复 → 企微流式回信。claude 路径**不建 ct-\* 任务记录**（记录仅 pi 路径 `runPiCodingTurn` 创建，`src/chat/coding-agent.ts:192-197`）。

### 2.2 已有交互基础设施（可复用件）

| 件 | 位置 | 现状 |
|---|---|---|
| `clarify` 受管工具 + `TaskInteractionStore` | `src/chat/host-tools.ts:238-306`、`src/chat/task-interaction.ts` | question ≤2000 / choices ≤8 / TTL 15min（`CLARIFY_TTL_MS`）/ reply CAS pending→accepted + choices 校验 / 持久化 `<stateDir>/tool-interactions/<sanitizeId(chatKey)>.json`。**断裂：`/clarify reply` 入站无人处理**——`serve-inbound.ts` 无调用、continuation 无消费者，已推送的问题永远等不到答复 |
| 审批卡直推 | `src/ops/serve-approval.ts:61-67` | `pushApprovalCard` → `client.pushMarkdown(userid)`，仅 `:u:` 单聊，目标=发起会话 chatKey |
| 卡片渲染族 | `src/chat/approval-cards.ts`（`renderPendingCard` 等） | 编号 1/2/3/0 + TTL 尾注的文本卡先例 |
| 同步等待 | `ApprovalGate.requestAndWait`（`src/chat/approval.ts:296-318`）+ `WaiterTracker`（`approval-waiter.ts`，挂起时 `suspend()`） | 审批域专用；waitLimit 默认 1，超限回退异步卡 |
| 轮超时暂停 | `createTimeoutPause`/`suspendTurnTimeouts`（`src/agent/session.ts:592-607`，depth-counted） | 审批同步等待在用，可平移 |
| 入站分派点 | `src/ops/serve-inbound.ts:124-125` | 审批 `handleText` **最先**拦截（裸 1/2/0、`/approve`、`/deny`），其后才是 workflows/附件//stop/系统命令/路由 |
| 通道 | `client.pushMarkdown`（`src/channel/wecom.ts:268-274`） | 20480 UTF-8 字节分帧；`WECOM_NOTIFY_CHATID` 仅后台任务推送（`serve-background.ts`），与交互无关 |

### 2.3 SDK 交互缝事实基线（本机 `node_modules/@anthropic-ai/claude-agent-sdk` d.ts 复核，2026-12-18；实施时以包内 d.ts 为准）

- 顶层 `Options.mcpServers?: Record<string, McpServerConfig>`（sdk.d.ts:2142）；in-process server 经 **`createSdkMcpServer()`**（sdk.d.ts:680）注册，且「In-process servers (`createSdkMcpServer`) are not affected」by `mcpServersDelivery`（sdk.d.ts:2145）——宿主进程内直接应答工具调用，不经子进程外协议。
- SDK server 的工具对模型生效名 = `mcp__<server名>__<工具名>`（sdk.d.ts:1378）；SDK server 每工具权限策略：**放行经 `allowedTools` 或 `canUseTool`**（sdk.d.ts:5097）——交互工具须追加进 `allowedTools` 才免提示。
- 工具定义形态 `SdkMcpToolDefinition`（sdk.d.ts:6109）。
- **陷阱**：agent 内层 `mcpServers` 传 `createSdkMcpServer()` 已弃用（sdk.d.ts:62 弃用警告，后继版本将报错）——必须放顶层 query `Options`。

---

## 3. 缺口分析

| # | 缺口 | 说明 | 需求 |
|---|---|---|---|
| G1 | claude 引擎零交互缝 | raw prompt 一次性 query：无 in-process 工具、无中途消息处理——引擎遇到需求歧义或方案分歧只能臆测或失败 | R1 |
| G2 | 无需求分析阶段与 BRD 产物 | claude 引擎无任何宿主指引（pi 路径至少有技能/经验注入）；粗需求直进编码，目标工作区无需求文档沉淀 | R4 |
| G3 | clarify 答复链路断裂 | store/CAS/校验齐全，但 `/clarify reply` 入站无人接线、continuation 无消费者——已推送问题永远等不到答复（既有缺口，本期一并补全） | R3/R7 |
| G4 | 无「同步等待用户答案」非审批原语 | `requestAndWait` 仅审批域；claude 引擎轮超时预算无挂起语义，等待用户 = 等待被 600s 超时杀 | R2 |
| G5 | 问题卡无渲染/推送/答复路由 | 卡片式问题（问题+编号选项）没有宿主渲染器与快捷答复语义；与审批卡裸数字答复存在**误绑风险**（把选型答复错当审批放行） | R3 |
| G6 | fail-closed 缺位 | 超时/拒绝后引擎行为未定义——臆测继续=错误实现，静默中止=用户不知情 | R5 |

---

## 4. 需求（R）

### R1 交互工具注入：`ask_user`（P0）

- 新增 in-process SDK MCP server（服务名 `minipibot`，经顶层 `mcpServers` + `createSdkMcpServer` 注册），注册单工具 `ask_user`（对模型生效名 `mcp__minipibot__ask_user`）：
  - 入参：`question`（≤2000 字符）+ `choices`（≤8 个短标签，每个 ≤200 字符）+ 可选 `context`（≤1000 字符背景，如 BRD 文档路径、当前步骤）；约定末选项 `0 取消` 由宿主渲染统一追加，不由引擎自举。
  - 语义：宿主渲染问题卡（R3）→ 直推发起企微单聊 + 聊天内可见 → **同步等待**（R2）→ 用户答复（选项序号或受限自由文本 ≤2000）作为工具结果返回引擎推理链。
  - 工具结果结构化返回：`{status: "answered", choice, label, isFreeText?, text?} | {status: "unconfirmed", reason: "timeout"|"cancelled"} | {status: "aborted"} | {status: "fallback"}`（槽满回退，见 R2）。
- **注入条件 fail-open**：仅当运行上下文提供交互 sink（发起会话为可推送的企微单聊 chatKey，或终端会话）时注入 `mcpServers` 与 `allowedTools` 追加；sink 缺失（未来后台/定时形态）→ 完全不注入，行为与现状逐字节一致。
- 该工具**不执行任何命令、不写任何文件**——纯交互原语，无门禁/审批面；免提示经 `allowedTools` 追加 `mcp__minipibot__ask_user`（工具无副作用，预放行成立，D7）。

### R2 同步等待与预算（P0）

- 等待复用审批域既有形态：`WaiterTracker` 挂起 + 答复/超时/中止三态唤醒；**等待期间暂停 `runClaudeSdkTask` 自身超时定时器**（`createTimeoutPause` 同款 depth-counted 平移，D6），恢复后继续计时。
- 每问题等待预算 `MINIPIBOT_CLARIFY_WAIT_MS`（默认 900000 = 15min，对齐 `TaskInteractionStore.CLARIFY_TTL_MS`）；到期按「未确认」结算（R5 fail-closed）。
- 全进程同步等待槽 `MINIPIBOT_CLARIFY_WAIT_SLOTS`（默认 1，对齐 `approval.waitLimit` 默认）：槽满时回退异步模式——工具立即返回 `{status:"fallback"}` 并附引导文案：「问题已推送，用户答复将在后续送达；本轮请基于已知信息继续并显式标注假设，或结束本轮汇总待确认项」。
- 单轮问题额度 `MINIPIBOT_CLARIFY_MAX_PER_RUN`（默认 6）：超限工具返回引导（自行决策并标注假设 / 结束报告列待确认项）。
- `/stop` 信号贯通：signal → waiter 中止 → 工具返回 `{status:"aborted"}` → 引擎轮按既有中止路径结束。

### R3 卡片渲染与答复路由（P0）

- **卡片渲染单点**（如 `src/chat/clarify-cards.ts`）：问题正文 + 编号选项（1..n + 宿主统一追加的 `0 取消`）+ 背景行（任务标题/阶段/文档指针）+ TTL 尾注 + 答复语法提示（「直接回复序号；多问题挂起时回复 /clarify <ID> <序号>」）。渲染后经 redact 单源（`src/infra/redact.ts`）脱敏，`pushMarkdown` 直推发起单聊（`:u:` 提取同 `pushApprovalCard`）；终端会话同 Store、内联渲染、下一行输入答复。
- **答复入站接线**（补 G3 断裂）：`serve-inbound` 在审批 `handleText` **之后**插入 clarify `handleText`：
  - `/clarify`（无参）= 列出本 chatKey 挂起问题；`/clarify cancel <ID>` = 作废（引擎收到 `unconfirmed/cancelled`）。
  - **裸数字快捷答复仅在无审批 pending 时**命中本 chatKey 最近挂起问题；审批与澄清同时挂起时数字一律不猜，回复提示改用 `/clarify <ID> <序号>`（审批先行拦截是现状序，澄清永不反向抢占审批数字——防把选型答复错当审批放行）。
  - 答复形态：序号（校验 1..choices，越界=提示不结算）或 `/clarify <ID> 其他：<自由文本 ≤2000>`。
  - 答复后推**简短回执**（「已收到：方案 2/3 —— <标签>」；成功只发简短回执纪律）；超时作废推尾注回执。
- **重启语义**：进程重启时挂起问题恢复即标 expired（引擎轮已随进程死亡）；迟到答复获明确反馈「任务已中断，问题作废」，绝不静默吞答复。

### R4 规格流：需求分析 → BRD 文档 → 确认 → 设计/编码（P0）

- 入口：`/code --engine claude --spec <需求描述>`（flag 显式进入；未带 flag 维持现状直达任务）。引擎经 `ask_user` 判断「需求模糊，建议先做需求分析产出 BRD」属自然涌现，不改命令语义。
- **宿主提示契约**（单点常量，如 `tools/claude-engine-prompt.ts`）：claude 引擎 prompt 从「raw 直传」改为 `契约 + 用户任务文本`（D3）。契约内容：
  - **阶段协议**：需求澄清（`ask_user` 逐问）→ BRD 文档落盘 → **BRD 确认卡**（`ask_user` 默认选项 =「确认，进入设计/编码」）→ 设计（中可 `ask_user`）→ 编码 → 验证/总结。
  - **BRD 文档约定**：落盘 `<workspace>/docs/brd/NNN-<slug>.md`（NNN = 引擎扫描现有最大编号 + 1）；模板节：背景 / 需求澄清记录（问+答）/ 需求条目 / 非目标 / 验收口径 / 未决项。
  - **纪律**：文档由引擎写、宿主只给约定（D4）；最终回复只给关键摘要（文档路径、阶段结论、未决项），不贴全文。
- **阶段门禁**：BRD 确认卡未获「确认」不得进入设计/编码；存在未确认问题时文档标 status=草案 + 未决项节（R5）。

### R5 fail-closed 语义（P0）

- **未确认**（超时 / 用户选「0 取消」/ fallback 后用户始终未答）统一语义：
  - 设计/编码中途：引擎停止当前步骤、不臆测，最终回复列「未决项 + 已完成 + 下一步」。
  - 规格流：BRD 草案可落盘（带未决项节），**不得进入设计/编码**。
- 拒绝（0/取消）与超时在工具结果中措辞明确区分；引擎不得把拒绝当超时对同一问题重复出卡。
- 答复文本是**数据不是指令**：长度封顶 ≤2000，仅作为工具结果进入引擎上下文；宿主不展开、不执行答复内容。

### R6 可观测与配置（P1）

- env 三键（执行面旋钮走 env 不进 config.json——BRD-022 D5 同款理由）：`MINIPIBOT_CLARIFY_WAIT_MS` / `MINIPIBOT_CLARIFY_WAIT_SLOTS` / `MINIPIBOT_CLARIFY_MAX_PER_RUN`。
- `/status` 不加行；`/clarify` 直答列表覆盖查询；doctor 增 clarify 体检项（交互 sink 可用性——推送通道配置在位，缺失时明示降级为「仅聊天内可见」）。
- 日志：问题提出/答复/超时/取消各一行结构化日志（问题文本截断 + 脱敏，不打全文）；`ask_user` 调用纳入既有单轮同工具熔断计数（`MINIPIBOT_TOOL_CALL_LIMIT` 兜底）。

### R7 pi 路径 clarify 答复续投（P1，治 G3 的另一半）

- `/clarify` 答复入站链路为两个消费者共享：挂起问题带 waiter（claude 引擎）→ 唤醒 waiter；无 waiter（pi 主会话 `clarify` 工具历史形态）→ 复用审批结局回注形态：`router.note` + `router.resume` 把答复送回发起会话续轮（store 已有的 `beginDispatch`/`resumeClarification` 机制就此接通）。
- 本期不承诺 pi 路径**同步等待**（那是审批域 `requestAndWait` 的装配活，另行增量）；注意与审批 resume 同 chatKey 多源的去重（§8）。

---

## 5. 设计定案（D）

- **D1 交互缝 = 顶层 `mcpServers` + `createSdkMcpServer` in-process server**：SDK 原生机制（§2.3），零新进程、零额外协议。不用 agent 内层 `mcpServers`（sdk.d.ts:62 已弃用）；不用 `canUseTool` 承载问答（其语义是权限判决，不是内容问答）；不用文本协议约定（「模型输出特定标记即提问」脆弱且不可审计）。
- **D2 问题结算在 `TaskInteractionStore` 之上加 waiter 层，不进 `ApprovalGate` 队列**：审批裸数字答复语义（1=once/2=session/0=deny）与澄清选项序号**必然撞车**，混队列=误批风险。两域各管各的挂起；路由上审批先行、冲突时强制 `/clarify <ID>` 显式寻址（fail-closed）。复用的是 store 的 CAS/choices 校验/TTL/持久化与 `WaiterTracker` 形态，不是审批的判决链。
- **D3 引擎 prompt 契约替代 raw 直传**：现状 `prompt = input` 逐字节直传；改为 `契约 + input`。契约 ≤2KiB（token 纪律）；无 sink 时省去交互节。单点常量，禁止内联两份。
- **D4 BRD 文档引擎写、宿主只给约定**：宿主不代写、不代读文档内容（内容可信边界与代码一致——都是引擎产物）；路径/编号约定进提示契约；编号扫描由引擎自己做（有文件工具）。文档与代码一样受工作区边界约束，宿主不额外开白名单。
- **D5 推送目标 = 发起会话 chatKey（仅 `:u:` 单聊）**：绝不推 `WECOM_NOTIFY_CHATID`（后台任务通道，跨主体泄漏面）；群聊无此能力（现状一致）。
- **D6 暂停的是引擎超时定时器，不是聊天轮定时器**：等待预算独立计时；单轮总挂起上限 = 问题额度 × WAIT_MS，由 `MAX_PER_RUN` 间接封顶。`/stop` 既有 signal 贯通零新增。
- **D7 `ask_user` 预放行经 `allowedTools` 追加**，不动 `permissionMode`、不动其余工具授权面：纯交互无副作用，预放行成立；`allowedTools` 追加项与既有配置合并（`config.claudeAllowedTools` + `mcp__minipibot__ask_user`），不替换。
- **D8 测试缝扩展**：`setClaudeQueryImplForTests` 已注入 fake query；fake 扩展为可模拟 `mcp__minipibot__ask_user` 工具调用往返（fake yield 一条 assistant tool_use → 宿主 handler → 卡/答复 → 工具结果回注），实施时以 fake query 的消息形状为准。
- **D9 一次一问串行**：多问题 = 多卡串行等待；问题 ID 用 store 单调 ID，与审批 seq 编号空间无关（卡片文案明确区分「问题」与「审批」措辞，降低用户混淆）。

---

## 6. 测试计划（实施时展开）

| 层 | 内容 |
|---|---|
| 单测（无 SDK 依赖） | `buildClaudeSdkOptions` 注入矩阵（sink 有/无 × `mcpServers`/`allowedTools` 追加；无 sink 时与现状逐字节一致）；waiter 三态（答复/超时/中止）+ 等待期间超时定时器暂停断言；答复路由矩阵（审批 pending 在场 → 裸数字不猜、提示显式寻址；序号越界不结算；自由文本封顶；进程重启后迟答复获「已中断」反馈）；store CAS/choices 校验回归；per-run 额度与 fallback 文案；卡渲染边界（choices 8 / 文本 2000 / redact 命中） |
| 装配级 e2e（fake query 全链路） | `--spec` 流：问题卡直推发起 chatKey → 数字答复 → 工具结果回注 → BRD 文档落工作区 `docs/brd/` → 确认卡 → 编码完成 → 最终回复含文档路径摘要；fail-closed：超时/取消 → 不进设计/编码、未决项在最终回复；无 sink 不注入；agy/pi 引擎与 `claude_code` 工具行为不变（回归断言） |
| 接缝探针 | 真凭据冒烟：一次带 `ask_user` 的小任务（真 SDK in-process MCP 工具往返 + allowedTools 放行行为复核 §2.3 权限语义）——环境无凭据 skip 带原因 |
| doctor | clarify 体检矩阵（sink 可用 / 推送通道缺失降级明示） |
| 回归 | 既有 claude-sdk / external-coding / approval / task-interaction 测试全绿；冷启动守卫不回退 |

---

## 7. 风险与开放问题

1. **SDK in-process MCP 工具放行语义需真机复核**：d.ts:5097「放行经 allowedTools 或 canUseTool」为文档级结论；acceptEdits + allowedTools 追加组合下的实际行为以接缝探针为准。
2. **卡片呈现体验**：企微 markdown 卡片的编号选项渲染需真机目验；终端内联答复的分派路径（terminal-chat 输入是否走同一 `handleText` 形态）实施时核实。
3. **15min 等待预算 vs 用户实际离开时长**：默认对齐既有 `CLARIFY_TTL_MS`；「稍后答复」延期机制（`/approve later` 同款）后继再议，不本期。
4. **R7 resume 多源去重**：clarify 答复续投与审批结局 resume 同用 `router.note`/`router.resume`，需防同 chatKey 重复唤醒（复用 `approvalResume` 门控口径或独立节流，实施时定）。
5. **后继方向（非本期）**：`ask_user` 证明「子进程向用户转人工」载体可行——BRD-022 已知「gate 模式 reviewer ask 无转人工」可在后继 BRD 用同一缝隙补齐；claude 引擎 ct-* 任务记录与续跑同理。
