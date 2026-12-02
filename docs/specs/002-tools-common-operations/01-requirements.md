# 需求分析：常用工具操作增补（BRD-008 B 批）

> 变更身份：CHANGE_ID=`002-tools-common-operations` | TRACK=`brd` | 风险档=`Strict`（初判 Standard，SA 复核升级，只升不降） | DOMAIN_ID=`001-tools`（复用既有领域，不另取号） | 路径变体=完整 | 工序=`F-SA`

## 1. 背景与目标

B 批对应 [BRD-008](../../brd/008-tools-module.md) 发布批次表 B 行：**R03（文件、终端、后台进程与代码执行）、R04 网页（搜索与提取）、R06 MCP、R07 子代理委派与任务协作、R08 执行环境 local/Docker**，完成判定为「选配连接和实例可回收，各入口按授权矩阵验证，现有 /code、A2A、工作单、定时任务通过回归」。原始来源为 BRD-008 §3/§4、[能力对照](../../brd/008-tools-module-inventory.md) B 项与本次 F-SA 派发。章程见 [constitution.md](../../../memory/constitution.md)。

**基线与衔接**：A 批（001-tools-foundation）GATE3 PASS，验收 HEAD=`e2a1bc7dca44810074bf0287e61df6ef4571fe8f`（分支 `feature/001-tools-foundation`，区间 `7dda314b..e2a1bc7` 七提交）。B 代码工作树为 `/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/002-tools-common-operations`（分支 `feature/002-tools-common-operations`，base=A 验收 HEAD，已实核树干净、含 A 全部提交）；本需求文档与变更身份写主检出。A 的冻结需求（SHA-256 `97746acb23025f7e6072d999e9ebd0b80b5a58c2579d44890e45cdeb562da038`，本次实核一致）与其架构、用例、验收报告为只读衔接依据，禁止改写。对齐基线：Hermes `2ec6d6b36735b3d67b60c638ec1df351bb88a774`、Pi SDK `1.7.0`（A 锁定不变）。

**目标**：管理员、终端操作员与编码子会话能在授权工作区内完成文件搜索、阅读、定点修改、补丁与回退，并管理长时任务作业；运营者能配置受控 MCP 服务与可替换网页提供方并诊断连接；授权主体能有界委派子任务并在私有任务面板跟踪协作；执行环境在 local/Docker 间按配置选择、可回收、可诊断。全程遵守 A 已落地的受管调用管道、审批双轨、审计、产物与入口授权矩阵，不放松任何既有安全边界。

### 术语（沿用 A 01 并新增）

| 术语 | 业务含义 |
|---|---|
| 工具目录 / 会话工具集 / 工具调用 / 授权作用域 / 产物 / 调用终态 | 沿用 A 01 §1 定义；B 新增工具一律经目录注册与 R02 受管调用管道。 |
| 作业（job） | 由编码命令转后台运行的一次进程执行：宿主作业 ID、状态、分页输出、输入、停止与清理；与发起主体、会话和任务范围绑定。 |
| 检查点（checkpoint） | 受管写入前对受影响工作区文件的快照，是回退的唯一依据；有界保留。 |
| 子任务 / 委派树 | 经 `pi_code_agent`、A2A 或工作单派发的有界执行单元；父子构成一棵可整体取消的委派树。 |
| 面板任务 | 本主体私有的协作任务记录（kanban 等价）：状态、依赖、评审、评论、附件与到期动作。 |
| MCP 命名空间 | 按服务声明的工具名前缀 `mcp__<server>__<tool>`，服务级启停与曝光档位是其授权边界。 |

## 2. 功能需求

