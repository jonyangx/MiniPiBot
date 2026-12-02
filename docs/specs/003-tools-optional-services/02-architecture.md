# 架构设计：选配服务与重型能力（BRD-008 C 批）

> `CHANGE_ID=003-tools-optional-services` · `DOMAIN_ID=001-tools`（复用） · `TRACK=brd` · 风险档 `Strict`（GATE1 终审确认） · 完整路径 · F-AA
>
> 设计基线：冻结需求 `01-requirements.md` SHA-256 `d5af62c7d155f7e921924ed080f7d63ab661a3e7a3ebbe7dbafdd575abcb24f0`（本文写作时实核一致）；代码现状基线 = worktree `feature/003-tools-optional-services` @ `f2790419041c1a3219287f59e6ae16e98dfc4983`（只读抽查，树干净，含 A/B 全部提交）。A/B 批工件（`docs/specs/001-tools-foundation/**`、`002-tools-common-operations/**`）只读衔接，不放松任何既有边界。对齐基线：Hermes `2ec6d6b3`、Pi SDK `1.7.0`（锁定不变）。
>
> [冻结需求](01-requirements.md) · [GATE1 评审](01-requirements-review.md) · [A 批架构](../001-tools-foundation/02-architecture.md) · [B 批架构](../002-tools-common-operations/02-architecture.md) · [BRD-008](../../brd/008-tools-module.md) · [能力对照](../../brd/008-tools-module-inventory.md) · [领域骨架](../../domains/001-tools/README.md)

## 1. 需求引用（FR/AC 编号映射）

以 GATE1 PASS 的冻结需求为合同（FR-1～7 / NFR-1～6 / AC-1～7 / Q-1～8；D1–D5 为 BRD 可逆决策点，本批逐条采用并登记于 §7/§9）。逐条设计落点与验证入口：

| FR / AC | 需求要点 | 设计落点 | 测试入口 |
|---|---|---|---|
| FR-1 / AC-1 | 远端浏览器（导航/DOM/截图/交互/对话框/上传下载）、登录态主体+任务隔离、敏感输入 armed-retry、`browser_vault` 后端保管、BR-005 不回退、未启用零连接零进程 | §4.1 `tools/browser-adapter.ts`、`tools/browser.ts` | TC-C1 组（03 v1 对齐于 GATE2） |
| FR-2 / AC-2 | 桌面适配器（截图/输入/预览/连接状态可停）、Pi 零 GUI 进程、终端标签映射 B 作业、引导类缺省不注入（Q-2） | §4.2 `tools/desktop-adapter.ts` | TC-C2 组 |
| FR-3 / AC-3 | R06 其余：SSE 适配器、OAuth headless 授权入口、资源/提示披露、订阅、sampling 默认拒绝（Q-4 探针）、elicitation、连接管理/服务目录、连接器动态工具（双用户授权区分） | §4.3 `src/chat/mcp-assembly.ts` 扩展 + `tools/connectors.ts` | TC-C3 组 |
| FR-4 / AC-4 | 远端执行后端（ssh 优先；modal/daytona/vercel_sandbox 留接口）、同 `CodingExecutionBackend` 接缝、BR-005、披露/降级枚举扩展 | §4.4 `tools/remote-backend.ts` + `tools/coding-backend.ts` 扩展 | TC-C4 组 |
| FR-5 / AC-5 | 视觉/语音/媒体（provider 抽象）、计费缺省 disabled、额度 schema、企微媒体投递（Buffer 峰值护栏）、执行/投递终态独立、fake provider 验收 | §4.5 `tools/media.ts` + `src/channel/wecom.ts` 扩展 | TC-C5 组 |
| FR-6 / AC-6 | R11 平台扩展：投递回执、反应、跨代理消息、Discord 适配（fake 取证）、Chronos 选配、中继状态、面板周期调度（B Q-4 冻结指针） | §4.6 `src/chat/platform.ts`、`tools/agent-calls.ts` 扩展、`src/chat/task-panel.ts` 扩展 | TC-C6 组 |
| FR-7 / AC-7 | A/B 零回归、矩阵逐格、BR-001 四计数（含凭据加载 0）、清单 C 项签收账本、Pi 4 实测=资源组发布门槛 | §4.7 装配接线 + §6 回归矩阵 + §5.3 签收账本 | TC-C7 组（e2e/assembly） |

NFR 落点汇总：NFR-1 → §4 各适配器挂载门 + §5.3 Pi 4 发布门槛（阻塞对应能力组签收）；NFR-2 → §4 预算表 + OBSP-4 恰达/超限路径；NFR-3 → §4.1/4.3/4.5 凭据零泄漏（`redact` 全覆盖 0 命中）+ 产物体系复用；NFR-4 → 回收（浏览器会话闲置 15min、远端实例 TTL、订阅撤销即停、OAuth 撤销即时失效）；NFR-5 → §5.1 schema fail-closed + B `oauth`/`sse` 拒绝语义**受控放宽只紧不松**；NFR-6 → §6 T2/T3 + 受控实例双轨 + 环境签收账本。

## 2. 现状分析（B 最终实现形态 @ f279041 实核）

| 基线事实（B 已验收） | C 的接缝与增量 |
|---|---|
| `src/chat/mcp-assembly.ts`（570 行）：`readMcpSection`/`parseServerSpec`（**L69-71 显式拒绝 `oauth`/`sse`/codemode——注明「C 批边界（TC-21/22）」**）、`buildLoadedMcpConfig`（exposure 缺省 deferred 覆写、`autoEnableCodemode:false`）、`createMcpGuard`（tool_call/tool_result 守卫 + **armed-retry**）。 | C 在同一文件受控放宽：`parseServerSpec` 的 oauth/sse 拒绝改为**条件接受**（授权入口就绪 / sseAdapter 启用），未配置时拒绝语义逐字保留（NFR-5 只紧不松）；守卫扩展 sampling/elicitation/资源/连接器授权判定点。 |
| B D3 探针定案（`test/agent/mcp-hook-probe.test.ts`）：**事件处理器上下文没有 `executeTool`**——写效果审批走 armed-retry（首次调用 begin+出卡 → /approve 武装 HMAC 绑定 → 模型原样重发 digest 匹配恰放行一次 → tool_result 结算）。 | C 全部新执行面的「批准恰执行 1 次」沿用 armed-retry 同构（浏览器表单提交/上传下载、媒体生成、远端写、连接器写、sampling 授权放行）；`ManagedInvocation` 分段原语（`beginInvocation`/`recordApprovalRequested`/`recordApprovalDecided`/`markDispatched`/`settleInvocation`，tool-invocation.ts L257/314/336/345/401）直接复用。 |
| `session.ts` L246-311：MCP 双工厂连接式挂载（`sdk.createMcpExtension({ loadConfig, startupWaitMs: 10_000 })` + 守卫 `opts.mcp.factory`）；agentDir 已 mkdir（SDK 缺省 mcp.log/mcp-auth.json 落 Bot 自有目录）。 | C 扩展 `createMcpExtension` 选项面：`createTransport`（SSE 适配器注入）、`credentials`（显式凭据存储）、`openUrl`（无浏览器 no-op 覆写）、`updateConfig`（no-op 防散落 mcp.json 写入）——四个选项均为 SDK d.ts 实核在位的公开接缝。 |
| R5 兜底（mcp-assembly 头注）：SDK `mcp_servers_change` 仅覆盖 registerMcpServer 注册的 server；目录 = server 聚合项 + **观察到的工具首次调用时登记**。 | 连接器/资源/订阅的目录条目沿用同款「配置声明 + 诚实标注 + 观察登记」形态；sampling/prompts 无接缝 → 目录如实标注「不支持」（Q-4）。 |
| `tools/coding-backend.ts`：local/docker + `BackendCapabilities`/`BackendDegradation`（四枚举）/`probeBackend`/`backendStatusLine`（/status Backend 行三元组）。 | C 扩展枚举与 probe：新增 ssh 后端与 `ssh_*` 降级原因、`remote_disabled`；`resolveCodingBackend` 选择器扩 ssh 分支；modal/daytona/vercel_sandbox 注册为 `available:false` 诚实披露项（零连接）。 |
| `tools/job-process.ts`：`JobRegistry`（running/succeeded/failed/stopped/timed_out/cancelled；环形缓冲、close、log 分页）。 | FR-2 终端标签语义直接映射（log/close 复用，无新执行面）；桌面适配器只做视图状态。 |
| `src/channel/wecom.ts`：`TransportLike.sendMessage(chatid, body)`（L51，body 为任意 Record——媒体消息体可走同管道）；`pushMarkdown`（L211）。WeCom SDK @1.0.7 主检出实核：`uploadMedia(fileBuffer: Buffer, options)`（client.d.ts L137）、`replyMedia(frame, mediaType, mediaId)`（L148）、`sendMediaMessage(chatid, mediaType, mediaId)`（L162）、`WeComMediaType = file\|image\|voice\|video`（index.d.ts L620）。 | C 接线 `sendMedia`（upload → mediaId → send）+ 峰值内存护栏（stat 先行、超上限拒绝不整读）；`TransportLike.sendMessage` 形状已兼容媒体 body（fake transport 测试注入面不变）。 |
| `src/ops/workflow-runs.ts`：`DeliveryState = pending/sending/delivered/failed/unconfirmed/not_sent/not_applicable` + `attempt` 四态语义（A AC-9）。 | C 抽出共享 `DeliveryReceipt` 记录语义（§4.6），媒体投递/面板到期推送/主动消息回执复用同一状态词汇表与「撤权后 0 投递」复查。 |
| `src/chat/task-panel.ts`：`TaskPanelStore.scheduleDue`（每任务至多 1 个未决到期动作）、`sweepDue`（**先原子写 `firedAt` 再推送**——重复到期 0 重放）、config 键 `panelDueActions`。 | FR-6⑦ 周期调度在同一 store/sweeper 上扩展 `repeat` 维度（once 基线语义不变，逐次 fired 标记不重放）。 |
| `tools/web-search.ts`：`webSearchReadiness(settings)` 就绪门（missing_dependency 原因可定位）+ `chatToolsFor` 的 `webReady()` 实时声明门控。 | C 浏览器/桌面/媒体/远端/连接器/平台的「未启用零声明」全部复用同款 readiness 门模式（OBSP-4 缺省 disabled 三 0 的实现面）。 |
| `src/chat/assembly.ts`：`trustFor`/`chatToolsFor` 单点 + privileged 分支 + `buildChatResource` 内 delegate/panel/managed/mcp 挂载序列；`test/chat/batch-assembly.test.ts` 矩阵逐格断言形态。 | C 在 chatToolsFor privileged 分支追加组就绪门控（browser/desktop/media/platform/connectors），batch-assembly 矩阵扩格。 |
| 运行时依赖仅 `@wecom/aibot-node-sdk`（package.json 实核）；SDK 1.7.0 `dist/extensions/mcp/`：**sampling/elicitation/prompts 零命中**（GATE1 OBSP-1 实核一致，本文复核）；`resources.d.ts` 资源工具三件（`list_mcp_resources`/`list_mcp_resource_templates`/`read_mcp_resource`，带 `server` 参数覆盖全部已连 server）；`oauth.d.ts`：`signInMcpServer({serverUrl, store, settings, challenge?, prompt, signal?})` + `McpSignInPrompt {showAuthorizationUrl, promptForRedirectUrl}` +「连接自身绝不启动浏览器流，401 后用存储 refresh token，不可用即失败」；`runtime.d.ts`：`McpTransportFactory = (entry, cwd, authProvider) => McpTransport`、`ServerState` 含 `needs-auth`、`McpServerConnection.challenge`；`pi-mcp` `transports/transport.d.ts`：`McpTransport {start/send/close/onMessage/onError/onClose}`（接口小而稳）；`transports/streamable-http.d.ts` 导出 `consumeSseStream`（SSE 解析原语已存在）。 | FR-3 三条关键可行性判定：①SSE 兼容适配器 = 实现 `McpTransport` 接口的 `SseLegacyTransport`（GET /sse 事件流 + POST 消息端点；`consumeSseStream` 可复用）经 `createTransport` 注入——**不动 SDK 内部**；②headless OAuth = 宿主实现 `McpSignInPrompt`（授权 URL 经终端/企微卡投递给发起主体 + 粘贴 redirect URL 续办）+ `openUrl` no-op 覆写；③sampling/prompts/elicitation 无 SDK 接缝 → 守卫 block + 目录诚实标注（Q-4 fail-closed 默认即终态形态，探针仅复核）。 |
| 环境事实（沿 01 §1/§4 登记）：本机 docker daemon 不可用、macOS 无桌面、真实浏览器/外部账户/企微真实 Bot/桌面测试机/Pi 4 待环境；C worktree 无 node_modules（OBSP-2：编排者随 DA/TA 派发携带 `npm ci` 前置——流程备忘，非设计项）。 | 全部适配器按「接口 + 注入 runner/受控夹具可测 + 真实服务待环境签收」双轨形态设计（B 模式延续）；本架构不依赖任何未接环境。 |

