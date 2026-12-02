# 架构评审报告（F-GATE2）：常用工具操作增补（BRD-008 B 批）

`CLI_RESULT role=QA primary=pi actual=pi attempt=1/2 status=OK reason=无 logs=无`

> 工序 `F-GATE2`（架构评审关口，join 工序 = F-AA + F-TA-D 均已完成；首审，`review_rounds_used=0`）· CHANGE_ID `002-tools-common-operations` · TRACK `brd` · 风险档 `Strict`（GATE1 终审维持，本关口不升降档）· DOMAIN_ID `001-tools`（复用）· 路径变体 `完整`
>
> 评审对象：`docs/specs/002-tools-common-operations/02-architecture.md`（AA 产出，444 行九节）与 `docs/specs/002-tools-common-operations/03-test-cases.md` v1 定稿（TA-D 产出，46 例）交叉。判据来源：冻结需求 `01-requirements.md`（SHA-256 `871a4173481a9ba72d1b1f191e09110aa13eb50f15b410d5d654974086f3920d`，本关口实核一致，勿改）。代码现状只读抽查：`/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/002-tools-common-operations`（分支一致，HEAD `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`，`git status` 干净，本关口实核）。A 批工件与 BRD 只读衔接未触碰。本报告与 `.eases/002-tools-common-operations/checklists/admission-GATE2.json` 为 QA 仅有的两个写入目标；本关口是流水线关口评审，非终验，不写 05-acceptance.md。

## 1. 结论

**通过（PASS）。** 9 条 FR 的设计覆盖与可实施性成立——落点文件、接口、数据模型、时序完整到 DA 无需再做架构决策即可实施；D1–D8 取舍全部成立，其中 GATE2 预期焦点 D1/D3 的 SDK 钩子契约经本关口对 SDK 1.7.0 类型定义（`dist/extensions/mcp/index.d.ts`、`dist/core/extensions/types.d.ts`）与官方文档（`docs/mcp.md`）**双重实核**：`createMcpExtension(loadConfig/startupWaitMs)`、exposure 缺省 `codemode` + `autoEnableCodemode` 开关、`toolExposure` 逐工具覆写、`sse` 被拒、`tool_call` 钩子可 block+reason 且 input 可改写、`tool_result` 可改写 content/structuredContent/isError、`mcp_servers_change` 事件、`ctx.executeTool` 嵌套调用——02 §4.5 的三项关键防御与 §7 D1 降级路径全部有 SDK 接缝支撑，文档明文「Every call runs through pi's tool pipeline, so tool_call/tool_result hooks and permission extensions apply to MCP tools the same way they do to built-in tools」直接钉住 D1 核心假设；与 worktree 实码的 A 批接缝逐项一致（§3.2 逐条举证）；可测性交叉检查通过（AC-1～9 每条 ≥1 用例的验收入口与架构落点对应，RQ 清单为空，TA-D 移交的 5 个 OP 仲裁点全部裁决，见 §4）；入口授权矩阵与安全边界逐格核对一致，BR-002 撤权语义有落点；Strict 档 ease 关口契约逐 Gate 执行（§5），缺口登记不作为驳回依据。**零驳回项**；另登记 2 项跨批基线事实（OBSP-1/OBSP-2，见 §6）须由编排者注入 F-DA 任务处置，均不属本文档缺陷、不触发本关口返工。

## 2. 要求 1：逐 FR-1～9 设计覆盖与可实施性

