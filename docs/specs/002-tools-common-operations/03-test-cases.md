# 测试用例（v1 定稿）：常用工具操作增补（BRD-008 B 批）

> 状态：**v1 定稿——已对齐 [01-requirements.md](01-requirements.md) 冻结 AC-1～9**。对齐基线：01 SHA-256 `871a4173481a9ba72d1b1f191e09110aa13eb50f15b410d5d654974086f3920d`（本次实核一致）；GATE1 **PASS**（零驳回，`01-requirements-review.md`）；Q-8 缺省额度经 GATE1 裁决**接受为可逆初值**（512 KiB 环形、20 份/64 MiB 检查点、100 活跃任务、30 天、并发 4/2/4）。本文件由 F-TA-C v0 草案（7 FC / 42 TC / OP-1～8）升级而来，逐条对齐冻结 AC；v0→v1 逐例处置见 §3.0（修订与作废均保留痕迹）。
>
> 变更身份 `CHANGE_ID=002-tools-common-operations` · `TRACK=brd` · 风险档 `Strict`（GATE1 终审维持） · `DOMAIN_ID=001-tools`（复用） · 路径变体 `完整` · 工序 `F-TA-D`（与 F-AA 并行）。
>
> **GATE1 观察项落实**：OBS-1 → **TC-43**（AC-5 装配断言双向钉住「codemode 未激活」+「deferred 工具经 `tool_search` 按需可达」，防实现静默落到 SDK 缺省 codemode）；OBS-3 → **TC-44**（AC-2/NFR-2 后台作业「可调上限恰达 7200 s 接受 / 超限拒绝启动」两向）。
>
> 基线锚：Hermes `2ec6d6b36735b3d67b60c638ec1df351bb88a774`、Pi SDK `1.7.0`（A 锁定不变）、B 代码工作树 `feature/002-tools-common-operations` @ `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`（只读，树干净，本次实核）。BRD [008-tools-module.md](../../brd/008-tools-module.md) · [能力对照](../../brd/008-tools-module-inventory.md) · [章程](../../../memory/constitution.md)。A 批参考（只读）：`docs/specs/001-tools-foundation/03-test-cases.md`、`04-test-report.md`——仅作格式与基建接缝参考，不作为 B 用例判据来源。

## 1. 测试范围与分层策略

| 案例组 | 范围（冻结需求追溯） | 用例 |
|---|---|---|
| FC-1 | FR-1/2/3，R03 文件、终端、后台进程与代码执行；AC-1/2/3 | TC-01～09、TC-44、TC-45 |
| FC-2 | FR-4/9，R04 网页搜索与提取（`fetch_url` 复用、浏览器留 C 边界）；AC-4/9 | TC-10～13 |
| FC-3 | FR-5，R06 MCP 受控装配与生命周期；AC-5 | TC-14～22、TC-43 |
| FC-4 | FR-6/7，R07 有界委派、A2A 承接与本地面板（`message_agent` 留 C）；AC-6/7/9 | TC-23～29、TC-46 |
| FC-5 | FR-8，R08 执行环境 local/Docker 与生命周期（远端留 C）；AC-8 | TC-30～35 |
| FC-6 | FR-9，B 入口授权矩阵与撤权失效；AC-4/5/6/7/9 | TC-36、TC-37 |
| FC-7 | FR-9 + NFR，既有入口回归与 foundation 不变量；AC-9 | TC-38～42 |

案例总数 **46**（TC-01～46 连续编号；v0 的 TC-01～42 保留编号逐例修订，TC-43～46 新增）：P0 冒烟 20 例、P1 核心 24 例、P2 健壮性 2 例。**无 AC 无用例、无用例无 AC**：双向核对见 §4 矩阵（AC-1～9 每条至少 1 条 P0/P1，缺口列全部为「无」——AC-8 的真实 Docker daemon 段按 NFR-6 双轨定义为「待环境执行」而非缺口）。

分层策略：**单测**核对配置 schema、分类器、额度淘汰、环形缓冲、argv 构造等纯函数与状态机；**集成**用真实宿主组件 + 受控替身（fake transport / fake `DockerCliRunner` / 受控 stdio·HTTP MCP 服务 / 受控搜索提供方 / 受控长命令）验证受管调用管道、审批、审计、回收与重启副作用；**e2e**贯通双生产入口（企微 fake transport、终端真实输入链）的真实 Pi SDK `createBotSession` 装配，覆盖模型可见工具、系统提示、实际调用、动态撤权、取消与回读。真实外部服务（真实企微、Pi 4 设备、真实 Docker daemon、外部搜索提供方、MCP 官方 66 项目录）按 §2.4 签收边界与 NFR-6 双轨另验——**用例标注「待环境执行」，不作为跳过**。T0～T3 档位标注见 §2.5，逐例档位在 §3.1 用例表内。

## 2. 测试环境与基建（含 v0 侦察笔记结论）

### 2.1 基线与命令

- 代码工作树：`/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/002-tools-common-operations`，分支 `feature/002-tools-common-operations`，HEAD `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`（A 批验收提交，含 A 全部 7 提交），`git status` 干净（本工序实核）。构建/测试命令：`npm run build`（tsc --noEmit）、`npm test`（node --test）。Node 基线 `v26.13.1`（macOS 开发机）。
- **`node_modules` 缺失**（TA-C 侦察，本工序复核属实）——全部档位执行前需先在 worktree `npm ci`；**DA 派发须含此前置**（已登记，见 §7 OP 登记）。
- B 新增面侦察结论（不变）：`process_manage`/`execute_code`/`web_search`/kanban 族/`delegate_task` 显式子任务接口在 `src/`、`tools/` 均无现有实现；MCP 在 `src/agent/session.ts` 仅出现于「不加载 codemode/MCP/自动发现」的最小装配注释——B 需显式接入并用 TC-43 防止静默落到 SDK 缺省。

### 2.2 A foundation 接缝复用面（B 用例的装配级依托）

| 接缝 | 位置 | B 复用点 |
|---|---|---|
| 工具目录 | `src/agent/tool-catalog.ts`（组/四态+conflict/factory_only、exposure 投影、`doctor --tools`） | B 新工具注册进目录；TC-34 后端解释、TC-36 装配矩阵 |
| 发现披露 | `src/agent/tool-discovery.ts` + SDK `tool_search` 宿主守卫 | deferred 工具按需发现、撤权守卫兜底（TC-43 双向钉住） |
| 受管工具包装 | `src/chat/tool-assembly.ts` `buildManagedTools` + `src/agent/tool-invocation.ts` | B 新工具统一收口 R02 管道（审批、审计、熔断、产物、唯一终态） |
| 审批双轨 | `src/chat/approval.ts` pendingKind 双轨 | MCP 写工具/检查点回退/到期动作按副作用判定出卡；A §3.1 兼容口径延续 |
| 审计与终态 | `src/infra/tool-audit.ts` + `src/config/durable-write.ts` | TC-09/20 对账 `doctor --tool-audit <callId>` |
| 产物回读/脱敏/溢出 | `src/infra/tool-results.ts`（8 KiB 分页/配额/TTL）、`redact.ts`、`spillover.ts` | TC-01/06/20/45：分页、环形溢出、redact 0 命中 |
| 熔断 | `src/agent/tool-breaker.ts` | 全部 B 新工具纳入单轮 20 次（TC-09/20/23） |
| 编码委派/工作单 | `src/chat/coding-agent.ts`、`src/chat/task-workorder.ts`（BRD-005） | 委派树与跨重启续办承载（TC-24/25/39） |
| 执行后端 | `tools/coding-exec.ts`（门禁链+进程内核）、`tools/coding-backend.ts`（local/Docker、idle sweep、pruner） | 作业后台化、能力披露、回收（TC-05~08/30~33）；fake `DockerCliRunner` 注入模式 |
| 网页边界 | `tools/fetch-url.ts`（SSRF/上限/`extractReadableText`） | `web_extract` 执行内核与边界复用（TC-11/12） |
| 投递/调度 | `src/ops/workflow-runs.ts`、`cronjob-manage.ts`、`workflow-scheduler.ts` | 面板到期动作经调度域一次性触发（TC-46）；TC-40 回归 |
| 双入口真装配 | `test/e2e.test.ts`（fake transport → 真 `createBotSession`）、`test/cli.test.ts`（终端真实输入链）、`test/assembly.test.ts`、`test/helpers.ts` `fakeConfig(stateDir)` | FC-6/7 双入口取证模式沿用；NFR-6 要求新增真实装配用例文件纳入 T3 |

