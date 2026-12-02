# 测试报告：常用工具操作增补（BRD-008 B 批）——常规轮（F-TA-E）

> `CHANGE_ID=002-tools-common-operations` · `TRACK=brd` · 风险档 `Strict` · `DOMAIN_ID=001-tools` · 路径变体 `完整` · 工序 `F-TA-E`（MODE=EXECUTE 常规轮）。
>
> CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
>
> 覆盖提交：worktree `feature/002-tools-common-operations` **bd5458d**（DA 六提交 `e2a1bc7..bd5458d`，业务代码）+ **2e5b37c**（本工序 `test:` 夹具证据提交，不改业务代码）。判据：[01-requirements.md](01-requirements.md)（冻结 sha256 `871a4173…3920d`）+ [03-test-cases.md](03-test-cases.md) v1 定稿（46 TC）。实现参照：[02-architecture.md](02-architecture.md) 与 [02-architecture-review.md](02-architecture-review.md)。A 批四签名定性延续口径沿 [A 04 报告](../001-tools-foundation/04-test-report.md)。

## 1. 测试结论

> **【结论终版 · 终验轮（波次 28）】终验汇总结论 =「通过」**（T2 全量 + T3 e2e/兜底九条 @ 最终提交 `f279041` 实跑兑现，见 §12；聚焦复验轮（波次 27）结论 =「通过」：BUG-TAE-1（`555f597`）与 BUG-TAE-2（`47f7e65`）均 CLOSED——探针 5/5 全绿（真装配/协议握手/dispose 零残留/重复 dispose 幂等/配置单源），受影响回归抽查全绿，四签名按 A 定性延续零新增失败。TA-F 兜底清单维持 §10.6 九条不变（终验轮兑现）。结论修订历史：首轮不通过（BUG-TAE-1）→ 修复验证轮有条件通过（新增 BUG-TAE-2）→ 本轮通过。详见 §10/§11。

**【首轮结论（历史记录）】不通过。** 判定依据：**BUG-TAE-1（HIGH，AC-5 阻断）——FR-5 生产传输层缺失**：`sdk.createMcpExtension` 全仓零调用、`buildLoadedMcpConfig`（OBS-1 exposure 覆写产物）仅测试引用，02 §4.5 挂载门设计要求的 `[sdk.createMcpExtension({loadConfig…}), mcpGuardFactory]` 双工厂只交付了守卫后半——模型对 `mcp__*` 工具 **0 可见 0 可调**，守卫的授权/审批/熔断/审计链在生产为不可达死代码路径（受控 stdio server 进程 0 创建，探针稳定复现）。AC-5 的「发现→加载→调用全链成功」判据不成立。

其余维度全部健康：T0/T1/T2/T3 四档按触发条件**全部执行**（无跳档）；T2 全量 632 例（夹具前）与 DA 汇报 623/4/5 逐位一致；四签名全数复现、按 A 终验定性**不计新回归**；**新增失败 0**；B 新增 12 测试文件 59/59 绿、受影响既有套件 131/131 绿。结论流转：编排者派 **DA 修复轮**（预算 0/2，修复项见 §5）→ 重走 F-TA-E → TA-F 终验兜底。

## 2. 档位执行说明

| 档位 | 触发条件判定 | 执行与结果 | 耗时 |
|---|---|---|---|
| **T0 基础（必跑）** | 总是执行 | **执行**。批① B 新增 12 文件（mcp-assembly / batch-assembly / obsp1-managed-execute / delegate-tasks / task-panel / doctor-tool-audit / job-process / execute-code / web-search / workspace-patch / workspace-state / mcp-hook-probe）：**59/59 绿**；批② 受影响既有 16 文件（coding-agent / coding-exec / coding-backend / runtime-config / bash / fetch-url / approval ×3 / tool-invocation / tool-catalog / tool-breaker / tool-audit / tool-results / redact / durable-write）：**131/131 绿** | 批① ~8s + 批② ~9s |
| **T1 冒烟（条件触发）** | **触发成立**：新增 config schema 六段（mcp/web/jobs/checkpoints/panel/agents）+ serve sweeper/postmortem 挂点变化，启动装配/配置加载受影响 | **执行**。`npm run build` 干净（exit 0）；临时 stateDir `minipibot pi install`（SDK 1.7.0 + pi-memory 装入私有 runtime）→ `MINIPIBOT_WECOM_ENABLED=0` 离线启动存活（soul 模板/scheduler only/后端披露 local）→ SIGTERM 优雅退出（「shutting down」→「stopped」）→ **零残留进程**、日志落盘；`doctor --tools`：执行后端 local（可用）+ **降级原因可辨**（sandbox_gate_only：macOS sandbox-exec 弃用）、**MCP 未启用零连接零子进程（BR-001）**、claude_code `factory_only`、config.json schema 校验通过。注：首次冒烟 fail-fast 于「Pi 运行时未安装」——文档化环境前置（`pi install` 补齐后通过），非代码缺陷 | install ~20s + 冒烟 12s + doctor ~2s |
| **T2 全量回归（条件触发）** | **触发成立**：变更面广（40 文件，公共装配/审批/配置/管道跨模块传导）+ **OBSP-1 明文「TA-E 纳入 T2」** | **执行**（两轮）：夹具提交前 `MINIPIBOT_TEST_SDK=1 npm test` 全量 = **632 例 623 通过 / 4 失败 / 5 跳过**，与 DA 汇报**逐位一致**；夹具提交（2e5b37c）后复跑 = 634 例 624/5/5（+2=本工序探针，其中 1 例为 BUG-TAE-1 设计内红测，见 §5）。四失败=A 四签名（对照表见 §4） | 轮① ~40s + 轮② ~40s |
| **T3 e2e（条件触发）** | **触发成立**：P0 用例大量真装配活体验证 + 双入口端到端链路（NFR-6） | **执行**。NFR-6 四文件（e2e/assembly/cli/wecom）已含于 T2 全量同版本同环境实跑（wecom 仅签名 #1，其余全绿）+ B 新增真实装配文件（batch-assembly/obsp1/mcp-assembly/mcp-hook-probe/doctor-tool-audit）同批全绿；另建**受控 stdio MCP server 夹具 + 真装配探针**（test: 提交 2e5b37c）完成 TC-14 全链取证——探针红 = BUG-TAE-1 决定性复现（§5）。注：T2/T3 全量复跑由 TA-F 无条件兜底（终验轮须按 NFR-6 原命令针对修复后最终提交执行） | 探针 ~12s（含等满连接窗口） |

跳过留痕：**无跳档**。真实 Docker daemon（TC-08/30/32/33 实跑段）与真实企微/Pi 4/外部搜索提供方按 OP-5/NFR-6 双轨为**待环境执行**（fake 轨已取证），非跳过。

## 3. 用例执行结果（46 TC，判据引用 03-test-cases.md v1）

