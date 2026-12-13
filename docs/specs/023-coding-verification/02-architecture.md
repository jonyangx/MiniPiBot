# 架构设计：编码执行与验证闭环（BRD-023 / 023-coding-verification）

> 工序：F-DA-A（MODE=DESIGN，STAGE=DA-DESIGN） | 执行 CLI：pi（CLI_ATTEMPT=1/2） | 日期：2026-12
> 冻结输入：`01-requirements.md`（GATE1-R1 复审 PASS 版：FR-1~6、AC-1..17、映射 A1–A5）、`01-requirements-review.md`、`docs/brd/023-coding-verification.md`
> 首期范围：project_verify 与交付验收状态、验证证据绑定、定向修复、受管调用上下文核对（FR-5）、交付报告。dependency_inspect / performance_profile / diagnostics_read 扩展与外部引擎同类状态标注**不在本期**。
> 交叉对账声明：`03-test-cases.md`（v1 升级中）本文只读参考其 FC-1~FC-6 分组，未做任何修改；可测性交叉对账由 GATE2 join 承担。

## 1. 需求引用（FR/AC 编号映射）

| FR | 需求 | 主设计落点 | 直接锚定 AC |
| --- | --- | --- | --- |
| FR-1 | 会话结束态与交付验收态分离（七值验收态 + 判定优先级 + 工作单推进门） | `src/chat/verify-acceptance.ts`（纯域层）+ `src/chat/coding-delivery.ts`（编排）+ `task-workorder.ts`（推进门） | AC-1/2/16/17 |
| FR-2 | project_verify 宿主验证工具（命令来源优先级、逐步证据、可读原因、审批/限时/中止链路） | `src/chat/project-verify.ts`（引擎）+ `src/chat/host-tools.ts`（工具定义）+ `tool-assembly.ts`/`assembly.ts`（受管装配） | AC-3/4/5 |
| FR-3 | 验证证据绑定 subjectDigest、stale 过期、检查级六终态、聚合映射 A1–A5 | `verify-acceptance.ts`（聚合/指纹/stale）+ `project-verify.ts`（digest 采集） | AC-6/7 |
| FR-4 | 定向修复与停止条件（默认 2 次、门禁不回退、覆盖范围不可调低） | `coding-delivery.ts`（修复循环）+ OBS-1 三检测点 | AC-8/9/10 |
| FR-5 | 受管调用上下文核对（三入口 callId 对账、fail-closed） | `tools/pi-coding.ts`（runManaged fail-closed 化）+ `task-workorder.ts`（补传 coding invocation）+ e2e 断言 | AC-11/12/13 |
| FR-6 | 交付报告（工作区/变更摘要/验证结果/未验证项、分页、脱敏） | `src/chat/delivery-report.ts` + `infra/tool-results.ts`（受控产物） | AC-14/15 |

NFR：NFR-1 装配不变量（§11 清单）、NFR-2 erasable/审批链（§11）、NFR-3 资源纪律（§4.5/§11）、NFR-4 callId 可观测（§4.3/§4.4）、NFR-5 兼容（§4.6/§7 决策 D7）、NFR-6 测试（§6/§10）。

## 2. 现状分析（相关模块与既有模式，只读抽查核实）

| 现状事实（代码证据） | 对设计的约束 |
| --- | --- |
| `runPiCodingTurn`（`src/chat/coding-agent.ts:157-241`）返回 `{status: "ok"\|"failed"\|"cancelled"\|"timed_out", text}`；`status:"ok"` 仅由 `answer.text` 非空判定（:212）；`workspace.run` 锁内一个 inMemory 子会话一轮 | 验收态必须作为**附加字段**扩展返回，不能改四个 sessionStatus 语义；验证编排不能进子会话 transcript |
| 三入口共用委派：`pi_code_agent`（assembly.ts:456-470 闭包 → `runPiCodingAgent`）、`/code pi`（assembly.ts:769 `resource.coding.runPi` → `runPiCodingAgent`）、工作单 `defaultRunPhase`（task-workorder.ts:429-440 → `runPiCodingTurn`，只传 `{text, failed: turn.status!=="ok"}`）；另有 `delegate_task`（delegate-tasks.ts:175-178 `turn.status!=="ok"` throw → `reasonCode="agent_failed"`） | 交付编排须单点覆盖三入口 + 低成本顺带 delegate_task；`PhaseRunner` 注入签名只加可选字段 |
| 受管收口 `ManagedInvocation.invoke(plan, scope, opts)`（tool-invocation.ts）：callId→requested 审计→authorize→（需审出卡）→started→dispatch_intent→最终复查→后端→settle CAS；`InvokeOptions.execute` 支持 per-call 执行段（OBSP-4 先例）；`PiCodingInvocation{invocation,scope,results?}` 已是编码子会话受管管道接线（pi-coding.ts:82-88，写族/读族包 invoke、bash 维持原链） | project_verify 的模型侧调用与宿主侧验证 pass 都经 invoke 收口；per-call execute 模式直接复用 |
| **fail-open 缺口**：pi-coding.ts `runManaged` 在 `!inv \|\| !scope` 时直跑 `actual()`（:430-433 一带）——AC-12 要求 fail-closed；工作单 `defaultRunPhase` 未传 `coding`（task-workorder.ts:436-440），其子会话受管写读当前裸跑 | FR-5 必修点：runManaged 改拒绝 + 工作单补传 invocation/scope（taskId=order.id） |
| 门禁链单点 `runCodingCommand`（tools/coding-exec.ts:94-200）：敏感/硬拒 classifyScript 先行 → 只读免审 → autoAllow（信封/规则，删除类/网络外发类排除）→ reviewer → `requestApprovalAndWait` 同步等待 → 后端 run（timeout/abort）；返回仅 `{exitCode}`，拒绝/中止/超时路径与真实 `exit 1` 不可区分 | project_verify 命令执行必须复用此链（不旁路）；需**加性扩展**返回结构以区分检查级终态 |
| 自修宿主执行（`src/chat/self-repair/gate.ts` `runGateChecks`：`npm run build`→`npm test -- --test-concurrency=1`，cmd/ok/durationMs + `redactText` 摘录 4000 字；`verify.ts` `runVerifySuite`/`verifyTimeoutS`/`splitCommand`/`hostExec`） | **只复用模式与工具函数**（`splitCommand`、摘录脱敏、`--test-concurrency=1` 资源纪律），不复用 `hostExec` 直跑路径——后者绕过审批链，违反 FR-2/全局硬约束(3)。自修语义零改动 |
| 配置载体：`src/ops/self-repair-store.ts` `ProjectConfig{buildCmd?,testCmd?,verifyCmd?,...}`（projects.json，自修专用）；`src/config/config.ts` `session.codingTimeoutMs`(600s)、`selfRepair.verifyTimeoutS`(60s,10..600)；layered env/config 模式与 fail-closed schema 惯例 | 编码验证命令集走 **config.json 新 `verify` 段**（fail-closed），不与 selfRepair 段共用键；projects.json 字段不动 |
| 目录/投影/守卫：`tool-catalog.ts`（`minipibot/` 前缀、group `coding` 已存在、exposure direct/deferred、`check(scope)` 实时资格）；`tool-assembly.ts` `buildManagedTools`（direct/deferred 分桶 + `wrapWithExecutionGuard` 实时资格 + discovery deferredNames）；`assembly.ts:77` 先例 `minipibot/pi_code_agent`（group coding, direct）；`trustFor/chatToolsFor`（assembly.ts:179-196）admin/operator/all-users/none 单点 | 新工具注册沿 `registerCatalogEntries` + `buildManagedTools` 单点；deferred 注入由 discovery 接线；群聊/普通单聊结构性不可见（不进 buildManagedTools 分支） |
| 长输出：`ManagedInvocation.storeOutput`→`ToolResultStore`（tmp/tool-results，HMAC scope 绑定，`tool_result_read` 8KiB 分页 + 脱敏）；`infra/spillover.ts`（文件桩，tmp 3 天清理） | 验证日志走 ToolResultStore 受控产物（模型可用 tool_result_read 分页），不新增 spillover 双轨 |
| 诊断：`emitDiagnostic` 六类 kind（diagnostics.ts:25-31）+ `redactText`；审批 `ApprovalGate.request(kind: PendingKind)` 七种 kind（approval-cards.ts:92）；工作单记录 JSON（workorder-store.ts 直接 JSON.parse，旧字段缺省兼容） | 新增 1 个诊断 kind（加性）；工作单记录加可选字段免迁移 |
| e2e 基建（test/e2e-coding.test.ts）：真装配 + `codingSessionFactory` 注入、主会话工具可见性断言（:88-92）、bash 门禁/同步审批/敏感硬拒断言（:159-228）、codemode 断言；测试隔离守卫拒真实 stateDir | AC-13/11/12 装配级断言直接挂现有文件；单测用注入 `run`/`createSession`/`runVerify`，不依赖真实 LLM/企微 |

