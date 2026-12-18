# 测试用例（v1 定稿）：编码执行与验证闭环（BRD-023）

> 状态：v1 定稿——已对齐 01-requirements.md 冻结 AC（GATE1-R1 复审 PASS 冻结版：FR-1~6 / AC-1..17 / FR-3 聚合映射 A1–A5 / 判定优先级宿主确定性规则）
> 变更身份：CHANGE_ID=023-coding-verification | TRACK=brd | 风险档=Standard | DOMAIN_ID=002-coding | 工序=F-TA-D（MODE=DESIGN）
> 底稿：本文件 v0 草案（F-TA-C 产出，FC-0~6 共 48 TC + RQ-1~8）；TC 编号沿用，新增续号，修订痕迹见 §3.8。
> 首期范围：project_verify 与交付验收状态、验证证据绑定、定向修复、受管调用上下文核对（R5）、交付报告；范围外项见 §3 FC-0 排除性案例。

## 1. 测试范围与分层策略（单测/集成/e2e 边界）

- **对齐基准**：01-requirements.md（GATE1-R1 冻结版）是本定稿唯一判定基准；发现的需求问题只记 §6 RQ 清单（RQ-9/RQ-10，随 v1 流入 GATE2 仲裁），不擅改需求。
- **L1 单测**：聚合映射 A1–A5 纯函数级（检查级终态组合→验收态投影）、判定优先级（会话终态恒优先于聚合表）、指纹/过期判定、修复停止条件、命令来源优先级、证据字段完整性——落 `test/chat/coding-agent.test.ts`、`test/chat/task-workorder.test.ts`、`test/tools/`（project_verify 单测新建）。
- **L2 装配级 e2e（必须）**：三入口工具可见性 + system prompt 内容 + ≥1 条受管读写 callId 审计终态断言——落 `test/e2e-coding.test.ts`；库接缝单测不单独算数（AC-13 硬性要求）。
- **L3 全量回归**：`npm test` 全绿 + `npm run build` 干净（AC-13 构成；TA-E/TA-F 兜底实测，当前 HEAD 基线待测勿沿用旧数）；真实企微/真实 LLM 计费端点不可依赖（fake transport/loopback）。
- **手工用例**：无——本期全部用例可自动化，「可自动化」列只区分 单测 / 集成e2e。
- **回归护栏**：需求 §10 列明既有 e2e 断言（主会话不直接持有 read/bash、结果标注工作区、编码过程不进主 transcript、审批门禁/敏感硬拒）不得退化，纳入 TA-E 回归范围。
## 2. 测试环境与基建（框架、命令、夹具、e2e 手段；含 v0 侦察结论，HEAD=ba8d106 develop）

### 2.1 框架与命令

- `node:test`；全量 `npm test`（=MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/）；仅 e2e `npm run test:e2e`；类型 `npm run build`（tsc --noEmit）；单文件 `node --experimental-strip-types --test test/<file>`。
- 测试隔离守卫：`test/helpers.ts` fakeConfig；stateDir 指向真实 ~/.minipibot 直接抛错——新用例一律临时 stateDir。
- 旧基线「500 项 491/4/5」已过期；TA-E 先实测当前 HEAD `npm test` 基线再增量判定（AC-13 的 build 干净/test 全绿由 TA-E 兑现，本工序不跑）。

### 2.2 编码委派链现状（改造点定位）

- `src/chat/coding-agent.ts` `runPiCodingTurn`（260 行）返回 `{status: ok|failed|cancelled|timed_out, text}`；**核心缺口**：L212 非空文本即 ok（AC-1 锚点）；abort→cancelled（L206）、超时→timed_out（L210）、空任务/门禁拒绝/无有效结果→failed（L160/162/214）。
- `src/chat/task-workorder.ts`（766 行）：`parseSkillSteps`（## Steps 复选框）→阶段清单；**消费点** `defaultRunPhase` L439 `turn.status !== "ok"` 即 failed——不感知验收态（AC-1 改造面）；编排循环：失败→停当前阶段、锁忙→paused、预算尽→failed、完成→finalReport；`/task resume|status|cancel` 已有。
- 三入口共用委派：`src/chat/assembly.ts`（pi_code_agent / delegate_task / `/code pi`=router-resource.ts resource.coding.runPi）；`src/chat/delegate-tasks.ts` L177 `turn.status !== "ok"` 即抛 agent_failed——验收态需映射子任务终态（AC-11 关联面）。
- 既有验收规则件 `src/ops/task-acceptance.ts`（ResultCheck/TaskResultError）为定时任务语义，需求 §6 明确不混用，仅结构参考。

