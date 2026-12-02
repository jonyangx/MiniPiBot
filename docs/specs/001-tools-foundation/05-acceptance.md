# 验收报告：工具基础与轻量调度（BRD-008 A）· GATE3 终验

`CLI_RESULT role=QA primary=pi actual=pi attempt=1/2 status=OK reason=无 logs=无`

> 工序 F-GATE3（终验，关口评审而非测试执行轮）· CHANGE_ID `001-tools-foundation` · TRACK `brd` · 风险档 `Strict` · DOMAIN_ID `001-tools` · 完整路径
>
> 文档路径：`/Users/jon/opensource/MiniPiBot/docs/specs/001-tools-foundation/`；代码与 git 检查路径：`/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/001-tools-foundation`（分支 `feature/001-tools-foundation`，HEAD `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`）。
>
> 输入哈希执行前实核（`shasum -a 256`）：01-requirements.md `97746acb…038` ✓、02-architecture.md `ca6bb48a…f25` ✓、03-test-cases.md `8a3dd846…52f` ✓——与任务给定冻结值逐字一致，冻结工件未被改动。
>
> 本报告与 `.eases/001-tools-foundation/checklists/admission-GATE3.json` 为 QA 仅有的两个写入目标；未改任何代码、四件套与已冻结工件。

## 1. 验收结论

**通过（PASS）。** AC-1～9 全部满足且有 04 报告 + QA 亲自复跑双重取证；五件套齐全；分支/提交/敏感信息检查全部通过；零新缺陷（BUG-0）；四基线签名经 git 证据确认为本区间外的测试资产问题（基线 `7dda314` 即存在），按终验轮定性如实登记为关注清单，不构成本 feature 的 AC 违反或交付缺陷。缺陷修复预算 0/2 未动用。

## 2. AC 核对表（逐条取证）

证据标注：〔T2〕= 终验轮全量 569 例；〔T3〕= 终验轮真 SDK 离线 e2e 53 例；〔QA复跑〕= 本关口在 HEAD `e2a1bc7` 亲自实跑并核对通过数与失败签名；〔源码抽查〕= worktree 只读抽查。QA 复跑结果：build PASS；T3 53 例 52/1/0（与 TA-F §10.2 逐字一致，唯一失败=签名 #1）；T2 569 例 560/4/5（TA-F 为 561/3/5，差异为签名 #2 flake 两态；4 失败=签名 #1/#2/#3/#4，零新失败）；签名 #2 隔离采样 2/2 失败（与「隔离必现 6/6」记载一致）。