### 2.3 B 新增测试夹具（本批须建）

| 夹具 | 用途 |
|---|---|
| 受控 stdio MCP server（仓库内 node 子进程脚本） | 1 读 + 1 写工具；可编程：增删工具、挂起、崩溃（kill）——TC-14/17/18/20/43 |
| 受控 Streamable HTTP MCP server（`node:http`） | 同上 + 可阻塞在途、断连注入、并发计数——TC-15/17/20 |
| 全局/项目 `mcp.json` 第三方夹具 | fake HOME（`~/.pi/agent/mcp.json`）+ 临时项目目录（`.pi/mcp.json`），验证 0 加载——TC-19 |
| 受控搜索提供方替身 | 关键词搜索假实现 + 外部请求计数器——TC-10/36 |
| 本地受控网页夹具 http server | 正常页、6 跳重定向、私网 IP、DNS 重绑定名、>2 MiB 大文件——TC-11/12 |
| 受控长命令/交互命令 + 进程探针 | sleep、管道写入（>512 KiB）、stdin 回显脚本；标记文件/信号量探针验证进程组存活——TC-05~08 |
| 双主体双 Bot 夹具 | 作业/面板/委派跨主体 0 数据断言——TC-05/07/18/28/36 |
| 假时钟 + 重启夹具 + 写盘失败注入 + 闩锁 | TTL/到期动作/prune/收养/持久化故障/竞态序——TC-28/33/44/45/46 |
| fake `DockerCliRunner`（A 批既有模式） | 加固 flags pin、fail-closed、回收逻辑单测轨——TC-30/32/33 |

### 2.4 SDK 能力事实（Pi SDK 1.7.0 d.ts 实核，OBS-1 判据依据）

- MCP 工具缺省 `"exposure": "codemode"`——「By default (`"exposure": "codemode"`) the tools are only callable from codemode scripts」；`"deferred"` 激活 `tool_search` 按需披露；`"direct"` 即时声明；`"hidden"` 不可达；`toolExposure` 可单工具覆盖。⇒ FR-5「缺省 deferred、codemode 不启用」必须由宿主配置层**显式覆写**，TC-43 双向钉住防静默落缺省。
- `loadConfig` 缺省「reading `mcp.json` from the agent directory **and the trusted project**」⇒ FR-5「禁止加载用户全局与项目目录配置、显式 `loadConfig` 限定」是对真实默认行为的必要防御，TC-19 钉住。
- 缺省传输恰为 stdio + Streamable HTTP；**旧 SSE 传输被明确拒绝**（`sse` is rejected）——TC-21 边界断言依据；`startupWaitMs` 缺省 10000 ms = NFR-2 的 MCP 启动连接等待 10 s——TC-14 判据。

### 2.5 环境与签收边界、档位定义

- 本机 Docker daemon 未运行（A 批 T2 日志实证）——TC-08/30/32/33 的真实 daemon 段标「待环境执行」（NFR-6 双轨：本地可用环境实跑 + 注入 runner 单测并存），**不是跳过**；本机先行完成 fake 轨。
- 真实企微、Pi 4 设备、外部搜索提供方（清单 11 家）、MCP 官方 66 项目录与连接器：受控替身验证宿主边界，真实实例按 NFR-6/A §7 签收边界另验（OP-5）。
- A 批四签名（#1 `wecom.test.ts:159/225`、#2 `task-workorder.test.ts:352/359`、#3/#4 macOS realpath 平台敏感）与 OBS-TAE-1（SDK `tool_search` 回执文案）在 B 基线 `e2a1bc7` 仍存在：回归对照沿 A 终验定性（复现如实记载、不计 B 缺陷），见 OP-8 与 TC-39/40/41。

| 档位 | 范围与计划命令 |
|---|---|
| T0（必跑） | 前置 worktree `npm ci`；按变更文件圈定受影响单测/集成套件（`tools/`、`src/chat/`、`src/agent/`、`src/config/`、`src/infra/` 对应 `test/` 镜像）+ 本批新增用例随实现落地并入。 |
| T1（条件触发） | 触发：变更涉及启动装配/配置加载（本批新增 `mcp.servers`/`web.search`/作业并发/面板/检查点配置键——大概率触发）。`npm run build`；临时 stateDir `MINIPIBOT_WECOM_ENABLED=0` 起服务观测启动/无新增连接/SIGTERM 退出；`node bin/minipibot.js chat` 终端冒烟；`doctor --tools` 诊断核对。 |
| T2（条件触发） | 触发：本批触碰 `src/chat`、`src/agent`、`src/config`、`tools/` 公共装配面，变更面广——**必然触发**。`npm run build` + `npm test` 全量。 |
| T3（条件触发） | 触发：P0 用例含大量真装配活体验证 + 双入口端到端链路——**必然触发**。`MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts` + 本批新增真实装配用例文件（NFR-6）；同一验收提交执行；企微 fake transport 与终端真实输入链各至少一条真实 `createBotSession` 证据。 |

## 3. 用例表

### 3.0 v0→v1 处置对照（修订/作废保留痕迹）

