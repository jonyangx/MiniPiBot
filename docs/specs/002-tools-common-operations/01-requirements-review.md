# 需求评审报告（F-GATE1）：常用工具操作增补（BRD-008 B 批）

`CLI_RESULT role=QA primary=pi actual=claude attempt=2/2 status=OK reason=无 logs=/var/folders/ny/sl3tct6s4p9789fk4xsytd_r0000gn/T/dev-pipeline-cli.n3rPCZhP`

> 工序 `F-GATE1`（需求评审关口，首审，`review_rounds_used=0`）· CHANGE_ID `002-tools-common-operations` · TRACK `brd` · 风险档 `Strict`（SA 复核升档终审）· DOMAIN_ID `001-tools` · 路径变体=完整
>
> 评审对象：`docs/specs/002-tools-common-operations/01-requirements.md`（FR-1～9 / NFR-1～6 / AC-1～9 / Q-1～8）。代码影响面只读抽查：`/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/002-tools-common-operations`（分支 `feature/002-tools-common-operations`，HEAD `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`，`git status` 干净——本关口实核）。本报告与 `.eases/002-tools-common-operations/checklists/admission-GATE1.json` 为 QA 仅有的两个写入目标；未改任何代码、BRD、A 批冻结工件。

## 1. 结论

**通过（PASS）。** 9 条 FR 全部有可判定 AC 对应且验收标准可操作可测、B 重点风险（MCP 动态注册面/撤权语义/Docker fail-closed/入口权限矩阵/回归矩阵）边界与异常覆盖齐备、C 批与开放问题不混入 B 范围、8 条待确认问题均附 fail-closed 方向正确的建议默认、影响面经 worktree 只读抽查逐项属实无夸大漏项、Strict 升档信号成立予以确认。零驳回项。

## 2. 逐项检查记录（对应评审要求 1–6）

### 2.1 要求 1：FR/AC 可判定真伪

| FR | AC | 判定 | 证据要点 |
|---|---|---|---|
| FR-1 文件/补丁/检查点回退（01 §2 L28） | AC-1（L57） | ✓ | 每项行为有量化 Then：分页 8 KiB 码点边界、补丁「全部 hunk 匹配才应用、任一失配零部分应用并报告首个失配位置」、失配覆盖写拒且逐字节保留、回退仅限受管写入过的文件且窗口后外部修改逐文件列明、路径越界/敏感 0 执行；验收入口真 SDK 编码子会话 + `doctor --tool-audit` 对账 |
| FR-2 后台作业（L29） | AC-2（L58） | ✓ | 作业 ID 绑定发起主体、他主体/他 Bot 统一安全回执 0 数据不泄漏路径、并发第 5 个得上限回执且已启作业不受影响、stop 后进程组 0 存活执行槽归 0、环形 512 KiB 丢弃计数、溢出产物读取 0 执行；受控探针验进程残留 |
| FR-3 代码执行（L30） | AC-3（L59） | ✓ | 两后端同格式结构化结果、取消 ≤2 s SIGKILL 进程组 0 子残留、第 21 次熔断不启动、写类脚本 deny 0/ask 出卡/批准恰 1 次；RPC 回调面默认范围外时「该断言恒真」口径自洽（Q-1） |
| FR-4 搜索/提取（L31） | AC-4（L60） | ✓ | 未配置提供方目录原因可定位（missing_dependency/无凭据）且外部请求 0 次；SSRF/重定向>5/私网/2 MiB 拒绝 0 内容；普通单聊/群聊/定时声明数与调用数均 0；`/fetch`/`fetch_url` 回归不变 |
| FR-5 MCP（L32） | AC-5（L61） | ✓ | 发现→按需加载→调用全链经 R02 管道可对账；写工具审批前 0 执行、批准恰 1；全局/项目 mcp.json 0 加载（连接数=启用 server 数）；工具变更后下一次请求声明刷新；停用后旧 schema 0 执行；kill 后 0 僵尸子进程；越权入口声明与调用均 0 |
| FR-6 委派（L33） | AC-6（L62） | ✓ | 并行 2 上限生效可辨（排队或拒绝并明示）、失败按调用/任务 ID 定位不波及兄弟、越权工具请求 0 执行、`/stop` 停整树槽归 0、重启后内存树不自动续跑 + 工作单 resume 不重跑已完成阶段 |
| FR-7 面板（L34） | AC-7（L63） | ✓ | 全生命周期 12 步可核对、到期动作恰 1 次重复 0 重放、跨主体 0 数据 0 生效、重载可查、过期产物引用明确回执、第 101 个活跃任务拒建 |
| FR-8 后端（L35） | AC-8（L64） | ✓ | 同契约双后端行为等价、daemon 不可用回 Docker 失败且 local 0 次**无静默切换**（BR-005）、`/status`/`doctor` 列降级原因、闲置 stop 不 rm / prune 只删工作区消失容器 / 重启收养且计时重置 |
| FR-9 回归（L36） | AC-9（L65） | ✓ | 回归清单枚举到命令族级（`/code` 三引擎、出/入站 A2A、`/task` 全命令族、定时三语义、附件、内部分析、群聊、普通单聊矩阵）+ 四签名延续口径 + 未启用 0 计数；入口可见性按 §4 授权矩阵（L73–81）逐格判定 |

