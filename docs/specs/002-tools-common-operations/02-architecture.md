# 架构设计：常用工具操作增补（BRD-008 B 批）

> `CHANGE_ID=002-tools-common-operations` · `DOMAIN_ID=001-tools`（复用） · `TRACK=brd` · 风险档 `Strict`（GATE1 终审维持） · 完整路径 · F-AA
>
> 设计基线：冻结需求 `01-requirements.md` SHA-256 `871a4173481a9ba72d1b1f191e09110aa13eb50f15b410d5d654974086f3920d`（本文写作时实核一致）；代码现状基线 = worktree `feature/002-tools-common-operations` @ `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`（只读抽查，树干净，含 A 全部提交）。A 批工件（`docs/specs/001-tools-foundation/**`）只读衔接，不放松其任何边界。对齐基线：Hermes `2ec6d6b3`、Pi SDK `1.7.0`（锁定不变）。
>
> [冻结需求](01-requirements.md) · [GATE1 评审](01-requirements-review.md) · [A 批架构](../001-tools-foundation/02-architecture.md) · [BRD-008](../../brd/008-tools-module.md) · [能力对照](../../brd/008-tools-module-inventory.md)

## 1. 需求引用（FR/AC 编号映射）

以 GATE1 PASS 的冻结需求为合同（FR-1～9 / NFR-1～6 / AC-1～9 / Q-1～8；Q-8 缺省额度经 GATE1 裁决接受为可逆初值）。逐条设计落点与验证入口：

| FR / AC | 需求要点 | 设计落点 | 测试入口 |
|---|---|---|---|
| FR-1 / AC-1 | 工作区七工具延续 + 统一 diff 补丁 + 版本检查/检查点/回退 | §4.1 `tools/workspace-patch.ts`、`tools/workspace-state.ts`、`tools/pi-coding.ts` 接线 | TC-B1 组（03 v1 对齐于 GATE2） |
| FR-2 / AC-2 | 后台作业（submit/poll/log/wait/write/stop/close/list）、归属绑定、环形缓冲、必杀 | §4.2 `tools/job-process.ts` | TC-B2 组 |
| FR-3 / AC-3 | `execute_code` 独立受管能力、双后端同链同管、无 RPC 回调面 | §4.3 `tools/execute-code.ts` | TC-B3 组 |
| FR-4 / AC-4 | 可替换搜索/提取提供方、复用 fetch-url 边界、未配置零连接 | §4.4 `tools/web-search.ts` | TC-B4 组 |
| FR-5 / AC-5 | MCP 受控装配（stdio/Streamable HTTP）、缺省 deferred、R02 收口、生命周期 | §4.5 `src/chat/mcp-assembly.ts`（OBS-1 落点） | TC-B5 组 |
| FR-6 / AC-6 | 有界委派（spawn/list/steer/stop/continue）、并行 2、树级取消、越权 0 执行 | §4.6 `src/chat/delegate-tasks.ts` | TC-B6 组 |
| FR-7 / AC-7 | 私有任务面板全生命周期 + 一次性到期动作 + 0 跨主体 | §4.7 `src/chat/task-panel.ts` | TC-B7 组 |
| FR-8 / AC-8 | local/Docker 后端能力披露、fail-closed 不回退、/status 与 doctor 解释 | §4.8 `tools/coding-backend.ts` 增量 + `src/ops/doctor.ts`、`src/chat/commands.ts` | TC-B8 组 |
| FR-9 / AC-9 | 全入口回归 + 授权矩阵抽查 + 未启用零创建/启用可回收 | §4.9 装配接线 + §6 回归矩阵 | TC-B9 组（e2e/assembly） |

NFR 落点汇总：NFR-1 → §4.5/§4.9 装配门（未启用零连接/零子进程/零容器）；NFR-2 → §4.2/4.3/4.5/4.6 预算表 + OBS-3 上限校验；NFR-3 → §4.1/4.2 有界存储（环形 512KiB、检查点 20 份/64MiB、8KiB 分页、redact 全覆盖）；NFR-4 → §4.2/4.5/4.7 回收（idle stop TTL 15min、MCP 停用即失效、面板 30 天、到期动作一次性）；NFR-5 → §5 config.json schema fail-closed + union 只增不减；NFR-6 → §6 T2/T3 命令与证据要求。

## 2. 现状分析（相关模块与既有模式，worktree @ e2a1bc7 实核）

