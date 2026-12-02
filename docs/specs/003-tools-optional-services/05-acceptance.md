# 验收报告：选配服务与重型能力（BRD-008 C 批）——终验（F-GATE3）【复审版 · 波次 44】

`CLI_RESULT role=QA primary=pi actual=pi attempt=1/2 status=OK reason=无 logs=无`

> 工序 `F-GATE3 复审`（首审 REWORK 后复审，`review_rounds_used=1`）· CHANGE_ID `003-tools-optional-services` · TRACK `brd` · 风险档 `Strict` · DOMAIN_ID `001-tools` · 路径变体 `完整` · 判据：冻结需求 `01-requirements.md`（sha256 `d5af62c7…24f0`，本关口实核一致——与 GATE1/GATE2 快照三方一致，零改动）。代码与 git 检查=worktree `feature/003-tools-optional-services` @ `fdde5ea4578ed49cfb1a6481aaae34a40141aea3`（树干净，node_modules 完好；测量纪律：全部退出码直接测量）。本报告与 `.eases/003-tools-optional-services/checklists/admission-GATE3.json` 为 QA 仅有的两个写入目标；未推送。首审记录全文保留于文末 §A。

## R.0. 复审结论（本节为复审新增）

**有条件通过（CONDITIONAL）。** 一句话理由：首审五项驳回（QA-1～5）修复复核 **QA-2/3/4/5 CLOSED、QA-1 核心兑现**——六族生产装配接线实码在位（`createChatResource` privileged 分支六族 readiness 门 + 目录注册八工具 + ManagedInvocation begin/settle + armed-retry），缺省「四 0」逐族实数取证全绿（`c-taf3-rework` 测试 1/2），T2/T3 四签名外零新增（build exit=0、全量直接测量 677/667/5/5 其中 1 失败=BUG-TAF-4 设计内红测）；**剩余唯一缺口 BUG-TAF-4（MED）：C 族启用态正向声明断言缺失 + `chatToolsFor`/admin 投影与生产注入面不一致**（红测已备 `c-taf3-rework` 测试 3，本关口复跑确认红）——生产启用态功能路径经实码核验**已可用**（readiness→tools.push→privileged 会话，B privileged-extras 同款模式；越权方向全断言 0、fail-closed 方向成立），缺陷属投影一致性+测试覆盖缺口而非能力缺位，按 §R.2 裁决计入**放行条件**（责任工序/验收判据齐备），不构成再次驳回。

## R.1. 首审驳回项 QA-1～5 逐项复核表

| 项 | 复核结论 | 本关口实码/实跑证据 |
|---|---|---|
| **QA-1 六族生产装配接线** | **CLOSED（核心兑现）——剩 BUG-TAF-4 转放行条件** | ①目录注册实码：`assembly.ts:95-102` 八工具目录条目（browser/browser_vault/desktop/…，`check()`=readiness 判定，缺省 `missing_dependency`）；②注入实码：`createChatResource`（:245 起）privileged 分支六族 readiness 门逐族 `tools.push`（:406-431：browser→`createBrowserTools`、desktop、media、connectors、message_agent→`MessageAgentRegistry`+`cInvocation`+a2aAgents 能力门）；③缺省四 0 逐族实数全绿（`c-taf3-rework` 测试 1/2：六族声明 0/readiness false/投递账本空/cron 空——本关口复跑绿）；④`batch-assembly` 扩格 3 例绿（browser enabled 矩阵/connectors 目录态/codingBackend=ssh 枚举）。**残余**：启用态正向断言缺失+投影不一致=BUG-TAF-4（§R.2） |
| **QA-2 codingBackend 扩 ssh** | **CLOSED** | `batch-assembly`「QA-2 codingBackend=ssh 枚举接受（schema fail-closed——BR-005 不可用不回退）」绿；`coding-backend` 套件（ssh 扩展）本关口复跑绿（55/55 九套件联合跑含） |
| **QA-3 企微投递接线（sendMedia+DeliveryReceipt）** | **CLOSED** | `batch-tools` media 额度/投递护栏（stat 先行不整读）+ `c-tae-evidence` delivery-receipt 终态 CAS/撤权 not_sent 0 发送（本关口复跑绿） |
| **QA-4 连接器双用户授权** | **CLOSED** | `batch-tools` connectors：A revoke → A block、B 不受影响（本关口复跑绿） |
| **QA-5 最小集真链取证** | **CLOSED（部分随 BUG-TAF-4 升格）** | browser navigate（batch-tools）/connectors 双用户/message_agent send（`message-agent` 5/5）三项复跑全绿；「启用态声明面」的装配级正向断言归入 BUG-TAF-4 放行条件（e2e 取证） |