| AC | 判据要点 | 结论 | 证据 |
|---|---|---|---|
| AC-1 | 目录四态诊断、稳定 ID、组配置；长尾工具搜索前无声明、搜索后同会话拿全参并真实调用 1 次；越权/旧声明 0 次后端执行 | **满足** | 〔T3〕`tool-discovery-tae` 1/1：deferred 未激活不入声明集合（`getActiveToolNames`）→ `tool_search` 同会话激活可见 → 稳定 ID 真实执行 1 次 → 撤权守卫拒执行（后端 0）→ 重建不复活；〔T2〕`tool-catalog` 7/7（direct/deferred/off 投影、组 off 显式优先、双来源 conflict 撤下、`claude_code` factory_only 不入投影、同 ID 重复注册拒绝）；〔T1〕doctor `--tools` 目录矩阵、离线启动 8s 存活无新增连接；〔源码抽查〕`src/agent/tool-catalog.ts` 四态+conflict+factory_only、`src/chat/tool-assembly.ts` 守卫包裹全量工具、发现工厂仅在有 deferred 候选时挂载 |
| AC-2 | 无效/硬拒 0 执行、只读免审、需审批准前/拒绝/到期 0 次、并发确认恰 1 次、绑定字段替换后旧批准失效、终端无人审 0 次、不可用后端无静默切换、调用/审批 ID 对账 | **满足** | 〔T2〕`approval-managed` 8/8 + 〔T3〕`approval-dualtrack-tae` 3/3：旧→新、新→旧、旧→旧（mount→command、script→task）、新→新四向齐备；受管裸命令查询回执（执行 0/作用域写入 0/TTL 不刷新）、A 归属失效输入对 B 恒为 0、task 卡 session/always（裸与带 ID）固定拒+pending 保留+作用域持久写入 0；〔T2〕`tool-invocation` 7/7（三处审计门失败→`audit_unavailable` 且后端 0、授权写入增量 0、managed 显式批准恰 1、拒绝 0、`degraded`/`settlement_pending` 可辨）；〔源码抽查〕`src/chat/approval.ts:24,404` pendingKind 双轨实现与 SA 裁决逐条对应，`approval-dualtrack-tae.test.ts:39-41` 断言 O-2 口径（config.json `approval.always`） |
| AC-3 | 内联结果状态+摘要、8KiB 分页重组等于原文、读取不重执行、越权 0 数据不泄漏路径、到期回执可辨、取消/成功交错只 1 个终态、审计终态与回执一致 | **满足** | 〔T2〕`tool-results` 6/6（8KiB 码点边界、跨主体/Bot 零数据不泄漏路径、expired 区分空页、总额度 truncated、伪造令牌 invalid_cursor、purge 按授权）；`tool-audit` 8/8 + `durable-write` 3/3（eventId 幂等/冲突、残缺尾截回、小限额轮转、sync 边界 uncertain、坏行跳过按调用 ID 对账）；`tool-invocation` 终态唯一/迟到不覆盖/恢复幂等断言通过；〔源码抽查〕`src/infra/tool-audit.ts` appendDurable 结构化 committed/failed/uncertain + stage 码、`src/agent/tool-invocation.ts` settle CAS（检查点 settled → 审计 settled 幂等 → 清检查点）与 §5.1 设计一致 |
| AC-4 | 迁移矩阵逐入口可见性与真实操作、`claude_code` 模型 0 次出现、群聊/内部分析 0 工具 | **满足** | 〔T2〕既有 `assembly`/`e2e`/`coding-agent`/`bash`/`coding-exec`/`task-workorder`（14/15，1 失败=签名 #2 夹具问题，限额逻辑本身在通过态断言 `length===10` 有效）/`a2a-server`/`attachments*` 全绿；〔T3〕双入口真 SDK 装配全绿；签名 #3/#4 所在 `coding-sandbox` 套件的其余断言（R1、R2 四层顺序、R4、R5、request_workspace_mount）全通过，失败为平台敏感陈旧断言（macOS tmpdir realpath 符号链接差异），且 `tools/coding-sandbox.ts` 不在本区间变更内（git 证据见 §4） |
| AC-5 | 确认前/拒绝/到期 0 生效、新会话加载可核对来源/版本/指纹、归档从活跃列表与新会话披露消失且直调被拒、越权 0 数据 0 变更、终端无人审四类变更全拒 | **满足** | 〔T2〕`skill-catalog` 4/4：skills_list 分页过滤、skill_view 8KiB 分页+指纹+穿越/敏感拒、无人审四项全拒 0 写入、install 指纹绑定+archive 消失不可跑；既有 `skill-versions`/`skill-install`/`skill-reflection` 全绿；〔源码抽查〕`skill-catalog.ts` 详情输出经 `redactText` 擦除 |
| AC-6 | 只返回本作用域命中与可续分页、跨主体/跨 Bot 0 泄漏、空输入/坏条可预期回执、`memory_*` 私有快照回归 | **满足** | 〔T2〕`session-history` 4/4：本作用域命中+坏条跳过+空词 invalid_input、跨主体/跨 Bot 零泄漏（测试断言 `:47-54` 直读他方文件 invalid_session）、cursor 续读轮转失效、chat.old 快照+4MiB 扫描预算 |
| AC-7 | 仅原主体一次有效答复续办、陌生/过期/重复 0 副作用、Todo 并发旧修订最多接受 1 次、TTL 回收与重启恢复 | **满足** | 〔T2〕`task-interaction` 5/5：答复恰一次不可变、他主体/过期零副作用、显式 resume 恰一次+dispatching 状态机、expectedRevision CAS 并发最多 1、重启原 ID/修订一致+完成清理（RQ-01 判据） |
| AC-8 | 有效试跑绑定修订、未试跑无法启用、草稿取消不可启用、实例取消只结算指定运行、停用触发 0、越权 0 次 | **满足** | 〔T2〕`cronjob-manage` 6/6：含「未试跑直接启用→拒绝」断言（`cronjob-manage.test.ts:70`）、试跑绑定修订、目标越权拒、暂停/恢复/移除/取消草稿/取消运行；〔源码抽查〕签名 #1 的旧断言期望直接 enable，而「未试跑不可启用」是 BRD-008 §4.7/AC-8 的故意门禁且由新套件正向覆盖——旧断言为陈旧期望而非实现缺陷（AC-8 正向证据成立） |
| AC-9 | 同一发生时间最多执行一次、5 分钟补跑恰达边界、撤权后 0 启动/0 推送、执行/投递回执分别可查、确定失败显式确认重试恰 1、执行未知/投递失败/未确认各自保留独立状态、禁止自动重发 | **满足** | 〔T2〕`workflow-runs` 7/7：认领同发生键一次、5 分钟补跑窗口、投递状态机（§3.4 计数锚点：guard 拒→not_sent 发送 0；CAS pending→sending 唯一 sendKey；ACK 终态 attempt=sent/unconfirmed 可辨）、认领存储失败 not_sent/attempt=none、启动恢复 unconfirmed、每任务 20 条保留；确定失败显式确认恰 1（RQ-02）；既有 `workflow-scheduler`（〔T3〕纳入）全绿；〔源码抽查〕`src/ops/workflow-runs.ts` 投递状态机与 §4.8 失败窗口表逐项对应（sending→unconfirmed/attempt=unknown、pending 有效→首发恰 1、终态已落盘零重发） |

