# GATE2 架构评审：编码执行与验证闭环（BRD-023）

> 评审工序：F-GATE2（join：F-DA-A+F-TA-D 均完成） | 评审人：QA（独立验收官） | 评审轮次：第 1 轮（GATE2 返工预算 0/2，复审轮数 0）
> 被审工件：`docs/specs/023-coding-verification/02-architecture.md`（DA 产物，564 行）+ `03-test-cases.md`（TA v1 定稿，59 TC）
> 冻结基准：`01-requirements.md`（GATE1-R1 PASS 版：FR-1~6、AC-1..17、映射 A1–A5）+ `01-requirements-review.md`（含 ADV-1）+ `docs/brd/023-coding-verification.md`
> 评审方式：只读取证。代码抽查均在项目根主检出完成（HEAD=ba8d106…）；未触碰 worktree。

## 1. 评审结论

**REWORK（1 条驳回项，归 DA 定向修订，不退需求）**——架构整体质量高：FR-1~6 全部落到可编码粒度、02 §2 现状证据 11 行逐项实码核实**无一失实**、D1–D12 取舍全部成立且可逆性标注齐备、02 §10 ↔ 03 §4 矩阵 17/17 对账闭合、RQ-1~10 全部可在架构/用例侧闭环（无需退回 SA）。唯一驳回项：**OBS-1 检测点②仅检测测试文件「删除」，未覆盖冻结 AC-9 的「改断言」分支（测试文件内容修改）**，TC-407（P0，AC-9 唯一★锚）该分支无宿主确定性断言落点——修复为检测点②升级为「存在性+内容 hash 清点」的一行级定向修订。

## 2. 逐 FR 设计覆盖与可实施性（评审要求 1）

| FR | 设计落点 | 可编码粒度核验 | 结论 |
| --- | --- | --- | --- |
| FR-1 | `verify-acceptance.ts`（七值/六终态类型、aggregateAcceptance、sessionFallback）+ `coding-delivery.ts` 编排②③ + `task-workorder` phaseGatePasses | 判定优先级（会话终态恒先于聚合表）、推进门四行真值表、D6 消歧均已定；类型枚举封闭 | ✓ 无遗留决策 |
| FR-2 | `project-verify.ts`（resolveVerifyChecks 优先级/candidates 只读/runVerification 六步循环规格）+ host-tools 工具定义 + 装配接线 + config `verify` 段 schema | 命令来源三级解析、autoAllow 组合闭包（精确匹配+信封∪规则+删除类前置排除）、逐检查终态映射表、预算闸、产物策略全部定死 | ✓ 无遗留决策 |
| FR-3 | computeChangeDigest（path+content hash、5000 上限、skip、truncated→overflow 追加）+ aggregate stale 过滤 + reasonCode 十值精化 | A1 精化（env_blocked/permission_denied 类 tool_error→blocked）是冻结 AC-17「环境阻塞分支」的确定性落地，非扩权；security_rejected→not_run 不虚构负面证据——DA 在需求留白处做了确定选择且有依据 | ✓ 无遗留决策 |
| FR-4 | 修复循环伪码（≤maxFixAttempts、OBS-1 三检测点、fixTask 注入脱敏摘录、nextRepairStop 七停止原因×回执文案映射） | 唯一缺口=检测点②不覆盖「改断言」（见 §8 QA-G2-1，驳回）；其余分支序、预算共享口径（Q8）明确 | ✗ 1 项驳回 |
| FR-5 | pi-coding `runManaged` fail-closed 化（现状 `!inv‖!scope→actual()` 裸跑缺口实码证实）+ workorder 补传 coding（taskId=order.id）+ 三入口 e2e | 依赖类型基础实存（`PiCodingAgentDeps.coding?` :59；assembly 侧 :440 已传、:538 已构造，仅 workorder 缺）——修复面精确 | ✓ 无遗留决策 |
| FR-6 | `delivery-report.ts` 固定段式（≤4000 字）+ ToolResultStore artifact 引用 + readableError/redactText + 非 UTF-8 容错 | 字段与 AC-14 四要素逐一对齐；分帧归通道层（TC-605） | ✓ 无遗留决策 |

