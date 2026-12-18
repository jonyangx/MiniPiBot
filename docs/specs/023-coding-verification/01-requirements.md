# 需求分析：编码执行与验证闭环（BRD-023）

> 变更身份：CHANGE_ID=023-coding-verification | TRACK=brd（复核维持） | 风险档=Standard（复核维持，含升档观察项） | DOMAIN_ID=002-coding（复核维持）
> 修订标注：**GATE1-R1 返工轮 1 定向修订**（2026-12）——按 QA 驳回 QA-1/QA-2 补：FR-1 验收态 partial/blocked 专属 AC（AC-16/AC-17）、FR-3 检查级终态→验收态聚合映射表；同步修订 AC-1/AC-3/AC-7/AC-8 表述。其余 FR/AC/章节与首轮文本一致，身份未变。

## 0. 身份复核结论

- **TRACK=brd**：BRD-023 描述的是编码委派交付行为变化（新增交付验收状态、`project_verify` 工具、证据绑定、定向修复、交付报告、受管上下文核对），属业务功能/行为变化，非纯技术 NFR/重构。初判正确，维持 `brd`，不写「方案设计」节（TRD 才必填）。
- **DOMAIN_ID=002-coding**：编排者新设「编码委派/执行域」，覆盖编码子会话、工作单、`/code pi`、验收证据。与既有 `001-tools`（受管工具体系域）的边界：`001-tools` 管「模型可调用能力的注册/发现/调用/授权/审计/执行面通用管道」；本域管「编码交付这一业务语义——会话结束态 vs 交付验收态、验证证据与修复闭环、工作单阶段推进」。`project_verify` 复用 `001-tools` 的受管调用/审计/审批管道，但语义归本域。归属正确，维持 `002-coding`，不自取号。
- **风险档=Standard**：证据——① 触及共享模块：`src/chat/coding-agent.ts`（pi_code_agent 委派入口）、`src/chat/task-workorder.ts`（工作单推进）、`src/chat/assembly.ts`/`src/agent/tool-catalog.ts`（工具注册/装配单点）；② 跨模块传导：新增状态语义穿过委派→工作单→交付报告三条链路；③ 引入新宿主能力 `project_verify` 需经受管调用管道（审批/审计/门禁）接入。无 Strict 信号（不做数据迁移，不变更公共 API 契约，不涉及不可逆操作/事务一致性/跨系统——验证命令仍是本机确定性执行，不新增网络外部系统）。初判正确，维持 `Standard`。
  - **升档观察项**：若后续方案决定 `project_verify` 的结果回写为**跨会话可查询的公共契约**、或验证命令允许**外部引擎/远端系统代为执行**（跨系统），应升为 Strict 并补 GATE1 终审。本需求文档按 Standard 写，升档信号记入 §7 待确认 Q7。
- **路径变体**：BRD × Standard → 完整路径（SA∥TA-C → GATE1 → DA(设计)∥TA-D → GATE2 → DA(实现) → TA-E → TA-F → GATE3），与本工序任务头一致。

## 1. 背景与目标

现状证据（只读抽查）：

