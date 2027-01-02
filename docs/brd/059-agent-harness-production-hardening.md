# BRD-059：Agent Harness 生产化收敛（控制循环 / 规划 / 执行 / 反思 / 记忆 五层对照与补齐）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **P1–P3 + P4-R5/P5-R8 + R1 只读重跑已实现**（2027-01-02：R1 事件日志 + `runlog` + 保留期、R7 指纹、R2 卡死规则、R3 预算池与跨子任务继承、R4 计划 DAG 静态校验 P3-1）；P3-2 并行扇出与 R6 记忆治理、doctor 断言待后续 |
| 日期 | 2027-01-02 |
| 来源 | 外部架构材料《How I Build AI Agents》（Soheib Kiani，33min）＋本项目维护者要求「对照本仓给出可执行方案」。材料的核心判据：同任务同模型、仅换外围规划方式，延迟 5.0s→1.4s、Token 28,500→9,100；以及「症状与病因永远错位」——弱记忆在日志里像坏计划，坏计划在现象上像坏执行。 |
| 目标用户 | 运营者（可观测与降级告知）；管理员（卡死回执、预算拦截文案）；维护者（归因与回放） |
| 需求一句话 | 不换模型、不加多 Agent、不重写内核：把材料里的五层职责逐条对照本仓现状，只补「事件日志与回放、进度/卡死规则、Run 级预算、计划静态校验、评审器校准、记忆治理、harness 指纹、降级矩阵」这八处**确定性代码**缺口，每项缺省关或纯只读。 |
| 架构边界 | 全部落在既有宿主层（`src/chat`、`src/ops`、`src/agent`），复用 session-index / coding-tasks / diagnostics / approval 既有持久化；**不触碰** pi SDK 装配不变量、审批/沙箱/白名单的安全语义、工具注入矩阵；不引入外部依赖。 |
| 关联 | BRD-014/050（审批与信封）、BRD-025（编码任务记录）、BRD-017（会话索引）、BRD-026/031/035（评审与证据等级）、BRD-045（删除可逆化＝降档典范）、BRD-049（任务生命周期/心跳/卡死提醒）、BRD-020（模型故障转移）、BRD-054/056（哨兵式护栏与度量源） |

---

## 1. 判断：本仓已经是「harness 先行」的形态

材料里最容易被误读成「要重建一套 Agent 框架」的部分，在本仓其实已经成立：MiniPiBot 的价值几乎全在模型之外那层确定性代码上——审批门禁链、bwrap 沙箱、白名单 argv 直跑、受管审计（三边界 fsync）、信任档位工具注入、workspace 单写者锁、任务记录与检查点、故障转移虚拟模型。**模型只负责提议，宿主负责判定与执行**。

因此本 BRD 的定位是**对照体检 + 定点补齐**，不是架构替换。下面第 2 节是体检结果（含代码/BRD 证据），第 3 节只列体检出的缺口，第 4 节把需要 owner 拍板的口径集中列出。

---

## 2. 五层对照（现状 → 判定）

判定口径：**达标**＝材料要求已被确定性代码覆盖；**部分**＝有承载但缺材料指出的关键约束；**缺口**＝无承载。

### L1 Control Loop