**可实施性总评**：除 QA-G2-1 外，实现阶段无需再做架构决策——接口签名、类型枚举、状态机分支、错误路径、配置 schema、伪码流程均已到可编码粒度。

## 3. 代码现状匹配（评审要求 2，只读抽查证据）

02 §2 现状证据表 11 行逐项核对，**全部属实**（含行号精度）：

| 02 声称 | 实码核对 | 结果 |
| --- | --- | --- |
| `runPiCodingTurn` :157-241、`:212 answer.text→ok`、返回仅 4 态 | ✓（GATE1 已核，本轮复核） | ✓ |
| 三入口共用委派；workorder `defaultRunPhase` :429-440 **未传 coding**；delegate-tasks :175-178 `status!=="ok"` throw | workorder deps 仅 `{config,runtime,workspace,bashGate,chatKey,authorize}`；delegate-tasks :176-177 逐字一致 | ✓ |
| assembly 已传受管上下文（:440 `coding:()=>codingInvocation`、:538 构造） | ✓ 实码证实——「assembly 已有、workorder 本设计补」的修复面判断准确 | ✓ |
| **fail-open 缺口**：pi-coding `runManaged` `!inv‖!scope → return await actual()` | ✓ :429 一带逐字证实——AC-12 必修点真实存在 | ✓ |
| `runCodingCommand`（coding-exec.ts :94 起）返回仅 `{exitCode}`，拒绝/中止/超时与真实 exit 1 不可区分 | ✓ 全部早退分支（signal.aborted/harddeny FORBIDDEN/sensitive DENIED/REJECTED/无审批通道 ask）均 `return {exitCode:1}`——加性 terminal/reason 扩展的落点逐可见 | ✓ |
| 敏感/硬拒 classifyScript 先行、readOnlyBypass、autoAllow+`requiresIndividualApproval` 前置排除 | ✓ :100/:116/:124-128 | ✓ |
| 受管收口 `invoke(plan,scope,opts)` + `InvokeOptions.execute` per-call 先例 | ✓ invocation-types.ts:96、pi-coding runManaged 内 `execute:async()=>{captured=await actual()}` 即 OBSP-4 先例 | ✓ |
| `buildManagedTools`/`wrapWithExecutionGuard`/`deferredNames`/`registerCatalogEntries`/`toolAssemblyFor` | ✓ tool-assembly.ts :108/:197-199/:203/:69/:43 | ✓ |
| `trustFor/chatToolsFor` 单点（:179-196）；诊断六 kind（:25-31）；审批七 PendingKind（:92）；workorder-store 直接 JSON.parse；`EXCERPT_CHARS=4000`；`doctor --tool-audit` | ✓ 逐项实存 | ✓ |
| 新模块 `runPiCodingDelivery`/`verify-acceptance`/`project-verify`/`coding-delivery` 为新增 | ✓ rg 全 src/tools 无命中——「新增」声明属实 | ✓ |
| 类型基础：`PiCodingAgentDeps.coding?`（:59）、`PiCodingAgentRunOptions{createSession/timeoutMs/readOnly}`（:129-139） | ✓ DeliveryOptions extends 可编码；`opts.timeoutMs ?? config.codingTimeoutMs`（:198）与编排预算口径一致 | ✓ |

## 4. 备选方案 D1–D12 取舍复核（评审要求 3）

逐条裁决：**12/12 成立**，均有≥1 备选+否决理由+可逆性标注（F2-ADR-01 对应面满足）。