| FR | 设计落点（02 §4.x） | 可实施性判定 | 证据要点 |
|---|---|---|---|
| FR-1 文件/补丁/检查点回退 | §4.1 `tools/workspace-patch.ts`（纯函数）+ `tools/workspace-state.ts` + `tools/pi-coding.ts` 接线 | ✓ | `parseUnifiedDiff`/`applyPatchAllOrNothing` 纯函数可独立单测；`beforeManagedWrite`→`capture`→写 顺序固定 fail-closed（冻结 §5「不出现已写无快照」）；版本 CAS/敏感目标拓宽/回退仅限受管写集+外部修改列明——语义完备；接线点 `createPiCodingTools`（实码 `tools/pi-coding.ts:124`，可选参数追加为增量改动）；invoke 包装形态与现码的差异见 OBSP-4（落地细节） |
| FR-2 后台作业 | §4.2 `tools/job-process.ts` | ✓ | `spawnJobProcess` 派生自 `runProcess`（实码 `tools/coding-exec.ts:170` detached 进程组/SIGKILL 必杀/exit 二次 terminateGroup/200ms drain/128KB 截断/onData 流式——全部实核在位）；ownerScope 绑定+统一安全回执、并发槽 finally 释放、先落定者胜 CAS、环形缓冲+溢落盘、重启即亡——状态机与时序完整；submit 经完整门禁链+`ActionPlan.backend`（审批绑定「启动为后台作业」动作） |
| FR-3 代码执行 | §4.3 `tools/execute-code.ts` | ✓ | 直用 `runCodingCommand` 完整门禁链 + `resolveEffectiveBackend` 选路（该函数**实码已存在**：`tools/pi-coding.ts:15`——docker 即围栏、local+bwrap 活跃时收进挂载视图、否则宿主直跑；02 §4.8 的 `resolveCodingBackend`/`createDockerCodingBackend` 为其下层，实码 `tools/coding-backend.ts:113,225`）；结构化结果由工具层固定格式（两后端同格式）；取消贯通/熔断/溢出产物全部有宿主观察点 |
| FR-4 搜索/提取 | §4.4 `tools/web-search.ts` | ✓ | provider 接口 + searxng/controlled 双实现（Q-2 冻结口径）；`web_extract` 复用 fetch-url 内核——实码 `tools/fetch-url.ts` 已有 `validateUrlTarget`/`isPublicIp`/`extractReadableText`/`readPublicPage`（:91/:42/:105/:325）导出，B 的「抽出 `fetchPublicText` 纯执行函数」比重述的更接近现状，`createFetchUrlTool` 薄壳化回归风险更低；未配置零连接经目录 `check()`→`missing_dependency`（目录四态实码 `tool-catalog.ts:117`） |
| FR-5 MCP | §4.5 `src/chat/mcp-assembly.ts` | ✓ | 配置单源 `config.json mcp.servers`（形状与 SDK `config.d.ts` server entry `command+args`/`url+headers` 逐字吻合）+ `loadConfig` 显式构建（堵 SDK 缺省读 agent 目录与受信项目 mcp.json——d.ts :35 明文该缺省行为，防御必要性成立）+ `autoEnableCodemode:false` 恒置 + 逐 server/逐工具 exposure 覆写缺省 deferred（OBS-1 落点闭合）；守卫扩展四钩子行为表完整；挂载门 `createBotSession` 工厂列表连接式改造（现码 `session.ts:281` 与 02 §2 引述逐字一致，A 语义保持）；`mcp_servers_change` 刷新/停用代际热检/`ctx.executeTool` 补执行恰一次——SDK 契约实核支撑（§1） |
| FR-6 委派 | §4.6 `src/chat/delegate-tasks.ts` | ✓ | 复用 `runPiCodingAgent`（实码 `src/chat/coding-agent.ts:134` workspace.run 锁+inMemory 子会话+abort 贯通）+ `createPiCodeAgentTool`（:185）——派生面成立；并行信号量/树级取消/越权 0 执行（子会话工具集宿主分配的结构性保证）/steer 不扩工具面/跨重启查询+`/task resume` 承载——语义完备 |
| FR-7 面板 | §4.7 `src/chat/task-panel.ts` | ✓ | 状态机/修订 CAS/持久化失败 fail-closed/附件引用型边界（产物 artifactId+工作区路径+URL 不抓取）/一次性到期动作 firedAt 原子标记恰 1 次——与 Q-4/Q-6 冻结口径一致；存储 `writeJsonDurable`（实码 `src/config/durable-write.ts:48`）+ `sanitizeId`（`src/config/config.ts:206`）在位；执行器选型与 01「既有调度域」措辞的张力见 OBSP-3（观察项，非驳回） |
| FR-8 执行环境披露 | §4.8 `tools/coding-backend.ts` 增量 + doctor//status | ✓ | `backendCapabilities`/`probeBackend`（docker daemon ping 只读≤3s，与 A「诊断不起连接/进程」一致）；降级原因枚举四值可辨；`/status` 增 Backend 行模式同既有 `Sandbox:` 行（实码 `src/chat/commands.ts:167` `ctx.sandboxStatus()`）；fail-closed 不回退已在码（`resolveCodingBackend` 显式 docker 失败不回退）；重启收养断言（inspect 复检→`lastUsed.set(now)`）为「现码已实现、测试钉住」——B 只补测试，工作量评估诚实 |
| FR-9 装配接线 | §4.9 矩阵 + §3 单点不变声明 | ✓ | 全部经 `chatToolsFor`/`trustFor` 单点（实码 `src/chat/assembly.ts:124,132`）+ `registerCatalogEntries`（实码 `src/chat/tool-assembly.ts:69`）+ 目录 `check()` 承载配置就绪性；八入口逐格与冻结 01 §4 矩阵一致（§4.3 本报告核对） |

**结论：9/9 成立。** D1–D8 逐项裁决：D1（SDK 独占传输+宿主守卫）——SDK 契约实核成立，三备选否决理由充分（重造传输违背复用原则、pi-permission-system headless 不可用为 A 批已评估事实、只审计不拦截无法保证审批前 0 执行）；降级路径（registerTool 代理包装→声明+审计升档评审）可落地（`ExtensionAPI.registerTool` 为 discovery 工厂现用接缝，`tool-discovery.ts:91`）。D2（config.json 单源）——与 BRD-006 载体归一及 OBS-1 要求一致，`<stateDir>/mcp.json` 备选否决正确（多一份「存在即生效」隐式面）。D3（block+卡文本→/approve→`ctx.executeTool` 补执行）——`executeTool` 嵌套 id `<parent>/<n>` 且过钩子（types.d.ts :298-305）、approval `executeManaged` 闭包现码在位（`assembly.ts:303`）、HMAC 绑定现码在位（`tool-invocation.ts:292`）；「block reason 是否模型可见」留 DA 运行时探针（R3，合理不删——类型层只证明可 block，reason 的模型可见性需运行时确认）。D4（精确匹配零模糊）——Strict 档数据安全信号下正确。D5（进程内注册表+detached 子进程）——NFR-1 单进程约束下正确，作业守护进程备选否决正确。D6（searxng 首发）——Q-2 冻结口径。D7（sweeper 一次性触发）——见 OBSP-3。D8（写族/读族 invoke、bash 原链）——双扣审计/熔断的否决理由成立，与 A §4.2「`consume(toolId)` 单次扣减」一致。