**AC 汇总：9/9 满足，0 不满足，0 无法验证**（Q-1/Q-2/Q-3 环境签收项按冻结 01 §7 边界不属于本批离线验收范围，见 §5 关注清单；核心 AC 无以跳过签收——T2 5 跳过均为 pdftotext×4/p7zip×1 环境工具缺席的既有环境用例，与基线一致）。

### NFR 与装配不变量抽查

| 项 | 结论 | 证据 |
|---|---|---|
| NFR-1 | 满足 | 〔源码抽查〕`createBotRuntime` 仅 cli/doctor/serve 三个既有进程级入口构造，无新增；src 区间 diff 无新增 `spawn`/`execFile`/`child_process`；T1 离线启动无新增连接/常驻进程；Pi 4 RSS 三点实测属 Q-3 设备签收（冻结边界） |
| NFR-2 | 满足 | 〔T2〕`agent/tool-breaker` 套件全绿；〔源码抽查〕`tool-breaker.ts` 单轮计数+引导回复不变；120s/600s/5min 既有阈值未被改动 |
| NFR-3 | 满足 | 〔源码抽查〕`src/infra/redact.ts` 凭据形态擦除（sk- key/gh token/URL 密钥/查询参数）接入 `tool-invocation`（审计摘要、失败回执）、`skill-catalog` 详情；`tool-results` 8KiB 页与 HMAC 随机密钥、`durable-write`/轮转有界；合成密钥零命中由新增套件断言（65/65 全绿） |
| NFR-4 | 满足 | 〔T2〕`workflow-runs` 每任务 20 条保留断言、`task-interaction` 到期清理断言通过；32 项/30 分钟草稿等既有额度由 `workflow-scheduler` 套件（T3 纳入）保持 |
| NFR-5 | 满足 | 〔QA复跑〕`npm run build`（tsc --noEmit）PASS，可擦除语法无违例；旧数据兼容由 `config`/`runtime-config`/`recovery`/`workflow-scheduler` 套件全绿 |
| NFR-6 | 满足 | 04 §10.2 记录 T2/T3 命令、提交、Node/SDK 版本、平台、退出码、通过/失败/跳过数与替身边界；〔QA复跑〕在 HEAD `e2a1bc7` 重建同一 T3（52/1/0）与 T2（560/4/5，失败=四签名）结果一致 |
| 装配不变量（AGENTS.md 硬规则） | 无回退 | `noTools: "builtin"`（session.ts:303）、`modelsPath` 缺失显式 `null`（session.ts:97）、`agentDir` 指向 bot stateDir（session.ts:266/296）、`trustFor`/`chatToolsFor` 信任单点未被复制（assembly.ts:124/132）、工具熔断与 JSONL+TTL 策略保持——逐项实读确认 |