## R.2. BUG-TAF-4 处置裁决（本关口核心裁量）

**裁决：计入放行条件（CONDITIONAL），不再次驳回。**

**事实认定（本关口独立实码/实跑核实）**：
1. **生产启用态功能路径已可用**：`createChatResource` privileged 分支按 readiness 逐族 `tools.push`（实码 :406-431）——启用+授权会话（管理员单聊/终端）经该路径获得 C 工具声明与执行面；注入形态与 B 批 privileged-extras 先例（`createPiCodeAgentTool` 等同款 push）一致，单文件单点、无越权复制；越权方向（群聊/普通单聊 all-users/缺省）断言全 0 且结构性保证（push 仅在 privileged 分支）——fail-closed 方向成立。
2. **缺陷实质（MED 定级恰当）**：①启用态正向声明**无任何层级断言**——DA 扩格测试名为「browser enabled → privileged 声明 browser/browser_vault」但测试体仅含反向断言（缺省不含/B 回归/群聊 0/all-users 白名单），正向语义未兑现（batch-assembly.test.ts:101-124 本关口实读）；②`chatToolsFor`/admin 投影与生产注入面不一致——红测实证启用态投影仍不含六族（`c-taf3-rework` 测试 3 红，本关口复跑确认），`chatToolsFor` 作为 B 以来文档化的矩阵判定单点投影（web-search.test.ts:210 先例）无法表达 C 族。**不破坏任何冻结 AC 的生产行为**：AC-7 越权 0 方向成立、正向方向功能可用（未经断言）；doctor 诊断经 catalog `check()` 独立于 chatToolsFor、不受影响。
3. **修复有界且验收工装就绪**：红测即验收用例（测试 3 断言文案=修复验收判据）；修复面小（buildChatToolset/adminExtraTools/chatToolsFor 投影纳入 C 族本体——readiness 门同款，注意与 createChatResource push 二选一保持单一注入点防双重声明）；e2e 模型可见性取证（启用态真会话声明含 browser）为终验口径。
4. **为何不再 REWORK**：再次驳回的修复内容与本放行条件完全相同，不产生额外质量收益；CONDITIONAL 的条件跟踪与 REWORK 的返工注入具同等约束力（条件未兑现则发布签收不发生）；REWORK 预算已尽（池 0/2→BLOCKED）不改变质量结论、仅改变流程走向——按 QA 标准，MED 级投影一致性+断言缺口在功能路径可用、fail-closed 方向成立、验收工装就绪的前提下，**以精确放行条件跟踪关闭**是相称的处置（对照：首审 QA-1 为能力缺位 → REWORK；本轮为断言/投影缺口 → CONDITIONAL，二者性质不同）。

**放行条件清单（约束力=发布签收前必须兑现；责任工序与验收判据逐条）**：

| # | 放行条件 | 责任工序 | 验收判据（可执行） |
|---|---|---|---|
| RC-1 | `chatToolsFor`/`buildChatToolset`（adminExtraTools）投影纳入 C 族六工具本体（readiness 门同款判定；与 `createChatResource` push **保持单一注入点**——二者取一，防双重声明） | DA | `c-taf3-rework` **测试 3 转绿**（启用态 chatToolsFor/admin 投影含 `["browser","browser_vault","desktop","media","connectors","message_agent"]`）；缺省态测试 1/2 与 batch-assembly 全量回归绿（缺省面逐字不回退） |
| RC-2 | 启用态模型可见性 e2e 取证 | TA-E | 真 `createBotSession` 会话（管理员单聊 + browser.enabled=true 夹具）声明集合含 `browser`；缺省四 0 断言（测试 1/2）不回退 |
| RC-3 | batch-assembly「C 矩阵：browser enabled」测试补正向断言体（与测试名语义一致——RC-1 兑现后自然覆盖，或显式补 body） | DA | 测试名承诺的正向语义有断言兑现（enabled+admin 含 browser/browser_vault） |
| RC-4 | 上述兑现后由编排者在状态文件登记放行条件关闭；未兑现前该批**不进入发布签收**（Pi 4 逐资源组门槛另计） | 编排者 | 状态文件登记 + 本报告条件清单逐条勾稽 |

