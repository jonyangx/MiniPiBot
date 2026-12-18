# GATE1 需求评审：编码执行与验证闭环（BRD-023）

> 评审工序：F-GATE1（流水线 dev-pipeline，STAGE=GATE1，批次 2 BRD-023，feature F4） | 评审人：QA（独立验收官） | 评审轮次：第 1 轮（已用返工预算 0/2，复审轮数 0）
> 被审工件：`docs/specs/023-coding-verification/01-requirements.md`（SA 产物）
> 参照：`docs/brd/023-coding-verification.md`（含 §2 尾段首期范围约束）、`.eases/023-coding-verification/context.json`
> 评审方式：只读取证。代码抽查均在项目根主检出完成；**未读取、未评审 `03-test-cases.md`**（TA-C 并行产出中，GATE1 范围不含草案）；快照指纹对 docs/specs/023-coding-verification 全目录生成（含并行的 03 文件指纹，仅用于防篡改对账，不构成对其内容的评审）。

## 1. 评审结论

**REWORK**——需求文档整体质量高（现状证据、影响面、范围外、待确认问题、风险档证据经只读抽查全部核实成立），但存在 2 处实质缺口：七值验收态枚举中 `partial` 与 `blocked` 无专属 AC 锚点（QA-1）；检查级终态到验收态的宿主聚合映射规则缺失（QA-2）。二者会直接传导给并行产出的测试用例（AC 覆盖矩阵缺行）与 DA 设计（映射语义漂移），须由 SA 补齐后复审。

## 2. 逐项评审

### 2.1 FR/AC 可判定真伪

- **FR-1…FR-6 与 BRD R1…R6 一一对应，无遗漏**：R1→FR-1（七值验收态+工作单推进门）、R2→FR-2（project_verify+记录字段+可读原因）、R3→FR-3（subjectDigest 绑定/stale/四种据实终态）、R4→FR-4（默认 2 次+门禁不可调低+停止条件）、R5→FR-5（三入口受管上下文+callId 对账+fail-closed）、R6→FR-6（报告字段+分页+异常解释）。BRD §3 四条验收标准全部映射到 AC。✓
- **AC-1…AC-15 逐条判定**：均为「给定/当/则」形式，单一 AC 内期望可判定：AC-1（非空文本+退出非零→verification_failed，阶段不前进）、AC-2（cancelled/timed_out 且不执行验证）、AC-3（逐条字段+verified）、AC-4（未配置→unverified，覆盖范围=0）、AC-5（敏感/硬拒拒绝且不可审批放行）、AC-6（stale 不作通过证据）、AC-7（四种检查级终态不折叠）、AC-8（最多 2 次，量化）、AC-9（篡改检测拒绝）、AC-10（停止条件终态）、AC-11（callId 对账）、AC-12（缺上下文 fail-closed）、AC-13（e2e 装配级断言+build/test 绿）、AC-14（报告字段+受控引用）、AC-15（脱敏诊断）——单条均可判定。✓
- **缺口（驳回项，见 §5 QA-1/QA-2）**：`partial` 与 `blocked` 两个验收态无专属 AC；检查级终态（not_run/tool_error/timed_out/approval_denied）与验收态七值之间的聚合映射规则未写明——「部分检查通过+部分失败」聚合到 verification_failed 还是 partial、审批拒绝聚合到 blocked 还是维持 unverified，均不可判定。

### 2.2 边界与异常覆盖

§5 场景表 13 行，覆盖：空任务/空命令、workspace 锁忙（lock-retry→paused 沿用）、验证中 /stop、单检查超时+总预算、审批拒绝 fail-closed、并发多委派、外部进程修改文件、运行期篡改、非 UTF-8 日志、首次使用无配置、外部引擎文本、Windows/macOS 平台。覆盖面充分；遗留缝隙即 §5 QA-2 所述聚合映射（异常终态如何卷入验收态）。✓（附 QA-2 修正）

### 2.3 范围外明确性

§6 六项范围外全部落实，与 BRD §2 尾段逐条对账一致：