## 3. 要求 2：与代码库现状匹配（worktree @ e2a1bc7 只读抽查）

### 3.1 02 §2 现状表逐行实核

| 02 §2 声称 | 实核证据 | 结论 |
|---|---|---|
| `tool-catalog.ts`：register/registerFactoryOnly/project/visible/direct/deferred/diagnostics、组 `tools.groups.<g>` 现读（readGroupsFromConfig）、四态+conflict/factory_only | `src/agent/tool-catalog.ts:17`（TOOL_GROUPS 含 web/agents）、:82/:86/:96/:117/:173/:188/:202 | ✓ |
| `tool-discovery.ts`：wrapWithExecutionGuard + 受限 createToolSearchExtension 工厂；`DiscoveryHostOptions.deferredNames()` | `src/agent/tool-discovery.ts:21/:52-54/:91/:97`（B 扩展 deferredNames ∪ MCP deferred 的接缝存在） | ✓ |
| `tool-invocation.ts`：ManagedInvocation.invoke(plan, scope, opts) 收口→三审计门→授权复查→ApprovalBinding HMAC→唯一终态 CAS→InvocationReceipt；ActiveAuditCheckpoint 容量 256 | `src/agent/tool-invocation.ts:143/:225/:283/:292(HMAC digestOf)/:351/:449`；`MAX_CHECKPOINTS = 256`（:138） | ✓ |
| `pi-coding.ts`：SDK 七工具 + checkedPath（工作区∩只读 skills，O_NOFOLLOW/nlink===1）+ CodingBashGate 注入 runCodingCommand；按 workspace root 重建实例 | `tools/pi-coding.ts:124`（createPiCodingTools）、:25-43（checkedPath：`\0`/`~`/containsPath/readRoots）、:45（O_NOFOLLOW|O_NONBLOCK）、:70-87（read/write/edit/ls/find/grep）、:92-121（CodingBashGate→runCodingCommand）、:138（`workspace.root()` 每次取根） | ✓ |
| `coding-exec.ts`：门禁链+runProcess 内核（detached 进程组、超时 SIGKILL、onData 流式、128KB 截断）；`coding-backend.ts`：local/docker、容器名=哈希、加固 flags、idle sweep、每日 pruner、fail-closed 不回退 | `tools/coding-exec.ts:72/:169-215`（abort 监听即时 `kill(-pid, "SIGKILL")`、exit 二次 terminateGroup+200ms drain、LIMIT 截断）；`tools/coding-backend.ts:65/:72/:113/:185/:225` | ✓ |
| `fetch-url.ts`：isPublicIp/DNS 固定/SSRF/重定向与字节上限/extractReadableText/createFetchUrlTool | `tools/fetch-url.ts:13(MAX_REDIRECTS=5)/:42/:91/:105/:263/:325/:339` | ✓ |
| `approval.ts`：pendingKind 双轨（command/script/mount/task/managed）、显式审批 ID 通用、裸命令按 pendingKind 路由 | `src/chat/approval.ts:24/:55-56/:153/:303/:313/:404-428`（managed 裸命令查询回执、显式 ID 结算） | ✓ |
| `coding-agent.ts`：runPiCodingAgent（workspace.run 锁+inMemory+一轮 runTurn+dispose）、createPiCodeAgentTool、abort 贯通 | `src/chat/coding-agent.ts:134/:142-143/:183-185` | ✓ |
| `session.ts` createBotSession 工厂列表 `discoveryHandle ? [discoveryHandle.factory] : (opts.extensionFactories ?? [])` | `src/agent/session.ts:281`（逐字一致；连接式改造后 A 语义可保持，且修复了现码 discovery 存在时丢弃 opts.extensionFactories 的形态——与 B 的 MCP 工厂挂载需求吻合） | ✓ |
| `runtime-config.ts`：OPERATOR_SCHEMA fail-closed、reloadHotConfig（HOT_ENV 优先）、updateRuntimeSection | `src/config/runtime-config.ts:85/:160-177/:193/:235`（INT_IN/BOOL/POSITIVE_INT/STR_ARRAY 校验器——§5.2 六新段的 schema 边界可直接表达） | ✓ |
| SDK 1.7.0 实核（loadConfig 缺省读 agent 目录+受信项目、startupWaitMs 缺省 10000、exposure 缺省 codemode、四档位+toolExposure、`mcp__<server>__<tool>`、stdio 停机序列、HTTP 重连） | `dist/extensions/mcp/index.d.ts:9-27/:35/:54/:76`；`docs/mcp.md:79`（`sse` is rejected）、:100（工具清单变更自动增撤）、:204（`mcp_servers` 系统提示段） | ✓ |
| 环境：docker daemon 本机不可用（双轨：fail-closed+fake runner）；AGENTS.md「沙箱已移除」与实码不一致属上游治理，以 worktree 实码为基线（bwrap 在位、`MINIPIBOT_SANDBOX=auto`、gate-only 降级可解释） | worktree `tools/coding-sandbox.ts` 在位、`resolveCodingSandbox`/`createSandboxCodingBackend` 选路实码（`pi-coding.ts:15-20`）、`assembly.ts:265-268` 动态挂载授权——02 的 OBS-2 处置与实码一致（`pi-coding.ts:102` 注释中「不再 bwrap 隔离」为陈旧注释，执行段 R6 注释与选路实码仍按沙箱视图收窄；该漂移属 GATE1 OBS-2 已登记的上游文档治理项） | ✓ |