| ID | 使用者、场景与期望行为 | 原始追溯 |
|---|---|---|
| FR-1 | 编码子会话模型（管理员单聊/终端经 `pi_code_agent` 间接、工作单阶段直接）在获分配工作区内：延续既有 `read/write/edit/ls/find/grep/bash` 七工具入口完成分页读取、写入、定点编辑与按文件名/内容搜索；新增**统一 diff 补丁**应用（全部 hunk 上下文匹配才应用，任一失配零部分应用并报告首个失配位置）与**受管写入版本检查 + 文件检查点**：写/编辑/补丁前记录受影响文件快照，外部修改致基准失配时拒绝覆盖并保留用户文件；授权主体可把受管写入过的文件回退到指定检查点版本——回退窗口后被外部修改的文件保留用户版本并逐文件列明。全部动作经宿主路径边界（工作区 ∩ 只读技能目录）与失败回执。 | R03（`read_file`/`write_file`/`patch`/`search_files`），Hermes 文件状态/读跟踪/检查点；清单 R03 行；A 对账「B 补齐文件与终端操作、并发/检查点/进程」 |
| FR-2 | 同一批使用者的任务范围内终端命令沿用编码 bash 门禁链；长命令可转**后台作业**：返回宿主作业 ID，原主体可查看状态、分页读取输出、等待结束、写入输入（交互会话的有界子集）、停止与清理；作业绑定发起会话与任务范围，其他主体/其他 Bot 查询或操控返回统一安全回执（0 数据）；作业终止（完成/超时/取消/停止）后进程组必杀、执行槽数归 0；输出超上限滚动保留最近内容并可溢出落盘为授权产物。`process_manage` 的跨主体 handoff 交接不在 B（见 Q-7）。 | R03（`terminal`、`process_manage` list/poll/log/wait/kill/write/close）；清单 R03/R07 进程行 |
| FR-3 | **代码执行**作为独立受管能力：授权主体在选定后端（local/Docker，随 FR-8）执行受预算约束的数据处理脚本——超时、输出上限、轮级熔断、审批与取消与编码 bash 同链同管；结果给可读摘要 + 结构化状态（退出码/产物/验证），长输出落盘授权产物；脚本及其子进程受同一门禁、资源与回收约束（终止后子进程 0 残留）。脚本内回调宿主工具的 RPC 内核默认不纳入 B（Q-1）。 | R03（`execute_code`，隔离执行器选配）；清单 R03/R08 行 |
| FR-4 | 运营者配置**可替换的网页搜索与提取提供方**；授权主体（管理员单聊、终端操作员）可执行关键词搜索（返回来源、提供方能力允许时的时间信息与排序摘要）与 URL 正文提取（复用 `fetch_url` 公开网页边界：SSRF 校验、重定向/字节/字符上限），支持一次多 URL（缺省 ≤3、可配）并逐条返回成功/失败与提取范围（字符数/截断）。未配置提供方或凭据缺失时目录给出原因，模型搜索与直调均不可达且零外部连接。既有 `/fetch` 与 `fetch_url` 行为不变；定时任务与企微工作流工具面不扩大（仍为白名单 bash / `fetch_url`）。浏览器（`browser_*`）留 C。 | R04（`web_search`/`web_extract`）；BRD D4；A 对账「B 签网页搜索/提取及受控提供方」 |
| FR-5 | 运营者在 **Bot 自有配置**（`loadConfig` 显式限定，禁止加载用户全局与项目目录的 `mcp.json`）声明明确来源的 MCP 服务（stdio 命令或 Streamable HTTP 端点），按服务启用/停用并声明曝光档位（direct/deferred/hidden，缺省 deferred 经 `tool_search` 按需加载；codemode 不启用）。宿主检查连接、发现工具，并以 `mcp__<server>__<tool>` 稳定名注册进工具目录与 R02 受管调用管道（参数校验、权限复查、副作用判定、审批、审计、熔断、产物）。生命周期：连接失败/超时只影响对应服务且目录可诊断；重连与工具变更后下一次请求刷新声明；停用或撤权后旧 schema 下一次调用即失效（0 后端执行）；关闭时子进程与连接回收（0 残留）。旧 SSE、OAuth、资源/提示/事件订阅、elicitation、sampling 与连接器留 C。 | R06（MCP 动态注册工具）；BRD §5「扩展与 MCP」；A 对账「B 签受控 stdio/Streamable HTTP 的动态装配、策略与生命周期」 |
| FR-6 | 授权发起方（管理员单聊、终端操作员、工作单编排、`/code pi`）可创建**有界子任务**并按子任务 ID 查询状态、追加指示（steer）、停止（stop）与续办（跨重启经持久工作单/定时承载，内存树不跨重启）；并行子任务在共享预算（并行度缺省 2、共享轮级熔断与取消链）内返回独立结果，单个失败可按其调用/任务 ID 定位且不波及兄弟任务；`/stop` 中止同一委派树并释放全部执行槽；子会话工具范围由宿主分配（父授权 ∩ 工作单分配），子任务向宿主请求超出父范围的工具被拒（0 执行）。结果含宿主标注的工作区路径、产物清单与验证状态，可按参数请求结构化摘要（status/artifacts/notes）供宿主解析。远端子任务经既有 `a2a_call` 承接（同步回执映射为子任务终态）。 | R07（`delegate_task` spawn/list/steer/stop/continue）；清单 R07 行；A 对账「B 签委派树、预算、取消」 |
| FR-7 | 授权主体维护**本主体私有的任务面板**（kanban 等价）：创建、查询/筛选、依赖关联、阻塞/解除、进度记录（heartbeat 语义）、完成结算、提交评审/退回修改、评论与附件（引用产物/工作区文件/URL，受产物 TTL 与附件边界约束）；面板任务可关联**一次**到期动作（提醒或流转），由宿主经既有调度域执行。面板更新与到期通知按任务所有权推送原单聊；跨主体查询/更新为 0 数据 0 生效（协作者共享默认关闭，见 Q-6）；服务重载后任务状态与附件引用可查询。活跃任务缺省上限 100/主体，终态任务保留 30 天（可配）。 | R07（`kanban_show/list/create/link/complete/block/unblock/heartbeat/schedule/request_review/request_changes/comment/attach/attach_url/attachments`）；A 对账「看板全组」 |
| FR-8 | 运营者按配置为编码执行选择 **local 或 Docker 后端**；每后端披露能力（文件持久化、命令执行、进程生命周期、网络、状态语义）与条件不足时的明确不可用状态（fail-closed，不回退另一后端，BR-005）。显式选择 Docker 时：容器按工作区持久（环境即状态）、闲置超 TTL stop（不 rm）、工作区消失每日 prune、宿主进程重启后复检收养；授权路径（工作区卷）、环境变量、网络约束与取消行为随任务下发。`/status` 或 `doctor` 能解释本会话可用后端、当前生效后端及降级原因（如 bwrap 缺席 gate-only、Docker 镜像未配置、daemon 不可用）。远端后端（ssh/modal/daytona/vercel_sandbox）留 C。 | R08；BR-005；清单「执行环境」行；A 对账「B 补 local/Docker 验收，C 签远端」 |
| FR-9 | B 变更交付时**既有入口与能力保持兼容并通过回归**：`/code pi\|claude\|agy`、出站 `a2a_call` 与入站 A2A server（skill 名单、Bearer、回环绑定）、任务工作单（`/task run\|resume\|status\|cancel`、审批整单、`/stop`、断点恢复）、本机定时与企微工作流（A 的 AC-8/9 行为）、企微附件流程、内部分析零工具、普通单聊/群聊工具矩阵不变；新工具在各入口的可见性按授权矩阵判定（群聊与内部分析恒 0；普通单聊仅白名单 bash，**不含** MCP/搜索/面板/委派/代码执行）；未启用的连接与实例零创建（BR-001），启用后可回收（BR-004）。 | BRD §2 入口表；BR-001/002/004；任务范围「验证连接和实例回收、入口权限、/code、A2A、工作单及定时回归」 |