## 3. 方案总览

三个新模块 + 六个既有模块定向修改；验证编排单点 `runPiCodingDelivery`，三入口共用；验收语义纯函数化（GATE1 QA-2 防漂移）；命令执行不旁路门禁链；证据宿主采集、摘要+受控引用出报告。

```text
【委派路径（三入口共用）】
pi_code_agent(主会话工具) ─┐
/code pi (resource.coding.runPi) ─┼─► runPiCodingDelivery (src/chat/coding-delivery.ts)   [workspace.run 锁内]
工作单 defaultRunPhase ───┘         │
                                    ├─① runPiCodingTurn：子会话一轮（现状语义不变；预算=turnTimeoutMs）
                                    │     └─ 子会话受管管道：写/读族包 invoke（含 taskId，FR-5）；bash 原门禁链
                                    ├─② sessionStatus ≠ ok → 会话级映射（D6）：cancelled/timed_out 取同值、
                                    │     failed→unverified(reason=session_failed)；不执行验证（AC-2）
                                    ├─③ ok → 验证 pass（每轮一次 invoke 收口，needsApproval:false，callId 可对账）：
                                    │     resolveVerifyChecks（config verify.checks > 批准方案快照；无 → 空集）
                                    │     → computeChangeDigest（前）→ 逐检查 runCodingCommand 门禁链执行
                                    │       （敏感/硬拒先行→只读免审→autoAllow[信封∪verify-config 精确匹配]→
                                    │        reviewer→同步审批→bash 后端，单检查限时+abort 贯通）
                                    │     → computeChangeDigest（后）= evidence.subjectDigest
                                    │     → aggregateAcceptance（stale 过滤 + ADV-1 空集短路 + A1–A5）
                                    ├─④ verification_failed 且预算/停止条件允许 → 修复循环（≤verify.fixAttempts）：
                                    │     OBS-1 三检测点快照复核 → 定向修复委派（失败摘录脱敏注入）→ 重验 →
                                    │     nextRepairStop（指纹重复/权限拒/取消/环境阻/预算尽/轮次尽/scope 篡改）
                                    └─⑤ renderDeliveryReport → text 追加交付报告段 + 结构化 DeliveryResult
                                          ├─ pi_code_agent：text（details 附 acceptance）——工具文本契约不变
                                          ├─ /code pi：text（报告段随回执）——字符串契约不变（NFR-5）
                                          ├─ 工作单：阶段推进门按 acceptance（D8）+ 记录验收字段 + 报告扩展
                                          └─ delegate_task：验收态映射子任务终态（failed/verification_failed 可区分）

【主会话模型侧入口（迭代辅助，非验收权威）】
admin/operator 单聊/终端 ─ tool_search 检索激活 ─► project_verify（minipibot/project_verify，deferred）
    └─ ManagedInvocation.invoke(needsApproval:false) → runVerification（同一引擎、同一证据形态）
         回执=验证报告摘要 + acceptance + callId；长日志经 tool_result_read 分页

【验收权威关系】委派验收 = 交付流程内宿主验证 pass；模型侧 project_verify 调用产出独立证据与回执，
不写入委派验收（防「模型自报」绕道——两次调用互不采信，各自绑定各自的 digest）。
```

## 4. 模块与接口设计（可编码粒度）

### 4.1 `src/chat/verify-acceptance.ts`（新增，纯域层，零 IO —— 单测主战场）

```ts
/** 七值验收态（GATE1 冻结枚举，禁止增删值）。 */
export type AcceptanceStatus = "verified" | "verification_failed" | "partial" | "unverified" | "blocked" | "cancelled" | "timed_out";
/** 检查级终态六值（FR-3；not_run/tool_error/timed_out/approval_denied 相互独立，均不得折叠为 pass）。 */
export type CheckTerminal = "pass" | "exec_failed" | "not_run" | "tool_error" | "timed_out" | "approval_denied";
export type SessionStatus = "ok" | "failed" | "cancelled" | "timed_out";

/** 单条检查证据（宿主采集；cmd 原文可留——来源是宿主配置/批准方案，非模型输入）。 */
export interface CheckEvidence {
	specId: string;             // 检查稳定 ID（config 键或批准方案内唯一；缺省 `check-<序号>`）
	scope: string;              // 检查范围标签：build/typecheck/lint/test 或自定义（自由字符串，非 enum）
	cmd: string;                // 执行的命令原文
	workspaceRoot: string;      // realpath 归一后的工作区
	terminal: CheckTerminal;
	exitCode: number | null;    // 无有效退出码（tool_error）= null
	durationMs: number;
	reason?: string;            // 未配置/跳过/拒绝/超时/异常的可读原因（redactText 后，≤300 字）
	artifactRef?: string;       // 受控日志引用：ToolResultStore artifactId（`artifact:<id>`）
	digest: string;             // 该检查完成时的工作区变更指纹（subjectDigest）
	// stale 不落在本对象上：聚合时按 currentDigest 重算（见 AggregateVerdict.staleCount/staleReasons），报告层标注。
}

/** 聚合裁决（宿主确定性；rule 暴露命中行，供报告与测试对账）。 */
export interface AggregateVerdict {
	acceptance: AcceptanceStatus;
	rule: "empty_set" | "A1" | "A2" | "A3" | "A4" | "A5";
	freshCount: number; staleCount: number;
	staleReasons: string[];     // 每条过期证据的可读说明（≤8 条，各 ≤120 字）
}

/**
 * 聚合映射（FR-3 表 + ADV-1 短路 + AC-6 stale）。
 * 步骤：1) stale 过滤——digest ≠ currentDigest 的证据降为「过期证据」（不进聚合集，原因进 staleReasons）；
 *      2) ADV-1 短路——过滤后空集（含未配置/空检查集）→ { unverified, rule:"empty_set" }，绝不进 A2 空真；
 *      3) A1：任一 approval_denied → blocked；
 *        A2：全部 pass（过期者已在步骤 1 剔除，故「无 stale」自动成立）→ verified；
 *        A3：存在任一 exec_failed → verification_failed（失败优先于 partial）；
 *        A4：≥1 pass 且其余 not_run/timed_out/tool_error → partial；
 *        A5：其余（全为 not_run/timed_out/tool_error）→ unverified。
 * 注意：env 阻塞类 tool_error（reasonCode=env_blocked/permission_denied）按 A1 边界句归 blocked——
 * 由 reasonCode 判定（见 CheckEvidence 扩展字段 reasonCode?，见 §4.2），与普通 tool_error 分流。
 */
export function aggregateAcceptance(allChecks: readonly CheckEvidence[], currentDigest: string): AggregateVerdict;

/** 会话级终态映射（FR-1 判定优先级；返回 undefined = sessionStatus=ok，进入验证聚合）。 */
export function sessionFallback(status: SessionStatus): { acceptance: AcceptanceStatus; reason: string } | undefined;
// cancelled→cancelled("委派被停止")；timed_out→timed_out("委派超时")；failed→unverified("子会话未返回有效结果，无验证执行")
// 「failed→unverified」为枚举缺值的显式消歧（决策 D6），GATE2 重点复核项。

/** 失败指纹（Q3 默认方案落地）：sha256(specId|exitCode|归一化失败输出前 40 行，截 4000 字)。 */
export function failureFingerprint(p: { specId: string; cmd: string; exitCode: number | null; outputTail: string }): string;
/** 归一化（先 redactText 再）：去 ANSI 色码；时间戳 `\d{2}:\d{2}:\d{2}`→<t>；绝对路径→basename；≥8 位 hex 串→<id>；行内多空格折叠。 */
export function normalizeFailureOutput(text: string): string;

export type RepairStopReason = "repeat_fingerprint" | "approval_denied" | "cancelled" | "env_blocked" | "budget_exhausted" | "attempts_exhausted" | "scope_tampered";
export interface RepairLoopState {
	attempts: number; maxAttempts: number;           // attempts = 已完成修复轮数
	fingerprints: string[];                          // 每轮重验后的失败指纹序列
	lastVerdict: AggregateVerdict | undefined;
	remainingBudgetMs: number;
	signalAborted: boolean;
}
/** FR-4 停止条件判定（纯函数；顺序=优先级）：signalAborted→cancelled；lastVerdict=A1→approval_denied；
 *  env_blocked（本轮全 tool_error 且 reasonCode=env_blocked）→env_blocked；指纹与上一轮相同→repeat_fingerprint；
 *  remainingBudgetMs≤0→budget_exhausted；attempts≥maxAttempts→attempts_exhausted；否则 undefined（继续）。 */
export function nextRepairStop(state: RepairLoopState): { stop: true; reason: RepairStopReason } | undefined;
```

