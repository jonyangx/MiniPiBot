# BRD-035：工程纪律宪法与验证证据契约（借鉴 pstack 第二批）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-18；R1–R8 落地 + e2e 装配级断言。用户审阅口径：门禁载体 7 文件不变 / 宿主固定命令不经门禁链不变 / R5 披露非禁改） |
| 日期 | 2026-12-18 |
| 来源 | 用户需求：「精读 /Users/jon/opensource/cursor-plugins/pstack，评估思考对本项目的优化点，待确认后实施」+「要读取 pstack 所有文档和 skill」。评估已完成（161 文件全量精读，产出 22 条优化点分三梯队 + 负面清单）；用户拍板先立项本 BRD（范围=第一梯队 8 条），审后再实施。 |
| 目标用户 | 编码委派/评审/自修链路的全部消费者（管理员企微单聊与终端操作员）；无新增命令面 |
| 需求一句话 | 把 pstack 的**子代理宪法**（worker charter）、**编码纪律五条**与**验证证据契约**宿主化：委派/评审提示注入宪法与纪律块（单点常量、可缓存前缀），门禁自改写目标**永不自动放行**（强制人工卡），修复任务反捷径**强制披露**，实测清单与守卫规范补条（AGENTS.md/onboard-verify 文档层），修复回执补 `failingBefore` 失败前证据字段。 |
| 架构边界 | 提示层（委派/评审 prompt 常量）+ 审批分类层（门禁载体写目标强制人工卡）+ 回执 schema 增量（optional 字段）+ 文档层（AGENTS.md/deploy/onboard-verify.md）；**不改**信任矩阵、工作区锁、门禁链结构、工具注入面、TTL/装配不变量；**无新 env/config 键** |
| 关联 | BRD-031（第一批 pstack 吸收：证据分级/七问清单/守卫规范——本 BRD 是其续篇）、BRD-003（编码委派）、BRD-022/034（claude 引擎 prompt 契约）、BRD-026（代码评审）、BRD-014（Smart Approve——R4 落在其安全不变量上）、BRD-012（自修红线）、BRD-023（验证回执）、BRD-008（delegate_task） |

---

## 1. 背景与需求澄清

### 1.1 用户需求的准确含义

原句拆成四个分句，各自对应一条可验收行为：

1. **「精读 pstack（含全部文档和 skill）」** → 已完成：6 路并行精读 + 本人精读 README/architecture/harness/plugin.json，共 161 文件。结论：pstack（poteto，纯提示层方法论库）的核心主张是「想快先深入」「无所畏惧的并行（可靠性是并行前提）」「可验证性做成字段级契约、自主性做成可判定谓词」。
2. **「评估思考对本项目的优化点」** → 已完成：22 条优化点分三梯队 + 负面清单 6 项。关键判断：MiniPiBot 已在 BRD-031 吸收 pstack 证据纪律主干（R1≈verdict 分级、R4≈benchmark-checklist 七问、R5≈correct/encode-lessons-in-structure 几近逐字同源）；**剩余价值四块**：子代理宪法注入、字段级验证契约增量、自主任务谓词化、聊天汇报契约。
3. **「待确认后实施」** → 用户确认实施路径：先写 BRD 草案（本文件），审完 BRD 再开工。范围=**第一梯队 8 条（R1–R8）**；第二梯队 9 条列「非目标与后续」指针，挂靠现有 BRD 修订。
4. **（范围纪律）** 本 BRD 全部条目默认生效、不加开关——纪律属提示层与既有安全层的收紧，不属于可关能力；这是与 pstack 原库（人手选读 skill）的根本差异：**宿主化=恒注入，不靠模型自觉**。

### 1.2 为什么是这 8 条（第一梯队判据）

- **注入面已存在**：委派提示（`coding-agent.ts`）与评审提示（`code-review.ts`）已有成熟注入链，宪法/纪律块是**拼接增量**，零新管道。
- **安全层有现成落点**：gate-loosening 复用 `tools/risk.ts` 自动放行排除结构（与删除类硬排除同构），反捷径复用 BRD-012 红线机制。
- **文档层两条**（实测清单、守卫规范）是 BRD-031 自己埋的「后续补条」钩子，本 BRD 兑现。
- 第二梯队 9 条需要新字段/新命令/新调度（谓词化字段、decision.tsv、/ketchup），成本高一个量级，留后继。