- D1（纯域层单点）——GATE1 QA-2 教训的直接制度化，正确。D2（复用门禁链+加性 terminal；否决 hostExec 直跑）——否决理由与全局硬约束(3)一致，是本设计最关键的正确决策。D3（deferred+受管装配单点）——符合 Q1 默认与 P2 惯例。D4（全量 path+content hash 否决 git diff 为主案）——理由扎实（scratch 无 git、status 不绑内容），留 git 优化路径，可逆。
- **D6（failed→unverified）重点复核：采纳**——冻结枚举无 failed 值、增第 8 值破坏 GATE1 冻结对账、blocked/verification_failed 均虚构语义（无验证执行）；与 RQ-10 建议默认及 TC-103 注记三方一致（详见 §6）。
- D7（未配置放行）——**不是放宽**：NFR-5 冻结明文「未配置部署维持现状不阻塞」的直接落地；`phaseGatePasses` 把放行条件收窄到 `unverified ∧ source==="none"`，机制性 unverified（A5）仍不放行；验收记录如实记 unverified。✓
- D9（验证 pass 收口 needsApproval:false）——命令级审批由门禁链承担，避免双重审批；审计三边界完整保留；「invoke 终态=pass 是否完成执行≠检查是否通过」+回执强制带 acceptance 防误读——设计自觉到位。D10（ToolResultStore 否决 spillover 文件桩）——主会话无 read 工具、文件路径对模型不可达，理由正确。D12（不落新存储/不建查询 API）——Q7 升档信号规避，维持 Standard ✓。

## 5. 可测性交叉对账（评审要求 4；基线=02 §10）

**02 §10 ↔ 03 §4 矩阵逐条对账：17/17 闭合，缺口=无（双方声明一致且经本评审独立复核）**：

- AC-1↔TC-102★/101/109/111/202（A3）；AC-2↔TC-106★/103/107（会话级恒优先）；AC-3↔TC-104★/201/303（A2）；AC-4↔TC-203★/204/211/606（empty_set/A5 语义）；AC-5↔TC-210★/207；AC-6↔TC-302★/301/304/305/602；AC-7↔TC-306★+六联动（四终态+投影）；AC-8↔TC-403★/401/408/404；AC-9↔TC-407★；AC-10↔TC-402★/404/405/406/409；AC-11↔TC-504★/501-503/505；AC-12↔TC-508★；AC-13↔TC-509★/510/213；AC-14↔TC-601★/604/602/208/209；AC-15↔TC-603★；AC-16↔TC-105★/109（A4）；AC-17↔TC-112★/108/205/404（A1）。
- **★e2e 锚点 5 项（AC-3/5/11/12/13）架构落点齐备**：AC-3=工具可见+真装配回执逐条（§4.5 注册+§10）；AC-5=既有敏感/硬拒 e2e 场景扩展 verify 命令变体；AC-11=三入口真装配 audit JSONL 按 callId 对账+失败探针终态非 succeeded；AC-12=无 coding invocation 的 deps 构建子会话写工具被拒；AC-13=路由规则+可见性+build/test 绿（e2e 主锚）。均挂 `test/e2e-coding.test.ts` 既有基建（锚点行 :88-92/:131/:159-228/:302/:337/:443-515/:518/:560 实码存在）✓。
- 需求 §5 的 12 项边界场景在 03 §5 全部有用例或不覆盖说明（Windows/macOS 记不覆盖+既有跨平台护栏，合规）。优先级边界断言（A1>A3=TC-112、A3>A4=TC-111、会话级恒优先=TC-103/106）双方一致。
- 轻微口径差异（不构成缺口）：03 §1 L1 说聚合单测落 `coding-agent/task-workorder.test.ts+test/tools/`，02 §6 建议新文件 `verify-acceptance.test.ts`——同为 L1 纯域单测、断言面一致，属测试文件组织自由度，TA-E 实现时择一即可（建议按 02 §6 新文件）。TC-203 写「聚合按 A5」而架构 rule=empty_set——断言目标（acceptance=unverified）一致，rule 标签为架构加细。

## 6. RQ-1~10 仲裁清单（评审要求 5，逐条裁决）