**判定：9/9 FR 有唯一可判定 AC，AC 均含 Given/When/Then + 验收入口与证据列，量化指标充分（8 KiB/512 KiB/600 s/30 s/120 s/10 s/并发 4/2/4/≤2 s/第 21 次/第 101 个/100 任务/30 天）。** B 重点风险覆盖核查：

- **MCP 动态注册面**：FR-5 生命周期四态（失败隔离/重连刷新/停用撤权即时失效/关闭回收 0 残留）+ AC-5 kill stdio 用例 + §5 L86「工具变更与在途调用并发按调用开始时声明快照结算」+ §5 L85「伪造 `mcp__` 前缀仅宿主注册、越权 server 名拒绝」——注册、变更、撤权、伪造四向齐备。
- **撤权语义**：§5 L88 以宿主权威状态下一次调用为界（沿 A）+ BR-002 落点映射（L40：AC-1/2/5/7）+ AC-9 动态撤权回归——运行中撤权、退出后归属、停用失效三分明确。
- **Docker fail-closed 不回退**：FR-8 明文（BR-005）+ AC-8「local 执行 0 次、无静默切换」反向断言——可判定。
- **入口权限矩阵**：L73–81 专表逐入口×逐能力族判定（群聊/内部分析/定时/A2A 恒 0；普通单聊仅白名单 bash 且明文「不含 MCP/搜索/面板/委派/代码执行」）+ AC-9 按矩阵抽查声明数 0。
- **回归矩阵完整性**：对照 BRD §6 B 行完成判定「现有 /code、A2A、工作单及定时回归」——AC-9 全覆盖且外延附件流程与附件矩阵行（L80），无漏项；A 四签名测试资产定性延续口径明文（不计新回归），避免重复争议。

### 2.2 要求 2：范围外明确