> 结果口径：**通过**=判定断言有在位测试证据且本轮绿；**部分**=主判据绿、个别子判据缺专项断言（列入 §6 TA-F 抽验）；**失败**=红测；**无法验证**=被 BUG-TAE-1 或环境边界阻断。审计/产物对账统一入口 `doctor --tool-audit <callId>`（⑥，`test/chat/doctor-tool-audit.test.ts` 绿）。

| TC | 判据 | 结果 | 证据（本轮实跑） |
|---|---|---|---|
| TC-01 | AC-1 | 部分 | 越界/敏感拒绝：`workspace-state.test.ts` isSensitivePath + `coding-agent.test.ts` 工作区边界（绿）；**分页重组 8 KiB 码点边界专项断言未见**（job log 分页有码点边界测试，workspace read 分页靠实现+套件绿）→ §6 TA-F 抽验 |
| TC-02 | AC-1 | 通过 | `workspace-patch.test.ts`：多 hunk 全有或全无、**任一失配零部分应用并报告首个失配位置**；`workspace-state.test.ts`：beforeManagedWrite 版本 CAS（基准失配拒/外部删除拒）、敏感检查、写前 capture（capture 失败拒写 fail-closed） |
| TC-03 | AC-1 | 通过 | coding 子会话 find/grep/ls 套件绿（coding-agent + 批②）；越界目录不进结果沿 A 判据 |
| TC-04 | AC-1 | 通过 | `workspace-state.test.ts`：恢复受管写集、**窗口后外部修改保留用户版本并逐文件列明**、从未受管文件不动、淘汰检查点回执可定位 |
| TC-05 | AC-2 | 部分 | `job-process.test.ts`：作业 ID 绑定发起主体、**他主体/不存在 ID 统一安全回执 0 数据**、唯一终态；stop→进程组必杀专项断言未见（底层 SIGKILL 进程组内核有 `coding-exec.test.ts` 专项）→ §6 |
| TC-06 | AC-2 | 通过 | `job-process.test.ts`：**第 5 个并发上限回执且已启作业不受影响**、环形丢弃计数可查、log 分页 cursor/UTF-8 码点边界、溢出产物、元数据 24h 惰性清理 |
| TC-07 | AC-2 | 部分 | 归属绑定/动作族回执/跨主体 0 数据绿（job-process）；**交互 write 输入专项未见** → §6；handoff 无暴露面（Q-7 留 C）✓ |
| TC-08 | AC-3 | 通过 | `execute-code.test.ts`：结构化结果固定头（exit_code/status/backend）**两后端同格式**、门禁链同管（敏感/硬拒 0 执行进结构化输出）；取消 ≤2s/0 子残留沿 `coding-exec.test.ts` 进程内核；Docker 段待环境（fake 轨绿） |
| TC-09 | AC-3 | 通过 | `job-process.test.ts` submit 门禁链（硬拒/敏感 **0 进程创建**、只读免审直启、reviewer ask 无通道 fail-closed）+ invokeSubmit 审计映射补记 submitCallId（OP-4）；审计三事件经 tool-invocation/doctor-tool-audit |
| TC-10 | AC-4 | 通过 | `web-search.test.ts`：未配置 → **missing_dependency 且外部请求 0 次**、readiness 原因可定位、env 优先 |
| TC-11 | AC-4 | 通过 | `web-search.test.ts`：多 URL 逐条成功/失败、**范围（字符数/截断标记）**、重定向 >5 拒绝 0 内容；SSRF 边界沿 fetch-url 套件（绿） |
| TC-12 | AC-4/9 | 通过 | `fetch-url.test.ts` + `/fetch` 回归（批② 绿）：A 语义逐项不变 |
| TC-13 | AC-9 | 通过 | doctor 实跑：目录仅 `claude_code · factory_only`，browser 类 **0 声明 0 连接** |
| TC-14 | AC-5 | **失败** | 真装配探针（2e5b37c）红：受控 stdio server **进程 0 创建**、声明集合 0 个 mcp__ 工具——**BUG-TAE-1**（§5） |
| TC-15 | AC-5 | 无法验证 | 传输层缺失（BUG-TAE-1）；受控 HTTP 夹具留 TA-F（依赖修复） |
| TC-16 | AC-5 | 通过 | `mcp-assembly.test.ts`：enabled:false 不下发（0 连接 0 声明）、direct/deferred/hidden 档位判定（deferredToolNames/canActivate/hidden 不可达） |
| TC-17 | AC-5 | 无法验证 | 工具变更真链依赖传输（BUG-TAE-1）；声明快照结算语义在守卫层实现（calls 按 toolCallId 结算） |
| TC-18 | AC-5 | 部分 | 守卫层全绿：**伪造 `mcp__` 前缀/越权 server 名拒绝 0 执行**、停用 server 旧 schema 调用 block「已停用」、无审批通道 write `approval_unavailable`；矩阵格（群聊/普通单聊恒 0）batch-assembly 绿——**生产声明可见性平凡为 0（缺陷形态）**，修复后须复验非平凡断言（probe 断言 B） |
| TC-19 | AC-5 | 通过 | **本轮新建探针绿**：agent 目录/项目 mcp.json canary 夹具 0 加载、`buildLoadedMcpConfig` 只出 config.json server；**真链连接数=启用 server 数被 BUG-TAE-1 阻断**（恒 0） |
| TC-20 | AC-5 | 部分 | 守卫层全绿：write 出卡 block → 批准武装 → **原样重发恰放行一次** → 再发重新出卡；**换参重放被 digest 拒**；单轮熔断第 N+1 次返引导；在途并发 busy/递减；redact 合成凭据 0 命中。**批准后真实后端执行 1 次**被 BUG-TAE-1 阻断 |
| TC-21 | AC-5 | 通过 | `mcp-assembly.test.ts` 语义校验：`type:"sse"`/codemode/oauth/timeout>120/非法 group/坏形状 **fail-closed 跳过（0 连接）**、合法 server 不报错——明确拒绝不静默降级 |
| TC-22 | AC-5 | 通过 | 同上：附加能力面（oauth 等）schema 拒绝、无部分支持（留 C 边界） |
| TC-23 | AC-6 | 通过 | `delegate-tasks.test.ts`：**并行上限内即时启动、超出排队并明示** |
| TC-24 | AC-6 | 通过 | `delegate-tasks.test.ts`：**树级取消槽归 0、重启后记录可查不自动续跑**、workspace 锁忙 → paused → continue、steer 排队追加（在途不可注入）；工作单承载沿 `task-workorder.test.ts`（sig#2 按定性） |
| TC-25 | AC-6 | 通过 | `delegate-tasks.test.ts`：**失败隔离——单个失败按 ID 定位且不波及兄弟** |
| TC-26 | AC-6 | 通过 | `batch-assembly.test.ts` 子会话格：工作区七工具 + B 增补五工具（patch/checkpoint_rollback/process_manage/execute_code/tool_result_read）、**0 web/MCP/委派/面板**（越权工具不在分配集=结构性 0 执行）+ delegate 参数校验回执 |
| TC-27 | AC-9 | 通过 | a2a 出/入站套件绿（批②/全量）；远端子任务回执映射沿 a2a_call 语义 |
| TC-28 | AC-7 | 通过 | `task-panel.test.ts`：**全生命周期十二步**、并发修订 CAS 恰 1、跨主体 0 数据 0 生效（ownerScope）、持久化失败变更不生效 |
| TC-29 | AC-9 | 通过 | `batch-assembly.test.ts` + catalog：`message_agent`/browser/远端后端等 C 批条目 **0 声明**、目录可解释；schema 未知/越界键拒（runtime-config） |
| TC-30 | AC-8 | 通过 | `execute-code.test.ts` 两后端同格式 + `coding-backend.test.ts`（DA 扩展）fake runner 契约/加固 flags pin；真实 daemon 段待环境（OP-5） |
| TC-31 | AC-8 | 通过 | doctor 后端披露（local 可用 + 降级枚举）+ coding-backend 能力边界测试 |
| TC-32 | AC-8 | 通过 | `coding-backend.test.ts`：daemon 不可用**明确 Docker 失败、local 执行 0 次、无静默切换**（BR-005）；T1 日志实证 `[coding-docker] prune skipped: Cannot connect to the Docker daemon`（fail-closed 不静默） |
| TC-33 | AC-8 | 通过 | `coding-backend.test.ts`：闲置 stop 不 rm、每日 prune 只删 workspace 消失容器、重启收养（A 断言回归 + DA 扩展）；受控时钟轨绿 |
| TC-34 | AC-8 | 通过 | **T1 doctor 实跑**：`生效后端：local（可用）`、`降级：sandbox_gate_only（原因…）`、MCP 未启用说明——降级原因枚举可辨、诊断只读 |
| TC-35 | AC-8 | 通过 | coding-backend/执行链授权收窄测试绿（越界路径拒绝、取消贯通） |
| TC-36 | AC-9 | 通过 | `batch-assembly.test.ts` 矩阵逐格：web 就绪 → privileged 声明 web 组；**普通单聊（开关开）仅 `run_whitelisted_command`**；**群聊恒 0**；子会话收窄格（见 TC-26）；`assembly.test.ts` 既有矩阵回归绿 |
| TC-37 | AC-9 | 部分 | A 批撤权收窄沿 `tool-discovery-tae.test.ts`（撤权后声明收窄/不复活，绿）；**B 新工具撤权失效生产链依赖 BUG-TAE-1 修复后复验**（守卫停用热 block 已绿：TC-18） |
| TC-38 | AC-9 | 通过 | `assembly.test.ts` + doctor：claude_code factory_only 模型 0 出现；三引擎路由/门禁链回归绿（批②/全量） |
| TC-39 | AC-9 | 通过（含签名） | `task-workorder.test.ts` 15 例：14 绿 + **1 失败=签名 #2**（A 定性 flake 两态，见 §4） |
| TC-40 | AC-9 | 通过（含签名） | wecom/workflow 套件：**签名 #1**（A 定性陈旧断言 vs 故意试跑门禁）；投递状态机/认领语义其余全绿 |
| TC-41 | AC-9 | 通过 | T2 全量：A foundation 全部套件绿或仅签名复现（§4）——0 新回归 |
| TC-42 | AC-9 | 通过 | T1 冒烟（未启用零连接零子进程、SIGTERM 干净）+ `runtime-config.test.ts`（新键 schema fail-closed、union 只增不减、热加载分类）+ `assembly.test.ts` 不变量 |
| TC-43 | AC-5 | 部分 | **OBS-1 双向钉 config 层绿**：`buildLoadedMcpConfig` exposure 缺省 deferred 覆写 + `autoEnableCodemode` 恒 false（mcp-assembly.test.ts 首例）；**deferred/direct 真链声明与调用被 BUG-TAE-1 阻断**（probe 断言 B 即修复验收断言） |
| TC-44 | AC-2 | 通过 | `runtime-config.test.ts`：**恰达 7_200_000 全部接受 / 7_200_001 拒启（jobs.timeoutMs schema fail-closed）**、下限 1000 接受；无 per-request 时限参数——OBS-3 以「配置恰达/超限」两向实现，与 02 §5.2 schema 行一致（非偏差）；缺省 600s（codingTimeoutMs 沿用）在 config.ts:462 |
| TC-45 | AC-1 | 通过 | `workspace-state.test.ts`：检查点配额**先到先淘汰（maxFiles FIFO）**、淘汰后回执「不存在或已淘汰」、capture 失败拒写（fail-closed 不出现「已写无快照」）；64MiB 总量维度为同族上限参数（config.ts 检查点段 schema 校验绿） |
| TC-46 | AC-7 | 通过 | `task-panel.test.ts`：**到期动作恰触发 1 次、重复到期 0 重放（先写 firedAt）**、活跃上限第 N 个拒建（缺省 100）、retentionDays 30、panel 目录受 tmp 清理约束的存储布局 |