## 3. 方案总览

C 不引入新的常驻进程、常驻依赖或新 ModelRuntime；全部六类能力以**适配器**形态接入 A/B 受管管道——「Pi 侧零浏览器/GUI 进程、未启用零连接零凭据加载」是装配门硬约束（BR-001）：

```mermaid
flowchart LR
  subgraph 入口
    DM[管理员单聊] ; T[终端操作员]
  end
  subgraph 受管装配层
    ASM["chatToolsFor 单点 + readiness 门"]
    CAT[ToolCatalog 四态+曝光]
    GUARD["mcp-assembly 守卫扩展（armed-retry）"]
  end
  subgraph C 新增适配器（全部远端/云承载）
    BA["browser-adapter（CDP/WS 端点）"]
    DA["desktop-adapter（外部服务）"]
    SSE["SseLegacyTransport（McpTransport 注入）"]
    OAUTH["OAuth 授权入口（signInMcpServer+Prompt）"]
    CONN["connectors（MCP 命名空间+主体授权层）"]
    SSH["remote-backend（ssh / 接口注册）"]
    MED["media provider（fake 先行）"]
    PLAT["platform（react/message_agent/discord/chronos）"]
  end
  subgraph 既有管道（A/B 复用）
    INV["ManagedInvocation begin/settle"]
    AUD[tool-audit 三审计门]
    APV[ApprovalGate managed 卡]
    RES[tool-results 产物]
    BRK[TurnToolBreaker]
    JOB[JobRegistry（B 作业）]
    WECOM["wecom 通道（markdown/text/媒体 body）"]
    PANEL[TaskPanelStore]
  end
  DM --> ASM ; T --> ASM
  ASM --> CAT
  BA --> INV ; DA --> INV ; SSH --> INV ; MED --> INV ; PLAT --> INV ; CONN --> GUARD
  SSE --> GUARD ; OAUTH --> GUARD
  INV --> AUD --> APV --> RES
  INV --> BRK
  MED --> WECOM
  PLAT --> WECOM
  DA --> JOB
  PANEL --> WECOM
```

要点：

1. **挂载门即 BR-001**：每类能力一个 readiness 门（配置启用 + 依赖就绪），缺省 disabled → 工具不声明（catalog `missing_dependency`）、守卫不挂载、适配器零连接、凭据零加载——`webSearchReadiness` 模式全域复用。
2. **收口不变**：新执行面全部经 `ManagedInvocation` 分段原语 + armed-retry；浏览器/桌面/媒体/远端/连接器/平台动作的 `ActionPlan` 记 `backend`/`accountRef`/`target`，审计三门前置于副作用。
3. **主体隔离单键**：浏览器会话/桌面会话/连接器账户授权/媒体产物的隔离键统一为 `scopeRefOf(stateDir, [botId, subject, entry, chatKey, taskId])`——跨主体访问在守卫处 0 数据。
4. **fail-closed 不回退**：浏览器后端失败不落 `fetch_url`、远端失败不落 local/Docker、chronos 失败不落本地调度、云 provider 失败不落另一家（BR-005 全域适配）。
5. **凭据零明文**：`browser_vault` 值、OAuth token、远端凭据、连接器凭据只存引用与后端保管件；`redact` 全覆盖（合成凭据在日志/审计/回执/产物命中数 0 是验收断言面）。

## 4. 模块与接口设计

### 4.1 浏览器适配器（FR-1）

新增 `tools/browser-adapter.ts`（传输/会话接口）与 `tools/browser.ts`（工具面）；config 新段 `browser`。

```ts
// tools/browser-adapter.ts —— 远端承载（CDP/WebSocket 端点；Pi 侧零浏览器进程）
export interface BrowserAdapter {
  readonly kind: string;                        // "cdp-ws" | 云服务适配（逐家签收时扩展）
  openSession(profileRef: string): Promise<BrowserSession>;   // profileRef=隔离键派生
  probe(): Promise<{ available: boolean; reason?: string }>;  // 只读探活（诊断）
}
export interface BrowserSession {
  navigate(url: string): Promise<PageRef>;
  readDom(): Promise<string>;                   // 经 redact
  screenshot(): Promise<{ bytes: Buffer; format: "png" | "jpeg" }>;
  click/select/type(scrollTarget: string, text?: string): Promise<void>;
  submitForm(): Promise<void>;                  // 敏感：armed-retry 审批后执行
  uploadFile(fileName: string, artifactId: string): Promise<void>;   // 敏感
  downloadFile(url: string): Promise<{ artifactId: string }>;        // 敏感
  handleDialog(action: "accept" | "dismiss", text?: string): Promise<void>;
  close(): Promise<void>;
}
```

