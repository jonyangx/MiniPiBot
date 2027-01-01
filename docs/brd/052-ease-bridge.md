# BRD-052：ease 桥（ease-cli 反向通知——任务事件差量轮询与企微推送）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **流面重构交付（2027-01-01，§8）**：monitor＋stream 两平面（`watch-stream --card` 账号级事件流，CLI 预渲染卡直达）；chat 只读零审批面收口 bash 只读族；vendored `skills/ease` 删除（上游 `omnisight/ease-cli` skill 包承接知识面）。§7 P1 曾于并行工作流落码（2026-12-31，events 档架构）——2027-01-01 架构合并拍板「**流面为准，R6-R8 弃置**」随 events 档整体回退（git 5bd0e9e9 可溯）：账号级全量流已覆盖 R6 跟踪面，R7/R8 如需按流面架构另行立项——不排期 |
| 日期 | 2026-12-27（提出）；2027-01-01（流面重构＋架构合并裁决） |
| 来源 | 用户反思（2026-12-27）：「ease-cli要实现类似orca cli反向通知bot能力要加强或新增哪些特性」；拍板口径：「根据上述要求澄清并整理成双仓 BRD，只完善 P0 和 P1」——本档为 bot 消费侧，与 ease-mono EM-084（ease-cli 事件面使能）姊妹档 |
| 目标用户 | 管理员企微单聊（经 ease-cli 派发 OmniSight 任务的用户）；无新增模型工具面（只读查询已由 skills/ease-cli 固化入口覆盖） |
| 需求一句话 | 仿 BRD-037 orca 桥：宿主 tick 差量轮询 ease-cli 会话事件流（问题卡/终态/停滞/登录态）→ 确定性判定 → 企微推送；问题卡答复经审批/信封回注 ease-cli——发现判定零模型参与，答复恒由人驱动。 |
| 架构边界 | 新增 `src/ops/ease-bridge.ts`（轮询器）+ `tools/ease-cli.ts`（受管执行入口，与 orca-cli 同款）+ config `ease.*` 配置键（仿 `orca.*` 先例）；**不加**常驻进程、不动装配不变量与审批语义；只读查询复用 skills/ease-cli 固化入口（`run_adopted_skill`）面，桥走宿主直调不经模型 |
| 关联 | BRD-037/038/043（orca 桥全套先例——轮询骨架/跟踪通道/变频/信封照抄）、BRD-049（TaskNotify 终态推送单写点、`/tasks` 五域模式）、BRD-001/014（审批链）、ease-mono EM-084（事件面 P0/P1，本档 P0 的外部依赖）、EM-081-S3/EM-083（呈现面，本档不重复） |

---

## 1. 根因（2026-12-27 实证，全部可复核）

- **RC1 无推送面**：ease-cli/OmniSight 只有拉模式（`session messages`/`session get`），无 webhook/订阅（EM-084 §6 论证：拉模式＋变频轮询够用，推送面 P2 缓议）——反向通知只能由 bot 侧桥轮询承接。
- **RC2 跨轮触发时机缺失**：模型查询靠用户消息驱动，无自主唤醒通道——「派发后盯着」在 orca 侧由桥解决（BRD-037），ease 侧为零。
- **RC3 事件不可确定性判定**：`session messages` 是自然语言流水、无事件类型字段；`session get` 无状态机字段（EM-084 G1/G2）——桥判「哪条值得推」「是否终态」必须零模型，现状数据不支持。
- **RC4 差量游标回归**：0.2.2 `--since-msg-id` 已废除，0.9.0 只剩 `--limit`（EM-084 G3）——桥只能全量重拉自记去重，桥重启续读不可用。
- **RC5 登录态一次性且过期静默**：task/session 查询需 `/login`（扫码、凭据动作走审批合理）；过期后报文案「尚未登录」非机器可读（EM-084 G4；EM-081 G7 同根因家族）——桥需分型「需自愈提醒」vs「服务不可达静默待恢复」。
- **RC6 盯守预算约束**：企微单轮 120s、0.9.0 无内置轮询（`--wait` 已废除）——跨轮盯守必须宿主桥承接，模型侧轮询违背有界等待纪律。
- **RC7 派发表缺命令即回落审批卡（2026-12-27 实发）**：固化入口派发表不全时模型交 `run_shell_script` 出卡——桥的查询必须走宿主单点（不经模型派发表），且 EM-084 R7 版本协商落地前，ease-cli 升级需重跑固化 `--refresh` 并核对派发表（运维纪律入 §5）。