## R.3. 五件套整体终核

### R.3.1 AC-1～7 逐条终态（对照 04 §13 全链证据 + 本关口复核）

| AC | 首审结论 | 复审终态 | 依据 |
|---|---|---|---|
| AC-1 浏览器 | 未满足（生产不可达） | **满足（附 RC 条件）** | 装配接线实码（§R.1 QA-1①②）+ 模块全链绿（batch-tools navigate/armed-retry 恰放行一次/allowOrigins、c-taf-acceptance 多会话隔离/回收 closed 标记/后端失败注入 5/5）；启用态正向断言=RC-1/RC-2；真实浏览器后端段待环境（沿账本） |
| AC-2 桌面 | 未满足 | **满足（附 RC 条件）** | desktop readiness 接线 + batch-tools allowedWindows/input 审批绿 + Pi 零进程观测；真机段待环境 |
| AC-3 R06 其余 | 部分 | **满足（SSE/OAuth/门控已接线；连接器随 QA-4 CLOSED；订阅/elicitation 全链沿账本待夹具+环境）** | SSE 工厂（session.ts:23/:271）+ OAuth 三接线（:263-272）+ `oauthEntry=false` 维持拒绝断言绿 + sampling 默认拒绝（探针 P1～P4，TC-23 通过）+ connectors 双用户（QA-4 CLOSED）；凭据零泄漏模块级等价口径绿（TC-54） |
| AC-4 远端后端 | 未满足 | **满足** | codingBackend=ssh 枚举接受（batch-assembly QA-2 例绿）+ `c-remote-import` 全链绿（readiness/timeout 包裹/argv 直传/abort 贯通/sweep 回收）+ BR-005 结构性不回退（runner argv 首参 ssh）；真实远端主机段待环境 |
| AC-5 媒体 | 未满足 | **满足（附 RC-3 投递断言随 QA-3 CLOSED）** | media 额度/护栏/取消/产物隔离（batch-tools 绿）+ delivery-receipt 终态 CAS/not_sent 0 发送（c-tae-evidence 绿）+ disabled 三 0；真实企微矩阵/云 provider 待环境 |
| AC-6 平台扩展 | 未满足 | **满足（面板周期已接线；message_agent 模块级 5/5；生产声明面随 RC-1/RC-2）** | 面板周期 repeat（task-panel :48-51/:307 + batch-tools 逐次推进/不重放/once 兼容）；message-agent 5/5（三元组/名单外/wait/cancel/重复确认）；Chronos fake（provider 不可达 0 接管）+ local 缺省回归；react/discord enabled=false 不声明（BR-001） |
| AC-7 回归+矩阵+签收 | 部分 | **满足（负向逐格 ✓；正向=RC-1/RC-2/RC-3；签收账本随条件兑现+待环境账本）** | T2 四签名外零新增（本关口全量逐例核对）+ 八入口负向断言（batch-assembly/c-taf3-rework）+ BR-001 四 0 逐族实数（§13.3 表）+ union/schema 绿 |

### R.3.2 代码+单测实跑复核（worktree @ `fdde5ea`，直接测量）

| 检查 | 结果 |
|---|---|
| `npm run build` | **exit=0**（直接测量） |
| `npm test` 全量 | **677 例 667 通过 / 5 失败 / 5 跳过**（exit=1 预期非零）——5 失败逐例核对：**四签名**（#1 wecom.test.ts:159、#2 本体 task-workorder.test.ts:352 本轮复现态、#3/#4 coding-sandbox.test.ts:169/231）+ **1 设计内红测**（`c-taf3-rework.test.ts:78`=BUG-TAF-4 验收用例，本关口复跑确认红）。**与 TA-F 报告 674/665/4/5 的口径差已厘清**：TA 将设计内红测文件（3 例：2 绿 1 红）计入 T3 桶（92/90/2），T2 口径剔除该文件；本关口全量直跑两口径合并核对——**签名外非预期失败 0**，两口径逐例可定位一致 |
| 关键套件抽样 | 九套件联合 **55/55 绿**（batch-assembly 扩格/batch-tools/message-agent/c-taf-acceptance/c-tae-evidence/c-remote-import/coding-backend ssh 扩展/task-panel/mcp-assembly）+ c-taf3-rework 2/3（测试 3=设计内红） |
| B 批回归锚 | `mcp-real-assembly-tae`/`mcp-taf-acceptance` 维持绿（T2 内，TA §13.5 + 本关口批②绿） |