### 用例与业务规则落点

沿用 BRD 用例编号：UC-003 委派执行（用户选工作区 → 宿主按指定后端分派 → 查看进度/结果/产物；取消传播至子任务、断连后后端状态可查）由 FR-6/FR-8 承接并在 AC-6/AC-8 验证；UC-001/002 的发现与审批路径由 A 已验收、B 新工具按同一管道回归（AC-5/AC-9）。BR-001～BR-005 的可验证落点：BR-001（未启用零连接零进程零容器，NFR-1/AC-9）、BR-002（撤权/退出后旧声明、作业 ID、产物引用、面板引用失效，AC-1/2/5/7）、BR-003（委派、到期动作、审批写操作按同一动作策略绑定目标，AC-3/5/6/7）、BR-004（超时/并发/存储上限/空闲回收，NFR-2/4，AC-2/5/8）、BR-005（指定后端失败不回退，AC-8）。

## 3. 非功能需求

| ID | 约束及验证方法 |
|---|---|
| NFR-1 | **资源（BR-001）**：未启用新能力（MCP/搜索提供方/Docker 后端/委派）时，新增 ModelRuntime `0` 个、常驻子进程 `0` 个、外部连接 `0` 条、容器 `0` 个。启用 MCP 时常驻子进程数 = 启用的 stdio server 数、HTTP 连接数 = 启用的 server 数；Docker 容器仅显式选择该后端时创建且每工作区 ≤1 个。Pi 4 按 2 GB 档设计、默认形态 1 GB 档可用（章程 I）。装配测试断言构造数/连接尝试数/容器数；离线启动观测残留进程。设备实测（RSS 三点）沿用 A Q-3 边界。 |
| NFR-2 | **预算与时限（BR-004）**：全部新工具入口共用轮级熔断（每轮每稳定工具 ID 20 次，第 21 次不启动并返引导，下一轮重置——A `tool-breaker` 语义）。超时缺省：编码命令/代码执行/后台作业 600 s（沿用 `MINIPIBOT_CODING_TIMEOUT_MS`；作业运行时限运营者可调、上限 7200 s，超出拒绝启动）；`web_search` 30 s；`web_extract` 沿用 `fetch_url` 30 s；单次 MCP 工具调用 ≤120 s（server 配置可更紧，不得放宽）；MCP 启动连接等待 10 s（SDK `startupWaitMs` 沿用）。并发缺省：后台作业 4 个/进程、委派并行子任务 2 个、MCP 在途调用 4 个/server。审批 TTL 沿用 5 分钟。用低配额、短时钟与可阻塞替身测试超限、取消、超时与释放；每调用终态唯一。以上缺省为可逆初值，GATE1 可修订。 |
| NFR-3 | **结果与产物**：长输出沿用 A 结果体系（`tool-results` 8 KiB 码点边界分页、64 MiB 总额、3 天 TTL；`spillover` 100K 字符阈值）。后台作业输出环形缓冲缺省 512 KiB（保留最近内容，丢弃计数可查），超限溢出落盘授权产物。检查点每工作区缺省保留最近 20 份或 64 MiB 总量（先到先淘汰），受 `<stateDir>/tmp` 3 天清理约束。补丁、回退回执、作业输出、MCP 返回值、搜索结果一律经 `redact` 脱敏（受控合成凭据在日志/审计/回执/产物中命中数为 0）。分页为 UTF-8 字节并在代码点边界结束。测试恰达/超限边界、淘汰与清理、写盘失败回退截断。 |
| NFR-4 | **回收与生命周期（BR-002/004）**：Docker 闲置 stop TTL 缺省 15 min（不 rm）+ 工作区消失每日 prune（既有语义钉住）；MCP 停用/撤权后下一次调用失效，stdio 子进程退出后 0 残留连接；作业完成后元数据保留 24 h、进程句柄即时释放；面板终态任务保留 30 天、到期动作经调度域一次性执行（重复到期不重放）；检查点随工作区清理与淘汰回收。全部用受控时钟/注入 runner 验证第 N+1 项、超期与并发。 |
| NFR-5 | **兼容**：Node ≥22.19、TypeScript 可擦除语法、私有 stateDir、`agentDir`/`authPath`/`modelsPath` 隔离与装配不变量（`noTools:"builtin"`、models.json 缺失显式 `null`、单 ModelRuntime、信任矩阵单点 `trustFor`/`chatToolsFor`）不变。`config.json` 新键经 schema 校验 fail-closed（非法键/类型拒启），安全相关 union 语义只增不减（`MINIPIBOT_SENSITIVE_PATTERNS`/`MINIPIBOT_SHELL_HARD_DENY` 不因 MCP/搜索/作业配置缩小）；旧 jobs/channels/hooks/workspaces 配置与 A 六状态段迁移行为不变；SDK 锁 1.7.0。保存旧配置夹具回归。 |
| NFR-6 | **交付验证**：T2 = `npm run build` + `npm test` 全量；T3 = 同一验收提交 `MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts` 另纳入本批新增真实装配用例文件。企微 fake transport 与终端真实输入链各至少一条真实 `createBotSession` 证据，覆盖模型可见工具、系统提示、实际调用、动态撤权、取消与故障回收。Docker 后端/受控 MCP 服务/搜索提供方以受控实例为集成证据（本地可用环境实跑 + 注入 runner 单测并存）；真实企微、Pi 4 设备、外部账户按 Q-1/Q-2/Q-3 签收边界（沿用 A §7）。报告记录命令、提交、Node/SDK 版本、平台、退出码、通过/失败/跳过数及替身边界；核心 AC 不得以跳过签收。 |