**聚合的 reasonCode 精化（A1 边界句落地）**：`CheckEvidence` 增加可选 `reasonCode?: "env_blocked" | "permission_denied" | "security_rejected" | "not_configured" | "budget_exhausted" | "aborted" | "spawn_error" | "denied_user" | "denied_reviewer" | "denied_no_channel" | "denied_pending"`。A1 判定为「任一 `approval_denied` **或** 任一 `tool_error` 且 `reasonCode∈{env_blocked,permission_denied}`」——这是 FR-3 A1 行边界句（「凡『未实际执行』的权限/环境类阻塞归 blocked」）的确定性落地，AC-17 的「环境阻塞/权限被拒」分支由此覆盖；普通 tool_error（崩溃/无退出码，非环境类）仍归 A4/A5。`security_rejected`（检查命令命中敏感/硬拒，AC-5）落在 `not_run` 终态 + 该 reasonCode：未实际执行、审批不可放行、聚合按 A4/A5——因它属「配置错误致未运行」，不虚构负面证据也不冒充阻塞。

### 4.2 `src/chat/project-verify.ts`（新增，验证引擎 —— 宿主单点）

```ts
export interface VerifyCheckSpec { id: string; cmd: string; scope: string; timeoutMs: number }

/** OBS-1 检测点①②③的载体：命令集摘要（深比较用）。 */
export function setDigestOf(checks: readonly VerifyCheckSpec[]): string; // sha256(JSON(sortBy id,cmd,scope,timeoutMs))

/**
 * 命令集解析（FR-2 优先级）：
 * 1) 显式批准方案（本委派任务信封/工作单卡携带的 checks 快照——由调用方传入，宿主在批准时刻捕获）；
 * 2) config.json `verify.checks`（全量，全局命令集，cwd=工作区 realpath）；
 * 3) 两者皆无 → source:"none"、checks:[]（ADV-1 短路的输入）。
 * 自动检测的 package.json scripts **只进 candidates 只读列表**（报告展示），绝不进 checks（AC-5/FR-2）。
 * 解析不做 shell 语法校验（执行时由门禁链判定），但 schema fail-closed 在 loadConfig 已保证结构合法。
 */
export function resolveVerifyChecks(opts: {
	config: AppConfig;
	workspaceRoot: string;
	approvedChecks?: readonly VerifyCheckSpec[];   // 批准方案快照（存在即整体取代 config，取「显式批准 > 配置」）
}): { checks: VerifyCheckSpec[]; source: "config" | "approved_plan" | "none"; candidates: string[]; setDigest: string };

/** 变更指纹（FR-3；受控：路径+内容 hash，内容不落日志）。 */
export async function computeChangeDigest(root: string, opts?: {
	maxFiles?: number;   // 默认 5000
	skip?: RegExp[];     // 默认 ^\.git/、^node_modules/、^__pycache__/、^\.venv/
}): Promise<{ digest: string; files: number; truncated: boolean }>;
// 算法：relative path 排序 → 逐文件 sha256 → H = sha256(Σ "path\0fileHash\0")；truncated=true 时在输入尾追加
// "overflow:<扫描文件总数>"（有界确定性；超大工作区仍可比较，漏扫尾部文件属可接受近似，报告不宣称全量）。
// 非 git 仓库同样适用（scratch 工作区无 git）。git diff 摘要方案被否决（决策 D4）。

export interface RunVerificationDeps {
	config: AppConfig;
	run?: typeof runCodingCommand;      // 测试注入（默认真门禁链）
	now?: () => number;
	results?: ToolResultStore;          // 受控日志（缺省 toolAssemblyFor(config).results）
}
export interface RunVerificationOpts {
	workspaceRoot: string;              // realpath 归一（调用方保证；引擎内不再二次 resolve）
	checks: readonly VerifyCheckSpec[];
	source: "config" | "approved_plan" | "none";
	gate?: CodingBashGate;              // admin+审批模式注入；终端 operator/无审批模式 = undefined（扫描直跑语义）
	autoAllowExtra?: (cmd: string, cwd: string) => { allowed: boolean; source: "verify-config" } | undefined;
	signal?: AbortSignal;
	budgetMs?: number;                  // 验证总预算（缺省 config.session.codingTimeoutMs）；耗尽后剩余检查记 not_run/budget_exhausted
}
export interface VerifyReport {
	workspaceRoot: string;
	source: "config" | "approved_plan" | "none";
	candidates: string[];               // 只展示不执行
	checks: CheckEvidence[];
	acceptance: AcceptanceStatus;       // 会话级恒为 ok 场景下的聚合值；source=none → unverified/empty_set
	rule: AggregateVerdict["rule"];
	digest: string;                     // 最终（全检查完成后）指纹 = 各证据 digest
	setDigest: string;                  // 本轮命令集摘要（OBS-1 快照对账用）
	startedAt: number; endedAt: number;
	reasons: string[];                  // 未验证项可读原因汇总（报告直用）
}
export async function runVerification(deps: RunVerificationDeps, opts: RunVerificationOpts): Promise<VerifyReport>;
```

**单检查执行循环（引擎内实现规格）**：

1. `source==="none"` → 不执行任何命令，直接返回 `acceptance:"unverified", rule:"empty_set"`，`reasons=["未配置验证检查（config.json verify.checks 为空且无批准方案）；交付验收态=unverified，不阻塞交付。管理员可配置：config.json verify.checks=[{cmd:\"npm run build\"},{cmd:\"npm test\"}...]"]`（AC-4 主文案）。
2. 预算闸：`budgetMs` 到点后未启动的检查记 `terminal:"not_run", reasonCode:"budget_exhausted", reason:"验证总预算耗尽，未执行"`。
3. 逐检查串行（OBS-2 结论：workspace 锁 + 串行足够，无网关槽耦合）：
   - 预扫描 `classifyScript(cmd, {sensitivePatterns, hardDeny})`（与 coding-exec 同源单点）：命中硬拒/敏感 → `terminal:"not_run", reasonCode:"security_rejected", reason:"配置命令命中敏感/硬拒清单（<原文提示>），拒绝执行；审批不可放行（AC-5）"`，后端执行 0；
   - 否则 `runCodingCommand(cmd, { cwd: workspaceRoot, timeoutMs: min(spec.timeoutMs, 剩余预算), signal, sensitivePatterns, hardDeny, backend: resolveEffectiveCodingBackend(...), readOnlyBypass: true, autoAllow: 组合闭包, review: gate?.review, requestApprovalAndWait: gate?.requestApprovalAndWait, ... })`；
   - **组合 autoAllow**：`(cmd,cwd) => gate?.autoAllow?.(cmd,cwd) ?? (精确匹配本检查集 spec.cmd 规范化串 ? {allowed:true,source:"verify-config"} : undefined)`——管理员配置的验证命令=常设批准（免每轮出卡）；信封/规则优先沿用既有语义；删除类/网络外发类被 `requiresIndividualApproval` 在 autoAllow 之前排除（既有链内行为，AC-5 之上再加一道）；匹配为**全串精确匹配**（trim+空白折叠），前缀/通配一律不放行。