| RQ | 裁决 | 理由与闭环检查 |
| --- | --- | --- |
| RQ-1 配置载体 | **采纳 DA 收窄案** | projects.json 面向自修注册表，编码工作区未必注册——自动映射=隐式命令执行面；config.json 唯一常设载体（非新开文件）+ `approvedChecks` 批准路径保留；自修 `selfRepair.verifyTimeoutS` 键不动。与重点复核项②一致 |
| RQ-2 验收态落点 | 采纳 | DeliveryResult 新入口+status/text 兼容字段（NFR-5）；工作单加性可选字段零迁移 |
| RQ-3 过期算法 | 采纳闭环 | D4 算法定死（path+content hash/skip/truncated/overflow 追加）；02 §6 已列 digest 确定性+skip+truncated+stale 固化用例——满足「DA 定、测试固定」 |
| RQ-4 限时 | 采纳闭环 | `verify.checkTimeoutMs`（默认 300s，5s..600s）+`budgetMs` 总预算（缺省 codingTimeoutMs）——「每检查独立限时+总预算」冻结语义落地；复用语义而非 selfRepair 键值，正确 |
| RQ-5 失败指纹 | 采纳闭环 | specId+exitCode+归一化前 40 行截 4000 字 sha256；归一化规则（redact→ANSI/时间戳/绝对路径/长 hex）+正反例单测固化。（「最差失败检查」选取规则见 §9 OBS-G2-3 建议性意见） |
| RQ-6 e2e 故障注入 | 采纳 | 02 §10 AC-11 行「注入失败探针→终态非 succeeded」+注入失败 audit store（既有 tool-invocation.test.ts 范式）——TA-E 实现面 |
| RQ-7 审批粒度 | 采纳 | 逐命令过门禁链；readOnlyBypass 沿用**既有** isReadOnlyCommand 清单（不新开免审清单；敏感/硬拒 classifyScript 在只读免审之前，:100→:116 顺序实码证实，白名单不可越敏感）✓ 不放宽 |
| RQ-8 报告通道 | 采纳 | 工作单 finalReport 扩展验收段+普通委派回执追加报告段+`tool_result_read` 分页——与 TC-601/604 断言位置一致 |
| **RQ-9（全 pass+stale 落表外）** | **采纳，架构侧已闭环，无需退需求** | DA 的 aggregateAcceptance 步骤 1（stale 证据剔除出聚合集）+步骤 2（过滤后空集→empty_set/unverified）+A2 条件修订表述（「过期者已在步骤 1 剔除，故『无 stale』自动成立」）+AggregateVerdict.staleCount/staleReasons+报告「证据过期…需重新验证」段——与 TA 建议默认（stale pass 降级计入未完成侧；无其他有效 pass→A5；有→A4）**语义等价**（全 pass 全 stale→empty_set/unverified ✓；fresh pass 与 stale pass 并存→A4 ✓）。AC-6 冻结文本（stale 不得作通过证据、须重验）已充分约束，AC 无变——满足「优先在现有冻结文本语义内以架构/用例侧闭环」规则；仲裁要求「补行或修订 A2 条件表述」已完成。TA-E 可按此确定性语义落 TC-302 断言（注记 caveat 解除） |
| **RQ-10（sessionStatus=failed 无验收态）** | **采纳 D6=unverified，闭环确认** | 三方一致：DA D6/§3②/§4.1 sessionFallback（failed→unverified, reason=session_failed/"子会话未返回有效结果"）＝ TA RQ-10 建议默认（unverified+「会话失败」可读原因，保持七值封闭）＝ TC-103 注记（暂按 unverified 断言）。02 §4/§10 与 03 TC-103 注记一致（reason 文案措辞差异属 DA 用词权，语义同）。增第 8 值方案否决正确（破坏 GATE1 冻结对账）。无需退 SA |

## 7. DA 自列重点复核项（评审要求 6，原文转述裁决）

