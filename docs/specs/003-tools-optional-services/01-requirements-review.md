# 需求评审报告（F-GATE1）：选配服务与重型能力（BRD-008 C 批）

`CLI_RESULT role=QA primary=pi actual=pi attempt=1/2 status=OK reason=无 logs=无`

> 工序 `F-GATE1`（需求评审关口，首审，`review_rounds_used=0`）· CHANGE_ID `003-tools-optional-services` · TRACK `brd` · 风险档 `Strict`（SA 复核确认维持，本关口终审）· DOMAIN_ID `001-tools`（复用）· 路径变体 `完整`
>
> 评审对象：`docs/specs/003-tools-optional-services/01-requirements.md`（FR-1～7 / NFR-1～6 / AC-1～7 / Q-1～8）；03 v0（7 FC/52 TC/OP-1～11）仅存在性核对——其头注明示「尚未与 01 对齐、不等待不引用 01」，OP 清单随 v1 定稿流入 GATE2，不影响本关口。代码影响面只读抽查：`/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/003-tools-optional-services`（分支一致，HEAD `f2790419041c1a3219287f59e6ae16e98dfc4983` = B 验收 HEAD、含 A/B 全部提交，`git status` 干净——本关口实核）。本报告与 `.eases/003-tools-optional-services/checklists/admission-GATE1.json` 为 QA 仅有的两个写入目标；本关口是流水线关口评审，非终验，不写验收报告。

## 1. 结论

**通过（PASS）。** 7 条 FR 全部有唯一可判定 AC 且验收标准可操作可测（Given/When/Then + 验收入口与证据列齐备）；C 批六类重点风险覆盖核查全部成立（适配器形态与 BR-001 零浏览器/零 GUI 进程硬约束、账户授权/撤销/登录态主体隔离、OAuth/SSE 受控放宽「只紧不松」、sampling 默认拒绝 + Q-4 探针定位合理、媒体计费缺省关闭与投递终态独立、平台扩展入口矩阵逐格 + R09/R07 共享面板范围外不蔓延）；范围外逐段留册且包含集 = BRD §6 C 行 ∩ 能力对照 C 项（双向核对一致）；Q-1～8 全部附 fail-closed 建议默认（无一条默认方向放宽边界）；影响面经 worktree/主检出实码逐项核对无夸大漏项（含 WeCom SDK 媒体 API 逐行实核）；Strict 升档（初判即 Strict）四类信号全部成立予以终审确认；A/B 冻结工件 sha 实核一致、环境签收账本沿冻结边界延续、Pi 4 实测=资源组发布签收门槛定位与 BRD C 行一致。零驳回项。

## 2. 逐项检查记录（对应评审要求 1–7）

### 2.1 要求 1：FR/AC 可判定真伪 + C 重点风险覆盖核查