| 材料要求 | 本仓现状（证据） | 判定 |
|---|---|---|
| 显式状态转换表 + **状态×工具白名单**硬绑定 | 信任档位静态注入（`src/chat/assembly.ts` `trustFor`/`chatToolsFor`）＋任务面板 CAS 状态机（`task-panel.ts`）＋审批状态机（`approval.ts`）＋工作单阶段（`task-workorder.ts`）。**没有**「运行态 × 工具白名单」：编码子会话在 acting/checking 之间切换时，编辑与测试工具始终同时在册 | 部分 |
| 进度指标（单调递减）+ 卡死规则（连续 3 次不降→重规划→挂起） | 有**广度**护栏：单轮同工具 20 次熔断（`tool-breaker.ts`）、单轮超时 abort、编码预算 600s、后台作业 10min 无输出提醒（BRD-049 R4）、2min 心跳（R3）。**没有**进度数字（失败检查数/未解决阻塞数）与「不降即卡死」判定 | 部分 |
| Append-Only 事件日志 + 崩溃续跑 + **按步回放** | 续跑：编码任务记录（`coding-store` BRD-025）＋ 确认边界/检查点（BRD-051）已可跨重启续跑；会话轮有 JSONL 与派生索引（BRD-017）。**回放缺口**：编码子会话是 `inMemory`（`coding-agent.ts:209`），逐轮 context 不落盘，"钉住第 9 轮只改一个变量重放"无法做 | 部分 |
| Lease + 写前幂等查 | workspace 锁 fail-fast＋pid 存活判清理（`workspaces.ts:143/188/194`）；任务 journal pending→written＋sha 三态推断（BRD-025）。单机 pid 语义已等价租约；**跨进程外部写**无幂等键反查（如"PR 是否已创建"） | 部分 |
| 子 Agent 共享预算池 | 只有**并发**预算（`installModelWorkBudget` 的 workload 槽位）、并行度上限（delegate 2）；无 per-run 成本/Token 预算 | 缺口 |

### L2 Planning

| 材料要求 | 本仓现状 | 判定 |
|---|---|---|
| 计划节点 4 要素（id/goal/depends_on/done_condition）+ 静态校验 | `propose_plan`（BRD-014 R4）有 goal/steps/expectedCommands/paths，workorder 有阶段与检查点（BRD-051 R4）；`done_condition` 由宿主验收检查集承担（`project-verify`）。**无** depends_on/DAG、无计划级静态校验（白名单、环、缺判据） | 部分 |
| 数据化 DAG → 并行扇出 | `delegate_task` 可并行（缺省 2）；阶段串行 | 部分 |
| 两级规划 + 3 条重规划触发器 | workorder 阶段即粗两级；无「同步骤连续失败 2 次／新事实推翻假设／用户改目标」触发器 | 部分 |

### L3 Execution

| 材料要求 | 本仓现状 | 判定 |
|---|---|---|
| 工具三档分级 + 主动降档 | L1 只读免审清单；L2 可逆写（trash 桶＝删除降档，BRD-045）；L3 不可逆写（敏感/硬拒+人工卡）。降档是本仓既有方法论 | **达标** |
| 重试分类学（429/5xx 退避 vs 400 不重试） | SDK retry 3＋模型 failover（BRD-020）；shell 只读步超时自动重试恰一次（BRD-028）。**无**显式「可重试/不可重试」分类与抖动退避 | 部分 |
| 大输出卸载落盘 | `spillover`（100K 阈值）+ 受管产物 `tool_result_read`/`/result` | **达标** |
| 沙箱状态外置（沙箱可 kill） | 编码在 workspace 实盘 + 检查点；bwrap 只做视图隔离 | **达标** |
| 密钥零落地 + 出站代理代填 | `auth.json` 隔离、gateway token 仅 env、`redactText` 全链脱敏、沙箱敏感遮蔽 | **达标** |

### L4 Reflection / Memory

| 材料要求 | 本仓现状 | 判定 |
|---|---|---|
| 校验四级阶梯（运行证据 > 外部权威 > 独立评审 > 自省） | 证据等级三级（`run-proven`/`code-pointed`/`inferred`，BRD-031 R1）＋独立评审模型角色（BRD-026）＋宿主验收回执＋只读评审子会话 | **达标** |
| Check the Checker（评审器校准：漏报/误报统计） | 无。评审质量目前只能靠人读报告 | 缺口 |
| 记忆元数据（source/date/scope）＋过期清理 | scope 由目录强制（`memories/<chatKey>`）；编码经验带来源/验证时间（BRD-027）；**memory 条目无统一 source/date、无 TTL/未用淘汰** | 部分 |
| 权限过滤先于召回；外部内容不得升格为规则 | 召回限当前私有目录（BRD-011 R3 撤写工具、router 候选限范围）；威胁扫描＋候选人工确认（BRD-029/042） | **达标** |

### L5 Multi-Agent 与生产化 5 件套