## 4. 验收标准

| ID | Given / When / Then | 验收入口与证据 |
|---|---|---|
| AC-1 → FR-1 | Given 含多文件与子目录的测试工作区、两次受管写入产生的 ≥2 个检查点、一个被外部进程改写的已跟踪文件。When 按文件名与内容搜索、分页读取大文件、应用含多处 hunk 的统一 diff 补丁、对基准失配文件发起覆盖写、请求回退到指定检查点。Then 搜索/读取结果完整且可续页（8 KiB 码点边界）；补丁全部 hunk 匹配才应用，任一失配零部分应用并报告首个失配位置；失配覆盖写被拒且用户文件逐字节保留；回退仅恢复受管写入过的文件至检查点版本，窗口后外部修改的文件保留用户版本并逐文件列明；全部动作产生调用 ID 与审计终态，路径越界/敏感目标拒绝 0 执行。 | 真 SDK 编码子会话（`tools/pi-coding.ts` 工具）+ 受控文件夹具；审计经 `doctor --tool-audit <callId>` 对账（A 管道）。 |
| AC-2 → FR-2 | Given 一个长时命令转后台作业、一个交互式命令、缺省并发 4。When 发起方按作业 ID poll/log/wait/write/stop/close；另一主体与另一 Bot 查询同一 ID；并发发起第 5 个作业；作业完成/超时/取消交错。Then 状态与分页输出仅原主体可见（他主体统一安全回执 0 数据不泄漏路径）；stop 后进程组 0 存活、执行槽归 0；第 5 个作业得并发上限回执且已启作业不受影响；每作业唯一终态且迟到回调不覆盖；输出超 512 KiB 时环形保留最近、丢弃计数 >0，溢出产物按授权可分页回读且读取 0 执行。 | 编码子会话作业接口 + 受控命令（sleep/管道写入）+ 双主体双 Bot 断言；进程残留用受控探针（标记文件/信号量）验证。 |
| AC-3 → FR-3 | Given local 与 Docker 两后端、含写文件与联网尝试的脚本、轮预算 20。When 执行脚本、中途取消、触发熔断、执行写类脚本过门禁链。Then 结构化结果（退出码/状态/产物）可读且两后端同格式；取消 ≤2 s 内 SIGKILL 进程组且子进程 0 残留；第 21 次同工具调用不启动并返引导；写类脚本按 reviewer/审批链——deny 0 执行、ask 出卡、批准恰 1 次；脚本内无宿主工具回调面（Q-1 默认口径下该断言恒真）。 | 真 SDK 编码子会话 + 受控脚本；Docker 段在本地可用 daemon 实跑，注入 runner 单测并行钉住路由逻辑（既有 fake runner 模式）。 |
| AC-4 → FR-4 | Given 受控本地网页夹具与受控搜索提供方（fake 或本地实现），另有一份未配置提供方的配置。When 授权主体搜索、单 URL 与多 URL（3）提取；普通单聊/群聊/定时任务尝试搜索；未配置提供方时尝试搜索。Then 搜索返回来源 URL 与摘要（时间字段按提供方能力声明）；提取返回正文/元数据与提取范围（字符数/截断标记），多 URL 逐条成功/失败；重定向 >5、私网/重绑定 IP、超 2 MiB 均拒绝且 0 内容返回；未配置时目录原因可定位（missing_dependency/无凭据）且外部请求 0 次；普通单聊/群聊/定时任务的声明数与调用数均为 0；`/fetch` 与 `fetch_url` 回归不变。 | 受控 HTTP 夹具 + fake provider 真 SDK 装配；授权矩阵断言工具声明集合。 |
| AC-5 → FR-5 | Given 受控 stdio server 与受控 Streamable HTTP server 各一（各含 1 读工具 + 1 写工具），第三方全局/项目 `mcp.json` 夹具。When 启用两 server、经 `tool_search` 发现并调用读工具、写工具出卡审批后调用、运行中 server 增删工具、停用 server、kill stdio 子进程。Then 发现→加载→调用全链成功且经 R02 管道（调用 ID/审计/熔断可对账）；写操作审批前 0 执行、批准恰执行 1 次；全局/项目配置 0 加载（连接数 = 启用 server 数）；工具变更后下一次请求声明刷新；停用后旧 schema 调用 0 执行并返明确失效回执；kill 后重连或目录标注 init_failed、0 僵尸子进程；受控真实服务的读/写回执各留 1 条证据；群聊/普通单聊/越权 server 名的声明与调用均为 0。 | 受控 stdio/HTTP server（测试夹具进程）+ 真 SDK `createMcpExtension(loadConfig)` 装配；断言子进程数、声明集合与审计对账。 |
| AC-6 → FR-6 | Given 共享预算与并行度 2 的委派编排、3 个子任务（其一注入失败）。When 并行派发、子任务请求父范围外工具、`/stop`、核对失败定位、跨重启查询。Then 并行 2 上限生效（第 3 个排队或拒绝并明示）；各子任务独立结果与调用/任务 ID，失败可定位且不影响兄弟任务；越权工具请求 0 执行并回执；`/stop` 停止整树、执行槽归 0、在途子会话收到 abort；重启后内存树不自动续跑（状态可查），持久工作单 `/task resume` 恢复且已完成阶段不重跑（A 既有语义回归）。 | 真 SDK 委派（`pi_code_agent` 受控子会话）+ 工作单恢复夹具；执行槽计数断言。 |
| AC-7 → FR-7 | Given 同一主体的任务面板与另一主体的面板。When 走完创建→开始→依赖关联→阻塞→解除→进度记录→提交评审→退回→评论→附件→完成结算→到期动作，重载服务后查询，并做跨主体查询/更新。Then 全生命周期状态与时间线可核对；到期动作恰触发 1 次并推送原单聊（重复到期 0 重放）；跨主体查询与更新均为 0 数据 0 生效；重载后状态与附件引用可查，过期产物引用给明确回执；第 101 个活跃任务拒建（缺省 100）。 | 管理员单聊与终端真实装配 + 假时钟 + 重启夹具；双主体断言。 |
| AC-8 → FR-8 | Given 同一文件与执行契约（写文件→执行命令→读回）与 local/Docker 两后端、无镜像与停 daemon 两故障态。When 同契约分别在两后端执行；显式 Docker 下 daemon 不可用；`/status` 与 `doctor` 查询；空闲超 TTL；删除工作区后 prune；宿主进程重启后复检。Then 同契约在两后端行为等价（结果与路径语义一致）；daemon 不可用回明确 Docker 失败状态且 local 执行 0 次、无静默切换（BR-005）；`/status`/`doctor` 列出可用后端与降级原因（gate-only、镜像缺失、daemon 不可用等）；闲置容器被 stop 不 rm（文件保留）、prune 只删工作区消失的容器、重启后运行中容器被收养且闲置计时重置。 | 本地 Docker 可用环境实跑 + fake runner 单测双轨（既有模式）；`/status`、`doctor --tools` 输出核对。 |
| AC-9 → FR-9 | Given B 交付分支与 A 验收基线回归清单。When 跑 T2 全量 + T3 真 SDK e2e 双入口，并按入口授权矩阵抽查全部工具可见性。Then `/code` 三引擎、`a2a_call`/入站 A2A（名单外 -32602、Bearer、回环规则）、`/task` 全命令族、定时（试跑门禁/同发生键认领一次/投递状态机）、附件流程、内部分析 0 工具、群聊 0 工具、普通单聊矩阵全部保持 A 验收行为（0 个新回归失败；A GATE3 已定性的四签名测试资产问题按其定性延续，不计为本批新回归失败）；新工具可见性符合矩阵（越权入口声明数 0）；未启用配置下连接/进程/容器计数 0，启用后按 NFR-4 回收。 | `npm test` 全量 + T3 e2e + 装配级断言（工具可见性 + 系统提示）；fake transport 目标计数、容器/连接计数。 |

