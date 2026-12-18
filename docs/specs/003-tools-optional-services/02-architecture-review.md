# 架构评审报告（F-GATE2）：选配服务与重型能力（BRD-008 C 批）

`CLI_RESULT role=QA primary=pi actual=pi attempt=1/2 status=OK reason=无 logs=无`

> 工序 `F-GATE2`（架构评审关口，join 工序 = F-AA + F-TA-D 均已完成；首审，`review_rounds_used=0`）· CHANGE_ID `003-tools-optional-services` · TRACK `brd` · 风险档 `Strict`（GATE1 终审确认维持）· DOMAIN_ID `001-tools`（复用）· 路径变体 `完整`
>
> 评审对象：`docs/specs/003-tools-optional-services/02-architecture.md`（AA 产出，406 行九节）与 `docs/specs/003-tools-optional-services/03-test-cases.md` v1 定稿（TA-D 产出，55 例）交叉。判据来源：冻结需求 `01-requirements.md`（SHA-256 `d5af62c7d155f7e921924ed080f7d63ab661a3e7a3ebbe7dbafdd575abcb24f0`，本关口实核一致——**且与 GATE1 快照内哈希逐位一致，01 自 GATE1 以来零改动**）。代码现状只读抽查：worktree `feature/003-tools-optional-services` @ `f279041`（树干净，含 A/B 全部提交；node_modules 缺失属实——OBSP-2/OP-11 流程备忘）。本报告与 `.eases/003-tools-optional-services/checklists/admission-GATE2.json` 为 QA 仅有的两个写入目标；本关口是流水线关口评审，非终验，不写验收报告。

## 1. 结论

**通过（PASS）。** 7 条 FR 的设计覆盖与可实施性成立——落点文件、接口、数据模型、时序完整到 DA 无需再做架构决策即可实施（六类适配器各有接口定义+配置 schema+隔离键+降级路径+回归锚）；D1–D5 可逆采用逐条成立（C1–C10 决策表每条含 ≥1 备选否决+撤回路径，开关回缺省即回 B 面）；与代码现状匹配（B 接缝逐项实核吻合，含 mcp-assembly 570 行/L69-71 拒绝注释/分段原语五处行号、coding-backend 四披露件、task-panel scheduleDue/sweepDue、backendStatusLine:335；SDK 契约逐字吻合——pi-mcp `McpTransport` 五方法、`consumeSseStream`、`signInMcpServer`/`McpSignInPrompt`、`McpTransportFactory`/`needs-auth`/`challenge`、`McpExtensionOptions` 四选项、WeCom 媒体三 API+类型联合）；可测性交叉通过（55 例 AC×TC 双向映射无缺口、RQ 清单为空、OP-1/2/3/4/7/8/10 全部裁决为架构已处置、TC-23 OBSP-1 探针首里程碑已固化）；入口矩阵与安全边界逐格成立（readiness 门缺省四 0、armed-retry 全域、scopeRef 单键隔离、BR-002 撤权、BR-005 全域、计费缺省 disabled、config fail-closed、B 拒绝语义受控放宽只紧不松）。零驳回项；观察项 OBSP-A～D 登记（§6）。

## 2. 要求 1：逐 FR-1～7 设计覆盖与可实施性