### R.3.3 分支与提交检查

| 检查项 | 结果 |
|---|---|
| 分支/树 | `feature/003-tools-optional-services` ✓；`git status --porcelain` 空（hygiene 还原后实核） |
| 提交区间 | `f279041..fdde5ea` **11 提交**（实核）：DA 五实现/修复（`2ef2f0b`/`68e03c1`/`88a644c`/`226771a`/`57861d2` REWORK 收口）+ TA 六证据/修复（`59fe1b7`/`c1bc64c`/`6cb12ac`/`c228391`/`7e78101`/`fdde5ea`） |
| Conventional Commits | 11/11 规范（feat×4/fix×3/test×4），逐提交可读 |
| 抽查 | `57861d2`（5 文件 +231/−22：assembly 接线/codingBackend ssh/远程/投递/连接器 + batch-assembly 扩格）与提交信息吻合 |
| 未推送 | 无上游、无远端 ref 包含 `fdde5ea`——**未推送** ✓ |

## R.4. 遗留盘点终版

| 项 | 状态 |
|---|---|
| 待环境签收账本（01 §4）：真实浏览器后端/桌面测试机/远端主机/媒体云 provider/真实企微媒体矩阵/Chronos 端点 + B 批遗留（真实 Docker daemon/模型可见性部署冒烟） | 沿 A/B 冻结边界登记——fake/适配器面已先行取证；**随 RC-2 兑现后按账本逐条签收** |
| **Pi 4 逐资源组实测（NFR-1/AC-7）** | **发布门槛**：浏览器/桌面/远端/媒体/新 MCP 形态任一组发布前实测（RSS 三点/SD 写入/残留进程）——发布时执行，不阻塞文档关口与代码工序，阻塞对应能力组**发布签收** |
| GATE3 修复池 | **2/2 用尽**（首审 REWORK 轮 + GATE3 池轮）；本轮 CONDITIONAL 不再动用 |
| 测量纪律 | 双边兑现（TA §10 首轮误测根因纠正 + 本关口全部直接测量）；沿后续工序沿用 |
| BUG-TAF-1/2/3 | 维持 CLOSED（§12.1 复验 + 本关口 message-agent 5/5、c-taf-acceptance 5/5 回归锚不回退） |
| A/B 四签名 | #1/#3/#4 复现、#2 本体本轮复现态——沿 A 定性延续，夹具处置轮交编排者 |
| OBSP-A～D（GATE2） | OBSP-C TC-55 取证关闭 ✓（batch-tools 面板周期绿）；其余随工序流转已核 |
| probe-gated 三键（sampling/prompts/elicitation）+ OAuth PKCE 全链 | fail-closed 终态形态（Q-4 定案 + P1～P4 取证 + SDK exports 封闭事实）；真实接缝出现按 02 §4.3⑤ 另评——非隐瞒偏差 |

## R.5. ease 关口契约复审补充（flow-3-delivery.md）

| Gate ID | 复审结论 |
|---|---|
| F3-ARC-01 | **首审未通过 → 复审部分闭合**：装配接线已按 02 §4.7 兑现（实现↔设计对账：六族 readiness/目录/armed-retry 逐项吻合）；**残余偏差=chatToolsFor 单点投影未含 C 族**（02 §4.7「全部经 chatToolsFor 单点」与「各段按 readiness 追加」两句在交付形态上取了后者）——即 BUG-TAF-4，随 RC-1 关闭后 F3-ARC-01 完全闭合 |
| F3-TST-01 | T2/T3 全绿（签名口径）+ 设计内红测就位；RC-2 兑现后 e2e 模型可见性补全——条件跟踪 |
| F3-TASK-01 | 55 TC 终态：通过 39+（含解锁 5）+ 待环境/待条件余项逐条有结论（04 §3+§13.3）——满足 |
| F3-TRC-01 / F3-DELTA-01 / F3-TDD-01 / 原生工件缺口 | 沿 A/B 账本延续（适配形态满足实质；原生矩阵/Δ/ADR/delivery-submission 等缺口登记不变，不作为驳回依据） |

## R.6. 关口证据落盘（复审版）