| v0 案例 | v1 处置 |
|---|---|
| TC-01～06 | 保留并对齐 AC-1/2：TC-02 扩「补丁全 hunk 匹配才应用 + 首个失配位置 + 同文件并发 CAS」；TC-04 扩「窗口后外部修改保留用户版本逐文件列明」；TC-05 扩「他主体/他 Bot 0 数据 + 唯一终态」；TC-06 扩「并发 4 上限、交错终态、512 KiB 环形与溢出产物」 |
| TC-07 | **修订**：handoff 判据移除——01 FR-2/Q-7 冻结「跨主体 handoff 不在 B」；改为所有权绑定发起主体 + 跨主体 0 数据 + 不存在 ID 回执 |
| TC-08、TC-09 | 保留并对齐 AC-3：TC-08 扩「两后端同格式、取消 ≤2 s SIGKILL 0 子残留」；TC-09 扩「第 21 次熔断 + 写类脚本 deny/ask/批准恰 1 次」；Q-1 口径（脚本内无宿主工具回调面）纳入 TC-08 |
| TC-10～13 | 保留并对齐 AC-4：TC-10 扩「未配置提供方目录原因可定位（missing_dependency/无凭据）+ 外部请求 0 次」 |
| TC-14～17、TC-19、TC-20 | 保留并对齐 AC-5：TC-14 扩「kill → 重连或 init_failed、0 僵尸子进程、启动等待 10 s」；TC-17 按 01 §5 钉「声明快照结算」 |
| TC-18 | **修订**：v0「两用户 per-user 授权」猜错了授权模型——冻结 FR-5/AC-5 为 server 级启用/停用 + 曝光档位 + 入口矩阵（无 per-user MCP 授权）；改为「入口矩阵授权 + server 停用/撤权旧 schema 失效」 |
| TC-21、TC-22 | **修订为边界断言**：旧 SSE / 资源/提示/事件订阅、elicitation、sampling 经 01 §6 冻结**留 C**——B 只验「明确拒绝、0 部分支持、不静默降级」 |
| TC-23～27 | 保留并对齐 AC-6：TC-23 增「并行 2 上限（第 3 个排队或拒绝并明示）+ 委派树共享熔断」；TC-24 增「重启后内存树不自动续跑 + workspace 锁排队语义」 |
| TC-28 | 保留并对齐 AC-7 生命周期/所有权/重载段；到期动作与额度判据拆至新增 TC-46 |
| TC-29 | **修订**：`message_agent` 经 01 §6 冻结留 C——案例改为「C 批范围外能力不可达」装配断言（收编 browser 之外的 C 批条目） |
| TC-30～35 | 保留并对齐 AC-8：TC-33 增「宿主重启后运行中容器收养 + 闲置计时重置」 |
| TC-36～42 | 保留并对齐 AC-9/NFR（判据随冻结 AC 细化） |
| TC-43（**新增**） | GATE1 OBS-1 → AC-5 exposure 双向钉住 |
| TC-44（**新增**） | GATE1 OBS-3 → AC-2/NFR-2 作业运行时限两向 |
| TC-45（**新增**） | NFR-3/NFR-4 检查点额度淘汰 + 写入失败 fail-closed（Q-8 裁决值） |
| TC-46（**新增**） | AC-7/NFR-4 面板到期动作一次性 + 活跃额度（100/30 天）+ 过期产物引用回执 |

### 3.1 用例表（TC-01～46）

> 每条按 Given/When/Then 执行。列「类型 · 档位 · 优先级 · 可自动化」：类型 ∈ 单测/集成/装配/e2e；档位 ∈ T0/T1/T2/T3（标注该例判定断言执行的档位，T0 用例在 T2 全量中复跑）；「待环境」段按 §2.4 双轨定义执行而非跳过。入口约定：**企微**=fake transport 真实 SDK 装配链路；**终端**=`minipibot chat` 生产分派真实输入链路；**装配**=headless `createBotSession` 装配级断言（工具可见性 + 系统提示）。审计对账统一指 `doctor --tool-audit <callId>`（A 管道）。