4. 终态映射（依赖 §4.3 的加性返回）：`denied_* / approval 等待被拒/超时/异步卡未批` → `approval_denied`（后端执行 0）；`aborted` → 中止（上层按 cancelled 处理，本检查记 `not_run/aborted`）；`timed_out` → `timed_out`，reason 含限时值；`tool_error/无有效退出码` → `tool_error`（spawn ENOENT 等环境类 → reasonCode=env_blocked）；`exitCode===0` → `pass`；`exitCode!==0` → `exec_failed`。
5. 每检查输出捕获：`onData` 聚合（上限 256KiB 环形截断保留尾部）→ 失败/超时/拒绝时经 `results.store({callId, scopeRef, content: redactText(尾部 16KiB)})` 存受控产物，`artifactRef="artifact:<id>"`；pass 且输出 ≤2KiB 不落产物（省 SD）。调用方传入 `callId`（invoke 收口的 callId）写入产物元数据。
6. 全部检查结束后 `computeChangeDigest`（后）→ 每条证据 `digest=该值`；返回报告并附 `reasons` 汇总。引擎自身异常（digest 失败等）→ digest 记 `"unavailable:<原因码>"` 且全部证据按 stale 处理（fail-closed：不能证明新鲜就不当通过证据）+ 诊断。

### 4.3 `tools/coding-exec.ts`（修改，加性扩展 —— 唯一共享工具层改动）

`runCodingCommand` 返回类型扩展（既有字段不动，既有调用方零感知）：

```ts
export type CommandTerminal =
	| "executed"            // 后端已执行（exitCode 有效）
	| "denied_user" | "denied_reviewer" | "denied_no_channel" | "denied_pending"
	                        // 审批拒绝/审查拒/无审批通道 ask/异步卡挂起——后端执行 0
	| "rejected_security"   // 硬拒/敏感（engine 内已先行，这里兜底）
	| "cancelled"           // /stop 或 abort
	| "timed_out" | "tool_error";  // 后端超时/启动失败
export async function runCodingCommand(command, opts): Promise<{
	exitCode: number | null;
	terminal?: CommandTerminal;   // 新增可选
	reason?: string;              // 新增可选：拒绝/中止/超时的可读原因（红acted）
}>;
```

实现要点：在既有每个早退分支（FORBIDDEN/DENIED/REJECTED emit 处、`requestApprovalAndWait` 各 outcome、timeout 捕获处）回填 `terminal/reason`；超时判定沿用后端 `runProcess` 的 timeout 语义（超时 SIGKILL → terminal:"timed_out"）。**门禁链顺序与文案零改动**（既有 e2e 断言 `DENIED`/`FORBIDDEN`/`exit_code":0` 保持通过）。

### 4.4 `src/chat/coding-delivery.ts`（新增，交付编排单点 —— 三入口共用）

```ts
export interface DeliveryOptions extends PiCodingAgentRunOptions {
	turnTimeoutMs?: number;        // 首轮委派预算（缺省 codingTimeoutMs，与现状一致）
	fixBudgetMs?: number;          // 修复循环总预算（Q8 共享口径：工作单传剩余 order 预算；缺省 codingTimeoutMs）
	maxFixAttempts?: number;       // 缺省 config.verify.fixAttempts
	approvedChecks?: readonly VerifyCheckSpec[];  // 批准方案快照（工作单/信封批准时刻宿主捕获）
	invoke?: ManagedInvocation;    // 验证收口实例（缺省新建，audit/results 取 toolAssemblyFor 单例）
	scope?: InvocationScope;       // 验证收口作用域（pi_code_agent=wecom/terminal；工作单=workorder+taskId）
	runVerify?: typeof runVerification;  // 测试注入
}
export interface FixLoopReport {
	attempts: number;
	rounds: Array<{ index: number; fingerprint?: string; verdict: AcceptanceStatus; stopReason?: RepairStopReason }>;
	stopReason?: RepairStopReason;   // undefined = verified 提前退出
}
export interface DeliveryResult {
	/** 兼容字段（= sessionStatus）：现有消费方零改动。 */
	status: "ok" | "failed" | "cancelled" | "timed_out";
	text: string;                    // 回执文本 = 委派回复头 + 模型最终回复 + 交付报告段（renderDeliveryReport）
	sessionStatus: "ok" | "failed" | "cancelled" | "timed_out";
	acceptance: AcceptanceStatus;    // FR-1 七值（含会话级映射值）
	verify?: VerifyReport;           // 最终一轮验证报告（无验证执行时 undefined）
	fix?: FixLoopReport;
	elapsedMs: number;               // 全程墙钟（工作单 spentMs 口径）
}
export async function runPiCodingDelivery(deps: PiCodingAgentDeps, task: string, opts?: DeliveryOptions): Promise<DeliveryResult>;
export function renderDeliveryReport(result: {
	sessionStatus: "ok" | "failed" | "cancelled" | "timed_out";
	acceptance: AcceptanceStatus;
	rule?: AggregateVerdict["rule"];
	workspaceRoot: string;
	modelSummary?: string;          // 模型最终回复首 400 字（宿主标注「模型自述，未经核实」）
	verify?: VerifyReport;
	fix?: FixLoopReport;
	stopReason?: RepairStopReason;
	resolveSource?: "config" | "approved_plan" | "none";
}): string;
```

编排流程（伪码，全部落在 workspace.run 锁内——`workspace.run` 经 AsyncLocalStorage 同链重入，委派轮已在锁内，验证/修复轮直接复用）：

```text
started=now
turn = await runPiCodingTurn(deps, task, {signal, timeoutMs: turnTimeoutMs, createSession, readOnly...})
if turn.status ≠ ok:
    fb = sessionFallback(turn.status)            // D6
    return {status: turn.status, text: turn.text + 报告段(未执行验证原因), sessionStatus: turn.status,
            acceptance: fb.acceptance, elapsedMs}   // AC-2：cancelled/timed_out 不执行验证
// ok → 验证（每轮一次受管收口）
resolve = resolveVerifyChecks({config, workspaceRoot: deps.workspace.root(), approvedChecks})
verify = await invocation.invoke(
    {toolId:"minipibot/project_verify", verb:"verify", effectiveArgs:{source:resolve.source, checkCount, setDigest},
     backend:"host:project-verify", effect:"write"},
    scope ?? {botId:"local", subject:"coding", entry:"delivery", chatKey: deps.chatKey ?? "coding"},
    {needsApproval:false, signal, execute: async () => ({ text: 摘要(runVerify(...)) })})
// needsApproval:false 的语义（决策 D9）：受管层只做审计收口（requested→started→settled + callId），
// 命令级审批由 runCodingCommand 门禁链承担——两层审批会造成每轮验证双卡，且命令来源本就是宿主配置/批准方案。
// invoke 终态=「验证 pass 是否完成执行」而非「检查是否通过」——回执 summary 必须带 acceptance 与失败计数，防误读为成功。
if resolve.source === "none" || verify.acceptance ∈ {verified, partial, unverified}: return 组装结果
// verification_failed（或 blocked 不进修复——A1 即停）→ 修复循环
loopAttempt = 0; fingerprints = []; budget = fixBudgetMs ?? codingTimeoutMs; fixStart = now
while loopAttempt < maxFixAttempts:
    stop = nextRepairStop({attempts:loopAttempt, maxAttempts, fingerprints, lastVerdict, remainingBudgetMs: budget-(now-fixStart), signalAborted})
    if stop → break
    // OBS-1 三检测点快照复核（AC-9）：
    reResolve = resolveVerifyChecks(...)   // 重读 config/批准方案
    if reResolve.setDigest ≠ resolve.setDigest → stop=scope_tampered（诊断 + 报告；不采纳被篡改命令集）
    if testSnapshot(root, 检查集 watch 范围) ≠ 委派开始快照（存在性清点 + 逐文件内容 hash，
        复用 computeChangeDigest per-file hash；删除或内容变化任一命中——覆盖改断言分支，AC-9/GATE2-R1）→ stop=scope_tampered
    fixTask = task + "\n\n[定向修复] 以下验证检查失败（宿主实测，非你自述）：\n" + 失败摘录(红acted ≤1500字/检查, ≤2 检查)
            + "\n修复这些失败；严禁修改/删除测试文件、断言与验证配置。"
    fixTurn = await runPiCodingTurn(deps, fixTask, {signal, timeoutMs: turnTimeoutMs})
    if fixTurn.status ≠ ok → break（sessionFallback）
    verify = 重新 invoke 验证（同③）
    fingerprints.push(failureFingerprint(最差失败检查))  // 「最差」定死（OBS-G2-3）：按 checks 顺序第一个 exec_failed（无则第一个非 pass）
    loopAttempt++
    if verify.acceptance === "verified" → break
return 组装结果（text = turn.text + "\n\n" + renderDeliveryReport(...)）
```