- `dependency_inspect` / `performance_profile` / `diagnostics_read` 扩展列明后续 BRD-024~027——与 BRD 尾段「按需扩展、另开」一致。✓
- 外部引擎（claude/agy/codex）「同类验收状态标注」明确不在本期——与 BRD「验证首期针对 Pi 编码子会话及复用该委派的入口」一致。✓
- 验证状态升公共契约 → 升 Strict 另立变更（与 §7 Q7 升档触发条件互锁）。✓
- 装配不变量/白名单语义、真实企微与计费端点、定时验证调度、develop 整合均列明。✓

### 2.4 待确认问题

Q1–Q8 全部附建议默认方案，且 Q7 显式定义升档触发条件、Q3 将指纹归一化细节交 DA 并要求测试固定、Q8 明确预算共享语义。满足「待确认问题均附建议默认方案」要求。✓

### 2.5 影响面准确性（只读抽查证据）

对 §1 现状证据与 §8 影响面表逐项核实（项目根主检出）：

| 文档声称 | 抽查证据 | 结果 |
|---|---|---|
| `runPiCodingTurn` 仅按非空文本判 ok | `src/chat/coding-agent.ts:212` `if (answer.text) return { status: "ok", ... }`；返回签名 4 态（:157） | ✓ 属实 |
| 工作单 `status!=="ok"` 即 failed | `src/chat/task-workorder.ts:446` `failed: turn.status !== "ok"` | ✓ 属实 |
| delegate_task 侧同缺陷 | `src/chat/delegate-tasks.ts:177` `turn.status !== "ok"` throw → :128 `reasonCode="agent_failed"` | ✓ 属实 |
| 三入口共用委派+受管上下文 | `src/chat/assembly.ts:428/440/462/769`（bashGate: codingBashGate、runPi 共用、pi_code_agent/delegate_task 注册 :77/:100） | ✓ 属实 |
| 受管调用收口 | `src/agent/tool-invocation.ts`（callId→requested 审计→授权→审批→settle CAS 终态）+ `invocation-types.ts` 存在 | ✓ 属实 |
| 自修门禁可复用 | `src/chat/self-repair/gate.ts:43` `runGateChecks`（`npm run build`→`npm test -- --test-concurrency=1`，cmd/ok/durationMs+redactText 摘录）；`verify.ts` `runVerifySuite`/`verifyTimeoutS`/定点测试 | ✓ 属实 |
| 配置载体字段已有 | `src/ops/self-repair-store.ts:182-186` buildCmd/testCmd/verifyCmd；`src/config/config.ts` codingTimeoutMs(:86)/verifyTimeoutS(:58, 归 selfRepair 段) | ✓ 属实 |
| 复用件存在 | `src/ops/task-acceptance.ts:39` `validateResultChecks`、`src/infra/spillover.ts`、`src/ops/serve-background.ts` 均存在 | ✓ 属实 |
| e2e 既有断言 | `test/e2e-coding.test.ts:88/92/104`（pi_code_agent 可见/system prompt 路由规则/结果标注工作区） | ✓ 属实 |
| §8 全部 17 项文件路径 | 逐项实存（含 delegate-tasks/diagnostics/redact/tool-assembly/session/config 及两个既有单测文件） | ✓ 全部存在 |

**路径勘误说明**：任务头与编排者引用写 `src/ops/self-repair/`，实际自修模块位于 `src/chat/self-repair/`（`src/ops/self-repair` 不存在）。**01-requirements.md §1/§8 的写法（`src/chat/self-repair/gate.ts`/`verify.ts`）与实际代码一致，文档无错**；此偏差在编排侧提示文本，不构成文档问题（AGENTS.md 目录布局行亦不精确，但不在本次评审范围、不予修改）。

### 2.6 风险档结论与信号证据

**Standard 维持，证据成立**：① 共享模块三件（coding-agent/task-workorder/assembly）均实存且为多消费者入口（抽查证实）；② 验收态传导链 ≥4 条（委派核心→工作单→delegate_task→/code pi→交付报告）属实；③ project_verify 需经受管管道接入为新依赖面、非新外部系统；④ 无 Strict 信号论证合理（无数据迁移、无公共 API 契约变更、无不可逆/跨系统）；⑤ 远超 Lite 规模（§8 列 15+ 文件跨 5 个模块目录）。升档观察项已挂在 Q7。无降档理由。✓

### 2.7 身份与上下文一致性