| FR | AC | 判定 | 证据要点 |
|---|---|---|---|
| FR-1 浏览器后端（远端/云承载） | AC-1 | ✓ | 判定量化：未启用声明/连接/进程数 0+目录原因可定位；跨主体会话状态 0 数据；表单提交审批前 0 副作用+批准恰 1+换目标旧批准失效（armed-retry 语义）；后端不可用该后端明确失败 0 回退（BR-005）；闲置回收旧引用失效；`/fetch`/`fetch_url`/`web_search`/`web_extract` 回归不变。验收入口=受控 CDP/WebSocket 夹具+真 SDK 装配+双主体断言+审计对账 |
| FR-2 桌面适配器 | AC-2 | ✓ | Pi 无桌面零进程计数 0（NFR-1）；产物按所有者隔离跨主体 0 数据；隐藏视图→B 作业继续+缓冲分页可读（`process_manage` log 语义回归锚）；失焦/断连/到期下一次输入拒；连接状态可查可停；引导类缺省不注入（Q-2）——全部可观察 |
| FR-3 R06 其余形态（SSE/OAuth/资源/提示/订阅/sampling/elicitation/连接管理/连接器） | AC-3 | ✓ | SSE 适配器进同一 R02+不可承接形态目录标注；OAuth 凭据 0600 落 Bot 自有目录+日志 0 明文+无授权入口维持拒绝；**双用户授权区分**（用户 A 撤销→其旧 schema 0 执行、B 不受影响——BRD §3 R06 验收原句承接）；订阅按所有者投递+撤销 0 新执行；sampling 默认拒绝+授权后计入任务预算；elicitation 回原会话；连接器读 ≥1 真实回执+显式确认写审批后 ≥1（受控服务），全量逐服务逐动作登记 |
| FR-4 远端执行后端 | AC-4 | ✓ | ssh 同契约行为等价+连接/授权目录/取消/回收逐项取证；断连该后端明确失败、local/Docker 0 次回退（BR-005）；modal/daytona/vercel_sandbox 条件不足披露明确不可用零连接；`/status`/`doctor` 降级枚举扩展 B；凭据全部输出 0 明文；容器化 sshd+fake 注入双轨（B 模式） |
| FR-5 视觉/语音/媒体 | AC-5 | ✓ | 计费缺省 disabled（未启用声明/调用/连接 0）；预算与取消约束+终态唯一；产物所有者隔离；超额度拒 0 调用不静默降级；**执行成功/投递失败独立可辨+重投恰 1**（沿 A AC-9 四态语义）；合成凭据 0 命中；真实企微媒体类型/大小限制登记待环境（fake transport 真装配先行取证形态） |
| FR-6 R11 平台扩展 | AC-6 | ✓ | 授权投递恰一次+回执记录；撤权后 0 投递；反应/跨代理绑定主体/目标/任务（换目标拒、重复确认最多一次）；跨代理不突破 A2A skill 名单（名单外拒绝——A 入站 server 名单门禁为既有验收资产）；Discord 宿主侧 fake 取证（D2 独立签收）；面板周期调度同一所有权+fired 实例不重放（B Q-4 冻结指针承接） |
| FR-7 回归+签收账本+Pi 4 发布门槛 | AC-7 | ✓ | A/B 零回归（四签名定性延续口径明文）；矩阵逐格断言越权 0；未启用进程/连接/容器/凭据加载计数 0（BR-001 四计数——较 B 的三计数**新增凭据加载 0**，只紧不松）；清单 C 项逐条签收记录；资源组发布附 Pi 4 实测或明确登记待设备签收 |

**C 重点风险覆盖核查（逐项成立）**：