| FR | 设计落点（02 §4.x） | 可实施性判定 | 证据要点 |
|---|---|---|---|
| FR-1 浏览器适配器 | §4.1 `tools/browser-adapter.ts`+`tools/browser.ts`+config `browser` 段 | ✓ | `BrowserAdapter`/`BrowserSession` 接口完整（导航/DOM/截图/交互/表单/上传下载/对话框/close+probe）；敏感动作（submit/upload/download）armed-retry 同构 B MCP 写路径（`requestManagedApproval` 接线复用）；`profileRef=digestOf(scopeRef 五元组+命名空间)` 主体+任务隔离；idle/sessionTimeout/maxSessions 三重预算；`allowOrigins` 锚定 host+私网拒绝（复用 `isPublicIp`）+重定向 ≤5 跳逐跳复查；allowOrigins 未配置 navigate 一律拒（fail-closed——浏览器不承担通用网页读取职责）；BR-005 probe 失败不落 fetch_url。DA 无需再决策 |
| FR-2 桌面适配器 | §4.2 `tools/desktop-adapter.ts`+config `desktop` 段 | ✓ | `DesktopAdapter`/`DesktopSession` 接口 + `allowedWindows` 运营者清单驱动（未列窗口拒绝）；Pi 零 GUI 进程=进程计数断言面；终端标签映射 B `process_manage` log/close（**零新执行面**——TC-13 回归锚直接复用 B 套件）；detached 状态机（失焦/断连/到期→下一次输入拒）；引导类宿主零声明零实现（Q2/C2） |
| FR-3 R06 其余 | §4.3 `mcp-assembly.ts` 受控扩展+`tools/mcp-sse-transport.ts`+`tools/connectors.ts`+`tools/mcp-subscriptions.ts` | ✓ | ①SSE=`SseLegacyTransport` 实现 pi-mcp `McpTransport` 五方法（接口实核小而稳）经 `createTransport` 注入、`consumeSseStream` 复用、**不动 SDK 内部**；不兼容→`sseAdapter` 保持 false+目录诚实标注（C3 降级，不阻塞批内）。②OAuth=`signInMcpServer`+宿主 `McpSignInPrompt`（卡投 URL 主体绑定+粘贴 redirect 续办）+`openUrl` no-op+`credentials` 显式传 store（缺省位置即 Bot agentDir，0600/0700 断言）+`updateConfig` no-op 防 mcp.json 散落+`mcpauth revoke` 即时失效。③资源工具三件守卫拦截（server 参数∈授权集）+活动集过滤。④订阅词汇表限定 SDK 可观察事件（tools_changed/server_state，其余注册即拒——C8 fail-closed 即终态）。⑤sampling 默认拒绝=探针确认无接缝即终态形态、配置键 probe-gated 先落 schema；有接缝→逐 server 授权+`ModelWorkBudget` 账本。⑥⑦连接器=MCP server（`connectors_<name>` 命名归一，C5 记录与清单 `connectors__<>__<>` 等价）+守卫级 per-subject grants（A 撤销 0 执行、B 不受影响）+`ActionPlan.accountRef` 绑定 |
| FR-4 远端执行后端 | §4.4 `tools/remote-backend.ts`+`coding-backend.ts` 扩展+config `remote` 段 | ✓ | `createSshRemoteBackend` 实现 `CodingExecutionBackend` 同接缝（B docker 同构正交性：门禁链在前、后端只接管执行段——实码接缝已验收）；`RemoteWorkspaceTransport` 五方法文件路由经 `pi-coding.ts` operations 注入点（B 既有模式）；argv 组装不经本地 shell+远端 `timeout` 兜底钉 argv 单测；`delegate_task` spawn 增 backend 参数（宿主注入、子会话无权改选）；连接复用池 idleTtlMs 回收+abort→本地 ssh 进程组必杀；披露枚举扩展 `ssh_binary_missing/ssh_unreachable/remote_disabled/remote_provider_unavailable`；modal/daytona/vercel_sandbox 注册接口+`available:false` 诚实披露零连接 |
| FR-5 媒体 | §4.5 `tools/media.ts`+`wecom.ts` sendMedia+config `media` 段 | ✓ | `MediaProvider` 接口（capabilities/estimatedCostUsd/run）；计费缺省 disabled 三 0（readiness 门）；额度=日计数+单次费用上限+并发信号量，超限拒绝回执**不降级他 provider**；生成类 armed-retry（不可逆费用）；产物落 ToolResultStore（TTL/配额/所有者沿 B）；`deliver`=stat 先行超 `maxUploadBytes` 拒不整读（峰值内存护栏）→`uploadMedia(Buffer)`→`sendMediaMessage(chatid, mediaType, mediaId)`（mime→file/image/voice/video 映射，SDK L137/162 实核吻合）；目标=宿主授权映射（原单聊/NOTIFY_CHATID，模型不可指定任意 chatid）；`DeliveryReceipt` 账本执行/投递终态独立+授权重投恰 1；voiceTranscribe 缺省 false 行为不变；实时语音不在 C 实现（零采集进程常量） |
| FR-6 平台扩展 | §4.6 `src/chat/platform.ts`+`src/ops/delivery-receipt.ts`+`task-panel.ts` 扩展+config `platform`/`schedule` 段 | ✓ | ①`DeliveryReceipt` 共享件复用 `DeliveryState`/`attempt` 词汇与单次发送 CAS 纪律（A §4.8 同构简化）；②`reactionSupported:false` 缺省→工具不声明（未签收能力不暴露——D2 形态），代码面 seam+fake 全链取证；③`message_agent` 复用 `a2a_call` transport+名单边界（不新建执行面）+三元组绑定+有界 wait+面板 note 回信（C9）；④Discord=`DiscordAdapter` seam+allowlist 枚举+enabled=false 零连接；⑤Chronos=`CronProvider` 接口+逐工作流 opt-in+provider 不可达该 run 失败**不回退本地**（BR-005）+local 语义逐字回归；⑥中继状态=授权映射+DeliveryReceipt；⑦面板周期=既有 store/sweeper 扩 `repeat` 维度（先写 lastFiredAt/nextDueAt 再推送逐次不重放；once 基线逐字不变；C10 否决独立进程与 WorkflowScheduler 混入） |
| FR-7 回归+签收+Pi 4 门槛 | §4.7 矩阵+§6 回归矩阵+§5.3 签收账本 | ✓ | 八入口逐格（普通单聊/群聊/编码子会话缺省 0/定时仅到期投递/A2A 分析 0）；BR-001 四计数含**凭据加载 0**（=OAuth store 构造/grants 读取次数注入计数——可断言面具体化）；batch-assembly 矩阵扩格；签收账本落 05-acceptance（TA 产出）+受控夹具先行保证可签收性；Pi 4 实测=发布门槛（阻塞发布签收不阻塞文档代码） |