- `src/chat/coding-agent.ts` `runPiCodingTurn` 返回 `{status: "ok"|"failed"|"cancelled"|"timed_out", text}`；`status:"ok"` **仅由模型返回非空文本判定**（`if (answer.text) return { status: "ok", ... }`），与测试是否真实执行、是否通过完全无关。这正是 BRD §1 所述缺陷。
- `src/chat/task-workorder.ts` `defaultRunPhase` 把 `turn.status !== "ok"` 视为 `failed`，`orchestrate` 据此推进 `currentPhase`；阶段推进只区分「文本回复/无文本」，不区分「已验证/验证失败/部分完成」。
- `src/chat/assembly.ts` 中 `pi_code_agent`、`delegate_task`、`/code pi`（`resource.coding.runPi`）三条入口共用 `runPiCodingAgent` 系委派，均持有受管上下文（`chatKey`/`subject`/`entry`/`bashGate`/审批 envelope）；`src/agent/tool-invocation.ts` 已实现受管调用收口（callId→审计→授权→审批→dispatch→终态结算），`src/agent/tool-catalog.ts` 提供稳定 ID 目录与 exposure 投影。
- `src/chat/self-repair/gate.ts` 已有宿主确定性门禁（`runGateChecks`：`npm run build` → `npm test -- --test-concurrency=1`，记录 `cmd/ok/durationMs`，失败摘录脱敏限长）；`src/chat/self-repair/verify.ts` 已有 `runVerifySuite`、`verifyTimeoutS`、定点测试文件选择——可复用为 `project_verify` 的执行骨架，但两者是**自修专用**，本需求要把验证能力抽成编码交付可复用的宿主工具，不改变自修既有语义。
- `src/ops/task-acceptance.ts` 已有 `validateResultChecks`（定时任务结果规则校验，fail-closed）；`src/infra/spillover.ts` 已有长输出落盘 + stub 机制；`src/ops/serve-background.ts` 已有后台常驻服务装配——复用而非重造。

**目标**：让编码委派的「会话自然结束」与「交付可验收」成为两个正交状态；验证由宿主据实执行并记录可核对证据；证据绑定变更快照并在变更后失效；失败可在预算内定向修复且不降低验收标准；三条受管入口的调用可用 callId 对账；交付报告如实列出已验证/未验证项。

## 2. 功能需求

### FR-1 会话结束态与交付验收态分离

作为管理员/终端操作员，在编码委派（pi_code_agent / /code pi / 工作单阶段）完成后，我期望系统返回**两个独立维度**：

- `sessionStatus`（会话结束态）：沿用现有 `ok`/`failed`/`cancelled`/`timed_out` 语义，表示子会话如何结束（是否非空回复、是否被 /stop、是否超时）。
- `acceptanceStatus`（交付验收态）：`verified`（已验证）/ `verification_failed`（验证失败）/ `partial`（部分完成）/ `unverified`（未验证）/ `blocked`（阻塞）/ `cancelled`（取消）/ `timed_out`（超时）。由宿主根据验证执行结果判定，**不得由模型自报**。

判定优先级（宿主确定性规则）：先判 `sessionStatus` 终态（cancelled/timed_out/failed → 验收态取同值，无验证执行）；`sessionStatus=ok` 时才依据 FR-3 的验证证据与 **FR-3 聚合映射表**判定七个验收态。两值边界（GATE1-R1 划定）：`blocked`＝验证**未能实际执行**（审批拒绝/权限被拒/环境阻塞——检查级 `approval_denied` 恒聚合到 blocked）；`verification_failed`＝验证**已实际执行**且有检查退出非零。`partial`＝部分所需检查已执行且通过、其余未完成且无执行失败。工作单仅在阶段验收态满足该阶段要求（默认 verified；partial 仅按 §7 Q5 显式批准方案才可推进）时推进 `currentPhase`。

### FR-2 `project_verify` 宿主验证工具

作为管理员/终端操作员，我期望有一个宿主提供的 `project_verify` 能力，按任务执行已配置的构建/类型检查/Lint/测试：

- 命令来源优先级：管理员配置（`config.json` 或项目配置中的 verify 命令集）> 显式批准的方案（工作单/计划信封）；**自动检测到的项目脚本（package.json scripts 等）只作为候选，必须经配置或批准后才执行**。
- 宿主为每步记录：命令、工作区（realpath 归一）、退出码、耗时（ms）、检查范围（build/typecheck/lint/test 或自定义标签）、受控日志引用（spillover 文件桩或受管结果 ID）。
- 未配置命令、检查被跳过时，回执必须给出可读原因与实际覆盖范围（不能静默记为通过）。
- 命令继续经过现有审批、限时（`verifyTimeoutS`/`codingTimeoutMs`）与中止（`/stop`）链路，不绕过 bash 门禁与敏感/硬拒扫描；受管调用走 `tool-invocation.ts` 收口。