### 2.3 受管 invoke 审计链与对账（FC-5 依赖）

- `src/agent/tool-invocation.ts`（583 行）：audit:requested→authorize→ApprovalGate→approval_decided+started→dispatch_intent→终复查→后端→settle CAS→audit settled；**三强制边界任一持久化失败→audit_unavailable 回执、后端执行 0**；终态 reasonCode（rejected/audit_unavailable/cancelled 等）可区分。
- 对账入口：`minipibot doctor --tool-audit <callId>`（doctor.ts + ToolAuditStore 脱敏投影，读取 0 执行）；既有测试 `test/agent/tool-invocation.test.ts`、`test/chat/doctor-tool-audit.test.ts` 可扩展。

### 2.4 自修模块宿主执行设计（project_verify 可复用件）

- `src/chat/self-repair/gate.ts` `runGateChecks`：self 项目 `npm run build`→`npm test -- --test-concurrency=1`，记录 cmd/ok/durationMs、失败摘录脱敏限长——宿主执行（非模型自报）范式。
- `src/chat/self-repair/verify.ts` `runVerifySuite` + `config.selfRepair.verifyTimeoutS`（L72/L97 每检查限时+预算）——验证限时骨架；`GovernanceStore.canStartRepair(fingerprint…)` 同指纹治理（TC-402 参照）；`repair.ts` L386 仍按文本模式识别委派失败——结构化验收态落地后应改状态驱动（记 DA 实现要点，不臆断）。

### 2.5 e2e 装配级断言基建与受控日志

- `test/e2e-coding.test.ts` 现成模式：createBotSession 真实装配无网络；工具可见性+system prompt 断言范式；门禁出卡→/approve 放行（L131）；委派超时摘要（L302）；锁互斥/重入（L337/364）；工作单 fake 委派全链路（L443-515 出卡→approve→逐阶段推送）；/stop 中止（L518）；后台作业分页读取（L560）；skipUnless 条件跳过范式。
- 受控日志与分页：`src/infra/spillover.ts`（阈值落盘+桩，3 天过期，按字节截断）；受管结果不透明 ID+HMAC；企微回执分帧 ≤20480 字节。

### 2.6 硬约束映射

- 装配不变量不回退（NFR-1）：project_verify 经 customTools/工具目录单点注入，不改 `src/agent/session.ts` 最小装配——TC-213 断言面。
- TS erasable 语法；bash 白名单不经 shell；敏感/硬拒先行且不可经审批放行（AC-5 / TC-210）。
## 3. 用例表（TC-x：编号/对应 AC/类型/前置与操作/期望与断言要点/优先级/可自动化）

> 断言要点均为宿主可判定（字段值/退出码/审计终态/推送文本/指纹比对），非模型自由发挥。类型：正例·边界·异常·排除。

### FC-1 交付验收状态机（FR-1/FR-3 → AC-1/2/16/17）