### AC-1/2/3 受管管道对账（沿用 A 契约）

B 新增的文件、作业、代码执行、搜索、MCP、委派、面板动作全部经 A 的 `tool-invocation` 受管管道：每次调用有宿主 `callId`，需审动作有真实 `approvalId` 关联，免审/老路径记 `not_applicable`；审计事件（requested/approval_requested/approval_decided/started/settled）经 `doctor --tool-audit <callId>` 可对账，终态唯一且与回执一致；授权产物经 `tool_result_read`/`/result` 按主体分页回读，越权 0 数据。抽验覆盖 AC-1～AC-3、AC-5（MCP 写工具）、AC-6（委派子任务）、AC-7（到期动作）至少各 1 例。

### B 入口授权矩阵（AC-4/5/6/7/9 的可见性判定基准）

| 入口 | R03 文件/作业/代码执行 | R04 搜索/提取 | R06 MCP | R07 委派/面板 | R08 后端 |
|---|---|---|---|---|---|
| 管理员单聊 | 经 `pi_code_agent` 委派间接使用；面板可用；搜索/提取可用 | `web_search`/`web_extract` 按 `tools.groups.web` | 按启用 server 与曝光档位 | 委派发起 + 面板 | 运营者配置生效 |
| 终端操作员 | 同上（无人审通道时需审动作拒绝，沿用 A） | 同管理员单聊 | 同管理员单聊 | 同管理员单聊 | 同上 |
| 普通单聊 | 0（仅既有白名单 bash；`TOOLS_FOR_ALL_USERS` 语义不变） | 0 | 0 | 0 | 不适用 |
| 群聊 | 0 | 0 | 0 | 0 | 不适用 |
| 编码子会话/工作单 | 工作区七工具 + 作业 + 代码执行（宿主分配范围） | 0（除非父任务显式授权，默认 0） | 0（B 不向子会话注入 MCP） | 经工作单编排间接 | 继承任务后端 |
| 本机定时/企微工作流 | 白名单 bash（不变） | 仅既有 `fetch_url`（`web_search` 不注入） | 0 | 0 | 不变 |
| 入站 A2A/内部分析 | 0（skill 名单不变） | 0 | 0 | 0 | 不适用 |