| 材料要求 | 本仓现状 | 判定 |
|---|---|---|
| 仅在三点理由下拆 Agent；One Writer | workspace 锁单写者；delegate 有界并行；swarm 远端红线（不写 memory、不继承管理员） | **达标** |
| 统一 Gateway | 入站 A2A/MCP 已收口（BRD-015）；**出站**外部系统仍走 connectors/bash 各自凭证 | 部分 |
| 四位一体原子版本号（model+prompt+tools+rules） | session-index 记 model/usage/lineage；**未记** prompt/tools/rules 指纹 | 缺口 |
| 5 维分项 Eval + Trace 归因 | 有总量与事件（session-index、diagnostics、task-performance、/tasks）；无「计划冗余步数/工具异常率/评审误杀率/记忆命中率/终止原因分布」 | 缺口 |
| 按任务成本核算 | session-index 有 costUsd；无 per-run 预算与超支拦截 | 部分 |
| 故障降级矩阵 | 模型故障→failover ✓；审计/安全检查不可用→fail-closed ✓；**memory 初始化失败仅日志**，用户无感知（`createChatResource` catch → warn） | 部分 |

---

## 3. 需求（只补缺口；每条都写明缺省态与失败语义）

### R1 运行事件日志（run event log）与按步回放 — P1
- **写点**：编码委派（含 `/code --bg`、`/task run`、workorder 阶段）在既有任务记录之外，追加 `<stateDir>/runs/<runId>/events.jsonl`：`seq`（严格递增）、`state`、`event_type`（MODEL_OUTPUT/TOOL_CALL/TOOL_RESULT/HUMAN_DECISION/CHECK/STOP）、`payload_ref`（大体积走 tmp 产物句柄）、`input_tokens/output_tokens/cost_usd/latency_ms`。
- **回放**：`minipibot run replay <runId> --from <seq> [--override <file>]`（CLI，宿主侧；Dry-run 缺省）——用第 N 步之前的上下文快照重建子会话提示，仅允许覆写一个变量（模型/某条工具描述/某个检查命令），输出对照摘要。**不自动重放有副作用的步骤**：写类事件在回放中标记 `simulated`，只读与检查类可真实执行。
- **缺省**：日志**开**（纯追加、有界：单 run ≤2MiB、超限截断记 `truncated`）；回放为显式 CLI，不在模型工具面暴露。
- **边界**：编码子会话仍为 `inMemory`（不改变内存语义），事件由宿主在工具边界记录——因此回放精度是「工具/决策边界」而非「每一 token」。

### R2 进度指标与卡死规则 — P2（缺省关：`task.stuckRule`）
- **进度数字**（单一可选项，缺省取并）：①失败检查数 ②未解决阻塞项数。来源：`project-verify` 检查结果、任务记录 pending 项、workorder 阶段结论。
- **规则**：连续 3 次 `checking` 进度数未下降 → 判 `stuck` → 一次**受控重规划**（复用 task-workorder 的重排阶段，不新建编排器）→ 仍 stuck → `waiting_human` 挂起并发结构化求助单（失败范围/已试方案/缺失条件）。
- **失败语义**：判定所需数据缺失（无检查集、无阶段记录）时**不判 stuck**（fail-open 到现状），避免把「无法测量」误判成卡死。
- **边界**：不替代既有熔断/超时/心跳，四者并存；`off` 时行为与现状逐字节一致。

### R3 Run 级预算池 — P2（缺省关：`run.budgetUsd/run.budgetTokens/run.budgetMs`）
- 根 run 持有预算令牌；子任务（delegate_task、并行阶段、workorder 阶段）**从根 run 原子扣减**（进程内单点计数＋会话结束结算），超限时以可读文案拒绝新一步（不杀在途轮）。
- 与 BRD-020 failover 交互：切换模型不重置预算；与 BRD-054 L3 并列（内存限流、预算限流互不覆盖）。
- **缺省关**：开启才生效；关闭时零行为变化。