### 3.2 抽查新发现的跨批基线事实（详见 §6 OBSP-1/OBSP-2）

- **OBSP-1（跨批缺陷候选，A 批生产装配）**：`src/chat/tool-assembly.ts:119` 生产装配的 `ManagedInvocation` 以 `execute: async () => ({ text: "" })` 占位构造，而 `createSkillManageTool`（`src/chat/host-tools.ts:131-196`）批准后的实际执行经 `invokeDirect → deps.execute`（`tool-invocation.ts:404`）落到该占位——生产路径上模型侧 `skill_manage` 四 op 显式批准后**实际变更不执行**，回执却为 succeeded。测试均以自建实例注入真实 execute（`test/agent/tool-invocation.test.ts:46-49`、`test/chat/approval-managed.test.ts:60,226`），A 终验未覆盖生产装配的批准→真实安装链路，故未暴露。属 A 批遗留缺陷（代码在 e2a1bc7 基线内），非 02 文档缺陷、不触发本关口 REWORK；但 B 的 DA 正要改造同一接线（per-call execute / begin-settle 分段），修复顺路，**须由编排者注入 F-DA 任务**：①按计划把实际执行接入 invoke（per-call execute 覆盖或按 toolId 路由到 skillCatalog op）；②补装配级断言「模型侧 skill_manage 批准→真实安装」（章程 IV：新增集成能力须真实装配断言——此为既有能力装配级断言的缺失面）。
- **OBSP-2（A 02 设计项未交付）**：A 02 §4.3 设计的运营者查询入口 `doctor --tool-audit <callId>` 与宿主命令 `/result <artifactId>`、`/result status <callId>` 在 A 交付代码中不存在（`doctor.ts` 仅 `--tools`（:155/:180）；`cli.ts:202` 仅透传 `--tools`；`commands.ts` 注册表无 `/result`；全树 grep 仅 `tool-invocation.ts:444/:653` 的提示文案与注释引用）。A GATE3 以测试级对账（`tool-audit.test.ts`/`tool-invocation.test.ts`）取证放行。B 冻结 01 的 AC-1 验收入口与 03 的 TC-01/04/05/09/20 均引用 `doctor --tool-audit <callId>`——**须由编排者注入 F-DA 任务**：随 B 的 invoke 包装层交付该查询入口（对 A 02 §4.3 原设计的薄封装：ToolAuditStore 脱敏查询+保留范围外「保留范围内无记录」）；若 DA 不交付，TA-E 须改用 ToolAuditStore 级对账并在 04 报告如实记录偏差。`/result` 宿主命令一并交编排者裁决（交付或从后续文档口径中移除）。

除上述两项外，**02 §2 的现状声称与实码全部一致，无夸大、无漏项、无虚构接缝**；01 §8.2 涉及模块清单与实码布局吻合；SDK 契约与 02 §2/03 §2.4 的引用逐字可对。

## 4. 要求 3：可测性交叉检查（03 v1 46 例 ↔ 02 §1/§6）

### 4.1 逐 AC 验收入口 ↔ 架构落点（双向核对，无缺口）

