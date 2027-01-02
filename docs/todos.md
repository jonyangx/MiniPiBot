# MiniPiBot 待办与新需求规划

更新于 2027-01-02，依据 `develop` 工作区。勾选表示已有实现，未勾选项列出下一步和验收条件。

## 1.12.2 重构与验证

本版目标是降低每轮固定输入、减少重复读取和遍历。验收时用同一份配置和历史数据对照 1.12.1，核对工具顺序、权限、审批、结果和保留期。

| 优化点 | 验收条件 |
|---|---|
| Bash 输出指引 | 聊天与定时任务各保留一份摘要规则，独立 CLI 保留输出约束。 |
| 工具提示 | 精简工具名、路径、编码委派、评审、脚本及 Orca 指引，保留用户确认与失败处理要求。 |
| 会话装配 | 复用工具名列表，按审批通道直接构造对应的 Orca 工具，保持声明顺序。 |
| 工具发现 | 每次激活共享一次目录投影，执行时独立复核权限。 |
| 能力检查 | 每项就绪性检查只读取一次配置，状态与原因来自同一结果。 |
| 计划解析 | 读够有效条目即停止，派发族只归一一次，保留审批卡原始文本。 |
| 技能目录 | 一次读取版本库，区分私有归档和同名生效版。按名称筛选后再访问文件。 |
| 固化技能枚举 | 单次枚举共享授权数据，执行前重新核对文件与指纹。 |
| 脚本入口与指纹 | 单次遍历确定 Python 入口，保留 cli.py 优先级。整包超限立即停止。 |
| 技能反思 | 提案名称只拆词一次，保留同类提案去重规则。 |
| 任务报表 | 按会话和主体建立临时索引，合并统计遍历，保持报表逐字一致。 |
| 任务重试 | 按顺序匹配最近一次未被替代的定时执行，试跑与拒绝计数沿用原口径。 |
| 复盘候选 | 单次选出最新证据，保留同分顺序及已复核边界。共同检查项按首条记录原顺序输出。 |

### 本地对照

macOS arm64、Node 26.14.0、Pi SDK 1.11.0，使用同一份临时数据。管理员会话开启审批、Shell 任务和 codemode，18 个活动工具的名称、顺序及参数结构一致。系统提示由 6,958 降至 5,923 个字符。合并工具声明后，SDK 按字符数除以 4 估算的固定输入由 5,033 降至 4,562 token，减少 9.4%。此口径用于比较输入长度，实际用量以模型服务回执为准。

本机文件系统与 Node 单进程下交替运行两版，预热两轮后测七轮。每轮重复调用，表中为每次耗时的中位数和范围，单位 ms。对照输出一致，错误数为 0。

| 操作 | 每轮次数 | 1.12.1 | 1.12.2 |
|---|---:|---:|---:|
| 32 个技能的目录首页 | 15 | 13.312（7.757–14.149） | 0.964（0.805–1.432） |
| 32 个固化脚本的授权枚举 | 20 | 5.790（5.166–7.444） | 2.918（2.558–4.465） |
| 32 个会话各 24 条记录的任务报表 | 75 | 2.462（1.433–3.878） | 2.218（1.283–3.694） |
| 同一批记录的单名版本对照 | 75 | 1.054（1.027–1.112） | 1.064（1.041–1.089） |

任务统计两项的范围重叠，耗时差异尚无定论。单名版本对照保留按目标筛选，避免额外构建索引。发布验证包括两套类型检查、Lint、二进制构建和全量测试。

## P0 · 既有交付与验收

### 1. 审批协议与 Claude 授权

关联 [BRD-050](brd/050-approval-protocol-convergence.md) R1、R2。