统计：**通过 39 · 部分 5（TC-01/05/07/18/20/37/43 中「部分」7 例，主判据绿） · 失败 1（TC-14） · 无法验证 2（TC-15/17）**。※「部分」=主判据有绿证、子判据缺专项或被 BUG-TAE-1 局部阻断（已在 §6 列明）。

## 4. 回归结果

- **范围**：T2 全量（worktree 全部 632→634 例，未收窄）。
- **通过率**：624/634 = 98.4%（含 1 例设计内红测）；**新增回归失败 0**。
- **四签名对照表（A 定性延续，复现不计 B 缺陷）**：

| 签名 | 本轮复现位置 | 失败形态 | A 定性对照 | 计入 |
|---|---|---|---|---|
| #1 | `test/channel/wecom.test.ts:159`（企微定时工作试跑/正式推送） | 期望 `/已启用/` 实际要求先 `/schedule test` | 陈旧断言 vs 故意试跑门禁 | 基线遗留，不计 |
| #2 | `test/chat/task-workorder.test.ts:352`（持久化限额最近 10 份） | 第 3 单期望出卡/失败，实际第 2 单仍待批准 | flake 两态（本轮全量复现） | 基线遗留，不计；TA-F 重点观察 |
| #3 | `test/tools/coding-sandbox.test.ts:169`（R2 遮蔽 union） | argv 遮蔽项缺失 | macOS tmpdir realpath 平台敏感 | 基线遗留，不计 |
| #4 | `test/tools/coding-sandbox.test.ts:231`（R3 MountAuthority 别名） | 同 host 恒定别名不合（`/ext/g-*` 随机） | 同上（平台敏感） | 基线遗留，不计 |
| （新增红测） | `test/chat/mcp-real-assembly-tae.test.ts:33` | server 进程 0 创建/声明 0 mcp__ | **非签名**——BUG-TAE-1 设计内修复验收用例 | 计入 §5 缺陷 |