- **配置（缺省零面）**：`browser: { enabled: false(BOOL), endpoint(str, http(s)/ws(s)，`${ENV}` 插值，含凭据必须走 env 引用), tokenEnv?(str), maxSessions(INT 1..4 缺省 1), sessionTimeoutMs(INT 60_000..1_800_000 缺省 600_000), idleTtlMs(INT 60_000..3_600_000 缺省 900_000), allowOrigins(STR_ARRAY，目标授权清单，缺省空=拒绝全部外发导航) }`。`enabled=false` 或 endpoint 缺失 → readiness 门不就绪 → `browser`/`browser_vault` **不声明**、守卫不挂载、零连接零进程（OBSP-4 同款三 0：声明 0/调用 0/连接 0）。
- **工具面（两个工具，op 联合）**：`browser`（`navigate|read_dom|screenshot|click|type|handle_dialog|status|close`）与 `browser_vault`（`list|get_ref|put_ref|delete_ref`——凭据**按引用**存取，宿主只见不透明 ref，敏感值由后端保管、不落盘明文、不进任何宿主输出）。`submit`/`upload`/`download` 是 `browser` 工具内的**敏感动作**：armed-retry（begin → managed 卡 → /approve 武装 → 原样重发恰放行一次）——与 B MCP 写操作同构，复用 `requestManagedApproval` 接线。
- **隔离与回收（NFR-3/4，AC-1）**：`profileRef = digestOf(stateDir, [scopeRef 五元组, browser 命名空间])`——登录态/会话配置按主体+任务隔离；跨主体访问他者 profileRef 在守卫处返回统一安全回执（0 数据，不泄漏 URL/标题摘要）。会话闲置超 `idleTtlMs` → 适配器 close + 旧引用失效（下次调用要求重新 openSession）；会话时长超 `sessionTimeoutMs` → 强制回收；并发超 `maxSessions` → busy 回执。60s sweeper 挂 idle 回收（同 B docker sweep 模式）。
- **BR-005**：`probe()` 失败/连接断开 → 该后端明确失败回执（`backend: "browser:<kind>"`），**不回退** `fetch_url`/`web_extract`（B 网页能力保持独立，回归不变）。
- **目标校验**：`navigate`/`downloadFile` 的 URL 先过 `allowOrigins`（锚定 host 匹配）+ `MINIPIBOT_SENSITIVE_PATTERNS` 子串 + 私网地址拒绝（复用 `fetch-url.ts` 的 `isPublicIp` 判定原语）；重定向跟踪 ≤5 跳且逐跳复查（同 fetch_url 边界）；`allowOrigins` 未配置时 navigate 一律拒绝（fail-closed：浏览器不是通用网页读取面——那是 `web_search`/`fetch_url` 的职责）。

### 4.2 桌面适配器（FR-2）

新增 `tools/desktop-adapter.ts`；config 新段 `desktop`。**Pi 侧零 GUI 进程是进程计数断言面**（适配器服务运行在授权测试机/远端，Pi 只持有客户端连接）。

```ts
export interface DesktopAdapter {
  probe(): Promise<{ available: boolean; reason?: string }>;
  connect(profileRef: string): Promise<DesktopSession>;       // 隔离键同 §4.1
  status(): Promise<{ connected: boolean; sessionId?: string }>;
}
export interface DesktopSession {
  listAuthorizedWindows(): Promise<Array<{ windowId: string; title: string }>>;   // 运营者授权清单
  screenshot(windowId: string): Promise<{ bytes: Buffer }>;
  input(windowId: string, action: "click" | "type" | "key" | "scroll", payload: unknown): Promise<void>;
  openPreview(target: string): Promise<{ previewId: string }>;
  closePreview(previewId: string): Promise<void>;
  dispose(): Promise<void>;                                    // 用户可停止会话
}
```

- **配置**：`desktop: { enabled: false(BOOL), endpoint(str, `${ENV}` 插值), tokenEnv?(str), sessionTimeoutMs(INT 缺省 600_000) }`。缺省 disabled → 零连接零进程；**引导类语义（gui_tour/show_tip/set_theme/setup_beat）宿主不声明不实现**（Q-2：适配器能力，无桌面场景零空转——目录不产生这些条目）。
- **工具面**：`desktop` 工具（op 联合：`status|screenshot|input|preview_open|preview_close|dispose`）。输入类动作 effect=write（armed-retry）；screenshot/preview 为 read 但产物经 `ToolResultStore` 按所有者隔离（跨主体 0 数据）。
- **终端标签映射（AC-2 锚点）**：`read_terminal`/`close_terminal` 等价语义**不新增工具**——B `process_manage` 的 `log`（缓冲输出分页）/`close` 已承载「隐藏/关闭视图后作业继续运行」；桌面适配器只维护「视图可见性」状态字段。TC 用例直接复用 B 作业回归锚。
- **失焦/断连/授权到期**：适配器连接状态变更（探测失败/超时）→ 会话标记 `detached` → 下一次任何输入返回明确拒绝回执（0 副作用）；`/status` 展示连接状态；`dispose` 用户主动停止。
- **授权窗口**：`listAuthorizedWindows` 由运营者配置清单驱动（`desktop.allowedWindows` STR_ARRAY，标题模式），未列窗口的操作拒绝——fail-closed。

### 4.3 R06 其余形态（FR-3，`src/chat/mcp-assembly.ts` 受控扩展 + `tools/connectors.ts`）

#### ① 旧 SSE 传输——兼容适配器

- `parseServerSpec` 的 `type:"sse"` 拒绝改为**条件接受**：仅当 `mcp.sseAdapter=true`(BOOL，缺省 false) 时接受 sse server；否则保留 B 拒绝语义（逐字），错误文案区分「sseAdapter 未启用」。
- 新增 `tools/mcp-sse-transport.ts`：`createSseLegacyTransport(entry): McpTransport`——实现 pi-mcp `McpTransport` 五方法接口（实核：`start/send/close/onMessage/onError/onClose`）：`start()` = GET `{url}/sse`（`consumeSseStream` 复用）捕获 `endpoint` 事件取得 POST 端点；`send()` = JSON-RPC 消息 POST 到端点；服务端响应经 SSE 事件回流 `emitMessage`。字节上限/超时沿用 streamable-http 同款参数面。经 `createMcpExtension` 的 `createTransport` 选项注入（session.ts 扩展点，§2）。
- 适配器无法承接的形态（如需要 OAuth 的 SSE server 在授权入口未就绪时、非 JSON-RPC over SSE 的变体）→ server 记入 `errors`、0 连接、目录 `init_failed` + 原因（不静默）。
- **风险前置**：SSE 协议细节（endpoint 事件、消息-请求关联、重连语义）以受控 SSE 夹具（测试内嵌旧协议 server）钉住；若夹具阶段发现 pi-mcp 客户端与旧协议不兼容，走 §7 C3 降级路径（sseAdapter 保持 false、目录诚实标注「不支持」）——**不阻塞批内其余交付**。

#### ② OAuth（HTTP server）

- `parseServerSpec` 的 `oauth` 拒绝改为**条件接受**：仅当 `mcp.oauthEntry=true`(BOOL，缺省 false——授权入口已配置) 时接受含 `oauth` 键的 server；未启用时保留 B 拒绝语义（NFR-5 只紧不松：默认拒绝面不扩大）。
- **授权入口（Q-3/D5）**：`signInMcpServer` + 宿主实现 `McpSignInPrompt`——`showAuthorizationUrl(url)`：终端形态直接回显 URL；企微形态经 managed 审批卡投递授权确认给发起主体（**授权 URL 绑定主体**：卡内嵌 scopeRef 摘要，他人确认时宿主校验不匹配即拒绝——§5 边界）；`promptForRedirectUrl(signal)`：等待发起主体在原会话粘贴 redirect URL（宿主命令 `mcpauth continue <server> <url>` / 会话内 `/mcp continue`），loopback callback 到达则先行完成。`openUrl` 传 no-op（**绝不**打开平台浏览器——headless）；超时/取消沿 `signal`（审批 TTL 5min 同源）。
- **凭据存储**：显式传 `credentials: new McpOAuthCredentialStore(...)`（缺省后端文件即 `<stateDir>/.pi/mcp-auth.json`——Bot 自有 agentDir，B 已 mkdir；宿主补 0600 mode 断言 + 目录 0700）；`logPath` 显式指向 `<stateDir>/logs/mcp.log`（轮转面内）；`updateConfig` 传 no-op（**防 SDK 缺省写散落 mcp.json**——配置单源不变）。
- **撤销即时失效（BR-002）**：宿主命令 `mcpauth revoke <server>`（终端）或审批卡撤销 → `store.remove(name, serverUrl)` + 目录条目即标 `disabled`（守卫热读）→ 旧 schema 下一次调用 0 后端执行。连接自身不启动浏览器流（SDK 语义），401 无凭据 → `needs-auth` → 明确失败回执。

#### ③ 资源与提示

- **资源**：SDK 资源工具三件带 `server` 参数覆盖全部已连 server——守卫工厂在 `tool_call` 钩子对这三个工具名**同样拦截**：校验 `server` 参数 ∈ 当前启用且 `exposure != "hidden"` 且（连接器 server 时）主体持有授权（§④）的 server 集合；越权 server 参数 → block 0 执行。资源工具纳入 `narrowAfterCreate` 活动集过滤（无任何授权 server 有资源时从声明集移除）。资源读取 effect=read（免审、全量审计），二进制资源落临时文件的产物面经 `ToolResultStore`（所有者隔离）。
- **提示（prompts）**：SDK 1.7.0 无 prompts 接缝（d.ts/mcp.md 零命中，GATE1 OBSP-1 同源实核）——与 sampling 同入 Q-4 探针里程碑；探针确认无接缝 → 目录诚实标注「SDK 无接缝，不支持」（server 聚合项 reason），守卫对 prompts 类调用 block + 明确回执。**不臆断平台行为、不静默失败。**

#### ④ 事件订阅