**D1–D5 可逆采用逐条成立**（§7 末登记）：D1 沿 BRD commit 签收+差异复盘；D2 企微终端主入口+Discord/桌面独立适配器独立签收（§4.2/§4.6④ fake 先行）；D3 受控后端先行（§4.1 CDP/WS 夹具、§4.4 ssh 优先+云留接口）；D4 按账户与费用决定+计费缺省关闭（§4.5）；D5 复用企微审批/终端入口承接 OAuth 与媒体回执（§4.3②/§4.5）。全部「开关回缺省即回 B 面」，与 BRD D1–D5 可逆定位一致。

**六类适配器降级路径全部可落地**：浏览器（probe 失败明确回执+idle 回收）、桌面（detached 拒绝+dispose）、MCP（C3 SSE 夹具不兼容→诚实标注；C4 oauthEntry=false 回 B 逐字拒绝；sampling fail-closed 终态）、远端（ssh_* 降级枚举+云三家 available:false）、媒体（额度拒绝不降级）、平台（未签收缺省不声明+chronos 失败不回退）——每条降级都有配置面或目录标注出口，无静默路径。

## 3. 要求 2：与代码库现状匹配（worktree @ f279041 + SDK 1.7.0 只读抽查）

### 3.1 02 §2 现状表逐行实核

| 02 §2 声称 | 实核证据 | 结论 |
|---|---|---|
| `mcp-assembly.ts` 570 行；parseServerSpec L69-71 拒绝 oauth/sse/codemode 注明「C 批边界（TC-21/22）」 | `wc -l` = **570**；:69-71 逐字（GATE1 已核，本关口复读） | ✓ |
| B D3 探针定案（armed-retry）；`ManagedInvocation` 分段原语 beginInvocation/recordApprovalRequested/recordApprovalDecided/markDispatched/settleInvocation（L257/314/336/345/401） | `tool-invocation.ts:257/:314/:336/:345/:401` 五处行号**逐一命中** | ✓ |
| `session.ts` L246-311 MCP 双工厂连接式挂载+agentDir mkdir | `session.ts:246-262` 注释块与 `opts.mcp` 条件构造实读吻合（B `555f597` 交付） | ✓ |
| R5 兜底头注（mcp_servers_change 仅覆盖 registerMcpServer 注册 server；目录=聚合项+观察登记） | `mcp-assembly.ts` 头注「R5 兜底：SDK 1.7.0 的 mcp_servers_change 仅覆盖 registerMcpServer 注册的 server（config.json 加载的不触发）……观察到的工具逐条目（首次调用时登记）」——**逐字吻合** | ✓ |
| `coding-backend.ts`：BackendCapabilities/BackendDegradation（四枚举）/probeBackend/backendStatusLine | `:244/:280/:297/:335` 四件全部在位；`/status` Backend 行 `commands.ts:176` `ctx.backendStatus()` | ✓ |
| `job-process.ts` JobRegistry 六态 | `JobStatus`（:32）六态逐字、`JobRegistry`（:85） | ✓ |
| `wecom.ts` TransportLike.sendMessage（L51，body Record）+pushMarkdown（L211） | `:51/:211-213`（GATE1 已核，本关口复读） | ✓ |
| `workflow-runs.ts` DeliveryState 七态+attempt | `:24-25` 七态逐字 | ✓ |
| `task-panel.ts`：scheduleDue（每任务 1 个未决）/sweepDue（先原子写 firedAt 再推送）/config `panelDueActions` | `scheduleDue:297`（limit 语义）、`sweepDue` 头注 :319「先原子写 firedAt，再执行推送/流转」、`config.ts:147` panelDueActions——逐字吻合 | ✓ |
| `web-search.ts`：webSearchReadiness 就绪门+chatToolsFor webReady 门控 | `webSearchReadiness:76`（ready/reason/reasonCode）、:175 注释「chatToolsFor 单点 + webReady 门控」 | ✓ |
| `assembly.ts`：trustFor/chatToolsFor 单点+privileged 分支+managed/delegate/panel/mcp 挂载序列；batch-assembly 矩阵形态 | `createChatResource:225`/`:481` 挂载序列实读吻合；`test/chat/batch-assembly.test.ts` 在位（B GATE3 终验 45/45 成员）——**命名 nit**：02 §4.7 写「buildChatResource」，实码为 `createChatResource`（登记 OBSP-A） | ✓（nit） |
| SDK `dist/extensions/mcp/`：sampling/elicitation/prompts 零命中；resources.d.ts 三件资源工具；oauth.d.ts `signInMcpServer`+`McpSignInPrompt`+「连接自身绝不启动浏览器流」；runtime.d.ts `McpTransportFactory`/`ServerState` 含 `needs-auth`/`challenge`；pi-mcp `transports/transport.d.ts` `McpTransport` 五方法；`streamable-http.d.ts` `consumeSseStream` | `oauth.d.ts:40/:56`、`runtime.d.ts:20（needs-auth）/:21（McpTransportFactory）/:37（challenge）`；`pi-mcp/dist/transports/transport.d.ts`：`start/send/close/onMessage/onError/onClose` 五方法+可选 `setProtocolVersion`（「接口小而稳」描述准确）；`streamable-http.d.ts:17` `consumeSseStream`；`index.d.ts:37/39/41/43/48`（createTransport/credentials/logPath/openUrl/updateConfig 四选项+logPath 全部在位）；sampling/elicitation/prompts 在 mcp 扩展零命中（GATE1 实核复读）——全部吻合 | ✓ |
| WeCom SDK @1.0.7 媒体三 API+类型联合 | 主检出 `client.d.ts:137/:148/:162`、`index.d.ts:620`（GATE1 实核复读） | ✓ |