### FR-3 验证证据绑定与过期判定

作为工作单/交付报告消费者，我期望每条验证结果与「被验证的变更」绑定：

- 执行验证前对目标工作区取变更指纹（受控：文件路径 + 内容 hash，或 git diff 摘要；不泄露内容本身到日志），作为证据的 `subjectDigest`。
- 验证后若相关文件再次被修改（指纹不匹配），原结果标为 `stale`（过期），交付报告不得把过期结果当作当前变更的通过证据；需重新执行验证。
- 结果据实呈现：测试未运行（`not_run`）、工具返回失败（`tool_error`）、验证超时（`timed_out`）、审批拒绝（`approval_denied`）各为独立可区分终态，禁止把其中任何一项折叠为「已通过」。

**检查级终态 → acceptanceStatus 聚合映射（GATE1-R1 补，宿主确定性；AC 覆盖矩阵锚点）**

检查级终态四值（`not_run`/`tool_error`/`timed_out`/`approval_denied`，另含通过 `pass` 与执行失败 `exec_failed`＝命令已启动且退出非零）是证据/报告层呈现；验收态七值是其宿主聚合投影。聚合按以下优先级自上而下，第一个命中即止（会话级终态见 FR-1，恒优先于本表）：

| 优先级 | 检查级终态组合（对所需检查全集） | acceptanceStatus | 宿主判定条件与下游行为 |
|---|---|---|---|
| A1 | 存在任一 `approval_denied` | **blocked** | 验证未实际执行即被拒：不启动修复循环（FR-4 权限被拒停止条件）；报告给出拒绝原因与「批准后重验」指引；工作单停在当前阶段。边界：凡「未实际执行」的权限/环境类阻塞归 blocked，绝不折叠为 verification_failed |
| A2 | 全部 `pass` 且证据未过期（无 stale） | **verified** | AC-3；报告逐条列出通过检查 |
| A3 | 存在任一 `exec_failed`（实际执行且退出非零） | **verification_failed** | 失败优先于 partial——已发现负面证据；报告列失败检查与已通过检查；触发 FR-4 修复循环（AC-8） |
| A4 | 无 `exec_failed`、存在 ≥1 `pass`、其余为 `not_run`/`timed_out`/`tool_error` | **partial** | 部分完成：工作单默认不推进（仅 §7 Q5 显式批准方案可推进）；报告列已通过项与其余项的可读原因 |
| A5 | 全部为 `not_run`/`timed_out`/`tool_error`（无 pass、无 exec_failed） | **unverified** | 无可判定证据（机制故障/超时/未运行不构成验证）；AC-4 语义；报告列各项终态与原因 |

映射细则：`tool_error`＝命令/工具**未能正常执行**（异常、无法启动、崩溃，无有效退出码），归未完成（A4/A5），不计入 `exec_failed`；`timed_out`（检查级）＝该检查未在限内完成，归未完成（A4/A5），报告层独立标注超时终态；同一工作单阶段存在多个检查时逐项判定后按上表聚合。证据 stale 的处理不变（AC-6：过期证据不得作为通过证据，须重验）。

### FR-4 验证失败后的定向修复与停止条件

作为管理员/终端操作员，当验证失败时，我期望在剩余预算内做定向修复：

- 默认最多 2 次修复尝试（预算可配置，且不得超过工作单/委派的剩余总预算）。
- 修复内容由模型提出，但**仍走现有门禁**（bash 白名单/审批链/敏感硬拒/沙箱不变量）；**验收规则及检查覆盖范围不能由模型自行调低**（不能删测试、改断言、缩小检查范围来换取通过；宿主在每轮修复后复核配置/批准的方案未被模型篡改）。
- 停止条件（任一即停，保留现场与诊断记录并给出缓解建议）：相同失败指纹重复出现（定义见 §7 Q3）、权限被拒、用户取消、环境阻塞（依赖缺失/网络不可达/超时）、预算耗尽。
- 修复轮次、每次失败指纹、停止原因写入诊断记录，供 §R6 报告与后续诊断复用。