**判定：满足。** §6（L94–104）逐段列出 C 批待签收：R04 浏览器族/`x_search`/登录态、R05 全部、R06 旧 SSE/OAuth/资源/提示/订阅/elicitation/sampling/连接器/66 项 manifest、R07 `message_agent`/Discord/`kanban_schedule` 周期调度/跨主体共享、R08 远端后端——均「保留依赖与验收入口，实现与签收留 C」。Q-1（RPC 内核）、Q-3（聊天侧作业）、Q-4（周期调度）、Q-6（协作者共享）、Q-7（handoff）的排除在 FR 正文内联标注（FR-2 L29「handoff 不在 B（见 Q-7）」、FR-3 L30「RPC 内核默认不纳入 B（Q-1）」、FR-4 L31「浏览器留 C」、FR-5 L32「旧 SSE、OAuth…留 C」、FR-8 L35「远端后端留 C」），AC 无一依赖范围外条目。范围对账：01 §6 B 包含集 = BRD §6 B 行（R03、R04 网页、R06 MCP、R07、R08 local/Docker）∩ 能力对照 B 项，R03 两项默认范围外（RPC 内核/handoff）以 Q-1/Q-7 显式登记而非静默裁剪——集合一致，无未知/重复条目。TA v0 草案（03-test-cases.md 头注自述「尚未与 01 对齐」）仅作存在性核对，其 OP-1～8 不影响本关口（按任务约定随 v1 流入 GATE2）。

### 2.3 要求 3：待确认问题均附建议默认且 fail-closed

**判定：满足（Q-1～Q-8 全部）。** 逐条方向核查：Q-1 不纳入 RPC 内核（最小攻击面+内存预算，若上游要求仅只读白名单追加并**升档评审**——升级路径正确）；Q-2 可替换 provider 不绑定一家、真实云 provider 按账户签收；Q-3 作业不开放聊天侧（不扩大白名单外执行面）；Q-4 收敛一次性到期动作；Q-5 稳定 ID+诊断可见为本批硬要求；Q-6 默认不共享（0 跨主体）；Q-7 所有权随创建主体 0 数据；Q-8 缺省额度全部可配置+schema fail-closed。无一条默认方向是「放宽默认边界」。**Q-8 明文把缺省额度提交 GATE1 评审——本关口裁决：接受（512 KiB 环形、20 份/64 MiB 检查点、100 活跃任务、30 天、并发 4/2/4）为可逆初值**，量级与 Pi 4 2 GB 档及既有默认（队列 8、活跃会话 16、熔断 20）同量级，设备实测（Q-3/A 边界）后可调，均 schema fail-closed。

### 2.4 要求 4：影响面准确（worktree 只读抽查）

**判定：准确，无夸大无漏项。** 抽查基线：`feature/002-tools-common-operations` @ `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`，`git status --porcelain` 空（树干净），分支名一致——与 01 §1 基线自述逐字吻合。逐项实核：

| 01 §8 声称 | 抽查证据 | 结论 |
|---|---|---|
| A 冻结需求 SHA-256 `97746acb…038` 本次实核一致 | `shasum -a 256 docs/specs/001-tools-foundation/01-requirements.md` = `97746acb23025f7e6072d999e9ebd0b80b5a58c2579d44890e45cdeb562da038` | ✓ 全字面一致 |
| `tool-catalog.ts`/`tool-discovery.ts`/`tool-invocation.ts`（目录四态+conflict/factory_only、受管调用） | 三文件均在 `src/agent/`；`tool-catalog.ts` 内 `factory_only`/`conflict` 命中 10 处 | ✓ |
| `tool-audit.ts`/`tool-results.ts`/`redact.ts`/`spillover.ts`/`durable-write.ts` | 前四在 `src/infra/`，`durable-write.ts` 在 `src/config/`——与 01 §8.1 标注路径逐一致 | ✓ |
| `tool-assembly.ts`/`host-tools.ts`/`approval.ts`/`coding-agent.ts`/`task-workorder.ts` | 均在 `src/chat/`；`trustFor`=`assembly.ts:124`、`chatToolsFor`=`assembly.ts:132`——信任矩阵单点未被复制 | ✓ |
| `coding-exec.ts`（门禁链+进程内核）/`coding-backend.ts`（local/Docker、idle sweep）/`coding-sandbox.ts`（bwrap，`MINIPIBOT_SANDBOX=auto`） | `coding-exec.ts` 门禁链注释与 `classifyScript`/reviewer/read-only 免审实码；`coding-backend.ts` local/Docker 双后端+60s sweeper+`dockerRunArgs` 加固 flags；`coding-sandbox.ts` `bwrapInvocation` 四层挂载实码 | ✓ |
| `fetch-url.ts`（SSRF/上限/`extractReadableText`） | `fetch-url.ts:105 export function extractReadableText` | ✓ |
| `workflow-runs.ts`/`cronjob-manage.ts`/`workflow-scheduler.ts`/`a2a-server.ts`/`agent-calls.ts` | 前三在 `src/ops/`，后二分别在 `src/channel/`、`tools/` | ✓ |
| SDK 1.7.0 `createMcpExtension`（stdio+Streamable HTTP 缺省传输、`loadConfig` 覆盖、曝光档位、`startupWaitMs`） | 本机 SDK `package.json` version=1.7.0；`dist/extensions/mcp/index.d.ts`：`createMcpExtension:76`、`loadConfig:35`、`startupWaitMs:54`（默认 10000=NFR-2 的 10 s）、exposure direct/deferred/hidden/codemode、**缺省传输恰为 stdio+Streamable HTTP（无 SSE）**——旧 SSE 留 C 的现状依据成立 | ✓ |
| B 新增件（`mcp-assembly.ts`/`task-panel.ts`/`web-search.ts`）尚不存在 | 工作树 `src/chat/`、`tools/` 无上述文件——01 如实标注「新增」，未把未实现事项写成现状 | ✓（诚实基线） |

