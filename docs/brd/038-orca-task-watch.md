# BRD-038：Orca 任务分任务跟踪监控（提交 → 跟进 → 终态即停）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-21；优先级 P1）——P0 跟踪通道 + P1 静默期有界化 |
| 日期 | 2026-12-21（提出并实现） |
| 来源 | 用户反思（2026-12-21）：「提交orca任务并执行任务，minipibot无法构建监控orca任务进展」；用户拍板口径：「minipibot可以分任务跟进并监控，任务结束后停止」 |
| 目标用户 | 管理员企微单聊（经 orca skill 委派 Orca 任务的用户）；无新增模型工具面 |
| 需求一句话 | 桥从「邮箱事件单通道」扩为「邮箱事件 + 按任务跟踪差分」双通道：orca_exec 派出任务即进入发现窗口注册跟踪，跟踪期差分 worker 状态并主动探测 agentWait，终态推送后注销停止，无跟踪任务零开销。 |
| 架构边界 | 仅扩展 `src/ops/orca-bridge.ts`（跟踪通道）+ `tools/orca-cli.ts`（mutation 注记回调）+ assembly/serve 装配各一行；**不加**配置键（常量：窗口 30min/心跳 10min/僵尸 6h）、不加常驻进程、不动装配不变量与审批语义；Orca 侧零改造 |
| 关联 | BRD-037（桥本体，本 BRD 修订其 §5「状态全景由模型按需查询」边界）、`skills/orca`（orca-tasks 拉查询仍保留）、BRD-031（证据纪律） |

---

## 1. 根因（2026-12-21 真机实证，全部可复核）

- **RC1 结构根因**：Orca 无推送式进展 API（agent-context v1.4.316 全 442 命令无 events/watch/stream/subscribe）；观察面只有邮箱（事件）与 list/show/read（拉取状态）。
- **RC2 邮箱事件仅四类**：实测 inbox = `ask`/`escalation`/`status`（卡住事件，实测仅 modelWait retrying 形态）/`worker_done`——「正在正常执行」不产生任何邮箱事件，静默期是 BRD-037 邮箱单通道设计的结构性盲区（非缺陷）。
- **RC3 agentWait 无限静默盲区**：schema 明示 `observation.agentWait` 是 `worker-show` 的**探测字段**（"An absent field means it never looked"），不是邮箱事件——worker 停在只有人能答的 prompt 上时桥轮询邮箱永远看不到。
- **RC4 事件完备性无自证**：abandon/crash 形态的终态可能无 worker_done 邮件；worker-list/task-list 是持久状态真相，桥不读。
- **RC5 拉路径事实上不通**：模型无触发时机、用户不知道能问——「按需查询」是纸面能力。
- **RC6 数据边界**：邮箱行与 worker-list 行均无时间戳字段——「已运行多久」只能桥自记。

## 2. 方案（P0 按任务跟踪通道）

生命周期：**提交感知 → 窗口发现注册 → 跟踪期差分监控 → 终态结算即注销 → 零任务零开销**。

1. **R1 提交感知**：`orca_exec` 提交变更类命令（`worker-start`/`dispatch`）出审批卡前调 `noteMutation()`（OrcaExecOptions.onMutation 回调，assembly `orcaMutationNote` 注入、serve 转发桥 handle）。注记在 await 审批**之前**（`ApprovalGate.request` 返回收据无法区分批准/拒绝；30min 窗口覆盖常规批准延迟——隔夜批准为已知边界，见 §5）。
2. **R2 窗口发现注册**：距最近 mutation <30min 时，tick 增一次 `worker-list --json --full --limit 100`；新 dispatch（未跟踪、未终态）→ 注册进跟踪表（dispatchId/taskId/runId/registeredAt；title 经 `task-list --run` 补，每 tick ≤2 次调用，taskId→title 内存缓存 ≤256）。发现式注册不依赖工具侧返回 JSON（审批执行链跑出的 dispatch 工具拿不到）。
3. **R3 跟踪期差分**：仅对跟踪表任务：worker-list 差分（单次调用/轮）；状态分类宽松 fail-open（known 终态集 succeeded/failed/…，未知值按在途续跟）；**agentWait 主动探测**——在途任务按注册时刻排序取前 4（`worker-show --json`），`observation.agentWait` 非 null → 高优卡（evidence 脱敏截断 + 答复指引），同一等待期只推一次，null 复位；absent 按「未探测」不计（schema 明示 absent ≠ 没在等）。
4. **R4 终态结算（双通道去重，key=dispatchId）**：邮箱 `worker_done` payload 自带 dispatchId/taskId/outcome——命中跟踪表即结算（全卡已推，差分不再推）；差分先发现终态 → 进 pending 队列**延迟 2 tick** 结算给邮箱让路，邮箱未到才推简卡（成功含耗时=终态时刻−registeredAt；失败含 Orca 原文状态 + worker-read 排障指引）。
5. **R5 结算即注销**：终态卡推送后从跟踪表移除并落盘——该任务不再查询；跟踪表清空且无发现窗口 → tick 回到纯邮箱轮询（状态面查询归零，「任务结束后停止」的落地形态）。
6. **R6 持久化与恢复**：跟踪表 + lastMutationAt 进 `orca-bridge.json`（0600 原子写已有）——重启继续跟未完任务；跟踪行连续 3 tick 从 worker-list 消失 → `task-list --run` 核查（completed → 成功结算；否则）推「跟踪丢失」卡并注销。

## 3. 方案（P1 静默期有界化）

1. **心跳汇总卡**：跟踪表有在途且 >10min 无任何 orca 推送（含邮箱通道，`lastPushAt` 内存态）→ 一张合并卡（在途 N · 各 title 截 40 + 已运行分钟——补 RC6）；跟踪清空自然停止。
2. **僵尸兜底**：在途注册超 6h → 每任务一次「长时间无进展」卡（worker-read 排障 / worker-stop 终止指引；**不自动停**）。
3. **预期管理**：orca_exec promptGuidelines 补「派出后宿主桥自动跟进推送进展」。

## 4. 验收

- `test/ops/orca-bridge.test.ts` 增跟踪通道用例全绿：窗口发现注册 / 差分终态延迟结算（邮箱未到）/ 邮箱结算免重推 / agentWait 推一次与 null 复位 / 零任务零开销（worker-list 不被调用）/ 僵尸卡一次 / 心跳卡 / 丢失注销 / 跟踪表跨重启持久。
- `npm run build` 干净；全量 `npm test` 基线不回退。
- 端到端（真机 Orca 运行时）待上机复验：worker-start 派出 → 注册卡未推（预期静默）→ 终态推送 → 跟踪清零。

## 5. 边界与已知限制

- 隔夜批准的审批卡：执行发生在 30min 发现窗口之外 → 该 dispatch 不注册跟踪（邮箱通道仍推送终态；用户可 orca-tasks 拉查询）。后续可由审批 onOutcome 结算点二次注记收窄。
- 差分简卡与迟到的 worker_done 全卡理论上可能先后各推一张（邮箱迟到 >2 tick 时）；信息互补非重复，实测罕见。
- `agentWait` 探测预算 4 次/轮：>4 在途时按注册时刻取最老 4 个，其余轮次轮换不做（并行度缺省 2，实际难触及）。
- worker-list 分页上限 100（newest first）：>100 worker 时老跟踪行会「假性消失」→ 走丢失核查路径（task-list 兜底定性），不误推终态。
- 心跳节拍与轮询共用 `orca.bridgePollMs`（60s）；Orca 不可达 tick 整体静默（跟踪不清零、不误结算）。