停止条件到回执映射（AC-10，全部保留现场 + 诊断 + 缓解建议）：`repeat_fingerprint→"相同失败指纹连续两轮出现，已停止修复（避免循环）；建议人工排查该失败的根因"`；`approval_denied→"验证命令未获批准，已停止（不重试同一被拒命令）；批准后可重新委派"`；`cancelled→"已被 /stop 中止"`；`env_blocked→"环境阻塞（依赖缺失/启动失败），已停止；建议检查工作区依赖安装"`；`budget_exhausted→"预算耗尽"`；`attempts_exhausted→"已用尽 N 次修复尝试"`；`scope_tampered→"检测到验收范围被篡改（命令集或测试文件变化），已拒绝继续（AC-9）"`。全部 `emitDiagnostic({kind:"verify-stop", summary(脱敏), detail: 指纹/轮次/停止原因})`。

### 4.5 `src/chat/host-tools.ts` + `src/chat/tool-assembly.ts` + `src/chat/assembly.ts`（修改，受管装配单点）

**工具定义**（host-tools.ts 新增 `createProjectVerifyTool`，形态对齐 `createSkillManageTool`）：

```ts
export function createProjectVerifyTool(deps: ManagedToolDeps & {
	config: AppConfig;
	workspace: WorkspaceLike;
	gate?: CodingBashGate;
	authorize?: () => boolean;
	runVerify?: typeof runVerification;   // 测试注入
}): ToolDefinition
// name:"project_verify"，label:"Run configured project verification"
// parameters: { scope?: string（可选过滤标签，宿主仍执行全部所需检查并在回执标注过滤）,
//               rerun?: boolean（缺省 true=立即执行；false=仅回读上次验证报告摘要） }
// execute: 模型参数只作意图输入；命令集由 resolveVerifyChecks 宿主解析（模型不可提交命令——FR-2/AC-5）。
//   plan = { toolId:"minipibot/project_verify", verb:"verify", effectiveArgs:{scope,rerun,workspaceRoot(宿主填)},
//            target: workspaceAlias, backend:"host:project-verify", effect:"write" }
//   receipt = deps.invocation.invoke(plan, deps.scope, { needsApproval:false, why:"验证配置检查",
//               execute: per-call → workspace.run(root => runVerification(...)) })
//   回执文本 = renderVerifyReceipt(receipt, report)：逐检查一行（scope/cmd/exit/耗时/证据引用/stale）+ acceptance + callId；
//   receipt.status∈{rejected,failed} → 明确失败文案（含 reasonCode）；details:{callId, acceptance}。
```

**装配**（tool-assembly.ts）：`ManagedToolsOptions` 增加可选 `projectVerify?: { workspace: WorkspaceLike; gate?: CodingBashGate; authorize?: () => boolean } | undefined`；非 undefined 时在 try 块内 `deferred.push(createProjectVerifyTool({ invocation, scope, scopeRef, config, ...options.projectVerify }))`——自动获得目录守卫（`wrapWithExecutionGuard` 实时资格）、deferred 发现接线、熔断继承（session 层 TurnToolBreaker 包装所有 customTools）。构造失败仅降级该工具（既有故障隔离模式）。

**目录注册**（assembly.ts `buildChatToolset` 的 registerCatalogEntries 列表，紧跟 `minipibot/pi_code_agent`）：`{ id:"minipibot/project_verify", name:"project_verify", group:"coding", exposure:"deferred", summary:"宿主执行配置的构建/类型检查/Lint/测试并产出交付验收证据" }`。

**接线**（assembly.ts buildSession）：privileged && workspace && codingAllowed 分支向 `buildManagedTools` 传 `projectVerify:{ workspace, gate: codingBashGate, authorize: opts.authorize }`（群聊/普通单聊不传 → 结构性不可见，Q1）。`tools.groups.coding` 配置照常生效（off 即目录撤下）。

**委派侧**：`runPiCodingAgent` 改为 `(await runPiCodingDelivery(deps, task, opts)).text`（三入口中的两入口自动升级）；`createPiCodeAgentTool` 的 textResult `details` 增加 `{ acceptance, callIds }`（加性）。工作单与 delegate_task 的入口切换见 §4.6。

**系统提示（宿主单点文案）**：
- `CODING_AGENT_PROMPT`（子会话）修订：「实现完成后尽快把工作区留在可验证状态。委派结束后由宿主执行配置的验证检查并判定交付验收状态——你对验证结果的口头陈述不作为验收依据；严禁修改/删除测试文件、断言或验证配置来换取通过。」
- `CODING_ROUTING_RULES`（主会话）追加一行：「委派结果附带交付验收状态（宿主实测验证后判定，分 verified/verification_failed/partial/unverified/blocked/cancelled/timed_out），转述时如实区分『已验证』与『模型自述』；需要主动验证工作区时可调用 project_verify。」

### 4.6 工作单与 delegate_task 接入

**`src/chat/task-workorder.ts`**：

- `WorkOrderPhase` 增加可选 `acceptanceGate?: "verified" | "partial"`（默认 "verified"）。来源：`parseSkillSteps` 扩展识别行尾标记 `[accept:partial]`（宿主解析，剥标记后入 instruction）；工作单创建卡展示该阶段验收门（用户批准卡 = §7 Q5 的显式批准）。字段只由宿主写（模型无 stateDir 写面；invalid 值 fail-closed 回退 "verified"）。
- `defaultRunPhase` 改调 `runPiCodingDelivery`，并**补传受管上下文（FR-5/AC-12 必修）**：

```ts
const invocation = new ManagedInvocation({
	config: { stateDir: config.stateDir },
	audit: toolAssemblyFor(config).audit, results: toolAssemblyFor(config).results,
	authorize: () => ({ ok: true }),          // 授权在工作单批准时刻已定；撤销经 deps.authorize 短路
	execute: async () => ({ text: "" }),      // 子会话 per-call execute 覆盖，不落此处
});
const coding = () => ({ invocation, scope: { botId, subject: order.owner, entry: "workorder",
                                            chatKey: order.chatKey, taskId: order.id }, results: toolAssemblyFor(config).results });
const delivery = await runPiCodingDelivery(
	{ config, runtime, workspace, bashGate, chatKey: order.chatKey, authorize, coding },
	phaseTask(order, index, sandboxActive),
	{ signal, fixBudgetMs: Math.max(0, order.budgetMs - order.spentMs), approvedChecks: order.approvedChecks },
);
return {
	text: delivery.text,
	failed: !phaseGatePasses(delivery, phase),   // 推进门（下）
	reason: 失败时的验收摘要（acceptance + 命中 rule + 失败检查 id 清单，≤300 字）,
	acceptanceStatus: delivery.acceptance,       // PhaseRunner 加性可选字段
	verifySummary: 有界证据摘要（≤16 条：id/terminal/exitCode/durationMs/digest 前 12 位/artifactRef）,
	elapsedMs: delivery.elapsedMs,
};
function phaseGatePasses(d: DeliveryResult, phase: WorkOrderPhase): boolean {
	if (d.sessionStatus !== "ok") return false;
	if (d.acceptance === "verified") return true;
	if (d.acceptance === "partial" && phase.acceptanceGate === "partial") return true;
	if (d.acceptance === "unverified" && d.verify?.source === "none") return true;  // NFR-5：未配置=现状推进（决策 D7）
	return false;
}
```

- `orchestrate`：`result.failed` 分支语义不变（status=failed、failedPhase、reason 含验收态）；推进分支 `order.summaries[index]` 沿用，新增把 `acceptanceStatus/verifySummary` 写入 `order.phases[index]`；`spentMs` 累计改用 `result.elapsedMs`（含验证与修复轮墙钟——Q8 共享口径）；`phaseReport`/`finalReport` 各追加验收段（acceptance + 未验证项清单，复用 renderDeliveryReport 的子段渲染函数，≤1200 字）。
- `WorkOrderRecord` 增加可选 `approvedChecks?: VerifyCheckSpec[]`（批准方案快照：工作单批准卡通过时刻由宿主从信封/卡捕获；无则 undefined=走 config）——OBS-1 检测点③的快照源。

