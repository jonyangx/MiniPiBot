# BRD-014 Smart Approve：从执行任务、审批到恢复执行的全链路优化

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-12-03，macOS 全绿）**：R1–R9 全部落地；评审定案见下方「评审定案」 |
| 日期 | 2026-12-03 |
| 目标用户 | 企业微信单聊管理员、本机终端操作员、运营者 |
| 需求一句话 | 在 BRD-001（三级审批）、BRD-006（只读免审/副作用后置校验）、BRD-009（结局唤醒续跑）之上，把审批从「逐条命令打断 + 事后重新委派」升级为 **Smart Approve**：执行上下文忠实、任务不断点、按意图批量审批、风险分级与影响预览、从用户决策中学习规则，并且全链路可度量。目标是**更少的卡、更快的决策、批准后任务原地继续**，安全边界不降低 |
| 不变的安全底线 | 敏感目标与硬拒清单永远先于任何智能判定且不可经审批放行；reviewer 只是降噪层；任何自动放行规则都由用户明示确认产生、可查可撤；fail-closed 方向不变（不批不执行） |
| 关联 | BRD-001、BRD-003（编码委派）、BRD-004（挂载授权）、BRD-005（工作单）、BRD-006 R1/R2、BRD-009、BRD-013（gate-only 平台的审批提示） |

## 1. 背景：一次编码任务的审批旅程

以「在工作区修复测试并提交」为例，按当前代码走一遍：

```mermaid
sequenceDiagram
    participant U as 管理员
    participant M as 主会话模型
    participant C as 编码子会话(pi_code_agent)
    participant G as ApprovalGate
    participant H as 宿主执行(serve execute)
    U->>M: 修复测试并提交
    M->>C: 委派任务
    C->>G: npm install（reviewer=ask）
    G-->>U: 审批卡 1（直推）
    G-->>C: 回执：等待审批，本轮不执行
    C->>G: git commit（reviewer=ask）
    G-->>U: 审批卡 2，替换卡 1
    C-->>M: 子会话结束并销毁，任务未完成
    M-->>U: 已提交审批
    U->>G: /approve
    G->>H: 执行 git commit，cwd 为 stateDir
    H-->>U: 执行回执
    G->>M: 结局 note 并唤醒续跑
    M->>C: 重新委派，新的子会话
    C->>G: 再次请求 npm install
    G-->>U: 审批卡 3
```

这段旅程里有五个代价：每条有副作用的命令都要单独打断用户；同一轮里的多个请求互相替换，只有最后一张卡有效；批准后命令在主机侧执行，**和子会话请求时的工作区与执行后端不一致**；子会话在请求审批时已经结束，批准后要整段重新委派；用户反复批准同类命令，系统也学不到。

## 2. 现状盘点（代码核实）