| AC | 03 v1 用例（验收入口） | 02 架构落点 | 判定 |
|---|---|---|---|
| AC-1 | TC-01(P0)/02(P0)/03/04/09(P0 对账)/45 | §4.1：纯函数单测面（parse/apply）+ beforeManagedWrite/capture/rollback + invoke 包装审计 + checkedPath/敏感拒 + 8KiB 产物分页（`PAGE_BYTES=8192` 实码在位） | ✓ 路径可测 |
| AC-2 | TC-05(P0)/06/07/44 | §4.2：spawnJobProcess+ownerScope+并发槽+CAS+环形/溢落盘+7200s schema 上限（OBS-3 → TC-44 两向） | ✓ |
| AC-3 | TC-08/09(P0)/30 | §4.3：门禁链+`resolveEffectiveBackend`+runProcess 取消语义+结构化结果固定格式+无回调面恒真断言 | ✓ |
| AC-4 | TC-10/11/12(P0)/36 | §4.4：provider 抽象+受控替身+fetch-url 内核既有断言复用+未配置零外呼计数 | ✓ |
| AC-5 | TC-14(P0)/15/16/17/18(P0)/19(P0)/20(P0)/21/22/37/43(P0) | §4.5：loadConfig 单源断言+exposure 双向钉（TC-43=OBS-1）+守卫钩子六步+`ctx.executeTool` 恰一次+代际热检 | ✓ |
| AC-6 | TC-23(P0)/24(P0)/25/26(P0)/27 | §4.6：信号量+树级 abort+越权结构性 0+持久化查询+工作单 resume 回归 | ✓ |
| AC-7 | TC-28(P0)/46 | §4.7：状态机+修订 CAS+firedAt 原子恰 1+跨主体 0+额度（Q-8 裁决值→TC-45/46） | ✓ |
| AC-8 | TC-29(不可达段)/30(P0)/31/32(P0)/33/34/35 | §4.8：probe 只读+降级枚举+fail-closed 0 回退+收养计时重置+真实 daemon 段按 NFR-6 双轨「待环境执行」（非缺口，01/03 一致） | ✓ |
| AC-9 | TC-12/13/27/29/36(P0)/37/38(P0)/39(P0)/40(P0)/41/42/46 | §4.9 矩阵逐格 + §6 T2/T3 命令 + NFR 量化锚点 | ✓ |

02 §1「测试入口」列使用 `TC-B1～B9 组` 占位命名并注明「03 v1 对齐于 GATE2」——本关口完成对齐，映射为 TC-B1↔FC-1（TC-01～09/44/45）、TC-B2↔TC-05/06/07/44、TC-B3↔TC-08/09、TC-B4↔TC-10～13、TC-B5↔TC-14～22/43、TC-B6↔TC-23～29、TC-B7↔TC-28/46、TC-B8↔TC-30～35、TC-B9↔TC-36～42，与上表逐条一致（登记 OBSP-5 命名差异，不驳回）。

### 4.2 TA-D 移交 OP 仲裁点逐条裁决

| OP | GATE2 裁决 | 理由 |
|---|---|---|
| **OP-1**（a2a 扩展动作目录归属） | **架构已处置：B 不新增 `a2a_list/discover/history` 等扩展动作**（02 §4.6「既有 `a2a_call` 承接，本批不改其语义」即为定稿）。TC-27 第三分句按「a2a_call 语义回归 + 扩展动作 0 声明/不可达（装配断言）」执行；TA-E 按此口径取证。 | 冻结 01 FR-6 仅承诺 `a2a_call` 承接远端子任务，01 §6 C 批清单未列编排族（BRD §6 B 行完成判定亦只要求「A2A 回归」）；实码 `tools/agent-calls.ts` 仅 `a2a_call`（:18）；02 未引入即无目录/授权矩阵落格义务。若上游后续要求 A2A 编排族，属新架构决定另开变更（同 Q-1 升档评审口径），不在本文档内默许。 |
| **OP-3**（执行载体选型 vs TC-08 判据） | **架构已处置：execute_code = `runCodingCommand` 完整门禁链 + `resolveEffectiveBackend` 后端选路 + `runProcess` 进程内核，无需 AA 修订，亦无需 DA 探针**（探针是 D1/D3 的 MCP 钩子事项）。 | TC-08 判据逐项有宿主观察点：取消 ≤2s——abort 监听即时 `kill(-pid,"SIGKILL")`（`coding-exec.ts:183-185`，时钟断言）；0 残留——exit 二次 terminateGroup+200ms drain（:209-212，探针断言）；两后端同格式——格式由工具层固定（§4.3）；超预算/熔断/溢出——runProcess timeout+breaker `consume("execute_code")`+spillResult（实码 `src/infra/spillover.ts:30`）；脚本无回调面——bash 语义执行无 RPC 通道，Q-1 口径下结构恒真。 |
| **OP-4**（作业 ID↔callId 审计映射） | **架构已处置（映射语义充分可推导），附 DA 落地细则（非 AA 修订）**：作业每个 op 调用经受管管道各有 callId（§3 图 JOB→INV；submit 经 `ActionPlan.backend` 记实际后端）；DA 实施时在作业元数据显式补记 submit 调用 callId（一行字段扩展）；作业终态的审计投影 = 终态结算 op（stop/close/wait 超时）的 settled 事件 + poll 观察状态，满足 `doctor --tool-audit <callId>` 对账（配合 OBSP-2 交付查询入口）。 | §4.2 作业记录已含 ownerScope/backend/commandDigest，submit 的 ActionPlan 审计事件含 callId+actionDigest，对账链完整；唯一终态 CAS（先落定者胜）承接「每作业唯一终态且迟到回调不覆盖」（TC-05/06）。补记 callId 是实现细节，不构成架构决策。 |
| **OP-5**（提供方硬绑定） | **架构已处置：02 未引入对任何特定真实提供方的硬绑定。** | §4.4/D6：provider 接口 + `searxng`（运营者自建、无账户依赖）首发 + controlled 测试 fake；`web.search.searchProvider` enum 仅 none/searxng；端点是运营者 config.json 明示的集成端点（与 a2aAgents.baseUrl 同信任级，URL 禁内嵌凭据）；真实云 provider 与 66 项 MCP manifest 逐账户签收留运营者（NFR-6 双轨），不阻塞 B 验收；未配置→工具不声明+外呼计数 0（TC-10 断言）反向钉住无隐性绑定。 |
| **OP-6**（检查点存储布局） | **架构已处置：布局满足 NFR-3 额度与淘汰判据。** | `<stateDir>/tmp/checkpoints/<sanitizeId(workspaceRoot)>/<seq>/`（manifest+files 0600）、20 份/64MiB 先到先淘汰、写入时惰性淘汰、`<stateDir>/tmp` 3 天清理兜底、capture 失败拒写 fail-closed——与冻结 01 NFR-3 及 GATE1 Q-8 裁决逐字一致；`sanitizeId` 截断+SHA256 摘要防目录碰撞（实码 `config.ts:206`）；TC-45 的恰达/+1 淘汰、写失败拒写、tmp 清理约束均可执行。 |