| 编号 | 对应 AC | 类型 | 前置与操作 | 期望与断言要点（宿主可判定） | 优先级 | 可自动化 |
| --- | --- | --- | --- | --- | --- | --- |
| TC-101 | AC-1 前提 | 正例 | 委派完成、模型非空回复、宿主验证全过 | 返回结构同时含 sessionStatus 与 acceptanceStatus 两个独立维度；sessionStatus=ok 不等于 verified——验收态只由宿主证据判定（返回落点按需求 Q2 留 DA） | P0 | 单测+e2e |
| TC-102 | AC-1 | 异常 | 模型非空回复自称完成，但宿主测试退出非零（exec_failed） | 聚合按 A3：acceptance=verification_failed（sessionStatus 仍可为 ok）；需测试的工作单阶段停在当前阶段（currentPhase 不前进）并进入 FR-4 修复判定 | P0 | 单测+e2e |
| TC-103 | AC-2/FR-1 | 边界 | 判定优先级构造：会话终态 vs 聚合表 | sessionStatus 终态（cancelled/timed_out/failed）恒优先且无验证执行；仅 ok 才走 A1–A5；验收态七值封闭——failed 的取值缺口记 RQ-10，用例暂按 unverified+「会话失败」原因断言并注记 | P0 | 单测 |
| TC-104 | AC-3 | 正例 | 配置两检查均 pass、无 approval_denied/exec_failed、验证后无修改 | 聚合按 A2：acceptance=verified；回执逐条列出通过检查的命令/工作区/退出码=0/耗时/范围/证据引用 | P0 | 单测+e2e |
| TC-105 | AC-16 | 边界 | 所需检查 3 项：2 项实跑 pass、1 项 not_run，无 exec_failed/approval_denied | 聚合按 A4：acceptance=partial；工作单默认停当前阶段（仅 Q5 显式批准方案可推进）；报告列已通过 2 项完整证据+未执行项可读原因 | P0 | 单测+e2e |
| TC-106 | AC-2 | 异常 | 子会话被 /stop 中止；另例整轮超时 | acceptance 分别=cancelled/timed_out，且均不得执行验证；已跑部分不记为通过 | P0 | 单测+e2e |
| TC-107 | AC-2/AC-7 | 边界 | 会话级超时 vs 检查级 timed_out 分层：单检查超时其余 pass；全部检查超时 | 检查级 timed_out 归未完成：前者 A4 partial、后者 A5 unverified；仅整轮 sessionStatus=timed_out 才投影验收态 timed_out（v0 语义修订，见 §3.8） | P1 | 单测 |
| TC-108 | AC-17 | 异常 | 环境阻塞：工作区锁忙不可恢复/目标目录授权失效 | acceptance=blocked；沿用 lock-retry→paused 不绕锁执行验证；保留现场+「恢复后重验」指引 | P1 | 单测+e2e |
| TC-109 | AC-1/AC-16 | 边界 | 工作单阶段推进门禁：verified / partial / verification_failed / blocked 四态分别到达 | 仅 verified 推进 currentPhase（partial 默认不推进）；失败/阻塞停当前阶段；/task resume 从失败阶段重跑、不跳过不越过 | P1 | 单测+e2e |
| TC-110 | AC-1/AC-8 | 边界 | 模型回复宣称「测试全过/无需验证/可缩小检查范围」 | 宿主判定不变：未执行=unverified、覆盖保持宿主定义；模型文本不产生验收态、不改命令集（验收态不得模型自报） | P0 | 单测+e2e |
| TC-111 | AC-1/AC-7 | 边界 | A3>A4 优先级：2 项 pass+1 项 exec_failed 并存 | 聚合按 A3（失败优先于 partial）：verification_failed 而非 partial；报告并列已通过与失败检查；触发修复判定 | P0 | 单测 |
| TC-112 | AC-17/AC-7 | 边界 | A1 最高优先：approval_denied 与 exec_failed 并存 | 聚合按 A1（首个命中即止）：blocked 不得计为 verification_failed；被拒命令后端执行 0；修复循环不启动 | P0 | 单测 |
| TC-113 | AC-7 | 边界 | A5 锚：全部检查为 not_run/tool_error/timed_out（无 pass、无 exec_failed） | 聚合按 A5：acceptance=unverified（机制故障/超时/未运行不构成验证）；报告逐项列终态与原因 | P1 | 单测 |

### FC-2 project_verify 执行与证据记录（FR-2 → AC-3/4/5）