**`src/chat/delegate-tasks.ts`**：`slot.run` 改调 `runPiCodingDelivery(this.options.agent, slot.task, { signal })`；终态映射（§8「验收态映射为子任务终态，区分 failed/verification_failed」）：

| 交付结果 | 子任务 record |
| --- | --- |
| sessionStatus ok ∧ acceptance=verified / partial / unverified | status=succeeded，resultSummary 前缀 `[验收:verified]` 等 |
| ok ∧ acceptance=verification_failed | status=failed，reasonCode=`"verification_failed"` |
| ok ∧ acceptance=blocked | status=failed，reasonCode=`"verification_blocked"` |
| sessionStatus cancelled / timed_out / failed | cancelled / failed(`"timed_out"`) / failed(`"agent_failed"`)（现状语义不变） |

### 4.7 `src/chat/delivery-report.ts`（新增，FR-6 报告渲染，纯函数）

```ts
export function renderDeliveryReport(input: {
	sessionStatus; acceptance; rule?; workspaceRoot; modelSummary?: string;   // 模型最终回复首 400 字（标注「模型自述，未经宿主核实」）
	verify?: VerifyReport; fix?: FixLoopReport; stopReason?: RepairStopReason;
}): string
```

固定段式（总长 ≤4000 字，超长截断加省略标记）：

```text
【交付验收】<状态中文>（规则 <rule>；会话结束态 <sessionStatus 中文>）
工作区：<realpath>
变更摘要（模型自述，未经宿主核实）：<modelSummary>
验证结果（宿主执行，共 N 项 / 通过 x / 失败 y / 未完成 z）：
- [test] `npm test -- --test-concurrency=1` → 通过（exit 0，12.3s，证据 artifact:ab12cd34）
- [build] `npm run build` → 失败（exit 2，8.1s，指纹 f1e2…，摘录 artifact:…）
未验证项：
- [lint] 未执行：验证总预算耗尽
- 证据过期：[test] 的结果对应变更指纹 a1b2…，当前工作区已变化（需重新验证，不作为当前变更的通过证据）
修复尝试：2 轮（第 2 轮与第 1 轮失败指纹相同）｜停止原因：相同失败指纹重复
缓解建议：<按 stopReason 查表的可读建议>
未配置提示（source=none 时）：<AC-4 文案 + 配置指引>
```

字段与 AC-14 对齐：工作区/变更摘要（宿主标注来源）/逐检查（命令/退出码/耗时/范围/证据引用/是否过期）/未验证项（未执行原因、跳过项、过期证据对应变更）。长日志只出现 `artifact:<id>` 受控引用（模型/用户经 `tool_result_read` 分页；产物 3 天过期，读取失败时报告层显示「证据已过期清理」）。失败报告复用 `readableError` + `redactText`（AC-15）。多字节非 UTF-8：产物写入前 `redactText`，非法字节替换（`Buffer`→latin1 容错解码），报告只持引用。

### 4.8 配置与诊断（`src/config/config.ts` + `src/infra/diagnostics.ts`）

```ts
// config.ts 新段（layered 惯例；schema fail-closed——结构非法 loadConfig throw）
export interface VerifyCheckConfig { id?: string; cmd: string; scope?: string; timeoutMs?: number }
export interface VerifyConfig {
	checks: VerifyCheckConfig[];   // config.json verify.checks；cmd 非空字符串、id 缺省派生、scope 缺省 "custom"、timeoutMs 正整数
	fixAttempts: number;           // MINIPIBOT_VERIFY_FIX_ATTEMPTS / verify.fixAttempts，默认 2，范围 0..5
	checkTimeoutMs: number;        // MINIPIBOT_VERIFY_CHECK_TIMEOUT_MS / verify.checkTimeoutMs，默认 300000，范围 5000..600000
}
```

自修段 `selfRepair.verifyTimeoutS` **不动**（继续只服务自修验收）。运行段写入经 `updateRuntimeSection` 不丢运营者键（既有惯例）。`DiagnosticKind` 增加 `| "verify-stop"`（修复循环停止/范围篡改/验证引擎异常，summary 经 `redactText`）。

## 5. 数据模型与迁移

| 载体 | 变更 | 迁移/兼容 |
| --- | --- | --- |
| 工作单 JSON（`<stateDir>/tasks/`） | `WorkOrderPhase` 加 `acceptanceGate?`；`phases[i]` 加 `acceptanceStatus?`、`verifySummary?`；`WorkOrderRecord` 加 `approvedChecks?` | 纯加性可选字段；旧记录读取缺省 undefined（展示层按 unverified 呈现）；`/task resume` 读旧记录照常推进（orchestrate 只看 currentPhase）——**零迁移** |
| 受管审计 JSONL | 新 toolId `minipibot/project_verify` 事件（verb=verify） | 追加式，无迁移；`doctor --tool-audit <callId>` 直接可查 |
| ToolResultStore 产物 | 新来源 `project_verify`（HMAC scope 绑定既有机制） | 沿用 3 天过期；无迁移 |
| config.json | 新 `verify` 段（缺省空 checks=行为与现状一致） | 缺省即 NFR-5 兼容；schema fail-closed 仅对**显式写出**的非法结构生效 |
| 交付验收状态持久化 | 普通委派（pi_code_agent、/code pi、delegate_task）**不新增落盘**——acceptance 经返回对象/回执文本/子任务 record 存续；工作单按上行落盘 | Q7 约束：不成为跨会话可查询公共契约（无查询 API、无索引），维持 Standard 风险档 |

## 6. 测试策略建议（供 TA 参考；本节与 §10 是 GATE2 join 的对账基础）

- **单测（node --test，注入 fake run/createSession/runVerify，零网络零 LLM）**：
  - `test/chat/verify-acceptance.test.ts`：聚合映射全组合（重点：**ADV-1 空集/未配置短路为 unverified——固化用例**；A1 优先于 A3；A3 失败优先于 A4；stale 过滤后空集→empty_set；reasonCode=env_blocked 的 tool_error→A1）；sessionFallback 三映射；failureFingerprint 确定性/归一化（同失败不同时间戳同指纹；不同失败不同指纹）/redact；nextRepairStop 全分支序；phaseGatePasses 四行真值表。
  - `test/chat/project-verify.test.ts`：resolveVerifyChecks 优先级与 candidates 不执行；单检查终态映射矩阵（exit 0/非 0/throw/timeout/各 denied/敏感硬拒→后端 0）；autoAllow 组合（verify-config 精确匹配放行、非精确不放行、删除类不放行）；digest 确定性+skip+truncated+stale；evidence 字段完整性（AC-3 逐字段）；预算耗尽→not_run/budget_exhausted；引擎异常 fail-closed。
  - `test/chat/coding-delivery.test.ts`：ok+全 pass→verified；**非空文本+exec_failed→verification_failed 且 text 仍含模型回复（AC-1）**；cancelled/timed_out 不执行验证（AC-2）；修复循环：1 轮修复后 verified；2 轮失败停止+缓解建议（AC-8）；指纹重复/审批拒/取消/环境阻各停止路径（AC-10）；scope 篡改三检测点（AC-9），含**修复轮修改测试文件内容（改断言/`it.skip`/放宽 expect，不删文件）→scope_tampered + verify-stop 诊断 + 该修复轮不采纳**固化用例（TC-407 改断言分支的架构锚，GATE2-R1）；验证引擎内 abort→acceptance=cancelled + 已跑检查记 not_run/aborted + 已跑部分不记通过（TC-106 显式用例，OBS-G2-2）；报告渲染边界与脱敏（AC-14/15）。
  - `test/chat/task-workorder.test.ts`：推进门（verified 推进 / verification_failed 停当前阶段 / partial 仅 acceptanceGate=partial 推进 / 未配置空集放行）；记录字段；resume 兼容旧记录；approvedChecks 快照传递。
  - `test/chat/delegate-tasks.test.ts`：终态映射表逐行（reasonCode 可区分）。
  - `test/tools/coding-exec.test.ts`（既有文件追加）：terminal/reason 加性字段各分支。