### 1.3 非目标（本期不做）

- **第二梯队 9 条**（§7 列指针）：自主任务谓词化字段（exit_predicate/min_attempts/plateau_policy/stuck-after → BRD-003/005 修订）；decision.tsv 实验账（→031 修订）；验证回执 verdict 分级 + patch-id 存活（→023 修订）；未证明清单 + 三框验证（→026 修订）；卡死检测谓词按副作用判断（→005 修订）；`/ketchup` 宿主命令 + recall 输出契约（新 BRD）；推送降噪 lastWaitKey + 投递补偿（→001/009 修订）；自修复现协议 + verify-existing-fix 门（→012 修订）；确定性 skill 漂移检查（→030 修订）。
- **负面清单（评估后明确不引入）**：arena/swarm 多厂商并行面板（BRD-031 已定不做模型路由）；ketchup-video（Pi 渲染不可行）；statechart/TLA+ 工具链本身（无对应对象，只取其「谓词化验收」思想入第二梯队）；setup per-role 模型路由；autopilot 并行 owner（workspace 锁串行是硬约束）；Eval 盲测 / no-prose 消融（无 A/B 基建）。
- 不做工具可见性变更、不新增受管工具、不改 TOOLS_FOR_ALL_USERS / 信任档位。

---

## 2. 现状盘点（代码核实，2026-12-18）

### 2.1 委派提示注入链（R1/R2 落点）

- pi 路径委派：`src/chat/coding-agent.ts` — `:16` import experiencesPrompt、`:48` `CODING_BOUNDARY_RULES`（普通会话边界规则）、`:121`/`:237` 任务引用 skill 时宿主读正文注入、`:243` `experiencesPrompt(config, root, deps.chatKey ?? "")`（readOnly 恒无）。委派提示 = 边界规则 + 经验 + 技能正文 + 任务文本，**无宪法块、无纪律条**。
- claude 引擎：`tools/claude-engine-prompt.ts` — `BASE_RULES`（工作约定两行）+ `INTERACT_RULES`（BRD-034 ask_user 纪律）+ `SPEC_RULES`（规格流三节），`buildClaudeEnginePrompt(task, opts)` 组装、`---` 分隔任务原文。**纪律五条无落点**。
- delegate_task：`src/chat/delegate-tasks.ts:293`/`:305`（单工具 op 联合 spawn/list/steer/stop/continue）；目录条目 `src/chat/assembly.ts:117`。子任务提示**无宪法块**——spawn 出的子会话不知道「bar 上限」「blocked 两分」「禁问令」。
- promptGuidelines 系列：`src/chat/host-tools.ts`（`:91` session_search、`:243` clarify 等）——工具级指引已有，委派级宪法没有。

### 2.2 评审契约（R3 落点）

- `src/chat/code-review.ts:328` BRD-031 R1 证据等级段（run-proven/code-pointed/inferred）、`:334` `reviewEvidenceDeclaration`、`:339` R3 输出契约、`:351` 发现格式（文件:行号/触发条件/后果/建议，禁虚构行号）。**已有证据分级，缺**：①证据标准的正面清单（什么算「核实过」）；②**Dropped 清单**（哪些文件/面**没**审、为何——差异截断时只有头部声明，无逐项 dropped）；③评审结论三值终态（PASS/ISSUES/BLOCKED——现报告无机器可判终态）。

### 2.3 审批与自动放行（R4 落点）

- `tools/risk.ts:18`（reviewer 之后的自动放行排除结构）、`:214` 删除类、`:216` 网络外发类、`:229` shell 解释器、`:531` 删除类自动放行**硬排除**——「信封/规则/reviewer 永不自动放行删除与网络外发」已有同构机制，**缺「门禁自改写」目标类**：写 `config.json` / `pairings.json` / `approvals-pending.json` / `sandbox-grants.json` / `channels.json` 等信任与门禁载体的命令今天可走 reviewer allow 或规则放行。
- 规则学习建议文案 `src/chat/approval-exec.ts:81`（R7 规则建议）——规则可覆盖的范围今天不含排除类判定（正确），但**没有**显式排除「写门禁载体」。
- pstack 对应纪律（countersign / gate-loosening）：放宽自身权限的动作必须人工 countersign，任何自动化不得代签。

### 2.4 自修红线与任务单（R5 落点）