### R4 计划 DAG 静态校验（P3-1）与并行扇出（P3-2，缺省关）
- P3-1（纯校验，fail-closed）：`propose_plan` 可选新增 `nodes[]`（id/goal/depends_on/done_condition/tool/input_ref）；校验：tool 在信任档白名单内、depends_on 无环且只引用前序、每个变更节点必须有 done_condition、节点数 ≤10。**校验失败 = 拒绝出卡**（0 副作用）。
- P3-2（并行）：无依赖节点经 `delegate_task` 并行执行、统一汇合；并行读取结果按节点 id 归并；写节点恒串行（One Writer 不变）。
- **缺省**：P3-1 校验开（只会更早拒绝坏计划）；P3-2 并行缺省关。

### R5 评审器校准（check-the-checker）— P4（缺省关：`review.calibration`）
- 输入：最近 N（缺省 20）条**已完成且宿主验收通过**的编码任务记录（BRD-025 恒有回执）。
- 产出：对该批差异重跑评审 → 统计「漏报数（已知通过的变更被评出 deficiencies 且无运行证据）」与「误报/臆造数（发现无 file:line 或证据等级不成立）」。
- 呈现：`minipibot doctor --review-calibration` + `/skill stats` 相邻位置；**不自动改评审提示**（人读后决定）。
- 缺省关：人工触发式，避免无谓模型调用。

### R6 记忆治理 — P4（缺省关：`memory.governance`）
- 元数据：memory 条目写盘时携带 `source`（会话/命令/外部）、`date`、`scope`（已有目录边界，显式落字段便于审计）。
- 过期：`memory.staleDays`（缺省 180）内未被任何召回命中 → 标记 `stale` 进入候选清理（**先给候选，不自动删**，与既有候选确认流一致）。
- 前置过滤断言：召回路径加一条「候选 scope == 当前 chatKey 作用域」的显式断言（现状由目录实现，补断言防未来重构退化）。
- `off` 时零行为变化。

### R7 harness 指纹（四位一体版本号）— P1（纯记录，缺省开）
- 每轮在 session-index 追加 `harness: { model, promptHash, toolsHash, rulesHash }`：promptHash = 注入段（SESSION_RULES/输出规范/路由/锚定段）内容哈希；toolsHash = 本轮工具名＋schema 摘要；rulesHash = 决定性配置（审批模式、白名单、沙箱模式、敏感/硬拒清单）哈希。
- 用途：①线上成功率变化时按指纹切片归因（材料「5 维指标」的前置）②灰度/回滚的判定依据 ③评审/复盘的证据链。
- 仅记录，不影响任何判定路径；失败 fail-open（记录失败不阻塞轮次）。

### R8 降级矩阵显式化 — P5（文档 + doctor 断言）
- 固化三行矩阵并落 doctor 体检：模型不可用→failover（已实现，配置缺失时**等待重试而非静默降级**）；memory 不可用→**无记忆运行并在回复中显式告知**（新增：现在只有日志 warn）；安全检查不可用→写操作硬停 fail-closed（已实现，doctor 断言审计目录可写）。

---

## 4. 决策点（需 owner 拍板；每项给推荐）

| 编号 | 问题 | 推荐 | 理由 |
|---|---|---|---|
| D1 | 事件日志覆盖范围 | 仅编码类 run（含 workorder/后台） | 聊天轮已有 JSONL；编码 run 才是「贵且难复现」的部分 |
| D2 | 编码子会话是否改持久会话 | **保持 inMemory**，事件由宿主在工具边界记录 | 改持久会改变内存/装配语义（`AGENTS.md` 装配不变量），收益不抵风险 |
| D3 | 进度数字口径 | 失败检查数为主、未解决阻塞数为辅，取并集 | 两者都单调可测；单用易被「检查集为空」架空 |
| D4 | 卡死动作 | 重规划一次 → 挂起（不直接挂起） | 与材料一致；一次重规划成本可接受 |
| D5 | 预算缺省 | 缺省关；开启建议 $2 / 30min / 200K tokens | 树莓派场景以「防跑飞」为目的，不宜按大任务定额 |
| D6 | 校准样本来源 | 复用 coding-tasks 已完成记录 | 零新增存储，且带宿主验收回执（真值可信） |
| D7 | 指纹缺省 | 开（纯记录） | 无行为变化，是后续归因的前置 |
| D8 | 记忆 stale 阈值 | 180 天未命中，先候选不自动删 | 与既有候选确认流一致；避免误删有效经验 |