OP-2/OP-7（01 已冻结裁决）与 OP-8（A 四签名延续口径）无需 GATE2 仲裁，TA 按 TC-21/22/39/40/41 既定口径执行；「node_modules 缺失须先 npm ci」流程备忘照 03 §2.1/§7 注入 DA/TA 任务。

### 4.3 RQ 清单

03 §6 RQ 清单为**空**（TAD OK），无需架构处置的遗留需求问题；三维核查（可判定性/可测性/自洽性）经本关口复核认可。

## 5. 要求 5：Strict 档 ease 关口契约执行（brd-flow-2-to-flow-3.md）

| Gate ID | 布局工件 | 执行结果 |
|---|---|---|
| F2-ART-01 | 02 九节 | **执行通过**：章节完整（需求引用/现状/总览/模块接口/数据模型迁移/测试策略/备选/风险/待确认处置）；owner 以落点文件逐节指定；风险 §8（8 项分级+缓解）；迁移 §5.2（无旧数据迁移+回退=移除段/enabled=false）；回滚 §7 撤回路径列+「停用对应配置段回退 A 行为」；handoff §8 DA 实施顺序（1～2 完成前不开放新工具声明——探针先行）与 §6 TA 判据锚点 |
| F2-ADR-01 | §7 D1–D8 | **执行通过（适配形态）**：每决定 ≥2 方案、含证据（SDK 事实/Hermes 对照/实码现状）、风险、可逆性（撤回路径；D3/D4/D5/D7/D8 标注「无」者均为沿用冻结语义或需求冻结，不可逆性由需求层正当化）；无独立 ADR 集合工件——登记 §6 缺口 |
| F2-NFR-01 | §1 NFR 落点汇总 + §6 NFR 量化锚点 | **执行通过**：NFR-1～6 全部有量化目标（0 计数/进程数=server 数/20 次熔断/4 并发/7200s/512KiB/20 份 64MiB/8KiB/3 天/15min/30 天/100 任务）与验证方法（装配计数断言/schema 边界两向/受控时钟/注入 runner/redact 命中 0） |
| F2-DELTA-01 | §2 基线↔接缝表 | **执行通过（适配形态）**：增量摘要以「A 已验收基线事实 → B 接缝与增量」逐行对账；与 Flow 1（01 §8.1/§8.2）集合一致（本关口 §3.1 实核）；无原生 Δ 标记工件——登记 §6 缺口 |
| F2-CLR-01 | §9 | **执行通过**：Q-1～8 逐条处置且与冻结口径一致、OBS-1/2/3 全部吸收并有落点（exposure 覆写/worktree 实码基线/7200s schema）；开放架构决策集合 = 空（§7「GATE2 返工预期焦点」为评审预告而非未决项，本关口已按 §1/§2 闭环） |
| F2-ENV-01 | worktree | **执行通过**：分支 `feature/002-tools-common-operations`、HEAD `e2a1bc7`、`git status` 干净（本关口实核）；文档主检出/worktree 代码分树的流水线声明偏差照 dev-pipeline.md 执行 |
| F2-MODE-01 | §2 code mapping | **执行通过（适配形态，增量模式）**：code mapping 精准到文件/函数/行级（§3.1 实核吻合）；Chesterton 与兼容分析见 §4.8「生命周期语义不动」+ §2 逐行「不改」边界 + OBSP-1 提示的现码形态差异；可编译骨架/TODO 骨架/manifest 无原生工件——登记 §6 缺口（DA 探针里程碑+提交粒度承担实质） |
| F2-TRC-01 | §1 映射表 | **执行通过**：FR/AC→设计落点→测试入口 100% 映射（§2 本报告表）；NEW/MOD UC/BR（UC-003、BR-001～005）设计覆盖 100%（01 §2.1 落点由 §3/§4 各节承接）；无孤儿/废弃引用（02 头部 5 个相对链接实核可达；「TC-B*」命名差异为待对齐占位非孤儿——OBSP-5）；生命周期完整（§5.1 各存储生命周期列+§8 工作量顺序） |
| F2-TST-01 | 03 v1 + 02 §6 | **执行通过（适配形态）**：测试文档齐备、UC/BR 映射（01 §2.1）、≥2 技术（单测/集成/装配/e2e 四层）、风险优先级（P0 20/P1 24/P2 2）、接口覆盖双向核对（02 §4 工具集合 ↔ 03 用例功能点人工对账相等：patch/checkpoint_rollback/process_manage/execute_code/web_search/web_extract/tool_result_read/MCP 族/task_panel/delegate_task 全部有用例，46 例无一 orphan）；「API 报告接口集合 = testcase 接口集合」以 02 §4 + 03 §3.1 对账替代独立 API 报告工件——登记 §6 缺口 |
| F2-SEM-01 | 02 ↔ 冻结 01 | **执行通过**：逐项对照未发现静默业务事实变更——Q-1～8 处置、Q-8 额度=GATE1 裁决值、OBS-1/2/3 吸收、FR 逐条语义一致；唯一措辞张力为 D7 与 01 FR-7「既有调度域」的解释（02 明文选择 sweeper+一次性触发模式而非 WorkflowScheduler 实例复用）——非静默（D7/§4.7 显式论证），业务事实（一次性到期动作、宿主执行、推送原单聊、重启不重放）未变且 AC-7/TC-46 判据机制无关，登记 OBSP-3 观察 |
| TC 与架构证据补充验收 | durable-test-assets | 适配执行：长期 TC 资产以 03 v1（含 v0→v1 处置痕迹 §3.0）+ AC↔TC 矩阵承担；`manage_test_assets.py` 未运行——登记 §6 缺口 |
| E2E 条件验收 | e2e-integration | 适配执行：设计层核对 §6 T3 范围/断言/执行条件（双入口真装配+本批新增真实装配用例文件）；ease e2e harness 未接入（与 A 批一致）——登记 §6 缺口 |
| 内置文档追溯验收 | document-traceability | **执行通过**：稳定 ID（FR/AC/Q/OBS/D/R/TC/OP）文内一致使用；相对链接抽查可达（§3.1）；反向定位成立（新工具名→02 §4.x 落点→A 批接缝实码）；无生产者候选导航需验收 |