- 新增 `tools/mcp-subscriptions.ts`（或并入 connectors 模块）：`SubscriptionRegistry`（`<stateDir>/mcp/subscriptions.json`，`writeJsonDurable`，每主体 ≤10 条）。**条件词汇表限定为 SDK 可观察事件**（fail-closed，不臆断）：`tools_changed`（工具清单变更——SDK `onTools`/list_changed 通知）与 `server_state`（连接状态变更）。其余事件类型注册即拒（`unsupported_event_type`，目录标注）。
- 订阅记录 `{id, ownerScope, server, condition, delivery: "owner_chat", createdAt, revokedAt?}`；触发源 = mcp-assembly 守卫在 `mcp_servers_change`/连接状态变化处回调 registry → `pushMarkdown` 原单聊（经 `DeliveryReceipt` 记录回执）+ `router.note` 回注。**撤销后停止新执行与投递**：`revokedAt` 原子写先于投递复查（BR-002）；服务端断连期间触发按失败回执结算、不静默丢弃（§5）。

#### ⑤ sampling 与 elicitation（Q-4 探针）

- **默认拒绝**：守卫对 MCP server→client 的 sampling/elicitation 请求场景——SDK 无接缝时表现为：server 端发起的 sampling 请求无法到达宿主（无回调面）→ 表现为调用失败/超时；守卫在 server 聚合目录项诚实标注 `sampling: "unsupported"`。配置 `mcp.servers.<n>.sampling: true`（运营者显式授权）在**探针确认 SDK 接缝存在前不改变任何行为**（放行路径留接缝确认后实现；配置键先落 schema，实现面标记 probe-gated）。
- 若探针发现接缝（低预期）：放行路径 = 逐 server 授权 + **计入当前任务预算**（sampling 触发的模型调用经 `ModelWorkBudget` 同一账本 + 守卫 begin/settle 全链审计）；elicitation 补充输入经审批/澄清路径回原会话（`TaskInteractionStore` 复用）。
- **OBSP-1 探针范围**：DA 首里程碑实核 `ToolDefinition.constrainedSampling`（types.d.ts:492，工具声明级 provider 采样提示）与 `Model.samplingParams`（:1552，模型参数）与 MCP server→client sampling **同名无关**并留探针记录，防错误接线。

#### ⑥⑦ 连接管理、服务目录与连接器（`tools/connectors.ts`）

- **服务目录 = 运营者显式清单**（BR-001/Q-6：宿主不内置 66 项 manifest 常驻数据）：`connectors.servers: Record<name, { url|command, headers?, auth: "oauth"|"header", grantPolicy: "operator"|"user" }>`——每个连接器就是一个 MCP server（复用 §4.3 全部传输/守卫/审计形态），**命名约定 `connectors_<name>`**（SDK 工具名自动成为 `mcp__connectors_<name>__<tool>`；与清单 `connectors__<connector>__<tool>` 的等价性在 §7 C5 记录——语义等价、命名空间归一）。
- **主体授权层（AC-3 双用户判据）**：`<stateDir>/connectors/<name>/grants.json`：`{ subject: { accountRef, grantedAt, grantedVia: "terminal"|"approval", revokedAt? } }`——`grantPolicy:"user"` 时主体经 `connectors` 工具 `connect` op 发起授权（OAuth 入口同 §②，绑定发起主体）；`"operator"` 时运营者配置直接授权名单。守卫 qualification 对 `connectors_*` server 追加判定：**当前 scope.subject 必须持有未撤销 grant**——用户 A 撤销 → 其旧 schema 下一次调用 0 执行；用户 B 不受影响（守卫按 subjectRef 判定，连接共享、授权分账）。`accountRef` 写入 `ActionPlan.accountRef`（A 已有字段）随审计与审批绑定——换账户/换目标重放出卡。
- **工具面**：`connectors` 工具（op 联合：`list_catalog|list_connections|connect|set_account|revoke|status`——`manage_connections`/`manage_catalog` 等价）；动态工具派发 = 连接器 server 的常规 MCP 工具经守卫（效果判定 `toolEffects`，缺省 write fail-closed；工具搜索可达——目录观察登记 + deferredNames 扩展沿 B）。
- **验收取证形态**：受控连接器夹具（测试 MCP server 模拟账户隔离：按 accountRef 返回账户作用域数据）完成「读操作真实回执 ≥1、显式确认写审批后真实回执 ≥1」；真实服务逐服务逐动作登记待环境（AC-3/环境账本）。

### 4.4 远端执行后端（FR-4）

新增 `tools/remote-backend.ts`；`tools/coding-backend.ts` 扩展选择器与披露；config 新段 `remote` + `codingBackend` 枚举扩 `"ssh"`。

```ts
// 与 CodingExecutionBackend 同接缝（B docker 同构：门禁链在前、后端只接管执行段）
export function createSshRemoteBackend(opts: {
  host: string; port?: number; user: string;
  identityFileEnv?: string;          // 私钥路径经 ${ENV} 引用（不落盘明文）
  authorizedDir: string;             // 远端授权根目录（realpath 校验，路径越界拒绝）
  connectTimeoutMs?: number;         // 缺省 10_000（NFR-2）
  idleTtlMs?: number;                // 连接复用池闲置回收，缺省 900_000
  runner?: (argv: string[], opts: { timeoutMs: number; signal?: AbortSignal; onData?: (b: Buffer) => void; stdin?: string }) => Promise<{ code: number | null; stdout: string; stderr: string }>;  // 测试注入
}): CodingExecutionBackend & { name: "ssh" } & { transport(): RemoteWorkspaceTransport };

export interface RemoteWorkspaceTransport {
  exec(command: string, opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<{ code: number | null; stdout: string; stderr: string }>;
  readFile(remotePath: string): Promise<Buffer>;     // ssh cat（≤2MiB 沿 B 文件上限）
  writeFile(remotePath: string, content: Buffer): Promise<void>;   // ssh stdin tee（0600 语义远端 umask）
  list(remotePath: string): Promise<Array<{ name: string; type: "file" | "dir"; size: number }>>;
  stat(remotePath: string): Promise<{ size: number; mtime: number } | undefined>;
}
```

- **门禁链不变**：命令经 `runCodingCommand` 全链（敏感/硬拒/只读免审/reviewer/armed-retry 审批）后进 `backend.run`——远端不改变任何批准语义（B docker 同款正交性）。命令在远端的执行形态 = `ssh <host> "cd <authorizedDir> && <command>"`（argv 组装、不经本地 shell 解释；远端 shell 元字符按编码命令语义放行——与 B 编码 bash 同信任模型，门禁在前）。
- **文件工具路由（AC-4 契约）**：`pi-coding.ts` 的 SDK 工具 `operations` 注入点扩展——任务后端为远端时，`read/write/edit/ls/find/grep` 的文件操作经 `RemoteWorkspaceTransport` 路由（readFile/writeFile/list/stat/exec 覆盖），路径边界 = `authorizedDir` realpath 包含检查（复用 `checkedPath` 语义，远端化）；本地与远端形态的工具面/分页/审计完全一致（同契约行为等价）。
- **任务下发**：`delegate_task` spawn 增可选 `backend` 参数（∈ 运营者已配置后端集合 `local|docker|ssh`，缺省 = `codingBackend`）；`remote.authorizedDir` 随任务注入（委派提示标注远端根），子会话无权改选（宿主注入，模型不可指定任意 host）。工作单阶段同语义。
- **BR-005/回收（NFR-4）**：连接建立 > `connectTimeoutMs` 或执行中断连 → **该后端明确失败**，local/Docker 0 次回退执行；ssh 连接复用池（ControlMaster 或连接级复用按平台能力，接口注入 runner 便于测）闲置超 `idleTtlMs` 回收；取消传播 = abort → 终止本地 ssh 客户端进程组（`runProcess` 内核）+ 远端命令按 `timeoutMs` 由远端 shell 超时兜底（`timeout <n> bash -c` 包装——钉在 argv 构造单测）。
- **凭据零明文（NFR-3）**：`identityFileEnv`/密码类配置只存 env 名引用；私钥文件不复制、不读入内存（ssh 进程自行读取）；`redact` 对 ssh 命令行/输出中意外出现的凭据路径与 token 形态做合成命中断言。
- **披露扩展**：`BackendDegradation` 增 `{ code: "ssh_binary_missing" | "ssh_unreachable" | "remote_disabled" | "remote_provider_unavailable" }`；`probeBackend` 扩 ssh 分支（`ssh -o BatchMode=yes ... true` 探活 ≤3s，只读）；`backendStatusLine` 列「可用后端/生效/降级原因」三元组扩展。**modal/daytona/vercel_sandbox**：`RemoteBackendFactory` 注册表登记接口 + `available:false` + 原因「接口已登记，provider 适配待逐家签收（D3/Q-7）」——零连接零调用，目录诚实披露。

### 4.5 视觉、语音与媒体（FR-5）

新增 `tools/media.ts`（provider 抽象 + 工具 + 额度）与 `src/ops/delivery-receipt.ts`（§4.6 共享）；`src/channel/wecom.ts` 增 `sendMedia`；config 新段 `media`。