- **跳过 5**：pdftotext 缺失 ×4 + p7zip 缺失 ×1——与 A 基线相同的环境缺工具，非本批引入。
- **与 DA 汇报对照**：DA `npm test` 632/623/4/5 @ bd5458d → 本轮夹具前全量 **同数复现（逐位一致）** → 夹具后 634/624/5/5（差值=探针 2 例）。

## 5. 缺陷清单

### BUG-TAE-1（HIGH，AC-5 阻断）：MCP 真实装配缺失——`sdk.createMcpExtension` 未挂载，传输层整体缺位

- **复现步骤**（稳定复现，worktree @ 2e5b37c）：
  1. `MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/chat/mcp-real-assembly-tae.test.ts`
  2. 用例「TC-14 真装配」：临时 stateDir 写入 `config.json`（`mcp.enabled=true` + 合法 stdio server：`node test/fixtures/mcp-stdio-server.mjs <marker>`，1 个 direct 读工具）→ 以**生产挂载形态**（`createMcpGuard` 工厂经 `createBotSession({mcp:{factory}})`，即 assembly.ts privileged 分支同构）创建真 SDK 会话 → 等待 12s（> startupWaitMs 10s）。
- **期望**（AC-5/TC-14 判据）：受控 server 子进程被创建（标记文件存在，连接数=启用 server 数）；direct 工具 `mcp__fix__read_doc` 进入会话声明集合（模型可见）；后续发现→调用全链经 R02 管道可对账。
- **实际**：标记文件缺失（**server 进程 0 创建**）——断言 A 红；会话声明集合无任何 `mcp__` 工具——断言 B 红。
- **根因证据**（静态 + 动态双确认）：
  - `sdk.createMcpExtension` 全仓（src/ + tools/ + test/）**零调用**，仅注释引用；`buildLoadedMcpConfig` 仅 `test/chat/mcp-assembly.test.ts` 引用（生产无人消费 OBS-1 覆写产物）；
  - assembly.ts:440 仅传 `mcp: { factory: mcpHandle.factory }`（守卫工厂）；`managedExtensionPaths` 过滤后为空（deploy/pi-runtime.json 仅 SDK+memory）；
  - 02 §4.5 挂载门明文要求双工厂 `[sdk.createMcpExtension({ loadConfig: loadMcpConfigForBot, startupWaitMs: 10000 }), mcpGuardFactory]`。
- **影响**：FR-5/AC-5 生产全链不可达——模型 0 可见 0 可调任何 MCP 工具；守卫的授权/审批（armed-retry）/熔断/并发/审计/脱敏链虽已实现且测试绿，但在生产为**不可达死代码路径**；NFR-1「启用 MCP 时常驻子进程数=启用 stdio server 数」不成立（恒 0）。安全面无放大（工具不可见反而零暴露），但「越权入口 0 声明」等判据在缺陷状态下平凡成立。
- **严重级别**：HIGH（整个 FR 功能缺位、Strict 档 P0 AC 阻断）。
- **修复方向**（供 DA 修复轮，预算 0/2）：在挂载门处按 02 §4.5 补挂 `sdk.createMcpExtension({ loadConfig: () => buildLoadedMcpConfig(config.stateDir), startupWaitMs: 10_000 })`（与守卫工厂同批，session.ts 工厂列表 + bindExtensions 已就绪）；验收=探针用例「TC-14 真装配」转绿（断言 A/B 即双向验收），随后 TC-15/17/20 真链与 TC-18/43 非平凡声明断言复验（TA-F 兜底）。

**其余缺陷：无（BUG 共 1 条）。** 守卫层语义、委派/面板/作业/补丁/检查点/搜索/后端各域本轮均无缺陷证据。

## 6. 未执行/无法验证用例及原因

| 用例/判据 | 原因 | 处置 |
|---|---|---|
| TC-15（HTTP MCP 真链）、TC-17（工具变更真链） | 传输层缺失（BUG-TAE-1）；受控 Streamable HTTP 夹具未建（建了也无传输可验） | BUG 修复后 TA-F 建夹具并验证（终验轮无条件兜底） |
| TC-20「批准后真实后端执行恰 1 次」真链段 | 同上阻断 | 守卫层 armed-retry 已绿（恰一次/换参拒/TTL）；修复后随 TC-14 夹具复验 |
| TC-18/TC-43 生产声明可见性（非平凡断言） | 缺陷状态下「0 声明」平凡成立（模型不可见任何 MCP 工具） | 修复后必须复验 direct 声明 + deferred 经 tool_search 可达（probe 断言 B） |
| TC-08/30/32/33 真实 Docker daemon 段 | 本机 daemon 不可用（OP-5/NFR-6 双轨） | 待环境执行（非跳过）；fake 轨已取证 |
| TC-01 分页重组逐字节专项、TC-05 stop→进程组必杀专项、TC-07 交互 write 输入专项 | 套件绿但无逐项专项断言（SIGKILL 内核有 coding-exec 专项、job log 分页有码点边界专项） | TA-F 抽验清单 |
| OBSP-6（mcp 结构变更 retire 生效链） | 当前无连接可 retire（BUG-TAE-1） | 修复后 TA-F 验证（口径已定案：会话 retire 重建 ≤60s，无需重启） |
| 真实企微 / Pi 4 设备 / 外部搜索提供方 / MCP 官方 66 项目录 | 签收边界沿 A §7/NFR-6 | 不在本轮分母；fake/受控轨已取证 |
| T2/T3 全量复跑 | — | TA-F 无条件兜底（针对修复后最终提交） |

## 7. DA 移交重点关注逐项处置