1. **适配器形态边界 + BR-001 硬约束**：FR-1 明文「Pi 侧零浏览器进程——2GB 档不承载本地浏览器本体」、FR-2「Pi 无桌面时默认零桌面进程」、NFR-1 启用形态逐组声明 Pi 侧计数（浏览器=远端连接/桌面=适配器连接/媒体=按调用无常驻）、AC-1/AC-2 进程计数 0 断言、FR-7 未启用「零进程/零连接/零容器/零凭据加载」四计数——与 BRD §3 R05 验收「Pi 无桌面时默认不启动桌面进程」及 C 行完成判定逐字对应。运行时依赖不变（仅 `@wecom/aibot-node-sdk`，package.json 实核）支撑「适配器按需连接、不新增常驻依赖」。
2. **账户授权/撤销/登录态隔离**：FR-3 OAuth「撤销后旧 schema 不可用」+ 连接器「区分两个用户的服务授权」（BRD §3 R06 验收原句）；AC-3 双用户撤销判据可观察；FR-1 登录态按主体+任务隔离键控、AC-1 跨主体 0 数据；§5 登录态串用/授权链接主体绑定/OAuth callback loopback 三向 fail-closed。
3. **OAuth/SSE 受控放宽「只紧不松」**：NFR-5 明文「仅在运营者显式配置授权入口（Q-3 默认）且凭据落 Bot 自有 stateDir 时允许，无授权入口保持拒绝——默认拒绝面不扩大（只紧不松）」；B 的 `oauth`/`sse` 显式拒绝语义（实码 `mcp-assembly.ts` parseServerSpec「C 批边界（TC-21/22）」注释，本关口实核）以受控放宽承接而非删除——与 B TC-21/22 冻结验收口径兼容且不回退。
4. **sampling 默认拒绝（Q-4 待 DA 探针）**：FR-3 ⑤/AC-3「默认拒绝、单独授权后计入当前任务预算」；Q-4 定位=DA 首里程碑探针实核 SDK 接缝（B D3 armed-retry 探针先例——同一「探针先行验证 SDK 契约假设、失败走守卫 block 降级」形态，降级 fail-closed 已内置）。SDK 接缝声称实核成立：mcp.md/mcp 扩展 d.ts/JS 对 sampling/elicitation **零命中**（本关口实核）；types.d.ts 存在两处同名但属 pi-ai 域（`constrainedSampling`=工具声明的 provider 侧采样提示、`samplingParams`=模型参数，均非 MCP server→client 语义）——登记 OBSP-1 提示 DA 探针同时确认同名无关性，防混淆。
5. **媒体产物投递与额度**：FR-5「计费动作缺省关闭+显式启用+费用/并发/存储额度 schema+超限拒绝不静默降级」；「执行成功与投递失败独立记录+按授权重投」承接 BRD UC-004 异常分支与 §3 R10 验收原句；AC-5 判据逐项可观察（fake transport 断言 `sendMediaMessage` 形态/额度时钟/双主体）。Buffer 峰值内存护栏（超上限拒绝不整读）为 B 冻结边界外的**只增**防护。
6. **平台扩展入口矩阵逐格**：§2 C 入口授权矩阵 7 入口×6 能力族逐格判定（普通单聊/群聊/编码子会话/定时/工作流/A2A/内部分析全部 0 或仅继承既有授权形态）；AC-6/AC-7 逐格断言；与 BRD §2 入口表一致。
7. **R09 远程技能目录/R07 协作者共享面板范围外不蔓延**：§6 范围外表第 1/2 行——R09（A 01 §6「逐适配待签收」延续，C 行未含 R09）、R07 跨主体共享面板（B Q-6「默认不共享」延续，Q-8 明确留后续）；同时 Q-8 把**面板周期调度**纳入 C（B Q-4 冻结指针「周期调度随 C」逐字承接）——纳入/排除两向均有冻结指针依据，无蔓延。

### 2.2 要求 2：范围外明确

**判定：满足。** §6 逐段列出范围外：R09 全部（远程技能目录/Hub/可选记忆提供方）、R07 跨主体协作者共享面板、R03 RPC 内核与跨主体 handoff（B Q-1/Q-7 维持范围外）、工具组上游组合/批处理分布/托管网关、`x_search` 与云 provider 逐家真实动作签收、非企微平台真实账户签收（D2）——均「保留依赖与验收入口，不在本批」。**包含集对账**：C 包含集（FR-1 浏览器、FR-2 桌面、FR-3 R06 其余、FR-4 R08 其余、FR-5 媒体、FR-6 平台扩展、FR-7 回归/签收）= BRD §6 C 行「R04 浏览器、R05、其余 R06/R08、R10 与 R11 的平台扩展」∩ 能力对照 C 项（browser_*/桌面/`plugins/*/plugin.yaml` 提供方/官方 MCP 目录/Chronos/媒体 provider 表——本关口对照 inventory 实核，`discord_admin` 12 动作、媒体 provider 家族、Chronos `cron_providers` 逐项吻合）。A/B 已验收面仅作复用边界引用（§1「复用不放松」+§8.1 复用表+「不改」清单），未重开任何 A/B 冻结 AC。R06「其余」的增量边界与 B 01 §6 留 C 清单（旧 SSE/OAuth/资源/提示/订阅/elicitation/sampling/连接器/66 项 manifest）逐项对齐，无未知/重复条目。

### 2.3 要求 3：Q-1～8 建议默认 fail-closed