### FR-5 受管调用上下文核对

作为审计/运营方，我期望 `pi_code_agent`、`/code pi`、工作单三条入口在涉及读写/补丁等受管操作时：

- 入口传递的受管上下文（`chatKey`、`subject`、`entry`、`taskId`、审批 envelope/plan、bashGate）在委派子会话中执行工具时**不丢失**，每个受管动作产生可核对的 callId 与审计终态（requested → started → succeeded/failed/rejected/cancelled 等）。
- 工具调用失败、用户取消、审批拒绝必须有**可区分的终态**，不得结算为成功；受管调用上下文缺失时 fail-closed（拒绝执行，不裸跑工具）。
- 通过集成测试（test/e2e-coding.test.ts 或新增 e2e）加装配级断言：工具可见性 + system prompt 内容 + 至少一条「有受管上下文的读写/补丁操作 → callId 审计终态可核对」断言；库接缝单测不单独算数。

### FR-6 交付报告

作为管理员/终端操作员，我期望每次编码交付输出结构化报告，至少列出：

- 工作区路径；
- 变更摘要（文件清单 + 一句话用途，可由模型产出但宿主标注来源）；
- 实际验证结果（逐条检查的命令/退出码/耗时/覆盖范围/证据引用/是否过期）；
- 未验证项（含未执行检查及原因、被跳过项、过期证据对应的变更）。
- 长检查日志复用后台作业与结果分页（`tool_result_read`/spillover stub 模式），报告正文只放受控引用与摘要，不内联大段原始日志。
- 失败报告复用现有异常解释能力（`readableError`/异常解释文案），保留脱敏后的诊断信息。

## 3. 非功能需求

- **NFR-1 装配不变量**：最小装配（`src/agent/session.ts` `noExtensions/noSkills/...`、内建工具全关、codemode 按配置）不可回退；`project_verify` 作为宿主工具经 `customTools`/受管目录单点注入，不绕过 tool-catalog/tool-invocation。
- **NFR-2 安全**：TypeScript erasable 语法（禁 enum/namespace/参数属性）；bash 白名单不经 shell、敏感/硬拒先行且不可经审批放行、审批链不可绕过；验证命令从配置或批准方案取得，模型不能在运行期改命令集或检查范围（FR-4）。
- **NFR-3 资源纪律**：验证日志受控落盘（`spillover` 3 天过期 + 阈值），验证证据记录有界（只存摘要/引用，不存全量 diff/日志）；长检查走后台作业不阻塞会话轮；Pi 4 上多检查串行或受并发上限约束（≤ 现有并发槽语义）。
- **NFR-4 可观测与可核对**：每个验证步骤有 callId/审计终态、耗时与退出码；`/status` 或 doctor 可选暴露 `project_verify` 可用性（本期非强制）；诊断事件脱敏（复用 `redactText`/`emitDiagnostic`）。
- **NFR-5 兼容性**：现有 `runPiCodingAgent` 字符串返回入口保持可用；新增结构化结果以**附加返回字段或新入口**形式提供，不破坏 `pi_code_agent` 工具现有文本契约与工作单现有字段；未配置验证命令的部署维持现状行为（unverified，不阻塞）。
- **NFR-6 测试**：集成能力须在 `test/e2e*` 加装配级断言（工具可见性 + system prompt）；单测覆盖指纹/过期判定、状态映射、停止条件、审计终态；构建测试命令 `npm run build` / `npm test` / `node --experimental-strip-types --test test/<file>`；不依赖真实企微/真实 LLM 计费端点（fake transport/loopback）。

## 4. 验收标准