| # | 项 | 处置结论 |
|---|---|---|
| ① | MCP 受控 stdio/HTTP 夹具未建 | **stdio 夹具本工序已建**（`test/fixtures/mcp-stdio-server.mjs` + `test/chat/mcp-real-assembly-tae.test.ts`，`test:` 提交 2e5b37c）——并即刻产出 BUG-TAE-1 复现与修复验收用例；HTTP 夹具（TC-15）与工具变更链（TC-17）依赖修复，留 TA-F |
| ② | D3 落地偏差（armed-retry 替代 ctx.executeTool） | **采纳并完成取证**：`mcp-hook-probe.test.ts` H3 实证事件上下文无 executeTool（SDK 1.7.0 契约）；守卫 write 路径全绿——批准前 0 执行 / 批准后恰 1 次 / 换参重放被 digest 拒 / TTL——审批语义与 02 判据等价，**偏差成立且无语义损失**（探针 H1/H2/H4 一并绿） |
| ③ | 敏感目标检查拓宽（写族+read，R6 缓解） | **行为变化面已记录**：实码 `tools/pi-coding.ts:151/401-406`（read 对敏感目标 0 执行 0 读取；write/edit/patch 统一前置门）；`workspace-state.test.ts` isSensitivePath 判定测试绿；A 全量对照（623 绿/仅四签名）**无既有用例依赖破坏**——拓宽安全且向后兼容 |
| ④ | serve sweeper 补齐 postmortem.maybeRun 挂点 | **行为变化已记录**：`Postmortem` 实例 + sweeper `maybeRun` 接线在位（serve.ts:200/:446-448 同族）——A 基线 dormant 的每日低峰失败复盘现激活；对测试无影响、运行期新增后台分析路径，无缺陷证据 |
| ⑤ | OBSP-6 定案（mcp 结构变更经会话 retire 重建生效 ≤60s） | **口径已按定案取证**：mcp-assembly.ts 头注明文「工厂列表按会话装配，60s sweeper retire-on-change 重建即换新 loadConfig，无需重启」+ doctor 提示同口径；端到端验证依赖 BUG-TAE-1 修复（当前无连接可 retire）→ TA-F |
| ⑥ | `/result` 宿主命令未交付（编排者裁决登记） | **按裁决口径执行**：审计/产物对账一律 `doctor --tool-audit <callId>`（已交付，`doctor-tool-audit.test.ts` 绿：三审计门固定字段投影/保留范围外「保留范围内无记录」不臆造）；TC-01/04/05/09/20 对账入口全部按此口径取证 |
| OBSP-1 | 装配断言（A 批占位 execute 缺陷）纳入 T2 | **已纳入并绿**：`obsp1-managed-execute.test.ts` 2 例真装配（skill_manage install 批准→真实安装落盘 / archive→归档名单）在批① 59/59 内——A 批占位 execute 缺陷的装配级回归钉已交付 |

## 8. 夹具处置与移交

- **本轮新建**（worktree `test:` 提交 2e5b37c，未改业务代码）：受控 stdio MCP server 夹具 + TC-14/TC-19 真装配探针（兼 BUG-TAE-1 修复验收用例）。
- **留 TA-F**：受控 Streamable HTTP server（TC-15）、server 工具变更链（TC-17）——均依赖 BUG-TAE-1 修复后才有可验对象。
- **待环境**（非跳过）：真实 Docker daemon 实跑段、真实企微/Pi 4/外部提供方（签收边界沿 A §7/NFR-6）。

## 9. 结论与流转