**判定：满足（Q-1～Q-8 全部）。** 逐条方向核查：Q-1 不绑定商业云+受控夹具验收+Pi 零浏览器硬约束；Q-2 独立适配器+Pi 零启动判据离线验收+引导类缺省不注入（零空转）；Q-3 授权入口显式配置+凭据 0600 stateDir+URL 主体绑定不可转发重放+**无授权入口维持拒绝**；Q-4 sampling 默认拒绝+SDK 无接缝时守卫 block+目录如实标注「不支持」而非静默失败；Q-5 计费缺省 disabled+显式启用+额度 schema+类型/大小保守缺省起步；Q-6 Discord fake 先行真实逐项签收+服务目录=运营者显式清单（宿主不内置 66 项 manifest 常驻数据——BR-001）；Q-7 ssh 优先无供应商锁定+留接口+BR-005 不回退；Q-8 周期调度纳入（B 冻结指针）+共享面板不纳入（B Q-6 延续）。无一条默认方向放宽边界；全部标「可逆初值/GATE1 可修订」与 BRD D1–D5 可逆决策点定位一致（§9 D1–D5 逐条可逆采用登记完整）。

**Q-4 探针定位合理性（专项核查）**：合理。①SDK 事实声称已实核为真（MCP 扩展零 sampling/elicitation 接缝，见 2.1 第 4 条）；②探针形态=DA 首里程碑（B D3 armed-retry 探针同构——先以最小真装配实核 SDK 契约假设，再定实现路径）；③探针失败的降级路径已内置且 fail-closed（守卫 block+明确回执+目录标注「不支持」，不静默）；④sampling 放行后的预算口径明确交 02 细化（「预算口径由 02 细化」）——架构工序承接点清晰。

### 2.4 要求 4：影响面准确（worktree/主检出只读抽查）

**判定：准确，无夸大无漏项。** 01 §8 逐项实核：

| 01 §8 声称 | 抽查证据 | 结论 |
|---|---|---|
| `mcp-assembly.ts` 显式拒绝 `oauth`/`sse`（L69-71 注明「C 批边界（TC-21/22）」） | `src/chat/mcp-assembly.ts:69-71`：「C 批边界（TC-21/22）：旧 SSE / OAuth / codemode 明确拒绝，不静默降级」——逐字吻合 | ✓ |
| `coding-backend.ts` 仅 local/docker 两后端 | `localCodingBackend`(:41)/`createDockerCodingBackend`(:113)，无 ssh/modal 痕迹 | ✓ |
| `wecom.ts` 仅 markdown/text push（pushMarkdown L211、transport sendMessage L51） | `src/channel/wecom.ts:51/:211-213`——逐行吻合 | ✓ |
| WeCom SDK `uploadMedia(Buffer)`/`replyMedia`/`sendMediaMessage` client.d.ts L137/148/162 在位；`WeComMediaType = file\|image\|voice\|video` | 主检出 `node_modules/@wecom/aibot-node-sdk@1.0.7/dist/client.d.ts:137/:148/:162` 逐行吻合（`uploadMedia(fileBuffer: Buffer, …)`）；`index.d.ts:620` `type WeComMediaType = 'file' \| 'image' \| 'voice' \| 'video'`——逐字吻合 | ✓（C worktree 无 node_modules——SA 实核在主检出同名包 @1.0.7，版本与 `deploy/pi-runtime.json`/package.json 一致；登记 OBSP-2 流程备忘） |
| SDK 资源工具 `list/read_mcp_resource`、OAuth（`McpOAuthCredentialStore`/`openUrl`）、SSE 不支持 | `dist/extensions/mcp/index.d.ts:17-18/:30/:39/:43`；`docs/mcp.md:64`「The legacy SSE transport is not supported」——逐字吻合 | ✓ |
| `TOOL_GROUPS`（L17） | `src/agent/tool-catalog.ts:17` 十组逐字一致 | ✓ |
| `ManagedInvocation` begin/settle + armed-retry（B D3 定案） | `tool-invocation.ts:240/:257/:387/:401`（beginInvocation/settleInvocation 在位）；`mcp-assembly.ts:22/:235/:261/:283`（armed-retry 注释+armed 绑定） | ✓ |
| `workflow-runs.ts` 投递状态机 | `DeliveryState = pending/sending/delivered/failed/unconfirmed/not_sent/not_applicable`（:24）——A AC-9 四态语义在位 | ✓ |
| 运行时依赖仅 `@wecom/aibot-node-sdk` | package.json dependencies 唯一条目；`deploy/pi-runtime.json` 仅 SDK 1.7.0+pi-memory 0.1.42 | ✓ |
| B `batch-assembly` 八入口矩阵 | `test/chat/batch-assembly.test.ts` 在位（B GATE3 终验 45/45 套件成员，本关口 B 终验时实跑绿） | ✓ |
| 新增件（browser/desktop-adapter/connectors/media、远端后端）尚不存在 | worktree `tools/` 无上述文件——01 如实标注「新增」 | ✓（诚实基线） |