context.json 与任务头、文档 §0 三方一致：CHANGE_ID=023-coding-verification、TRACK=brd、DOMAIN_ID=002-coding、路径变体=完整、worktree=`feature/023-coding-verification`。§0 的域边界论证（002-coding 管「交付验收业务语义」、001-tools 管「受管调用通用管道」、project_verify 复用管道但语义归本域）清晰不越界。✓

## 3. ease 关口契约逐项执行（brd-flow-1-to-flow-2.md，Standard 必做）

| Gate | 流水线对应工件 | 执行结果 |
|---|---|---|
| F1-REQ-01（Actor/Goal/主路径/异常边界、规则可验证、成功标准可量化） | 01-requirements.md §2（FR 均「作为X」）、§4、§5 | 大体满足；「每条规则可验证」在验收态聚合规则处扣分（QA-2），已并入驳回项 |
| F1-SEM-01（开放问题全集；阻断性歧义须确认） | §7 待确认问题 Q1–Q8 | 按流水线标准执行：8 项全附建议默认方案+Q7 升档条件，无阻断性歧义（QA-2 映射缺口按「AC 可判定性」驳回项处理，不重复计）；ease 字面「非空即失败」的确认环节无流水线工件形态 → 记缺口 |
| F1-TRC-01（context.json 有效） | context.json | 有效：与任务头/文档身份逐字段一致（任务头声明已过 validate_flow_context.py）；「分析报告索引/specify→plan→tasks 生命周期」无流水线工件形态 → 记缺口 |
| 内置文档追溯验收（引用一致性） | §8 影响面表 | 17 项代码路径全部实存且描述与代码一致（§2.5 证据）；无断链 |
| F1-ENV-01 / F1-DOM-01 / F1-BASE-01 / F1-DELTA-01 / gate-submission 形态 | 无对应工件形态 | 记入 §4 缺口节；F1-DELTA-01 按契约自身条件（非 incremental-domain）不启用 |

## 4. ease 契约缺口（登记，不作为驳回依据；非 Strict，无强制补齐建议）

1. **F1-ENV-01**：流水线布局无独立 ease 宪章工件（AGENTS.md 承担行为契约角色），「宪章含 MUST/SHOULD、领域目录结构合规」无对应检查载体。
2. **F1-DOM-01**：无完整领域建模工件（核心/支撑/通用域清单、上下文映射、聚合根/实体/值对象全集）。部分满足：§0 有域边界与 001-tools 划界、§2 有状态术语统一语言（七值验收态/检查级终态命名）。
3. **F1-TRC-01 余项**：「分析报告索引完整」「specify→plan→tasks 生命周期工件」在 dev-pipeline 布局（01/02/03/04/05 工序产物）中无对应形态。
4. **F1-BASE-01**：无领域基线工件（活动 UC/BR 来源/ID/状态/DDR 集合对账）。
5. **F1-DELTA-01**：本变体 TRACK=brd、路径变体=完整，非 incremental-domain，按契约自身启用条件不适用。
6. **gate-submission.md / admission-flow-1.md**：流水线以 `admission-GATE1.json` + 本评审报告替代该工件形态。

## 5. 问题清单

- **QA-1（驳回）AC 覆盖缺口**：FR-1 定义 acceptanceStatus 七值（verified/verification_failed/partial/unverified/blocked/cancelled/timed_out），但 §4 AC-1…AC-15 仅锚定其中五值——`partial` 仅在 §7 Q5 讨论（推进门，非判定条件）、`blocked` 仅在 FR-1 一句定义与 §5 审批拒绝场景出现，均无「给定/当/则」专属 AC。证据：`docs/specs/023-coding-verification/01-requirements.md` §2 FR-1 枚举 vs §4 全表。影响：TA-C 并行产出的测试用例对两值无 AC 锚点（GATE3 AC 覆盖矩阵将缺行）；严重级别：高。
- **QA-2（驳回）状态聚合映射规则缺失**：FR-3/AC-7 定义检查级终态四值（not_run/tool_error/timed_out/approval_denied），FR-1 仅述「依据 FR-3 的验证证据判定 verified/verification_failed/partial/unverified」，未给出宿主聚合映射——单检查 tool_error、混合「部分通过+部分失败」、审批拒绝各聚合到哪个验收态不可判定；`blocked`（「需要审批/环境/权限且无法继续」）与 `approval_denied`（用户可再批准，未必「无法继续」）的边界未划。证据：同文件 §2 FR-1/FR-3、§4 AC-7。影响：DA 将自行发明映射（语义漂移源），AC-1/AC-3/AC-8 的判定边界随之动摇；严重级别：高。