- `src/chat/self-repair/repair.ts:40` 闸门注释、`:321` 红线拦截文案；`src/chat/self-repair/gate.ts:79` 硬拒（strictProtectedDeny/越界）、`:140` blocked 判定。红线管「**路径**」，**不管「改验证器使其变绿」的捷径**：修复任务把失败测试删掉/断言改松是路径合法的造假。
- BRD-005 任务工作单模板与 `run_shell_script` 提示无反捷径条款。

### 2.5 文档层（R6/R7 落点）

- `deploy/onboard-verify.md` BRD-031 R4 七问清单（limiter/两侧调优/算术界/错误计数/≥5 次交替 A/B/端到端占比/工作确实发生）。**缺三句**：ballpark 豁免口径；「方案选项取舍的对比数字不算 ballpark」；跑前预检（版本/分支/环境先核对再跑）。
- AGENTS.md「开发守卫规范（BRD-031 R5）」已有三条（真实错误才算落地/两次才算一类/修复优先级五级）。**缺四条**（pstack correct 原则剩余项）：规则↔执行者对照表；无强制的规则复发即提级；结构已消除错误时删规则；纠正日志记「发生了什么」不记「故事」，绝不留重复散文。

### 2.6 回执 schema（R8 落点）

- BRD-023 验证回执（`<stateDir>/tmp` 回执，供 026 评审 fail-open 引用）与 BRD-012 修复门禁（`self-repair/gate.ts`）记录 build/test 结果，**无 `failingBefore` 字段**——「修复前先证明它失败」（tdd/prove-it-works）今天只活在提示层，无结构化留痕。

---

## 3. 缺口（G1–G8，对应 R1–R8）

| 缺口 | 描述 | 后果 |
|---|---|---|
| G1 | 委派/子会话无宪法块：bar 上限、阻塞两分（先自试 N 法再升级）、禁问令（假设+记录而非反问）、新鲜子代理规则（不假设父上下文）不在任何注入面 | 子会话金镀（超 bar）、遇阻即停或臆测、假设不落记录 |
| G2 | 编码纪律五条（prove-it-works / test-behavior / fix-root-causes / idempotent / sequence-verifiable-units）无宿主化落点 | 靠模型自觉；BRD-034 的 claude 路径 BASE_RULES 仅两行工作约定 |
| G3 | 评审缺 Dropped 清单与三值终态；委派结果无三值契约 | 「没审什么」不可见；结论不可机器消费 |
| G4 | 写门禁载体（config/pairings/approvals-pending/sandbox-grants/channels）可经 reviewer/规则自动放行 | **权限自我放宽可被自动化批准**——安全缺口 |
| G5 | 修复任务改验证器变绿无披露要求 | 合法路径下的验证造假 |
| G6 | 实测七问缺 ballpark 豁免/取舍不算 ballpark/跑前预检三句 | 边界 case 口径不一致 |
| G7 | 守卫规范缺四条（执行者对照/复发提级/消除即删/日志不故事） | 规则腐化无治理条款 |
| G8 | 修复回执无 failingBefore | 「先证明失败」无结构化证据，评审/复盘无法核对 |

---

## 4. 需求条目（R1–R8）