- [x] 将 `/code` 的 Claude Bash 权限确认接入 ApprovalGate。前台、后台和终端共用授权语义，批准后由原引擎执行。业务澄清继续使用 `ask_user`。
- [x] 受管操作和脚本试跑支持显式编号及原 UUID。支持 `/deny 2 改用 --dry-run` 和单项待批时的 `0 <意见>`。Orca 行动卡支持 `/orca reply|allow|deny`。
- [x] **先补整链回归。** 用模拟 Claude SDK 通过实际 `/code` 入口触发白名单外命令和 `npm test 2>&1 | tail -n 20`。回复 `1` 只授权一次，宿主执行次数为零。回复 `0`、拒绝、超时、中止和无通道均拒绝。自由答复「可以先解释一下吗」不得授权。（`test/e2e-claude-approval-brd050.test.ts`，5 用例：授权主链/拒绝矩阵/无通道 fail-closed/fallback/自由答复）
- [x] 验证复合命令中任一段命中敏感目标或硬拒清单时直接拒绝。覆盖引号、重定向、子 shell、跨工作区信封、重复确认及并发审批。受管操作和试跑继续拒绝裸批准与批量批准。（`test/chat/approval-brd050.test.ts` + claude-sdk/canUseTool 矩阵 + 信封双隔离；顺带修复实发缺口——`hardDenyCandidates` 剥引号，`bash -c "mkfs.ext4 …"` 此前可落审批卡）
- [x] 用 Orca 实际 CLI 核对三种操作的参数、句柄和审计回执。覆盖跨会话、过期、重复回复、缺少 gate 或 prompt 标识、审计失败及重启后状态核对。（`test/ops/orca-bridge.test.ts` +9 用例，fake runner 口径全 argv/审计四事件/六场景；真机 CLI 联通属上机验证清单）

### 2. 收件箱与澄清

关联 [BRD-051](brd/051-hitl-task-collaboration.md) R1、R2。

- [x] 企微管理员单聊和本机终端接入 `/inbox`。汇总审批、澄清、Orca 等待和待审提案，`/tasks` 顶部显示阻塞数量。支持 `/clarify later [短ID] [30m]`。
- [x] **修复延期测试的时序问题。** 最近一次组合测试在首次延期时返回「未延期」。测试使用 100 ms 初始期限，先用可控时钟复现并核对持久化期限与等待定时器。验证原期限过后仍可答复，第三次延期或超过总计 2 小时被拒绝，到期提醒只发一次。（根因：真实时钟 100 ms 在负载下被同步 fs 路径越线、惰性 prune 误删；已改 `mock.timers` 冻结 Date+setTimeout 重写，持久化期限/定时器一致性/上限拒绝/提醒恰一次全钉）
- [x] 补企微装配测试。忙时查询应直答，群聊和普通用户被拒绝。核对多项待办排序、脱敏、空态、跨主体隔离及 `/tasks` 计数。Orca 仅展示当前事项具备必要标识的操作，等待解除后移除旧条目。（`test/e2e-inbox.test.ts` 装配层 5 用例 + `test/ops/inbox-status.test.ts` 纯函数层 6 用例；顺带修复实发缺口——`ApprovalGate.pendingActions` 先截断后脱敏，长路径 `/tmp/` 标记可被截掉致原文片段泄漏，已改先脱敏再截断）

### 3. 任务历史、查收与恢复

关联 [BRD-049](brd/049-unified-task-lifecycle-monitoring.md) 和拟议 BRD-053。

- [x] 接入 `/tasks recent|failed|missed [页]` 和 `/tasks show <任务ID>`。保存按会话隔离的脱敏摘要和投递状态，启动时补录历史并恢复在途索引。
- [x] 启动时区分可续跑的完整编码记录、结果未知的外部引擎与后台作业、仍有审批的 Shell 步骤和未确认的工作流投递。恢复过程禁止自动重放外部副作用。
- [x] 联合验证「运行中退出 → 重启 → 查询 → 人工核对或续跑」和「终态落盘 → 推送失败 → 主动查收」。覆盖历史分页、记录损坏、跨目录恢复、重复终态、关闭推送及撤权。（`test/ops/task-history-recovery.test.ts` 8 用例：四形态并存一次重启恢复、禁止自动重放、无 --confirm 受阻→核对后 finish、推送失败三入口查收、六边界）
- [ ] 在 Pi 上复测大量历史记录下的 `/tasks`。分别记录启动扫描和日常查询的文件读取次数、耗时及事件循环延迟。原模拟样本为编码和 Shell 各 1,000 条历史、零在途，优化前单次查询读取 2,000 个文件。

### 4. 健康监控与备份恢复

操作见 [运维指南](ops/README.md)。关联拟议 BRD-052、054。