### 3.2 抽查结论

**02 §2 的现状声称与实码逐项一致，无夸大、无漏项、无虚构接缝**；对 SDK 公开接缝的引用（四选项、五方法接口、signIn 流、needs-auth 状态）全部为 d.ts 实核在位，设计的「不动 SDK 内部、只注入公开选项」路线与 B 批复用原则一致。01/02/03 三件哈希与 GATE1 快照对照：01 零改动（GATE1 结论仍有效）、03 v0→v1 与 02 新建为 join 工序合法产物。

## 4. 要求 3：可测性交叉检查（03 v1 55 例 ↔ 02 §1/§6）

### 4.1 逐 AC 验收入口 ↔ 架构落点（双向核对，无缺口）

| AC | 03 v1 用例（验收入口） | 02 架构落点 | 判定 |
|---|---|---|---|
| AC-1 | TC-01～10、TC-53、TC-54 | §4.1（readiness 三 0/armed-retry 敏感动作/profileRef 隔离/allowOrigins/BR-005/idle 回收）+ §6 AC-1 路径（受控 CDP/WS 夹具+审计对账） | ✓ |
| AC-2 | TC-11～17、TC-53 | §4.2（零进程计数/stub 全链/ownerScope 隔离/B 作业回归锚/detached 拒绝/引导零声明） | ✓ |
| AC-3 | TC-18～26、TC-54 | §4.3①～⑦（SSE 夹具两态/oauthEntry 两态+0600+主体绑定+revoke/资源 server 参数拦截/订阅 registry/sampling 两态探针/双用户 grants） | ✓ |
| AC-4 | TC-27～32、TC-53、TC-54 | §4.4（sshd 双轨同契约等价/BR-005 计数/披露枚举/${ENV}/回收） | ✓ |
| AC-5 | TC-33～40、TC-53、TC-54 | §4.5（disabled 三 0/额度两向/取消终态/ownerScope/deliver 形态+Buffer 护栏/重投恰 1/四态语义） | ✓ |
| AC-6 | TC-41～48、TC-55 | §4.6①～⑦（DeliveryReceipt/reactionSupported 门/名单边界/discord enabled 门/chronos opt-in 不回退/面板 repeat 不重放） | ✓ |
| AC-7 | TC-49～52 | §4.7 矩阵逐格+§5.3 签收账本+Pi 4 门槛+BR-001 四计数 | ✓ |