| 基线事实（A 已验收） | B 的接缝与增量 |
|---|---|
| `src/agent/tool-catalog.ts`：`ToolCatalog.register/registerFactoryOnly/project/visible/direct/deferred/diagnostics`，组 `tools.groups.<g>=off|direct|deferred` 现读（`readGroupsFromConfig`），四态 + conflict/factory_only；`src/agent/tool-discovery.ts`：`wrapWithExecutionGuard` + 受限 `createToolSearchExtension` 工厂。 | 新工具（web/面板/委派/作业接口/MCP 目录项）经同一 `registerCatalogEntries`/`ToolCatalog.register` 注册；MCP 工具目录项由 B 新增的注册路径写入（§4.5），组归属映射（Q-5）落在目录条目 `group` 字段。 |
| `src/agent/tool-invocation.ts`：`ManagedInvocation.invoke(plan, scope, opts)` 收口 参数校验→三审计门→授权复查→审批绑定（`ApprovalBinding` HMAC）→唯一终态 CAS→`InvocationReceipt`；`ActiveAuditCheckpoint` 容量 256。 | 全部 B 新执行面复用同一管道。需新增一个**分段复用形态**：`beginInvocation`/`settleInvocation` 导出（由 `invoke` 内部重构抽出），供 MCP 守卫扩展在「宿主不直接驱动执行」的场景使用（§4.5）。 |
| `tools/pi-coding.ts`：SDK 七工具 + `checkedPath`（工作区 ∩ 只读 skills，`O_NOFOLLOW`/`nlink===1`）+ `CodingBashGate`（review/requestApproval）注入 `runCodingCommand`；`createPiCodingTools` 按当前 workspace root 重建工具实例。 | B 在同一构造点追加 `patch`/`checkpoint_rollback`/`process_manage`/`execute_code`/`tool_result_read`，全部走 `checkedPath` 边界与轮级熔断（session.ts breaker 包 customTools）；写族操作前挂版本检查+检查点（§4.1）。 |
| `tools/coding-exec.ts`：门禁链（classifyScript 敏感/硬拒 → 只读免审 → reviewer → 审批卡）+ `runProcess` 内核（detached 进程组、超时 SIGKILL、onData 流式、128KB 截断）；`tools/coding-backend.ts`：local/docker 后端、容器名=workspace 哈希、加固 flags、idle sweep（60s sweeper 调 `sweep()`）、每日 pruner、fail-closed 不回退、Windows 守卫。 | FR-2 作业复用 `runProcess` 语义派生**不等待退出**的 `spawnJobProcess`（§4.2）；FR-3 `execute_code` 直用 `runCodingCommand` + 后端选路；FR-8 仅补能力披露与诊断，不改生命周期语义。 |
| `tools/fetch-url.ts`：`isPublicIp`/DNS 固定/SSRF 校验/重定向与字节上限/`extractReadableText`/`createFetchUrlTool`。 | FR-4 `web_extract` 复用其内核：抽出可复用函数 `fetchPublicText`（行为保持，`createFetchUrlTool` 改为薄壳——A 回归不变形）。 |
| `src/chat/approval.ts`：pendingKind 双轨（command/script/mount/task/**managed**）、显式审批 ID 通用、裸命令按 pendingKind 路由；`src/chat/task-workorder.ts`：`ApprovalGate.request(kind:"task", opts.card)` 整单审批、阶段委派 `runPiCodingAgent`。 | MCP 写工具、检查点回退、面板到期动作、作业 submit（ask 时）全部经 `managed` 卡或宿主直答路径；工作单编排直接复用。 |
| `src/chat/coding-agent.ts`：`runPiCodingAgent`（workspace.run 锁 + inMemory 子会话 + 一轮 runTurn + dispose）、`createPiCodeAgentTool`、abort 贯通。 | FR-6 `delegate_task` 在其上派生：子任务注册表 + 并行信号量 + 树级取消（§4.6）；`pi_code_agent` 保留不动（AC-9 回归）。 |
| `src/agent/session.ts` `createBotSession`：`extensionFactories: discoveryHandle ? [discoveryHandle.factory] : (opts.extensionFactories ?? [])`；`noTools:"builtin"`、memory/熔断/narrowAfterCreate。 | 一处小改：工厂列表改为 `[discoveryHandle?.factory, mcpGuardHandle?.factory, ...(opts.extensionFactories ?? [])]` 连接（§4.5），A 语义（无 discovery 则直传）保持。 |
| `src/config/runtime-config.ts`：`OPERATOR_SCHEMA` fail-closed、`reloadHotConfig`（HOT_ENV env 优先）、`updateRuntimeSection`；`src/config/config.ts` AppConfig 平铺键。 | 新增六段 schema：`mcp`/`web`/`jobs`/`checkpoints`/`panel`/`agents`（§5）；热键分类：`web.*`/`jobs.*`/`checkpoints.*`/`panel.*`/`agents.*`/`mcp.servers.*.enabled` 热生效（经既有 retire 重建机制），`mcp` 结构变更需重启。 |
| SDK 1.7.0 实核：`createMcpExtension(options)` 支持 `loadConfig?: (ctx)=>LoadedMcpConfig`（**缺省会读 agent 目录与受信项目 mcp.json**）、`startupWaitMs` 缺省 10000；exposure 缺省 **`codemode`**，档位 direct/deferred/hidden/codemode，`toolExposure` 逐工具覆写；工具名 `mcp__<server>__<tool>`；stdio 停止 = 关 stdin→SIGTERM→SIGKILL 进程组；HTTP 断连退避重连、工具清单变更自动增撤。扩展 API（`dist/core/extensions/types.d.ts` 实核）：`on("tool_call")` 可 **block+reason**（CustomToolCallEvent 覆盖任意 `mcp__` 名，input 可就地改写）、`on("tool_result")` 可改写 content/structuredContent/isError、`on("mcp_servers_change")`、`ctx.executeTool(name, args)`（嵌套调用 id=`<parent>/<n>`，同样过钩子）。 | FR-5 的三项关键防御全部有 SDK 接缝支撑：①`loadConfig` 显式单源（堵住全局/项目 mcp.json 回退）；②宿主在 `loadConfig` 返回前逐 server/逐工具强制覆写 exposure（OBS-1：SDK 缺省 codemode 必须**在配置层显式覆写**为 deferred 且 `autoEnableCodemode:false`）；③R02 收口经宿主守卫扩展的 `tool_call`/`tool_result` 钩子（§4.5），不依赖 SDK permission 语义。 |
| 环境：docker daemon 本机不可用（R08 docker 验证待环境，设计按 fail-closed 不回退 + fake runner 单测双轨）；Windows 开发形态既有约束照旧（docker WindowsGuard、PATH bash）。 | AC-3/AC-8 的 Docker 段写明双轨证据形态（§6）；AGENTS.md「沙箱已移除」句与实码不一致属上游文档治理（GATE1 OBS-2），本文一律以 worktree 实码为现状基线：`coding-sandbox.ts` bwrap 在位、`MINIPIBOT_SANDBOX=auto`、gate-only 降级可解释。 |

## 3. 方案总览

B 不引入新的进程、新的 ModelRuntime 或新的执行信任模型；全部增量是在 A 的受管管道上**扩目录、扩执行面、扩配置段**：

```mermaid
flowchart LR
  subgraph 入口层
    DM[管理员单聊] ; T[终端操作员] ; WO[工作单编排] ; CODE["/code pi"]
  end
  subgraph 受管装配层
    ASM["chatToolsFor / buildChatToolset（信任矩阵单点）"]
    CAT[ToolCatalog 目录投影]
    DISC[tool_search 工厂（A）]
    GUARD["MCP 守卫扩展（B 新增）"]
  end
  subgraph 受管调用管道（A R02）
    INV[ManagedInvocation begin/settle]
    AUD[tool-audit 三审计门]
    APV[ApprovalGate pendingKind=managed]
    RES[tool-results 产物分页]
    BRK[TurnToolBreaker 轮级熔断]
  end
  subgraph 执行面（B 新增/扩展）
    WS["工作区工具+patch/checkpoint（tools/workspace-*）"]
    JOB[后台作业 process_manage]
    EXC[execute_code]
    WEB[web_search / web_extract]
    MCPX["SDK createMcpExtension（stdio/HTTP 传输生命周期）"]
    DEL[delegate_task 委派树]
    PANEL[task_panel 面板+到期动作]
    BE["coding-backend local/docker"]
  end
  DM --> ASM ; T --> ASM ; WO --> ASM ; CODE --> ASM
  ASM --> CAT --> DISC
  ASM --> GUARD
  WS --> INV ; JOB --> INV ; EXC --> INV ; WEB --> INV ; DEL --> INV ; PANEL --> INV
  MCPX -. 工具注册/调用 .-> GUARD
  GUARD --> AUD
  INV --> AUD --> APV --> RES
  INV --> BRK
  WS --> BE ; EXC --> BE ; JOB --> BE
  APV --> DM
```

要点：

1. **单点不变**：信任矩阵仍只有 `trustFor`/`chatToolsFor`（`src/chat/assembly.ts`）；B 的全部新工具可见性判定只在装配点扩展，不在别处复制判断。
2. **收口不变**：新执行面一律经 `ManagedInvocation`（或其分段形态）——调用 ID、三审计门、审批绑定、唯一终态、产物分页、轮级熔断与 A 完全同构；**不存在绕过管道的新执行入口**（AC-1～7/9 的对账契约）。
3. **MCP 双层**：SDK 扩展继续独占传输生命周期（连接/命名/曝光声明/重连/停机回收——复用而非重造），宿主守卫扩展在钩子层收口授权/审批/审计/熔断/并发/产物；配置单源 `config.json mcp.servers`（§5），`loadConfig` 显式构建 `LoadedMcpConfig`，全局/项目 mcp.json **零读取**。
4. **有界一切**：作业环形缓冲、检查点配额、面板留存、委派并行度、MCP 并发——全部可配、schema fail-closed、超限有回执。
5. **fail-closed 不回退**：Docker 显式选择失败即失败（既有语义钉住）；MCP 未配置/凭据缺失/曝光档位非法 → 目录原因可定位、零连接；搜索提供方未配置 → 工具不声明、零外呼。

## 4. 模块与接口设计

### 4.1 工作区文件操作：补丁、版本检查、检查点与回退（FR-1）

新增 `tools/workspace-patch.ts`（纯函数）与 `tools/workspace-state.ts`（读跟踪 + 检查点管理），接线点在 `tools/pi-coding.ts`。

**统一 diff 补丁 `patch` 工具**：

```ts
// tools/workspace-patch.ts —— 纯函数，可独立单测
interface Hunk { oldStart: number; oldLines: string[]; newLines: string[]; context: string[] }
function parseUnifiedDiff(diffText: string): { hunks: Hunk[] } | { error: string };
function applyPatchAllOrNothing(current: string, patch: { hunks: Hunk[] }):
  { ok: true; content: string } | { ok: false; firstMismatch: { hunkIndex: number; line: number; expected: string; actual: string } };
```

- 补丁工具 `patch({ path, diff })`：`diff` ≤256KiB；目标文件经 `checkedPath`（工作区边界，只读 skills 不适用）；先 `parseUnifiedDiff`，再读当前内容逐 hunk 以**精确上下文匹配**（不做模糊匹配/fuzzy offset——刻意 fail-closed，Hermes 的模糊回退不引入）；任一 hunk 失配 → **零部分应用**，回执报告首个失配的 hunk 序号与行号；全部匹配 → 经写族受管写入路径落盘（版本检查 + 检查点，见下）。
- 大文件读取分页：SDK `read` 工具（offset/limit）行为保持；`search_files` 语义由既有 `find`/`grep` 承接——AC-1 的「搜索/读取结果完整且可续页（8KiB 码点边界）」由 SDK 分页 + 超长 grep/find 输出走 A 的 `spillResult`（100K 字符阈值 → 产物 → `tool_result_read` 分页，8KiB 码点边界为产物页常量）满足，不改 SDK 工具。

**受管写入版本检查 + 检查点**：

```ts
// tools/workspace-state.ts
class WorkspaceStateManager {
  // 读跟踪：read/edit/write/patch 命中文件时记录 baseSha256（会话内存，per 委派实例）
  trackRead(root: string, relPath: string, sha: string): void;
  // 受管写入前置门：返回 null=放行；返回 reason=拒绝（基准失配/敏感目标/配额不可用）
  beforeManagedWrite(root: string, relPath: string, currentSha: string | null): { ok: true } | { ok: false; reason: string };
  // 检查点：写入前对受影响文件快照（先写 checkpoint 成功，才允许写目标文件——fail-closed）
  capture(root: string, relPaths: string[]): Promise<{ checkpointId: string } | { error: string }>;
  // 回退：仅恢复本会话受管写入过的文件；窗口后外部修改的文件保留用户版本并逐文件列明
  rollback(root: string, checkpointId: string): Promise<{ restored: string[]; keptUserVersion: Array<{ path: string; reason: string }> }>;
}
```

- **触发点**：`write`/`edit`/`patch` 三类受管写入统一在 SDK 工具的 `operations.writeFile` 覆盖层内执行 `beforeManagedWrite` → `capture` → 实际写（顺序固定，`capture` 失败即拒绝本次写入——「不出现已写无快照」，冻结 §5）。
- **版本检查语义**：会话内该文件有已跟踪 base（read 或上一次受管写入的 sha256）且当前实际内容 sha ≠ base → 拒绝覆盖（回执要求先重新 read）；文件存在但无跟踪 base（本会话首次写）→ 放行并建检查点；文件不存在 → 放行。同文件并发受管写由「CAS 语义」承接：两个写入者基于同一 base 时，先写者改变内容，后写者的版本检查在 `beforeManagedWrite` 处失配被拒并要求重读（冻结 §5 并发条目）。
- **敏感目标检查（AC-1 拓宽）**：写族工具（write/edit/patch/rollback）与 read 对命中 `MINIPIBOT_SENSITIVE_PATTERNS` 子串的路径一律拒绝（0 执行、0 读取）；理由码 `sensitive_target`。这是相对 A 的**只紧不松**（A 的编码文件工具未做敏感路径检查；AC-1 明文要求「路径越界/敏感目标拒绝 0 执行」），在 §8 风险表标注对 A 回归的影响面核对项（skills 只读放行路径不受影响——SKILL.md 不含敏感子串）。
- **检查点存储与配额（NFR-3/Q-8 初值）**：`<stateDir>/tmp/checkpoints/<sanitizeId(workspaceRoot)>/<seq>/`，每检查点 = `manifest.json`（seq、时间、文件清单、逐文件 sha256、bytes）+ `files/<basename>`（0600）；每工作区保留最近 **20 份或 64MiB 总量**（先到先淘汰，FIFO），`checkpoints.enabled=false` 可整体关闭（关闭时受管写入仍允许但无回退能力，回执与 /status 明示）；目录在 `<stateDir>/tmp` 下自然受 3 天 tmp-cleanup 约束（NFR-3），淘汰与清理都由 `WorkspaceStateManager` 在写入时惰性执行。
- **回退工具 `checkpoint_rollback({ checkpointId? })`**：缺省回退到最近检查点；仅允许恢复**本会话受管写入过**的文件（manifest 内且会话写集含该路径）；逐文件判断「当前内容 sha == 检查点记录的写入后 sha」→ 恢复，否则视为回退窗口后被外部修改 → **保留用户版本并列入回执**（AC-1 判定口径）。回退本身也是受管写入（建回退前检查点，可再次回退）。

**R02 对账接线（AC-1「全部动作产生调用 ID 与审计终态」）**：`createPiCodingTools` 增加可选 `invocation: ManagedInvocation` + `InvocationScope` 参数（由 `runPiCodingAgent` 构造并传入，scope 含 botId/subject/entry/chatKey/taskId/workspace）；写族工具（write/edit/patch/checkpoint_rollback）的 `execute` 包一层 `invocation.invoke(plan, scope, { execute: 实际文件操作 })`（effect=write，需审判定沿用宿主策略：工作区内受管写入为免审写入但**全量审计**；checkpoint_rollback effect=write）；读族（read/ls/find/grep）包 effect=read 的 invoke（免审、记 requested/started/settled 固定字段——A §4.3「免审读取记录同样固定字段」）；bash 工具保持 `runCodingCommand` 门禁链（其审批走既有 `CodingBashGate`→`managed` 卡），不再双重包 invoke（避免重复审计/重复扣熔断——熔断计数 `consume(toolId)` 以稳定 ID 单次扣减，A §4.2 语义）。`tool_result_read` 加入编码子会话工具集（scopeRef=同任务），供溢出产物/作业输出分页回读（读取 0 执行）。

### 4.2 后台作业 `process_manage`（FR-2）

新增 `tools/job-process.ts`；工具在 `createPiCodingTools` 组装点注入编码子会话（含工作单阶段会话）。**不开放聊天侧**（Q-3 冻结口径：作业仅编码子会话/工作单，与 workspace 绑定）。

```ts
// 工具名 process_manage，单工具 op 联合（对齐 BRD 清单；handoff 不在 B——Q-7）
interface ProcessManageInput {
  op: "submit" | "list" | "poll" | "log" | "wait" | "write" | "stop" | "close";
  jobId?: string;            // submit 外必填
  command?: string;          // submit
  cursor?: string;           // log 分页游标（宿主签名）
  stdin?: string;            // write（单次 ≤8KiB，UTF-8）
  waitMs?: number;           // wait（≤60s/次）
}
```

- **submit**：命令文本先过编码 bash 同一**完整门禁链**（`classifyScript` 敏感/硬拒 → 只读免审 → reviewer → 审批卡 `managed`；审批通过后才真正 spawn——审批绑定的是「启动该命令为后台作业」这一动作，`ActionPlan.backend` 记实际后端）。随后按 `spawnJobProcess`（`runProcess` 同款：`detached:true`、超时/停止 **SIGKILL 进程组**、stdout/stderr 管道捕获 + 时间戳序列）启动；返回宿主作业 ID（`job_<random8>`）+ 状态。请求运行时限 > 当前 `jobs.timeoutMs`（缺省=`MINIPIBOT_CODING_TIMEOUT_MS` 600s，运营者可调、**schema 上限 7200000ms**，OBS-3：超限配置启动即拒、超限请求 submit 即拒）→ 拒绝启动回执，进程 0 创建。
- **归属绑定（AC-2 安全回执）**：作业记录 `{jobId, ownerScope(=scopeRefOf(botId,subject,entry,chatKey,taskId), workspaceRoot, backend, commandDigest)}`；`poll/log/wait/write/stop/close` 全部先验当前 scope 与 ownerScope 相等——他主体/他 Bot 查询返回统一文案「作业不存在或无权访问」（0 数据、不泄漏路径/命令摘要）。
- **并发（NFR-2 缺省 4）**：进程级活跃作业上限 `jobs.maxActive`（1..16，缺省 4）；第 5 个 submit 返回并发上限回执（含当前活跃数），已启作业不受影响。终止（完成/超时/取消/stop）在 `finally` 释放执行槽（槽计数归 0 可断言）。
- **输出环形缓冲与溢落盘（NFR-3）**：每作业内存环形缓冲 `jobs.ringBufferBytes`（缺省 512KiB，保留**最近**内容，`droppedBytes` 计数可查）；同时全量流式追加落盘 `<stateDir>/tmp/jobs/<jobId>.out`（0600）；落盘超产物存储预留额度 → 停止追加并标 `truncated`（回执可见），环形缓冲继续滚动；close 时把 `.out` 发布为授权产物（`ToolResultStore`， Artifact 归 ownerScope，TTL 同产物 3 天），落盘失败回退纯截断不阻塞（沿用 spillover 语义）。`log` 分页读产物或环形缓冲（游标宿主签名，UTF-8 字节、码点边界收尾，≤8KiB/页）。
- **stop/close 与竞争**：`stop` → SIGKILL 进程组 + 状态 `stopped`；stop 与自然完成竞争时**先落定者胜**（唯一终态 CAS），迟到退出回调只做清理（槽释放、句柄关闭）不覆盖终态；`write` 仅运行中受理（stdin 管道存活），终态后返回明确回执。作业完成 → 元数据内存保留 24h（惰性清理），进程句柄即时释放（AC-2/NFR-4）；进程残留探针（标记文件/信号量）在测试中验证进程组 0 存活。
- **list**：仅列当前主体名下作业（ID/状态/运行时长/退出码）；无跨主体枚举。
- 重启语义：作业是本进程子进程，进程退出即随之终止——重启后旧 jobId 返回统一无权回执（无持久恢复需求，FR-6 的跨重启续办由工作单/定时承载，与作业无关）。

### 4.3 代码执行 `execute_code`（FR-3）

新增 `tools/execute-code.ts`；编码子会话注入。

```ts
interface ExecuteCodeInput {
  script: string;            // ≤64KiB，UTF-8
  language?: "bash";         // B 仅 bash（python 等经工作区文件 + bash 运行）
  timeoutMs?: number;        // ≤ min(jobs.timeoutMs, codingTimeoutMs)
}
```

- **同链同管**：脚本经 `runCodingCommand` 完整门禁链（敏感/硬拒 → 只读免审 → reviewer → 审批卡）+ 所选后端（`resolveEffectiveBackend`：docker 后端自带容器围栏；local 后端 bwrap 沙箱在位时收进挂载视图——以 worktree 实码为准，OBS-2）执行；轮级熔断按稳定 ID `execute_code` 计数；超时/取消 abort 贯通（取消 ≤2s 内 SIGKILL 进程组——`runProcess` 的 abort 监听即时 `kill(-pid)`，测试钉住）。
- **结构化结果（AC-3）**：回执 = 可读摘要 + `details`：`{ exitCode, status: "succeeded"|"failed"|"cancelled"|"timed_out", artifacts: [artifactId…], verification }`；两后端**同格式**（格式由本工具固定，后端只提供 exitCode/输出）。脚本写出的工作区文件由模型经既有 read/ls 核对（verification 字段由模型在 `script` 内自行 echo 关键校验输出，宿主只转述——不替模型发明验证）。
- **长输出**：stdout/stderr 超 `toolResultMaxChars`（100K）→ spillover 产物 + 桩（分页回读 0 执行）。
- **子进程 0 残留**：超时/取消/终态后 `terminateGroup` + exit 后二次 `terminateGroup` + 200ms 管道 drain（既有内核语义，直接复用）。
- **无宿主工具回调面（Q-1 冻结默认）**：脚本仅经 bash 语义执行，SDK 工具面不暴露给脚本进程；AC-3「脚本内无宿主工具回调面」在该默认口径下恒真（无 RPC 内核、无嵌套 executeTool 通道）。

### 4.4 网页搜索与提取（FR-4）

新增 `tools/web-search.ts`（provider 抽象 + `web_search`/`web_extract` 工具）。

```ts
interface WebSearchProvider {
  readonly id: string;                       // "searxng" | 受控测试实现
  capabilities: { timeInfo: boolean };
  search(query: string, opts: { maxResults: number; signal: AbortSignal; timeoutMs: number }):
    Promise<Array<{ url: string; title: string; snippet: string; time?: string }>>;
}
```

- **可替换提供方（Q-2 冻结口径）**：B 交付 provider 接口 + 两个实现——`searxng`（运营者自建 SearXNG JSON API：`GET {baseUrl}/search?q=&format=json`，不绑定任何商业云）；`controlled`（仅测试装配用 fake，不进生产注册表）。真实云 provider（Brave/Exa/Tavily…）按运营者账户在 C/后续批次以同接口逐家签收——接口形状即前置接缝。provider 端点是**运营者在 config.json 明示配置的集成端点**（与 `a2aAgents.baseUrl` 同信任级）：要求 http(s) scheme、URL 内不得内嵌凭据（apiKey 经 `${ENV}` 插值放 header），响应体有字节/字符上限；不适用 fetch_url 的公网 SSRF 拒绝策略（内网 SearXNG 是合法形态），但响应处理有界。
- **`web_search({ query, maxResults? })`**：query 1..400 字符、maxResults 1..10 缺省 5；超时固定 30s（NFR-2）；返回来源 URL/标题/摘要/时间（`capabilities.timeInfo=false` 的 provider 不返回时间字段）；结果整体经 `redact` 后返回，超长走产物。
- **`web_extract({ urls })`**：1..`web.extractMaxUrls`（缺省 3，schema 上限 5）个 URL；逐条复用 `fetch-url.ts` 内核（DNS 固定/SSRF 公网校验/重定向 ≤5/字节 ≤2MiB/字符上限）返回 `{ ok: true, text, chars, truncated } | { ok: false, reasonCode }`——多 URL **逐条**成功/失败互不影响（AC-4）。内核重构：从 `createFetchUrlTool` 抽出 `fetchPublicText(url, opts)` 纯执行函数，工具薄壳化，`/fetch` 与 `fetch_url` 行为逐字节不变（AC-4 回归锚点）。
- **未配置形态（AC-4 零连接）**：`web.search.provider="none"`（缺省）或凭据 env 缺失 → 目录条目 `check()` 返回 `missing_dependency`（原因文案区分「未配置提供方」/「凭据缺失」）→ 工具**不声明**（direct 投影过滤）、模型搜索与直调均不可达、宿主零外部连接（无探测、无预连接——与 A 的「诊断不起连接」一致）。
- **注入边界（矩阵）**：`web` 组工具仅注入管理员单聊与终端操作员（`chatToolsFor` privileged 分支 + `tools.groups.web` 组值）；普通单聊/群聊/定时任务/企微工作流/A2A/内部分析恒 0；编码子会话缺省 0（宿主任务分配机制预留 `parentGrantedGroups` 参数，B 默认不传——「除非父任务显式授权，默认 0」）。

### 4.5 MCP 受控装配（FR-5，OBS-1 落点）

新增 `src/chat/mcp-assembly.ts`；`createBotSession` 工厂列表小改（§2）。

**配置单源与显式 loadConfig（防 SDK 缺省回退）**：

- 服务声明唯一来源 = `config.json` 的 `mcp.servers` 段（BRD-006 单一配置载体；${ENV} 插值复用 config-files 既有模式；文件 600）。形状：

```jsonc
{ "mcp": { "enabled": true, "maxInFlight": 4, "servers": {
    "docs": { "url": "https://mcp.internal/mcp",
              "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
              "exposure": "deferred",          // direct|deferred|hidden，缺省 deferred
              "group": "agents",               // 缺省 agents（Q-5），值必须 ∈ TOOL_GROUPS
              "toolEffects": { "read_doc": "read", "write_doc": "write" },
              "timeout": 60 } } } }             // 秒，1..120（NFR-2：≤120s 不得放宽）
```

- `loadMcpConfigForBot(config)` 构建宿主 SDK `LoadedMcpConfig`：**只**读该段（实现上不调 SDK 的 `loadMcpConfig`，也不给 `agentDir` 留 mcp.json 回退面）；`autoEnableCodemode: false` 恒置（**codemode 不启用**，OBS-1）；每 server 缺省注入 `exposure:"deferred"`、逐 server/逐工具 `toolExposure` 按配置覆写——**SDK 缺省 codemode 在配置层被显式覆写，实现不可能静默落到 SDK 缺省**。
- **schema fail-closed（启动即拒）**：`exposure:"codemode"`、`oauth` 键、`type:"sse"`、`timeout>120`、非法 `group`、非 stdio/http 形状 → 该 server 记入 `errors` 并**跳过（0 连接）**，诊断 `init_failed` + 原因；整体段形状非法 → `validateConfigJson` 报错、`loadConfig` 抛（NFR-5）。OAuth/旧 SSE/资源/提示/订阅/elicitation/sampling 留 C（冻结 §6），B 的 HTTP server 一律 header 认证（401 → 连接失败 → 目录 `init_failed`，无浏览器流程）。

**挂载与守卫（R02 收口）**：

- **挂载门**：仅当 `mcp.enabled && mcp.servers 非空` 且会话入口 ∈ {管理员单聊, 终端操作员} 时，`createBotSession` 挂载 `[sdk.createMcpExtension({ loadConfig: loadMcpConfigForBot, startupWaitMs: 10000 }), mcpGuardFactory]`（deferred 为主 → 首轮提示仅等待 direct 工具 server，startupWaitMs 沿用 SDK 10s=NFR-2）。未启用 → 零工厂、零连接、零子进程（NFR-1/BR-001）。普通单聊/群聊/定时/工作流子会话/内部分析/A2A **不挂载**（矩阵恒 0——AC-5/AC-9 断言声明数与连接数）。
- **守卫扩展 `createMcpGuardExtension(deps)`**（B 新增，与 MCP 工厂同批挂载、共享闭包：breaker、audit、results、approval 回调、目录）：

| 钩子 | 宿主行为（R02 映射） |
|---|---|
| `on("tool_call")`（toolName 以 `mcp__` 开头） | ①解析 `(server, tool)`——伪造前缀/未注册名/越权 server 名直接 `block`（0 执行）；②实时资格：目录投影（组 off → restricted；停用/撤权 → disabled/restricted）不过即 block；③**配置代际热检**：`mcp.servers.<server>` 段现读 enabled=false 或条目已移除 → block + 明确失效回执（停用后旧 schema 下一次调用 0 后端执行——BR-002/AC-5）；④熔断：`breaker.consume(toolName)`（第 21 次不启动，返回引导——NFR-2 与其他工具同语义）；⑤并发：per-server 在途计数 ≥ `maxInFlight`（缺省 4）→ block `busy` 回执；⑥效果判定：`toolEffects[tool]` 声明 `read` → 免审放行；未声明或声明 `write` → **write（fail-closed 默认需审）**：写 `approval_requested` 审计 → 经既有 `ApprovalGate.request(kind:"managed")` 出卡（宿主直推，R2 语义）→ **本轮 block**（block reason=卡片文本，模型转述；不悬挂等待）；⑦放行路径（read）：写 `started` 审计（副作用前提交点）→ 允许执行。 |
| `on("tool_result")`（mcp__ 名） | ①`redact` 全量结果（受控合成凭据在回执/产物/审计命中数 0——NFR-3）；②超 `toolResultMaxChars` → 溢出为授权产物（scopeRef=当前会话 scope）+ 内容替换为桩；③写 `settled` 审计（唯一终态；迟到/重复 result 幂等）；④在途计数递减。 |
| `on("mcp_servers_change")` | 刷新目录：server/tool 清单、连接状态（connected/init_failed/disabled）→ `doctor --tools` 与 `/status` 诊断可见（Q-5 硬要求）；被撤工具条目标 disabled。 |
| 批准回调（write 工具 /approve 后） | 宿主持有 `ExtensionContext` 引用（工厂闭包），经 `ctx.executeTool("mcp__<server>__<tool>", 原始参数)` 完成实际执行（嵌套调用再次进 `tool_call` 钩子 → 守卫按 `approvalId` 绑定放行**恰一次**，复用 A §4.2 终态纪律）；结果经 `tool_result` 同款脱敏/产物/settle 后 `pushMarkdown` 回原单聊 + `router.note` 回注（A BRD-001 R1/R2 语义）。绑定 HMAC 覆盖 server/tool/参数摘要/主体/代际——换参重放出卡。 |
| `session_shutdown` | 交 SDK 停机（stdio：关 stdin→SIGTERM→SIGKILL 进程组；HTTP：断连）——宿主不重复实现，测试断言 0 残留子进程/连接。 |

- **发现（tool_search 协同）**：A 的发现工厂继续独占 `tool_search` 工具；`DiscoveryHostOptions.deferredNames()` 扩展为「宿主 deferred ∪ 目录中当前可见的 MCP deferred 工具名」（目录由守卫注册路径维护）——MCP deferred 工具经同一受管搜索披露与激活，`setActiveTools` 过滤仍按当前可见集合（撤权/停用后从激活集移除，`retireIfIdle` 重建兜底）。SDK 的 `mcp_servers` 系统提示段列出具 deferred/direct 工具的 server（模型感知 server 名以便检索；hidden 不列）。
- **目录注册（Q-5）**：守卫工厂闭包在 SDK 注册路径上不可靠观察逐工具定义，因此目录条目以**配置声明 + 连接状态**双源维护：每 server 一条聚合目录项（`id=mcp/<server>`，状态 connected/init_failed/disabled + 原因）+ 已发现工具逐条目（`id=mcp/<server>/<tool>`、SDK 名 `mcp__<server>__<tool>`、组=server.group、source=`mcp/<server>`）——清单来源为 `mcp_servers_change` 事件与连接后的工具清单快照（守卫经事件维护，`doctor --tools` 全量可见）。若 SDK 1.7.0 某路径不触发该事件（守卫清单缺失），目录降级为 server 聚合项 + 「工具清单不可枚举」标注（诊断诚实），执行守卫不受影响（tool_call 按名即时校验）——此为 §8 风险 R5 的兜底路径。
- **审批不可用形态**：终端 operator 无审批通道 → write 类 MCP 工具调用返回 `approval_unavailable`（block reason），0 执行（沿用 A 终端语义）。

### 4.6 有界子任务委派（FR-6）

新增 `src/chat/delegate-tasks.ts`（注册表 + 工具），复用 `runPiCodingAgent`/`createPiCodeAgentTool` 的执行内核；`pi_code_agent` 保留（AC-9）。

```ts
// 工具名 delegate_task，op 联合（对齐 BRD 清单 spawn/list/steer/stop/continue）
interface DelegateTaskInput {
  op: "spawn" | "list" | "steer" | "stop" | "continue";
  taskId?: string;           // steer/stop/continue 必填
  task?: string;             // spawn
  summary?: boolean;         // spawn：请求结构化摘要（status/artifacts/notes）
  note?: string;             // steer：追加指示（≤4000 字符）
}
```

- **发起方（冻结矩阵）**：管理员单聊、终端操作员（privileged 会话，`agents` 组）；工作单编排器内部直接调 `runPiCodingAgent`（不经工具，既有 BRD-005 语义回归）；`/code pi` 直委派路径不变。编码子会话/群聊/普通单聊/定时 **不注入**（子会话工具集由宿主分配，天然无 delegate_task → 「越权工具请求 0 执行」的结构性保证；steer 追加指示不得扩大子会话工具范围——宿主忽略并回执）。
- **并行度（NFR-2 缺省 2）**：进程级信号量 `agents.maxParallelSubtasks`（1..4 缺省 2）；第 3 个 spawn **排队并在回执中明示**（`queued: true, ahead: n`）——AC-6「排队或拒绝并明示」取排队+明示分支；同一委派树的排队子任务随父取消一并出队。
- **子任务 = 一次 runPiCodingAgent**：独立 inMemory 子会话、workspace.run 锁（锁忙 → 5s×24 重试 → paused 等 resume，沿用工作单语义）、独立调用/任务 ID（`callId` 经 R02、`taskId` 宿主生成 `sub_<random8>`）、独立结果——单个失败按其 ID 定位且不波及兄弟（各自 Promise 隔离，错误不外溢）。
- **预算与取消链（共享）**：子任务继承发起轮的 abort 信号与轮预算（`codingTimeoutMs`）；`/stop` 中止主轮 → 信号贯通全部在途子会话（A 的 abort 贯通机制）→ **整树**终止、全部执行槽归 0（AC-6）。共享轮级熔断：子会话 breaker 独立计数（同 A 编码子会话语义），父轮熔断不因子任务工具调用重复扣减（子任务工具调用在其自身轮上下文计数——`consume` 按 `TurnToolBreaker` 实例隔离，A 语义）。
- **结构化结果**：spawn `summary:true` → 结果头部固定 `status/artifacts/notes` 三段（宿主标注工作区路径 + 子会话产物清单声明，沿用 A R4 转述纪律）；结果经 redact。
- **跨重启（FR-6/AC-6）**：内存树不跨重启——重启后在途子任务不再续跑；轻量状态记录持久化 `<stateDir>/delegates/<sanitizeId(chatKey)>.json`（最近 20 条：taskId/taskDigest/status/startedAt/endedAt/reasonCode，`writeJsonDurable` 原子写）供重启后**查询**（「该子任务因服务重启中断」）；真正的跨重启续办仍由持久工作单承载（`/task resume` 已完成阶段不重跑——A 语义回归，`continue` op 仅对 paused/排队子任务在本进程内续办，重启后返回明确不可续回执并指向 /task resume）。
- 远端子任务：既有 `a2a_call` 承接（同步回执映射为子任务终态），本批不改其语义（AC-9 回归覆盖）。

### 4.7 私有任务面板（FR-7）

新增 `src/chat/task-panel.ts`（存储 + 工具 + 到期动作）。**本主体私有**（botId+subject+entry+chatKey 作用域；Q-6：协作者共享默认关闭，跨主体查询/更新 0 数据 0 生效——AC-7）。

- **工具 `task_panel`**（单工具 op 联合；注入管理员单聊 + 终端操作员）：

```ts
interface TaskPanelInput {
  op: "create" | "list" | "get" | "link" | "block" | "unblock" | "heartbeat"
    | "complete" | "request_review" | "request_changes" | "comment"
    | "attach" | "attach_url" | "attachments" | "schedule_due" | "cancel";
  taskId?: string; expectedRevision?: number;  // 修订 CAS（并发修订最多接受 1）
  title?/note?/dependsOn?/artifactId?/filePath?/url?/dueAt?/dueAction?: …;
}
```

- **状态机**：`todo → in_progress → blocked ⇄ in_progress → review →(request_changes)→ in_progress → done | cancelled`；`heartbeat` 记录进度时间线（追加式，≤20 条/任务）；全生命周期时间线可核对（AC-7 十二步）。
- **存储（NFR-4）**：`<stateDir>/panel/<sanitizeId(chatKey)>.json`（`writeJsonDurable` 原子写、`expectedRevision` CAS）；活跃任务上限 `panel.maxActiveTasks`（缺省 100，第 101 个拒建）；终态任务保留 `panel.retentionDays`（缺省 30 天，惰性清理）；持久化失败 → 该次变更不生效并回执（fail-closed，冻结 §5）。重载后状态与附件引用可查（盘上记录）。
- **附件边界**：`attach` 仅接受 (a) 授权产物 `artifactId`（TTL 到期后引用给 `expired` 明确回执——AC-7）；(b) 工作区文件相对路径（经工作区边界校验，只存引用不复制内容）；`attach_url` 仅存 URL 字符串（不抓取、不执行）；附件清单 `attachments` 只读。附件引用不落 `<stateDir>/tmp` 清理范围之外的新存储（引用型，无复制体）。
- **到期动作（Q-4 收敛：一次性）**：`schedule_due({ taskId, dueAt, action: "remind" | "transition:<status>" })` 每任务至多 1 个未决到期动作；持久化字段 `{dueAt, action, firedAt?}`；宿主 60s sweeper（复用 serve 既有 sweeper 挂点，模式同 `createCodingContainerPruner` 的每日节流 + 一次性触发）到期即执行并**原子写 `firedAt`**（重复到期 0 重放——先写后推，推送失败不重置 firedAt，补推由日志排查）；`remind` → `pushMarkdown` 原单聊 + `router.note` 回注；`transition` → 面板状态流转 + 通知。到期动作与既有调度域（工作流/旧 job）互不复用实例，仅复用「持久化一次性触发」模式（避免把面板任务混入工作流存储）。
- **推送**：面板创建/到期/评审事件按任务所有权推送原单聊（`pushMarkdown`）；跨主体零推送。

### 4.8 执行环境披露与解释（FR-8）

`tools/coding-backend.ts` 小幅增量（生命周期语义不动）：

```ts
export interface BackendCapabilities {
  name: "local" | "docker";
  filePersistence: string;    // 「宿主工作区卷（即写即持久）」/「容器卷同路径挂载（stop 保留、rm 丢失）」
  commandExecution: string;   // bash -c 宿主 / docker exec 持久容器
  processLifecycle: string;   // 宿主进程组 SIGKILL / 容器内 exec（宿主侧只杀 CLI 客户端——已知边界）
  network: string;            // 宿主网络（bwrap net 策略适用时注明）/ 容器默认网桥
  stateSemantics: string;     // 环境即状态（容器闲置 stop 不 rm、workspace 消失每日 prune、重启收养）
}
export function backendCapabilities(name: string): BackendCapabilities;
async function probeBackend(config): Promise<{ available: boolean; reason?: string }>;
// docker probe：daemon ping（docker version --format {{.Server.Version}}，≤3s，失败原因=不可达/镜像未配置）
// local probe：恒可用（bwrap 缺席 → 附注 gate-only 降级，OBS-2 口径）
```

- **能力披露（BRD R08）**：静态 `backendCapabilities` + 运行时 `probeBackend` 供 `/status` 与 `doctor --tools` 输出「可用后端 / 当前生效后端 / 降级原因」三元组：降级原因枚举 `sandbox_gate_only`（bwrap 缺席）、`docker_image_missing`（`MINIPIBOT_CODING_DOCKER_IMAGE` 空）、`docker_daemon_unavailable`、`docker_windows_unsupported`。诊断**不创建容器、不执行命令**（probe 只读 docker version——与 A「诊断不起连接/进程」一致，daemon ping 是只读查询）。
- **fail-closed 不回退（BR-005，已在码）**：显式 docker 下 daemon 不可用 → 该后端明确失败（`resolveCodingBackend`/`createDockerCodingBackend` 现行为），local 执行 0 次；`/status`/`doctor` 如实列出。B 验收补「重启后运行中容器收养且闲置计时重置」断言（inspect 复检 Running → `lastUsed.set(now)`，现码已实现，测试钉住）。
- `/status` 增 `Backend:` 行（`src/chat/commands.ts` 命令上下文扩展，模式同既有 `Sandbox:` 行）；`doctor --tools` 增后端披露段。

### 4.9 装配接线与入口矩阵（FR-9）

`src/chat/assembly.ts` / `src/chat/tool-assembly.ts` / `src/agent/session.ts`：

| 入口（冻结矩阵） | B 注入 |
|---|---|
| 管理员单聊 | 既有受管工具 ∪ `web_search`/`web_extract`（web 组，配置就绪才声明）∪ `delegate_task`（agents 组）∪ `task_panel`；MCP 工厂 + 守卫扩展挂载（mcp.servers 非空时）；`pi_code_agent`/白名单 bash/a2a/claude_code 不变 |
| 终端操作员 | 同管理员单聊；需审动作（MCP write、作业 submit-ask、委派外授权）无通道时 `approval_unavailable` 拒（沿用 A） |
| 普通单聊 | 0 新工具（`TOOLS_FOR_ALL_USERS` 语义不变：仅白名单 bash；不含 MCP/搜索/面板/委派/代码执行——矩阵明文） |
| 群聊 | 0（无工具无 memory 不变） |
| 编码子会话/工作单 | 工作区七工具 ∪ `patch`/`checkpoint_rollback`/`process_manage`/`execute_code`/`tool_result_read`（宿主分配范围；web/MCP/delegate 缺省 0） |
| 本机定时/企微工作流 | 工具面不变（白名单 bash / `fetch_url`；`web_search` 不注入） |
| 入站 A2A/内部分析 | 0（skill 名单不变；分析会话零工具不变） |

接线纪律：全部经 `chatToolsFor` 单点分支扩展 + `registerCatalogEntries` 目录注册（`check()` 承载配置就绪性）；`createBotSession` 工厂数组改为连接式（§2）；目录组缺省：`web_search`/`web_extract`/`task_panel`/`delegate_task` → `direct`（获权入口首轮可见），MCP 工具 → 逐 server 配置（缺省 `deferred`）。

## 5. 数据模型与迁移

### 5.1 新增持久化状态（全部 0600、writeJsonDurable 原子写、有界）

| 存储 | 路径 | 内容与配额 | 生命周期 |
|---|---|---|---|
| 检查点 | `<stateDir>/tmp/checkpoints/<sanitizeId(ws)>/<seq>/` | manifest.json + files/；20 份/64MiB FIFO（`checkpoints.*`） | 写入时惰性淘汰；`<stateDir>/tmp` 3 天清理兜底 |
| 作业溢出 | `<stateDir>/tmp/jobs/<jobId>.out` | 全量输出流式追加；产物额度 64MiB 共享 | close → 发布授权产物（3 天 TTL）；`.out` 随发布删除 |
| 委派记录 | `<stateDir>/delegates/<sanitizeId(chatKey)>.json` | 最近 20 条子任务状态 | 惰性淘汰 |
| 任务面板 | `<stateDir>/panel/<sanitizeId(chatKey)>.json` | tasks[]（活跃 ≤100/主体；终态留 30 天） | 访问时惰性清理 |
| MCP | 无新持久状态 | 连接/子进程随会话生命周期；声明只读自 config.json | — |
| 审批/审计/产物 | 沿用 A（`logs/tool-audit*`、`tmp/tool-results/`） | 不变 | 不变 |

### 5.2 config.json 新键（BRD-006 schema fail-closed；`OPERATOR_SCHEMA` 扩展）

| 段 | 键（校验器） | 缺省 | 热加载 |
|---|---|---|---|
| `mcp` | `enabled`(BOOL)、`maxInFlight`(INT 1..8)、`servers`(结构校验：每条 command+args/cwd 或 url+headers；exposure ∈ direct/deferred/hidden；group ∈ TOOL_GROUPS；toolEffects 值 ∈ read/write；timeout INT 1..120；**codemode/oauth/sse 非法**) | `enabled=false` | `enabled`/`servers.<n>.enabled` 热读守卫（停用即失效）；**结构变更（增删 server/改传输）需重启**（会话 retire 重建后生效——60s sweeper 既有 retire-on-change 机制） |
| `web` | `searchProvider`(enum none/searxng)、`searchBaseUrl`(url 字符串)、`searchApiKeyEnv`(str)、`searchMaxResults`(INT 1..10)、`extractMaxUrls`(INT 1..5) | `none` | 热（60s sweeper + retire 重建，逐调用现读 provider 配置） |
| `jobs` | `maxActive`(INT 1..16)、`timeoutMs`(INT 1000..7200000——**OBS-3 上限拒绝启动**)、`ringBufferBytes`(INT 64KiB..2MiB)、`spillEnabled`(BOOL) | 4 / `codingTimeoutMs`(600s) / 512KiB / true | 热 |
| `checkpoints` | `enabled`(BOOL)、`maxFiles`(INT 1..100)、`maxTotalBytes`(INT 1MiB..256MiB) | true / 20 / 64MiB | 热 |
| `panel` | `maxActiveTasks`(INT 1..500)、`retentionDays`(INT 1..365)、`dueActions`(BOOL) | 100 / 30 / true | 热 |
| `agents` | `maxParallelSubtasks`(INT 1..4) | 2 | 热 |
| `tools` | `groups.*`（A 已有，B 无新键） | — | 现读（catalog 每次投影现读） |

- 未知键不报错（前向兼容既有约定）；已知键类型非法 → `validateConfigJson` 报错 → `loadConfig` 启动抛（fail-closed）。
- **union 只增不减**：`MINIPIBOT_SENSITIVE_PATTERNS`/`MINIPIBOT_SHELL_HARD_DENY` 不因 `mcp`/`web`/`jobs` 段存在而有任何缩小路径（这些段无覆盖上述 env 的键）。
- 迁移：无旧数据迁移（B 全部为新段/新文件）；旧 jobs/channels/hooks/workspaces 与 A 六状态段行为不变（不触碰）。回退 = 移除新段或 `enabled=false`，新增文件目录（checkpoints/jobs/panel/delegates）随 tmp 清理自然收敛，无需数据迁移脚本。

### 5.3 env 变量（新增/沿用）

新增（全部可选、schema 上限同 config 键）：`MINIPIBOT_WEB_SEARCH_PROVIDER`、`MINIPIBOT_JOBS_MAX_ACTIVE`、`MINIPIBOT_JOBS_TIMEOUT_MS`、`MINIPIBOT_JOBS_RING_BYTES`、`MINIPIBOT_CHECKPOINT_MAX_FILES`、`MINIPIBOT_CHECKPOINT_MAX_BYTES`、`MINIPIBOT_PANEL_MAX_ACTIVE`、`MINIPIBOT_PANEL_RETENTION_DAYS`、`MINIPIBOT_MAX_PARALLEL_SUBTASKS`、`MINIPIBOT_MCP_MAX_IN_FLIGHT`。优先级沿用「真实 env > .env > config.json > 默认」。MCP 凭据经 `mcp.servers.*.headers` 的 `${ENV}` 插值（不新增凭据文件）。

## 6. 测试策略建议（与 03-test-cases.md v1 在 GATE2 交叉检查）

### 生产入口与命令（NFR-6）

```bash
npm run build
npm test
MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts test/chat/mcp-assembly.test.ts
```

新增测试文件（镜像布局）：`test/tools/workspace-patch.test.ts`、`test/tools/workspace-state.test.ts`、`test/tools/job-process.test.ts`、`test/tools/execute-code.test.ts`、`test/tools/web-search.test.ts`、`test/chat/mcp-assembly.test.ts`、`test/chat/delegate-tasks.test.ts`、`test/chat/task-panel.test.ts`、`test/config/runtime-config.test.ts` 扩段；e2e/assembly 补装配级断言（工具可见性 + 系统提示 + 实际调用 + 动态撤权 + 故障回收——章程 IV）。

### 逐 AC 可测性实现路径（TA 定稿判据的宿主侧锚点）

| AC | 可测性实现路径 |
|---|---|
| AC-1 | 真 SDK 编码子会话（`runPiCodingAgent` 受控 workspace 夹具）：≥2 次受管写入产生 ≥2 检查点（manifest 断言）；外部改写已跟踪文件（直接写盘）→ 覆盖写被拒且逐字节保留（beforeManagedWrite 失配路径）；patch 失配 hunk 定位（`applyPatchAllOrNothing` 纯函数用例 + 工具级用例）；rollback 列明 keptUserVersion；每个动作断言 `doctor --tool-audit <callId>` 四事件可对账（invoke 包装层）；敏感目标/越界 0 执行。 |
| AC-2 | `spawnJobProcess` 注入受控命令（sleep/管道写入）：poll/log 分页；他主体/他 Bot 查询统一回执（ownerScope 断言）；第 5 作业上限回执；stop 后探针 0 存活 + 槽归 0；>512KiB 输出环形丢弃计数 >0 + `.out` 产物可分页回读（读取 0 执行）；迟到退出回调不覆盖终态（CAS 单点）。 |
| AC-3 | local 后端真跑 + docker 后端 fake runner 双轨（同格式断言）；取消 ≤2s（abort → SIGKILL 时钟断言）；第 21 次熔断不启动；写类脚本门禁链 deny 0 执行/ask 出卡/批准恰 1 次（managed 卡路径）；脚本无回调面（无 RPC 通道的结构断言）。 |
| AC-4 | 受控 HTTP 夹具 + fake provider：搜索结果字段与时间能力；3 URL 逐条成败；重定向>5/私网/2MiB 拒绝（fetch-url 内核既有断言复用）；未配置 provider → 目录 `missing_dependency` + 声明数 0 + 外呼计数 0（注入计数 transport）；普通单聊/群聊/定时声明与调用 0（装配断言）；`/fetch`/`fetch_url` 回归不变（既有用例逐字不动）。 |
| AC-5 | 受控 stdio server（测试夹具进程，1 读 + 1 写工具）与受控 HTTP server：`loadConfig` 单源断言（全局/项目 mcp.json 夹具存在但 `LoadedMcpConfig.servers` 长度=启用数、连接数=启用数）；**exposure 断言双向钉**：声明集合中无 codemode 激活（`autoEnableCodemode:false` + 配置层覆写——OBS-1）+ deferred 经 tool_search 可达；读工具经管道（callId/审计对账）；写工具出卡（block reason=卡）→ /approve → `ctx.executeTool` 恰执行 1 次；运行中 server 增删工具 → `mcp_servers_change` → 目录刷新断言；enabled=false → 守卫热 block 0 后端执行；kill stdio 子进程 → SDK 重连或 init_failed + 0 僵尸（进程表断言）；越权入口声明 0。 |
| AC-6 | `delegate_task` 注入真装配：并行 2 上限第 3 个排队明示；子任务独立结果与 ID、注入失败不波及兄弟；steer 不扩工具面；`/stop` 树级 abort + 槽归 0；重启后记录可查不自动续跑；`/task resume` 不重跑已完成阶段（既有用例回归）。 |
| AC-7 | 管理员单聊 + 终端真装配 + 假时钟：12 步全生命周期；到期动作 firedAt 原子写恰 1 次（重复 tick 0 重放）；跨主体 0 数据 0 生效（双 scope 夹具）；重载后可查 + 过期产物引用 `expired` 回执；第 101 个拒建。 |
| AC-8 | 同契约双后端（写→执行→读回）；daemon 不可用（注入 runner 错误）→ Docker 明确失败 + local 0 次执行；`/status` Backend 行与 `doctor --tools` 降级原因枚举核对；idle stop 不 rm（fake runner 断言 stop 调用、无 rm）；prune 只删 workspace 消失容器；重启收养 + 计时重置（`lastUsed` 断言）。 |
| AC-9 | T2 全量 + T3 双入口真装配：A GATE3 回归清单逐项（/code 三引擎、A2A 出入站、/task 命令族、定时三语义、附件、内部分析、群聊、普通单聊矩阵）；新工具可见性矩阵逐格断言（声明集合快照）；未启用配置下 MCP 连接 0/子进程 0/容器 0（NFR-1 计数断言），启用后回收（NFR-4）。 |

### NFR 量化锚点

NFR-1：默认启动（无 mcp/web/docker/委派配置）构造计数 0（工厂不挂载即无构造）；启用 stdio server 数 = 常驻子进程数（进程表断言）。NFR-2：各超时/并发缺省与上限按 §5.2 schema 边界测试（恰达/超限拒绝）；熔断第 21 次；MCP 在途第 5 个 busy。NFR-3：环形 512KiB 恰达/+1、丢弃计数；检查点第 21 份淘汰、64MiB 淘汰；产物 8KiB 码点边界页（多字节切点用例）；redact 合成凭据命中 0。NFR-4：容器 idle 15min stop 不 rm；MCP 停用即时失效；作业元数据 24h；面板 30 天；到期动作一次性。NFR-5：schema fail-closed（非法键/类型/codemode/oauth/sse/timeout>120 拒启）；旧配置夹具回归。NFR-6：同一 HEAD 的 T2/T3、真实 `createBotSession` 证据（企微 fake transport + 终端链）、Docker/MCP/搜索以受控实例实跑 + 注入 runner 并存；核心 AC 不跳过签收。

## 7. 备选方案与取舍

| 决定 | 推荐与理由 | 备选（否决原因） | 撤回路径 |
|---|---|---|---|
| D1 MCP 收口机制 | SDK `createMcpExtension` 独占传输生命周期 + 宿主守卫扩展（tool_call block / tool_result 改写）收口 R02。复用 SDK 连接/命名/重连/停机（复用原则），R02 语义宿主全权（审计三门前置于 SDK 执行：block 在 tool_call、settle 在 tool_result）。 | ①宿主镜像 MCP 工具为 customTools、自实现传输——重造 SDK 能力、违背复用原则，否决；②仅依赖 SDK permission extension——无审批卡直推/产物/唯一终态语义（A 已评估 pi-permission-system 不可用于 headless），否决；③守卫只审计不拦截——写工具审批前 0 执行无法保证，否决。 | 若钩子契约不满足（R5 风险），降级为 ExtensionAPI `registerTool` 代理包装 execute（仍 SDK 传输）；仍不满足则该批 MCP 降级为「声明+审计，写工具一律转人工脚本路径」并升档评审。 |
| D2 MCP 配置载体 | `config.json mcp.servers` 单段（${ENV} 插值）。BRD-006 单一载体 + GATE1 OBS-1 要求显式覆写 + 杜绝全局/项目 mcp.json 双回退面。 | `<stateDir>/mcp.json`（pi 原生形状，models.json 同构）——被否：多一份文件即多一份「存在即生效」的隐式面，且与 BRD-006 载体归一直接冲突。 | 若后续需要 pi CLI 互操作（pi mcp add 等），加导出命令而非换载体。 |
| D3 MCP 写工具审批 UX | block + 卡片文本作为本轮工具结果（模型转述）→ /approve → 宿主 `ctx.executeTool` 补执行 + 直推结果。与 A managed 卡同构（pendingKind=managed 复用），不悬挂轮次。 | 钩子内 await 审批（轮悬挂最长 5min，占用会话与并发槽，与 A「本轮返回卡」模式冲突），否决。 | 无（沿用 A 语义）。 |
| D4 补丁匹配策略 | 精确上下文匹配，零模糊回退。AC-1 判定「任一失配零部分应用」要求确定性；模糊匹配会引入静默错位补丁风险（Strict 档不可接受）。 | Hermes 式 fuzzy offset 回退——被否（数据安全信号）。 | 无（需求冻结）。 |
| D5 作业实现 | 宿主进程内作业注册表 + detached 进程组子进程（`spawnJobProcess` 派生自 `runProcess`）。作业是编码子会话的直系子进程，生命周期随进程，无跨重启语义（FR-6 跨重启由工作单承载）。 | 独立作业守护进程/持久作业队列——新增常驻进程违反 NFR-1 单进程约束，否决。 | 无。 |
| D6 搜索提供方 | provider 接口 + `searxng`（自建、无账户依赖）首发；真实云 provider 留接口逐家签收（Q-2）。 | 绑定某商业云首发——Q-2 冻结口径明确不绑定，否决。 | 新 provider 实现为注册表新增项，不影响接口。 |
| D7 面板到期动作 | 宿主 sweeper 一次性触发（firedAt 原子标记）。复用既有 sweeper 挂点与「持久化一次性触发」模式，不混入工作流存储。 | 复用 WorkflowScheduler/managedJobs——语义异构（面板任务非投递型工作流），且会给旧调度器加回退负担，否决；周期调度留 C。 | 无。 |
| D8 编码子会话审计接线 | 写族/读族工具包 `ManagedInvocation`（write 免审全审计、read 记固定字段），bash 保持门禁链原路径。满足 AC-1「全部动作调用 ID+审计终态」且不双扣熔断。 | 全部工具（含 bash）重走 invoke——bash 审批走 gate 专有路径，双重包装会造成双审计/双扣减，否决。 | 无。 |

GATE2 返工预期焦点：D1/D3 的 SDK 钩子契约实证（T3 真装配先行）、D2 载体归一、D8 审计边界。所有决定均可按「停用对应配置段」回退到 A 行为，不动 A 冻结工件。

## 8. 风险与工作量评估

| # | 风险 | 档位 | 缓解 |
|---|---|---|---|
| R1 | 新执行面（作业/Docker/MCP/委派）绕过门禁——B 最大风险（冻结 §9） | HIGH | 全部收口 R02（§4）；AC-1～7/9 审计对账 + 装配级可见性断言；入口矩阵逐格断言；code review 检查「无 invocation 包装的 execute」为驳回项。 |
| R2 | 补丁/回退损坏用户文件（不可逆数据安全） | HIGH | 零部分应用 + 首失配定位（D4）；检查点 fail-closed 前置；回退仅限受管写集 + 外部修改保留用户版本逐文件列明；AC-1 全链真会话验证。 |
| R3 | SDK 钩子契约与文档偏差（block reason 是否成为模型可见工具结果、`ctx.executeTool` 嵌套是否按预期过钩子） | MED | DA 首个里程碑 = 钩子探针（真 SDK 装配小样），先行验证 D1/D3 三假设；探针失败走 §7 D1 降级路径；SDK 锁 1.7.0 不漂移。 |
| R4 | MCP 守卫与 SDK 声明的可见性漂移（SDK 声明了目录已撤下的工具） | MED | 每次执行 tool_call 即时校验（声明漂移不影响执行安全）；`retireIfIdle` 重建 + `mcp_servers_change` 刷新收敛声明；AC-5 声明/执行双计数断言。 |
| R5 | MCP 工具清单不可编程枚举（目录降级路径） | LOW | §4.5 双源目录 + 降级标注；诊断诚实可见；执行守卫不依赖清单完整性。 |
| R6 | 敏感目标检查拓宽（§4.1）触碰 A 回归（工作区内 `.env` 类文件读写场景） | MED | DA 实施时先跑 A 全量确认无既有用例依赖该行为；有则按「安全只增不减」更新用例并在 TA-E 记录行为变化（不计为回归失败的性质需 TA 对账）。 |
| R7 | 后台作业/检查点加大 SD 写入（Pi 4） | MED | 全部有界（§5.1 配额）+ tmp 3 天清理兜底；设备实测三点沿用 A Q-3 边界（本批不新增设备签收义务）。 |
| R8 | Windows 开发形态（docker 禁用、PATH bash、钩子行为差异） | LOW | 既有 WindowsGuard 模式沿用；环境性失败按 A 先例对照 HEAD 复跑定性。 |

**工作量（粗粒度）**：

| 顺序 | 内容 | 档位 |
|---|---|---|
| 1 | SDK 钩子探针 + `begin/settle` 分段重构 + config schema 六段 + doctor//status | M |
| 2 | 工作区增量（patch/state/checkpoint/敏感检查/审计接线）+ `execute_code` | M |
| 3 | 后台作业 `process_manage` + 溢落盘 | M |
| 4 | `web-search.ts`（provider + 两工具 + fetch-url 内核抽出） | M |
| 5 | `mcp-assembly.ts`（loadConfig/守卫扩展/目录/发现协同）+ e2e | L |
| 6 | `delegate-tasks.ts` + `task-panel.ts`（含到期动作） | M |
| 7 | 全量回归 + T2/T3 + 装配断言补齐 | L |

DA 实施顺序按上表；1～2 完成前不开放任何新工具声明（探针先行）。合并基线：A 验收 HEAD `e2a1bc7`（当前 worktree 已含）。

## 9. 对待确认问题的处置

| ID | 处置（GATE1 裁决后口径） |
|---|---|
| Q-1 | 不纳入 RPC 内核（冻结默认）：`execute_code` = 门禁链脚本 + 结构化结果，无宿主工具回调面（§4.3）；AC-3 断言在该口径下恒真。若上游要求，仅按只读工具白名单追加并**升档评审**（新架构决定，不在本 文档内默许）。 |
| Q-2 | provider 接口 + `searxng` 自建实现 + 测试 fake 完成验收（§4.4/D6）；真实云 provider 按运营者账户逐家配置签收，接口为前置接缝。 |
| Q-3 | 不开放聊天侧：`process_manage` 仅编码子会话/工作单注入（§4.2/§4.9 矩阵）。 |
| Q-4 | 面板到期动作收敛为一次性（remind/transition 二值，firedAt 原子标记恰 1 次，§4.7）；周期调度留 C。 |
| Q-5 | MCP 工具目录归属：缺省组 `agents`、server 配置 `group` 覆写（值 ∈ TOOL_GROUPS，schema fail-closed）；稳定 ID `mcp/<server>/<tool>`、SDK 名 `mcp__<server>__<tool>`；诊断可见为硬要求（§4.5）。 |
| Q-6 | 面板不跨主体共享：ownerScope 四元组绑定，跨主体查询/更新 0 数据 0 生效（§4.7/AC-7）；协作者权限模型留 C。 |
| Q-7 | `process_manage` 无 handoff op；作业所有权随创建主体（ownerScope），跨主体统一安全回执（§4.2）。 |
| Q-8 | 缺省额度按 GATE1 裁决进入 schema（§5.2）：512KiB 环形、20 份/64MiB 检查点、100 活跃任务、30 天、并发 4/2/4——全部可配、fail-closed、可逆初值；Pi 4 实测（A Q-3 边界）后调整。 |
| OBS-1 | **已吸收**：`loadConfig` 显式单源 + 逐 server/逐工具 exposure 覆写（缺省 deferred）+ `autoEnableCodemode:false` + codemode/oauth/sse schema 拒绝（§4.5）；AC-5 装配断言双向钉「codemode 未激活 + deferred 可达」。 |
| OBS-2 | **已吸收**：现状基线一律以 worktree 实码为准（bwrap 沙箱在位、`MINIPIBOT_SANDBOX=auto`、gate-only 降级可解释——§2/§4.8）；AGENTS.md 该句为上游文档治理项，不采信、不据此裁剪 FR-8 降级解释条目。 |
| OBS-3 | **已吸收**：作业时限缺省 `MINIPIBOT_CODING_TIMEOUT_MS`(600s)、运营者可调上限 7200s——schema `INT_IN(1000, 7200000)` 启动 fail-closed 拒 + submit 超限拒绝启动（§4.2/§5.2）；TA 用例覆盖恰达/超限两向。 |

---

*本文档为 F-AA 唯一产出；未改任何代码、BRD、A 批冻结工件与 01/03。所有新工具/新执行面均收口 A 的 R02 受管调用管道，无旁路。GATE2 由 TA 以 03-test-cases.md v1 与本文 §1/§6 交叉检查。*