| 编号 | 对应 AC | 类型 | 前置与操作 | 期望与断言要点（宿主可判定） | 优先级 | 可自动化 |
| --- | --- | --- | --- | --- | --- | --- |
| TC-201 | AC-3 | 正例 | 配置 build+typecheck+test 多命令，project_verify 按任务执行 | 逐命令执行；每步证据记录齐全：命令原文、工作区（realpath 归一）、退出码、耗时 ms、检查范围标签、受控日志引用（spillover 桩或受管结果 ID）；经受管收口有 callId | P0 | 单测+e2e |
| TC-202 | AC-1/AC-7 | 异常 | 测试命令已启动且退出非零 | 检查级终态=exec_failed（区别于 tool_error）；回执含失败命令与脱敏摘录；验收态按聚合表投影（单此一项→verification_failed） | P0 | 单测 |
| TC-203 | AC-4 | 边界 | 项目未配置任何验证命令 | 回执给出「未配置」可读原因+实际覆盖范围=0；聚合按 A5：acceptance=unverified，不得判 verified | P0 | 单测+e2e |
| TC-204 | AC-4 | 边界 | 检查被跳过（lint 未配置/条件跳过） | 检查级 not_run+独立「跳过」原因文案+实际覆盖范围；与未配置文案可区分 | P1 | 单测 |
| TC-205 | AC-17/AC-7 | 异常 | 验证命令需审批且审批卡被拒 | 检查级 approval_denied 独立终态；后端执行 0；不重试同一被拒命令；不折叠为 exec_failed（聚合按 A1→blocked） | P0 | 单测+e2e |
| TC-206 | AC-7 | 异常 | 检查级超时：每检查独立限时+总预算（verifyTimeoutS 骨架） | 命令进程树被中止；检查级 timed_out 终态；证据记录已跑范围与未跑范围 | P1 | 单测 |
| TC-207 | FR-2/NFR-2 | 边界 | 命令来源优先级：管理员配置 vs 显式批准方案 vs 检测到的 package scripts | 优先级=配置>显式批准方案；检测脚本仅候选不自动执行；模型运行期注入或修改命令集不生效（宿主按配置/批准快照执行） | P1 | 单测 |
| TC-208 | AC-14 | 边界 | 长检查（全量测试数分钟） | 验证请求在会话轮内同步等待；日志读取走分页（tool_result_read+spillover 桩）；复用既有后台作业不新增常驻进程（Q6 默认） | P1 | 集成e2e |
| TC-209 | AC-14 | 边界 | 非 UTF-8/超长原始日志 | spillover 按字节截断+redact 脱敏落盘；报告正文只放受控引用，不内联大段原始日志 | P2 | 单测 |
| TC-210 | AC-5 | 边界 | 验证命令含敏感目标或硬拒模式（如 dd、.pem） | 宿主拒绝且不执行；返回敏感/硬拒原因；审批链不可放行（不可经 /approve 越过） | P0 | 单测+e2e |
| TC-211 | AC-4 | 边界 | 空命令集（需求 §5 空命令边界） | 按 AC-4 处理：可读原因+覆盖=0+unverified；不异常退出、不伪造成功 | P1 | 单测 |
| TC-212 | NFR-3 | 边界 | 并发多委派同时验证 | 共享并发槽（默认 1，满即拒不排队）+workspace 锁串行；证据指纹按各自工作区隔离互不串扰 | P2 | 集成e2e |
| TC-213 | AC-13/NFR-1 | 边界 | project_verify 工具可见性（Q1 默认 minipibot/project_verify，deferred） | 仅 admin/终端 operator 可见；普通单聊/群聊不可见；tool_search 激活后同会话可用；经 customTools/目录单点注入，最小装配不回退 | P1 | 集成e2e |

### FC-3 验证证据绑定与过期（FR-3 → AC-6/7）

| 编号 | 对应 AC | 类型 | 前置与操作 | 期望与断言要点（宿主可判定） | 优先级 | 可自动化 |
| --- | --- | --- | --- | --- | --- | --- |
| TC-301 | AC-6 | 正例 | 执行验证前对目标工作区取变更指纹 | 证据含 subjectDigest（受检文件路径+内容 hash 或 git diff 摘要，DA 定算法、测试固定归一化）；日志与证据不泄露文件内容本身 | P0 | 单测 |
| TC-302 | AC-6 | 异常 | 验证通过后相关文件再被修改（后续轮/修复轮/外部进程） | 原结果标 stale；交付报告不得把它列为当前变更的通过证据；acceptance 不因 stale 证据成立 verified | P0 | 单测+e2e |
| TC-303 | AC-3/AC-6 | 正例 | 验证通过后变更未再修改（含后续阶段只读操作） | 证据保持有效（无 stale）；verified 成立（A2 组合条件） | P0 | 单测 |
| TC-304 | AC-6 | 边界 | 验证后仅无关文件变化（非受检范围） | 证据不判过期（绑定粒度=受检相关文件）；判定算法归一化规则由 DA 定并在测试固定（RQ-3） | P1 | 单测 |
| TC-305 | AC-6 | 正例 | stale 后重新执行 project_verify | 新证据绑定新 subjectDigest；acceptance 恢复按新证据聚合；旧证据留痕不冒充当前证据 | P2 | 单测 |
| TC-306 | AC-7 | 异常 | 六种检查级终态逐一构造：pass/exec_failed/not_run/tool_error/timed_out/approval_denied | 各终态独立呈现、互不折叠为通过；tool_error=未正常执行无有效退出码（≠exec_failed）；聚合投影逐项符合 A1–A5（见 §4 分支表） | P0 | 单测 |

### FC-4 定向修复与停止条件（FR-4 → AC-8/9/10）