---

## 5. 非目标（明确不做，防范围膨胀）

1. 不重写 agent 内核、不替换/包裹 pi SDK、不引入 LangGraph 类编排框架。
2. 不新增多 Agent：不因本 BRD 拆新 Agent（材料的三条理由本仓已由 delegate_task / 评审子会话 / swarm 覆盖）。
3. 不改审批、沙箱、白名单、敏感/硬拒的任何判定语义（本 BRD 只加可观测、预算与校验）。
4. 不做 Tree-of-Thoughts / 搜索式规划；不做向量库替换（记忆存储形态维持文件＋目录作用域）。
5. 不做「模型自省代替外部校验」类优化（材料明确自省只在主观品味有效）。

---

## 6. 验收（沿用本仓纪律）

- 每条需求：**e2e 装配级断言**（工具可见性 + 系统提示内容/行为）＋ 单测；库接缝单测不算数。
- 新增检查/守卫必须在**真实历史错误**上失败过才落地（AGENTS.md「开发守卫规范」）；否则不写。
- 缺省关的项必须证明 **off = 现状逐字节一致**（对照测试，如 BRD-045/054 先例）。
- 可观测单点：卡片/回执文案统一走既有单点（`task-notify` / `risk.ts` / `redact`），禁止在别处复制。

---

## 7. 分期顺序（与材料「反序搭建」一致：先 Control → Check → Planning → Memory → Multi-Agent）

| 阶段 | 内容 | 行为影响 |
|---|---|---|
| P1 | R1 事件日志 + R7 指纹 | 零行为变化（纯新增写盘/字段） |
| P2 | R2 卡死规则 + R3 预算 | 缺省关 |
| P3 | R4 计划静态校验（P3-1）；并行扇出（P3-2）留待评估 | 校验只会更早拒绝坏计划 |
| P4 | R5 评审校准 + R6 记忆治理 | 人工触发 / 缺省关 |
| P5 | R8 降级矩阵文档化 + doctor 断言 | 仅可观测与告知 |

---

## 7.1 P1 落地记录（2027-01-02）

- **R1**：`src/ops/run-log.ts`（append-only、`seq` 递增、脱敏 + 临时路径擦除、单文件 20MiB × 3 份轮转、
  读取跨轮转串接并标 `rotated`、`pruneRuns` 每日保留期清理）＋ 接线 `coding-agent.ts`（run_start /
  tool_result / model_output / stop 四类事件，含 token/成本/耗时）＋ `minipibot runlog list|show|replay`
  （只读；`replay` 仅预演，真重跑留 P2 —— 不让回放成为第二个执行面）。
- **R7**：`src/chat/harness-fingerprint.ts`（prompt 只哈希注入段、rules 含信任档/审批/白名单/敏感硬拒/
  沙箱/后端/codemode）→ `ChatResource.harness` → `onTurnUsage` → `sessions/<…>/index.json`；
  同指纹不重写。
- **守则兑现**：detail 不含命令原文/输出（测试断言凭据与 stateDir 路径不落盘）；写盘失败 fail-open；
  轮转/保留期均有单测（含「超过 3 份不存在」与「rotated 标记」）。
- **命令命名澄清**：CLI 顶层 `run` 已被服务前台入口占用，故命令名为 `runlog`（首次实现时命名冲突，
  实测 `dist/minipibot run list` 会起服务，已改名并冒烟验证）。

## 7.2 P2 落地记录（2027-01-02）

- **R2（D3/D4 按推荐）**：`nextRepairStop` 增可选 `failingHistory` —— 连续 3 次「失败检查数」不降
  且仍 >0 ⇒ 新停止原因 `no_progress`（交付报告有独立文案）；与既有 `repeat_fingerprint` 互补。
  开关 `task.stuckRule`（注册进 `src/config/switches.ts`，缺省 false）：关闭时 `failingHistory`
  恒 undefined，判定路径与现状逐字节一致。**D4 的「受控重规划」** 本阶段以既有「定向修复轮 +
  交付暂停」承接（不新建编排器）；真正的 DAG 重排留 P3。