**观察项（不驳回）**：
- OBS-1：AC-9「缩小检查范围」的检测手段依赖 DA 设计（现仅列配置快照复核），建议 GATE2 给出检测点清单（verify 配置/工作单阶段声明/批准方案快照三类载体的复核点）。
- OBS-2：§5「共享并发槽（默认 1，满即拒不排队）」系借用 gateway 语义做类比，DA 应明确验证并发是复用 gateway 槽还是 workspace 锁已足够，避免装配歧义。
- OBS-3：编排侧引用的 `src/ops/self-repair/` 路径与实际 `src/chat/self-repair/` 不符（文档正确，无需改文档）。

## 6. REWORK 修改清单（与 admission-GATE1.json failed_items 一致）

SA 需修改 `docs/specs/023-coding-verification/01-requirements.md`：

1. **补 QA-1 对应 AC**：为 `partial` 与 `blocked` 各增 ≥1 条「给定/当/则」专属 AC（须含宿主判定条件与下游行为：工作单推进/报告呈现），落点建议 §4（AC-16 起）。
2. **补 QA-2 对应映射规则**：在 §2 FR-1（或紧随 FR-3）增「检查级终态 → acceptanceStatus 聚合映射表」，至少覆盖：全部通过→verified；任一失败→verification_failed；部分通过+部分失败→明确聚合值（并与 §7 Q5 的 partial 推进门对齐）；全跳过/未配置→unverified；审批拒绝/环境阻塞→blocked；并说明检查级 not_run/tool_error/timed_out/approval_denied 与该表的对应；相关 AC（AC-1/AC-3/AC-7/AC-8）表述与映射表同步。

修改完成后按流水线以复审轮次（已用 0/2）重新提交 GATE1 复审；复审仅核验上述两项及关联一致性，不重开全量评审。

---

## 复审（rounds=1）

> 复审工序：F-GATE1 第 1 轮复审（GATE1 返工预算 1/2 已用，rounds=1） | 评审人：QA | 被审工件：`docs/specs/023-coding-verification/01-requirements.md`（GATE1-R1 版，指纹 e42004ad0e5b4249…） | 对照基准：本报告首审章节 + 首审快照（id 881d0ea9…，首轮 01-requirements.md 指纹 be8e69ba70be8f13…）
> 复审方式：只读取证；GATE1-R1 全文与首轮文本逐节逐字比对（QA 会话内留有首轮全文）；`03-test-cases.md` 指纹与首审快照一致、内容未读。首审已成立的正面结论不重审，仅确认未受返工波及。

### R.1 复审结论

**PASS**（review_rounds_used=1，failed_items=[]）。QA-1/QA-2 均已解决且未放宽验收标准；定向修订无夹带；首轮正面结论未受波及。首审 §1 的 REWORK 结论为历史记录，以本节为准。

### R.2 QA-1 复核（partial/blocked 专属 AC）——已解决

- **AC-16（partial 锚点）**：「给定所需检查集 3 项、2 项 `pass`、1 项 `not_run`、无 `exec_failed`/`approval_denied` → 按 FR-3 映射 A4 判 `partial`；工作单默认停在当前阶段（仅 §7 Q5 显式批准方案可推进）；报告列已通过 2 项完整证据与未执行项可读原因」——given/when/then 完整、宿主判定条件与工作单/报告下游行为齐备，可判定。✓
- **AC-17（blocked 锚点）**：「给定任一检查 `approval_denied`（或环境/权限阻塞致验证无法实际执行）→ 按映射 A1 判 `blocked`、不得计 `verification_failed`；修复循环不启动（FR-4 权限被拒停止条件）；验证命令后端执行 0；报告给拒绝/阻塞原因与重验指引；工作单停当前阶段」——同上可判定。✓
- 七值验收态至此全部有专属 AC：verified→AC-3、verification_failed→AC-1、partial→AC-16、unverified→AC-4、blocked→AC-17、cancelled/timed_out→AC-2。TA-C 的 AC 覆盖矩阵不再缺行。