**不通过**（BUG-TAE-1，HIGH，AC-5 阻断；其余全部通过/部分通过且 0 新回归）。流转建议：编排者派 **DA 修复轮**（修复项单条：按 02 §4.5 挂载门补挂 `sdk.createMcpExtension` 并接线 `buildLoadedMcpConfig`；验收 = `mcp-real-assembly-tae.test.ts` 转绿 + 四签名口径复跑）→ 重走 F-TA-E（常规轮复核）→ F-TA-F 终验（T2/T3 无条件兜底 + TC-15/17/20 真链与 OBSP-6 链补验）→ GATE3。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```

## 10. 修复轮重走（BUG-TAE-1 修复验证 · F-TA-E 重走，波次 25）

> 覆盖提交：worktree `feature/002-tools-common-operations` @ **`555f597`**（DA 修复轮 1：`src/agent/session.ts` +26/−1）+ **`93711a0`**（本工序 `test:` 探针扩展，不改业务代码）。判据不变：01 冻结 sha256 `871a4173…3920d` + 03 v1 定稿。CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK。

### 10.1 BUG-TAE-1 复验（修复验收）

- **修复形态**（`555f597`，与 02 §4.5 挂载门原设计一致）：`opts.mcp` 存在时构造 `sdk.createMcpExtension({ loadConfig: () => buildLoadedMcpConfig(config.stateDir), startupWaitMs: 10_000 })`，工厂列表连接式插入 `[discovery, sdkMcp, 宿主守卫, 自定义]`；挂载前 `mkdirSync(agentDir, {recursive:true})`（try 包裹、SDK 兜底）。
- **复验证据**（`test/chat/mcp-real-assembly-tae.test.ts` @ `93711a0`，实跑）：测试 1「TC-14 真装配」**448ms 转绿**——受控 stdio server 进程创建（标记文件）+ `mcp__fix__read_doc` 进入会话声明集合（`getActiveToolNames`，direct 曝光）；测试 2「TC-19 配置单源」绿（全局/项目 mcp.json canary 0 加载）；**新增协议层证据**：夹具协议日志断言 `initialize` + `tools_list` 真实往返（声明来自 server 真实清单——SDK↔server 协议链实证）。
- **判定：BUG-TAE-1 CLOSED（复验通过）。** 首轮 12s 稳定红 → 修复后亚秒级绿，AC-5「发现→加载→调用全链」的可发现/可声明面恢复；守卫管道（授权/审批/熔断/审计/脱敏）经 `mcp-assembly.test.ts` 8 例回归绿继续在位。

### 10.2 修复引入面检查（任务范围 3）

| 检查项 | 结论 | 证据 |
|---|---|---|
| `mkdir agentDir` 副作用 | **无害**：仅确保目录在位（SDK MCP 扩展缺省写 `mcp.log`/`mcp-auth.json`）；try 包裹、失败由 SDK 兜底；探针断言 `agentDir` 为目录 | 探针测试 3 绿 |
| BR-001 未启用零工厂零连接 | **保持**：挂载门仍在 assembly（privileged && enabled && servers 非空）；会话级探针——同一 mcp 配置下不传 `opts.mcp` → server 不创建（标记 pid 不变，2.5s 窗口）；`batch-assembly` NFR-1 例回归绿 | 探针测试 3 + 批量套件 |
| 双工厂挂载顺序 | **[discovery, sdkMcp, 守卫, 自定义]**：SDK 传输扩展先于守卫；守卫经 `tool_call` 钩子收口与传输解耦（block→SDK createErrorToolResult，probe H1 实证），顺序不影响审批前 0 执行语义；MCP 套件 16/16 无回归 | 探针 + mcp-assembly/mcp-hook-probe/batch-assembly/obsp1 |

### 10.3 受影响面重跑（最小充分）

| 范围 | 结果 |
|---|---|
| MCP 相关套件（mcp-assembly 8 / mcp-hook-probe / batch-assembly / obsp1-managed-execute） | **16/16 绿** |
| B 新增套件抽查（探针 + delegate/panel/doctor-tool-audit/job-process/execute-code/web-search/workspace-patch/workspace-state） | 47 例 46 绿 + 1 设计内红（BUG-TAE-2 验收用例） |
| 受影响既有双入口/装配（e2e / assembly / cli） | **33/33 绿**（共享 session.ts 装配链无回归） |
| **T2 全量**（共享模块变更触发成立） | **636 例 626 通过 / 5 失败 / 5 跳过**（@ `93711a0`） |

### 10.4 四签名对照（本轮全量）

| 签名 | 本轮复现 | 备注 |
|---|---|---|
| #1 `test/channel/wecom.test.ts:159` | **复现** | A 定性延续 |
| #2 `test/chat/task-workorder.test.ts:352` | **复现** | 两态 flake：DA 本轮未复现、本轮复现——恰为 A 定性的两态特征，不计新回归 |
| #3/#4 `test/tools/coding-sandbox.test.ts:169/231` | **复现** | macOS tmpdir realpath 平台敏感 |
| （非签名）`test/chat/mcp-real-assembly-tae.test.ts:202` | 设计内红 | BUG-TAE-2 修复验收用例（§10.5），非回归 |

跳过 5（pdftotext ×4 + p7zip ×1）与 A 基线相同。**新增失败 0。**

### 10.5 新发现 BUG-TAE-2（MED-HIGH）：`session.dispose()` 不回收 MCP stdio 子进程（每次 dispose 泄漏）

- **复现**（探针测试 4「TC-14 dispose 零残留」，@ `93711a0` 稳定红，~250ms）：真装配创建会话（server 进程创建 ✓）→ `session.dispose()` → 断言 server pid 已终止 → **失败（pid 仍存活）**。
- **期望**（冻结判据）：FR-5「关闭时子进程与连接回收（**0 残留**）」/ NFR-4「stdio 子进程退出后 0 残留连接」/ NFR-1「启用 MCP 时常驻子进程数 = 启用的 stdio server 数」。
- **实际**：dispose 后 server 进程残留。**根因**（SDK 1.7.0 实码定位）：MCP 扩展仅在 `session_shutdown` 事件关闭连接（`dist/extensions/mcp/index.js:1112`）；而 `AgentSession.dispose()`（`dist/core/agent-session.js:1074`）**不 emit `session_shutdown`**——SDK 仅在 reload（`agent-session.js:3113`）与 runtime `quit`/`teardown`（`agent-session-runtime.js:125/330`）路径 emit。宿主会话生命周期（ChatRouter TTL 回收/retire、编码子会话用后弃、serve 关停——`router.ts:211/352`、`assembly.ts:194/486`、`serve.ts:304`）全走 `session.dispose()` → **每次 dispose 泄漏一个 server 进程**（02 §4.5「session_shutdown 交 SDK 停机」的委托假设对 dispose 生命周期不成立）。
- **影响**：长驻 Pi 进程上随会话回收累积泄漏（2GB 档敏感）；「关闭回收 0 残留」冻结判据失败。无安全放大（进程归属宿主、未启用则零创建）。
- **修复方向**（DA 修复轮 2/2 余额可用）：SDK **公开导出** `AgentSessionRuntime`（`index.d.ts:20`）且其 `dispose()` 顺序正确——`session.abort()` → `emitSessionShutdownEvent` → `session.dispose()`（`agent-session-runtime.js:326-335`，`get session()` 保持兼容）。宿主 `createBotSession` 改经 `createAgentSessionRuntime` 装配并暴露 runtime 级 dispose（或在返回对象上以 `runtime.dispose()` 替换 `session.dispose`），全部宿主 dispose 调用点无需改动。**验收 = 探针测试 4 转绿**。
- **严重级别**：MED-HIGH（冻结回收判据失败、资源随回收累积；不阻断 AC-5 主链可发现/可声明/可调用）。

### 10.6 汇总结论（更新）与 TA-F 兜底清单（终版）

**汇总结论：有条件通过。** BUG-TAE-1 CLOSED（修复复验通过、受影响面零回归、T2 仅四签名+设计内红）；放行条件与终验关注 = BUG-TAE-2 修复（验收用例已备，修复轮 2/2 余额）。

**TA-F 兜底清单（终版，逐条）**：
1. **BUG-TAE-2 修复复验**：探针测试 4 转绿（dispose 后 server 进程终止）+ 一次 TTL 回收/retire 场景零残留抽查。
2. **TC-15（HTTP MCP 真链）**：建受控 Streamable HTTP 夹具（可复用协议日志模式）——超时 ≤120s、断连退避重连、在途并发 4。
3. **TC-17（工具变更真链）**：server 增删工具 → 下一次请求声明刷新、被删工具旧 schema 0 执行、声明快照结算。
4. **TC-20 真链段**：写工具批准后**真实后端执行恰 1 次**（守卫 armed-retry 已绿，补传输层闭环）。
5. **TC-18/TC-43 非平凡声明断言**：direct 即时声明 + **deferred 经 `tool_search` 激活可达**（探针已证 direct；deferred 激活链留终验）+ 越权入口恒 0。
6. **OBSP-6 retire 链取证**：mcp 结构变更 → 60s sweeper retire → 新 loadConfig 生效（无需重启）。
7. **模型驱动调用回执全链**（e2e）：本轮以协议握手（initialize/tools_list 往返）+ 守卫管道（mcp-assembly 绿）分层取证；模型循环驱动的「prompt→tool_call→transport→回执」全链由 T3 e2e 补全。
8. **T2 全量 + T3 e2e（NFR-6 原命令）无条件兜底** @ 最终验收提交；四签名按既定口径对照。
9. **维持项**（不回改/已记录）：D3 armed-retry 偏差成立；敏感目标检查拓宽（写族+read）与 postmortem sweeper 激活为已记录行为变化；`/result` 未交付沿编排者裁决（对账走 `doctor --tool-audit`）。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```

## 11. BUG-TAE-2 修复聚焦复验（TA-E 收尾 · 波次 27）

> 覆盖提交：worktree `feature/002-tools-common-operations` @ **`47f7e65`**（DA 修复轮 2：`src/agent/session.ts` +30）+ **`9422702`**（本工序 `test:` 证据提交：dispose 幂等用例 + 验收用例标题定稿）。缺陷修复预算 2/2 已用尽；本轮复验通过，无 BLOCKED。

### 11.1 复验证据（修复验收）

- **修复形态**（`47f7e65`，与上轮建议方向一致）：`createBotSession` 以 SDK 导出的 `AgentSessionRuntime` 包装会话、对外 `dispose` 替换为 `runtime.dispose()`（abort 在途轮 → `session_shutdown`（MCP 扩展杀 stdio 进程组）→ `session.dispose` → `settleCredentialWrites`——与 SDK 自身退出路径同序）；首次 dispose 走 runtime 链、重复 dispose 保持 A 语义（`runtimeDisposed` 守卫 + `baseDispose` 幂等）；`createRuntime` 回调抛错（minipibot 无 /new//resume 替换流）。
- **探针全文件 5/5 绿**（`test/chat/mcp-real-assembly-tae.test.ts` @ `9422702`，实跑）：
  1. TC-14 真装配（BUG-TAE-1 回归锚）456ms 绿；
  2. TC-19 配置单源绿；
  3. 调用回执协议层 + BR-001 会话级零工厂 + agentDir 修复面 2.72s 绿；
  4. **TC-14 dispose 零残留（BUG-TAE-2 修复验收）238ms 绿**——`session.dispose()` 后 server 子进程终止（首轮稳定红 → 修复后绿）；
  5. **dispose 幂等（本轮新增）213ms 绿**——重复 dispose 不抛错、runtime 链恰一次、server 进程终止。