```ts
export interface MediaProvider {
  readonly id: string;                          // "fake" | 云 provider 逐家签收（D4）
  readonly capabilities: Array<"analyze_image" | "analyze_video" | "transcribe" | "tts" | "generate_image" | "generate_video">;
  estimatedCostUsd(action: MediaAction): number;   // 费用预估提示（额度判定输入）
  run(action: MediaAction, opts: { signal: AbortSignal; timeoutMs: number }): Promise<MediaOutcome>;
}
```

- **计费缺省关闭（NFR-2/Q-5/OBSP-4）**：`media: { enabled: false(BOOL), provider("fake"|"openai"|"fal"|"xai"|…enum，缺省 "fake"——仅测试装配注册), apiKeyEnv?, timeoutMs(INT 缺省 600_000), maxConcurrentPerProvider(INT 1..4 缺省 1), maxCostPerActionUsd(NUM 0..100 缺省 1), maxActionsPerDay(INT 1..1000 缺省 50), maxUploadBytes(INT 1MiB..100MiB 缺省 10MiB), voiceTranscribe(BOOL 缺省 false) }`。`enabled=false` → media 工具不声明 + provider 零调用 + 零连接（readiness 门三 0——OBSP-4 落点）。
- **额度执行**：每次动作先查 `<stateDir>/media/usage-<YYYY-MM-DD>.json`（当日计数，原子累加）与 `estimatedCostUsd ≤ maxCostPerActionUsd`——超限**拒绝并回执**（reasonCode `quota_exceeded`/`cost_cap_exceeded`），**不静默降级其他 provider**（BR-004/AC-5）；并发信号量 per provider（第 2 个并发得 busy 回执）。
- **工具面**：`media` 工具（op 联合：`analyze_image|analyze_video|transcribe|speak|generate_image|generate_video|task_status|deliver`）。生成类 op effect=write（armed-retry 审批——不可逆费用动作，UC-002 扩展）；输入媒体来源 = 授权产物 artifactId 或工作区路径（附件下载边界复用，不新增网络抓取面）。
- **产物**：生成结果落 `ToolResultStore`（`formatVersion` 扩媒体 mime 标注；TTL 3 天/64MiB 总额/所有者绑定不变）；`task_status` 查询任务元数据保留 24h（沿 B 作业口径，内存 registry）。
- **企微投递（AC-5/UC-004）**：`deliver` op——产物文件 stat 先行，`size > maxUploadBytes` → 拒绝（**不整读超大文件**，峰值内存有界）；`uploadMedia(Buffer)` → `mediaId` → `sendMediaMessage(chatid, mediaType, mediaId)`（`mediaType` 由产物 mime 映射 file/image/voice/video）；目标 = 原单聊（`WECOM_NOTIFY_CHATID`/发起 chatid，宿主授权映射——模型不可指定任意 chatid）。**投递回执独立记录**：`DeliveryReceipt` 账本 `<stateDir>/media/deliveries.json`（最近 50 条；`{id, artifactId, targetRef, state: DeliveryState, attempt}`）——`delivered`/`failed`/`unconfirmed` 与执行终态并列可查（执行成功 ≠ 投递成功）；**重投**：仅 `failed|not_sent`（授权有效）且每次授权恰重投 1 次（armed 语义，重复确认增量 0）。
- **语音转写入站**：`media.voiceTranscribe=true` 且 provider 具备 `transcribe` 时，附件流程对 voice 类型媒体接转写 provider（文本进既有附件分析管线）；缺省 false → 语音附件行为与 B 不变。
- **实时语音/唤醒/麦克风**：不在 C 实现（选配客户端能力）——宿主零采集进程为常量；目录不产生相关条目（BR-001）。
- fake provider 完成参数校验/预算/取消/产物隔离验收；真实 provider 按账户逐家签收（待环境）。

### 4.6 R11 平台扩展（FR-6）

新增 `src/chat/platform.ts`（react/message_agent/discord/chronos 装配单点）+ `src/ops/delivery-receipt.ts`（共享回执记录）；`src/chat/task-panel.ts` 扩周期；config 新段 `platform`、`schedule`。

1. **投递回执共享件 `DeliveryReceipt`**：`recordDelivery(ledger, {kind, targetRef, authorizationRef}) → sendKey` + `settleDelivery(sendKey, state)`——复用 `DeliveryState`/`attempt` 词汇与「pending→sending（单次发送机会）→终态」CAS 纪律（A §4.8 同构，简化为无重试的单次投递记录）；消费方：媒体投递（§4.5）、面板到期推送、主动消息、订阅投递。目标撤权复查在 `sending` 前置（guard 回调）——撤权 → `not_sent` + reason。
2. **反应（react_to_message 等价）**：`platform.wecom.reactionSupported: false`(BOOL，缺省 false——真实渠道能力签收后才可置 true) → 工具**不声明**；代码面 = `react_to_message` 工具 + 通道适配 seam（`ChannelReaction` 接口 + fake transport 实现）——宿主侧语义（授权消息校验、目标绑定、审计、终态）经 fake 全链取证（AC-6/D2 形态）；置 true 前真实通道 0 调用。**默认关闭不违反「渠道支持度以真实通道签收」**——未签收能力不暴露。
3. **跨代理消息 `message_agent`**（agents 组，privileged 注入）：目标 ∈ `a2aAgents` 配置（名单外拒绝——A2A 名单边界复用，不突破）；op 联合 `send|wait|cancel|status`；`send` = 经 `a2a_call` 同一 transport 与 skill 名单约束发出（消息 payload 标注 skill ∈ `MINIPIBOT_A2A_SKILLS`），绑定发送方/目标/任务（`ActionPlan.target=agent name`、`taskId` 随 scope）；`wait` 有界（`platform.messageAgentTimeoutMs` INT 5_000..600_000 缺省 60_000，超时回执可续查）；回信 = 同步回执或经任务面板 note 回注；`cancel` 终止等待（终态唯一）。**不新建执行面**：传输复用 `agent-calls.ts` 的 A2A HTTP 客户端，管道走 `ManagedInvocation`。
4. **Discord 适配（D2 独立签收）**：`src/chat/platform.ts` 内 `DiscordAdapter` seam（fetch_messages/search_members/create_thread + discord_admin 12 动作按配置 allowlist 枚举校验）+ fake 实现；`platform.discord.enabled: false`（缺省）→ 零连接、`discord`/`discord_admin` 工具不声明；启用时经受管管道（审计/审批/熔断全链），宿主侧路由/授权矩阵/审计以受控 fake 取证；真实账户动作逐项待环境签收。
5. **Chronos 远端调度提供方（Q-8/⑤）**：`schedule.provider: "local"(缺省)|"chronos"` + `schedule.chronos: { endpoint, tokenEnv?, pollIntervalMs? }`；`CronProvider` 接口（`register(schedule)→remoteId`、`cancel(remoteId)`、`poll/trigger 回调`）+ fake 实现（受控触发）；**逐工作流 opt-in**：工作流修订增 `provider` 字段（新建/修改时显式选择，审批确认沿用 A 修订流）；`provider:"chronos"` 的工作流到期由 provider 回调/轮询触发，**provider 不可达 → 该 run 以 provider 失败结算（`backend_unavailable`），不回退本地执行**（BR-005）；既有 local 调度与 A AC-8/9 语义逐字不变（回归锚点）。
6. **中继状态**：目标解析 = 仅宿主授权映射（chatid 白名单/原单聊，模型不可指定任意目标——沿 A 工作流 target 语义）；投递状态记录 = `DeliveryReceipt` 账本（§1）。
7. **面板周期调度（B Q-4 冻结指针，Q-8 纳入 C）**：`TaskPanelStore.scheduleDue` 扩展 `repeat?: "once"|"daily"|"weekly"`（缺省 once——**基线语义逐字不变**）；持久字段 `{dueAt, action, repeat?, lastFiredAt?, nextDueAt?}`；`sweepDue` 触发时：once 走既有 `firedAt` 路径；repeat 实例**先原子写 `lastFiredAt`+推进 `nextDueAt` 再推送**（逐次实例不重放——推送失败不回滚推进，补推由日志排查，沿 B 先写后推纪律）；同一所有权/授权模型（ownerScope 绑定 + 推送原单聊）；撤销（任务 cancel）→ 周期停止。

### 4.7 装配接线与入口矩阵（FR-7）

`src/chat/assembly.ts`（chatToolsFor privileged 分支 + buildChatResource 挂载序列）：

| 入口（C 授权矩阵逐格） | C 注入 |
|---|---|
| 管理员单聊 | `browser`/`browser_vault`（browser 组，readiness 门）∪ `desktop`（按桌面服务授权）∪ `connectors` + MCP 高级形态（oauth/sse/资源/订阅按配置）∪ `media`（enabled 门）∪ `message_agent`/`react_to_message`（能力门）/`discord`*（enabled 门）；浏览器/远端经委派继承后端；媒体企微投递可用 |
| 终端操作员 | 同管理员（无人审通道时需审动作 armed-retry 拒绝——沿 A 语义；OAuth 授权入口终端形态天然可用） |
| 普通单聊/群聊 | 全部 0（矩阵逐格） |
| 编码子会话/工作单 | 缺省 0（父任务显式授权机制同 B web 组口径——`parentGrantedGroups` 预留，C 默认不传）；后端继承任务（远端时经委派承载） |
| 本机定时/企微工作流 | 工具面不变；到期产物投递按已授权任务（DeliveryReceipt 回执）；chronos 逐工作流 opt-in |
| 入站 A2A/内部分析 | 0 |