| 环节 | 现状 | 代码位置 | 问题 |
|---|---|---|---|
| 判决链 | 元字符 → 硬拒 → 敏感 → 白名单 → 内置只读 → reviewer（allow/deny/ask + 副作用后置升 ask）→ 审批卡 | [bash.ts](../../tools/bash.ts)、[exec-reviewer.ts](../../tools/exec-reviewer.ts#L14-L80) | reviewer 只看命令文本与固定环境描述，看不到用户请求、任务目标、工作区与 cwd；副作用清单是子串匹配（`"tee"` 会命中含 tee 的任意文本） |
| reviewer 缓存 | canonical 键 10 分钟 TTL | [exec-reviewer.ts](../../tools/exec-reviewer.ts#L101-L121) | 只缓存判决、不跨重启；ask 判决被用户批准后不会回流成经验 |
| 待批容器 | 每 chatKey **一个** pending，新请求直接替换旧请求 | [approval.ts](../../src/chat/approval.ts#L254-L370) | 同一轮或同一子会话发起的多个合理请求只能留一个，其他被 superseded；内存态，进程重启即丢 |
| 作用域 | once / session（30min，规范化匹配）/ always（approvals.json，规范化匹配）；脚本精确匹配 | [approval.ts](../../src/chat/approval.ts#L81-L85)、BRD-001 R4 | 只有「同一命令」粒度；无「本工作区内 `npm test *`」这类受约束模式；always 只能人工 `/approvals clear` 全清 |
| 编码命令审批执行 | `createCodingBashGate` 把编码命令送进共享 `approvalGate.request`；批准后由 serve 注入的 `execute`（`exec`、`cwd: stateDir`、超时 = 聊天轮超时）执行 | [assembly.ts](../../src/chat/assembly.ts#L158-L170)、[serve.ts](../../src/ops/serve.ts#L134-L153)、[coding-exec.ts](../../tools/coding-exec.ts#L119-L124) | **执行上下文漂移（按代码阅读，需测试确认）**：请求发生在工作区 + 编码后端（local/docker/bwrap）+ 最小 env，批准后却在 stateDir、宿主 shell、宿主 env 执行；编码超时 600s 的命令被 120s 截断 |
| 子会话生命周期 | 审批卡文本作为工具结果返回，子会话继续或结束；`pi_code_agent` 一轮跑完即 dispose | [coding-agent.ts](../../src/chat/coding-agent.ts#L49-L55) | 批准后无处可「继续」，只能靠主会话重新委派（文件即状态），上下文、已读文件、推理全部丢失 |
| 恢复 | 结局 note + `router.resume`（executed command/script/mount 与 expired）；会话已 dispose 不冷启动 | [router.ts](../../src/chat/router.ts#L160-L300)、BRD-009 | 恢复的是主会话，不是发起请求的子会话或工作单阶段；重启后 pending 与恢复意图全部丢失 |
| 卡片 | 文本卡 + 标记原因 + TTL 尾注；`/approve`、`/approve session`、`/approve always`、`/deny` | [approval.ts](../../src/chat/approval.ts#L197-L240) | 无风险等级、无影响预览（删多少文件、改哪些路径）、无可逆性说明；手机端输入长命令不便 |
| 超时 | 默认 5 分钟，到期 fail-closed 取消并唤醒告知 | [approval.ts](../../src/chat/approval.ts#L81-L83) | 用户暂离即任务作废；没有到期前提醒，也没有「稍后再批」 |
| 工作单 | 一次批准整单计划，阶段内命令照常逐条过门禁 | BRD-005 | 计划级批准只存在于 skill 工作单；临时任务没有「批准这个计划」的入口 |
| 可观测 | 判决审计日志、`/approvals list` | [approval.ts](../../src/chat/approval.ts#L454-L468) | 没有卡片数量、决策耗时、批准率、reviewer 判决与用户决策一致率等指标，无法评估「降噪」效果 |

## 3. 缺口分析

| 编号 | 缺口 | 后果 | 需求 |
|---|---|---|---|
| G1 | 批准后执行上下文与请求时不一致 | 正确性（cwd/后端/超时不对）与安全性（绕过 bwrap/docker 围栏、宿主 env 暴露）双重风险 | R1 |
| G2 | 请求审批即中断任务，批准后重新委派 | 编码长任务被切碎，重复读文件、重复请求审批，token 与时间浪费 | R2 |
| G3 | 单 pending 替换语义 | 一轮多请求只剩最后一个，用户批完还要等下一张卡 | R3 |
| G4 | 只有命令级批准，没有意图/计划级批准 | 用户被逐条打断，审批疲劳导致盲批 | R4 |
| G5 | reviewer 无上下文、副作用判断粗糙 | 误报（该放的升 ask）与漏报并存 | R5 |
| G6 | 卡片缺风险分级与影响预览 | 用户无法快速判断，只能凭命令文本猜 | R6 |
| G7 | 系统不从用户决策中学习 | 同类命令天天出卡 | R7 |
| G8 | 超时、重启导致审批与恢复丢失 | 任务静默作废，用户回来后不知所措 | R8 |
| G9 | 没有审批指标 | 无法证明优化效果，也无法发现盲批 | R9 |

## 4. 需求条目

### R1 执行上下文忠实（P0，治 G1）

**需求。** 每个 pending 记录**请求时的执行上下文快照**，批准后严格按快照执行：

- `executor` 归属：聊天白名单 bash / 编码命令 / 脚本 / 挂载 / 工作单，各自绑定自己的执行器，不再共用 serve 的单一 `execute`；
- 编码命令快照包含：工作区 root、cwd、执行后端（local/docker/bwrap/wsl）、沙箱挂载表版本、最小 env、超时预算（编码 600s）；
- 批准时校验快照仍然有效：工作区路径未变、挂载授权未过期、后端可用；任一失效则不执行，回执说明原因并允许重新发起；
- 执行仍走对应后端的门禁后执行段（例如 bwrap 视图、docker exec），**批准只改变「准入」，不改变「执行视图」**。

**验收。** 集成测试：编码子会话在 docker/bwrap 后端请求 `touch a.txt` → `/approve` → 文件出现在工作区而非 stateDir，且命令在容器/沙箱内执行；工作区被切换或删除后批准，回执提示上下文失效且不执行；编码命令超时预算为 600s。

### R2 审批不断点：同步等待与子会话挂起恢复（P0，治 G2）

**需求。** 为需要审批的工具调用提供「原地等待」模式，批准后在**原来的会话与工具调用里**继续：

1. **同步等待（in-turn wait）**：编码子会话与工作单阶段内，工具调用 `await` 用户决策（推卡后挂起，不返回「请等待」文本）；
   - 等待期间**暂停轮超时计时**（单独的等待预算，默认与审批 TTL 一致），`/stop` 可中止；
   - 批准后命令执行，结果作为该工具调用的真实返回值交给模型，模型在同一推理链里继续；
   - 拒绝/超时则返回明确的拒绝结果，模型可改方案，不需要主会话重新委派；
2. **主会话的行为**：主会话的 `pi_code_agent` 调用保持挂起，向用户推送「编码任务等待审批」进度；主会话在等待期间仍可响应用户的其他消息（排队语义沿用 router，审批命令本身由宿主直答不进队列）；
3. **挂起上限**：每进程同时挂起的子会话数受限（默认 1，Pi 内存约束），超过时回退到现有「回执 + 结局唤醒」异步模式并说明；
4. **聊天主会话**的单条白名单外命令继续使用 BRD-009 异步唤醒模式（短任务无需挂起整轮）；是否切换为同步等待由 D2 决定。

**验收。** e2e：编码子会话依次需要两条审批命令，用户先后批准，子会话在同一 inMemory 会话内完成任务，主会话只委派一次；等待期间轮超时不触发；`/stop` 中止挂起的子会话；超过挂起上限时回退异步模式并有说明。

### R3 多请求审批队列与批量决策（P0，治 G3）

**需求。**

1. 每 chatKey 支持**多个并存 pending**（默认上限 5），每个分配短编号（`#1`、`#2`…），不再默认替换；同一命令重复请求合并为一个；
2. 决策命令：`/approve`（无编号且只有一个待批时）、`/approve 2`、`/approve all`、`/deny 1`、`/deny all`；`/approve all` 只作用于本次列出的待批，且**不包含**高风险项（R6 中 `high` 级别需逐条批准）；
3. 同一子会话/同一轮次产生的多个请求合并为**一张汇总卡**（编号列表 + 各自风险等级），减少推送次数；
4. 替换语义只保留给「同一意图的新版本」（例如脚本修复后的新版本替换旧版本），并在卡上说明。

**验收。** 单测：一轮产生 3 个请求 → 一张汇总卡 → `/approve all` 执行 2 个低/中风险项、高风险项保留待批；超出上限时最旧请求按 expired 结算并唤醒告知；重复请求合并。

### R4 意图级 / 计划级批准（P1，治 G4）

**需求。** 把 BRD-005 的「批准计划」推广到临时任务：

1. 模型在开始多步任务前可调用 `propose_plan(goal, steps, expectedCommands, paths)`，宿主生成**计划卡**：目标、步骤、预计执行的命令模式、预计写入的路径范围、预算；
2. 用户批准后形成**任务信封（task envelope）**：在信封有效期（默认任务结束或 30 分钟，取先到者）内，命中「命令模式 + 路径范围」的命令自动放行，信封外的命令仍逐条审批；
3. 信封约束由宿主规范化匹配（复用 BRD-001 R4 的 canonical 匹配），不信任模型自述；敏感/硬拒、删除类、网络外发类命令永远不进入信封自动放行；
4. 信封在 `/status` 和每次自动放行的审计日志中可见，`/stop` 或 `/deny plan` 立即作废。

**验收。** 单测：批准计划（`npm test`、`npm run build`、写 `src/**`）后，信封内命令免卡执行、信封外的 `git push` 仍出卡、`rm -rf` 永远出卡或被拒；信封过期后恢复逐条审批。

### R5 上下文感知的 reviewer 与结构化副作用判定（P1，治 G5）

**需求。**

1. reviewer 输入增加：最近一条用户请求摘要、任务目标（委派 task / 计划卡 goal）、工作区与 cwd、执行后端与沙箱能力（gate-only 平台更保守）、该命令族的历史决策统计（R7）；
2. 副作用判定从子串匹配升级为**基于解析结果的判定**：按 argv/管道段解析出程序名、子命令、flag、重定向目标，再匹配副作用规则（例如 `tee` 只在作为程序名时算写、`>` 只在重定向目标不是 `/dev/null` 时算写）；
3. 输出从三值扩展为 `verdict + risk(low/medium/high) + reversible(bool) + affectedPaths[]`，供卡片展示（R6）与批量决策（R3）使用；
4. 用户在 ask 卡上的决策（批准/拒绝）回流为 reviewer 的少样本参考（只存规范化命令族与决策，不存输出），按 chatKey 隔离；
5. 缓存键加入上下文指纹（工作区 + 后端），避免跨工作区复用判决。

**验收。** 判定矩阵单测：`echo hello | tee /dev/null` 不升 ask、`cat a > b.txt` 升 ask、`steep`（含 tee 子串）不误判；fake reviewer 收到的提示包含用户请求与工作区；跨工作区不命中缓存。

### R6 风险分级卡片与影响预览（P1，治 G6）

**需求。**

1. 卡片头部显示风险等级（🟢 低 / 🟡 中 / 🔴 高）与可逆性；高风险项要求用完整命令 `/approve <编号>` 逐条确认，不接受 `/approve all`；
2. **影响预览（宿主只读计算，不执行目标命令）**：
   - 删除/移动类：展开 glob，列出将受影响的文件数与前 10 个路径；
   - 文件写入类（编码会话 write/edit 的批量变更、脚本将写入的路径）：给出 diff 摘要；
   - git 类：`git status --short` 与将推送的提交列表；
   - 包安装类：包名与版本、是否修改 lock 文件；
3. 可逆操作执行前**自动快照**（工作区内 `git stash create` 或复制到 `tmp/approval-undo/`，有界保留），执行后回执附 `/undo <编号>`（10 分钟内有效）；
4. 交互：若官方企微 SDK 支持模板卡片按钮回调（需验证），提供「批准 / 本会话 / 拒绝」按钮；否则保留文本命令并支持数字快捷回复（`1` = 批准本次、`2` = 本会话、`0` = 拒绝），仅在有且只有一个待批时生效；
5. gate-only 平台（BRD-013）卡片加一行「本机无沙箱兜底」。

**验收。** `rm -rf build/` 卡片显示文件数与样例路径；批准后 `/undo` 恢复；高风险项 `/approve all` 被跳过并提示；数字快捷回复在多待批时提示需带编号。

### R7 从决策中学习：规则建议与受约束的模式作用域（P1，治 G7）

**需求。**

1. 统计每个规范化命令族（程序 + 子命令 + flag 集）的批准/拒绝次数；同族在 7 天内被批准 ≥3 次且从未拒绝时，推送**规则建议**：「你已批准 `npm test` 5 次，是否在工作区 X 内永久放行？」，用户 `/approve rule` 确认才生效；
2. 新增**受约束模式作用域**：规则 = 命令模式（canonical + 有限通配，如 `npm run <script>`）+ 约束（限定工作区、限定路径前缀、限定执行后端），存入 config.json `approval.rules`；
3. 规则管理：`/approvals rules`（列表含命中次数、最近命中时间）、`/approvals revoke <id>`（逐条撤销，替代现在只能全清）；30 天未命中的规则提示复核；
4. 规则不能覆盖敏感/硬拒；删除类与网络外发类命令不生成规则建议；
5. 规则变化写入进化账本（`approval-rule-added/revoked`），可回滚。

**验收。** 单测：同族批准三次触发建议、用户确认后第四次免卡、换工作区仍出卡；`/approvals revoke` 精确撤销一条；删除类命令不产生建议。

### R8 超时、离线与重启韧性（P1，治 G8）

**需求。**

1. **到期提醒**：pending 到期前 1 分钟推送提醒（每个 pending 最多一次）；
2. **延期**：`/approve later [30m]` 把 pending 延期（上限 2 小时，最多延期 2 次），挂起的子会话（R2）按同一期限保持或在超过内存挂起上限时转为异步模式；
3. **持久化**：pending 与恢复意图（哪个会话、哪个子会话/工作单阶段、执行上下文快照）落盘 `<stateDir>/approvals-pending.json`（0600、有界）；进程重启后：
   - 未到期的命令/脚本/挂载 pending 恢复为待批（子会话已丢失的改为「批准后执行 + 主会话唤醒」异步模式）；
   - 无法恢复的标记为 `voided-by-restart`，并主动推送说明，不再出现静默丢失；
4. **会话已回收时的恢复**：BRD-009 D3 的「不冷启动」保持默认；对编码任务与工作单阶段增加例外开关 `approval.resumeColdStart`（默认关），开启后批准即重建会话继续。

**验收。** 到期前提醒推送一次；延期后在新期限内批准成功执行；重启后待批恢复且编号不变，`/approve` 正常执行；不可恢复项收到 voided 说明。

### R9 审批可观测与疲劳防护（P2，治 G9）

**需求。**

1. 指标（按天聚合，存 `<stateDir>/approval-stats.json`，有界）：出卡数、每张卡决策耗时、批准/拒绝/超时比例、reviewer 判决与用户决策一致率、只读免审与规则免审的命中数；`/approvals stats` 查看；
2. **盲批检测**：连续 5 次在推卡后 3 秒内批准，或 1 分钟内批准 ≥10 张卡，提示用户「审批节奏过快」并建议改用计划级批准（R4）或规则（R7）；
3. **出卡限流**：同一 chatKey 每分钟出卡上限（默认 6），超出时合并为汇总卡（R3）；
4. 每周可选推送一次审批周报（默认关）。

**验收。** fake 时钟下统计准确；盲批阈值触发提示；限流生效后合并推送。

## 5. 目标状态旅程

```mermaid
sequenceDiagram
    participant U as 管理员
    participant M as 主会话模型
    participant C as 编码子会话(挂起等待)
    participant G as ApprovalGate
    participant E as 原执行后端
    U->>M: 修复测试并提交
    M->>G: propose_plan（测试、构建、写 src/**、commit）
    G-->>U: 计划卡（风险中，路径范围，预算）
    U->>G: /approve
    M->>C: 委派任务（携带任务信封）
    C->>E: npm test / npm run build（信封内自动放行）
    C->>G: git commit（信封内）/ git push（信封外）
    G-->>U: 审批卡：git push（风险中，将推送 2 个提交）
    Note over C: 工具调用挂起，轮超时暂停
    U->>G: 1
    G->>E: 在工作区与原后端执行 git push
    E-->>C: 返回真实执行结果
    C-->>M: 任务完成：产物与验证结果
    M-->>U: 结论
```

## 6. 核心用例

| 用例 | 主流程与结果 | 追溯 |
|---|---|---|
| UC-001 编码任务一次批准、原地继续 | 计划卡批准 → 信封内命令免卡 → 信封外 `git push` 出卡，子会话挂起 → 批准后同一会话完成任务 | R1、R2、R4、R6 |
| UC-002 一轮多个请求 | 子会话同时需要 `npm install` 与 `git commit` → 一张汇总卡 → `/approve all` → 两条都在工作区执行 | R1、R3 |
| UC-003 删除前看影响并可撤销 | `rm -rf dist` 卡片显示 132 个文件 → 批准 → 执行前快照 → 发现删错 `/undo 1` 恢复 | R6 |
| UC-004 学会常用命令 | 用户第三次批准 `npm test` → 推送规则建议 → `/approve rule` → 此后该工作区内免卡 | R7 |
| UC-005 午休离开 | pending 到期前提醒 → 用户回复 `/approve later 1h` → 回来后批准，任务继续；期间服务重启，待批恢复不丢 | R8 |
| UC-006 防盲批 | 用户 1 分钟批准 12 张卡 → 系统提示节奏过快并建议改用计划级批准 | R9、R4 |

## 7. 低资源与安全约束

- **内存**：同步等待会让子会话常驻内存，默认同时最多挂起 1 个（Pi 4 2GB 档），超出回退异步；挂起期间不占模型调用。
- **磁盘**：pending 持久化、审批统计、撤销快照都有条数和字节上限，纳入 tmp-cleanup。
- **成本**：reviewer 增加上下文后 token 增长需有上限（用户请求摘要 ≤300 字符、历史统计 ≤5 条）；规则与信封命中后不调用 reviewer。
- **安全不变量**：元字符/硬拒/敏感先行判定不变；自动放行只来自三种用户明示来源——作用域批准、计划信封、确认过的规则；删除类与网络外发类不进入自动放行；所有自动放行写审计日志并可在 `/approvals` 中追溯。

## 8. 评审待决项（已定案，2026-12-03）

| 编号 | 问题 | 定案 |
|---|---|---|
| D1 | 执行上下文快照的范围 | **按建议**：编码命令按快照执行（ExecutionSnapshot：workspaceRoot/cwd/backend/timeoutMs，批准时经 resolveCodingBackend 重解析）；聊天白名单 bash 维持 stateDir。快照失效（工作区删除/切换）→ 批准后不执行并说明 |
| D2 | 同步等待是否扩展到聊天主会话 | **按建议**：仅编码子会话与工作单阶段（requestAndWait + waiter）；主会话短命令维持 BRD-009 异步唤醒。挂起上限默认 1（`approval.waitLimit`），超出回退异步卡。runTurn 超时计时在等待期间暂停（TimeoutPause） |
| D3 | 多 pending 的上限与 `/approve all` 语义 | **按建议**：上限 5（`approval.pendingMax`，溢出最旧按 expired 结算并唤醒）；`/approve all` 排除高风险与计划/工作单/脚本类；无编号 `/approve` 多待批时要求带编号；同命令重复请求合并刷新；替换语义仅保留脚本修订 |
| D4 | 计划信封的匹配粒度 | **按建议**：「命令族（exec+子命令，canonical）+ 路径前缀（realpath）+ 工作区」三元约束；无任意正则。信封 TTL 30min 或任务结束即失效；/stop 作废；删除类/网络外发类永不命中 |
| D5 | 规则建议阈值 | **按建议**：7 天内批准 ≥3 次且 0 次拒绝（`ApprovalRules.suggestMin`）；建议推送后 `/approve rule` 确认生效、`/deny` 忽略进 7 天冷却；规则存 config.json `approval.rules`，`/approvals rules` 列表、`/approvals revoke <id>` 撤销，变化写进化账本 |
| D6 | 企微卡片按钮 | **数字快捷回复先行**：单待批时 1=批准、2=会话作用域、0=拒绝；官方模板卡片回调能力待确认后再接按钮 |
| D7 | `/undo` 范围 | **按建议**：只覆盖工作区文件操作（删除/覆盖写类命令执行前快照原文件，`<stateDir>/tmp/approval-undo/`，10 分钟窗口、200 文件/20MB 单笔上限）；本次新建文件撤销时删除；系统级操作不承诺撤销，卡片按 reversible 标注 |

## 9. 分期（三阶段已一次性交付，2026-12-03）

| 阶段 | 范围 | 里程碑 | 状态 |
|---|---|---|---|
| Phase 1 | R1 执行上下文忠实、R3 多请求队列、R8 持久化与到期提醒 | 修正执行上下文漂移；一轮多请求不再互相替换；重启不丢待批 | ✅ |
| Phase 2 | R2 子会话挂起恢复、R6 风险分级与影响预览、R5 结构化副作用判定 | 编码任务批准后原地继续；卡片可判断、可撤销 | ✅ |
| Phase 3 | R4 计划信封、R7 规则学习、R9 指标与疲劳防护 | 出卡数与决策耗时有可度量的下降（目标：同类编码任务出卡数下降 50%，以 R9 指标为准） | ✅（指标基线自启用 `approval-stats.json` 起累计） |

## 10. 实现落点（2026-12-03）

- **R1**：`tools/coding-backend.ts` 增 `ExecutionSnapshot` + `snapshotInvalidReason`；`tools/pi-coding.ts` bash exec 构造快照透传；gate `executeCoding(command, snapshot)`（serve 用 resolveCodingBackend 在批准时重解析后端）；`validateSnapshot` 失效即拒执行。
- **R2**：gate `requestAndWait`（waiter deferred + TTL timer + abort 竞态守卫）；`src/agent/session.ts` `TimeoutPause`（runTurn 计时暂停/恢复）；`src/chat/coding-agent.ts` bashGate 包装等待审批时暂停超时并推送进度提示；挂起上限 `approval.waitLimit`（默认 1）超出回退异步卡。
- **R3**：gate 多 pending `Map<chatKey, Map<seq, PendingCommand>>`；`/approve [n] [session|always]`、`/approve all`（排除高风险与计划/工作单/脚本）、`/deny [n|all]`、数字快捷 1/2/0、同命令去重、汇总卡合并窗口（3s）、溢出淘汰唤醒；`/status` 增 Approvals 行。
- **R4**：`src/chat/approval-envelope.ts` 任务信封（族=canonical exec+子命令；路径前缀 realpath；工作区相等）；`createProposePlanTool`（assembly，宿主校验 delete/network 拒绝）→ plan 卡 → 批准注册信封；委派结束/`/stop` 作废；命中写审计日志与 envelopeHits。
- **R5**：`tools/risk.ts` `parseCommandSegments`（引号/子 shell 感知分段）+ 结构化副作用判定（tee 仅按程序名且目标非全 /dev/null；`>` 目标 ≠ /dev/null；sed -i；程序名精确匹配——`steep` 不误判）；env 追加清单保留子串 fallback。
- **R6**：`tools/risk.ts` `assessRisk`（🟢🟡🔴 + reversible + category）+ `impactPreview`（删除展开/git push 提交数/包名，宿主只读）；卡片带风险分级与影响段；`src/chat/approval-undo.ts` 撤销快照（删除/覆盖写类执行前复制原文件，/undo 恢复+删新建，10min TTL）。
- **R7**：`src/chat/approval-rules.ts`（config.json `approval.rules`；族匹配=exec+子命令+flag 集全等、位置参数不参与；工作区限定）+ gate 决策后 `maybeSuggestRule` 推建议卡（≥3/0-deny/7d 冷却）→ `/approve rule` 确认；进化账本 `approval-rule-added/revoked`。
- **R8**：到期前 1 分钟一次性提醒；`/approve later [30m]`（≤2 次、总窗 2h、等待器计时器同步重置）；`<stateDir>/approvals-pending.json`（0600、上限 20 条）+ `restorePersisted()`（恢复命令 pending；快照失效延迟到批准时 fail-closed 判定；task/plan 不持久化）。
- **R9**：`src/chat/approval-stats.ts`（per-day `<stateDir>/approval-stats.json` 30 天：出卡/决策/耗时 p50 p90/reviewer 一致率/免审命中；出卡限流 6/min→汇总卡；盲批检测：连续 5 次 <3s 或 1 分钟 ≥10 张 → 6h 冷却提示）；`/approvals stats`。
- **测试**：`test/tools/risk.test.ts`（6 例）、`test/chat/approval-brd014.test.ts`（信封/规则/统计/撤销 7 例）、`test/chat/approval-wait.test.ts`（等待/延期/提醒/持久化/快捷回复/限流 11 例）、`test/tools/coding-exec-wait.test.ts`（门禁链顺序与快照透传 5 例）+ 既有 approval.test.ts / e2e 门禁用例升级到 R1+R2 语义（等待模式 + 快照工作区执行 + 产物落工作区断言）。