## 6. 观察项与跨批登记（非驳回；处置责任明确）

| ID | 级别 | 描述与证据 | 处置建议与责任工序 |
|---|---|---|---|
| OBSP-1 | **HIGH（跨批缺陷候选）** | 生产 `ManagedInvocation.execute` 占位（`tool-assembly.ts:119`）→ 模型侧 `skill_manage` 批准后实际变更不执行、回执 succeeded（§3.2 证据链） | **编排者注入 F-DA 任务**：接入真实执行（per-call execute 或按 toolId 路由 skillCatalog op，与 B §4.1 invoke 包装改造同批）+ 装配级断言「批准→真实安装」；TA-E 纳入 T2 |
| OBSP-2 | MED（A 02 设计项未交付） | `doctor --tool-audit <callId>`、`/result`、`/result status` 在 A 交付代码不存在（§3.2）；B 01/03 的对账入口引用它 | **编排者注入 F-DA 任务**：随 invoke 包装层交付 doctor 查询入口（A 02 §4.3 原设计薄封装）；TA-E 以其对账或记录偏差；`/result` 宿主命令交编排者裁决（交付或移除口径） |
| OBSP-3 | LOW | D7 到期动作执行器（sweeper+一次性触发模式）与 01 FR-7「既有调度域」措辞存在解释张力；AC-7/TC-46 机制无关、业务事实未变 | DA 在 04 报告注明执行器=sweeper 挂点+持久化一次性触发；SA 在文档治理轮统一 01 措辞（或声明「调度域」含 sweeper 挂点的口径） |
| OBSP-4 | LOW | 02 §4.1 的 invoke 包装清单未逐项列 `process_manage`/`execute_code`（§3 图与 §4.2 `ActionPlan` 语义表明其经管道）；`invoke(plan, scope, {execute})` 调用形态与现码 `InvokeDeps.execute`（构造级）不一致 | DA 按「submit/execute 经 invoke（审计三事件）、编码 bash 工具维持原链、不双扣熔断」落地；invoke 增 per-call execute 覆盖属小重构（与 OBSP-1 同批） |
| OBSP-5 | INFO | 02 §1「TC-B1～B9 组」占位命名与 03 v1「FC-1～7/TC-01～46」不一致（02 自注「03 v1 对齐于 GATE2」） | 已由本报告 §4.1 完成映射；后续修订 02 时可替换为实际编号（非必办） |
| OBSP-6 | INFO | 02 §2 与 §5.2 对 mcp 结构变更生效路径措辞不一（「需重启」vs「会话 retire 重建后生效」） | DA 实施时择一并写入实现注释/doctor 提示；两种路径均 fail-closed，不改验收判据 |

