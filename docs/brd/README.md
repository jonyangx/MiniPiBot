# BRD 需求索引（docs/brd）

本目录是**历史决策档案**：每份 BRD 记录一项需求的背景、决策点与验收口径。现行行为契约与硬约束的单一来源是仓库根 [AGENTS.md](../../AGENTS.md)——其只写现行契约，历史决策与修复过程看 git log 与本目录。

状态口径（2026-12-18 重建索引核对）：

| 状态 | 含义 |
|---|---|
| 已实现 | 需求已落地合并 develop；残余未竟项在文件头状态行注明 |
| 部分/阶段实现 | 分期落地，未完成期次在状态行注明 |
| 草案存档 | 已立项存档但未排期/未实现（如用户裁定暂不做） |

「澄清整理」的修订原则：只更新状态行、增补「后续变更」注记，**不重写正文**——正文是当期决策的原始记录。后继 BRD 推翻前序决策时（如 BRD-013 移除 docker、macOS 降级 gate-only），前序正文不动，头部注记指路即可。

## 索引

| 编号 | 主题 | 状态 | 备注 |
|---|---|---|---|
| [001](001-refactor-approve.md) | 审批流程重构（消除「要求审批→/approve→没有待批准」循环） | 已实现 2026-12-01 | R1–R6；BRD-014 在其上叠加 |
| [002](002-pi-install-local-packages.md) | `minipibot pi install` 本地扩包 | 已实现 2026-12-01 | — |
| [003](003-coding-task-routing.md) | 编码任务识别与路由（pi_code_agent 委派 + 执行后端抽象） | 已实现 2026-12-01 | 后续变更：docker 后端移除（→013） |
| [004](004-coding-sandbox-mounts.md) | 编码沙箱外部目录授权（bwrap 挂载模型） | 已实现 2026-12-01 | 后续变更：四层挂载、macOS 降级 gate-only（→013） |
| [005](005-task-work-order.md) | 长任务工作单（宿主编排、一次审批、阶段汇报） | 已实现 2026-12-02 | — |
| [006](006-runtime-experience-optimizations.md) | 运行期体验优化（审批降噪/热发现/落盘/配置收敛） | 已实现 2026-12-03 | run-state 拆出→010；配置收敛拆出→007 存档 |
| [007](007-config-consolidation.md) | 配置文件全量收敛（五个 setup 专属文件并入 config.json） | 草案存档 | 用户裁定暂不实现（2026-12-02）；决策点 D1–D4 待定夺（§4） |
| [008](008-tools-module.md) | 工具模块能力对齐 Hermes（受管工具体系） | 已实现 | 三批次 A/B/C 合并 develop；配套签收清单：[008-tools-module-inventory](008-tools-module-inventory.md)；批次 C 真实后端签收与 Pi 4 实测待补 |
| [009](009-approval-event-resume.md) | 宿主事件→模型唤醒闭环（审批结局主动续跑） | 已实现 2026-12 | — |
| [010](010-run-state-deconsolidation.md) | run-state.json 退出 config.json | 已实现 2026-12-04 | 对 006 R6 的范围修正 |
| [011](011-layered-memory.md) | 分层记忆与用户管理 | 已实现 2026-12 | 历史检索/记忆候选默认关；写路径宿主独占 |
| [012](012-reflection-self-repair.md) | 反思驱动的自我修复闭环 | 已实现 2026-12-03 | 未在 Pi 实测（boot-guard 需部署时配置） |
| [013](013-cross-platform-support.md) | 跨平台支持（Linux/macOS/Windows） | 已实现（未竟项待环境） | 用户定则：不用 docker、macOS gate-only；Landlock 评估已交付缓议（[docs/system/landlock-evaluation.md](../system/landlock-evaluation.md)）；未竟：发布产物与签名、三平台实机验收 |
| [014](014-smart-approve.md) | Smart Approve（审批全链路优化） | 已实现 2026-12-03 | R1–R9 全部落地 |
| [015](015-gateway-module.md) | Gateway 对外服务网关（A2A + MCP） | 已实现 Phase 1+2 | R7.1 已实现；R7.2 插槽仅类型预留；R7.3+ 后继再议 |
| [016](016-cli-module.md) | CLI 模块化与命令体系 | 已实现 2026-12-03 | — |
| [017](017-session-index-retention.md) | 会话派生索引与保留期 | 已实现 2026-12-08 | — |
| [018](018-tmp-cleanup.md) | `<stateDir>/tmp` 定期自动清理 | 已实现 | 缓议 F1–F4 已于 2026-12-08 转正实现 |
| [019](019-ui-symbols.md) | 聊天视觉语言统一（符号词典） | 已实现 2026-12-08 | — |
| [020](020-model-failover.md) | 模型故障转移（fallback + 会话黏贴） | 已实现 2026-12-08 | 本文档为 2026-12-10 补录（原文档未落盘） |
| [021](021-mcp-2026-07-28-forward-compat.md) | MCP 前向兼容（2026-07-28 协议准备） | Phase 1 已实现 | Phase 2 待上游 SDK 发行 |
| [022](022-claude-agent-sdk.md) | Claude 接入从 CLI 迁移官方 Agent SDK | 已实现 2026-12-09 | Pi 上机项见文内待办 |
| [023](023-coding-verification.md) | 编码执行与验证闭环 | 已实施 | 验证回执供 026 集成（fail-open，未启用时评审明示「未验证」） |
| [024](024-project-understanding.md) | 项目理解与代码检索 | 部分/阶段实现 | 首期工具已实现；Pi 4 资源评估待实测 |
| [025](025-coding-task-persistence.md) | 编码任务持久化 | 已实现 2026-12-13 | `/code` 任务子命令、续跑核账、multi_patch/checkpoint |
| [026](026-code-review.md) | 独立代码评审 | 已实现 2026-12-13 | 可选 `models.review` 角色；`review.afterCoding` 缺省关 |
| [027](027-coding-experience.md) | 编码经验学习 | 已实现 2026-12-13 | 默认关（`codingExperience.enabled`）；锚漂移二分见 031 |
| [028](028-shell-task-verification.md) | Shell 运维任务执行与验收 | 已实现 | R1–R7；R8 任务面板接入 P1 延后 |
| [029](029-task-reflection.md) | 任务复盘与建议分流 | 已实现 | 证据记录恒开，自动提案默认关 |
| [030](030-skill-evaluation.md) | Skill 试跑与效果评估 | 已实现 | R1–R8；达成率口径（§4）与回退建议车道落地 |
| [031](031-review-evidence-standard.md) | 评审与经验证据标准（借鉴 pstack） | 已完成 2026-12-13 | 发现证据分级 / reviewer 判决标注 / 经验锚漂移二分 / 实测七问清单 |
| [032](032-windows-compatibility.md) | Windows 环境兼容补齐（业务代码 + 运维/开发脚本） | 已实现 2026-12-15 | Windows CI 矩阵与真机实测待跑；win32 shell 方言 = cmd.exe 优先 |
| [034](034-claude-engine-interactive-clarify.md) | `/code claude` 需求分析与交互澄清（BRD 产出 + 卡片式问题 + 同步等待） | 已实现 | R1–R7；交互缝 = SDK in-process MCP `ask_user`；一并补全 clarify 答复入站断链（G3） |
| [035](035-engineering-discipline-charter.md) | 工程纪律宪法与验证证据契约（借鉴 pstack 第二批） | 已实现 2026-12-18 | R1–R8：子代理宪法/编码纪律注入（worker-charter 单点）、评审 Dropped+三值终态、门禁自改写永不自动放行、反捷径披露、failingBefore 回执；第二梯队 9 条挂靠现有 BRD 修订（§7） |
| [036](036-reflect-notify.md) | 反思 digest 生成后主动通知运营者 | 草案（P1） | 方案倾向 A（timer 直推，与守护进程解耦）；§6 六问待运营者答复后实施 |
| [037](037-orca-bridge.md) | Orca 编排集成修复（编排桥推送澄清卡/通知 + headless 调用修复） | 已实现 2026-12-20 | 桥默认关（`orca.bridgeEnabled`）；实测记录见 §4；skill「Headless 调用要点」随附 |
| [038](038-orca-task-watch.md) | Orca 任务分任务跟踪监控（提交 → 跟进 → 终态即停） | 已实现 2026-12-21 | P0 跟踪通道 + P1 静默期有界化（无新配置键，随桥启用） |
| [039](039-code-vs-orca-routing.md) | `/code` 与 Orca 编排编码任务区分与路由优化 | 已实现 2026-12-21 | P0+P1（R1–R6）全量落地：英文紧凑徽章 `[local:*]`/`[orca]`、三分流规则（claude 推荐+2选1）、`/orca` 只读命令（保留全部 orca skill）、无参 `/code status` 聚合、锁忙分流与双 Claude 差异自检 |
| [040](040-code-task-tracking.md) | `/code` 编码任务执行进度跟踪与监控优化 | 已实现 2026-12-21 | P0+P1（R1–R8）全量落地：`ActiveCodingTracker`、只读旁路防队列自锁、企微 8min 流防过期切 `pushMarkdown`、节流+计数+三阶段打点、外部引擎 `lite` 记录、按需 Watcher 与 `--bg` 后台模式 |
| [041](041-orca-clarification-delivery.md) | Orca 澄清卡内容完整化与企微可靠送达（根因修复） | 已实现 2026-12-21 | P0+P1（R1–R7）全量落地：payload 全量提取、码点安全 3500B 分片、毒丸隔离与续传去重、任务级 `originChatKey` 隔离、基线提醒、按需 `gate-list`/`request-show`/`worker-read` 补拉、三态诊断与 `router.note` 回注 |
| [042](042-approval-pipeline-friction.md) | 授权-执行管线第一性优化（审批摩擦治理与固化通道完整性） | 已实现（1.1.0 P0 基线 + 1.1.1 R1/R2/R4/R5/R6） | 整包指纹钉/判据披露/包装改道/断头路守卫（1.1.0）；env 声明契约/固化正文敏感精确化/复批升格建议/devDeps 保留开关/摩擦信号回流（1.1.1，D1/D2 拍板按推荐取向）；R3 三账本统一留独立立项 |
| [043](043-orca-battle-retrospective.md) | Orca 实战复盘改进（韧性自愈 / 派发效率 / 审批体验 / 状态一致性 / 反思闭环） | 已实现 2026-12-24 | R1–R9 全量：CLI 多路径回退+doctor orca 组、/orca cleanup 复合宏、--agent 预校验、轻量预评估（缺省关）、只读脚本自动放行（缺省关）、orca 派发信封、读时对账+自适应加频+时效标注、状态先查纪律+终态回注、digest 会话素材源；D0–D9 按推荐/保守默认 |
| [044](044-orca-session-roundtrip-reduction.md) | Orca 日常会话链路压缩（只读免审扩容 / 全景状态 / 派发预检 / 有界等待 / 任务规格模板） | 已实现 2026-12-24 | A1–A3、B1–B4、C1–C2 全量：只读白名单扩容（worktree/repo/project/tab 首批）、桥句柄三态+预计 N 秒指引、回执溢出落盘接线、cli.py status 全景子命令（orca-status sibling）、出卡前命令存在性预检、worker-start 重复派发检测、有界等待模板（≤96s+心跳）、派发 spec 约定（网络预检/CRLF 判别）；D0–D9 按推荐/保守默认 |
| [045](045-reversible-delete-trash.md) | 删除类操作可逆化（宿主 trash 机制与删除降级） | 已实现 2026-12-24 | R1–R7 全量（ease 三阶段交付，Checkpoint 1/2/3 全 PASS）：trash 原语单点 `src/infra/trash.ts` + STRUCTURAL_ROOTS trash 容器 + 有界边界（realpath 四态，敏感/系统路径永不 trash 化）+ 审批拦截缝（入桶失败=删除失败）+ 卡面可恢复标注 + `/undo`→trash 持久窗移交 + `/trash` 宿主直答与 CLI + `delete.trash.*` 默认关配置（off=现状逐字节一致）；实现契约见 AGENTS.md「命令审批·删除可逆化」；方向 2（worker 声明式删除清单）留待另立项 |
| [046](046-p0-code-review-fixes.md) | code-review P0 修复批（六条缺陷级发现收敛） | 已实现（2026-12-24，merge 329faef） | F37 审批族键完整位置序列 / F38 fallback 审批结局对账 / F22 先输出再退出 / F1 脚本模板兜底+set -eu+sed 转义 / F12 fetch 30s 超时 / F15 强杀前 PID 身份守卫；行为恒收紧、审批安全边界零放宽；TDD 六条回归全绿 |
| [047](047-p1-robustness-fixes.md) | code-review P1 修复批（健壮性/性能×18 + 安全收紧×5） | 已实现（2026-12-24，merge dc88b5a） | 四组代理 TDD 42 commits 全成对：tools/ 安全收紧（F23 shlex/F24 收口/F25 fail-open 删除/F26 锚点/F27 tar 限额）+ src/ 健壮性（F39 前缀校验/F40 补发/F41 降级/F42 告警/F13 100MiB/F14 cappedCapture）+ scripts/ 守卫（F2 宽松提取/F3 22.19/F4 脏树/F5 shim 守卫/F6 白名单按写端定谳）+ 性能（F28 环形缓冲/F29 扫描缓存）+ 范围外 bash 3.2 多字节崩溃全类修复×4 文件；1840 tests/0 fail 编排者独立复跑 |
| [048](048-p2-structure-batch.md) | code-review P2 结构批（可读性/结构×19 + lint 基建） | 已实现（2026-12-24，第一批 merge f170778 + 第二批 feature/048-s2） | 第一批 27 commits（行为微修 11 + 结构重构 2，详见第一批行记忆）；第二批 17 commits：F34 结构化 jobId/F18 旧 interval 清理/F7 聚合脱敏/F8 restart 归位/F9 stale 锁清理/F10 forward-signals.mjs 单一逻辑源 + eslint 10 窄基线引入（.ts 暂不在面，tsgo 兼容解除条件入 config）+ noUncheckedIndexedAccess 普查 530/92 决策不开渐进序列入库 + F11 systemd 评估保持现状待裁定；1871 tests/0 fail 归并态编排者复跑 |
| [049](049-unified-task-lifecycle-monitoring.md) | 统一任务生命周期监控与反馈（在途统一视图 / 终态离线推送 / pi 委派心跳 / 本机卡住检测） | 已实现（2026-12-24，jonyang/feat-brd049） | P0 R1+R2 + P1 R3 保底层/R4 全量：`/tasks` 五域只读聚合（含拾起 028 R8）、`task.*` 终态离线推送（默认关）、委派心跳（缺省 2min，onProgress 通道）、后台作业卡住检测（缺省 10min，挂 sweeper）；R3 增强层（SDK mid-turn 事件流）待 D4 上机评估；1982 tests/4 环境性失败（F9 boot-guard，与基准同） |
| [049](049-unified-task-lifecycle-monitoring.md) | 统一任务生命周期监控与反馈（在途任务统一视图 / 终态离线推送双通道 / pi 委派进度缝 / 本机卡住检测） | 草案（P0 可排期） | 来源为 Claude Code 任务模型对照反思；R1 `/tasks` 五域聚合（拾起 028 R8 面板）+ R2 终态「会话回注恒有 + 可选离线推送」双通道（P0）；R3 pi 委派进度缝（宿主心跳保底 + SDK 事件流待上机评估）+ R4 本机卡住检测（复用 038 心跳模式，不代杀）（P1）；D1 已拍板（全收两期）；mid-turn 打断有意不做（§4 边界） |
| [050](050-approval-protocol-convergence.md) | 审批协议收口与语义化反馈（四通道确认统一 / 带意见打回 / 脚本风险与修订 Diff / 任务绑定信封） | 草案 | Owner 架构反思（审批篇）：R1 Claude `canUseTool` 旁路双缺陷修复（`choice===0` 错位 + 元字符误拒）并回归 `ApprovalGate`、`managed`/试跑短编号寻址、Orca 行动卡宿主快捷批复（P0）；R2 `/deny [编号] <意见>` 带反馈打回（P0）；R3 脚本风险预览与 `superseded` LCS 增量 Diff（P1）；R4 信封任务生命周期绑定与 `maxHits` 护栏（P1）；D0–D5 待拍板 |
| [051](051-hitl-task-collaboration.md) | 人机协同任务处理增强（待人裁决统一收件箱 / 跨引擎同步澄清与延期 / 检查点软转向 / 动态检查点工作单） | 草案 | Owner 架构反思（协同篇）：R1 `/inbox` 待人裁决统一收件箱 + `/tasks` 阻塞置顶（P0）；R2 `/clarify later` 延期（P0）+ `pi_code_agent`/工作单可选同步 `ask_user`（P1）；R3 `/steer` 四检查点软转向（P1）；R4 动态检查点工作单 + `/todo` 看板联动终态转 `review`（P1）；R5 主动推送分级与免打扰静默窗（P2，可并入收口 036）；D0–D5 待拍板 |
| [052](052-ease-bridge.md) | ease 桥（ease-cli 反向通知——任务事件差量轮询与企微推送） | 草案（P0 可排期；硬依赖 ease-mono EM-084 P0） | 来源为 ease-cli 固化入口实装反思（2026-12-27，orca 桥六要素对标）；P0 桥本体 = 轮询器 + 游标差量 + 确定性事件分类推送（问题卡高优/终态/登录态分型提醒）+ ease-bridge.json 持久化 + 变频轮询；P1 = ease_exec 受管工具 + 任务跟踪通道（038 照抄）+ answer 族答复信封（043 R6 同款）+ doctor ease 体检组 + /tasks ease 域 + EM-084 落地前过渡路径（定时任务+白名单 bash 单向推送）；发现判定零模型、答复恒经审批；`ease.*` 配置仿 `orca.*` 先例。**编号注记：原拟 050，与并行会话档（050/051 均被占用）碰撞，按顺延纪律取 052** |
| [053](053-bot-swarm-dsh-integration.md) | bot-swarm-dsh 多节点协同接入（出站 Swarm 桥、能力目录统一与审批桥接） | 草案（P0/P1 可排期） | 与 `bot-swarm-dsh` BRD-003 姊妹档：纯出站 WSS 对接 `/ws`（免公网 IP/零重依赖）、`CapabilityCatalog` 对齐 `solidified`+`args`、持久化幂等与 `interrupted` 禁重放、`trustMode=solidified-only` 信任隔离、本地企微 `waiting_approval` 审批联动、双向 `cancel`/artifact/`usage`、`protocolVersion: "2.1"` 契约 |
| [054](054-memory-guard.md) | 运行时内存预算守卫（Memory Guard——水位告警、空闲降载与编码委派限流） | 已实现（2026-12-30） | L1 告警/L2 空闲降载缺省开、L3 编码委派限流缺省关（`memory.shedCoding`）；水位 `memory.warnMib/maxMib`（缺省 300/400，≥ warn+16 fail-closed）；挂 60s sweeper + `retireAllIdle` 既有语义；diag `memory-pressure` 采集点 + `/status` 水位行 + doctor `memory` 体检组（cgroup MemoryMax 对照）；L1/L2 = 纯保护性护栏缺省开（与熔断/超时同列），L3 = 用户可见行为改变显式 opt-in；边界：`/code` 直答与外部引擎不受 L3、不杀在途轮、不降 compaction |
| [055](055-script-chain-consistency.md) | 固化脚本执行链一致性收口（BRD-054 收尾对抗性评审 4 条缺陷） | 已实现（2026-12-31） | R1 验收输入口径统一（ShellScriptResult 失败/超时/中止路径补结构化 output，验收只匹配进程输出全路径成立）；R2 expandKnownVars 跳过 `\$VAR` 转义（bash 字面量语义，必死脚本不再误发 redirect）；R3 反思修订脚本冻结双向披露（prompt+通知；自动修订回路不获得脚本写权限——宪法红线）；R4 ease 免审批快车道补位置参数形态（session get/messages、task messages；repo find 保持旗标形态）；无新配置键，行为恒收紧或对齐文档 |
| [056](056-memory-measure-alignment.md) | 内存守卫度量对齐（cgroup 执法量主判定——page cache 度量缺口收口） | 已实现（2026-12-31） | R1 守卫采样抽象：判定值优先 cgroup 执法量（v2 memory.current / v1 usage_in_bytes，与 systemd MemoryHigh/Max 同口径），读不到回退 RSS（fail-open）；cgroup 读取单源化 `src/infra/cgroup.ts`（doctor 限值对照共用，候选序同源）；R2 可观测口径标注（status/提醒卡/L3/diag/doctor 全链路 source + measureMib，rssMib 恒报真实 RSS）；不做 PSI/anon 细分（记边界待上机观测）；无新配置键，守卫关闭行为逐字节一致 |
| [057](057-skill-execution-evolution.md) | 固化技能自动执行与版本迭代 | 1.1.6 首期，1.5.0 后续迭代 | 按包指纹、规则版本和动作复核失败与纠正。私有查询规则试跑、启用、回退和新旧版本对照。首个场景为 Ease 任务进度精简输出。**编号注记：原拟 055，与并行会话档（055/056 均被占用）碰撞，按顺延纪律取 057** |
| [058](058-config-inventory-and-switches.md) | 配置文件与运营开关整合 | 1.5.0 已实现 | 文件清单、开关与覆盖来源、热加载回落、配置差异预览及本机任务迁移预演。 |
| [059](059-agent-harness-production-hardening.md) | Agent Harness 生产化收敛（控制循环/规划/执行/反思/记忆 五层对照与缺口补齐） | 草案存档（2027-01-02 立项，待 D1–D8 拍板；P1 可先落） | 对照外部架构材料的五层职责逐条体检本仓：L3/L4/L5 的安全与执行面已达标（审批链/沙箱/单写者/证据等级/降档），缺口集中在**事件日志与按步回放**（编码子会话 inMemory 无逐步 context）、**进度数/卡死规则**（现有熔断/超时/心跳只有广度没有进度）、**Run 级预算池**、**计划 DAG 静态校验**、**评审器校准（check-the-checker）**、**memory 元数据与过期**、**harness 四位一体指纹**、**降级矩阵对用户可见**。八条需求全部缺省关或纯只读；不改 pi SDK 装配、不改审批/沙箱/白名单语义、不新增多 Agent。含澄清记录：续跑已达标而回放才是缺口、沙箱状态外置与密钥零落地本仓天然满足、材料基准数字不外推。 |

## 编号与文件约定

- 编号三位数字顺延；同号双文件仅 BRD-008 一例（正文 + 配套签收清单）。
- BRD-020 原文档未随实现落盘，`020-model-failover.md` 为 2026-12-10 依提交 c3dd4e9 说明与 AGENTS.md 补录，已标注。
- BRD-008 的流水线工件（需求/架构/测试/验收五件套）在 [docs/specs/001..003](../specs/)，流水线终态见 `docs/specs/_pipeline-state.md`；全库文档关联见 [docs/traceability](../traceability/README.md)（Ease 生成，勿手改）。
- **033（单聊记忆按需召回）已立项**：需求/架构/测试三件套在 [docs/specs/033-memory-router/](../specs/033-memory-router/)，BRD 正文尚未落盘本目录（实现已合并 develop：`MINIPIBOT_MEMORY_ROUTER`，见 AGENTS.md「记忆与权限策略」）。
- **036/037 原为日期命名**（BRD-20261217-reflect-notify / BRD-20261220-orca-bridge），2026-12-20 按编号规范改名并重构头部为统一项目表格式（正文未重写）。下一个新 BRD 编号为 **060**。
- 新增 BRD 时同步在本索引加一行；状态行变更时同步更新本表。