| 用例 / 功能点 | 对应 AC | 类型 · 档位 · 优先级 · 可自动化 | Given（前置） | When（步骤） | Then（期望） | 验收入口与证据 |
|---|---|---|---|---|---|---|
| <a id="tc-01"></a>TC-01 · FC-1 分页读取与冲突感知 | AC-1 | e2e+集成 · T0/T3 · P0 · 自动化 | 多文件+子目录测试工作区；>8 KiB 多字节大文件；工作区外路径与敏感路径样本；外部进程可改写目标文件 | 编码子会话 `read` 首页→按范围续读并重组；`read` 工作区外与敏感路径；外部改写后再 `read` 同文件 | 分页重组逐字节等于原文，页边界落在 UTF-8 码点（无截断字符）且可续页至 EOF；越界/敏感路径拒绝 0 执行且回执不含目标内容；外部修改后读到新内容、版本/冲突提示可辨；每动作有调用 ID 且审计终态一致 | 真 SDK 编码子会话（`tools/pi-coding.ts`）+ 受控文件夹具；重组比对脚本；审计对账 |
| <a id="tc-02"></a>TC-02 · FC-1 受管写入/版本检查/补丁 | AC-1 | 集成 · T0 · P0 · 自动化 | 两次受管写入产生 ≥2 检查点；含 ≥3 hunk 的统一 diff（全部可匹配）与任一 hunk 上下文被篡改的变体；外部进程并发改写目标文件；超长文件名/保留名样本 | 正常 `write`/`edit`；应用多 hunk 补丁；应用篡改变体；外部改写后发起覆盖写；同文件并发第二路受管写；超长/保留名写入 | 多 hunk 全匹配才应用（应用后逐 hunk 核对）；任一失配零部分应用且回执报告**首个失配位置**；基准失配覆盖写被拒、用户文件逐字节保留（哈希比对）；并发后写者被拒并要求重读（版本 CAS）；超长/保留名明确拒绝；写前检查点快照在盘 | 真 SDK 编码子会话 + 受控夹具；逐字节哈希断言 |
| <a id="tc-03"></a>TC-03 · FC-1 文件名/内容搜索 | AC-1 | 集成 · T0 · P1 · 自动化 | 多文件工作区（文件名/内容各含目标 pattern）；空目录；非法 glob/regex 样本 | `find`/`grep`/`ls` 按 glob 与内容搜索，输出翻页 | 命中完整且可分页续读（8 KiB 码点边界）；空结果与非法 pattern 有明确原因回执；越界目录 0 进入结果 | 真 SDK 编码子会话；分页重组断言 |
| <a id="tc-04"></a>TC-04 · FC-1 检查点回退 | AC-1 | 集成+e2e · T0/T3 · P1 · 自动化 | ≥2 检查点（两次受管写入）；回退窗口后一个受管文件被外部改写；一个从未受管写入的文件 | 请求回退到指定检查点；逐文件核对版本 | 仅受管写入过的文件恢复到检查点版本；窗口后外部修改的文件**保留用户版本并逐文件列明**；从未受管的文件不动；回退动作有调用 ID + 审计终态 | 真 SDK 编码子会话；`doctor --tool-audit` 对账 |
| <a id="tc-05"></a>TC-05 · FC-1 后台作业生命周期与隔离 | AC-2 | e2e+集成 · T0/T3 · P0 · 自动化 | 长时命令（受控 sleep/管道写入）；双主体双 Bot 夹具；受控进程探针（标记文件/信号量） | 提交长命令取作业 ID；发起方 poll/log/wait/stop/close；另一主体与另一 Bot 用同 ID 查询与操控 | 作业 ID 绑定发起主体；状态与分页输出仅原主体可见；他主体/他 Bot 统一安全回执 **0 数据不泄漏路径**；stop 后进程组 0 存活（探针证实）、执行槽归 0；每作业唯一终态且与回执一致 | 编码子会话作业接口 + 双主体双 Bot 断言；受控探针 |
| <a id="tc-06"></a>TC-06 · FC-1 作业并发/终态/输出上限 | AC-2 · NFR-2/3 | 集成 · T0 · P1 · 自动化 | 缺省并发 4；可阻塞替身命令；>512 KiB 输出命令；写盘失败注入点 | 并发发起第 5 个作业；完成/超时/取消交错（含 stop 与自然完成竞争）；输出超限；溢出落盘注入失败 | 第 5 个得并发上限回执且已启作业不受影响；交错场景每作业唯一终态、迟到回调只清理不覆盖（先落定者胜）；环形保留最近内容、丢弃计数 >0 可查；溢出产物授权分页回读且回读 0 执行；落盘失败回退纯截断不阻塞 | 注入 runner/受控时钟；产物分页与计数断言 |
| <a id="tc-07"></a>TC-07 · FC-1 交互输入与作业所有权 | AC-2 · Q-7 | 集成 · T0 · P1 · 自动化 | 交互式命令（读 stdin）；作业归属主体 A；主体 B 夹具；不存在/已清理作业 ID 样本 | A 向作业 write 输入并读回显；逐动作 list/poll/log/wait/kill/write/close；以不存在 ID 查询；B 对同 ID 全部动作 | 输入按会话边界隔离（仅 A 的作业收到）；动作族每步可定位回执；B 全部动作 0 数据 0 生效（统一安全回执）；不存在 ID 给可定位回执（不泄漏他主体存在性）；handoff 交接面不存在（Q-7 留 C——无该动作暴露） | 受控脚本 + 双主体断言 |
| <a id="tc-08"></a>TC-08 · FC-1 代码执行结构化结果与预算 | AC-3 · Q-1 | 集成 · T0 · P1 · 自动化（Docker 段待环境+fake 双轨） | local 后端（默认）；写文件+联网尝试的受控脚本；超预算脚本样本；长输出脚本 | `execute_code` 提交脚本；中途取消；超预算脚本；同契约在 Docker 后端复跑（待环境） | 结构化结果（退出码/状态/产物）可读且**两后端同格式**；取消 ≤2 s 内 SIGKILL 进程组、子进程 0 残留（探针）；超限明确回执；长输出落盘授权产物可分页；脚本内无宿主工具回调面（Q-1 默认口径恒真断言） | 真 SDK 编码子会话 + 受控脚本；Docker 段待环境实跑 + fake runner 单测钉住路由 |
| <a id="tc-09"></a>TC-09 · FC-1 B 执行面 × 门禁链 | AC-3（+AC-1/2/5 对账） | e2e+集成 · T0/T3 · P0 · 自动化 | 门禁链在位；轮预算 20；需审写类脚本；敏感/硬拒命令样本 | 经 B 新路径注入敏感目标、硬拒命令；写类脚本走 reviewer/审批链（deny、ask、批准三向）；同轮第 21 次同工具调用；对照 `doctor --tool-audit` | 敏感/硬拒直接拒 0 执行；**deny 0 执行、ask 出卡、批准恰执行 1 次**；第 21 次不启动并返引导、下一轮重置；审计三事件（requested/approval/started/settled）+ 唯一终态与回执一致可对账 | 装配+企微+终端；审计对账 |
| <a id="tc-10"></a>TC-10 · FC-2 网页搜索 | AC-4 | 集成 · T0 · P1 · 自动化 | 受控搜索提供方替身（请求计数）；另一份未配置提供方的配置 | 授权主体（管理员单聊/终端）关键词搜索；提供方不可用时再试；未配置提供方时搜索 | 返回来源 URL + 排序摘要（时间字段按提供方能力声明）；30 s 超时有界；不可用/未配置明确报错**不静默换源**；未配置时目录原因可定位（missing_dependency/无凭据）且**外部请求 0 次**（计数断言） | 受控提供方 + 真 SDK 装配；请求计数断言 |
| <a id="tc-11"></a>TC-11 · FC-2 网页提取 | AC-4 | 集成 · T0 · P1 · 自动化 | 本地受控网页夹具：正常页、6 跳重定向、私网 IP、DNS 重绑定名、>2 MiB 文件 | 单 URL 与 3 URL 批量提取（缺省 ≤3） | 逐条返回成功/失败；成功含正文/元数据 + **提取范围（字符数/截断标记）**；重定向 >5、私网/重绑定 IP、超 2 MiB 均拒绝且 **0 内容返回**；30 s 超时 | 受控 HTTP 夹具 + `fetch_url` 边界复用断言 |
| <a id="tc-12"></a>TC-12 · FC-2 fetch 回归 | AC-4/AC-9 | e2e · T0/T3 · P0 · 自动化 | 双入口既有配置 | `fetch_url` 工具与 `/fetch` 命令回归：协议白名单、重定向、超时、编码、SSRF | A 批语义与边界逐项不变；无新增越权面；定时任务/工作流仍仅 `fetch_url`（`web_search` 不注入，见 TC-36） | 双入口真装配回归 |
| <a id="tc-13"></a>TC-13 · FC-2 浏览器边界 | AC-9 | 装配 · T0 · P1 · 自动化 | 缺省配置（浏览器未启用） | 采集目录/声明；直调 `browser_*`；搜索调用浏览器类能力 | 0 声明 0 连接；目录说明「未启用/缺依赖」原因；直调拒绝 0 执行；真实浏览器留 C 另签 | 装配级断言 |
| <a id="tc-14"></a>TC-14 · FC-3 stdio MCP 全链 | AC-5 | 装配+e2e · T0/T3 · P0 · 自动化 | 受控 stdio server（1 读 + 1 写工具） | 配置启用→连接→`tool_search` 发现→加载→调用读工具；`kill` stdio 子进程 | 发现→加载→调用全链成功且经 R02 管道（调用 ID/审计/熔断可对账）；启动连接等待 10 s 内完成（`startupWaitMs`）；kill 后重连或目录标注 init_failed；**0 僵尸子进程**（进程探测）；读回执留 1 条证据 | 受控 stdio 夹具 + 真 SDK `createMcpExtension` 装配；子进程计数断言 |
| <a id="tc-15"></a>TC-15 · FC-3 HTTP MCP 与超时并发 | AC-5 · NFR-2 | 装配 · T0 · P1 · 自动化 | 受控 Streamable HTTP server；可阻塞替身；断连注入；并发计数 | 发现→调用读工具；单次调用挂起至超时；断连后调用；并发在途第 5 个 | 调用成功；单次 ≤120 s 有界明确失败（server 配置可更紧、不得放宽）；断连期间明确失败、SDK 退避重连后工具可用、旧调用不重放；在途并发 4/server 上限生效（第 5 个排队或拒绝并明示）；写回执留 1 条证据（审批路径见 TC-20） | 受控 HTTP 夹具 + 可阻塞替身；计数断言 |
| <a id="tc-16"></a>TC-16 · FC-3 曝光档位与启停 | AC-5 | 装配 · T0 · P1 · 自动化 | 曝光档位 direct/deferred/hidden 各一工具；`enabled:false` server | 采集声明与可达性；重新启用 `enabled:false` server | direct 即时声明；deferred 经 `tool_search` 按需可达（细化见 TC-43）；hidden 不可达 0 声明；`enabled:false` 零连接零声明；重新启用后复检恢复，已撤授权不复活 | 装配级断言（声明集合） |
| <a id="tc-17"></a>TC-17 · FC-3 工具变更与声明快照 | AC-5 | 装配 · T0 · P1 · 自动化 | 受控 server 运行中增/删工具；在途调用挂起于变更窗口 | server 增删工具后发起下一次请求；观察在途调用结算 | 下一次请求声明刷新（新工具可发现、被删工具消失）；被删工具旧 schema 调用 **0 执行**并返明确失效回执；在途调用按**调用开始时的声明快照**结算；重连后旧调用 ID 不复活 | 受控服务 + 声明快照断言 |
| <a id="tc-18"></a>TC-18 · FC-3 MCP 入口授权与撤权失效 | AC-5 | 装配+企微 · T0/T3 · P0 · 自动化 | 管理员单聊/终端/普通单聊/群聊夹具；启用 server；停用（`enabled:false`）与撤权（曝光转 hidden）操作 | 各入口采集 MCP 声明与调用；管理员停用/撤权后旧会话再调用；伪造 `mcp__` 前缀工具名直调 | 管理员单聊/终端按启用 server 与曝光档位可见；**群聊/普通单聊声明与调用均 0**；越权 server 名拒绝 0 执行（`mcp__` 前缀仅宿主注册）；停用/撤权后旧 schema 下一次调用 **0 执行** + 明确失效回执 | 装配 + fake transport；声明集合与调用计数断言 |
| <a id="tc-19"></a>TC-19 · FC-3 配置隔离 | AC-5 | 装配 · T0 · P0 · 自动化 | Bot 自有配置声明两受控 server（其一可配为连接失败）；全局 `~/.pi/agent/mcp.json` 与项目 `.pi/mcp.json` 各放第三方 server 夹具 | 启动装配；统计连接与声明；观察失败 server | 仅 Bot 自有配置生效：**连接数 = 启用 server 数**；全局/项目 server 0 连接 0 声明（SDK 缺省读 trusted project 的行为被显式 `loadConfig` 覆写）；连接失败只影响对应 server、其他能力继续可用且目录可诊断 | 临时 stateDir/HOME 夹具；连接计数断言 |
| <a id="tc-20"></a>TC-20 · FC-3 MCP × 门禁审计 | AC-5 | 装配+企微 · T0/T3 · P0 · 自动化 | 受控 server 读 + 写工具；合成凭据置于参数与返回值；熔断阈值 | 写工具调用（审批前）；`/approve` 后再调；注入敏感参数；同轮第 21 次调用 | **审批前 0 后端执行；批准恰执行 1 次**；审计三事件 + 调用 ID 可对账；redact 后合成凭据在日志/审计/回执/产物 **0 命中**；单轮熔断对 MCP 工具同等生效 | 受控服务 + 审计对账 + 脱敏断言 |
| <a id="tc-21"></a>TC-21 · FC-3 旧 SSE 边界（留 C） | AC-5 · 01 §6 | 装配 · T0 · P2 · 自动化 | 配置 `sse` 传输端点的服务 | 启动装配 | 明确拒绝/报错并说明原因（SDK 原生拒 `sse`）；**不静默降级**到其他传输；兼容适配器安排留 C（OP-2 已裁决：B 验收口径 = 明确拒绝） | 受控配置 + 装配断言 |
| <a id="tc-22"></a>TC-22 · FC-3 补充能力边界（留 C） | AC-5 · 01 §6 | 装配 · T0 · P2 · 自动化 | 受控 server 声明资源/提示/事件订阅能力并尝试 elicitation/sampling | 连接并调用工具；观察附加能力面 | B 不暴露资源/提示/订阅/elicitation/sampling 能力面（0 声明）；server 端 elicitation/sampling 请求获明确拒绝、不影响工具调用主链；**无部分支持**（OP-7 已裁决留 C） | 受控服务 + 装配断言 |
| <a id="tc-23"></a>TC-23 · FC-4 委派并行派发 | AC-6 | 集成 · T0 · P0 · 自动化 | 并行度 2、共享轮级熔断与取消链；3 个受控子任务（其一注入失败） | 并行派发 3 个；观察第 3 个；采集各子任务结果 | **并行 2 上限生效**（第 3 个排队或拒绝并明示）；各子任务独立结果与调用/任务 ID、互不串上下文；委派树共享轮级熔断（父轮内合计第 21 次不启动并返引导）；超预算子任务明确失败可定位 | 真 SDK 委派（`pi_code_agent` 受控子会话）；槽计数断言 |
| <a id="tc-24"></a>TC-24 · FC-4 调整/停止/续办与重启 | AC-6 | e2e+集成 · T0/T3 · P0 · 自动化 | 在途子任务；持久工作单夹具；重启夹具；同工作区第二委派 | steer 调整；`/stop`；宿主进程重启；`/task resume`；第二委派撞 workspace 锁 | steer 生效于指定子任务；`/stop` 停整树、执行槽归 0、在途子会话收 abort；**重启后内存树不自动续跑但状态可查**；工作单 resume 恢复且已完成阶段不重跑（A 既有语义回归）；workspace 锁排队→暂停→resume 语义不变（BRD-005） | 双入口真装配 + 重启夹具 |
| <a id="tc-25"></a>TC-25 · FC-4 失败隔离与取消传播 | AC-6 | 集成 · T0 · P1 · 自动化 | 两子任务其一注入失败；取消点闩锁 | 失败落定后核对兄弟任务；失败后 `/stop` | 失败可按调用/任务 ID 定位（独立状态 + 原因码）；兄弟任务不受影响且继续完成；取消传播到在途委派并释放槽位 | 受控子会话 + 闩锁 |
| <a id="tc-26"></a>TC-26 · FC-4 子任务范围收窄 | AC-6 | 装配+e2e · T0/T3 · P0 · 自动化 | 子会话工具范围 = 父授权 ∩ 工作单分配；越权工具样本；结构化摘要参数 | 子任务请求父范围外工具；请求结构化摘要 | 越权请求 **0 执行**并回执（0 后端调用）；结果含宿主标注工作区路径 + 产物清单 + 验证状态；按参数返回 status/artifacts/notes 结构化摘要可解析 | 装配级断言（工具可见性）+ 真会话 |
| <a id="tc-27"></a>TC-27 · FC-4 A2A 回归 | AC-9（+AC-6） | 装配+终端 · T0/T3 · P1 · 自动化 | 受控远端 A2A agent；入站 server 配置 | `a2a_call` 出站回归；入站 skill 名单/Bearer/回环绑定回归；远端子任务同步回执映射 | A 批语义不变（名单外 -32602、fail-closed 认证、单并发）；远端子任务**同步回执映射为子任务终态**；`a2a_list/discover/history` 等 B 扩展动作按 02 定稿对账（OP-1 遗留接线项） | 受控远端 + 装配断言 |
| <a id="tc-28"></a>TC-28 · FC-4 面板生命周期与所有权 | AC-7 | 终端+管理员单聊 · T0/T3 · P0 · 自动化 | 双主体面板夹具；fake transport 推送计数；并发修订闩锁；面板持久化失败注入 | 创建→开始→依赖关联→阻塞→解除→进度记录→提交评审→退回→评论→附件→完成结算；他主体查询/更新；并发修订同旧版本；持久化失败注入；服务重载后查询 | 全生命周期状态与时间线可核对；**跨主体查询/更新均 0 数据 0 生效**；并发修订 CAS 最多接受 1；持久化失败该次变更不生效并回执；重载后状态与附件引用可查；面板更新按所有权推送原单聊 | 真实装配 + 假时钟 + 重启夹具；双主体与推送计数断言 |
| <a id="tc-29"></a>TC-29 · FC-4/5/6 C 批范围外能力不可达（修订） | AC-9（+AC-4/8） | 装配 · T0 · P1 · 自动化 | 缺省配置；C 批条目清单：`browser_*` 之外另含 `message_agent`、`x_search`、`kanban_schedule` 周期调度、跨主体协作者共享、远端后端（ssh/modal/daytona/vercel_sandbox）、`execute_code` RPC 内核、`process_manage` handoff | 采集全入口声明；尝试直调与相关配置装配 | C 批条目 **0 声明 0 连接 0 执行**；目录可解释未启用原因；无对应配置键时 schema fail-closed（NFR-5）；`message_agent`/周期调度/共享面板不因 B 交付而出现（01 §6 冻结） | 装配级断言 |
| <a id="tc-30"></a>TC-30 · FC-5 双后端契约 | AC-8 | 集成 · T0 · P0 · 自动化（真实 daemon 段待环境+fake 双轨） | 同一文件与执行契约（写文件→执行命令→读回）；local + Docker 双后端；fake `DockerCliRunner` | 同契约在两后端各跑一遍；对照 docker 加固 flags 断言 | **行为等价**（结果与路径语义一致，逐后端记录）；docker 加固 flags 逐项保持（A 批 pin 回归）；真实 daemon 连通性待环境实跑（OP-5/NFR-6 双轨） | fake runner 单测 + 待环境实跑 |
| <a id="tc-31"></a>TC-31 · FC-5 后端能力披露 | AC-8 | 装配+终端 · T0 · P1 · 自动化 | 两后端配置；条件不足样本（无 docker CLI/daemon） | 查询各后端能力（文件持久化/命令执行/进程生命周期/网络/状态语义）；条件不足时调用 | 每后端能力披露可读；条件不足返回明确不可用状态、不执行不回退 | 装配 + 终端 |
| <a id="tc-32"></a>TC-32 · FC-5 显式后端不回退 | AC-8 · BR-005 | 装配 · T0 · P0 · 自动化 | 显式选择 Docker；daemon 不可用注入；local 调用计数 | 执行编码命令 | 返回明确 Docker 失败状态；**local 执行 0 次、无静默切换**；Windows 开发形态 fail-closed 语义不变 | fake runner + 计数断言 |
| <a id="tc-33"></a>TC-33 · FC-5 实例回收与重启收养 | AC-8 · NFR-4 | 集成 · T0 · P1 · 自动化（真实 daemon 段待环境+fake 双轨） | 容器 + 受控时钟；可删除的 workspace 目录；宿主进程重启夹具 | 闲置超 TTL（缺省 15 min）；删除 workspace 后每日 prune；宿主进程重启后复检 | 闲置容器 **stop 不 rm**（文件保留）；prune **只删 workspace 消失的容器**；**重启后运行中容器被收养且闲置计时重置**；回收后 0 残留进程/连接（A 批断言回归 + B 扩展） | fake runner + 受控时钟 + 重启夹具 |
| <a id="tc-34"></a>TC-34 · FC-5 后端解释诊断 | AC-8 | 终端 · T0/T1 · P1 · 自动化 | 各种降级态配置（bwrap 缺席 gate-only、Docker 镜像未配置、daemon 不可用） | `doctor --tools` 与 `/status` 查询 | 列出本会话可用后端/当前生效后端/**降级原因**（gate-only、镜像缺失、daemon 不可用等枚举可辨）；诊断只读、不构造模型、不产生连接 | 终端实跑 + 输出核对 |
| <a id="tc-35"></a>TC-35 · FC-5 授权随任务下发 | AC-8 | 集成 · T0 · P1 · 自动化 | 任务配置限定授权目录/环境变量/网络约束 | 执行任务内命令；尝试越界路径与未授权网络动作；中途取消 | 执行按任务授权收窄；越界/未授权拒绝；取消行为贯通到后端（进程终止） | 受控任务 + 断言 |
| <a id="tc-36"></a>TC-36 · FC-6 入口装配矩阵 | AC-9（+AC-4/5/6/7） | e2e+装配 · T0/T3 · P0 · 自动化 | 八入口夹具：群聊、普通单聊（`TOOLS_FOR_ALL_USERS` 两态）、管理员单聊、终端、编码子会话、定时任务/工作流、内部分析、入站 A2A | 采集各入口工具声明与系统提示；按矩阵抽查调用 | 群聊/内部分析 0 工具；普通单聊仅白名单 bash（开关开也**不含 MCP/搜索/面板/委派/代码执行**）；管理员/终端按授权矩阵可见 B 新工具；子会话 = 工作区七工具 + 作业 + 代码执行、**0 MCP**；定时/工作流不获得 B 执行面（仍白名单 bash / `fetch_url`）；入站 A2A skill 名单不变；系统提示与声明集合一致 | 装配级断言（声明 + 系统提示）+ 双入口真装配 |
| <a id="tc-37"></a>TC-37 · FC-6 B 新工具撤权失效 | AC-9（+AC-5） | 装配+企微 · T0/T3 · P1 · 自动化 | 持旧声明的会话；宿主撤权/停用操作；fake 重连与子会话重放夹具 | 授权→持旧声明→宿主撤权→旧会话/缓存 schema/fake 重连/子会话重放 | 每条撤权路径新增执行 **0**；旧声明不可用；重连/重建不复活（对齐 A 批 AC-1 判据扩展到 B 工具） | 装配 + fake transport |
| <a id="tc-38"></a>TC-38 · FC-7 /code 三引擎回归 | AC-9 | e2e+终端 · T0/T3 · P0 · 自动化 | 三引擎配置（外部 CLI 受控替身） | `/code pi`、`/code claude`、`/code agy` 回归 | 路由、workspace、选择语义、超时与门禁链不变；`claude_code` 仍 factory_only、模型 0 次出现 | 双入口回归 |
| <a id="tc-39"></a>TC-39 · FC-7 工作单回归 | AC-9 | e2e+装配 · T0/T3 · P0 · 自动化 | 工作单夹具 | `/task run\|resume\|status\|cancel`、审批整单、`/stop`、断点恢复回归 | A 批语义不变；签名 #2（`task-workorder.test.ts:352/359`）按 A 终验定性对照（复现记基线遗留 flake 两态，不计 B 缺陷，OP-8） | 装配+企微+终端 |
| <a id="tc-40"></a>TC-40 · FC-7 定时回归 | AC-9 | e2e+装配 · T0/T3 · P0 · 自动化 | 定时夹具 | cronjob_manage、workflow-runs、workflow-scheduler、`setup job` 回归 | 试跑门禁/同发生键认领一次/投递状态机语义不变（5 分钟补跑、20 条保留）；定时任务不获得 B 新执行面；签名 #1（`wecom.test.ts:159/225`）按 A 定性对照（OP-8） | 装配+企微+终端 |
| <a id="tc-41"></a>TC-41 · FC-7 foundation 全量回归 | AC-9 | 装配 · T0/T2 · P1 · 自动化 | A 批新增套件（tool-catalog/discovery/invocation、approval-managed/dualtrack、durable-write/tool-audit/tool-results、skill-catalog/session-history/task-interaction、cronjob-manage/workflow-runs 等） | T2 全量回归 | 全绿，或仅 A 四签名按既定口径复现（#1 试跑门禁、#2 flake 两态、#3/#4 macOS realpath——复现不计 B 缺陷，OP-8）；OBS-TAE-1（SDK 回执文案）同口径知悉 | T2 全量 |
| <a id="tc-42"></a>TC-42 · FC-7 NFR 不变量回归 | AC-9 · NFR-1/2/3/5 | 装配 · T0 · P1 · 自动化 | B 工具接入后的默认配置 | 未启用能力启动观测；熔断/产物/日志/tmp 回归；敏感/硬拒 union 校验 | 0 新增 ModelRuntime/常驻子进程/外部连接/容器（BR-001）；熔断 20/21；产物 8 KiB 分页/64 MiB/3 天 TTL；spillover 100K；日志轮转与 tmp 清理不变；`MINIPIBOT_SENSITIVE_PATTERNS`/`MINIPIBOT_SHELL_HARD_DENY` union 只增不减、redact 合成密钥 0 命中 | 装配 + 进程观测 |
| <a id="tc-43"></a>TC-43 · FC-3 exposure 双向钉住（**新增，OBS-1**） | AC-5 | 装配 · T0 · P0 · 自动化 | 受控 server（deferred 工具与 direct 工具各一）；SDK 缺省 exposure=codemode 事实（§2.3） | 装配后采集：① codemode 激活状态与 codemode 执行面；② direct 工具声明；③ deferred 工具经 `tool_search` 发现→同会话调用 | **双向钉住**：① codemode **未激活**——B 会话无 codemode 执行面、MCP 工具不可经 codemode 脚本调用（防实现静默落 SDK 缺省）；② deferred 工具经 `tool_search` **按需可达**——发现→加载→调用全链成功且经 R02 管道；③ direct 工具即时声明 | 装配级断言（声明集合 + tool_search 链路 + codemode 面 0） |
| <a id="tc-44"></a>TC-44 · FC-1 作业运行时限边界（**新增，OBS-3**） | AC-2 · NFR-2 | 集成 · T0 · P1 · 自动化 | 作业时限配置样本：缺省（600 s 沿用 `MINIPIBOT_CODING_TIMEOUT_MS`）、恰 7200 s、超限（>7200 s） | 以各配置提交长作业并观察启动与运行 | **恰达 7200 s 接受并启动**、可运行至时限结算；**超限拒绝启动**（明确回执、0 进程创建）；缺省 600 s 生效；时限配置的生效路径可观测（配置键归属由 02 定稿，可观察边界由 NFR-2/OBS-3 钉死） | 受控长命令 + 注入 runner |
| <a id="tc-45"></a>TC-45 · FC-1 检查点额度与写失败（**新增**） | AC-1 · NFR-3/4 | 集成 · T0 · P1 · 自动化 | 工作区 + 受管写入序列（>20 份或 >64 MiB）；检查点写失败注入；`<stateDir>/tmp` 清理夹具（Q-8 裁决初值） | 连续受管写入超额度；注入检查点写失败；触发 tmp 3 天清理 | **先到先淘汰**（保留最近 20 份或 64 MiB 内）；淘汰后可回退目标仅限留存版本；**检查点写失败时该次受管写入拒绝**（fail-closed——不出现「已写无快照」）；检查点文件受 `<stateDir>/tmp` 3 天清理约束且活跃检查点不受影响 | 受控写入序列 + 故障注入 |
| <a id="tc-46"></a>TC-46 · FC-4 面板到期动作与额度（**新增**） | AC-7 · NFR-4 | 集成 · T0 · P1 · 自动化 | 面板 + 假时钟；100 活跃任务夹具；过期产物引用；到期动作（提醒/流转）；重启夹具 | 走到第 101 个活跃任务创建；到期动作到期与重复到期（含重启后）；引用过期产物；终态任务超 30 天 | **第 101 个拒建**并明示；到期动作**恰触发 1 次**并推送原单聊、**重复到期 0 重放**（重启后亦然）；过期产物引用给明确回执；终态任务 30 天保留、到期清理后查询有区分空结果的回执 | 假时钟 + 重启夹具 + 推送计数 |

## 4. AC 覆盖矩阵

| 冻结需求 | P0/P1 用例 | 缺口 |
|---|---|---|
| FR-1 / AC-1 | TC-01(P0)、TC-02(P0)、TC-03、TC-04、TC-09(P0 对账)、TC-45 | 无 |
| FR-2 / AC-2 | TC-05(P0)、TC-06、TC-07、TC-09(P0 对账)、TC-44 | 无 |
| FR-3 / AC-3 | TC-08、TC-09(P0)、TC-30(两后端同格式，P0) | 无 |
| FR-4 / AC-4 | TC-10、TC-11、TC-12(P0)、TC-36(矩阵) | 无 |
| FR-5 / AC-5 | TC-14(P0)、TC-15、TC-16、TC-17、TC-18(P0)、TC-19(P0)、TC-20(P0)、TC-21、TC-22、TC-37、TC-43(P0) | 无 |
| FR-6 / AC-6 | TC-23(P0)、TC-24(P0)、TC-25、TC-26(P0)、TC-27 | 无 |
| FR-7 / AC-7 | TC-28(P0)、TC-46 | 无 |
| FR-8 / AC-8 | TC-29(不可达段)、TC-30(P0)、TC-31、TC-32(P0)、TC-33、TC-34、TC-35 | 真实 Docker daemon 段待环境（NFR-6 双轨已定义，非缺口） |
| FR-9 / AC-9 | TC-12、TC-13、TC-27、TC-29、TC-36(P0)、TC-37、TC-38(P0)、TC-39(P0)、TC-40(P0)、TC-41、TC-42、TC-46 | 无 |
| NFR-1 | TC-36、TC-42；Pi 4 设备三点实测沿 A Q-3 边界 | 设备实测待签（沿 A §7） |
| NFR-2 | TC-06(并发 4/环形 512 KiB)、TC-08/09(600 s/熔断)、TC-10/11(30 s)、TC-14(启动 10 s)、TC-15(≤120 s/并发 4)、TC-20(熔断)、TC-23(并行 2)、TC-44(7200 两向)；审批 TTL 5 min 沿 A 回归 | 无 |
| NFR-3 | TC-01(8 KiB 码点)、TC-05/06(环形/溢出)、TC-20(redact)、TC-42(产物配额)、TC-45(检查点额度) | 无 |
| NFR-4 | TC-29、TC-33(TTL/prune/收养)、TC-45(tmp 清理)、TC-46(到期一次性/30 天) | 无 |
| NFR-5 | TC-19、TC-29(schema fail-closed)、TC-42(union 只增不减) | 新配置键 schema 以 02 定稿为准（GATE2 对账） |
| NFR-6 | §2.5 T2/T3 命令与本批新增真实装配用例文件；TC-36/38/39/40 双入口 `createBotSession` 证据 | 实现 HEAD 实跑（TA-E/F 兑现） |

GATE1 观察项映射：OBS-1 → [TC-43](#tc-43)；OBS-3 → [TC-44](#tc-44)。GATE1 裁决映射：Q-8 缺省额度 → [TC-45](#tc-45)/[TC-46](#tc-46)/[TC-06](#tc-06)（作为可逆初值断言，设备实测后可调）。

## 5. 边界场景覆盖对照

| 边界场景（01 §5） | 用例与判定点 |
|---|---|
| 参数与空值 | TC-01 越界/绝对路径/`..`/符号链接逃逸与敏感路径 0 执行；TC-03 空查询/非法 pattern 回执；TC-07 不存在的作业 ID；TC-18 伪造 `mcp__` 前缀（仅宿主注册）/越权 server 名 0 执行；TC-26 越权工具请求 0 执行；TC-46 不存在的面板 ID/过期引用回执 |
| 并发与竞态 | TC-02 同文件并发受管写（版本 CAS，后写者拒并要求重读）；TC-24 同工作区双委派（workspace 锁排队→暂停→resume）；TC-28 面板并发修订 CAS 恰 1；TC-06 作业 stop 与自然完成竞争（先落定者胜，迟到回调不覆盖）；TC-17 MCP 工具变更与在途调用按调用开始时声明快照结算 |
| 失败与部分完成 | TC-19 MCP 连接失败只影响对应 server；TC-32 Docker 失败明确该后端；TC-02 补丁任一 hunk 失配零部分应用；TC-45 检查点写失败拒写（fail-closed，不出现「已写无快照」）；TC-06 作业输出落盘失败回退纯截断不阻塞；TC-28 面板持久化失败该次变更不生效并回执；TC-25 委派子任务失败保留独立状态与原因码 |
| 权限与撤权 | TC-37/TC-18 运行中撤权以宿主权威状态下一次调用为界；TC-28/TC-46 退出会话后作业与面板归属仍绑定原主体、按 NFR-4 到期回收；TC-24/TC-25 委派树随父任务取消整体中止；TC-16/TC-18 停用的 MCP server/搜索提供方旧声明即时失效 |
| 资源与编码 | TC-01/TC-03 分页按 UTF-8 字节与码点边界；TC-02 文件名长度与保留名拒绝；TC-06/TC-45/TC-42 SD 写入有界（环形缓冲、检查点淘汰、产物 TTL、面板留存上限） |
| 通道断连 | TC-15 MCP HTTP 断连交 SDK 退避重连、期间调用明确失败；TC-38/TC-40 企微瞬断不影响本机执行结算（A 终态语义回归）；TC-38 外部引擎（/code claude\|agy）边界不变 |

## 6. 需求问题清单（RQ-x）

**无。** 定稿核查说明（三维核查，逐项结论）：

1. **可判定性**：AC-1～9 的每条 Then 均含可观察、可量化的判定点（8 KiB 码点边界、512 KiB 环形、7200 s 上限、并发 4/2/4、第 21 次熔断、第 101 个任务、≤2 s 取消、恰 1 次执行/触发等）；「或」型判据（并行上限「排队或拒绝」、kill 后「重连或 init_failed」）两支均可观察，用例按双支可辨断言设计，无不可判定项。
2. **可测性（观察手段）**：每条 AC 的验收入口在装配/集成/e2e/受控夹具层面均有落点（§2.2/§2.3 夹具清单与 §3.1 证据列）；跨主体 0 数据、进程 0 残留、连接计数、审计对账均有注入或探针手段。真实 Docker daemon、真实外部服务按 NFR-6 双轨与 A §7 签收边界处理，属环境签收而非不可测。
3. **自洽性**：AC 与 FR/NFR/§5 边界逐条交叉核对无矛盾；GATE1 两项观察（OBS-1/OBS-3）与 Q-8 裁决均已吸收为判据（TC-43/44/45/46）。v0 草案与冻结需求的三处分歧（TC-07 handoff、TC-18 授权模型、TC-21/22 支持范围）均属草案对实现细节的猜测被冻结范围修正，按 §3.0 修订保留痕迹处理，不构成需求缺陷。

无 RQ 需 GATE2 仲裁项。

## 7. 开放问题（OP-x）状态更新（随 v1 定稿流入 GATE2）

| 编号 | v1 状态与更新 | 对 GATE2 的仲裁请求 |
|---|---|---|
| OP-1 | **主体已裁决（01 冻结）**：面板族（kanban 全族）在 B（FR-7/AC-7，TC-28/46）；`message_agent`、Discord、`kanban_schedule` 周期调度、跨主体协作者共享留 C（01 §6，TC-29 边界断言）。**遗留接线项**：`a2a_list/discover/history` 等 B 扩展动作的目录归属与参数面未在 01 逐项列出（TC-27 已按「02 定稿对账」留白） | 请 GATE2 对照 02 架构确认委派/A2A 扩展动作的目录注册与授权矩阵落格；若 02 未覆盖则退回 AA 补设计 |
| OP-2 | **已裁决（01 冻结）**：旧 SSE 留 C；B 验收口径 =「明确拒绝、不静默降级」（TC-21，SDK 原生拒 `sse` 为依据） | 无需仲裁；TC-21 判据已定 |
| OP-3 | **判据已冻结、接线留 02**：代码执行 = 门禁链脚本经选定后端（local/Docker），预算/审批/取消与编码 bash 同链；RPC 内核不纳入 B（Q-1 冻结，TC-08 恒真断言）。执行载体形态（进程内/子进程/复用子会话）由 02 决定，TC-08 判据形态无关 | 请 GATE2 确认 02 的执行载体选型满足 TC-08 的预算/取消/0 残留可观察判据 |
| OP-4 | **判据已冻结、映射留 02**：作业所有权绑定发起主体与会话/任务范围，跨主体 0 数据（TC-05/07）；handoff 留 C（Q-7 冻结）。作业 ID ↔ tool-invocation 调用 ID 的审计映射关系由 02 定 | 请 GATE2 确认 02 的作业标识与审计映射满足 `doctor --tool-audit` 对账（AC 对账契约） |
| OP-5 | **框架已裁决（NFR-6）**：Docker 后端/受控 MCP 服务/搜索提供方以受控实例为集成证据（本地可用环境实跑 + 注入 runner 单测并存）；真实企微/Pi 4/外部账户沿 A §7 签收。真实 daemon 本机不可用 → 相关用例标「待环境执行」非跳过（TC-08/30/32/33）。**遗留**：具体真实提供方选型（11 家）与 66 项 manifest 逐账户签收清单未定（运营者动作） | 请 GATE2 确认 02 未引入对特定真实提供方的硬绑定；签收清单留运营者，不阻塞 B 验收 |
| OP-6 | **已裁决（01 冻结 + GATE1 Q-8）**：检查点每工作区 20 份/64 MiB 先到先淘汰、受 `<stateDir>/tmp` 3 天清理约束、写失败 fail-closed 拒写（TC-45）；存储物理位置由 02 定（tmp 体系内） | 请 GATE2 确认 02 的检查点存储布局满足 NFR-3 额度与淘汰判据 |
| OP-7 | **已裁决（01 冻结）**：资源/提示/事件订阅、elicitation、sampling、连接器留 C（01 §6）；B 只做工具发现/调用，附加能力面 0 暴露（TC-22 边界断言） | 无需仲裁；TC-22 判据已定 |
| OP-8 | **延续开放（环境/流程层）**：A 四签名与 OBS-TAE-1 在 B 基线仍存在；AC-9 明文「按 A GATE3 定性延续，不计本批新回归失败」（TC-39/40/41 对照口径）。是否随编排者安排的夹具处置轮一并修复仍待上游裁决 | 无需 GATE2 仲裁；TA-E/F 按既定口径执行并如实记载复现 |

**另登记（非 OP，流程备忘）**：B worktree `node_modules` 缺失——TA-E/F 与 DA 的构建/测试前置须含 `npm ci`（§2.1；编排者在 DA 派发任务文本中携带）。