## 5. 边界与异常场景

- **参数与空值**：路径越界/绝对路径/`..`/符号链接逃逸、空查询、空补丁、不存在的作业/面板/子任务 ID、伪造 `mcp__` 前缀工具名（该前缀仅宿主注册）、越权 server 名——一律可定位拒绝、0 执行、不泄漏他主体路径。
- **并发与竞态**：同文件并发受管写（版本检查 CAS，后写者拒并要求重读）；同工作区双委派（workspace 锁排队→暂停→resume，沿用 BRD-005 语义）；面板并发修订（期望修订 CAS 最多接受 1）；作业 stop 与自然完成竞争（先落定者胜，迟到回调只做清理不覆盖终态）；MCP 工具变更与在途调用并发（按调用开始时的声明快照结算，变更后旧声明按 AC-5 失效）。
- **失败与部分完成**：MCP 连接失败/超时只影响对应 server（其他能力继续可用）；Docker 失败明确该后端失败；补丁任一 hunk 失配零部分应用；检查点写入失败时该次受管写入拒绝（fail-closed，不出现「已写无快照」）；作业输出落盘失败回退纯截断不阻塞（沿用 spillover 语义）；面板持久化失败该次变更不生效并回执；委派子任务失败保留其独立状态与原因码。
- **权限与撤权**：运行中撤权以宿主权威状态生效后下一次调用为界（沿用 A）；退出会话后作业与面板归属仍绑定原主体，按 NFR-4 到期回收；委派树随父任务取消整体中止；停用的 MCP server/搜索提供方旧 schema 即时失效。
- **资源与编码**：全部分页/截断按 UTF-8 字节与码点边界；文件名长度与保留名拒绝；SD 写入有界（检查点淘汰、输出环形缓冲、产物 TTL、面板留存上限）。
- **通道断连**：MCP HTTP 断连交 SDK 退避重连，期间调用返回明确失败；企微瞬断不影响本机执行结算，投递结果按通道回执独立记录（沿用 A 终态语义）；外部引擎（/code claude|agy）边界不变。

## 6. 范围外与来源对账

B 包含 R03 全部、R04 的搜索与提取、R06 的 stdio/Streamable HTTP 受控装配、R07 的有界委派与本地面板、R08 的 local/Docker。以下条目保留依赖与验收入口，实现与签收留 C 批；外部写入、购买、推送 Git、变更主检出分支、真实企微媒体投递沿用 A 任务约束，不在本批授权范围。