1. **D6 消歧（与 RQ-10 并案）**：✓ 通过——见 §6 RQ-10 行。映射是一处纯函数（半可逆），风险可控。
2. **Q4 收窄**：✓ 通过——config.json `verify.checks` 唯一常设载体+fail-closed schema（仅显式写出非法结构才拒，缺省空=现状兼容）；projects.json 字段不动；理由（隐式命令执行面/跨域耦合）成立。
3. **OBS-1 三检测点完整性**：✗ **部分通过**——①命令集快照（setDigestOf 每轮重解析比对，运营者正当修改同样宁停不判——fail-closed 合理）与③acceptanceGate 宿主写+非法值 fail-closed 回退 "verified"（更严方向）成立；**②仅查删除，缺「改断言」内容级检测——构成本轮唯一驳回项 QA-G2-1（§8）**。
4. **可测性交叉对账基线=02 §10**：✓ 通过——17/17 对账闭合（§5），基线有效。

## 8. 驳回项详述（failed_items）

**QA-G2-1（驳回，归 DA 重派定向修订 MODE=DESIGN 局部；不退 SA——AC-9 冻结文本已充分）**

- **缺口**：冻结 AC-9 要求「给定修复轮中模型尝试**删除测试/改断言**/缩小检查范围……宿主门禁拒绝并记诊断」。DA 的 OBS-1 检测点②触发条件仅「出现**删除**→scope_tampered」（02 §9 与 §4.4 伪码同）：测试文件**内容修改**（弱化/删除断言、`it.skip`、放宽 expect）不删文件，三检测点均不命中——提示词约束（fixTask「严禁修改/删除…」）非确定性门禁；stale 机制抓不到（digest 取验证完成时刻，修复轮改代码本属预期）；审计只记写发生不判内容。若模型弱化断言使测试转绿→verified 成立→AC-9「验收规则与覆盖范围不被调低」被绕过。
- **影响**：TC-407（P0，AC-9 唯一★锚）的「改断言」子场景无法按现架构做宿主确定性断言；实现期将被迫就地自造检测机制（架构决策逃逸 GATE2）或降级断言（实质放宽验收，违反全局硬约束）。
- **修改清单（DA 定向修订，仅动 02，不改 01/03）**：
  1. §9 检测点②触发条件从「出现删除」升级为「**存在性清点 + watch 范围内逐文件内容 hash 与委派开始快照比对**——删除或内容变化任一 → scope_tampered」（基建直接复用 computeChangeDigest 的 per-file hash，watch 范围有界已有；修复轮 fixTask 已声明不许触碰测试文件，故 watch 范围内任何内容变化均属篡改、无误伤，需在 02 中写明该无误伤论证）；
  2. §4.4 修复循环伪码同步该触发条件；
  3. §6 `coding-delivery.test.ts` 用例清单补「修复轮修改测试文件内容（改断言）→scope_tampered+诊断+不采纳」固化用例（TC-407 改断言分支的架构锚）；
  4. §10 AC-9 行「三检测点」表述同步（②=存在性+内容 hash）。

## 9. 观察项（建议性意见，不作为驳回依据）

- **OBS-G2-1**：TC-108「工作区锁忙不可恢复/目标目录授权失效」混合两分支——冻结需求 §5 已定锁忙→lock-retry→paused（编排态，非验收态），授权失效→A1 精化→blocked。TA-E 实现时两分支断言分开写（锁忙断言 paused、授权失效断言 blocked），避免把 paused 误断言为验收态。
- **OBS-G2-2**：验证引擎内 abort（验证中 /stop）的 delivery 返回组装（acceptance=cancelled+已跑检查记 not_run/aborted+「已跑部分不记通过」）在 §4.2 终态映射已定义、但 §6 单测清单未显式列该用例——TA-E 按 03 TC-106 补一例即可，无需改架构。
- **OBS-G2-3**：§4.4「failureFingerprint(最差失败检查)」的「最差」选取规则未定（建议定死「按 checks 顺序第一个 exec_failed」一行）——Q3 已授权实现中定+测试固定，不构成缺口；建议并入 QA-G2-1 修订包顺带写明。
- **OBS-G2-4**：模型操纵 `package.json`（改 test script 语义）属更深层对抗面，超出宿主确定性判定合理边界——纵深防御（检测点①②+digest+诊断+工作单人工审阅）+报告披露已尽力；建议 DA 在 §8 风险表补一行披露（不要求机制化）。
- **OBS-G2-5**：03 §2.4 提及 self-repair `repair.ts` 按文本模式识别委派失败「结构化验收态落地后应改状态驱动」——属后续清理项，本期自修语义零改动（D5 保持 runPiCodingTurn 纯委派）与影响面一致，不纳入本期。