- **AC-1（FR-1）**：给定子会话返回非空文本但验证命令退出非零（检查级 `exec_failed`），当消费委派结果时，按 FR-3 聚合映射 A3，验收态必须为 `verification_failed`，`sessionStatus` 仍可为 `ok`；需要测试通过的工作单阶段必须停在当前阶段（`currentPhase` 不前进），并进入 FR-4 修复判定。
- **AC-2（FR-1）**：给定子会话被 /stop 中止或超时，验收态分别为 `cancelled`/`timed_out`，且不得执行验证。
- **AC-3（FR-2）**：给定配置了两项检查且均通过（全部 `pass`、无 `approval_denied`/`exec_failed`）、验证后无文件再修改，当执行 `project_verify` 时，按聚合映射 A2，回执逐条列出通过检查的命令/工作区/退出码=0/耗时/范围/证据引用，验收态为 `verified`。
- **AC-4（FR-2）**：给定未配置检查命令，当执行 `project_verify` 时，回执给出「未配置」可读原因与实际覆盖范围=0，验收态为 `unverified`，**不得**判为 `verified`；检查被跳过、审批拒绝、超时各有独立可读原因文案。
- **AC-5（FR-2）**：给验证命令含敏感目标或硬拒模式，当经 `project_verify` 执行时，宿主拒绝且不执行，返回敏感/硬拒原因；审批链不可放行。
- **AC-6（FR-3）**：给定验证通过后相关文件被再次修改，当生成交付报告时，原验证结果标为 `stale`，报告不得把它列为当前变更的通过证据；重新验证后指纹更新。
- **AC-7（FR-3）**：给定测试未运行/工具返回失败/验证超时/审批拒绝四种情形，当呈现结果时各自有独立检查级终态标识（`not_run`/`tool_error`/`timed_out`/`approval_denied`），无一被折叠为通过；且按 FR-3 聚合映射投影到验收态：`approval_denied`→`blocked`（A1）、`tool_error`/`timed_out`/`not_run` 单独出现→`unverified`（A5）、与 `pass` 并存→`partial`（A4），逐项可核对。
- **AC-8（FR-4）**：给定验证失败（聚合映射 A3：存在 `exec_failed`）且预算≥2，当启动定向修复时，最多执行 2 次修复轮；每轮修复后按 FR-3 聚合映射重判验收态（修复后全部 `pass` 且无 stale → `verified`）；第 2 次仍失败即停止，保留工作区与诊断记录，报告含缓解建议。`approval_denied`/环境阻塞不触发修复轮（按 FR-4 停止条件直接停）。
- **AC-9（FR-4）**：给定修复轮中模型尝试删除测试/改断言/缩小检查范围，当工具调用到达时，宿主门禁拒绝并记诊断；验收规则与覆盖范围不被调低。
- **AC-10（FR-4）**：给定相同失败指纹第二次出现、或权限被拒、用户取消、环境阻塞任一，当修复循环判定时立即停止，给出对应停止原因终态。
- **AC-11（FR-5）**：给定三条入口各执行一次含读写的委派，当查询审计时，每个受管操作可用 callId 对账到正确终态；工具失败/取消/审批拒绝分别呈现可区分终态，无一记为成功。
- **AC-12（FR-5）**：给定受管上下文缺失的委派入口，当执行受管操作时，工具拒绝执行（fail-closed），不裸跑。
- **AC-13（FR-5）**：集成测试断言 `pi_code_agent` 工具可见且 system prompt 含其路由规则；新增至少一条「受管读写→callId 审计终态」e2e 断言；`npm run build` 干净、`npm test` 全绿。
- **AC-14（FR-6）**：给定一次含长检查日志的交付，当生成报告时，正文只含受控引用/摘要，长日志经 spillover 或后台作业分页获取；报告字段齐全（工作区/变更摘要/实际验证结果/未验证项）。
- **AC-15（FR-6）**：给定验证失败，当生成报告时，复用异常解释能力给出可读失败原因，诊断信息经脱敏后保留。
- **AC-16（FR-1/FR-3，GATE1-R1 补 `partial` 专属锚点）**：给定所需检查集 3 项，其中 2 项实际执行通过（`pass`）、1 项未执行（`not_run`），且无 `exec_failed`/`approval_denied`，当宿主聚合时，按 FR-3 映射 A4 判定验收态为 `partial`；工作单阶段默认停在当前阶段（仅 §7 Q5 显式批准方案才可推进）；交付报告必须列已通过 2 项的完整证据与未执行项的可读原因。
- **AC-17（FR-1/FR-3，GATE1-R1 补 `blocked` 专属锚点）**：给定任一检查因审批被拒呈现检查级 `approval_denied`（或环境阻塞/权限被拒使验证无法实际执行），当宿主聚合时，按 FR-3 映射 A1 判定验收态为 `blocked`，不得计为 `verification_failed`；修复循环不启动（FR-4 权限被拒停止条件）；验证命令后端执行 0；报告给出拒绝/阻塞原因与「批准或修复环境后重验」指引；工作单停在当前阶段。