## 2. 方案（P0 桥本体——依赖 EM-084 P0 四项全落地）

生命周期：**配置启用 → tick 差量轮询 → 确定性事件分类 → 企微推送 → 答复经审批回注**。off（缺省）= 现状逐字节一致零开销。

1. **R1 轮询器**（`src/ops/ease-bridge.ts` 单点）：`ease.bridgeEnabled`（缺省 false，仿 `orca.bridgeEnabled`）+ `ease.bridgePollMs`（缺省 60s，15000..3600000）+ `ease.bridgeNotifyChatid`（缺省回落 `WECOM_NOTIFY_CHATID`，orca 先例）；单 timer、tick 异步、异常绝不外抛（照抄 orca-bridge 骨架）。
2. **R2 差量拉取**：跟踪会话集合（来源见 P1 R6；P0 先支持手工登记 + 模型经受管工具注记）→ 每 tick `session messages --since <cursor>`（EM-084 R3 游标）＋在途会话 `session get --json`（状态机字段）差分；游标持久化，重启续读。
3. **R3 确定性事件分类推送**（零 LLM 判定，全部依 EM-084 R1/R2 结构化字段）：
   - `question_card` → 高优卡（含任务标签 + 问题摘要 + key/digest + 选项原文 + 答复指引）；
   - 终态（finished/failed/cancelled）→ 终态卡（复用 TaskNotify 渲染纪律：徽章+标签+关键数值一行+续查指引，绝不含命令原文/完整输出）；
   - 同一事件只推一次（去重键 = 会话 id + 游标，有界 FIFO）；推送失败不推进游标（下轮重试），不重试轰炸。
4. **R4 登录态/服务分型自愈提醒**：消费 EM-084 R4 结构化错误码——`not-logged-in` → 推「需要 /login」提醒卡（引导管理员走审批，恢复即复位、同一失效期一次）；服务不可达 → 静默待恢复（记日志不推卡），对位 orca 桥「不可达静默」口径。
5. **R5 状态持久化与变频**：游标/跟踪表/去重账本/lastMutationAt 入 `<stateDir>/ease-bridge.json`（0600 原子写，仿 orca-bridge.json）；变频轮询（跟踪非空 → 短档 15s，清空回落 60s，BRD-043 R7② 同款单 timer 变频）。

## 3. 方案（P1 跟踪通道、答复闭环与体检）

1. **R6 任务跟踪通道**（BRD-038 全套照抄）：新增受管工具 `ease_exec`（`tools/ease-cli.ts`，orca_exec 同款：args 数组直传、只读白名单直跑、变更类经审批卡由宿主执行、敏感/硬拒先行）；`task create`/`session send` 变更出卡前注记 → 30min 发现窗口内 tick 经差分注册跟踪（注册键 = EM-084 R6 回执句柄；`client-request-id` 幂等）→ 跟踪期差分 + 停滞探测（状态机字段 waiting_input/长时间无变化 ≥6h 僵尸卡，每任务一次，不自动代答不自动取消）→ 终态结算注销，跟踪表清空回纯轮询。
2. **R7 问题卡答复信封**（BRD-043 R6 同款）：问题卡推送获用户答复后，会话内模型提交 `task answer --key --digest --answer`——审批模式管理员出卡；连续精修场景经 ApprovalEnvelopes 注册 answer 族（窗口 30min，key/digest 绑定单卡）免重复审批；`/stop` 同时作废信封。**绝不自动代答**。
3. **R8 doctor ease 体检组**（doctor-orca 同款）：CLI 候选/版本（`-V`）/服务端可达（status）/登录态（whoami 或机器可读错误码探测）——EM-084 R4 错误码是判定数据源；`/tasks` 增 ease 域只读聚合（BRD-049 五域模式，R6 落地后接入）。
4. **R9 过渡路径（P0 外部依赖未落地前的零开发替代，立即可用）**：本机定时任务（scheduler）+ 白名单 bash 增 `ease-cli task list --json` 形态 → 结果摘要推 `WECOM_NOTIFY_CHATID`——单向、无事件分类、无答复闭环，仅验证登录态稳定与查询链路，为 P0 攒实测证据；EM-084 P0 落地后退役。
5. **R10 升级纪律**：ease-cli 出包升级后（lynes 随包），重跑 `/skill solidify ease-cli <sha> --refresh` 重钉 + 核对 agent-context 新契约与派发表覆盖面（RC7 防复发；EM-084 R7 版本协商落地后由 fail-fast 收窄为升级提示）。