**现状反查佐证需求必要性**：SDK d.ts 明文 `loadConfig`「Defaults to reading `mcp.json` from the agent directory **and the trusted project**」——即 SDK 默认会加载项目目录配置，FR-5 的「禁止加载用户全局与项目目录 mcp.json、必须显式 `loadConfig` 限定」是对真实默认行为的必要防御，非虚构约束。**未发现夸大或漏项**；§8.2 覆盖 test/ 镜像与 e2e 纳入（L152），与章程 IV「新增集成能力须真实装配断言」一致。

### 2.5 要求 5：风险档终审

**判定：确认 Strict（只升不降正确）。** SA 升档信号逐项核验（01 §9 L158–165）：

1. **新执行面**：后台作业（进程组生命周期）、代码执行（独立预算面）、Docker 容器生命周期（创建/stop/prune/收养）——R03/R08 扩展面与 A 判 Strict 的「跨入口授权、安全边界」同类信号成立；
2. **撤权语义**：MCP 停用/撤权旧 schema 失效、作业/面板退出后归属绑定、委派树随父取消——BR-002 跨四 AC 落点，属共享撤权模型扩展；
3. **公共配置**：`config.json` 新键（mcp.servers/web.search/jobs/panel/检查点/委派并行度）经 schema fail-closed + 敏感/硬拒 union 只增不减约束（NFR-5 L50）——公共配置面扩展成立；
4. **共享模块**：全部新工具强制收口 A 的 R02 受管管道（L67–69 对账契约）——共享模块行为扩展成立；
5. **不可逆/数据安全**：补丁与回退作用于真实用户工作区文件、检查点失败 fail-closed 拒写（L87「不出现已写无快照」）——数据损坏风险真实。

四个 Strict 触发类（新执行面/共享模块/撤权语义/公共配置）**全部命中**，另叠加数据安全信号。无降档理由，**终审维持 Strict**。最大风险表述（新执行面绕过门禁/弱化审批撤权/补丁回退损坏文件）与对策（强制 R02 对账、fail-closed 不回退、入口矩阵回归、有界资源）一一对应，无遗漏。

### 2.6 要求 6：Strict 契约执行（brd-flow-1-to-flow-2.md）