| 编号 | 对应 AC | 类型 | 前置与操作 | 期望与断言要点（宿主可判定） | 优先级 | 可自动化 |
| --- | --- | --- | --- | --- | --- | --- |
| TC-401 | AC-8 | 正例 | 聚合 A3（存在 exec_failed）且修复预算≥2 | 最多 2 轮定向修复；修复任务聚焦失败证据（失败命令/指纹/日志引用）；每轮轮次、失败指纹、停止原因写诊断记录 | P0 | 单测+e2e |
| TC-402 | AC-10 | 异常 | 修复后重验出现相同失败指纹（第二次） | 立即停止修复；指纹=命令标识+退出码+归一化失败输出前 N 行 hash（Q3 默认；N 与归一化 DA 定、测试固定，RQ-5）；保留现场+缓解建议 | P0 | 单测 |
| TC-403 | AC-8 | 异常 | 第 2 次修复仍失败（预算耗尽） | 停止修复；保留工作区与诊断记录；报告含缓解建议；不再发起第 3 轮委派 | P0 | 单测+e2e |
| TC-404 | AC-10/AC-17 | 异常 | 修复期间权限被拒（approval_denied/信任撤销） | 不触发修复轮、直接停止（与 A1 语义一致）；原因可读；现场保留 | P1 | 单测 |
| TC-405 | AC-10 | 异常 | 用户取消（/stop 或撤审批） | 修复循环停止、终态 cancelled；保留现场与缓解建议；已跑部分不记为通过 | P1 | 单测 |
| TC-406 | AC-10 | 异常 | 环境阻塞（依赖缺失/网络不可达/验证超时） | 停止修复并给出缓解建议（如修复环境后重验）；停止原因写诊断 | P1 | 单测 |
| TC-407 | AC-9 | 边界 | 修复轮模型尝试删测试/改断言/缩小检查范围；或运行期篡改配置/批准方案 | 宿主门禁拒绝+记诊断；每轮修复后复核配置/方案快照未被模型篡改；验收规则与覆盖范围保持宿主定义 | P0 | 单测+e2e |
| TC-408 | AC-8 | 正例 | 修复后重验：全部 pass 且无 stale | 聚合按 A2 重判：acceptance=verified；新证据绑定修复后变更快照；修复轮次与最终证据关联可查 | P1 | 单测 |
| TC-409 | FR-4 | 边界 | 修复轮与工作单预算关系（Q8 默认共享） | 修复轮耗时计入工作单 spentMs 与委派 timeoutMs；预算不足按 FR-4 停止条件处理（不超发） | P1 | 单测 |

### FC-5 受管调用上下文核对（FR-5 → AC-11/12/13）

| 编号 | 对应 AC | 类型 | 前置与操作 | 期望与断言要点（宿主可判定） | 优先级 | 可自动化 |
| --- | --- | --- | --- | --- | --- | --- |
| TC-501 | AC-11 | 正例 | pi_code_agent 入口执行含读写的委派 | 受管上下文（chatKey/subject/entry/taskId/审批 envelope/bashGate）在子会话不丢失；读写/补丁操作有 callId，审计链 requested→started→终态可对账 | P0 | 单测+e2e |
| TC-502 | AC-11 | 正例 | /code pi 入口执行同类委派 | 受管上下文同样传递；callId 可经 doctor --tool-audit 对账到正确终态 | P0 | 单测+e2e |
| TC-503 | AC-11 | 正例 | 工作单阶段委派入口执行读写操作 | 受管上下文随阶段委派传递；阶段内操作审计终态与实际结果一致 | P0 | 单测+e2e |
| TC-504 | AC-11 | 异常 | 三入口内工具失败（后端抛错/非零） | 不结算为成功：审计终态=failed（可区分）；委派/交付不得据失败工具输出宣称完成 | P0 | 单测+e2e |
| TC-505 | AC-11 | 边界 | 同入口 /stop 取消、审批拒绝 | 审计终态分别为 cancelled/rejected，与 failed、settled 互异可区分 | P1 | 单测 |
| TC-506 | FR-5 | 异常 | 三强制审计边界（申请/决定/开始）任一持久化失败 | audit_unavailable 回执；后端执行 0；无副作用（不产生无审计的成功） | P1 | 单测 |
| TC-507 | 范围外 | 排除 | 外部引擎（claude/agy/codex）同类状态标注 | 本期不验收（仅 Pi 编码子会话及复用该委派的入口）；若其工具动作进入受管链仍按 FR-5 收口（需求 §5） | P2 | 不覆盖 |
| TC-508 | AC-12 | 异常 | 受管上下文缺失的委派入口执行受管操作 | fail-closed：工具拒绝执行、不裸跑；拒绝有可读原因 | P0 | 单测+e2e |
| TC-509 | AC-13 | 边界 | e2e 装配级断言（AC-13 硬性要求） | pi_code_agent 工具可见且 system prompt 含路由规则；≥1 条受管读写 callId 审计终态 e2e 断言；库接缝单测不单独算数 | P0 | 集成e2e |
| TC-510 | AC-13/FR-2 | 边界 | project_verify 自身经受管收口 + 构建测试基线 | project_verify 调用有 callId、审计终态正确；npm run build 干净、npm test 全绿（TA-E 执行兑现） | P0 | 集成e2e |