- **e2e 装配级（test/e2e-coding.test.ts 追加，真装配+注入会话工厂，详见 §10）**：工具可见性、system prompt 内容、受管 callId 审计终态、fail-closed——AGENTS.md 硬要求「新增集成能力必须装配级断言」的落点。
- **命令**：`npm run build`；`node --experimental-strip-types --test test/<file>`；`npm test` 全绿回归（现有 e2e 的「主会话不持有 read/bash」「审批门禁/敏感硬拒」「codemode」「工作区标注」断言不得退化）。

## 7. 关键设计决策与备选取舍（可逆性标注）

| # | 决策 | 备选与否决理由 | 可逆性 |
| --- | --- | --- | --- |
| D1 | 验收语义独立纯域模块 `verify-acceptance.ts`（类型+聚合+指纹+停止条件，零 IO） | 散在 coding-agent/task-workorder——被否决：三入口共享语义正是 GATE1 QA-2 指出的漂移源，必须单点 | 可逆（纯函数搬家零风险） |
| D2 | 验证命令执行复用 `runCodingCommand` 门禁链（加性返回 terminal），敏感/硬拒先行、autoAllow 组合闭包、同步审批、abort 贯通 | ① self-repair `hostExec` 直跑——否决：绕过审批链，违反 FR-2/全局硬约束(3)；② 引擎内重写门禁序列——否决：双实现漂移 | 可逆 |
| D3 | project_verify 注册目录条目 `minipibot/project_verify`（group=coding，deferred），定义在 host-tools、装配在 buildManagedTools、守卫/发现/熔断全继承 | 只做内部原语——否决：违背 Q1 默认与 e2e 工具可见性硬要求；direct 常驻——否决：低频重 schema，deferred 省 token（P2 惯例） | 可逆 |
| D4 | 变更指纹 = 受控全量路径+内容 hash（有界 5000 文件，skip .git/node_modules） | git diff 摘要——否决为 v1 主案：scratch 工作区常无 git、status 行不绑定内容（同文件两改同指纹，漏报 stale）；未来可作 git 仓库优化路径 | 可逆 |
| D5 | 修复循环内聚在 `runPiCodingDelivery`，三入口共用；`runPiCodingTurn` 保持纯委派语义不动 | 循环放 workorder——否决：pi_code_agent、/code pi 也要修复能力，会三处重复；循环进子会话——否决：验证必须出子会话（宿主权威） | 可逆 |
| D6 | `sessionStatus=failed → acceptance=unverified(reason=session_failed)` | 冻结枚举无 "failed" 值，无法字面「取同值」；增第 8 值——否决：GATE1 冻结七值枚举且 AC 矩阵已锚定，加值破坏 R.2 对账；映射 blocked/verification_failed——否决：无验证执行时二者均虚构语义。**GATE2 重点复核项** | 语义级半可逆（改映射是一处纯函数） |
| D7 | 工作单阶段门对「未配置检查集」放行（source=none ∧ ok → 推进，验收记录 unverified） | 一律要求 verified——否决：与 NFR-5「未配置部署维持现状不阻塞」直接冲突，存量工作单全挂 | 可逆（单点谓词） |
| D8 | `partial` 推进门：仅阶段显式 `acceptanceGate:"partial"`（SKILL.md `[accept:partial]` 宿主解析）且工作单卡用户批准 | 模型运行期申请放宽——否决：验收规则不可由模型调低（硬约束 3） | 可逆 |
| D9 | 验证 pass 的受管收口 `needsApproval:false`（命令级审批由门禁链承担，审计三边界完整） | needsApproval:true——否决：命令已逐条过门禁链，再出受管卡=双重审批，验证基本不可用 | 可逆 |
| D10 | 验证日志走 `ToolResultStore` 受控产物（HMAC scope + tool_result_read 分页 + 3 天过期） | spillover 文件桩——否决：主会话无 read 工具，文件路径对模型不可达；双轨制否决 | 可逆 |
| D11 | delegate_task 顺带接入 delivery（验收态映射子任务终态） | 维持 status!=="ok" 旧判定——否决：§8 影响面明列该文件，且 FR-5 终态可区分要求 reasons 可辨识 | 可逆 |
| D12 | 证据/状态不落新存储、不建查询 API（进程内返回对象 + 工作单记录） | 独立 delivery 记录文件/跨会话索引——否决：触发 Q7 升档信号（跨会话公共契约），且 NFR-3 有界纪律 | 可逆 |

## 8. 风险与工作量评估

**规模：L**。新增 4 文件（约 700 行）+ 修改 9 文件（约 400 行净增）+ 测试约 900 行；跨 chat/tools/config/infra/test 五个目录。

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| runCodingCommand 加性改动波及既有调用方/断言 | 中 | 只增可选字段；既有 e2e 文案断言（DENIED/FORBIDDEN/exit_code）逐条回归 |
| 双重审批/审批疲劳（admin 验证每轮出卡） | 中 | D9 + verify-config 精确匹配 autoAllow；文档明示「删除类/网络外发类仍必出卡」 |
| 超大工作区 digest 成本（Pi 4 SD/IO） | 中 | 5000 文件上限 + skip 清单 + truncated 标记；实测待上机（不对外表述实测结论） |
| 修复循环把 600s 预算打满导致工作单超时观感 | 低 | fixBudgetMs 共享口径 + attempts 上限 + 停止条件诊断 |
| runManaged fail-closed 化破坏现有隐性 fail-open 依赖 | 中 | 逐入口补 coding invocation（assembly 已有、workorder 本设计补、定时任务无编码面不受影响）；全量回归 e2e |
| 模型操纵 package.json 改 test script 语义（更深层对抗面） | 低 | 超出宿主确定性判定合理边界——纵深防御：检测点①② + stale digest + verify-stop 诊断 + 工作单人工审阅 + 报告披露（OBS-G2-4，不机制化） |
| 聚合语义与 03-test-cases v1 漂移 | 低 | §10 逐 AC 映射表随文档交付，GATE2 join 对账 |
| 工作单旧记录兼容 | 低 | 纯加性字段 + resume 路径单测 |

## 9. 对待确认问题的处置（Q1–Q8 全部采纳需求建议默认方案，偏差已标注）

- **Q1 暴露形态**：采纳默认——`minipibot/project_verify` 目录条目（group=coding，deferred），仅 privileged 会话装配；模型经 tool_search 激活；宿主收口审计（D3/D9）。
- **Q2 字段落点**：采纳默认——新结构化入口 `runPiCodingDelivery` 返回对象（保留 status/text 兼容字段）；工作单记录加 `acceptanceStatus` 等可选字段，旧记录缺省 unverified 展示。
- **Q3 失败指纹**：采纳默认并固化参数——`specId+exitCode+归一化失败输出前 40 行（截 4000 字）` 的 sha256；归一化规则见 §4.1（redact→时间戳/绝对路径/长 hex→占位符）；测试固定正反例。
- **Q4 配置载体**：采纳默认方向，落点为 config.json 新 `verify` 段（`checks/fixAttempts/checkTimeoutMs`，fail-closed）；projects.json 自修字段不动（避免跨域耦合——对本默认的一处收窄，理由：projects.json 面向自修注册表，编码工作区未必是注册项目，自动映射会引入隐式命令执行面）。
- **Q5 partial 推进**：采纳默认——默认不推进；`[accept:partial]` 宿主解析 + 工作单卡用户批准（D8）。
- **Q6 后台承载**：采纳默认——验证在委派轮内同步执行（逐检查限时+总预算），仅日志读取走 `tool_result_read` 分页；不新增常驻进程。
- **Q7 升档规避**：本设计显式不出现两信号——验证结果不作跨会话公共契约（D12），验证命令仅本机执行（复用既有编码后端 local/wsl/ssh，无新增外部系统）→ 维持 Standard。
- **Q8 预算关系**：采纳默认——共享：工作单 `spentMs` 累计 delivery 全程墙钟、`fixBudgetMs` 取 order 剩余预算；attempts 上限可配置非额外预算；不足即停止条件。