## 5. 边界与异常场景

| 场景 | 期望处理 |
|---|---|
| 空任务 / 空命令 | 拒绝并返回可读提示（`pi_code_agent` 已有空 task 拒绝；`project_verify` 空命令集按 AC-4 处理） |
| 工作区被其他委派占用（workspace.run 锁忙） | 沿用现有 lock-retry → paused 语义，不绕过锁执行验证 |
| 验证中用户 /stop | 中止验证与修复循环，终态 cancelled，保留现场；不得把已跑部分记为通过 |
| 验证超时 / 单检查超时 | 每检查独立限时 + 总预算；超时终态 timed_out，记录已跑范围与未跑范围 |
| 审批拒绝 / reviewer ask fail-closed | approval_denied 独立终态，工具后端执行 0；不重试同一被拒命令 |
| 并发多委派验证 | 共享并发槽（默认 1，满即拒不排队）与 workspace 锁串行；证据指纹按各自工作区隔离 |
| 验证后文件被外部进程修改 | 指纹校验发现不匹配 → stale（同 AC-6） |
| 配置/批准的方案被模型在运行期篡改 | 宿主复核配置/方案快照，拒绝并记诊断（同 AC-9） |
| 多字节/非 UTF-8 日志 | spillover 落盘按字节截断 + 脱敏，报告只放引用 |
| 无项目配置且无批准方案（首次使用） | unverified + 可读原因，不阻塞交付，提示管理员配置 verify 命令 |
| 外部引擎（claude/agy/codex）返回文本 | 本期不标注外部引擎同类状态（范围外）；若其工具动作进入受管链，仍按 FR-5 收口 |
| Windows / macOS 平台 | 复用 platform 抽象与 gate-only 沙箱语义；验证命令经白名单/审批；不引入 shell |

## 6. 范围外

- `dependency_inspect`、`performance_profile`、`diagnostics_read` 扩展（后续 BRD-024~027 另开批次）。
- 外部引擎（claude/agy/codex）的「同类验收状态标注」——本期仅 Pi 编码子会话及复用该委派的入口。
- 把验证状态提升为跨会话/跨主体可查询的公共 API 契约（若需要则升 Strict 另立变更）。
- 修改最小装配不变量、内建工具策略、bash 白名单不经 shell 的语义。
- 真实企微联通、真实 LLM 计费端点测试；依赖外网/真实 provider 的验证命令（测试用 fake transport/loopback）。
- 工作单之外的任务调度/定时验证（现有 `task-acceptance.ts` 语义不变）。
- develop 整合与代码提交（本工序只写需求文档与 context.json，代码在 worktree 分支 feature/023-coding-verification）。

## 7. 待确认问题（附建议默认方案）