- **R3（D5 按推荐，env-only）**：`src/ops/run-budget.ts`（同 runId 跨步骤累加、超限只拦新一步、
  不杀在途、fail-open、有界记账表）；限额 `MINIPIBOT_RUN_BUDGET_USD/TOKENS/MS` 三者皆空即关闭。
  接线：编码委派开始前闸门 + 每轮 charge + 交付结算释放；修复循环每轮前复查。
- **未做（诚实边界）**：子 Agent（`delegate_task`）尚未继承根 runId——预算池目前覆盖单条编码 run
  的跨轮累积，跨子任务共享待 P3 与任务树接线一并做（BRD 原文的"10 个子 Agent 各自开配额"风险
  在单选编码链路上已消除，跨并行委派尚未覆盖）。

## 7.3 P3 落地记录（2027-01-02）

- **R4 P3-1（计划 DAG 静态校验，纯收紧）**：新增 `src/chat/plan-nodes.ts`（零依赖纯函数）＋
  `propose_plan` 可选 `nodes[]` schema。四类 fail-closed：id 重复/非法、depends_on 引用不存在或
  非更早节点（**一条约束同时排除环与引用后文**，无需图遍历）、`tool` 不在会话可用工具内、
  声明 `tool` 却无 `done_condition`。校验失败 = 拒绝出卡（零副作用、零执行）；未给 `nodes` 时
  行为与历史逐字节一致。回执附一行 DAG 摘要（节点数/起始节点/落工具节点），不把计划正文塞回上下文。
- **R3 继承面**：`withRunBudgetContext`（AsyncLocalStorage，嵌套保留最外层 runId）——编码委派的
  `runTurn` 整体在根 run 上下文执行；`delegate_task` spawn 前查根预算（超限拒绝新 spawn、不打断
  在途），子任务记账并入根池。材料所述「10 个子 Agent 各自开配额把 $5 变 $50+」至此收口。
- **未做（诚实边界）**：P3-2 **并行扇出**仍未启用——它要求把无依赖节点交给 `delegate_task` 并行并
  统一汇合，涉及结果归并与 One Writer 约束的再确认，留待单独评估；当前 DAG 只用于**校验**与
  人读对齐（材料列为 P3 的可选收益，非正确性前提）。

## 7.4 P4-R5 / P5-R8 落地记录（2027-01-02）

- **R5（只做能诚实做的那一半）**：`src/ops/review-audit.ts` + `minipibot review audit`——用**真实历史
  回执**统计评审器自身的契约合规性（缺三值结论/缺证据等级/缺 file:line/缺 Dropped 清单/首末不一致），
  零模型调用、只读、目录缺失返回空报告。**明确不做**「拿已知答案跑漏报率」：那需要重放历史变更 +
  模型调用，属人工触发的高成本面；本命令输出「最值得人工复核的 5 份」作为替代入口。
- **R8（降级可见化）**：`createChatResource` 捕获 memory 初始化失败后，向注入段加一条
  「记忆不可用（降级运行）」，要求模型在回复末尾如实告知用户；恢复后该段自动消失。群聊无记忆属设计
  而非降级，不受影响。
- **R6（记忆治理）未做——理由**：给 `@amaster.ai/pi-memory` 的条目加 source/date/未用淘汰，要改的是
  **上游 store 契约**（不是本仓文件格式），且「未用」需要召回命中埋点；在没有使用数据前做 180 天淘汰
  容易误删有效经验。留待该扩展支持元数据后再做，避免把治理做成拍脑袋。

## 7.5 R1 只读重跑落地记录（2027-01-02）

- `src/ops/run-replay.ts`（纯计划构建）+ `runlog replay --confirm`（CLI 全局 `--yes`）：
  **只读工具面**（编码子会话 readOnly：写/执行工具物理移除）+ **提示词可追溯**（`--prompt` > 任务记录
  goal > `run_start` 摘要）+ **必须有工作区身份**（任务记录缺失即拒绝——绝不在未知目录只读执行）。
- 三条边界的理由：重放只有价值在「换一个变量验证修复」，一旦它能写盘就成了第二个执行面；因此宁可在
  缺记录时**拒绝**，也不猜工作区。