| BRD / 清单分段 | 对账与 C 批待签收 |
|---|---|
| R04：`browser_exec`/`browser_cdp`/`browser_dialog`/`browser_vault`、`x_search`、登录态与凭据保管 | C 按选配浏览器后端与外部账户逐动作签收；B 只做公开网页搜索/提取。 |
| R05：全部 GUI/桌面/预览/引导条目 | C 签收；B 延续 NFR-1 零桌面进程。 |
| R06：旧 SSE 传输、OAuth、`list_resources`/`read_resource`/prompts、事件订阅、elicitation、sampling、`manage_connections`/`manage_catalog`、连接器动态工具、66 项可选 MCP manifest 逐账户签收 | C 按适配器与真实账户逐项签收；B 的受控 stdio/HTTP 证据为前置接缝。 |
| R07：`message_agent` 跨代理消息、Discord、`kanban_schedule` 周期调度、跨主体协作者共享面板 | C 或后续批次；B 的 `kanban_schedule` 语义收敛为一次性到期动作（Q-4），跨主体共享默认关闭（Q-6）。 |
| R08：`ssh`/`modal`/`daytona`/`vercel_sandbox` 及托管变体 | C 按远端适配器逐项签收连接、授权目录、取消与回收。 |
| R03：`execute_code` 脚本内回调宿主工具的 RPC 内核、`process_manage` 跨主体 handoff | 默认范围外（Q-1/Q-7），如 GATE1 仲裁纳入再补 FR/AC。 |
| 清单「工具组选择」上游组合、批处理概率分布、托管网关、额外提供方 | 按其关联能力随对应批次签收；B 的组配置仍只能在已授权集合内选择。 |

## 7. 待确认问题

| ID | 问题 | 建议默认方案 |
|---|---|---|
| Q-1 | `execute_code` 脚本内回调宿主工具（Hermes RPC kernel）是否纳入 B？ | 不纳入：需常驻内核进程与工具回调面，与 2 GB 内存预算和最小攻击面冲突；B 的代码执行 = 门禁链脚本 + 结构化结果，脚本 I/O 与子进程受同等约束。若上游要求，仅按只读工具白名单追加并升档评审。 |
| Q-2 | `web_search` 首发提供方与配额（BRD D4 未决）？ | B 交付可替换 provider 接口 + 受控本地/fake 实现完成验收；真实云 provider（Brave/Exa/Tavily/Perplexity/SearXNG/DDGS 等）按可用账户由运营者配置并按 Q-2（A）边界签收，不绑定某一家。 |
| Q-3 | 后台作业入口是否开放到管理员聊天侧（聊天 bash 目前前台 120 s）？ | 不开放：作业管理仅编码子会话/工作单（与 workspace 绑定）；聊天侧自由后台 shell 会扩大白名单外执行面，维持现状。 |
| Q-4 | `kanban_schedule` 的调度语义范围？ | B 收敛为「一次性到期动作」（提醒或状态流转），复用既有调度域一次性触发；周期调度随 C。 |
| Q-5 | MCP 工具在目录中的组归属？ | 每个受管 MCP 工具在目录有稳定 ID、来源 server、可用状态（诊断可见）；缺省归入 `agents` 组、允许 server 配置声明组覆盖——具体映射由 02 架构细化，诊断可见性是本批硬要求。 |
| Q-6 | 任务面板是否需要跨主体协作者共享？ | 默认不共享（每 Bot+主体私有），协作者权限模型留 C；BRD「协作者权限约束」在 B 以「所有权约束 + 0 跨主体」验收。 |
| Q-7 | `process_manage` 的跨主体 handoff 交接是否纳入 B？ | 不纳入：作业所有权随创建主体，跨主体 0 数据；交接涉及所有权转移授权，留后续批次。 |
| Q-8 | 检查点/作业/面板的缺省额度（20 份/64 MiB、512 KiB、100 任务、30 天）与并发缺省（4/2/4）是否合适？ | 作为可逆缺省进入 GATE1 评审，按 Pi 4 实测（Q-3/A）调整；全部可配置、schema fail-closed。 |

## 8. 影响面与现状证据

现状核对基于 B 代码工作树（`feature/002-tools-common-operations` @ `e2a1bc7`，含 A 全部提交）只读抽查。

### 8.1 与 A foundation 的复用/增量边界

| A foundation 资产（已验收） | B 复用方式 | B 增量 |
|---|---|---|
| `src/agent/tool-catalog.ts`（目录、组、四态+conflict/factory_only、`tools.groups` 投影）、`tool-discovery.ts`（`tool_search` 按需披露） | 新工具（搜索/提取/MCP/面板/作业接口）注册进目录与曝光投影；组语义不变 | 无需改组定义；MCP 工具组归属映射（Q-5） |
| `src/agent/tool-invocation.ts`（受管调用、审批绑定、唯一终态、`digestOf`）+ `src/chat/approval.ts`（pendingKind 双轨） | 全部新工具的执行段收口进受管管道；MCP 写工具/检查点回退/到期动作按副作用判定出卡 | 新动作的 `prepare`/`ActionPlan` 适配 |
| `src/infra/tool-audit.ts`（三审计门+轮转）、`tool-results.ts`（8 KiB 分页/TTL/配额）、`redact.ts`、`src/infra/spillover.ts`、`src/config/durable-write.ts` | 作业输出溢出、委派/面板/搜索/MCP 结果留存与脱敏直接复用 | 作业环形缓冲、检查点存储两个新增有界存储 |
| `src/chat/tool-assembly.ts`/`host-tools.ts`（受管包装、授权范围）、`trustFor`/`chatToolsFor` 单点 | 新工具经同一装配注入与守卫 | 矩阵扩展项（搜索/MCP/面板入口） |
| `src/chat/coding-agent.ts`（`pi_code_agent`、workspace 锁、skill 注入）、`src/chat/task-workorder.ts`（BRD-005） | 委派树与跨重启续办直接复用 | spawn/list/steer/stop/continue 的显式子任务接口与并行度控制 |
| `tools/coding-exec.ts`（门禁链+进程内核）、`coding-backend.ts`（local/Docker、idle sweep、pruner）、`coding-sandbox.ts`（bwrap 视图层，`MINIPIBOT_SANDBOX=auto`） | R08 的执行面全部复用，门禁链对全部后端一致 | 作业接口（后台化）、`/status`/`doctor` 后端解释项 |
| `tools/fetch-url.ts`（SSRF 校验、重定向/字节/字符上限、`extractReadableText`） | `web_extract` 的执行内核 | provider 抽象 + `web_search` 新增 |
| `src/ops/workflow-runs.ts`/`cronjob-manage.ts`/`workflow-scheduler.ts`、`src/channel/a2a-server.ts`、`tools/agent-calls.ts` | 回归保住（AC-9）；面板到期动作经调度域 | 面板→调度的一次性触发适配 |
| SDK 1.7.0 `createMcpExtension`（stdio+Streamable HTTP 缺省传输、`loadConfig` 覆盖、曝光档位、`startupWaitMs`） | 显式挂载 + `loadConfig` 限定 Bot 自有配置 | server 配置段、目录注册、停用撤权失效的宿主守卫 |