02 §1「测试入口」列使用 `TC-C1～C7 组` 占位命名（自注「03 v1 对齐于 GATE2」）——本关口完成映射：TC-C1↔FC-1（TC-01～10/53/54）、C2↔FC-2（11～17/53）、C3↔FC-3（18～26/54）、C4↔FC-4（27～32/53/54）、C5↔FC-5（33～40/53/54）、C6↔FC-6（41～48/55）、C7↔FC-7（49～52），与 §4.1 表逐条一致（登记 OBSP-B，与 B 批同款）。

### 4.2 TA-D 移交 OP 仲裁点逐条裁决

| OP | GATE2 裁决 | 理由 |
|---|---|---|
| **OP-1**（台账核对脚本化口径与 02 发布安排登记形态） | **架构已处置（两形态互补，无冲突）** | 02 §5.3 定义生产者侧：签收账本落 05-acceptance.md（TA 工序产出），每条 C 项一行（验证证据 或 适配器发布安排+待环境登记），架构侧保证可签收性（每待环境项有受控夹具先行路径）；TC-50 定义核验侧：01 §4 环境签收账本（唯一待环境账本）+ inventory C 项逐条状态 + GATE3 前脚本化逐条扫描。两份母本（01 §4 账本 + inventory C 项）与 02 的 05-acceptance 承载完全兼容；TA-E 按 TC-50 执行、GATE3 按账本对账即可。 |
| **OP-2**（浏览器适配器接口 vs TC-02/09 判据） | **架构已处置** | §4.1 接口覆盖 TC-02 全链判据（导航/DOM/截图/审计对账/Pi 零进程/关闭回收）与 TC-09 判据（probe 失败→`backend:"browser:<kind>"` 明确失败+fetch_url/web_extract/web_search 调用计数 0——BR-005）；allowOrigins 未配置 navigate 拒绝使 TC-08 未授权目标判据可判定。 |
| **OP-3**（桌面适配器契约与缺省不注入实现路径） | **架构已处置** | §4.2 `DesktopSession` 契约覆盖 TC-12/14 打点面（窗口身份=allowedWindows 清单、输入=契约参数、截图=产物 ownerScope）；缺省不注入=目录不产生引导类条目（Q2/C2）——TC-16 两态对照断言有实现落点。 |
| **OP-4**（SSE 适配器与 OAuth 入口实现路径） | **架构已处置（含风险前置降级）** | C3：`SseLegacyTransport` 实现 pi-mcp 五方法接口（本关口实核接口存在且小而稳）经 `createTransport` 注入（d.ts:37 在位）+受控 SSE 夹具先行；协议不兼容→`sseAdapter` 保持 false+目录诚实标注，**不阻塞批内其余交付**。C4：`signInMcpServer`+宿主 `McpSignInPrompt`（oauth.d.ts:40/:56 在位）+`openUrl` no-op+`credentials`/`updateConfig` 接线——TC-18/19 判据（进 R02/0600/主体绑定/无入口维持拒绝）全部有实现面；`oauthEntry=false` 回 B 逐字拒绝（TC-52 回归钉）。 |
| **OP-7**（远端适配器抽象覆盖 TC-28～32） | **架构已处置** | §4.4 同 `CodingExecutionBackend` 接缝（B docker 模式正交性复用）+`RemoteWorkspaceTransport` 文件路由+runner 注入双轨（TC-28 同契约三后端等价/取消传播/越界拒）；披露枚举扩展+三家 `available:false` 零连接（TC-27/29）；BR-005 断连不回退计数断言（TC-30）；`${ENV}` 插值+TC-54 集中脱敏（TC-31）；idleTtlMs+受控时钟（TC-32）。 |
| **OP-8**（中继状态承载与 message_agent 接线） | **架构已处置** | §4.6⑥：目标解析=宿主授权映射（模型不可指定任意目标——TC-45「授权模型细节由 02 细化」已细化）；投递状态=`DeliveryReceipt` 账本（DeliveryState 词汇复用）。§4.6③：`message_agent` 复用 `a2a_call` transport+`MINIPIBOT_A2A_SKILLS` 名单边界（TC-42 名单外拒绝判据有实现面）+三元组绑定+有界 wait+cancel 终态唯一。 |
| **OP-10**（周期调度执行器落点） | **架构已处置** | §4.6⑦/C10：执行器=既有 60s sweeper+`TaskPanelStore.scheduleDue` 扩 `repeat` 维度（`scheduleDue:297`/`sweepDue:319` 实码在位，扩展为增量改动）；持久载体=B 面板 JSONL 文件扩字段（§5.2：repeat/lastFiredAt/nextDueAt，旧记录缺字段按 once 读向后兼容）——重启恢复=sweepDue 扫 nextDueAt 自然续期；先写后推逐次不重放（B 纪律沿袭）；TC-55 判据全部有落点（其「宿主持久化承载留白 02」的备注由 §5.2 关闭——登记 OBSP-C 供 TA-E 取证引用）。 |
| **DA 提示**（TC-23 OBSP-1 同名 API 无关性实核进探针首里程碑并留记录） | **架构已固化** | 02 §4.3⑤/§8 R3/§8 工作量顺序 1（`test/agent/sdk-seam-probe.test.ts`，探针先行——1 完成前不开放任何新工具声明）/§9 Q-4+OBSP-1 处置行四处一致；03 TC-23 判据同款标注。DA/TA 按 §6/§8 执行即可，无遗留分歧。 |