## 3. 交付产出清单（五件套）

| 产出 | 状态 | 证据 |
|---|---|---|
| 01-requirements.md（冻结） | **有** | SHA-256 `97746acb…038` 与任务冻结值一致；GATE1 两轮 PASS（01-requirements-review.md） |
| 02-architecture.md（TRACK=brd 必备） | **有** | SHA-256 `ca6bb48a…f25` 一致；GATE2 首审 REWORK + 复审轮 1/2 REWORK + 2/2 PASS，O-1～O-3 观察项已在实现中落实（O-2 于 `approval.ts` 注释与夹具断言双落点核实） |
| 03-test-cases.md（含 AC 覆盖矩阵） | **有** | SHA-256 `8a3dd846…52f` 一致；32 TC，§4 覆盖矩阵判据缺口列全部「无」 |
| 04-test-report.md（常规轮 + 终验轮 §10） | **有** | 常规轮 T0/T1/T2/T3 全档执行无降级；终验轮 §10 无条件复跑 T2 全量 + T3 真 SDK e2e + build，覆盖最终代码提交 `1ddcf5f`，结论有依据（四签名均有断言行、actual/expected、复现矩阵） |
| 代码 + 单测 | **有** | 区间 `7dda314b..e2a1bc7` 37 文件（24 src + 13 test 新增/修改），65 新增用例 + 4 夹具例全绿；〔QA复跑〕build/T2/T3 全部在最终 HEAD 实跑确认 |

报告结论核对：缺陷均有复现步骤与定性（§5 对照表逐签名）；「终验轮」章节齐备且**终验轮之后本 feature 无新代码提交**——第 7 提交 `e2a1bc7` 仅入库 TA-E 的 2 个夹具测试文件（`git show --stat` 证实 src 零改动、+232 行测试），与 TA-F 实跑时工作树内容字节一致，且本关口已在 `e2a1bc7` 重建 T2/T3/build 全部实跑证据（§2 QA复跑），覆盖提交缺口闭合。结果统计无异常（QA 复跑与报告数字逐项吻合，签名 #2 全量两态差异与 flake 定性一致）。

## 4. 分支与提交检查结果（全部在 worktree 实测）

| 检查项 | 结果 |
|---|---|
| 分支命名 | ✓ `feature/001-tools-foundation`（`git rev-parse --abbrev-ref HEAD`） |
| HEAD | ✓ `e2a1bc7dca44810074bf0287e61df6ef4571fe8f`（与任务给定一致） |
| 提交区间 | ✓ `7dda314b..e2a1bc7` 共 7 提交：22814fa → ec66add → 3e69e75 → 80d5148 → c347cd6 → 1ddcf5f → e2a1bc7 |
| Conventional Commits | ✓ 7/7（`feat(tools/schedule)` ×6 + `test(brd008a)` ×1），均含 BRD-008 §4.x/AC/评审项对应引用，与架构 §4.1–4.8 工件逐一对应；无 wip/调试残留 |
| 工作树干净 | ✓ `git status` 无未提交/未跟踪文件（TA-E 夹具已随 e2a1bc7 入库） |
| 未推送 | ✓ 分支无上游、`git branch -r --contains HEAD` 为空；develop 停留在基线 `7dda314b`（整合留上游） |
| 提交内容与变更说明一致 | ✓ 抽查：3e69e75（approval.ts pendingKind 双轨）、ec66add（tool-audit/tool-invocation 三审计门+终态 CAS）、1ddcf5f（workflow-runs 投递状态机+cronjob-manage）、e2a1bc7（仅 2 个夹具测试文件）——diff 与提交信息逐一吻合 |
| 敏感信息 | ✓ 区间 diff 扫描无真实凭据：全部命中为防御性代码（redact.ts 擦除模式、tool-results 每进程随机 HMAC 密钥 0600）；无密钥/token/调试代码/注释掉的大段代码（注释代码 0 处；2 处 console.log 为 doctor CLI 诊断输出与终端工作流本地 stdout 回执，均属设计内） |
| 范围纪律（F3-SCP-01） | ✓ 37 文件全部落在架构 §4 授权模块（src/agent、src/chat、src/infra、src/config、src/ops、src/cli + test 镜像），无顺手修改；未改 package.json（零新依赖）；四签名相关文件（wecom.test.ts、task-workorder.test.ts、coding-sandbox.test.ts、tools/coding-sandbox.ts）均不在区间变更内（`git diff --name-only` 证实，最后修改于基线） |