## 7. ease 契约缺口（Strict 档登记，不作为驳回依据；附补齐建议与责任工序）

延续 A 批缺口账本，无新增类别；本批特有项已标注：

| 契约项 | 缺口 | 补齐建议与责任工序 |
|---|---|---|
| F2-ADR-01 原生 ADR 集合 | 无 `adr/` 目录或 ADR 文档；D1–D8 决策以 §7 表承担 | AA/编排工序决定是否补 `docs/specs/<slug>/adr/`（D1/D2/D3 为 ADR 级候选）；当前适配形态满足追溯实质 |
| F2-DELTA-01 原生 Δ 标记 | 无 delta-analysis 工件；§2 表 + 01 §8 人工对账（结果一致） | SA/编排工序在增量路径补 delta-analysis（MOD 前后/原因） |
| F2-MODE-01 骨架/TODO/manifest | 无可编译骨架与 UC/BR TODO 清单工件 | DA 首里程碑（SDK 钩子探针 + begin/settle 重构 + schema 六段）以提交粒度承担；TA 按 §6 测试文件清单对账 |
| F2-TST-01 独立 API 报告 | 无独立接口报告工件；02 §4 + 03 §3.1 双向对账相等 | AA/TA 补接口清单工件或声明等价物路径（编排工序登记） |
| F2-TRC-01 原生追溯矩阵/图谱 | 无原生矩阵/图谱快照（A 批同） | SA 补稳定锚点后由编排工序决定迁移；当前 §1 映射表承担实质 |
| `gate-submission.md`（READY_FOR_ADMISSION）/ `admission-flow-2.md` | 布局无该工件（A 批同） | 编排工序将本报告 §5 逐 Gate 结论转录为 `admission-flow-2.md` 或声明等价物；当前以本报告 + admission-GATE2.json 承担关口记录实质 |
| E2E 接入 TRD（ease e2e-integration） | ease e2e harness 未接入（A 批同）；流水线以 NFR-6 T3 双入口真装配承担 | 编排者裁决是否引入；未引入不增加 N/A 工件 |
| manage_test_assets.py 长期测试资产 | 未运行；03 v1 + 处置痕迹承担 | TA-D/TA-F 后续引入资产管理后补报 |
| D7「调度域」措辞 | 见 OBSP-3 | DA 04 报告注明 + SA 文档治理 |

## 8. 风险复核（02 §8 对照）

R1（新执行面绕过门禁，HIGH）缓解成立且本关口补强：§4 全部收口声明 + §8「无 invocation 包装的 execute 为驳回项」的 review 检查项——**OBSP-1 即该项检查的首个实锤样例**（A 批生产装配占位 execute），B 的 DA code review 须按此驳回项执行。R2（补丁/回退数据安全，HIGH）缓解成立（D4 零模糊+fail-closed capture+受管写集限定）。R3（SDK 钩子契约偏差，MED）——本关口已把类型/文档层可证的部分证毕（block/executeTool/exposure/事件），剩余运行时行为（block reason 模型可见性、嵌套调用过钩子细节）归 DA 探针，降级路径（§7 D1）完备。R4/R5（声明漂移/清单不可枚举）——`mcp_servers_change` 事件存在 + 双源目录降级路径，缓解成立。R6（敏感检查拓宽触碰 A 回归）——缓解成立（先跑 A 全量+安全只增不减+TA-E 记录行为变化）。R7/R8 照 02 缓解。

## 9. 关口证据落盘

- 准入证据：`.eases/002-tools-common-operations/checklists/admission-GATE2.json`（`gate=GATE2`、`slug=002-tools-common-operations`、`track=brd`、`risk_tier=Strict`、`conclusion=PASS`、`failed_items=[]`、`review_rounds_used=0`；head_commit 不记（仅 GATE3）；内嵌对 `docs/specs/002-tools-common-operations` 的 worktree 快照——含本报告写入后指纹）。
- 写入后实跑：`python3 /Users/jon/opensource/pi-ease-harness/scripts/evidence_contract.py verify --root /Users/jon/opensource/MiniPiBot --file /Users/jon/opensource/MiniPiBot/.eases/002-tools-common-operations/checklists/admission-GATE2.json` ——结果见最终回复（OK/FAIL + exit code）。
- 本报告为 GATE2 唯一评审产物；未写 05-acceptance.md，未触碰 01/03/A 批冻结工件/BRD/代码；禁止推送。

---

*结论行：`PIPELINE 002-tools-common-operations GATE2 PASS 零驳回；OBSP-1/2 跨批交付缺口交编排者注入 F-DA（execute 占位修复、doctor --tool-audit 交付），D1/D3 SDK 契约实核成立，OP-1/3/4/5/6 全部裁决为架构已处置（OP-4 附 DA 落地细则）`*