- **R1 子代理宪法块**：新增单点常量 `WORKER_CHARTER`（~250 字），注入**全部**编码委派提示头部（pi 路径 `coding-agent.ts`、claude 路径 `claude-engine-prompt.ts`、`delegate_task` spawn）。内容四件：①bar 上限——质量线达标即停，不做金镀；②阻塞两分——blocked=已试 ≥3 种方法仍有硬障碍，升级时带证据；缺信息≠blocked，做显式假设并记录；③禁问令——子会话不反问发起方，用假设+记录推进；④新鲜子代理规则——不假设父上下文可见，关键事实自带。
- **R2 编码纪律五条**：新增单点常量 `CODING_DISCIPLINE_RULES`（五条，与宪法块合计 ~480 token），注入 pi 路径委派提示与 claude 路径 `BASE_RULES` 后：prove-it-works（改完跑，不「应该能跑」）；test-behavior-not-implementation（测行为不测实现细节）；fix-root-causes（不糊症状）；make-operations-idempotent（操作可重入）；sequence-verifiable-units（拆成可独立验证的单元顺序做）。
- **R3 评审/委派证据契约**：评审提示（`code-review.ts`）增补：①证据正面标准（每条发现的「核实过」=亲自读过 file:line 上下文，或引用回执；臆测不进发现列表）；②**Dropped 清单**——未读/未审的文件与关注面逐项列出+原因（与现头部截断声明互补，逐文件粒度）；③结论三值终态 **PASS / ISSUES / BLOCKED**（BLOCKED=无法完成评审，如 git 不可用）置于报告首行。`delegate_task` 结果契约同口径：子会话汇报以三值开头（`delegate-tasks.ts` spawn 结果模板）。
- **R4 门禁自改写永不自动放行**：`tools/risk.ts` 分类层新增「gate-loosening」目标类——命令**写目标**命中门禁载体集合（`config.json`、`pairings.json`、`approvals-pending.json`、`sandbox-grants.json`、`channels.json`、`models.enabled.json`、`projects.json`）即：强制人工卡，**排除**信封/规则/reviewer/undo 全部自动放行路径（与 `:531` 删除类硬排除同构）；脚本分类器（`classifyScript`）同判。判定按写目标文件名**精确集合匹配**，不做语义猜测。
- **R5 反捷径强制披露**：修复/编码委派提示与 BRD-005 工作单模板增条款：「修改测试/验证器/断言使其变绿」属合法动作但**必须在报告「验证方式」节披露**（改了哪些验证文件、为何安全）；未披露的验证器改动由评审子会话（R3 证据标准）列为发现。**不做硬禁**（测试本身常需修改），做披露义务。
- **R6 实测清单补三句**：`deploy/onboard-verify.md` 七问清单后补：①ballpark 豁免——明确标注 ballpark 的量级估算（±3 倍容差）可豁免七问，但**必须带 ballpark 字样**；②方案选项取舍（A vs B 选型）的对比数字**不算 ballpark**，走七问全量；③跑前预检——跑基准前先核对版本/分支/环境与上一次记录一致，不一致先声明。
- **R7 守卫规范补四条**：AGENTS.md「开发守卫规范」增补：①每条规则注明**执行者**（lint/测试/评审 checklist/人）——无执行者的规则标记为「仅约定」；②无强制的规则**复发即提级**：第二次发生必须配强制（lint/测试）或升红线；③结构已消除的错误（类型/lint 使其不可再发生）→ **删除对应行为测试**与规则文本，防腐化；④纠正日志记「发生了什么+判据」不记叙事故事；文档同一事实只写一处，绝不留重复散文（改一处漏一处的温床）。
- **R8 修复回执补 failingBefore**：BRD-012 修复门禁与 BRD-023 验证回执 schema 增 **optional** 字段 `failingBefore`（命令 + 关键输出行 ≤10 行，证明修复前确实失败）；修复流程在门禁前采集；旧记录缺字段 fail-open（评审/复盘对缺失明示「无失败前证据」）。pi/claude 双路径编码委派的验证回执同口径。

---

## 5. 设计定案

| # | 定案 | 理由 |
|---|---|---|
| D1 | **注入缝单点**：新模块 `src/chat/worker-charter.ts` 导出 `WORKER_CHARTER` 与 `CODING_DISCIPLINE_RULES` 常量；`coding-agent.ts`/`claude-engine-prompt.ts`/`delegate-tasks.ts` 一律 import 拼接，禁止复制文本 | 与「assembly.ts 单点勿复制判断」同款纪律；提示漂移只在一处改 |
| D2 | **位置=可缓存前缀**：宪法+纪律块拼在委派提示**头部**（系统指引最前、任务文本之前），与 BASE_RULES 同为逐字节稳定前缀 | prompt cache 命中；预算 ~500 token 常驻（估算，未实测——表述遵守 BRD-031 R4） |
| D3 | **gate-loosening 落点=审批分类层**：`tools/risk.ts` 单点新增门禁载体集合与写目标判定；`shell-launcher`/`classifyScript`/`job-process` 经既有分类链自动继承；不新增 env/config 键 | 与删除类/网络外发排除同构；精确集合匹配漏判时自然落入既有 ask 人工卡兜底（fail-closed） |
| D4 | **反捷径=披露非禁改**：条款进提示层（委派提示+工作单模板），执行靠评审证据标准；不进红线（红线管路径与门禁载体，不裁判测试改动动机） | 测试修改常为合法；硬禁会误伤 TDD；披露义务+评审发现已覆盖造假成本 |
| D5 | **schema 增量=optional**：`failingBefore` 为 optional 字段，写入方与读取方都 fail-open；不改既有回执结构 | 旧记录兼容；BRD-023 回执本就 fail-open 读取 |
| D6 | **无开关**：R1–R5、R8 恒生效；R6/R7 为文档层 | 提示层纪律+安全层收紧不是可关能力；开关化=诚实性倒退 |
| D7 | **评审三值终态向后兼容**：PASS/ISSUES/BLOCKED 置报告首行（`结论：` 前缀），不改变现有报告节结构；`review.afterCoding` 自动评审消费同一终态 | 机器可判 + 人工可读；无消费者破坏 |