接线纪律：全部经 `chatToolsFor` 单点 + `registerCatalogEntries`/catalog `check()` 就绪性；`buildChatResource` 挂载顺序 = 既有 managed → delegate → panel → mcp，C 在各段按 readiness 条件追加；`batch-assembly.test.ts` 矩阵扩格（每新工具 × 每入口声明断言）。

## 5. 数据模型与迁移

### 5.1 config.json 新段（`OPERATOR_SCHEMA` 扩展；fail-closed）

| 段 | 键（校验器） | 缺省 | 热生效 |
|---|---|---|---|
| `browser` | `enabled`(BOOL)、`endpoint`(http/ws url)、`tokenEnv`、`maxSessions`(1..4)、`sessionTimeoutMs`(60s..30min)、`idleTtlMs`(1min..1h)、`allowOrigins`(STR_ARRAY) | enabled=false | enable/endpoint 热读（retire 重建换守卫）；配额键热 |
| `desktop` | `enabled`(BOOL)、`endpoint`、`tokenEnv`、`sessionTimeoutMs`、`allowedWindows`(STR_ARRAY) | enabled=false | 同上 |
| `mcp`（扩展键） | `sseAdapter`(BOOL)、`oauthEntry`(BOOL)、`servers.<n>.sampling`(BOOL)、`servers.<n>.type`("sse" 条件接受) | false / false / false | 结构变更经 retire 重建（B OBSP-6 定案口径）；sampling/sse/oauth 键随 server 结构同 retire |
| `connectors` | `servers`(对象：url/command+headers+auth+grantPolicy) | 空 | 结构变更 retire；grants 文件即时生效 |
| `remote` | `host`、`port`(INT 1..65535)、`user`、`identityFileEnv`、`authorizedDir`(str)、`connectTimeoutMs`(INT 3000..30000)、`idleTtlMs` | 无（remote_disabled） | 结构变更 retire；`codingBackend:"ssh"` 枚举扩展（schema fail-closed） |
| `media` | `enabled`(BOOL)、`provider`(enum)、`apiKeyEnv`、`timeoutMs`(60s..1800s)、`maxConcurrentPerProvider`(1..4)、`maxCostPerActionUsd`(0..100)、`maxActionsPerDay`(1..1000)、`maxUploadBytes`(1..100MiB)、`voiceTranscribe`(BOOL) | enabled=false | 全部热（逐调用现读——B webSearchReadiness 同款） |
| `platform` | `wecom.reactionSupported`(BOOL)、`discord.enabled`(BOOL)、`discord.endpoint`/`tokenEnv`/`allowActions`(STR_ARRAY)、`messageAgentTimeoutMs`(5s..10min) | 全 false/缺省 | 全部热（retire 重建） |
| `schedule` | `provider`("local"/"chronos")、`chronos.endpoint`/`tokenEnv`/`pollIntervalMs`(POSITIVE_INT) | local | provider 变更 retire 重建（在途 run 沿 A 恢复语义） |
| `panel`（扩展键） | `dueActions`（B 已有）+ repeat 维度无新键（repeat 是任务字段） | — | — |

- 未知键不报错（前向兼容既有约定）；已知键类型非法 → `validateConfigJson` 报错 → 启动拒（fail-closed）。**union 只增不减**：`MINIPIBOT_SENSITIVE_PATTERNS`/`MINIPIBOT_SHELL_HARD_DENY` 不因任何新段缩小。
- **B 拒绝语义的受控放宽（NFR-5）**：`parseServerSpec` 中 oauth/sse 分支改为「条件接受」（`oauthEntry`/`sseAdapter` 就绪才通过），两开关缺省 false → 默认行为与 B 逐字一致（B TC-21/22 回归直接钉住）。

### 5.2 新增持久化状态（全部 0600、writeJsonDurable、有界）

| 存储 | 路径 | 内容与配额 | 生命周期 |
|---|---|---|---|
| OAuth 凭据 | `<stateDir>/.pi/mcp-auth.json`（SDK store 缺省位置，目录 0700） | per-(server,url) token | `mcpauth revoke` / 撤销即时失效 |
| 连接器授权 | `<stateDir>/connectors/<name>/grants.json` | subject → accountRef/grantedAt/revokedAt | 撤销原子标记；上限 100 主体/连接器 |
| 订阅 | `<stateDir>/mcp/subscriptions.json` | ≤10 条/主体 | 撤销 revokedAt 先于投递 |
| 媒体用量/投递 | `<stateDir>/media/usage-<date>.json`、`deliveries.json` | 日计数；最近 50 条投递 | 日文件随 tmp 清理；账本惰性淘汰 |
| 面板周期 | `<stateDir>/panel/…`（B 既有文件扩字段） | repeat/lastFiredAt/nextDueAt | 沿 B 留存 |
| 投递回执 | 各消费方账本（media/workflow 既有） | DeliveryState 词汇 | 沿各自 TTL |
| 浏览器/桌面/远端会话 | 无宿主持久态（适配器承载；宿主仅内存 profileRef→session 映射） | — | 闲置/断连即回收 |

迁移：无旧数据迁移（C 全部为新段/新文件/新字段；panel 旧记录缺 repeat 字段按 once 读——向后兼容）。回退 = 移除新段或 `enabled=false`/开关回 false，全部能力即时归零（B 缺省面）；`codingBackend` 回 "local"/"docker" 即回 B 行为。

### 5.3 签收账本与 Pi 4 发布门槛（FR-7/NFR-1）

- **签收账本**落在 `05-acceptance.md`（TA 工序产出）：能力对照清单每条 C 项一行——验证证据（命令/HEAD/退出码）或「适配器发布安排 + 待环境登记」；与 01 §4 环境签收账本七项逐条对账。架构侧保证可签收性：每个「待环境」项都有受控 fake/夹具先行取证路径（§6）。
- **Pi 4 实测 = 资源组发布门槛**（不阻塞文档与代码工序，阻塞对应能力组**发布签收**）：浏览器/桌面/远端/媒体/新 MCP 形态任一组发布前，同一台 Pi 4 默认基线 vs 单组启用后的 RSS 三点/SD 写入/残留进程；本架构的支撑面 = 未启用四计数断言（进程/连接/容器/凭据加载全 0，AC-7）+ 启用形态常驻面声明（浏览器=远端连接、桌面=适配器连接、媒体=按调用、远端=按配置连接数）。

## 6. 测试策略建议（与 03 v1 在 GATE2 交叉检查）

### 生产入口与命令（NFR-6；OBSP-2：worktree 先 `npm ci`）

```bash
npm ci   # C worktree 前置（OBSP-2 流程备忘：编排者随 DA/TA 派发携带）
npm run build
npm test
MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts test/chat/mcp-assembly.test.ts
```

新增测试文件（镜像布局）：`test/tools/browser-adapter.test.ts`（受控 CDP/WS 夹具）、`test/tools/desktop-adapter.test.ts`、`test/tools/mcp-sse-transport.test.ts`（内嵌旧 SSE 协议夹具）、`test/chat/mcp-oauth.test.ts`（OAuth 测试服务 + 授权入口）、`test/tools/connectors.test.ts`（双用户授权夹具）、`test/tools/remote-backend.test.ts`（容器化/本地 sshd 或注入 runner 双轨）、`test/tools/media.test.ts`（fake provider）、`test/chat/platform.test.ts`（react/message_agent/discord/chronos fake）、`test/chat/task-panel.test.ts` 扩周期、`test/config/runtime-config.test.ts` 扩段、`test/chat/batch-assembly.test.ts` 扩格。**DA 首里程碑探针**：`test/agent/sdk-seam-probe.test.ts`（Q-4 + OBSP-1，见 §9）。

### 逐 AC 可测性实现路径（TA 定稿判据的宿主侧锚点）