## 4. 验收

- `test/ops/ease-bridge.test.ts`（fake ease-cli 注入固定事件流）全绿：游标增量差分 / 问题卡推一次（key/digest 进卡面）/ 终态结算去重 / 推送失败不推进游标 / not-logged-in 提醒卡一次与复位 / 服务不可达静默 / 跟踪注册-结算注销 / 跨重启持久 / 零跟踪零开销（ease-cli 不被调用）/ off 逐字节一致。
- 装配级 e2e 断言：`ease_exec` 只读白名单与审批语义（工具可见性 + system prompt 注入，BRD-031 集成判断纪律）；信封注册/作废。
- `npm run build` 干净；全量 `npm test` 基线不回退。
- 端到端（真机 ease-cli 0.9.0+，EM-084 P0 落地后）：`task create` 派发 → 问题卡推送 → 审批复 `task answer` → 任务续跑 → 终态推送 → 跟踪清零。

## 5. 边界与已知限制

- **P0 硬依赖 EM-084 P0**：事件类型/状态机/游标/错误码任一未落地，本档 P0 不排期（降级走 R9 过渡路径）；R6 另依赖 EM-084 P1 R6（回执句柄钉面）。
- 答复语义最小化：桥只推送与回注答复，不代读产出细节——详情查询仍走固化入口（`task-detail`/`session-get`）按需拉取（EM-083 三要素纪律：列表不贴全量，详情另查）。
- 群聊不推送：推送目标恒为管理员单聊 chatid（`ease.bridgeNotifyChatid`/`WECOM_NOTIFY_CHATID`）；问题卡答复走单聊会话。
- 不自动代答/不自动取消/不自动续登录：一切凭据与答复动作经审批链；登录态过期只提醒不自愈（扫码需人）。
- 轮询开销：tick 仅在跟踪非空或游标未追平时调 ease-cli；纯空闲单次 status 级探测（轻命令）；Pi 资源同 orca 桥估算口径，上机实测前不得表述为实测。
- EM-084 R7 版本协商落地前，ease-cli 升级为手动重钉窗口（R10 纪律）；漏做则固化入口失效（entry-drift/package-drift 文案已引导 `--refresh`）。
- orca 桥与 ease 桥并存：各自独立 timer 与状态文件，不共享轮询节拍（两编排域生命周期不同，合并属过度设计）。

## 6. 后续变更（2026-12-27 首批实现）