### R.3 QA-2 复核（聚合映射规则）——已解决

- FR-3 新增「检查级终态 → acceptanceStatus 聚合映射」表 **A1–A5**：优先级自上而下、首个命中即止、宿主确定性，并显式声明「会话级终态（FR-1）恒优先于本表」——与 FR-1 判定优先级规则无冲突。
- **集合覆盖完备性核算**：检查级值域 {pass, exec_failed, not_run, tool_error, timed_out, approval_denied}；A1 吸收 approval_denied、A2 全 pass、A3 吸收 exec_failed、A4 无 exec_failed 且 ≥1 pass + 其余未完成、A5 兜底全未完成——组合无遗漏（「未配置/空检查集」见 R.6 ADV-1，建议性）。
- **blocked 与 approval_denied 边界已划清**：blocked＝验证**未实际执行**（审批/权限/环境阻塞），verification_failed＝**已实际执行**且存在 exec_failed；检查级 approval_denied 恒聚合 blocked（A1）。FR-1 定义句、映射 A1 行、AC-17 三处表述一致，无自相矛盾。
- `tool_error`（无有效退出码）与 `exec_failed`（已启动且退出非零）判据互斥可判定；检查级 `timed_out` 归未完成（A4/A5）且报告层独立标注——与 §5「验证超时/单检查超时」场景行一致。
- 修订后 AC-1/AC-3/AC-7/AC-8 与映射表逐条对账一致：AC-1→A3（并补「进入 FR-4 修复判定」）、AC-3→A2、AC-7 四态投影（approval_denied→A1；tool_error/timed_out/not_run 单独出现→A5；与 pass 并存→A4）、AC-8→A3 触发 + 每轮按映射重判 + approval_denied/环境阻塞不触发修复轮（与 A1「不启动修复循环」及 FR-4 停止条件一致）。

### R.4 未放宽验收标准确认（AC 只可补齐不可调低）

- 首轮 AC-2/5/6/9–15 逐字未动；AC-4（未配置→`unverified`、覆盖范围=0、不得判 verified）原样保留——验收下限未降低。
- 全部修订为**补强**型：映射表把「失败优先于 partial（A3 先于 A4）」写死，堵住把负面证据折叠为部分完成的口子；AC-16/17 为纯新增锚点；无任何检查范围/终态被裁剪或替换。

### R.5 零改动声明抽查——属实

GATE1-R1 全文与首轮文本逐节比对：变更仅落在声明范围——文档头新增 GATE1-R1 修订标注行；FR-1 判定句补映射表引用与 blocked/verification_failed/partial 边界定义（QA-1/QA-2 必然波及处）；FR-3 追加映射表与细则；AC-1/3/7/8 表述同步；新增 AC-16/17。**§0/§1/FR-2/FR-4/FR-5/FR-6/§3/§5（12 行边界表）/§6/§7（Q1–Q8）/§8（17 项影响面）/§9/§10 及 AC-2/5/6/9–15 逐字一致**，未夹带其它变更。指纹佐证：03-test-cases.md 与首审快照一致（b5349597…），未被返工触碰。✓

### R.6 建议性意见（不作为驳回依据，转 DA 设计时考虑）

- **ADV-1**：聚合表未显式排除「未配置/空检查集」——空集下 A2「全部 `pass`」存在空真歧义。因 AC-4 + NFR-5 已明确未配置→`unverified`、且空集时不存在可聚合的检查级结果，需求集合整体可判定，本复审不判不合格；建议 DA 实现时把「未配置」短路于聚合表之前（空集不进 A2），并在 `project_verify` 单测固化。

### R.7 首轮正面结论与 ease 契约缺口沿用

- 影响面 17 项（§2.5 抽查证据）、范围外六项（§2.3）、Q1–Q8 默认方案（§2.4）、风险档 Standard 信号证据（§2.6）：经 R.5 比对确认未被返工波及，首轮结论沿用。
- ease 契约缺口登记（F1-ENV-01/F1-DOM-01/F1-TRC-01 余项/F1-BASE-01/F1-DELTA-01/gate-submission 形态，见首审 §4）沿用，不重复展开；F1-SEM-01 对应的 §7 仍为 8 项全附建议默认方案，无新增阻断性歧义。