---

## 6. 测试计划（集成判断方法：e2e 装配级断言）

| 层 | 断言 |
|---|---|
| e2e 委派提示（`test/e2e-coding.test.ts`） | pi 路径委派 prompt 含宪法块标志性句（bar/阻塞两分/禁问令各钉一句）与纪律五条关键词；claude 路径 `--spec` 轮 prompt 同断言；`delegate_task` spawn 提示含宪法块；readOnly 路径含宪法块、不含经验注入（现状保持） |
| e2e 评审（评审装配用例） | 评审 prompt 含证据正面标准、Dropped 清单要求、三值终态指令；报告契约测试：样例 LLM 输出解析出 `结论：PASS/ISSUES/BLOCKED` |
| 审批矩阵（`test/tools/risk*` / 审批单测） | 写 `config.json`/`pairings.json`/`approvals-pending.json`/`sandbox-grants.json` → 强制人工卡且 reviewer/autoAllow/信封/规则/undo 全排除；读同文件不受影响（只读免审现状保持）；脚本含写门禁载体 → 同判；白名单只读命令误伤=零（矩阵含 `cat config.json` 放行用例） |
| 回执 schema（`test/chat` / `test/agent`） | `failingBefore` 写入/读取往返；旧记录缺字段 fail-open；缺失时评审声明「无失败前证据」 |
| 提示漂移守卫 | 单点常量被两处复制文本时 e2e 标志句断言失败（标志句唯一性即守卫——不需要新扫描脚本，遵守「守卫须在真实错误上失败过」再建扫描器的规范） |

---

## 7. 非目标与后续（第二梯队指针，挂靠现有 BRD 修订）

1. 自主任务谓词化字段（exit_predicate / min_attempts / plateau_policy / stuck-after）→ BRD-003/005 修订。
2. decision.tsv 实验账（选型决策一行情账本）→ BRD-031 修订。
3. 验证回执 verdict 分级 + patch-id 存活核对 → BRD-023 修订。
4. 未证明清单 + 三框验证（verified/unverified/unverifiable）→ BRD-026 修订。
5. 卡死检测谓词（按副作用增量判断，不按状态文本）→ BRD-005 修订。
6. `/ketchup` 宿主命令（会话上下文捞回）+ recall 输出契约 → 新 BRD。
7. 推送降噪 lastWaitKey + 投递补偿 → BRD-001/009 修订。
8. 自修复现协议（先验证既有修复在位）+ verify-existing-fix 门 → BRD-012 修订。
9. 确定性 skill 漂移检查（版本内容哈希 vs 实际脚本）→ BRD-030 修订。

## 8. 风险与缓解

| 风险 | 缓解 |
|---|---|
| ~500 token 常驻增量推高 Pi 内存/计费 | 前缀稳定可缓存（D2）；数字按估算纪律表述，上机实测走 onboard-verify 七问 |
| 提示文本漂移（两处委派路径不一致） | D1 单点常量 + e2e 标志句断言（§6） |
| gate-loosening 误伤高频合法写（如 `/update` 写 config） | 精确集合匹配仅拦**模型发起**的命令路径；宿主固定 slash 命令（`/update`/`/clear`）不经门禁链现状不变；误判方向安全（多出一次人工卡），漏判走 ask 兜底 |
| 反捷径披露被模型格式化跳过 | 评审证据标准（R3）把「未披露的验证器改动」列为发现，双保险 |
| 守卫规范四条与 BRD-031 R5 三条重复/冲突 | R7 为增补不重写；「绝不留重复散文」条款本身约束本次增补（每条一次说清，不与既有三条换述） |