## 5. 问题清单与关注清单

**QA 问题：0 条（无 REWORK 项）。** 以下为如实登记的关注清单与遗留问题，均非本 feature 的 AC 违反或交付缺陷，不触发 REWORK：

### 5.1 基线四签名关注清单（测试资产问题，按终验轮定性）

| # | 签名 | 终验轮定性 | QA 复核 | 处置建议 |
|---|---|---|---|---|
| 1 | `test/channel/wecom.test.ts:159/225` 期望 `/已启用/`，实际回「请先 /schedule test 完成试跑」 | 基线遗留：测试期望未随 BRD-008 §4.7「未试跑不可启用」故意门禁更新 | ✓ 复现（T2/T3 均复现，actual 逐字一致）；新套件正向覆盖该门禁（cronjob-manage/workflow-runs 全绿） | 上游更新旧断言至试跑-启用两步流程；交编排者裁决 |
| 2 | `test/chat/task-workorder.test.ts:352/359` 第 3 单遇前单 pending 重叠拒绝文案 | 基线遗留 · flake 两态：夹具时序假设（deny 清场→记录落定），隔离 6/6 必现（QA 复跑另采 2/2），全量两态均出现过 | ✓ 两态确认（本轮全量即失败态，560/4/5）；重叠拒绝文案本身是正确行为路径（单活动工作单不变量）；文件不在区间内；限额逻辑在通过态验证有效 | 建议夹具处置轮一次修复（隔离必现，不宜长留）；交编排者裁决 |
| 3 | `test/tools/coding-sandbox.test.ts:169/186` 遮蔽 argv 缺 `${sandboxAlias(roGrant)}/id_rsa_old` | 基线遗留：macOS `os.tmpdir()` 符号链接（/var/folders → /private/var）导致原始路径与 realpath 派生别名不一致的平台敏感陈旧断言 | ✓ 复现（T2）；`tools/coding-sandbox.ts` 不在区间内（git 证实）；遮蔽机制本体由同文件其余断言正向覆盖且全绿；TA-F 已实锤根因并实测两个别名哈希 | 上游夹具按 realpath 口径修断言；Linux（Pi 目标）预期不受影响（推断，未实测） |
| 4 | `test/tools/coding-sandbox.test.ts:231/239` 同 host 两次授权别名不同 | 基线遗留：同 #3 根因（断言用原始路径、实现记录 realpath 路径的比较口径差异），别名恒定性本身成立 | ✓ 复现（T2）；同 #3 | 同 #3 一并处置 |

### 5.2 观察项

- **OBS-TAE-1**（非缺陷）：SDK `tool_search` 撤权后回执文案不感知宿主激活过滤（仍称 available），但行为面双受控（不进声明集合 + 宿主守卫拒执行、后端 0 次），无越权面。建议随 DA 后续顺手将过滤结果回传 SDK 或在守卫回执中说明。
- **GATE2 O-1～O-3 落实核实**：O-1（quote 正文不作归属证据）已落 `approval.ts:355-370`；O-2（持久授权存储 = config.json `approval.always`/`sandbox.grants` 运行段）已落实现注释与 `approval-dualtrack-tae.test.ts:39-41` 断言；O-3（受管卡到期后另起新卡显式 ID 结算）由 `approval-managed` 套件覆盖。无文字-实现漂移。

### 5.3 待环境签收项（按冻结 01 §7 边界，不属于本批离线验收范围）

- **Q-1 真实企微通道**：真实 Bot WebSocket、Markdown 投递与平台行为（离线链路已由 fake transport 真 SDK 装配覆盖）。
- **Q-2 外部服务与真实写入**：真实账户/待授权动作（本批以受控替身验证宿主边界）。
- **Q-3 部署与 Pi 4**：设备实测（SDK 导入/10 轮/峰值 RSS 三点、SD 写入、退出残留进程）。