- **架构合并落地口径**：桥骨架机械件单点 `src/ops/bridge-runtime.ts`（CLI 子进程截断捕获/字节分片/markdown 降级/轮询器〔单 timer 变频 + 重入 + 读时对账去抖〕/有界 seen/状态文件 0600 原子写）——orca-bridge 已切换复用（公开 API 零改动，26 用例全绿），ease-bridge 同源构建；timer 与状态文件两桥保持独立（§5 边界维持，「合并」止步于原语层）。
- **monitor 档全量交付**：R1 轮询器（`ease.*` 配置四键，off 逐字节一致）+ R4 登录态/服务分型（`status --json` 结构化 `{server,state,message}` 0.9.0 实测口径——recovering 提醒卡同一失效期一次/healthy 复位/推送失败 3 次封顶/unreachable 静默）+ R5 状态持久化（`ease-bridge.json`；变频间隔已接线、事件档激活前恒长档）。
- **事件档（R2/R3）能力门控实现**：每 10 tick `agent-context --json` 现读探针（schema_version + `session messages --since` 判定），EM-084 P0 出包后自动升级事件档（不重启）；探针未命中前 diag `eventsMode: legacy` 明示，解析器待上游契约实测后补（不写投机解析）。
- **events 档交付（2026-12-29）**：
  - 交付内容：① state 增 `cursors`（会话级游标）与 `seenEvents`（去重指纹账本，有界 200 条）两持久字段；② `classifyEaseMessage`/`easeTerminalVerdict` 确定性分类纯函数（零 LLM——依 type/authorId/content 首行关键词分 question/terminal/stage/blocked，其余静默）；③ `drainTrackedSessions` 差量拉取（首拍建基线不回放、`--since` 续读、seenEvents 跨重启去重、终态即停注销〔EM-094 C1〕）＋ `pushEaseEventCard` 四类卡片渲染；④ tick healthy 分支接线（cursorMode 门控）＋短档变频激活（跟踪非空时 `ease.bridgeActivePollMs`）。
  - 测试证据：`test/ops/ease-bridge.test.ts` 6/6 绿——新增分类器纯函数用例（12 断言）＋差量行为用例（基线不回放/差分推卡/终态注销/重启去重/零增量不重推）；测试口径说明：fake runner 语义化按 `--since` 过滤（seq > since 才返回，0.9.2 游标契约同构），故零增量场景为真过滤空批次而非 mock 强制空。上游就绪实证：0.9.2 `session messages --since` 游标实测在位（`agent-context` schema v2 cursorMode 探针命中）。
  - 遗留：R6 跟踪通道自动注记待 `ease_exec`（P1）；R7 答复信封未做（现答复走既有 task answer 审批链）；推送目标配置 `ease.bridgeNotifyChatid` 本机未配（diag.lastPushError＝「缺少推送目标」有实证，配置后推送面即生效）。
- 配套：`ease-cli-resolve.ts`（orca-cli-resolve 同款三路回退）、channelTag `ease` 徽章、serve 装配与关停接线、`npm test` 脚本按 AGENTS.md 既有契约修回 glob 形态（Node 26 目录 import 报 ERR_UNSUPPORTED_DIR_IMPORT，package.json 漂移修复）；测试 `test/ops/ease-bridge.test.ts` 4 用例（off 门控/monitor 分类与复位跨重启/推送降级与防毒丸/状态落盘）。

## 7. P1 交付（2026-12-31，R6/R7/R8）——已弃置（2027-01-01 架构合并拍板「流面为准」，本节实现随 events 档整体回退，裁决见状态行）

- **R6 任务跟踪通道**：受管工具 `ease_exec`（`tools/ease-cli.ts`，orca_exec 同款：args 数组直传免引号、只读白名单直跑、变更类经审批卡由宿主执行、敏感/硬拒先行不可经审批放行、`task watch --timeout` 拒收 >96 有界纪律、未登录类错误附 /login 指引〔勿 export HOME 互踢〕）。变更注记双通道挂审批提交前（`onMutation`）：
  - `task create` → 开 30min 发现窗口（`pendingDiscoveries` 持久化）并 burst 即时核查拍——窗口内 tick `session list --json` 差分注册新会话（seenSessions 空拍=基线只入账不注册）；fresh 注册 cursor=0（自会话创建起全量推送）。
  - `session send/answer --session-id <id>` → 直接登记跟踪该会话（免等窗口）。
  - **停滞探测**：cursorMode 前置（monitor 档无消息面不判停滞不猜）——跟踪会话 ≥6h 无新消息推僵尸卡（每会话一次、`zombieNotified` 持久化、新消息即复位 `lastEventAt`）；不自动代答不自动取消。