OP-5/6/9/11 无需仲裁（03 已自行固化或流程备忘）；OP-2/3/4/7 之外其余 OP（1/8/10）见上。

### 4.3 RQ 清单

03 §6 RQ 清单为**空**（TAD OK）；三维核查（可判定性/可测性/自洽性）经本关口复核认可——v0→v1 修订（TC-16 引导缺省、TC-13 映射 B 作业、TC-33 disabled 三 0、TC-38 Buffer 有界、TC-48 Chronos、TC-55 周期纳入）均属草案猜测被冻结语义修正，留痕合规。

## 5. 要求 4：入口授权矩阵与安全边界

- **无旁路**：六类适配器全部收口受管管道（§3 要点 2：`ActionPlan` 记 backend/accountRef/target，审计三门前置于副作用；§4.7 接线纪律「全部经 chatToolsFor 单点+registerCatalogEntries/catalog check()」）——浏览器/桌面/媒体/远端/连接器/平台动作的 armed-retry 与 B MCP 写路径同构；`message_agent` 复用 a2a transport 不新建执行面；chronos 不回退本地。
- **BR-001 硬约束落点**：§3 要点 1「挂载门即 BR-001」——每类能力一个 readiness 门（配置启用+依赖就绪），缺省 disabled→工具不声明（catalog missing_dependency）/守卫不挂载/适配器零连接/凭据零加载；`webSearchReadiness` 模式全域复用；Pi 侧零浏览器/GUI 进程为进程计数断言面（TC-02/11）；运行时依赖不变（仅 wecom SDK，GATE1 实核）。
- **scopeRef 主体隔离（BR-002）**：隔离键统一 `scopeRefOf(stateDir,[botId,subject,entry,chatKey,taskId])`（§3 要点 3）——浏览器 profileRef/桌面会话/连接器 grants/媒体产物四域共用；跨主体守卫 0 数据统一回执；撤销即时失效面（OAuth store.remove+守卫热读、grants revokedAt、订阅 revokedAt 先于投递复查、浏览器 idle/撤权旧引用失效）逐域落点。
- **readiness 门缺省四 0**：进程/连接/容器/**凭据加载**（OAuth store 构造/grants 读取注入计数——AC-7 断言面具体化）。
- **config 新段 fail-closed**：§5.1 八段 schema 校验器逐键给出（含 INT 区间/enum/STR_ARRAY），未知键前向兼容、已知键类型非法启动拒；**union 只增不减**明文；B 拒绝语义受控放宽=条件接受（`oauthEntry`/`sseAdapter` 缺省 false→默认行为与 B 逐字一致，B TC-21/22 回归直接钉住）——NFR-5「只紧不松」落实。
- **额度/计费缺省 disabled**：media.enabled=false→声明/调用/连接三 0；启用后日计数+cost cap+并发信号量三重额度，超限拒绝回执不降级。

## 6. 观察项（非驳回，随工序流转）

| ID | 级别 | 描述 | 处置建议 |
|---|---|---|---|
| OBSP-A | INFO | 02 §4.7「buildChatResource 挂载序列」——实码函数名为 `createChatResource`（assembly.ts:225）；挂载序列描述本身与实码吻合 | DA 实施按实码命名；02 后续修订可更正（非必办） |
| OBSP-B | INFO | 02 §1「TC-C1～C7 组」占位命名 vs 03 v1「FC-1～7/TC-01～55」 | 本报告 §4.1 已完成映射（与 B 批 GATE2 同款处置）；02 修订时可替换实际编号（非必办） |
| OBSP-C | INFO | TC-55 注「宿主持久化承载留白 02」——02 §5.2 已明确持久载体（B 面板 JSONL 扩 repeat/lastFiredAt/nextDueAt 字段、旧记录按 once 读向后兼容），重启恢复=sweepDue 扫 nextDueAt | TA-E 取证引用 02 §5.2；该「留白」备注视为已关闭 |
| OBSP-D | 流程备忘 | C worktree node_modules 缺失（实核属实）——02 §6 命令块已含 `npm ci` 前置、03 OP-11 同款登记 | 编排者随 F-DA/TA 派发携带（沿 B 批形态） |

## 7. 要求 5：Strict 档 ease 关口契约执行（brd-flow-2-to-flow-3.md）

| Gate ID | 布局工件 | 执行结果 |
|---|---|---|
| F2-ART-01 | 02 九节（+§5.3 签收账本节） | **执行通过**：章节完整；owner 以落点文件逐节指定；风险 §8（10 项分级+缓解+R8 排期隔离）；迁移 §5.2（无旧数据迁移+回退=开关回缺省）；回滚 §7 撤回路径列全覆盖；handoff §8 工作量顺序（探针先行、1 完成前不开放新工具声明、每适配器独立可交付可回退） |
| F2-ADR-01 | §7 C1–C10 | **执行通过（适配形态）**：每决定 ≥2 方案、含证据（SDK d.ts 实核行号/Hermes 对照/实码现状）、风险、撤回路径（「无」者均为 fail-closed 即终态或冻结语义，正当化）；D1–D5 可逆采用登记完整；无独立 ADR 集合工件——登记 §8 缺口 |
| F2-NFR-01 | §1 NFR 落点汇总+§6 NFR 量化锚点 | **执行通过**：NFR-1～6 全部有量化目标（四 0/600s·并发 1/10s/≤120s/15min/24h/3 天 64MiB 8KiB/日计数+费用上限/disabled 三 0/熔断 20/TTL 5min）与验证方法（装配计数/schema 两向/受控时钟/注入 runner/redact 命中 0/Pi 4 门槛登记） |
| F2-DELTA-01 | §2 基线↔接缝表 | **执行通过（适配形态）**：增量摘要以「B 已验收事实 → C 接缝与增量」逐行对账（本报告 §3.1 实核）；与 Flow 1（01 §8.1）集合一致；无原生 Δ 工件——登记 §8 缺口 |
| F2-CLR-01 | §9 | **执行通过**：Q-1～8+OBSP-1～4 全部处置且与冻结口径一致；开放架构决策集合=空（C3 SSE 协议保真度为风险前置+降级路径而非未决项；sampling 接缝两态均有终态行为定义） |
| F2-ENV-01 | worktree | **执行通过**：分支/HEAD `f279041`/树干净（本关口实核）；文档主检出/worktree 代码分树偏差照 dev-pipeline.md 声明执行 |
| F2-MODE-01 | §2 code mapping | **执行通过（适配形态，增量模式）**：code mapping 精准到文件/函数/行级（§3.1 实核吻合——含分段原语五处行号）；Chesterton 与兼容分析（§5.1 开关缺省=逐字 B 面、§5.2 向后兼容、TC-52 回归钉）；无 TODO 骨架/manifest 工件——登记 §8 缺口（DA 探针里程碑+提交粒度承担实质） |
| F2-TRC-01 | §1 映射表 | **执行通过**：FR/AC→设计落点→测试入口 100%（§4.1 本报告表）；UC-002/003/004 扩展与 BR-001～005 落点由 §4 各节承接；无孤儿/废弃引用（头部 7 链接可达实核；「TC-C*」占位差异已映射——OBSP-B） |
| F2-TST-01 | 03 v1+02 §6 | **执行通过（适配形态）**：测试文档齐备、UC/BR 映射、≥2 技术（单测/集成/装配/e2e 四层）、风险优先级（P0 16/P1 33/P2 6）、接口集合双向对账相等（02 §4 工具/接口面 ↔ 55 例功能点——browser/browser_vault/desktop/SSE/OAuth/资源/订阅/sampling/elicitation/connectors/remote/media×6op/react/message_agent/discord×2/chronos/中继/面板周期 全部有用例；55 例无一 orphan）；「API 报告接口集合=testcase 接口集合」以 02 §4+03 §3.1 人工对账替代——登记 §8 缺口 |
| F2-SEM-01 | 02↔冻结 01 | **执行通过**：逐项对照无静默业务事实变更——Q-1～8 处置（§9）与 GATE1 裁决一致、OBSP-1～4 全吸收（§9 尾四行）、FR 语义逐条承接、B 拒绝语义受控放宽=缺省逐字一致（只紧不松） |
| TC 与架构证据补充验收 | durable-test-assets | 适配执行：长期 TC 资产以 03 v1（§3.0 修订留痕）+AC↔TC 矩阵承担；manage_test_assets.py 未运行——登记 §8 缺口 |
| E2E 条件验收 | e2e-integration | 适配执行：设计层核对 §6 T3 范围/断言/执行条件（双入口真装配+新增装配用例文件）；ease e2e harness 未接入（A/B 同）——登记 §8 缺口 |
| 内置文档追溯验收 | document-traceability | **执行通过**：稳定 ID（FR/AC/Q/OBS/D/C/TC/OP/R）文内一致；相对链接抽查可达；反向定位成立（新工具名→02 §4.x→B 接缝实码行号） |

## 8. ease 契约缺口（Strict 档登记，不作为驳回依据；附补齐建议与责任工序）

延续 A/B 批缺口账本，无新增类别：

| 契约项 | 缺口 | 补齐建议与责任工序 |
|---|---|---|
| F2-ADR-01 原生 ADR 集合 | 无 `adr/` 目录；C1–C10 决策以 §7 表承担 | AA/编排工序决定是否补原生 ADR（C3/C4/C5 为 ADR 级候选）；当前适配形态满足追溯实质 |
| F2-DELTA-01 原生 Δ 标记 | 无 delta-analysis 工件 | SA/编排工序在增量路径补 delta-analysis |
| F2-MODE-01 骨架/TODO/manifest | 无可编译骨架与 UC/BR TODO 清单工件 | DA 首里程碑（探针+schema+readiness 基座）以提交粒度承担；TA 按 §6 测试文件清单对账 |
| F2-TST-01 独立 API 报告 | 无独立接口报告工件 | AA/TA 补接口清单工件或声明等价物路径（编排工序登记） |
| F2-TRC-01 原生追溯矩阵/图谱 | 无原生矩阵/图谱快照（A/B 批同） | 编排工序统一裁决是否迁移；当前 §1 映射表承担实质 |
| `gate-submission.md`/`admission-flow-2.md` | 布局无该工件（A/B 批同） | 编排工序将本报告 §7 逐 Gate 结论转录或声明等价物；当前以本报告+admission-GATE2.json 承担关口记录实质 |
| ease e2e-integration 接入 / manage_test_assets.py | 未接入/未运行（A/B 批同） | 编排者裁决；流水线以 NFR-6 T3+03 v1 承担实质 |

## 9. 风险复核（02 §8 对照）

R1（凭据跨主体泄漏，HIGH）——scopeRef 单键+守卫校验+引用化凭据+redact 合成命中 0 断言（TC-54 全域集中断言）缓解成立。R2（未授权费用，HIGH）——disabled 三 0+armed-retry 全域+额度两向用例缓解成立。R3（SDK 接缝假设，MED）——GATE1/GATE2 两轮实核已把接缝事实钉住（sampling/elicitation/prompts 零命中、McpTransport/signIn 接缝在位），探针仅复核同名无关性；SSE 协议保真度留受控夹具先行+C3 降级，缓解成立。R4（远端绕过门禁，HIGH）——门禁链在 backend 选择前（B 正交性复用）+argv 组装+authorizedDir realpath+BR-005 计数，缓解成立。R5（OAuth 保管，HIGH）——SDK store 缺省位置+0600/0700 断言+主体绑定+撤销即时失效+日志 0 明文，缓解成立。R6～R10 缓解逐条对照成立；R10（Pi 4 实测缺位）为流程门槛非代码风险，双态登记与 BRD C 行一致。

## 10. 关口证据落盘

- 准入证据：`.eases/003-tools-optional-services/checklists/admission-GATE2.json`（`gate=GATE2`、`slug=003-tools-optional-services`、`track=brd`、`risk_tier=Strict`、`conclusion=PASS`、`failed_items=[]`、`review_rounds_used=0`；head_commit 不记（仅 GATE3）；内嵌对 `docs/specs/003-tools-optional-services` 的 worktree 快照——含本报告写入后指纹）。
- 写入后实跑 verify 结果见最终回复（预期 OK）。
- 本报告为 GATE2 唯一评审产物；未写 04/05，未触碰 01/03/A/B 批冻结工件/BRD/领域骨架/代码；禁止推送。

---

*结论行：`PIPELINE 003-tools-optional-services GATE2 PASS 零驳回；七 FR 设计覆盖与可实施性成立（六类适配器接口/配置/隔离键/降级路径齐备，DA 无需再决策）、D1–D5 可逆采用成立、B 接缝与 SDK 契约（McpTransport 五方法/signInMcpServer/consumeSseStream/WeCom 媒体）逐项实核吻合、55 例 AC×TC 双向无缺口、OP-1/2/3/4/7/8/10 全部架构已处置、TC-23 OBSP-1 探针首里程碑固化、安全边界（readiness 四 0/armed-retry/scopeRef 隔离/BR-002/005/只紧不松）逐格成立`*