### 5.4 ease 契约缺口（Strict 档登记，不作为驳回依据；补齐建议与责任工序）

流水线布局缺以下 flow-3-delivery.md 工件形态，逐条登记（与 GATE1/GATE2 缺口账本延续，无新增类别）：

| 契约项 | 缺口 | 补齐建议与责任工序 |
|---|---|---|
| F3-TDD-01 逐变更行为 RED/GREEN/重构证据时序 | 无 per-behavior TDD 证据工件（DA 以 Conventional Commits + 全量套件取证） | DA 采用原生布局时补 RED→GREEN 记录或等价提交粒度证据；QA 复核时序 |
| F3-TST-01 覆盖率阈值、L2、D-Gate、变异冒烟 | 仓库无覆盖率/变异测试工具链配置（T2/T3 全量与真 SDK e2e 已有） | TA-D/TA-F 引入覆盖率基线与核心方法变异冒烟后补报；预算交编排者 |
| F3-DELTA-01 增量 Δ 集合与持久 Δ 标记 | 无原生 Δ/TODO 清单（本批 §2/§4/§8 人工定位已核对） | SA/AA 在原生增量路径补 delta-analysis 与代码映射 manifest |
| F3-TASK-01 权威 tasks 完成证据集合 | 无权威 tasks 工件 | AA 拆分任务清单，DA 逐项关联实现证据 |
| F3-TRC-01 结构化 NEW/MOD 追溯矩阵（100% 反查） | 无原生矩阵/图谱快照（现有 FR/AC↔TC 矩阵 + 提交↔§4.x 映射已人工对账） | SA 补稳定锚点、AA 关联图谱候选、TA-D 补 TC 关系、QA 反向核验 |
| ADR 实现证据与 decision_findings 冻结 | 无独立 ADR 集合（A1–A4 取舍已内嵌 02 §7） | AA 拆出 ADR 并由 DA 补实现证据、QA 核对一致性 |
| 长期 TC/selection/执行快照、`gate-submission.md` | 无原生资产（本次以 03 矩阵 + admission JSON 落盘） | TA-D 迁移稳定锚点、TA-F 绑定执行快照；编排工序切原生布局时提交候选 |

**已逐项执行且有对应工件的契约检查**：F3-QLT-01（TODO/死代码/敏感信息——§4 扫描通过）、F3-SCP-01（diff 范围=设计授权集合——§4 范围纪律通过）、F3-ARC-01（实现与设计一致、无未授权模式/依赖——§2 四接缝抽查 + 零新依赖）、F3-DRIFT-01（冻结 01 未动、02/03 哈希一致、QA-1 语义调整经 SA 裁决留痕——通过）、F3-RLS-01（TRD 专属——N/A，TRACK=brd 合法）、E2E 条件验收（已接入形态：本批选定场景 T3 53 例真 SDK 实跑、0 跳过、blocked=0——通过）。

## 6. 放行条件清单

**不适用（结论为 PASS，无放行条件）。** 合并整合由上游办理（develop 整合）；关注清单 §5.1–5.3 交编排者/上游裁决，不阻塞本 feature「待合并」登记。

## 7. 关口证据落盘

- 准入证据：`.eases/001-tools-foundation/checklists/admission-GATE3.json`（`gate=GATE3`、`conclusion=PASS`、`failed_items=[]`、`head_commit=e2a1bc7dca44810074bf0287e61df6ef4571fe8f`、`review_rounds_used=0` 首审，内嵌对 `docs/specs/001-tools-foundation`（worktree 模式、含本报告写入后指纹）的快照）。
- 写入后实跑 `python3 $EASE_ROOT/scripts/evidence_contract.py verify --root /Users/jon/opensource/MiniPiBot --file <admission-GATE3.json>`：结果 **OK a28ed9fa3a2dba23d66f1b9213982d8a1405ae18daa60dd1059cdd40bc89f819**（exit 0）。
- 本报告为 GATE3 唯一评审产物；未写 01/02/03/04，未触碰冻结工件。