**SDK sampling/elicitation 接缝专项**（Q-4 依据）：`docs/mcp.md` 与 mcp 扩展全部 d.ts/JS 对 sampling/elicitation 零命中；`types.d.ts:492` `constrainedSampling`（工具声明级 provider 采样提示）与 `:1552` `samplingParams`（模型参数）为 pi-ai 域同名概念、非 MCP server→client 接缝——01 声称成立（登记 OBSP-1）。

### 2.5 要求 5：风险档终审

**判定：确认 Strict（SA 初判 Strict+复核确认；无降档空间）。** 四类信号逐项核验（01 §9）：

1. **安全/账户授权**：`browser_vault` 凭据保管、OAuth 授权流与凭据存储、连接器用户级账户授权、云媒体/搜索账户——外部凭据面较 B（仅 `${ENV}` 插值）显著扩大，BRD §3 R04「受支持的凭据操作由运营者配置和显式授权」明文要求——信号成立；
2. **远端执行面**：ssh/modal/daytona/vercel_sandbox 在 Pi 之外承载文件/命令/进程/网络——新执行环境（B 仅 local/docker），门禁传导与取消/回收事务性要求成立；
3. **不可逆/费用与资源**：媒体生成与云调用真实费用（BR-004 费用约束）、浏览器表单提交/上传/下载作用于真实目标、BRD C 行「涉及资源的发布须有 Pi 4 实测」——不可逆消费与资源信号成立；
4. **一致性**：订阅撤销停止执行、armed-retry 全域适配、执行/投递终态独立——事务性结算要求延续成立。

最大风险表述（登录态/凭据跨主体泄漏、未授权费用动作、远端执行面绕过门禁、OAuth 凭据保管失当）与对策（受管管道+隔离键控+计费缺省关+fail-closed 不回退+redact 0 命中+Pi 4 门槛）一一对应。**终审维持 Strict。**

### 2.6 要求 7：衔接与预算核查

**判定：满足。** A 批冻结 01 sha256 `97746acb…038`、B 批冻结 01 sha256 `871a4173…920d` 本关口实核与任务给定及工件自述逐字一致；A GATE3 PASS @ `e2a1bc7`、B GATE3 PASS @ `f279041`（B 05-acceptance.md 在盘，本关口前序工序产出）；C worktree base=B HEAD 且树干净。环境签收账本 7 项（真实企微媒体发送/真实外部账户/桌面测试机/真实 Discord/Pi 4 实测/B 遗留 Docker daemon/B 遗留模型可见性冒烟）逐项沿 A §7/B 05 §5.2/§5.1 冻结边界登记，「待环境」不阻塞文档与代码工序、**Pi 4 实测阻塞对应能力组发布签收**的定位与 BRD C 行「涉及资源的发布须有 Pi 实测」及 A Q-3 边界逐字一致。

### 2.7 要求 6：Strict 契约执行（brd-flow-1-to-flow-2.md）