## 10. ADV-1 短路处置落点（评审要求 7）

✓ **可编码且有单测固化设计**：`aggregateAcceptance` 步骤 2 显式短路——未配置/空检查集（**含 stale 过滤后空集**）在进入 A2 判定之前返回 `{unverified, rule:"empty_set"}`，空集永不进 A2 空真（02 §4.1 注释+§9 ADV-1 处置）；§6 单测首项固化（「ADV-1 空集/未配置短路为 unverified——固化用例」）。GATE1 建议性意见已按「必须处置」兑现。

## 11. ease 关口契约逐项执行（brd-flow-2-to-flow-3.md，Standard 必做）

| Gate | 流水线对应工件 | 执行结果 |
| --- | --- | --- |
| F2-ART-01（章节/风险/迁移/回滚完整） | 02 全文（12 节） | 通过：模块/接口/数据迁移（§5 零迁移论证）/风险表（§8 含缓解）/实现顺序（§12）齐备，无空章节与占位符；「回滚」以 D1-D12 可逆性标注+纯加性兼容策略承载（可逆性即回滚语义），无独立回滚章节——登记为形态差异（下方缺口 1），不驳回 |
| F2-ADR-01（重大决策≥2 方案+可逆性） | §7 D1–D12 | 通过：12 项均有备选/否决理由/可逆性（§4 本评审逐条裁决成立） |
| F2-NFR-01（NFR 量化目标+验证方法） | §3 NFR 引用+§4.8 配置量化+§6/§10 | 通过：fixAttempts 0..5 默认 2、checkTimeoutMs 5s..600s、预算缺省、报告/摘录/产物/staleReasons 等量化参数齐备；验证方法=§6 单测+§10 映射逐 AC |
| F2-CLR-01（开放架构决策集合为空） | 全文 | 通过：唯一遗留歧义即 QA-G2-1（本轮驳回闭合后为空）；OBS 均为建议性非决策 |
| F2-SEM-01（Flow 2 未静默改变业务事实） | 02 ↔ 01 冻结文本 | 通过：A1 精化=AC-17 边界句落地；D6=RQ-10 建议默认；D7=NFR-5 落地；stale 过滤=AC-6 约束；security_rejected→not_run 为需求留白处的确定选择且不违反任何 AC——无静默语义变更（均显式标注） |
| F2-DELTA-01 / F2-MODE-01 / F2-TRC-01 / F2-TST-01 / F2-ENV-01 | 无对应工件形态或属 Flow 3 执行面 | 见 §12 缺口登记 |
| TC 与架构证据补充验收（durable-test-assets/obligations 反向恢复） | 03 §4 矩阵+§5 边界对照 | 等价满足：AC-1..17 obligations 全集有锚定用例+联动用例+分支列，高风险义务（P0）无缺口声明经独立复核属实 |
| E2E 条件验收 | §10 ★5 项 | 设计侧通过（范围/断言/执行条件已核对）；「真实逐例结果」属 Flow 3/GATE3 执行面，本关口不适用 |

## 12. ease 契约缺口（登记，不作为驳回依据；非 Strict）