- 已知取舍（写进 CLI 回执）：只读重跑**不取工作区锁**——可能读到在途编码的中间态；作为诊断可接受，
  但不作为验收证据。
- **未验证项（诚实记录）**：真实模型调用路径（`runPiCodingTurn` readOnly）本次未在本机实测（无 API key），
  仅单测覆盖计划构建与四条拒绝路径；上机首跑需人工确认一次输出形态。

## 7.6 P3-2 静态子集：执行波次披露（2027-01-02）

- `planWaves(nodes, { readOnlyTools })`：由依赖推出波次——无依赖只读节点同波可并行；**变更节点恒独占一波**；
  缺省只读集为空 ⇒ 声明 tool 的节点一律按变更节点处理（fail-safe，不谎报可并行）。
- 计划回执增一行「DAG：…；执行序 N 波（可并行 M 波）（当前仍串行执行，波次仅作披露）」。
- 为什么先只做静态：并行落地会改变执行拓扑，必须先确认「结果归并语义」与「One Writer 在新形态下仍成立」；
  把波次算成确定性数据之后，接线只剩「按波调用 delegate_task + 按节点 id 归并」一小步，且可先在只读波上试点。
- **仍未做**：真正的并行执行（缺省关、需单独评估）。

## 7.7 守卫补强（2027-01-02）

- 冷启动守卫扩到本轮新增的只读入口：`runlog list` 与 `review audit` 在**禁用重模块**的 loader 下必须
  正常退出（CLI 懒加载不变量，BRD-016 R7 同口径）。这条守卫的意义是防回归：以后谁把 SDK/模型运行时
  误 import 进这两个命令，测试立刻红。
- 相邻守卫（同批已存在）：审批卡「写门禁载体」不可放行、run-log detail 不含凭据与 stateDir 路径、
  计划节点 fail-closed 四类、预算池 fail-open 与嵌套继承。

## 8. 澄清记录（2027-01-02，逐条核对代码后落档）

1. **「续跑」不是缺口，「回放」才是**：本仓 BRD-025/051 已能做到崩溃后续跑（任务记录＋确认边界＋检查点 ＋ sha 三态推断）。材料里"第 6 步被 kill，14 次调用 → 9 次"的收益，本仓在**续跑**维度已拿到；缺的是**按步回放做归因**（改一个变量验证修复），这才是 R1 的重点。
2. **「沙箱状态外置」本仓天然满足**：编码在 workspace 实盘、检查点在 `<stateDir>/tmp/checkpoints`，bwrap 只是视图层——kill 沙箱不等于丢修改。
3. **「密钥零落地」本仓已达标**（auth.json 隔离 + gateway token 仅 env + 脱敏链），材料该条无需动作。
4. **「防 Reward Hacking」本仓用两层做**：`checking` 类工具物理不开放（只读评审子会话 ＋ `run_shell_script` 的敏感/硬拒先行），加上验证器改动强制披露（BRD-035 R5）。材料建议的「checking 态卸编辑工具」在本仓等价物是**只读子会话**，无需再造 FSM。
5. **「统一 Gateway」在出站侧仍是缺口**，但属于独立议题（connectors 凭证分散），本 BRD 只登记不实现，避免与 BRD-015 入站网关混淆。
6. **实测数据不外推**：材料里 3.7×/6.7× 等数字来自其基准；本仓任何收益必须按 `deploy/onboard-verify.md` 七问清单实测，缺单位/次数/波动范围一律按 inconclusive 表述。

---

## 9. 风险

- **R1 写盘放大**：事件日志是新增写盘面，需与既有 tmp/日志轮转同纪律（单 run 上限 + 每日清理 + 0600 原子写）；不做则可能反噬 SD 寿命。
- **R2 误判卡死**：进度数不可测时若 fail-closed 会把正常长任务打断——因此规定 fail-open（数据缺失不判 stuck）。
- **R3 预算与 failover 交互**：切模型不重置预算是刻意的，需在文档与 doctor 里写明，否则运营者会误以为"换模型能续命"。
- **R5 校准的自身成本**：重跑 20 条历史变更的评审有模型开销，故缺省关、人工触发、结果落盘可查。