| Gate ID | 布局工件 | 执行结果 |
|---|---|---|
| F1-ENV-01 | `memory/constitution.md` 核心原则 I–V + 领域目录结构 | **执行通过（较 B 批缺口闭合）**：原则齐备且 01 引用可达；**`docs/domains/001-tools/README.md` 本批产出**（F1-ENV-01 补齐建议落地）：限界上下文/域外划界/统一语言指针（A 01 §1→B 01 §1→C 01 §1 三级权威定义指针）/批次演进/不变量——轻量骨架形态符合缺口账本的补齐建议 |
| F1-REQ-01 | BRD §4 用例表 + 01 用例与业务规则落点 | **执行通过**：UC-004（媒体交付：主流程+投递失败查询重试）由 FR-5/AC-5 承接；UC-002 确认外部写入扩展（浏览器表单/上传下载/媒体生成/远端写/连接器写——同一动作策略绑定目标，AC-1/3/5）；UC-003 扩展远端后端（AC-4）；UC-001/005 由 A/B 已验收、C 按矩阵回归（AC-7）；BR-001～005 每条映射到可验证 AC（§2 用例落点段+§9 对策）——AC 成功标准量化（见 2.1） |
| F1-TRC-01 | `context.json` + 分析报告集合 | **执行通过（适配形态）**：context.json 本关口复读有效（schema_version `"1.0"` 字符串/change_id/domain_id/track/git 块完整——准入 JSON 映射正确）；01 非空且 FR←BRD 行（§2 原始追溯列逐条引 BRD §3/清单行）、AC→FR 双向可溯（§4 表「AC-x → FR-x」）；03 v0 在盘非空（存在性核对；头注明确不引用 01——join 工序时序合规） |
| F1-SEM-01 | 01 §7 开放问题全集 | **执行通过**：Q-1～8 全部附建议默认且 fail-closed 方向正确（见 2.3），无未决阻断性歧义；与 B 批 GATE1 同构裁决形态（开放问题以 fail-closed 默认+可逆登记通过，不触发「非空即失败」） |

F1-DOM-01 / F1-BASE-01 / F1-DELTA-01 在本流水线布局无对应原生工件形态，逐条登记进 §4 契约缺口节（不作为驳回依据；F1-DOM-01 较 B 批已有 README 骨架部分闭合）。

## 3. 风险档终审结论

**维持 TRACK=brd、DOMAIN_ID=001-tools（复用正确，不另取号）、风险档=Strict。** 判定依据见 2.5：四类 Strict 触发信号全部成立，且 C 批为 A/B 同域能力域的第三增量批次，域归属与批次演进（README 演进节）自洽。

## 4. ease 契约缺口（Strict 档登记，不作为驳回依据；附补齐建议与责任工序）

延续 A/B 批缺口账本；F1-ENV-01 领域骨架项本批已闭合（README.md 产出），其余无新增类别：

| 契约项 | 缺口 | 补齐建议与责任工序 |
|---|---|---|
| F1-DOM-01 领域建模全集 | 无原生 core/supporting/generic 域、聚合根/实体/值对象工件（README 为轻量指针骨架，符合其自述定位） | FA/领域分析在 001-tools README 基础上按需补域模型快照（C 新概念：浏览器会话/登录态/桌面适配器/连接器账户授权/媒体产物/订阅/远端执行后端已在 C 01 §1 有业务定义，迁移成本低） |
| F1-BASE-01 领域基线 NEW/MOD 集合 | 无原生基线工件 | 本次以「01 §6 范围表 = BRD §6 C 行 ∩ 清单 C 项」人工对账（结果一致）；建议 SA 在增量路径补 delta-analysis 与基线清单 |
| F1-DELTA-01 增量模式声明与 delta-analysis | context.json 未显式声明 REQUIREMENT_MODE；DOMAIN_ID 复用属事实增量但无 delta-analysis 工件 | 编排者/SA 在 context.json 显式声明模式，或在 F-SA 输入附 delta-analysis（MOD 前后/原因） |
| `gate-submission.md`（READY_FOR_ADMISSION） | 布局无该工件（A/B 批同） | F-SA/编排工序补提交流水候选；当前以本评审报告 + admission-GATE1.json 承担关口记录实质 |
| Flow 2 `admission-flow-1.md` 逐 Gate 记录 | 无该工件；本报告 §2.7 逐 Gate 表 + admission JSON 为等价记录 | Flow 2 首次写设计工件前由编排工序将本节逐 Gate 结论转录为 `admission-flow-1.md`（或声明等价物路径） |