- **R7 答复信封**：`propose_ease_answer` 受管工具（与 propose_plan/propose_orca_plan 同注入面：审批模式管理员 + approvalGate + envelopes）→ `ApprovalEnvelopes.registerEase`——族 = `task answer`/`session answer`（`EASE_ENVELOPE_FAMILIES`，task create/pause/cancel、issue create、/login 结构性排除），钉单一 sessionId（族+sessionId 严格相等才命中）；命中上限 50（`MAX_ENVELOPE_HITS` 同护栏）、TTL 30min；`/stop` voidAll 即刻作废。ease_exec 变更路径先查 `allowsEase` 命中直接执行，否则走审批卡。**绝不自动代答**——每条答复内容仍经用户可见的执行完成。
- **R8 可观测**：① doctor ease 体检组（`src/ops/doctor-ease.ts`：off→info 单行；CLI 解析全失败→error 短路；`-V` 自检 fail-open warn；`status --json` 分型 healthy ok/recovering warn〔+/login 指引〕/unreachable warn 常态静默）；② `/tasks` 增 ease 域（通道行 mode/服务态/发现窗口在途 + 跟踪会话行「已跟踪 N 分钟·停滞提醒中·数据截至」，空态明示注册入口，monitor/事件档均明示）。
- **既有缺陷修复（实现中发现）**：`readEaseBridgeState` 返回对象漏 `cursors`/`seenEvents` 两字段——events 档「重启续读/跨重启去重」声称在重启后实际丢失（游标回退基线重放、seenEvents 清空重推）。已修复并入返回。
- 装配接线：serve-router `easeMutationNote`（桥在位才注入）→ assembly-privileged 审批版 ease_exec（onMutation + envelopeHit）；privileged 恒注入只读版（无桥/无门禁 fail-closed 只读）。
- 测试证据：`test/tools/ease-cli.test.ts` 9 用例（白名单直跑/审批卡/敏感硬拒先行/watch 超限/双注记/信封命中与钉面/体量护栏/未登录指引/族键）；`test/ops/doctor-ease.test.ts` 3 用例（off 单行/CLI 缺失 error/服务分型）；`test/ops/ease-bridge.test.ts` 9 用例（含 R6 发现窗口全流程/session-note 直登与过期/停滞三态）；`test/chat/approval-brd050-r3r4.test.ts` +2（ease 信封钉面/上限/TTL/void）；`test/ops/tasks-status.test.ts` +3（ease 域渲染）；**e2e 装配级断言** `test/e2e-ease.test.ts` 4 用例（审批模式管理员 ease_exec+propose_ease_answer 注入/无门禁只读版恒注入且信封工具不注入/未配对与群聊不可见〔含 getAllTools deferred 面〕/「状态先查」+有界盯守纪律进系统提示）——沿 AGENTS.md 集成判断方法纪律。
<<<<<<< HEAD

## 8. 流面迁移（2027-01-01，owner 拍板：只保留必要代码）

**触发**：上游 ease-cli 0.9.2（Lynes 1.1.12，agent-context schema 5）把本桥手搓的整个适配面下沉进 CLI——`task watch-stream --json --card`＝账号级 SSE 事件流（阶段/终态/问卡/健康四型帧，EM-121/122），逐帧自带**渲染完成的通知卡文本**（bot 零呈现逻辑）、全局单调游标（断线 `--cursor` 续订、静默超时自退 exit 3＋游标回显）、明确设计为「外部 bot 接入宿主桥数据面」。实测证据（2027-01-01 本机）：帧行 `{type,card,cursor,questionKey?}`（raw 帧另带 `taskId/ref/code/project/seq/status`）、退出行 `{"timeout":true,"frames":0,"cursor":N}`、未登录退窗 `{"status":401,"layer":"auth",…}` exit 1、静默 96s exit 3。

**新架构（两平面）**：
- monitor 面（60s poller，逐字节保留旧实现）：status 三态探针＋登录分型提醒＋**执行中平安卡 watchdog**（10min 无成功推送且在途任务非空时聚合播报 `task list` 摘要——替代旧逐会话心跳记账；流静默窗实测零帧，无此面用户零感知）；
- stream 面（探针门控 schema ≥5；≤4 明示 legacy 每 10 tick 复探自动升级）：长驻 watch-stream 子进程**逐行流式消费**（`bridge-runtime.runCliStream` 新原语——缓冲式 runCliProcess 会把问题卡延迟到窗口结束）——卡文本原样直达；**游标＝最近一次推送成功的帧游标**（推送失败＝窗口冻结〔后续成功帧照推不推进〕＋首帧行回填「失败帧游标−1」〔防高水位重订丢帧〕——下窗重放即重试，少量重复换不丢帧）；退窗 exit 0/3 秒级重订（短命退窗 <10s 降频 30s 防 EOF 循环）；错误退窗退避 pollMs 交 monitor 分型（流面不重复建登录提醒面）。