- **Q1 `project_verify` 的暴露形态**：作为独立宿主工具（`minipibot/project_verify`，deferred/direct？）还是只作为内部原语由 `pi_code_agent` 调用？**建议默认**：注册为工具目录条目 `minipibot/project_verify`（group=coding，exposure=deferred），仅管理员/终端 operator 可见；模型可经 tool_search 激活调用，宿主收口审计；普通单聊/群聊不可见。
- **Q2 验收态与 `sessionStatus` 的对外字段命名/落点**：附加到 `runPiCodingTurn` 返回值、还是新建 `DeliveryResult` 结构？**建议默认**：扩展 `runPiCodingTurn`/`runPiCodingAgent` 的返回对象（附加 `acceptance` 字段并保留 `text`/`status`），保持既有字符串入口兼容；工作单记录新增 `acceptanceStatus` 字段（持久化 JSON 兼容旧记录缺省为 `unverified`）。
- **Q3 失败指纹定义**：如何判定「相同失败指纹」？**建议默认**：`命令标识 + 退出码 + 归一化后的失败输出前 N 行 hash`（归一化去时间戳/路径/随机 ID，脱敏后），连续两轮 hash 相同即停。具体 N 与归一化规则由 DA 在实现中定，需在测试固定。
- **Q4 验证命令配置载体**：放 `config.json` 新段、`<stateDir>/projects.json` 项目条目、还是独立文件？**建议默认**：复用 `projects.json` 的 `buildCmd/testCmd/verifyCmd` 语义（自修已有），本期为编码工作区增加 `verify` 命令集字段；不新开配置文件。命令来源优先级按 FR-2。
- **Q5 「部分完成」进入工作单推进的条件**：是否允许 `partial` 推进阶段？**建议默认**：默认**不**推进；仅当工作单阶段在生成时显式声明 `acceptance: partial` 且用户批准计划（FR-2 显式批准方案）才允许，并在报告标记未验证项。
- **Q6 长检查后台作业的承载**：复用 `ops/serve-background.ts` 还是新增轻量 job？**建议默认**：复用现有后台作业/结果分页（`tool_result_read` + spillover stub），不新增常驻进程；验证请求本身在会话轮内同步等待，仅日志读取走分页。
- **Q7 风险档升档条件**：若 DA 方案让验证结果成为跨会话公共契约或引入外部执行系统，是否升 Strict？**建议默认**：是——出现任一 Strict 信号即由 GATE1 前回写状态文件升档为 Strict 并重走完整路径终审；本期方案在设计阶段应显式避免这两个信号。
- **Q8 定向修复预算与工作单预算关系**：修复次数是独立于阶段预算还是共享？**建议默认**：共享——修复轮耗时计入工作单 `spentMs` 与委派 `timeoutMs`，默认 2 次上限是可配置上限而非额外预算；预算不足时按 FR-4 停止条件处理。

## 8. 影响面（涉及的模块/文件）