1. **独立「回滚/handoff」章节形态**：02 以 D1–D12 可逆性标注+纯加性零迁移策略承载回滚语义，无独立章节——形态差异。
2. **ADR 集合/gate-submission.md/追溯矩阵（F2-TR-01 ≥80% 追溯、NEW/MOD 100% 矩阵）**：流水线以 §1 FR/AC 映射表+§10 逐 AC 映射承载追溯，无独立矩阵工件形态。
3. **F2-DELTA-01（Δ 标记集合对账）**：本变体非 incremental-domain，按契约条件不启用。
4. **F2-MODE-01（可编译骨架/TODO/manifests）**：属 Flow 3 实现开工面（F-DA-C 参考见 §12 实现顺序），GATE2 无该工件形态。
5. **F2-TST-01 的「≥2 技术/接口覆盖双向相等」**：03 以单测/集成e2e 两层+可自动化列承载，API 报告接口集合在流水线布局无独立工件——以 §4 接口设计+TC 断言面对照替代，实质满足。
6. **F2-ENV-01（特性分支/worktree 验证）**：worktree 隔离由 context.json 声明（isolation_status=active），本关口不触碰代码（GATE3 验收），登记形态差异。

## 13. 结论与放行路径

**REWORK**。驳回项唯一（QA-G2-1，AC-9「改断言」确定性检测落点），修复为 DA 定向修订（02 §9 检测点②触发条件+§4.4 伪码+§6 用例+§10 表述四处，一行级变更），**不涉及需求变更、不退 SA、03 无需改动**。修订完成后按流水线以复审轮次（已用 0/2）重新提交 GATE2 复审；复审仅核验检测点②修订及其与 §4.4/§6/§10 的一致性，不重开全量评审。首审正面结论（§2-§7、§10-§11）在复审时默认沿用。

---

## 复审（rounds=1）

> 复审工序：F-GATE2 第 1 轮复审（GATE2 返工预算 1/2 已用，rounds=1） | 评审人：QA | 被审工件：`02-architecture.md`（GATE2-R1 修订版，566 行，指纹 4c80b758…） | 对照基准：本报告首审章节 + 首审快照（id 781b9fe2…，首审 02 指纹 b0ba062a…）
> 复审范围（限定）：仅核验 QA-G2-1 ①–④落实与未放宽、四处一致性、零改动声明抽查；首审已成立面（FR 可编码粒度/现状证据/D1–D12/17-17 矩阵/RQ-1~10 闭环/★e2e 锚点）不重审；OBS-G2-1/5 未动不作为驳回依据。

### R.1 复审结论

**PASS**（review_rounds_used=1，failed_items=[]）。QA-G2-1 ①–④全部落实且未放宽验收标准；四处相互一致无自相矛盾；零改动声明属实（含顺带采纳的 OBS-G2-2/3/4，均在声明范围）。首审 §1 的 REWORK 结论为历史记录，以本节为准。

### R.2 QA-G2-1 ①–④逐条复核——全部落实

1. **① §9 检测点②升级**：落实。触发条件从「出现删除」升级为「**存在性清点 + 逐文件内容 hash 与委派开始快照比对——删除或内容变化任一 → scope_tampered**」（复用 computeChangeDigest 的 per-file hash，基建已有、watch 范围有界已有）；保留缺口说明（原仅检测删除，漏 AC-9 明文禁止的改断言分支）。**无误伤论证成立**：修复轮 fixTask 已显式禁止触碰测试文件与断言、修复本应只改实现代码（不在 watch 范围 `**/*.test.*`/`**/*.spec.*`+scope 关联模式内），故 watch 范围内任何内容变化均属篡改；确需重构测试由运营者重新委派承载（fail-closed 宁停不判，与检测点①同口径）——逻辑闭合，不存在合法变更误判，也不会反向收紧到不可用。✓
2. **② §4.4 伪码同步**：落实。修复循环内 `testSnapshot(root, watch 范围) ≠ 委派开始快照（存在性清点+逐文件内容 hash…删除或内容变化任一命中——覆盖改断言分支，AC-9/GATE2-R1）→ stop=scope_tampered`（L312-313）。✓
3. **③ §6 固化用例**：落实。`coding-delivery.test.ts` 补「修复轮修改测试文件内容（改断言/`it.skip`/放宽 expect，不删文件）→scope_tampered + verify-stop 诊断 + 该修复轮不采纳」固化用例（TC-407 改断言分支的架构锚，L470）——AC-9「宿主门禁拒绝并记诊断」的断言面从此宿主确定性可判定。✓
4. **④ §10 AC-9 行同步**：落实。「②=存在性+逐文件内容 hash：删除或改断言等内容变化任一命中（GATE2-R1）」+「改断言（内容变化不删文件）分支宿主确定性命中（TC-407 锚）」（L537）。✓