| AC | 可测性实现路径 |
|---|---|
| AC-1 | 受控 CDP/WebSocket 夹具（测试内嵌端点 server）：未启用 → readiness 不就绪 + 声明 0/连接 0/进程 0 + 目录 `missing_dependency` 原因可定位；启用后 navigate/read_dom/screenshot/交互/对话框/upload/download 全链 + `doctor --tool-audit <callId>` 对账；双主体 profileRef 隔离（跨主体 0 数据断言）；submit/upload/download armed-retry（卡 → /approve → 原样重发恰 1 次；换目标 digest 拒）；probe 失败 → 该后端明确失败 + `fetch_url`/`web_extract`/`web_search` 调用计数 0（BR-005）；idle TTL 过期旧引用失效；allowOrigins 未配置 navigate 拒。 |
| AC-2 | Pi 离线启动进程计数 0（desktop.enabled 缺省）；受控桌面适配器 stub（本地 http 服务）连接后 screenshot/input/preview 全链；产物 ownerScope 隔离跨主体 0 数据；B `process_manage` log/close 回归锚（隐藏视图 → 作业继续 + 分页可读）；失焦/断连/到期 → 下一次输入拒绝回执；/status 连接状态 + dispose 可停；引导类条目在目录/声明集合中不存在（Q-2 零空转断言）。 |
| AC-3 | 受控 stdio + HTTP + SSE 夹具三形态：sseAdapter=true 时 SSE server 全链经 R02（审计对账）；sseAdapter=false 时 sse server 记 errors 0 连接（B 拒绝语义回归）；OAuth 测试服务（授权码流 + loopback callback）：授权入口未配置 → oauth server 0 连接 + B 文案；配置后 → 卡投递 URL（主体绑定）→ 粘贴 redirect → 凭据落 `<stateDir>/.pi/mcp-auth.json` 0600 + 日志 0 明文（合成 token 命中断言）；revoke → store.remove + 旧 schema 0 执行；双用户连接器夹具：A/B 各自 connect → A revoke → A 调用 block、B 调用成功（同 server 不同 subject grants）；订阅：tools_changed 触发 → 原单聊投递 + 回执；revoke → 0 新执行；sampling/prompts：探针结论 + 守卫 block + 目录「不支持」标注（不臆断）；资源工具：越权 server 参数 block、授权 server 读取成功。 |
| AC-4 | 容器化/本地 sshd（或注入 runner）：同契约（写文件→执行命令→读回）在 local/Docker（B 回归锚）与 ssh 三后端行为等价 + 连接/授权目录/取消/回收逐项计数；断连注入 → ssh 明确失败 + local/Docker 执行计数 0（BR-005）；连接 >10s 超时路径；idle 连接池回收；`/status` Backend 行与 `doctor --tools` 降级枚举（ssh_unreachable/ssh_binary_missing/remote_disabled + modal/daytona/vercel_sandbox available:false 零连接）；凭据 `${ENV}` 引用 + 全输出 0 明文。 |
| AC-5 | fake media provider 真装配：enabled=false → 声明 0/调用 0/连接 0；启用后参数校验/生成/取消（终态唯一）/额度（日计数 + cost cap 恰达/超限拒绝且 provider 调用计数 0，不降级他 provider）；产物 ownerScope 隔离跨主体 0 数据；deliver：fake transport 断言 `sendMessage` body 媒体形态 + stat 超 `maxUploadBytes` 拒绝不整读；投递失败注入 → 执行 succeeded 与投递 failed 独立可查 + 授权重投恰 1 次（重复确认增量 0）；合成凭据全输出命中 0；voiceTranscribe 缺省 false 语音行为不变。 |
| AC-6 | fake transport 目标计数：主动消息授权投递恰一次 + 回执；撤权 → not_sent 0 发送；react（reactionSupported=false 不声明；=true fake 全链绑定主体/目标/任务）；message_agent 名单外拒绝 + 换目标拒 + 重复确认一次 + wait 超时可续查 + cancel 终态唯一；discord fake 动作路由/授权/审计取证（enabled=false 零连接）；chronos fake：逐工作流 opt-in 触发、provider 不可达 run 失败且本地 0 接管（BR-005）、local 工作流逐字回归；面板周期：daily 到点触发逐次推进 lastFiredAt/nextDueAt、重复 sweep 不重放、cancel 停止、所有权推送原单聊。 |
| AC-7 | T2 全量 + T3 双入口真装配：A/B 回归清单逐项（四签名延续口径）；`batch-assembly` 矩阵扩格逐格断言（每新工具 × 七入口声明集合快照）；未启用四计数 0（进程/连接/容器/**凭据加载**——凭据加载计数 = OAuth store 构造/grants 文件读取次数注入计数）；签收账本逐条核对（05-acceptance 与 01 §4 账本对账）；资源组发布项附 Pi 4 实测或明确待设备登记。 |

### NFR 量化锚点

NFR-1：未启用四计数 0（装配断言 + 离线启动进程观测）；启用形态常驻面逐组声明；Pi 4 实测登记（阻塞发布签收）。NFR-2：各缺省时钟恰达/超限两向（OBSP-4：browser 600s/并发 1、远端连接 10s、媒体 600s/并发 1、计费 disabled 三 0、MCP ≤120s 沿 B、熔断 20 沿 A、审批 TTL 5min）。NFR-3：产物 TTL 3 天/64MiB/8KiB 码点边界（既有断言复用）；合成凭据在日志/审计/回执/产物命中 0（browser_vault/OAuth/ssh/连接器四类注入断言）。NFR-4：浏览器会话 idle 15min 回收旧引用失效；订阅/OAuth/连接器撤销即时失效（热读）；媒体任务元数据 24h；受控时钟验证第 N+1 项。NFR-5：schema fail-closed 全段；B TC-21/22 拒绝语义回归（开关缺省 false 逐字一致）；A/B 冻结工件不改。NFR-6：同一 HEAD T2/T3、fake transport + 终端真实链各 ≥1 条真实 `createBotSession` 证据、受控实例 + 注入 runner 双轨、核心 AC 不跳过签收。

## 7. 备选方案与取舍

| 决定 | 推荐与理由 | 备选（否决原因） | 撤回路径 |
|---|---|---|---|
| C1 浏览器承载（Q-1/D3） | 运营者配置 CDP/WebSocket 端点 + `BrowserAdapter` 接口；工具面收敛为 `browser`+`browser_vault` 两个 op 联合工具。复用远端形态、Pi 零进程（BR-001 硬约束）。 | ①Pi 本地 Chromium（2GB 档不可承载 + BR-001 明文禁止）；②绑定商业云首发（Q-1 冻结口径）；③四工具照搬 Hermes 命名——工具数膨胀且 op 联合已承载等价动作，目录更小。 | 换端点/适配器实现不动工具面；云服务按同接口逐家签收。 |
| C2 桌面形态（Q-2/D2） | 独立适配器服务 + Pi 客户端连接；终端标签映射 B 作业（零新执行面）；引导类宿主零声明。 | ①Pi 本地 GUI 框架（BR-001）；②宿主实现 tour/tip/theme 工具（无桌面场景空转、违反 Q-2）。 | 适配器实现可替换；`desktop.enabled=false` 全撤。 |
| C3 SSE 适配器 | 实现 pi-mcp `McpTransport` 接口（五方法，实核小而稳）经 `createTransport` 注入；`consumeSseStream` 复用；受控 SSE 夹具先行。 | ①放弃 SSE（FR-3 明文要求适配器承接）；②自写第二套 MCP 客户端（重造 SDK 能力、违背复用原则）。 | 夹具阶段发现协议不兼容 → `sseAdapter` 保持 false + 目录诚实标注「不支持」（fail-closed，不阻塞批内其余交付）。 |
| C4 OAuth 入口（Q-3/D5） | `signInMcpServer` + 宿主 `McpSignInPrompt`（URL 经卡/终端投递 + 粘贴 redirect 续办）+ `openUrl` no-op + 凭据缺省位置即 Bot agentDir（0600 断言）+ `updateConfig` no-op。 | ①依赖平台浏览器（headless Pi 无浏览器）；②自建 OAuth 客户端栈（SDK 已有授权码流+token 刷新+锁定语义，重造引入凭据处理风险）。 | `oauthEntry=false` 回 B 拒绝语义（逐字）。 |
| C5 连接器承载（Q-6） | 连接器 = MCP server（命名约定 `connectors_<name>`）+ 守卫级 per-subject grants + `ActionPlan.accountRef` 绑定。复用 §4.3 全部传输/守卫/审计；双用户隔离在授权层而非连接层。 | ①独立连接器传输栈（重造 MCP 能力）；②每用户一条连接（连接数×主体数，违反 NFR-1 资源面）。 | grants 清空 + servers 段移除即回 B 面。清单 `connectors__<c>__<t>` 命名映射为等价语义，签收账本注明。 |
| C6 远端后端（Q-7/D3） | ssh 实现 `CodingExecutionBackend` 同接缝 + `RemoteWorkspaceTransport` 文件路由（SDK 工具 operations 注入点）；modal/daytona/vercel_sandbox 注册接口 + 诚实不可用披露。 | ①sshfs 挂载（新系统依赖 + 挂载失效面）；②rsync 同步模型（双份状态、一致性风险）；③自研远端协议。 | `codingBackend` 回 local/docker 即回 B 行为；ssh 段配置移除即撤。 |
| C7 媒体工具面（Q-5/D4） | 单 `media` 工具 op 联合（含 deliver）；provider 接口 + fake 首发；额度=日计数+单次费用上限+并发信号量。 | ①每能力一个工具（目录膨胀）；②不设费用上限仅靠并发（不可逆消费无闸）；③费用超限静默换 provider（BR-004 明文禁止）。 | `media.enabled=false` 全撤；真实 provider 按接口逐家签收。 |
| C8 订阅词汇表 | 限定 SDK 可观察事件（tools_changed/server_state）；其余事件类型注册即拒。 | ①自建轮询引擎模拟任意事件（新增常驻轮询面 + 臆断平台行为）；②全类型放行（无接缝即假承诺）。 | 无（fail-closed 即终态形态；SDK 升级扩展词汇表属后续批次）。 |
| C9 跨代理消息 | `message_agent` 复用 `a2a_call` transport 与名单边界；有界等待 + 面板 note 回信。 | ①新建消息通道（新执行面旁路风险）；②无限等待（会话占用）。 | 不注入即撤（privileged 分支开关）。 |
| C10 面板周期调度（Q-8） | 既有 store/sweeper 扩 repeat 维度（先写后推逐次不重放）。 | ①独立调度进程（NFR-1）；②复用 WorkflowScheduler（语义异构，B Q-4 已否决过混入）。 | repeat 字段不写即 once 基线（逐字回归）。 |

D1–D5 可逆采用登记：**D1** 沿 BRD commit 签收、Hermes 升级时清单差异复盘（不变）；**D2** 企微与终端为主入口、Discord/桌面独立适配器独立签收（§4.2/§4.6④，fake 取证先行）；**D3** 受控后端先行验证协议/隔离/Pi 负载（§4.1/§4.4，Q-1/Q-7 ssh 优先）；**D4** 按可用账户与费用决定、计费缺省关闭（§4.5）；**D5** 复用企微审批/终端运营入口承接 OAuth 与媒体回执（§4.3②/§4.5）。全部可逆：开关回缺省即回 B 面。

## 8. 风险与工作量评估

| # | 风险 | 档位 | 缓解 |
|---|---|---|---|
| R1 | 登录态/凭据跨主体泄漏、越权会话串用（最大风险） | HIGH | 统一 scopeRef 隔离键（§3 要点 3）；守卫/工具层 subject 校验；`browser_vault`/OAuth/ssh/连接器凭据引用化 + `redact` 合成命中 0 断言（NFR-3）；AC-1/3/5 双主体用例。 |
| R2 | 未授权费用动作/额度穿透 | HIGH | 计费缺省 disabled 三 0；armed-retry 全域适配（生成/提交/上传下载/远端写/连接器写）；额度 schema fail-closed + 恰达/超限用例；拒绝不降级他 provider 断言。 |
| R3 | SDK 接缝假设偏差（sampling/prompts/elicitation 无接缝是预期终态；SSE 适配器协议保真度） | MED | DA 首里程碑探针（§9 Q-4+OBSP-1）：实核同名无关性 + 接缝存在性，留记录；SSE 受控夹具先行，不兼容即 C3 降级（诚实标注，不阻塞批内）。 |
| R4 | 远端执行面绕过门禁 | HIGH | 门禁链在 backend 选择之前（B docker 同款正交性，复用实码）；argv 组装不经本地 shell；远端 authorizedDir realpath 包含检查；AC-4 同契约三后端等价 + BR-005 计数断言。 |
| R5 | OAuth 凭据保管失当 | HIGH | SDK store 缺省落 Bot 自有 agentDir（0600 断言 + 目录 0700）；授权 URL 主体绑定；撤销即时失效（store.remove + 守卫热读）；日志/审计 0 明文断言。 |
| R6 | 媒体 Buffer 峰值内存（Pi 4 2GB 档） | MED | stat 先行超限拒绝不整读（`maxUploadBytes` 缺省 10MiB 保守起步）；产物落盘不驻内存；真实账户限制签收后校准。 |
| R7 | 配置面膨胀导致误配 | MED | 全段 schema fail-closed + `validateConfigJson` 扩段用例；开关缺省 false（B 缺省面逐字回归）；doctor 对非法 server/适配器配置给出可定位原因。 |
| R8 | 能力面大（六类适配器）导致 DA 排期风险 | MED | 工作量分档与顺序约束（下表）：探针先行 → 每适配器独立可交付可回退（开关缺省关）；任一适配器受阻不阻塞其余（fail-closed 隔离）。 |
| R9 | Windows 开发形态（sshd 夹具、桌面 stub、路径语义） | LOW | 注入 runner 双轨使平台无关；环境性失败按 A/B 先例对照 HEAD 复跑定性。 |
| R10 | Pi 4 实测缺位阻塞发布签收（非代码风险） | 流程 | 签收账本双态登记（实测数据 / 待设备）；代码工序不阻塞；发布门槛按 BRD C 行执行。 |

**工作量（粗粒度；DA 实施顺序按序号，1 完成前不开放任何新工具声明）**：

| 顺序 | 内容 | 档位 |
|---|---|---|
| 1 | **探针里程碑**：Q-4 sampling/prompts/elicitation 接缝 + OBSP-1 同名无关性实核（`test/agent/sdk-seam-probe.test.ts`，留记录）+ config 新段 schema（`OPERATOR_SCHEMA` 扩展）+ readiness 门基座 | M |
| 2 | `mcp-assembly` 受控放宽（oauth/sse 条件接受）+ SSE 适配器 + 夹具 | L |
| 3 | OAuth 授权入口（signInMcpServer/Prompt/credentials/openUrl/updateConfig 接线）+ 订阅 registry + 资源守卫 | M |
| 4 | 浏览器适配器 + 工具面 + armed-retry 敏感动作 + 夹具 | L |
| 5 | 远端 ssh 后端 + 文件路由 + 披露扩展 + sshd 双轨 | M |
| 6 | 媒体 provider + 额度 + 企微投递（uploadMedia 接线 + 峰值护栏 + DeliveryReceipt） | M |
| 7 | 连接器（grants + catalog + 动态工具守卫扩展）+ 桌面适配器 | M |
| 8 | 平台扩展（react/message_agent/discord/chronos）+ 面板周期 + 投递回执共享件 | M |
| 9 | 装配矩阵扩格 + e2e + T2/T3 全量回归 + 签收账本材料 | L |

## 9. 对待确认问题的处置

| ID | 处置（GATE1 裁决后口径） |
|---|---|
| Q-1 | 浏览器后端不绑定商业云：`BrowserAdapter` 接口 + 受控 CDP/WS 端点夹具完成验收（§4.1/C1）；云浏览器按账户逐家签收；Pi 侧零浏览器进程为装配门硬约束。 |
| Q-2 | 桌面经独立适配器服务承载；Pi 零启动判据离线验收（进程计数 0）；引导类语义（gui_tour/show_tip/set_theme/setup_beat）宿主零声明零实现（§4.2）。 |
| Q-3 | OAuth 授权入口 = 终端运营入口（loopback callback）+ 企微审批卡投放授权确认；授权 URL 绑定发起主体（他人确认拒绝）；凭据 0600 落 Bot 自有目录；`mcp.oauthEntry` 缺省 false——无授权入口部署维持 B 拒绝语义（只紧不松，§4.3②/C4）。 |
| Q-4 | **探针列为 DA 首里程碑**（含 OBSP-1 同名无关性实核，留探针记录）：sampling 默认拒绝（守卫 block + 目录诚实标注「不支持」）；SDK 确认无接缝时该标注即终态形态、已授权 server 同样不放行（不臆断）；若探针发现接缝，放行路径 = 逐 server 授权 + 计入当前任务预算（`ModelWorkBudget` 账本 + 全链审计）；elicitation 经审批/澄清路径回原会话（§4.3⑤）。 |
| Q-5 | 媒体 provider 接口 + fake 首发验收；真实云 provider 按账户逐家签收；计费缺省 disabled + 显式启用 + 额度 schema（日计数/费用上限/并发/上传大小保守缺省起步）（§4.5/C7）。 |
| Q-6 | Discord 等经独立适配器：宿主侧 fake 取证先行、真实账户逐项签收待环境（D2 独立签收，§4.6④）；连接器服务目录 = 运营者显式清单，宿主不内置 66 项 manifest 常驻数据（BR-001，§4.3⑥⑦）。 |
| Q-7 | ssh 后端优先（运营者自备主机、无供应商锁定）；modal/daytona/vercel_sandbox 留接口 + 诚实不可用披露（零连接）；远端凭据 `${ENV}` 插值；指定后端失败不回退（BR-005）（§4.4/C6）。 |
| Q-8 | 面板周期调度**纳入 C**（B Q-4 冻结指针承接：repeat 维度 + 逐次 fired 不重放，§4.6⑦/C10）；协作者跨主体共享面板**不纳入 C**（B Q-6「默认不共享」延续，留后续批次）。 |
| OBSP-1 | **已吸收**：DA 探针首里程碑显式包含 `constrainedSampling`(types.d.ts:492)/`samplingParams`(:1552) 与 MCP sampling 的同名无关性实核并留记录（§4.3⑤/§8 R3）；架构给出 sampling 默认拒绝的守卫 block + 目录标注降级路径（fail-closed 内置，探针失败即终态形态）。 |
| OBSP-2 | **已吸收（流程备忘）**：C worktree 无 node_modules——`npm ci` 前置写入 §6 命令块，编排者随 DA/TA 派发携带；非设计项。 |
| OBSP-3 | 无行动项（03 v0 时序合规确认，随 v1 流入 GATE2）。 |
| OBSP-4 | **已吸收**：缺省时钟（浏览器 600s/并发 1、远端连接 10s、媒体 600s/并发 1、计费 disabled）逐项落 §4 配置表与 §6 NFR-2 恰达/超限用例；缺省 disabled 的「声明/调用/连接三 0」实现面 = readiness 门（`webSearchReadiness` 模式全域复用）+ catalog `check` + 守卫挂载门（§4.1/§4.5/AC-5）。 |

---

*本文档为 F-AA 唯一产出；未改任何代码、BRD、A/B 批冻结工件与 01/03。所有新执行面均收口 A/B 受管调用管道（目录注册 + 审批 armed-retry + 审计 + 熔断 + 产物），无旁路；Pi 侧零浏览器/GUI 常驻进程、适配器全部远端/云形态、可替换 provider、登录态/会话按主体隔离为装配门硬约束。GATE2 由 TA 以 03-test-cases.md v1 与本文 §1/§6 交叉检查。*