### 8.2 涉及模块/文件

| 模块/文件（工作树相对路径） | B 的差异 |
|---|---|
| `tools/pi-coding.ts` | 工作区工具增补：补丁应用、版本检查+检查点、后台作业接口（FR-1/2） |
| `tools/coding-exec.ts` / `tools/coding-backend.ts` | 作业后台化与执行槽数；R08 能力披露与解释项（FR-2/3/8） |
| 新增 `tools/web-search.ts`（或等价） | 搜索 provider 抽象与缺省受控实现（FR-4） |
| 新增 `src/chat/mcp-assembly.ts`（或等价） | `createMcpExtension(loadConfig)` 显式挂载、server 配置、目录注册、生命周期守卫（FR-5） |
| `src/chat/coding-agent.ts` | 子任务显式接口（spawn/list/steer/stop/continue）与并行度（FR-6） |
| 新增 `src/chat/task-panel.ts`（或等价） | 面板存储、状态机、到期动作、所有权约束（FR-7） |
| `src/agent/session.ts` / `src/chat/assembly.ts` / `src/chat/tool-assembly.ts` | 新工具注册、入口矩阵投影、MCP extensionFactory 接线 |
| `src/config/config.ts` / `runtime-config.ts` | 新配置键（mcp.servers、web.search、jobs/作业并发、panel、检查点、委派并行度）schema 与热加载分类 |
| `src/ops/doctor.ts` / `/status` 命令 | 后端可用性与降级原因解释（FR-8）、目录诊断沿用 |
| `src/ops/serve.ts` / `src/cli/cli.ts` | 双入口接线回归与新命令注入（AC-9） |
| `src/infra/tool-results.ts` / `spillover.ts` / `redact.ts` | 作业环形缓冲与检查点存储接入既有有界保留体系 |
| `test/` 镜像布局 + `test/e2e.test.ts`、`test/assembly.test.ts` | 新工具装配级断言（可见性 + 系统提示）与 T3 纳入 |

不改：A 批 `docs/specs/001-tools-foundation/**` 与 `.eases/001-tools-foundation/**`、`docs/brd/**`、`memory/**`、`docs/specs/_pipeline-state.md`、任何既有安全门禁语义。

## 9. 风险档评估

**结论：维持 TRACK=brd、DOMAIN_ID=001-tools（归属正确，复用 A 的工具领域）；风险档由初判 Standard 升级为 Strict（只升不降）。** 信号证据：

1. **安全**：R03/R08 扩展执行面（后台进程、代码执行、Docker 容器生命周期），R06 引入外部 MCP 服务工具调用（返回值按输入资料处理、命名空间授权），各入口授权矩阵扩展——与 A 判 Strict 的「跨入口授权、安全边界」同类信号（A 01 §9）。
2. **跨系统**：MCP stdio/HTTP 外部服务、网页搜索外部提供方、委派远端 A2A agent。
3. **不可逆/数据安全**：补丁与回退作用于真实用户工作区文件，失配处理与检查点失败路径涉及数据损坏风险；进程必杀影响运行中作业。
4. **一致性**：委派树取消传播与执行槽释放、实例回收与认领、唯一终态要求事务性结算（A 管道复用降低但不清除该风险）。

最大风险：新执行面（作业/Docker/MCP/委派）绕过或弱化既有门禁、审批与撤权失效语义，或补丁/回退损坏用户文件。对策已内嵌：全部新工具强制经 R02 受管管道（AC-1～AC-7 对账）、fail-closed 不回退（AC-8）、入口矩阵回归（AC-9）、有界资源与回收（NFR-1/3/4）。文档与身份存主检出；代码与验证将在预准入的 `feature/002-tools-common-operations` 工作树执行。