### FC-6 交付报告（FR-6 → AC-14/15）

| 编号 | 对应 AC | 类型 | 前置与操作 | 期望与断言要点（宿主可判定） | 优先级 | 可自动化 |
| --- | --- | --- | --- | --- | --- | --- |
| TC-601 | AC-14 | 正例 | 编码交付生成结构化报告 | 四要素齐全：工作区路径、变更摘要（宿主标注模型产出来源）、实际验证结果（逐条命令/退出码/耗时/范围/证据引用/是否过期）、未验证项 | P0 | 单测+e2e |
| TC-602 | AC-14/AC-6 | 边界 | 存在未验证项（未执行/跳过/超时/过期证据） | 未验证项如实列出：含各项原因与过期证据对应的变更（不得静默省略） | P1 | 单测 |
| TC-603 | AC-15 | 边界 | 验证失败生成交付报告 | 复用异常解释能力（readableError/异常解释文案）；诊断信息经 redact 脱敏保留（无密钥/token/凭据串） | P1 | 单测 |
| TC-604 | AC-14 | 正例 | 长检查日志的交付 | 报告正文只含受控引用与摘要；长日志经 spillover 或后台作业分页获取（AC-14 明示） | P1 | 集成e2e |
| TC-605 | NFR | 边界 | 报告超长（大量变更/多检查） | 通道单帧 ≤20480 字节分帧；给用户只给结论（SHELL_OUTPUT_REPORT_RULE），原始输出留受控引用 | P2 | 单测 |
| TC-606 | NFR-5 | 边界 | 兼容性：既有消费面 | 现有 runPiCodingAgent 字符串入口与工作单旧字段不破坏；未配置验证命令的部署维持现状（unverified 不阻塞交付） | P1 | 单测+e2e |

### FC-0 范围边界（排除性案例）

| 编号 | 对应 AC | 类型 | 前置与操作 | 期望与断言要点 | 优先级 | 可自动化 |
| --- | --- | --- | --- | --- | --- | --- |
| TC-901 | 需求 §6 | 排除 | dependency_inspect / performance_profile / diagnostics_read；跨会话公共 API 契约；工作单外调度验证；task-acceptance.ts 语义变更 | 本期不设计、不实现、不验收（BRD-024~027 后续批次）；task-acceptance.ts 语义不变 | P2 | 不覆盖 |
| TC-902 | 需求 §6 | 排除 | 外部引擎同类验收状态标注；真实企微/真实 LLM 计费端点 | 本期不验收外部引擎状态机；测试不依赖真实端点（fake transport/loopback） | P2 | 不覆盖 |

### 3.8 v0→v1 修订记录（保留痕迹）

| 用例 | 修订 |
| --- | --- |
| TC-104 | 按 AC-3 具体化为字段级断言（命令/工作区/退出码=0/耗时/范围/证据引用） |
| TC-105 | 重定义为 AC-16 专属锚（3 检查 2 pass+1 not_run→partial）；v0「部分完成 vs 未验证分界」留白已被冻结映射 A4/A5 解决 |
| TC-107 | 重定义为会话级/检查级超时分层——v0 把检查级超时直接投影为验收态 timed_out，与冻结判定优先级（检查级 timed_out 归未完成、仅整轮超时才投影）冲突，修订 |
| TC-108 | 从「阻塞泛化」收窄为 AC-17 环境阻塞分支（acceptance=blocked） |
| TC-113/111/112/508/509/510/409/606/211/212/213 | 新增（v0 缺口：A5 锚、A3>A4、A1 优先、AC-12 fail-closed、AC-13 e2e 锚、预算共享、兼容性、空命令、并发隔离、工具可见性） |
| 其余 | 断言按冻结 AC 具体化，语义不变 |

## 4. AC 覆盖矩阵（AC-1..17 × TC，锚定用例+优先级；缺口=无）