**删除面**（上游已原生覆盖，`git show` 可溯）：会话登记表/自动登记/auto-prune（`/ease watch/unwatch` 登记面退役——账号级流全量覆盖等价于既有 auto-register-全部活跃行为）、逐会话 `task messages` 差量拉取、文案正则分类（classify/render/fingerprint）、心跳聚合记账、受理去重（acceptedLabel）、seenEvents 账本、变频轮询（`ease.bridgeActivePollMs` 配置键移除）；vendored `skills/ease`（1014 行：SKILL.md＋cli.py/ease_commands.py/ease_support.py Python 派发表＋其两测试文件）。

**零审批只读查询迁移**：Python 派发表 → `tools/bash.ts` 内置只读族（`EASE_CLI_READONLY_*`：task/project/team/repo/issue/self-heal/cleanup 查询子命令白名单＋`task delegation status` 三层判定＋全局 flag 剥离；变更面 fail-closed 走审批链）——与派发表同安全语义（命令词钉死宿主侧、值位只填值），少一层自研运行时。skill 知识面改用 deb 自带 `omnisight/ease-cli` 包（与装机 CLI 版本同源；deb 升级后重装一次）。EASE_DIR 登录态单源不变（桥注入＋bash 卡 HOME 钉状态目录）。

**语义变化（用户可见）**：①任务事件推送全自动（无需 /ease watch；受理/问题/进展/终态四型帧直达）；②问题卡答复仍走聊天内 bash 审批链（task answer，上游卡面自带答复回环指引）——答复信封（§7 R7）不做；③执行中平安卡从「逐会话心跳聚合」改为「账号级 10min 在途聚合」。

**验收**：`test/ops/ease-bridge.test.ts` 13 用例（monitor 语义逐字节保留锚＋流面：spawn 契约/卡直达/游标持久化/重启续订去重/推送失败冻结+回填+重放/错误退避/stop 杀子进程/watchdog 三态/旧字段退役）＋`test/ops/ease-watch.test.ts` 3＋`test/tools/bash.test.ts` ease-cli 只读族（正/负/路径归一/审批链集成）全绿；tsc 0。真机验证见 §9。

## 9. 真机验证（2027-01-01 上线）

- 2027-01-01 01:35 上线（develop a9f4aab 之上，`dist/minipibot restart`）：01:36:26 能力探针 `{"schemaVersion":5,"streamMode":true}`（一次命中，无需重启自动武装）；流子进程 `ease-cli task watch-stream --json --card --timeout 96` 长驻（服务端 SSE 心跳保活——长订阅模式与退窗-重订模式两态均已覆盖，无 churn）；monitor healthy；watchdog 首拍「执行中（N 个在途任务）」重启摘要卡送达（wecom push ack errcode=0）；wecom authenticated。
- 设备侧变更：`~/.minipibot/skills/ease`（vendored 派发表）删除 → 上游 `omnisight/ease-cli` 包安装（`/opt/ease-lynes/resources/skills/omnisight/ease-cli` 拷贝，CLI `skill list` 可见 prompt skill）；`skill-proposals.json solidified.ease` 陈旧账目清除（prompt skill 无固化面，orca 保留）；`ease-bridge.json` 旧字段（sessions/cursors/seenEvents）首写即以新形态覆写。
- **真实事件帧端到端验证（01:40:32，部署后 4 分钟自然发生）**：流帧到达→预渲染卡推送（wecom push ack errcode=0，时间戳与 diag.stream.lastFrameAt 逐毫秒一致）→游标持久化 2107→2117→frames=1——spawn/推卡/游标链路全链实证，原「待观察」项关闭。