**内置文档追溯验收（对账执行）**：01 内相对链接抽查可达（`../../brd/008-tools-module.md`、`../../brd/008-tools-module-inventory.md`、`../../../memory/constitution.md`、`../../domains/001-tools/README.md`、A/B 冻结哈希引用）；稳定 ID（FR/AC/Q/BR/UC/NFR/OBS）在文内一致使用；本次为需求关口，无代码反查需求（代码影响面抽查见 2.4，反向定位成立）。

## 5. 观察项（非驳回，随工序流转）

1. **OBSP-1（Q-4 探针范围澄清）**：SDK 1.7.0 中存在两处 `sampling` 同名概念——`ToolDefinition.constrainedSampling`（types.d.ts:492，工具声明级 provider 采样提示）与 `Model.samplingParams`（:1552，模型参数）——均属 pi-ai 提供方域，**非 MCP server→client sampling/elicitation 接缝**（mcp.md/mcp 扩展零命中，本关口实核）。→ 责任工序：DA 探针首里程碑应同时实核这两个同名 API 与 MCP sampling 的无关性并留记录，防同名混淆导致错误接线；01 的 fail-closed 默认（守卫 block+目录标注）不受影响。
2. **OBSP-2（流程备忘：C worktree node_modules 缺失）**：`feature/003-tools-optional-services` 为新建 worktree，无 node_modules（B 批同款前置）——01 §8 的 WeCom SDK 实核系在主检出同名包（@1.0.7，版本一致）完成，不构成影响面失实。→ 责任工序：编排者在 F-DA/TA 派发任务文本携带 `npm ci` 前置（沿 B 批登记形态）。
3. **OBSP-3（03 v0 时序合规确认）**：03 v0 头注明示「尚未与 01 对齐、不等待不引用 01」且 OP-1～11 留 GATE2——join 工序（F-SA∥F-TA-C）时序合规，与本批 B 批 GATE1 处置同构；无本关口行动项。
4. **OBSP-4（NFR-2 缺省时钟的追加核查建议）**：浏览器会话 600s/并发 1、远端连接 10s、媒体 600s/并发 1、计费 disabled 等缺省均 fail-closed 且可逆；建议 TA-D 用例覆盖「恰达/超限」两向与「缺省 disabled 时声明/调用/连接三 0」断言（AC-5 已含，TC 侧逐条落格即可）。→ 责任工序：F-TA-D。

## 6. 关口证据落盘

- 准入证据：`.eases/003-tools-optional-services/checklists/admission-GATE1.json`（`gate=GATE1`、`slug=003-tools-optional-services`、`track=brd`、`risk_tier=Strict`、`conclusion=PASS`、`failed_items=[]`、`review_rounds_used=0`；head_commit 不记（仅 GATE3）；内嵌对 `docs/specs/003-tools-optional-services` 的 worktree 快照——含本报告写入后指纹）。
- 写入后实跑：`python3 /Users/jon/opensource/pi-ease-harness/scripts/evidence_contract.py verify --root /Users/jon/opensource/MiniPiBot --file /Users/jon/opensource/MiniPiBot/.eases/003-tools-optional-services/checklists/admission-GATE1.json`——结果见最终回复（OK/FAIL + exit code）。
- 本报告为 GATE1 唯一评审产物；未写 02/04/05，未触碰 A/B 批冻结工件、BRD、领域骨架与代码；禁止推送。

---

*结论行：`PIPELINE 003-tools-optional-services GATE1 PASS 零驳回；七 FR 唯一可判定 AC、六类 C 重点风险覆盖成立、Q-1～8 全 fail-closed（Q-4 探针定位合理且 SDK 无接缝声称实核为真）、影响面逐项实码吻合（含 WeCom SDK L137/148/162 与 WeComMediaType 联合类型）、Strict 终审确认、A/B sha 实核一致、领域骨架 F1-ENV-01 缺口闭合`*