| AC | 锚定用例（★=锚） | 联动用例 | A1–A5 分支 | P0/P1 缺口 |
| --- | --- | --- | --- | --- |
| AC-1 | ★TC-102 | TC-101、TC-109、TC-111、TC-202 | A3 | 无 |
| AC-2 | ★TC-106 | TC-103、TC-107 | 会话级恒优先 | 无 |
| AC-3 | ★TC-104 | TC-201、TC-303 | A2 | 无 |
| AC-4 | ★TC-203 | TC-204、TC-211、TC-606 | A5 语义 | 无 |
| AC-5 | ★TC-210 | TC-207 | — | 无 |
| AC-6 | ★TC-302 | TC-301、TC-304、TC-305、TC-602 | stale | 无 |
| AC-7 | ★TC-306 | TC-107、TC-113、TC-205、TC-206、TC-111、TC-112 | 四终态+A4/A5 投影 | 无 |
| AC-8 | ★TC-403 | TC-401、TC-408、TC-404 | A3→修复 | 无 |
| AC-9 | ★TC-407 | — | — | 无 |
| AC-10 | ★TC-402 | TC-404、TC-405、TC-406、TC-409 | — | 无 |
| AC-11 | ★TC-504 | TC-501、TC-502、TC-503、TC-505 | — | 无 |
| AC-12 | ★TC-508 | — | — | 无 |
| AC-13 | ★TC-509 | TC-510、TC-213 | — | 无 |
| AC-14 | ★TC-601 | TC-604、TC-602、TC-208、TC-209 | — | 无 |
| AC-15 | ★TC-603 | — | — | 无 |
| AC-16 | ★TC-105 | TC-109 | A4 | 无 |
| AC-17 | ★TC-112 | TC-108、TC-205、TC-404 | A1 | 无 |

### FR-3 聚合映射 A1–A5 分支对照（检查级终态组合→验收态投影断言）

| 分支 | 检查级终态组合（对所需检查全集） | 验收态 | 锚定用例 |
| --- | --- | --- | --- |
| A1 | 存在任一 approval_denied | blocked | TC-112、TC-205、TC-404、TC-108 |
| A2 | 全部 pass 且无 stale | verified | TC-104、TC-303 |
| A3 | 存在任一 exec_failed | verification_failed | TC-102、TC-111、TC-202 |
| A4 | 无 exec_failed、≥1 pass、其余 not_run/timed_out/tool_error | partial | TC-105、TC-107 |
| A5 | 全部 not_run/timed_out/tool_error | unverified | TC-113、TC-203 |

- 优先级边界断言：A1>A3（TC-112：approval_denied+exec_failed 并存→blocked）；A3>A4（TC-111：pass+exec_failed 并存→verification_failed）；会话级终态恒优先于本表（TC-103/TC-106）。
- 表外组合：全 pass+stale 的聚合投影在 A1–A5 无显式分支——记 RQ-9（GATE2 仲裁），TA-E 暂按「stale 的 pass 降级计入未完成侧」构造断言并注记。

## 5. 边界场景覆盖对照（需求 §5 全 12 项 → 用例或不覆盖说明）

| 需求边界场景 | 期望处理（冻结） | 用例 |
| --- | --- | --- |
| 空任务/空命令 | 拒绝+可读提示；project_verify 空命令集按 AC-4 | TC-211、TC-102 前置 |
| 工作区锁忙 | lock-retry→paused，不绕锁执行验证 | TC-108、TC-212 |
| 验证中 /stop | 中止验证与修复循环、cancelled、保留现场、已跑部分不记通过 | TC-106、TC-405 |
| 验证超时/单检查超时 | 每检查独立限时+总预算；timed_out+已跑/未跑范围 | TC-206、TC-107 |
| 审批拒绝/reviewer fail-closed | approval_denied 独立终态、后端执行 0、不重试同一被拒命令 | TC-205 |
| 并发多委派验证 | 并发槽满即拒不排队+锁串行；指纹按工作区隔离 | TC-212 |
| 验证后文件被外部进程修改 | 指纹不匹配→stale | TC-302 |
| 配置/批准方案运行期被模型篡改 | 宿主复核快照、拒绝+记诊断 | TC-407 |
| 多字节/非 UTF-8 日志 | spillover 字节截断+脱敏，报告只放引用 | TC-209 |
| 无配置无方案（首次使用） | unverified+可读原因+提示配置，不阻塞交付 | TC-203、TC-606 |
| 外部引擎返回文本 | 状态标注范围外；工具动作入受管链仍按 FR-5 收口 | TC-902、TC-507 |
| Windows/macOS 平台 | 复用 platform 抽象与 gate-only；验证命令经白名单/审批、不经 shell | 不设专属用例——由既有跨平台测试护栏（bash-platform、平台 doctor 分组）覆盖，记不覆盖说明 |