**GATE1 建议性意见处置**：
- **ADV-1（必须处置）**：`aggregateAcceptance` 第 2 步显式短路——未配置/空检查集（含 stale 过滤后空集）在进入 A2 判定**之前**返回 `{unverified, rule:"empty_set"}`，空集永不进 A2 空真；`project_verify` 单测固化（§6 第一条用例组首项）。
- **OBS-1（缩小范围检测点清单，AC-9 落地）**：检测点① 命令集快照——委派开始时 `setDigestOf(resolve)` 存快照，每轮修复前重解析比对，不一致→`scope_tampered`（config 被外部（运营者）正当修改同样触发停止——fail-closed 宁停不判，运营者重新委派即可）；检测点② 测试文件快照（存在性 + 内容，GATE2-R1 升级）——检查集 watch 范围（`**/*.test.*`、`**/*.spec.*` 及 check 显式 `scope` 关联文件模式）在委派开始/每轮修复后两次快照：**存在性清点 + 逐文件内容 hash**（复用 `computeChangeDigest` 的 per-file hash，watch 范围有界已有），与委派开始快照比对——**删除或内容变化任一 → `scope_tampered`**（原仅检测删除，漏 AC-9 明文禁止的「改断言」分支：内容弱化/`it.skip`/放宽 expect 不删文件即可使测试转绿→verified，验收被调低）。**无误伤论证**：修复轮 fixTask 已显式禁止触碰测试文件与断言，且修复本应只改实现代码（不在 watch 范围内），故 watch 范围内任何内容变化均属篡改，不存在合法变更误判；确需重构测试的场景由运营者重新委派承载（fail-closed 宁停不判，同检测点①口径）；检测点③ 阶段验收门字段——`acceptanceGate` 为宿主解析/宿主写，模型无写面，非法值 fail-closed 回退 `"verified"`（更严方向）。三检测点任一命中：该修复轮作废、诊断 `verify-stop/scope_tampered`、报告披露、不再以被削弱范围重验。
- **OBS-2（并发语义）**：验证并发**复用 workspace 锁，不复用 gateway 共享槽**——gateway 槽管入站对外请求，与本地验证不同域；委派全程已在 `workspace.run` 锁内（同链重入），检查串行执行即满足 NFR-3「串行或受并发上限约束」；跨工作区并行天然按各自锁与各自 digest 隔离。

## 10. AC 1..17 可测性映射（实现路径 + 可测点；★ = 需 test/e2e 装配级断言）

| AC | 实现路径 | 单测可测点 | e2e 装配级断言 |
| --- | --- | --- | --- |
| AC-1 | delivery③④：ok+`exec_failed`→A3；workorder `phaseGatePasses` 返回 false→停在当前阶段 | delivery/workorder 单测（注入 runVerify 返回 exec_failed） | — |
| AC-2 | delivery②：sessionFallback 先于验证；信号短路 | 单测断言 runVerify 未被调用 + acceptance=cancelled/timed_out | — |
| AC-3 | 引擎逐检查证据字段 + A2 | 字段完整性矩阵（cmd/工作区/exit=0/耗时/scope/artifactRef）；stale 全无 | ★ project_verify 工具可见（目录 deferred 投影）+ 真装配调用回执逐条列出 |
| AC-4 | 引擎 source=none 短路 + 各 reasonCode 文案 | 未配置/跳过/审批拒/超时四文案快照断言；覆盖范围=0 | — |
| AC-5 | 引擎预扫描 classifyScript + autoAllow 排除删除类 | 敏感/硬拒命令→not_run/security_rejected、后端 0、审批不可放行 | ★ 既有敏感/硬拒 e2e 场景扩展一条 verify 命令变体 |
| AC-6 | digest 前/后绑定 + aggregate stale 过滤 + 报告过期段 | 验证后改文件→stale、重验→指纹更新 | — |
| AC-7 | 六终态独立 + A1–A5 投影 | 四情形×投影全组合真值表（approval_denied→blocked；tool_error/timed_out/not_run 单独→unverified；与 pass 并存→partial） | — |
| AC-8 | delivery 修复循环 | ≤2 轮；每轮重验重判；第 2 轮失败停止+现场+缓解建议；approval_denied/环境阻 0 轮启动 | — |
| AC-9 | OBS-1 三检测点（②=存在性+逐文件内容 hash：删除或改断言等内容变化任一命中，GATE2-R1） | 三检测点逐一触发→scope_tampered+诊断+不采纳；**改断言（内容变化不删文件）分支宿主确定性命中**（TC-407 锚） | — |
| AC-10 | nextRepairStop 全分支 | 五停止条件终态与文案 | — |
| AC-11 | FR-5：三入口 coding invocation 全量传递（含 workorder taskId）+ 子会话写读族 invoke | delegate/workorder 终态映射 reasonCode 可区分 | ★ 真装配下各入口执行一次含写委派 → audit JSONL 按 callId 对账 requested→settled；注入失败探针→终态非 succeeded |
| AC-12 | pi-coding `runManaged` 改 fail-closed + workorder 补 coding | 缺 invocation/scope → 拒绝文本（0 执行） | ★ 无 coding invocation 的 deps 构建子会话 → 写工具执行被拒（装配级） |
| AC-13 | CODING_ROUTING_RULES 追加 + 工具注册 | 路由规则文本常量快照 | ★ pi_code_agent 可见 + system prompt 含路由规则 + `npm run build` 干净 / `npm test` 全绿（本 AC 即 e2e 主锚） |
| AC-14 | renderDeliveryReport 字段段式 + ToolResultStore 引用 | 报告含四要素 + 正文无原始日志（只 artifact 引用） | — |
| AC-15 | readableError + redactText | 失败报告脱敏快照（密钥样例→[REDACTED]） | — |
| AC-16 | A4 聚合 + 推进门 partial 分支 + 报告 | 3 检查 2 pass 1 not_run → partial；工作单默认停；报告列 2 项证据+1 项原因 | — |
| AC-17 | A1 聚合（含 env_blocked 精化）+ 修复 0 轮 + 后端 0 + 报告指引 + 工作单停 | approval_denied→blocked≠verification_failed；修复轮数=0；后端调用计数=0 | — |

## 11. 安全边界与装配不变量清单（硬约束逐条对账）

1. **装配不变量不回退**：`src/agent/session.ts` 零改动（noTools:"builtin"、能力经 customTools、不传 tools:[]）；project_verify 仅经 `buildManagedTools`（BRD-008 受管装配单点）注入 privileged 会话；主会话信任判断沿用 `trustFor/chatToolsFor` 单点语义（新工具在其产物集合内，不在别处复制判断）；群聊/普通单聊结构性不可见。
2. **工具循环熔断继承**：project_verify 是会话 customTools，TurnToolBreaker 自动覆盖（单轮 20 次上限）；验证引擎宿主侧不经模型循环，无熔断面。
3. **审批链不可绕过**：验证命令逐条走 runCodingCommand 全链；敏感/硬拒先行且不可经审批放行（AC-5）；verify-config autoAllow 仅精确匹配且删除类/网络外发类被链内 `requiresIndividualApproval` 前置排除；工作单/委派的 bashGate 原样传入。
4. **验收规则不可由模型调低**：命令集只来自 config/批准方案快照（模型参数仅 scope 过滤意图）；OBS-1 三检测点每轮复核；工作单推进门谓词宿主持有。
5. **证据卫生**：日志先 `redactText` 再入库；指纹是 hash 不含内容；报告只持 `artifact:<id>` 受控引用（HMAC scope 绑定、跨主体不可读、3 天过期）；`subjectDigest` 不泄漏文件内容到任何日志。
6. **TS erasable**：全部新类型用 union type（`AcceptanceStatus` 等均为字符串字面量联合），无 enum/namespace/参数属性；`as never` JSON Schema cast 沿用既有惯例并附 SAFETY 注释。
7. **无新外部依赖、无新网络面**：执行复用既有编码后端；测试 fake run/loopback，不触真实企微/计费端点。
8. **不推送、不外部写入**；实现阶段全部改动在 worktree `/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/023-coding-verification`（本工序未触碰）。

## 12. 实现顺序建议（F-DA-C 参考，非强制）

1. `verify-acceptance.ts` + 单测（纯域，先行合入语义基线）；
2. `coding-exec.ts` 加性 terminal 字段 + 既有测试回归；
3. `project-verify.ts`（resolve/digest/runVerification）+ 单测；
4. `coding-delivery.ts` + `delivery-report.ts` + 单测；
5. 三入口切换（coding-agent / task-workorder / delegate-tasks）+ pi-coding fail-closed + 单测；
6. 受管装配（host-tools/tool-assembly/assembly/config/diagnostics）+ e2e 断言（§10 ★ 项）；
7. 全量 `npm run build` + `npm test` 回归。