| Gate ID | 布局工件 | 执行结果 |
|---|---|---|
| F1-ENV-01 | `memory/constitution.md` 存在，核心原则 I–V 含 MUST 语义（单 ModelRuntime、工具按需装配、副作用复用权限复查、验证按实际环境、变更追溯）；01 顶部引用链接可达 | **执行通过**（原则齐备；领域目录结构合规性见契约缺口节——`docs/domains/` 无原生工件，登记缺口） |
| F1-REQ-01 | BRD §4 用例表（触发与主流程/异常与验证两列）+ 01 §2.1 用例与业务规则落点（L40） | **执行通过**：UC-003 有 Actor（用户/宿主）、Goal、主流程、异常（取消传播/断连可查）；UC-001/002 由 A 已验收承接；BR-001～005 每条映射到可验证 AC（L40 落点表）；AC 成功标准量化（见 2.1） |
| F1-TRC-01 | `context.json` 有效（`validate_flow_context` 已 passed，本关口复读字段齐备：schema/change_id/domain_id/track/git）；分析报告=01，FR←BRD 行、AC→FR 双向可溯 | **执行通过（适配形态）**：context.json 有效、01 非空、03 v0 在盘非空；「子领域/UC 文档集合=报告索引集合」的集合对账以 FR/AC↔BRD 映射人工对账替代（无原生文档集合工件，登记缺口） |
| F1-SEM-01 | 01 §7 开放问题全集 Q-1～Q-8 | **执行通过（适配形态）**：8 条全部附建议默认且 fail-closed 方向正确（见 2.3），无未决阻断性歧义；Q-8 在本关口完成裁决。原契约「开放问题非空即失败」按本流水线 GATE1 裁决形态适配（与 A 批同构：A 01 的 Q-1/2/3 亦以待环境签收形态通过 GATE1） |

F1-DOM-01 / F1-BASE-01 / F1-DELTA-01 在本流水线布局无对应原生工件形态，逐条登记进 §4 契约缺口节（不作为驳回依据）。

## 3. 风险档终审结论

**维持 TRACK=brd、DOMAIN_ID=001-tools、风险档=Strict。** 判定依据见 2.5：四类 Strict 触发信号全部成立，叠加不可逆数据安全信号；复用 A 管道降低但不消除一致性风险（01 §9 第 4 点自述客观）。DOMAIN 归属正确（B 是 A 工具领域的增量，未另取号，符合复用原则）。

## 4. ease 契约缺口（Strict 档登记，不作为驳回依据；附补齐建议与责任工序）

与 A 批缺口账本延续，无新增类别：

| 契约项 | 缺口 | 补齐建议与责任工序 |
|---|---|---|
| F1-ENV-01 领域目录结构合规 | `docs/domains/` 无原生领域目录/工件 | SA/领域分析工序在 Flow 1 引导时引导生成 `docs/domains/001-tools/` 骨架（限界上下文/统一语言指针）；过渡期以 01 §1 术语表 + A 冻结 01 为统一语言依据 |
| F1-DOM-01 领域建模全集 | 无原生 core/supporting/generic 域、聚合根/实体/值对象工件 | 同上；A→B 复用同一 DOMAIN_ID，建议由 FA/领域分析补一份 001-tools 域模型快照（B 新增概念：作业/检查点/委派树/面板任务/MCP 命名空间已在 01 §1 有业务定义，迁移成本低） |
| F1-TRC-01 specify→plan→tasks 原生集合对账 | 无原生 specify/plan/tasks 工件集合；集合对账以 FR/AC↔BRD 人工对账完成 | SA 补稳定锚点后由编排工序决定是否迁移原生布局；当前适配形态已满足追溯实质 |
| F1-BASE-01 领域基线 NEW/MOD 集合 | 无原生基线工件 | 本次以「01 §6 范围表 = BRD §6 B 行 ∩ 清单 B 项」人工对账（结果一致）；建议 SA 在增量路径补 delta-analysis 与基线清单 |
| F1-DELTA-01 增量模式声明与 delta-analysis | `context.json` 未显式声明 `REQUIREMENT_MODE`；DOMAIN_ID=001-tools 复用属事实增量，但无 delta-analysis 工件 | 编排者/SA 在 context.json 显式声明模式，或在 F-SA 输入附 delta-analysis（MOD 前后/原因） |
| `gate-submission.md`（READY_FOR_ADMISSION） | 布局无该工件（A 批同） | F-SA/编排工序补提交流水候选；当前以本评审报告 + admission-GATE1.json 承担关口记录实质 |
| Flow 2 `admission-flow-1.md` 逐 Gate 记录 | 无该工件；本报告 §2.6 逐 Gate 表 + admission JSON 为等价记录 | Flow 2 首次写设计工件前由编排工序将本节逐 Gate 结论转录为 `admission-flow-1.md`（或声明等价物路径） |