| 文件 | 现状证据 | 预期影响 |
|---|---|---|
| `src/chat/coding-agent.ts` | `runPiCodingTurn` 仅按 `answer.text` 判 ok；`CODING_AGENT_PROMPT` 要求模型自报验证结果 | 增加结构化验收态返回、验证证据绑定、修复循环；提示词区分「模型陈述」与「宿主验证」 |
| `src/chat/task-workorder.ts` | `defaultRunPhase` 按 status!=ok 判 failed；`orchestrate` 按文本成功推进 | 阶段推进改为按验收态；记录验收态与证据；失败修复与停止条件联动 |
| `src/chat/assembly.ts` | `pi_code_agent`/`delegate_task`/`/code pi` 共用 codingDeps 与 bashGate | 三入口传递受管上下文；注入 `project_verify` 工具；system prompt 路由规则更新 |
| `src/chat/router-resource.ts` | `/code pi` 宿主直委派 hooks | 透传验收态与证据到直委派回执 |
| `src/chat/delegate-tasks.ts` | `turn.status!=="ok"` 即 agent_failed | 验收态映射为子任务终态，区分 failed/verification_failed |
| `src/agent/tool-catalog.ts` | 稳定 ID + exposure 投影 | 新增 `minipibot/project_verify` 目录条目（deferred） |
| `src/chat/host-tools.ts` | 宿主工具集（session_search 等） | 视实现落点新增 project_verify 工具定义（或经 tool-assembly 装配） |
| `src/agent/tool-invocation.ts` + `invocation-types.ts` | 受管调用收口与终态 | 复用收口，新增终态枚举值（如 verification_failed/stale 的呈现）需兼容审计 |
| `src/agent/session.ts` | 最小装配不变量 | **不改装配不变量**；仅经 customTools 注入新工具 |
| `src/chat/self-repair/gate.ts` / `verify.ts` | 已有 build/test 执行与 verifyTimeoutS | 抽取/复用执行骨架与脱敏摘录逻辑，不改自修语义 |
| `src/ops/self-repair-store.ts` | buildCmd/testCmd/verifyCmd 与 projects.json | 复用项目配置字段，可能扩 `verify` 命令集 |
| `src/ops/task-acceptance.ts` | fail-closed 结果规则校验 | 复用结果校验语义，不混用定时任务规则 |
| `src/infra/spillover.ts` | 长输出落盘 + stub | 复用日志引用与分页 |
| `src/infra/diagnostics.ts` / `redact.ts` | 诊断事件与脱敏 | 验收失败/停止原因写入脱敏诊断 |
| `src/config/config.ts` | codingTimeoutMs/verifyTimeoutS 等 | 新增修复次数上限等配置键（POSITIVE_INT，热键或重启按既有模式） |
| `test/e2e-coding.test.ts` | 已断言 pi_code_agent 可见/system prompt/工作区标注 | 新增验收态/证据/受管审计终态装配级断言 |
| `test/chat/coding-agent.test.ts`、`test/chat/task-workorder.test.ts` | 现有单测 | 新增状态映射、指纹/过期、停止条件、审计终态单测 |

## 9. 风险档评估

**结论：Standard（复核维持）**。信号证据：

1. **共享模块**：`src/chat/coding-agent.ts`（三入口共用的委派核心）、`src/chat/task-workorder.ts`（工作单推进）、`src/chat/assembly.ts`（装配单点）均为多消费者共享模块（证据：§8 表与上文代码抽查）。
2. **跨模块传导**：验收态从委派核心 → 工作单 → delegate_task → /code pi → 交付报告，至少 4 条消费链；任一处语义不一致会导致「模型自报通过」缺陷复现。
3. **新宿主能力接入受管管道**：`project_verify` 需经 tool-catalog/tool-invocation/审批链装配（新依赖面），但不是新外部系统依赖。
4. **无 Strict 信号**：不迁移存量数据（工作单 JSON 缺省兼容即可）；不变更对外公共 API 契约（内部返回结构附加字段）；不做不可逆操作；验证命令仍本机确定性执行、不经跨系统；不涉及事务一致性/高可用。
5. **不是 Lite**：改动远超 ≤5 文件/≤200 行（§8 列 15+ 文件，且跨 agent/chat/ops/infra/config/test 多模块）。

初判 Standard 正确，无升档。升档触发条件见 §7 Q7。

## 10. 验收与测试策略（BRD 文档组织，非 TRD 的「方案设计」）

- **功能测试**：`test/chat/coding-agent.test.ts`（状态映射/证据指纹/停止条件）、`test/chat/task-workorder.test.ts`（阶段推进按验收态）、`test/tools/` 下 `project_verify` 单测（命令来源优先级/记录字段/过期判定）。
- **集成断言（必须）**：`test/e2e-coding.test.ts` 增 `pi_code_agent`/`project_verify` 工具可见性 + system prompt 内容 + 至少一条受管读写 callId 审计终态断言；fake transport/loopback，不依赖真实 LLM/企微。
- **构建/测试**：`npm run build` 干净、`npm test` 全绿；单文件 `node --experimental-strip-types --test test/<file>`。
- **回归护栏**：现有 e2e 中「主会话不直接持有 read/bash」「结果标注工作区」「编码过程不进主 transcript」「审批门禁/敏感硬拒」等断言保持通过——本需求不得使其退化。