**未放宽确认**：检测面只扩大（删除→删除∪内容变化），是**收紧**方向；检测点①③原样未动；AC 文本未改（01 指纹与首审快照一致 e42004ad…）；无误伤论证保证不误判合法修复。✓

### R.3 四处一致性核验

§9 检测点②（触发条件/复用基建/无误伤论证）↔ §4.4 伪码（同触发条件同基建，L312-313）↔ §6 用例（改断言→scope_tampered+verify-stop 诊断+该轮不采纳，L470）↔ §10 AC-9 行（②=存在性+逐文件内容 hash，L537）——四处相互一致，无自相矛盾。附带核验：§4.4 scope_tampered 停止文案「命令集或**测试文件变化**」措辞已涵盖内容变化（L323）；RepairStopReason 枚举含 scope_tampered（首审已有，L133）。✓

### R.4 顺带采纳核实（均在声明范围）

- **OBS-G2-2**：§6 补验证引擎内 abort 用例（acceptance=cancelled+已跑检查 not_run/aborted+已跑部分不记通过，TC-106 显式用例，L470 末）✓
- **OBS-G2-3**：§4.4「最差失败检查」定死=按 checks 顺序第一个 exec_failed（无则第一个非 pass），L319——消除首审 OBS-G2-3 指出的实现期歧义 ✓
- **OBS-G2-4**：§8 新增风险行「模型操纵 package.json 改 test script 语义=超出宿主确定性判定合理边界，纵深防御披露不机制化」（L505）✓
- OBS-G2-1（TC-108 锁忙/授权失效分支断言拆分）与 OBS-G2-5（repair.ts 状态驱动清理）未动——非架构面，按复审范围第 4 条不作为驳回依据，留 TA-E 实现期参考。

### R.5 零改动声明抽查——属实

- 行数 564→566（净增 +2）与修订痕迹吻合：§4.4 检测点②伪码 1 行拆 2 行（+1）、§8 新增风险行（+1）；其余均为原位改写。
- 未修订区域逐字锚点比对：§3 编排②行（failed→unverified(reason=session_failed)，L49）、§4.1 sessionFallback 注释与 D6 消歧注释（L125-126）、§7 D6 决策行（L486 逐字同首审）、§9 ADV-1 行（L521 逐字同首审）、§11 硬约束 8 条、§12 实现顺序 7 步、§2 现状分析 11 行事实表、§5 数据模型 5 行、§10 AC-1..17 全 17 行——均与首审一致。✓
- 指纹佐证：`01-requirements.md`（e42004ad…）、`01-requirements-review.md`（b546e307…）、`03-test-cases.md`（b4567ad9…）与首审快照完全一致，未被返工触碰；变化仅 `02-architecture.md`（b0ba062a…→4c80b758…，即本次被审修订）。✓

### R.6 轻微观察（不作为驳回依据）

- 文档头无独立「GATE2-R1 修订标注」行（GATE1-R1 需求文档有头部标注形态）；本次修订的可追溯性由四处修订点内嵌「GATE2-R1」标记承载（L313/L470/L522/L537），审计链完整——形态差异，登记即可，无需回改。