**内置文档追溯验收（对账执行）**：01 内相对链接抽查可达（`../../brd/008-tools-module.md`、`../../../memory/constitution.md`、A 冻结哈希引用）；稳定 ID（FR/AC/Q/BR/UC）在文内一致使用；本次为需求关口，无代码反查需求（代码影响面抽查见 2.4，反向定位成立）。

## 5. 观察项（非驳回，随工序流转）

1. **SDK exposure 缺省值差异**：SDK d.ts 明文缺省 `"exposure": "codemode"`，而 FR-5 要求「缺省 deferred、codemode 不启用」——即宿主必须经配置层**显式覆写**每 server/每工具 exposure 为 deferred 才能满足需求；这不是 01 的事实错误（01 表述的是 B 的需求缺省），但建议 TA 在 AC-5 装配断言中显式钉住「codemode 未激活 + deferred 经 tool_search 可达」两向，防实现静默落到 SDK 缺省 codemode。→ 责任工序：F-TA-D。
2. **AGENTS.md 文风漂移（基线文档问题，非 01 缺陷）**：主检出 AGENTS.md 目录布局节含「编码沙箱已移除（2026-12 用户拍板去 bwrap）」表述，但其自身 env 表仍载 `MINIPIBOT_SANDBOX` 默认 `auto`，且 B 基线 worktree（e2a1bc7，含 7dda314）实码中沙箱完整在位并激活（`config.ts:328`、`doctor.ts:330` gate-only 降级提示、`coding-sandbox.ts:418`、`pi-coding.ts:18-19` 选路）。01 §8 以 worktree 为基线描述现状（沙箱在位、gate-only 降级可解释）——**与代码一致，正确**。该 AGENTS.md 自相矛盾属上游文档治理项，交编排者裁决；若后续真移除沙箱，FR-8/AC-8 的「降级原因解释」条目语义仍兼容（gate-only 是枚举项之一）。
3. **NFR-2 时钟口径**：后台作业「缺省 600 s 沿用 `MINIPIBOT_CODING_TIMEOUT_MS`、运营者可调上限 7200 s」与 FR-2 一致；建议 TA 用例覆盖「可调上限恰达/超限拒绝启动」两向。→ 责任工序：F-TA-D。

## 6. 关口证据落盘

- 准入证据：`.eases/002-tools-common-operations/checklists/admission-GATE1.json`（`gate=GATE1`、`slug=002-tools-common-operations`、`track=brd`、`risk_tier=Strict`、`conclusion=PASS`、`failed_items=[]`、`review_rounds_used=0`、head_commit 不记（仅 GATE3），内嵌对 `docs/specs/002-tools-common-operations` 的 worktree 快照——含本报告写入后指纹）。
- 写入后实跑：`python3 /Users/jon/opensource/pi-ease-harness/scripts/evidence_contract.py verify --root /Users/jon/opensource/MiniPiBot --file /Users/jon/opensource/MiniPiBot/.eases/002-tools-common-operations/checklists/admission-GATE1.json`——结果 **OK（exit 0）**，快照与本报告定稿后工件状态一致。
- 本报告为 GATE1 唯一评审产物；未写 02/03/04，未触碰 A 批冻结工件与 BRD。