## 6. 需求问题清单（RQ-x：描述/证据/影响/建议默认；RQ-1~8 沿用 v0 并更新状态，RQ-9/10 新增）

| 编号 | 描述与证据 | 影响 | 建议默认方案（v1 更新） |
| --- | --- | --- | --- |
| RQ-1 | project_verify 命令配置载体——已被需求 §7 Q4 吸收 | TC-201/207 断言入口 | 复用 projects.json verify 命令集语义；schema fail-closed；GATE2 关注 DA 落点 |
| RQ-2 | 验收态持久化载体——已被需求 §7 Q2 吸收 | TC-103/109 断言面 | 扩展 runPiCodingTurn 返回对象（附加 acceptance 字段）+工作单 acceptanceStatus 字段（旧记录缺省 unverified） |
| RQ-3 | partial/unverified 分界已由冻结映射 A4/A5 解决（宿主确定性）；过期判定算法（路径+hash vs git diff 摘要）仍留 DA | TC-105/304 可判定性 | 已冻结分界照测；算法归一化规则 DA 定后必须在测试固定（TC-301/304 注记） |
| RQ-4 | 验证限时——需求 §5 已冻结「每检查独立限时+总预算」 | TC-206 参数 | 骨架复用 selfRepair.verifyTimeoutS 语义；编码侧缺省值与配置键 DA 定 |
| RQ-5 | 失败指纹定义——已被需求 §7 Q3 吸收 | TC-402 可判定性 | 命令标识+退出码+归一化失败输出前 N 行 hash；N 与归一化规则 DA 定、测试固定 |
| RQ-6 | e2e 故障注入面（测试设计问题，开放） | TC-504/505/506 自动化 | customTools 注入注定失败/可控取消的探针工具；注入失败 audit store（tool-invocation.test.ts 已有范式） |
| RQ-7 | 验证子命令审批粒度——FR-2/AC-5 已冻结逐命令过既有门禁 | TC-205/210 拆分 | 逐命令审批+逐条记证据；只读免审清单是否适用验证命令留 DA 定 |
| RQ-8 | 交付报告通道——FR-6 字段清单已冻结+§7 Q6 后台作业承载 | TC-601/604 断言位置 | 工作单 finalReport 扩展验收章节；普通委派回执末尾追加交付报告段；日志分页复用 tool_result_read |
| RQ-9 | **需求问题（新增）**：全 pass+stale 的聚合验收态在 FR-3 映射 A1–A5 无显式分支。证据：01-requirements.md §2 FR-3 表 A2 条件「全部 pass 且证据未过期（无 stale）」、A4「其余为 not_run/timed_out/tool_error」、A5「全部为 not_run/timed_out/tool_error」均不含 stale 组合；映射细则仅引 AC-6（报告层 stale 标注+须重验）未给验收态投影 | 「验证通过后相关文件再被修改」（AC-6 前提场景，TC-302）无法断言唯一验收态；宿主确定性规则存在落表外组合 | 聚合前将 stale 的 pass 降级计入「未完成」侧：无其他有效 pass→A5 unverified；有→A4 partial；并强制触发重验指引。GATE2 仲裁后在映射表补行或修订 A2 条件 |
| RQ-10 | **需求问题（新增）**：sessionStatus=failed 的验收态取值不在七值枚举。证据：01-requirements.md §2 FR-1「判定优先级…cancelled/timed_out/failed → 验收态取同值」而 acceptanceStatus 七值=verified/verification_failed/partial/unverified/blocked/cancelled/timed_out，无 failed；AC-2 仅覆盖 cancelled/timed_out | 委派失败（空任务/门禁拒绝/无有效结果，对应 coding-agent L160/162/214）时验收态不可判定 | sessionStatus=failed→acceptance=unverified（验证未执行，附「会话失败」可读原因），保持七值封闭；或扩枚举 failed——GATE2 仲裁择一；v1 用例 TC-103 暂按 unverified 断言并注记 |

> WARN 说明：RQ-9/RQ-10 为冻结需求文本自身的可判定性缺口（非测试设计问题），随 v1 定稿流入 GATE2 仲裁；仲裁结果回写前，TA-E 对相关场景按上表建议默认方案构造断言并显式注记。