- [x] `/health` 复用现有巡检，按小时聚合最近 168 小时采样。支持内存、事件循环、磁盘、通道与在途任务查看。
- [x] `backup create|list|verify|restore` 支持停服备份、完整性校验、恢复预演及新目录恢复。会话和加密模型凭据按需选择。
- [ ] 在独立介质上完成一次恢复演练。用新状态目录启动，核对配置、配对、记忆、Skill、定时任务、订阅及任务历史。检查缺失凭据、错误口令、损坏归档和目标冲突。
- [ ] 按 [上机验证指南](../deploy/onboard-verify.md) 记录 Pi 4 的 SDK 导入、10 轮会话、并发任务和峰值 RSS。分阶段跑 24 小时、7 天、30 天，记录设备档位、采样次数、波动范围、限制因素和错误计数。

### 5. 变化订阅

操作见 [变化订阅](../README.md#变化订阅)。关联拟议 BRD-056。

- [x] `/watch` 支持公开网页或 RSS 正文变化、连续两次检查失败与恢复、纯数字阈值越界与回落。首个成功样本建立基线，检查无需调用模型。
- [ ] 验证真实企微推送、断网恢复、服务重启、暂停与撤权。确认同一变化只提醒一次，失败标记可查，长页面的比较范围在帮助中明确。

## 本轮发现的实现缺口（2026-12-26 回归验证产出，待拍板；只报未修）

1. **full coding 完成不翻新历史行**：恢复期「进程中断」行在人工核对并 `finish(completed)` 后仍留旧文案（serve.ts onFinish 仅 failed 分支记录历史）——历史与现场不一致，查询侧无法区分「已核对完成」。
2. **Orca pendingAsks 行消失型指针不清理**：桥轮询只按 `handledIds` 过滤（orca-bridge.ts:821-825），Orca 侧行直接消失（归档/超 `--limit 200` 切片）时指针永久残留，`/inbox` 恒列无法答复的僵尸项（不会误执行，安全无虞）。
3. **`bash -c` 包装不算结构性子 shell**：`parseCommandSegments` 仅对 `$(` `/`(``/反引号标 `hasSubshell`（risk.ts:127），`bash -c "…"` 是普通 argv exec——与 coding-exec 全文扫描层同族边界；若期望包装器预拒需单独立项（引号硬拒词逃逸已在本轮修复）。
4. **settled 审计 fail-open 无注入点**：orca-bridge 内 `new ToolAuditStore({stateDir})` 无注入参数，settled-only 失败无法与前三事件解耦制造——回归只盖 fail-closed 侧，属测试口径记录。
5. **缺标识拒绝零审计留痕**：orca respond「缺少对应操作所需的标识」检查早于审计写入——被拒操作在审计文件无痕迹；若运维需「尝试过但被拒」记录，是口径选择非缺陷。

## P1 · /code 专项优化

按下列顺序推进。每项覆盖前台和 `--bg`，涉及工具注入时增加装配级工具可见性与系统提示断言。

- [x] 外部引擎完成回执和任务记录标记「宿主未验证」。完整记录的 `/code status` 提供续跑入口，外部引擎轻量记录提示检查点限制。
- [x] **显式交互模式。** 支持 `/code --clarify <任务>` 和 `/code --engine pi --clarify <任务>`。仅显式启用时注入 `ask_user`，同步等待期间暂停轮超时，答复后在同一子会话继续。默认、只读评审和非交互委派保持原工具集。另行确认 Pi 的 `--spec` 是否包含文档确认流程。→ 确认（2026-12-26）：`--spec` 仅 claude 引擎支持，且已含文档确认流程（需求澄清 → BRD 文档落盘 → BRD 确认卡，未确认不进设计/编码，e2e 断言钉死）；pi 引擎无 --spec（委派提示 = 任务原文），交互经 `--clarify` 显式开启。实现附带修复：澄清卡/列表「背景」行因 `taskContext`→`context` 字段名错位恒不渲染（claude/pi 两路径同中招，e2e 先红后修，单点 `toCardInfo`）。
- [x] **验收与交付。** 分别展示引擎执行、宿主验证和独立评审结果。验证失败或暂停时后台推送明确说明原因。外部引擎接入宿主验证前先确认验证范围和工作区基线。→ pi 交付报告已三段分别展示（变更摘要·模型自述 /【交付验收】宿主逐检查 / `---` 独立评审 review.afterCoding）。后台推送头行按验收语义细分（`piDeliveryVerdict` 单点：验证失败/阻塞/范围篡改暂停不再冒充「后台任务完成」，头行直给原因，报告正文恒附）。外部引擎接宿主验证 = 回执尾部确认卡（`externalVerifyOffer`：建议范围+基线 HEAD，无检查集不出卡）+ `/code verify [任务id] [--confirm]`（执行前声明范围、检查集 digest 或基线漂移 fail-closed 需 --confirm、命令过审批门禁、验收结论入档 record.acceptance 对 /code status 可见）。
- [x] **任务定位。** 增加 `/code list` 或复用 `/tasks recent` 的编码筛选。按任务号查看阶段、最近动作、待批编号、验证结果及下一条可执行命令。忙时查询历史任务也应绕过工作区锁。→ 实现（2026-12-26）：新增 `/code list`（本会话任务清单，纯 store 读取不触工作区磁盘——忙时即时可查；行 = id + 状态·引擎徽章 + 标签 + 验证列 + 下一步 + 数据截至；验证列以宿主验收 acceptance 为唯一口径，verification 自由文本不构成判定）；`nextCodingCommand` 单点做状态→收尾/续跑命令映射（completed 未验证 → /code verify、已验证 → /code diff、full 暂停/失败 → /code resume [--confirm]、lite 暂停/失败 → 重新发起、running → status/cancel），/code list 与 /code status 共用；/code status 增「最近动作」（full 最后一步描述+判定）与「待批审批（本会话）：#n…」行（审批不绑定任务，chat 级现场提示，与 approval 装配同视野 operator/admin 分门）；历史任务（终态）status/diff 绕过工作区锁（在途记录保持锁内对账）。e2e：占住锁断言 list/status/diff 忙时可答。
- [x] **中途纠偏。** 按 BRD-051 R3 实现 `/steer`，在工具返回和定向修复边界消费一次。按任务隔离，结束、取消和清空时移除残留指令。→ 实现（2026-12-26，检查点 A+B 本期；C 工作单/D shell_task 沿 BRD 后续）：新增 `src/chat/steer-buffer.ts`（纯内存有界 Map：每 chatKey FIFO ≤3 条、单条 ≤500 字、redactText+scrubTaskText 后入槽；不落盘重启即空）。serve-inbound stage-0 `/steer` 宿主直答（仅单聊管理员；空闲态拒入槽防残留；在途全为外部引擎时诚实回执「不支持轮内注入，可 /stop 重派或 orca_exec 邮件追补」）。检查点 A = 编码子会话工具包装层（customTools 包装缝，工具结果文本尾部追加【宿主通知 · 用户中途转向要求】，一次消费即出队）；检查点 B = 定向修复轮 prompt 头部注入（首轮委派提示恒不掺杂）。清理联动：/stop drain 该会话、/clear clearAll、编码交付结算 drain 残余并在交付文本披露「未消费的转向指令已随任务结束移除」。e2e：检查点 A 首次工具调用携带/第二次零注入 + 缺省无转向面对照；检查点 B 修复提示携带/首轮不掺杂 + 结算 pending=0 与披露文案。
- [x] **续跑与回退。** 对账 HEAD、文件摘要、验证配置和未确认副作用。漂移时列出冲突与确认范围。轻量记录提供现场核对指引，禁止直接套用 Pi 检查点。→ 实现（2026-12-26，大部为既有 BRD-025 R3/R5 能力核账 + 三处增强）：对账链已齐（权限→工作区身份 realpath→基线漂移 git HEAD→未确认副作用 unverifiedRuntime→恢复面 sha 三态，逐项可读原因，--confirm 放行）。增强①：冲突受阻列漂移文件明细（≤5 个带状态标签）+ 确认范围（/code diff 逐文件核对 → rollback/cancel），不再只给计数。增强②：验证配置对账——记录绑定验收命令集 setDigest ≠ 当前解析（config/已批准方案）时 fail-closed 阻断并列出当前确认范围（来源+条数+命令 ≤4），--confirm 放行且一次确认贯通交付链同源 digest 守卫（修复需连续两次 --confirm 才能续跑的旧循环）。增强③：lite 记录续跑拒绝与下一步均给现场核对指引（git status + git diff --stat vs 基线短 SHA），明示「不套用 Pi 检查点」+ 重新发起。模型工具 coding_resume 不能代批验证范围确认（approveValidatorChange 仅宿主入口）。e2e/单测：digest 漂移阻断+范围列表+一次确认续跑、冲突明细文件名、lite 指引三断言。
- [x] **审批减负。** 按 BRD-050 R3、R4 增加脚本风险与修订差异、任务绑定信封。确认续期上限与命中次数，终态和 `/stop` 即刻撤销。→ 实现（2026-12-26）：**R3 脚本风险与修订差异**——脚本审批卡接入风险预览（`assessScriptRisk` 单点：逐行静态聚合最高档 + 删除/移动行影响预览含 trash 可恢复性标注 + `$var`/`${}`/`$()`/反引号动态路径诚实标注「静态预览不完整」，fail-closed 不虚报低风险；低风险卡零新增文案现状逐字节；非本地后端不逐行展开）；superseded 修订增量——同 chatKey 新脚本替换未结算旧脚本时占比 ≤50% 且 ≤20 行内联 -/+ 行级 diff、否则给变更行数（完整脚本恒保留；diff 原语抽出 `src/chat/line-diff.ts` 与 skill-evolution 共用同一 LCS）。**R4 任务绑定信封**——`ApprovalEnvelopes` 探针绑定会话在途编码任务（serve late-bound holder，`tracker.listByChat(chatKey).length > 0`；不绑死 taskId 防工作单跨阶段轮换杀信封）。**判定序：探针先于过期**——任务活跃 = 信封随任务活着（静默 >TTL 不丢信封，命中结算顺延 30min）；绝对总寿命 4h + 命中上限 50 次双护栏（D5 拍板常量先行不进 config.json），达上限即焚回退逐条审批（describe 10min 窗口展示说明）；命中时任务不活跃 → 即焚（终态自愈 fail-closed：end() 异常路径未达/计划批准迟到都在下次命中回收）；终态入口 = 委派 finally tracker.end 先行 envelopes.end（bg 路径反序修正）；`/stop` 即刻撤销沿用 void/voidAll；orca 信封同命中上限；未注入探针（终端/单测）现状不变。单测 7 例（续期/封顶/自愈焚毁/上限/orca 护栏/无探针现状/卡面与 diff 两形态）。
- [x] **工作单与看板。** 按 BRD-051 R4 支持人工检查点、`/todo` 直答和任务终态联动。成功转待验收，失败转阻塞，重复事件只结算一次。→ 实现（2026-12-26）：**①动态检查点工作单（Plan-to-WorkOrder）**——`TaskWorkOrders.startPlanRequest`（≤10 阶段、每阶段可声明 humanCheckpoint、fail-closed 校验）+ `propose_plan` 扩展 `mode:"workorder"`/`humanCheckpoints`（required 放宽为 goal+steps，workOrders 未注入诚实回执不可用；plan 模式 execute 侧仍校验 expectedCommands 非空兜底）→ 整单审批卡 kind="task"（D4 拍板保留；卡头来源=动态计划+🔁 检查点标记+提示块）→ 批准走既有 executeTask→start 编排。orchestrate 检查点阶段完成即 paused：推 `checkpointReport`（阶段结论+verifySummary+git diff --stat 工作区变更统计+resume 指引）替代常规 phaseReport/phaseNotice，模型侧同收检查点通知（不假设后续阶段会执行）；**末阶段检查点同样暂停**（结算前确认，resume 即结算不重跑——初版 `currentPhase<phases.length` 条件短路了末阶段，e2e 先红修复）；checkpointReport 已推则 finally 跳过重复 finalReport（模型 finalNotice 照发）；`WorkOrderRecord.source:{kind:"plan",goal}`/`{kind:"skill",name}` + skill 改 optional + `sourceLabel` 渲染单点（旧记录回退）；`/task resume` 断点续跑既有语义直接复用（重启从 tasks/ 盘上记录恢复）。**②`/todo` 宿主直答 + linkedExec 终态联动**——`PanelTask.linkedExec:{domain:"coding"|"shell"|"orca",refId,settledAt?,settledOutcome?}`（task_panel `create linkedDomain/linkedRefId` + `link_exec` op 登记）；serve-inbound stage-0 `/todo`（/trash 同款门禁三态：仅单聊管理员 env∪pairings；ownerScope 与模型侧同构 scopeRef——同一文件同一状态机）；`settleLinkedExecTasks` 宿主特权直读 panel 文件：成功→review、失败→blocked+blockReason（todo/blocked/review 非法直达先前置 in_progress——宿主事实优先）；**重复事件只结算一次 = settledAt 先查后写**（timeline ≤20 splice 不可作标记）；终态卡跳过；持久化失败=结算不生效 fail-closed（返回 0 下轮重结算）。结算接线三显式终态站点（不走 TaskNotify.history 钩子——job onStarted「执行中」非终态会误结算）：coding=codingRecords onTerminal / shell=shellTaskStore.onTerminal（outcome 存在时）/ orca=orcaBridge onSettled。`/tasks` 总览底部 `panelBoardSummary` 摘要行（活跃计数+24h 内到期；空看板 undefined 零噪音）。e2e 装配级断言：propose_plan workorder 出卡→/approve→检查点 paused→resume 完成（真实 ApprovalGate+TaskWorkOrders）；/todo 门禁三态+与模型侧同看板+联动 review→销项；单测：末阶段/中间阶段检查点、重启恢复、防重放/fail-closed/前置流转、panelBoardSummary、parseTodoCommand（**非 /todo 文本回 undefined 放行——初版 help 形态 truthy 截胡全部普通消息，e2e 先红修复**）。

## 新需求规划

下表编号为建议编号。已有首版的项目继续按上方验收清单推进。正式立项时再补 BRD、范围和验收用例。

| 建议编号 | 优先级 | 需求与首期验收 |
|---|---|---|
| 052 | P0 | 长期运行健康管理。已有首版，补模型失败率、重连次数、任务成功率与资源趋势告警。 |
| 053 | P0 | 统一任务历史与可靠投递。已有首版，补跨域结果定位、投递对账和中断原因查询。 |
| 054 | P0 | 状态备份与灾难恢复。已有首版，补跨版本兼容检查、独立介质恢复演练与恢复报告。 |
| 055 | P1 | 模型用量与预算。提供 `/cost today` 和月度汇总，区分主模型、回退、子代理及自主任务。缺价标未知，超预算先提醒。 |
| 056 | P1 | 变化订阅。已有首版，增加稳定版本发布、RSS 新条目和结构化字段变化。按事件去重，静默样本零模型调用。 |
| 057 | P1 | 个人每日简报。聚合收件箱、昨日结果、今日任务、健康告警和订阅。与 BRD-051 R5 静默窗及 BRD-036 合并，空内容静默。 |
| 058 | P1 | 项目长期档案。以工作区和主体隔离，提供 `/project status`、决策、风险和下一步。记录来源、提交及验证时间，基线变更后标记待核实。 |
| 059 | P1 | 学习效果评估。用 `/reflect effectiveness` 查看经验复用、同类错误复发、Skill 采用前后表现及样本量。证据不足时保留未知。 |
| 060 | P1 | 升级预检。`/update check` 在切换版本前检查本地提交、镜像缺包、运行时兼容、磁盘、产物和回滚条件。预检不修改安装。 |
| 061 | P2 | 弱网和断网降级。保留本机状态、查询和管理能力，明确外部依赖不可用状态，恢复后核对未送达事项。 |

## 发布前检查

- [ ] 统一运行 `npm run build`、`npm run build:strict`、`npm run lint` 和 `npm test`。当前本地缺少 ESLint 可执行文件，需补齐开发依赖后验证。各模块的独立测试结果不能替代合并后的全量回归。
- [ ] 更新 README、AGENTS.md 和 BRD 索引，核对现行命令、权限、保留期、配置和恢复行为。将旧的 UUID 限制与全量扫描描述同步到实际实现。
- [ ] 完成真机验证后再确定资源预算和发布版本。建议先交付审批修复与任务查询优化，再推进协作、长期运行和主动服务。