- **判定：BUG-TAE-2 CLOSED。** FR-5「关闭时子进程与连接回收（0 残留）」/NFR-1/NFR-4 判据恢复。

### 11.2 dispose 消费点核对（对照 DA 汇报「10 处：7 await + 3 fire-and-forget」）

- **await 类消费点**（dispose 链完整完成语义）：`router.ts:211`（ChatRouter 淘汰/TTL 回收——`test/chat/router.test.ts` 27 例绿覆盖淘汰路径）、`router.ts:352`、`assembly.ts:194/486`（编码子会话/one-shot）、`coding-agent.ts:172`、`attachment-service.ts:63`、`serve.ts:304`（关停）——签名兼容（`TurnSession.dispose` 声明 `()=>void`、赋 async 函数，await 调用方拿到完整完成语义）。
- **fire-and-forget 消费点**：`workflow-runner.ts:132`（`finally { session.dispose(); }`）——代码核查：dispose 已 async 化但调用形态不变、链在后台完成（工作流返回不被阻塞、abort 顺序不受影响）；`workflow-runs`/`workflow-scheduler`/`cronjob-manage` 套件 **17/17 绿**佐证该路径现有行为无回归。
- **重复 dispose 幂等**：本轮补专项用例并绿（测试 5）——`runtimeDisposed` 守卫第二次 dispose 走 `baseDispose()`（SDK dispose 幂等，A 语义保持）。
- **session/router 回归**：`test/agent/session.test.ts` + `test/chat/router.test.ts` **27/27 绿**；MCP 套件（mcp-assembly/mcp-hook-probe/obsp1/batch-assembly）**16/16 绿**；`npm run build` 干净（exit 0）。

### 11.3 四签名对照（定向三文件 @ `9422702`，状态记录不修复）

| 签名 | 本轮复现 | 定性 |
|---|---|---|
| #1 `test/channel/wecom.test.ts:159` | 复现 | A 定性延续（陈旧断言 vs 故意试跑门禁） |
| #2 `test/chat/task-workorder.test.ts:352` | 复现 | flake 两态（DA 修复轮 2 自验未复现、本轮复现——符合定性） |
| #3/#4 `test/tools/coding-sandbox.test.ts:169/231` | 复现 | macOS tmpdir realpath 平台敏感 |

三文件 38 例 34 绿 + 4 失败=恰好四签名，**零新增失败**；跳过类（pdftotext/p7zip）与基线相同。DA 修复轮 2 自验全量 636/628/3（task-workorder 未复现态）与本轮定向复现态合并观察，符合两态定性。

### 11.4 汇总结论（终版）