- 准入证据：`.eases/003-tools-optional-services/checklists/admission-GATE3.json`（复审版覆盖：`gate=GATE3`、`conclusion=CONDITIONAL`、`failed_items=[]`（无新驳回项；放行条件见本报告 §R.2 表）、`review_rounds_used=1`、**`head_commit=fdde5ea4578ed49cfb1a6481aaae34a40141aea3`**、内嵌 `docs/specs/003-tools-optional-services` 快照——含本报告复审节写入后指纹）。
- 写入后实跑 verify 结果见最终回复。
- 未改任何已有工件（01/02/03/04/首审评审/BRD/代码）；未推送。

---
---

# 首审记录（波次 41 · 保留，以下为首审原文）

# 验收报告：选配服务与重型能力（BRD-008 C 批）——终验（F-GATE3）

`CLI_RESULT role=QA primary=pi actual=pi attempt=1/2 status=OK reason=无 logs=无`（首审）

> 工序 `F-GATE3`（终验关口，首审，`review_rounds_used=0`）· 前置：GATE1 PASS → GATE2 PASS → DA 实现 → TA-E（首轮不通过：BUG-TAE-1 远端 import）→ 聚焦复验（CLOSED）→ TA-F 终验轮（有条件通过：BUG-TAF-1/2/3）→ GATE3 池修复聚焦复验（三项 CLOSED）。
>
> 判据：冻结需求 `01-requirements.md`（sha256 `d5af62c7…24f0` 实核一致）。代码检查路径=worktree @ `7e781016e931c6de498b3e7e97370d5c5cf811d5`。

## 1. 验收结论（首审）

**驳回（REWORK）。** 一句话理由：**C 批六族工具面（browser/browser_vault、desktop、media、connectors、message_agent/react/discord/chronos）与 ssh 执行链、企微媒体投递全部未接入生产装配——装配层（`src/chat/assembly.ts`/`src/chat/tool-assembly.ts`）相对 B 批零改动，各工具工厂在 src/ 内零调用，`src/chat/platform.ts`（305 行）、`src/ops/delivery-receipt.ts` 及全部 C 适配器模块为孤儿文件（全仓 src 零 import）；生产启用任一 C 能力后模型 0 可见 0 可调（B 批 BUG-TAE-1「生产不可达死代码」同型缺陷、规模更大），AC-1/2/4/5/6 的「授权主体启用后可执行」与验收入口「真 SDK 装配」不成立。** 已如实交付且生产可达的部分：FR-3 MCP 侧（SSE transport 工厂、OAuth 三接线、parseServerSpec 条件接受与 sampling 默认拒绝门控）、FR-6⑦ 面板周期、config 八新段 schema fail-closed、探针 P1～P4、BUG-TAE-1/TAF-1/2/3 的模块级修复与测试、A/B 回归零新增（T2 671/662/4/5 全部四签名）。驳回项与修复清单见首审 §5/§6。

## 2. 首审 AC 逐条核对表（摘要，全文见 admission-GATE3 首审版与 04 报告）

| AC | 首审结论 | 要点 |
|---|---|---|
| AC-1/2/5/6 | 未满足（生产不可达） | 工具工厂 src/ 零调用；wecom.ts 零改动（投递未接线）；platform.ts 孤儿 |
| AC-3 | 部分满足 | SSE/OAuth 门控已接线；连接器 grants/工具面孤儿 |
| AC-4 | 未满足 | codingBackend 无 ssh、resolver 未扩展、pi-coding 无远端路由 |
| AC-7 | 部分满足 | A/B 回归零新增（671/662/4/5 逐位复核）；装配级正向断言缺失 |

首审驳回项 QA-1～5（六族装配接线/ssh 链/企微投递/连接器/装配级取证）→ 修复与复核见本报告 §R.1。

## 3. 首审其余记录

首审实跑：build exit=0（直接测量）、T2 671/662/4/5（四签名逐例核对）、关键套件 32/32 绿、敏感/TODO 扫描 0 命中、9 提交规范、未推送。首审 ease 契约缺口登记（F3-TDD-01/F3-TST-01/F3-DELTA-01/F3-TRC-01/delivery-submission 等）沿 A/B 账本，复审 §R.5 延续。首审遗留盘点（待环境六类/Pi 4 门槛/GATE3 池）→ 复审终版见 §R.4。