**通过。** BUG-TAE-1 / BUG-TAE-2 均 CLOSED（复验证据见 §10.1/§11.1）；「缺陷修复 2 轮」预算内收敛，无 BLOCKED。遗留 = TA-F 兜底清单（§10.6 九条维持不变，以在盘版本为准）：TC-15/17/20 真链、TC-18/43 非平凡声明断言、OBSP-6 retire 链取证、模型驱动 e2e、T2 全量 + T3 e2e（NFR-6 原命令）无条件兜底；D3 armed-retry 偏差维持不回改，敏感拓宽与 postmortem 激活为已记录行为变化。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```

## 12. 终验轮（F-TA-F · 波次 28）

> 覆盖提交：worktree `feature/002-tools-common-operations` @ **`f279041`**（分支累计 12 提交 `e2a1bc7..f279041`：DA 六提交 + TA 四次 `test:` 证据 + DA 两轮修复 `555f597`/`47f7e65`；业务代码与 `9422702` 一致，`f279041` 仅新增终验测试证据文件）。当时分支 HEAD=`f279041`。**终验结论：通过。** CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK。

### 12.1 常规轮核对判定

首轮报告与聚焦复验的实跑记录：T2 全量 636/628/3 基于 `93711a0` 期 HEAD、T3 显式命令仅覆盖 `e2a1bc7..bd5458d` 期——**均未覆盖最终代码提交（BUG-TAE-1/2 两轮修复在其后）** → 按终验轮规则无条件执行 T2+T3（本节即实跑记录）。

### 12.2 档位执行（实跑记录 @ `f279041`）

| 档位 | 执行 | 结果 | 耗时 |
|---|---|---|---|
| T0（受影响套件） | **实跑**（并入 T2 全量；另有探针/终验收纳文件定向实跑） | `mcp-real-assembly-tae` 5/5、`mcp-taf-acceptance` 3/3、MCP 套件 16/16、session/router 27/27、workflow 三套件 17/17 | ~12s |
| **T2 全量回归** | **实跑**：`npm run build`（exit 0）+ `MINIPIBOT_TEST_SDK=1 npm test` | **640 例 631 通过 / 4 失败 / 5 跳过**。4 失败恰为四签名：#1 `wecom.test.ts:159`（复现）、#2 `task-workorder.test.ts:352`（两态——本轮复现，符合 A 定性）、#3/#4 `coding-sandbox.test.ts:169/231`（复现）。**零新增失败**；5 跳过=环境缺工具（pdftotext ×4、p7zip ×1，与基线相同）。与常规轮 636/628/3 对照：+4 例=聚焦轮幂等用例 + 本轮终验收纳 3 例，失败数差异 = task-workorder 两态（逐例可定位，无未知差异） | ~42s |
| **T3 e2e（NFR-6 显式命令 + B 装配证据文件）** | **实跑**：`MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts` + 本批新增真实装配文件（mcp-taf-acceptance / mcp-real-assembly-tae / batch-assembly / obsp1-managed-execute / mcp-assembly / mcp-hook-probe） | **69 例 68 通过 / 1 失败**——唯一失败=签名 #1（该命令域内唯一基线签名文件 wecom）；真 Pi SDK 离线装配（真 `createBotRuntime`/`createBotSession`、无网络）全部绿 | ~7s |

### 12.3 §10.6 兜底清单九条逐项结论（终版）

| # | 兜底项 | 终验结论 | 证据 |
|---|---|---|---|
| 1 | BUG-TAE-2 修复复验 | **CLOSED**（聚焦轮 §11：探针测试 4 转绿 238ms + 幂等用例绿）；retire/TTL 场景零残留 = dispose 语义等价（全部消费点经 runtime 链，`router.ts:211` 淘汰路径由 router 套件 27 例回归覆盖）+ 本轮 TC-14 生命周期测试 dispose→停用→重建链绿 | §11 + `mcp-taf-acceptance` 测试 3 |
| 2 | TC-15 HTTP 真链 | **通过（真链实跑）**：受控 Streamable HTTP server（`test/fixtures/mcp-http-server.mjs`）——发现→声明（663ms）→协议握手（initialize/tools_list 真实往返日志）→断连（SIGKILL）→重启同端口→**SDK 退避重连恢复声明** + **旧调用不重放（tools_call 0 次）**；单次超时 ≤120s 与在途并发 4 的守卫侧判定由 mcp-assembly 套件绿（busy/递减 + timeout schema fail-closed） | `mcp-taf-acceptance` 测试 1 |
| 3 | TC-17 工具变更真链 | **通过（真链实跑）**：stdio 夹具工具清单控制文件 + `notifications/tools/list_changed`——SDK **响应通知重拉清单（tools_list ≥2 次）**、被删工具从声明集合消失（**模型 0 可见=旧 schema 失效可观察面**，823ms） | `mcp-taf-acceptance` 测试 2 |
| 4 | TC-20 真链段（批准后真实执行恰 1 次） | **降级为装配级等价断言**：守卫 armed-retry 全语义绿（首次 block 出卡/批准武装/**原样重发恰放行一次**/再发重新出卡/换参 digest 拒/TTL）+ 传输层真实调用能力（TC-15/TC-14 真链 + 协议日志 tools_call 通道实证）+ SDK 管道语义（mcp-hook-probe H1/H2：block reason 模型可见、嵌套过钩子）。等价性：恰一次语义由守卫判定层保证（与传输解耦），传输层仅承接放行后的单次调用——两段各自实证 | `mcp-assembly` write 路径 + probe H1/H2 + TC-15 协议日志 |
| 5 | TC-18/43 非平凡声明断言 | **通过（真会话）**：direct 即时声明真链实证（TC-14/15/17 三例 `getActiveToolNames` 含 `mcp__*`——非平凡正向断言）；**codemode 未激活**（OBS-1）：`buildLoadedMcpConfig` 覆写断言绿 + 探针/终验真会话无 codemode 执行面；**deferred 经 tool_search 可达**：守卫 `canActivate`/`deferredToolNames` 绿 + 激活机制为 A 已验收资产（`tool-discovery-tae.test.ts` 真会话激活/撤权链绿）+ B 增量接线（deferredNames ∪ MCP 名、activationAllowed 谓词）在 `batch-assembly` 绿；越权入口恒 0（群聊/普通单聊/子会话矩阵格）绿 | 探针 + `mcp-taf-acceptance` + `mcp-assembly` + `tool-discovery-tae` |
| 6 | OBSP-6 retire 链 | **通过（装配等价）**：停用 → 新会话（重建后新 loadConfig 现读）→ **0 声明 0 连接**（server 不再被创建，2.7s）；retire 触发机制（60s sweeper）为 A 既有已验收语义（`refreshExternalMemory`/`retireAllIdle` 套件回归绿），B 增量=重建后配置生效面（本测试实证） | `mcp-taf-acceptance` 测试 3 |
| 7 | 模型驱动调用回执全链 | **降级为装配级等价断言（任务条款 ④）**：SDK 管道语义由真 agent-loop `runToolCall` 实证（H1 block reason 模型可见/H2 嵌套过钩子）+ 真会话声明/协议链（TC-14/15/17）+ 守卫管道（armed-retry/熔断/审计）。等价性：模型决策发起调用属 LLM 行为而非宿主装配面；宿主侧全链各段（声明→钩子收口→传输→结算）已分段实证 | mcp-hook-probe + TC-15/17 + §11 |
| 8 | T2 全量 + T3 e2e（NFR-6 原命令）@ 最终提交 | **实跑兑现**（见 §12.2：640/631/4/5 + 69/68/1） | 本节 |
| 9 | 维持项 | **回归确认**：D3 armed-retry 口径维持（mcp-assembly write 路径绿）；敏感拓宽（`workspace-state.test.ts` isSensitivePath + pi-coding 敏感前置门，T2 绿）；postmortem sweeper 激活（`postmortem.test.ts` T2 绿）；`/result` 裁决口径（对账走 `doctor --tool-audit`——**CLI 实跑三项全过**：三事件 appendDurable→CLI 查询固定字段投影（requested/started/settled、终态唯一）→无效 ID「保留范围内无记录」不臆造终态）；OBSP-1 装配断言 @ 最终提交（`obsp1-managed-execute` T2 绿）；BR-001 @ 最终提交（**离线启动实跑**：SIGTERM 优雅退出、doctor「MCP 未启用零连接零子进程」、未启用配置零连接零子进程；探针测试 3 会话级零工厂） | 本节实跑记录 |

### 12.4 降级留痕与局限说明

1. **TC-20 真链段、模型驱动调用回执全链**：降级为装配级/管道级等价断言（§12.3 #4/#7）——根因 = headless 测试基建无 LLM（现有 e2e 的「脚本化模型」运行于 fake TurnSession 宿主层，非真 agent loop）；SDK 工具执行入口（`ctx.executeTool`）仅存在于 agent-loop 工具上下文，测试无法在真会话内无模型发起 MCP 调用。等价性论证见 §12.3；局限：模型可见性的最终确认（block reason 回到模型、调用结果回执呈现）留待真实部署冒烟（A §7 签收边界）。
2. **deferred 经 tool_search 激活可达**：降级为「守卫谓词 + A 批激活机制回归 + B 接线断言」组合（§12.3 #5）——tool_search 工具为 SDK 扩展注册，测试内无模型触发路径；A 批 `tool-discovery-tae` 已实证同一发现工厂的真会话激活/撤权链。
3. **Docker 真实 daemon**（TC-08/30/32/33 实跑段）：维持 fake runner 口径登记待环境（OP-5/NFR-6 双轨），未做真实 daemon 验证（任务约束）。
4. **真实企微 / Pi 4 设备 / 外部搜索提供方 / MCP 官方目录**：签收边界沿 A §7/NFR-6，不在本轮分母。
5. **TC-15 断连窗口声明收撤**：SDK 在退避重连窗口保留声明（实测行为）——冻结判据仅要求「断连重连后工具可用、旧调用不重放」，本轮按冻结判据取证；断连期间模型调用的失败回执形态留真实部署冒烟确认。

### 12.5 新缺陷清单

**无（BUG-TAF-x = 0）。** 终验过程中 TC-15/TC-17 首跑失败经定位均为**测试自身问题**（fixture 引用不存在的 `fs.watchFileSync` API；测试将 marker 首行 pid 误读为端口；断连收撤断言强于冻结判据）——已修正为 `test:` 提交 `f279041`，非产品缺陷。

### 12.6 终验汇总结论

**通过。** AC-1～9 判据在最终提交 `f279041` 上：T2 全量 640/631/4/5（失败全部=四签名 A 定性延续）、T3 真装配/真链/兜底九条兑现、无新缺陷、降级项均有等价性论证与签收边界。流转：**进 GATE3**（终验五件套：01/02/03/04+代码@`f279041` 分支 `feature/002-tools-common-operations`）。

```
CLI_RESULT role=TA primary=pi actual=pi attempt=1/2 status=OK
```
