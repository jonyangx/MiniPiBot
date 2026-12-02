# 测试报告：001-tools-foundation 常规轮（F-TA-E）

> 工序 F-TA-E · MODE=EXECUTE · CHANGE_ID `001-tools-foundation` · TRACK `brd` · 风险档 Strict · DOMAIN_ID `001-tools` · 完整路径
>
> 执行环境：macOS（Darwin arm64）· Node `v26.13.1` · Pi SDK `1.7.0`（`package.json` 固定）· 代码工作路径 `/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/001-tools-foundation`（分支 `feature/001-tools-foundation`）· 实现 HEAD `1ddcf5f`（`1ddcf5f8aabe16bf8ea90bfc92261f2c4cd4b65f`），提交区间 `7dda314b..1ddcf5f` 共 6 提交（22814fa → ec66add → 3e69e75 → 80d5148 → c347cd6 → 1ddcf5f）· `node_modules` 就绪（未重装）。
>
> 输入哈希核对（执行前 `shasum -a 256`）：01-requirements.md `97746acb…038` ✓、02-architecture.md `ca6bb48a…f25` ✓、03-test-cases.md `8a3dd846…52f` ✓，与任务给定冻结值一致。
>
> 报告路径：`docs/specs/001-tools-foundation/04-test-report.md`（新建）。测试夹具新增 2 个文件（仅 test/ 目录，未改产品代码，未提交、未推送）：`test/agent/tool-discovery-tae.test.ts`、`test/chat/approval-dualtrack-tae.test.ts`。

## 1. 测试结论

**有条件通过。** 判据：

- 新增 12 个测试文件共 69 例（11 个 DA 新增文件 65 例 + TA 重点复核夹具 4 例）**全部通过**。
- 受影响既有回归定向 4 批 277 例：274 通过，3 失败——全部为基线签名复现（签名 #2/#3/#4），非新失败。
- T2 全量 `npm test`：**565 例 556 通过 / 4 失败 / 5 跳过**，4 失败与基线四签名逐项精确对应（同测试、同断言行、同失败形态），**四签名外零新失败**。
- 与基线 `7dda314`（500 例 491 通过 / 4 失败 / 5 跳过）对照：+65 例新增用例全部通过；失败集合不变。
- 条件项：四个基线签名带入终验关注清单（其中签名 #2 在隔离运行 3/3 必现、全量运行本轮亦复现，而 DA 全量汇报曾通过——flake 特征，终验轮重点观察）；T2 全量与 T3 真 SDK e2e 由 F-TA-F 无条件兜底复跑。

缺陷清单：**无新缺陷**（BUG-0 条）。四签名外无任何失败，无新增 BUG 记录；观察项 OBS-TAE-1（文案级，非缺陷）见 §5。

## 2. 档位执行说明

| 档位 | 判定 | 结果 | 耗时 |
|---|---|---|---|
| **T0 基础（必跑）** | 总是执行 | **执行**。① 新增 11 文件：`MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/agent/tool-catalog.test.ts test/agent/tool-invocation.test.ts test/chat/approval-managed.test.ts test/chat/session-history.test.ts test/chat/skill-catalog.test.ts test/chat/task-interaction.test.ts test/config/durable-write.test.ts test/infra/tool-audit.test.ts test/infra/tool-results.test.ts test/ops/cronjob-manage.test.ts test/ops/workflow-runs.test.ts` → 65/65 通过；② 受影响既有回归 4 批共 277 例（明细见 §4.1）→ 274/277，3 失败均为签名 #2/#3/#4 | 批①2.5s + 批②0.7s + 批③2.4s + 批④1.4s |
| **T1 冒烟（条件触发）** | **触发成立**：变更涉及启动装配/配置加载（`src/ops/serve.ts`、`src/chat/assembly.ts`、`src/agent/session.ts`、`src/chat/tool-assembly.ts`、`src/config/durable-write.ts`） | **执行**。`npm run build` PASS（tsc 干净，含新增夹具）。离线启动：临时 stateDir + `MINIPIBOT_WECOM_ENABLED=0` 启动 `src/index.ts`，8s 存活，日志 `wecom disabled; scheduler only`（无新增连接/常驻进程；darwin 沙箱 gate-only 降级为文档化预期行为）；SIGTERM 优雅退出 **exit 0**、无残留进程；终端冒烟 `node bin/minipibot.js chat`（`/status`+`/exit`）exit 0。备注：生产运行时路径要求 `<stateDir>/runtime`（`minipibot pi install`），临时目录未装时 fail-fast 报「Pi 运行时未安装」（首次尝试即此，属环境前置非缺陷）；冒烟按既有测试约定以 `MINIPIBOT_TEST_SDK=1`+`NODE_TEST_CONTEXT=1` 直连 node_modules（与 03 §2 受控环境口径一致） | build 2.3s + 冒烟 ~15s |
| **T2 全量回归（条件触发）** | **触发成立**：变更面广（24 个 src 文件，公共装配/审批/配置/调度跨模块传导；DA 汇报全量既有 3 失败提示回归风险） | **执行**。`MINIPIBOT_TEST_SDK=1 npm test`（洁净 HEAD，加夹具前跑，保证与基线/DA 数字可比）：565 例 **556/4/5**，4 失败全部=基线签名，5 跳过全部=环境缺工具（pdftotext ×4、p7zip ×1，与基线相同） | 10.2s |
| **T3 e2e（条件触发）** | **触发成立**：变更涉及端到端链路/服务装配（发现工厂接线 `createBotSession`/serve；AC-1/AC-2 P0 为真会话判据） | **执行**。`MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts test/agent/tool-discovery-tae.test.ts test/chat/approval-dualtrack-tae.test.ts`：49 例 48/1，唯一失败=签名 #1；真 SDK 离线会话（真实 `createBotRuntime`/`createBotSession` 装配、无网络）全绿 | 1.4s |

无跳过档位；无降级执行。T1 首次尝试以生产路径启动因临时 stateDir 无私有运行时而 fail-fast（见上备注），改按测试约定执行后通过——留痕非豁免。

## 3. 用例执行结果（对照 03-test-cases.md v1 定稿编号）

| TC（03 编号） | 层级 | 本轮证据 | 结果 |
|---|---|---|---|
| TC-01/04（目录四态/组配置/冲突/ID 稳定） | 集成 | `test/agent/tool-catalog.test.ts` 7 例：direct/deferred/off 投影、组 off 显式优先、授权交集 restricted、双来源 conflict 撤下、`claude_code` factory_only 可诊断不入投影、同 ID 重复注册拒绝 | ✅ 7/7 |
| TC-01/03/05（动态发现披露窄化·真 SDK 装配） | e2e 装配级 | **重点复核** `test/agent/tool-discovery-tae.test.ts` 1 例：deferred 未激活不入声明集合 → `tool_search` 同会话激活可见、稳定 ID 真实调用 1 次 → 撤权后旧会话守卫拒执行（0 新增）→ 激活请求宿主过滤不复活 → 重建不复活。取证口径：声明集合经 `getActiveToolNames()`（模型请求 tools 字段的来源集合；未拦截线上 payload） | ✅ 1/1 |
| TC-06/07/08/17（§3.1 审批双轨矩阵） | 集成 | `test/chat/approval-managed.test.ts` 8 例（单卡 command/script 基线、session/always 增量恰 1、managed 裸命令 0/0/0、旧→新、新→旧、新→新、落空越权、执行闭包）+ **重点复核** `test/chat/approval-dualtrack-tae.test.ts` 3 例（旧→旧 mount→command、旧→旧 script→task、task 卡 session/always 裸与带 ID 固定拒+作用域持久写入 0）——**四向齐备** | ✅ 11/11 |
| TC-06/10/13/14（调用/审计/三处门/RQ 矩阵） | 集成 | `test/agent/tool-invocation.test.ts` 7 例：审计三事件唯一终态、免审 not_applicable、三处前置失败授权写入增量 0、managed 显式批准恰 1、拒绝 0、超阈值转产物、dispatch_intent 遗留恢复幂等、degraded/settlement_pending 可辨 | ✅ 7/7 |
| TC-10/13（持久审计契约） | 集成 | `test/infra/tool-audit.test.ts` 8 例 + `test/config/durable-write.test.ts` 3 例：eventId 幂等/冲突、残缺尾截回、小限额轮转、sync 边界 uncertain、坏行跳过按调用 ID 对账、完整写入 committed/暂存失败零触碰 | ✅ 11/11 |
| TC-12（产物分页/越权/过期/额度） | 集成 | `test/infra/tool-results.test.ts` 6 例：8KiB 分页码点边界、跨主体/Bot 零数据不泄漏路径、expired 区分空页、总额度 truncated、伪造令牌 invalid_cursor、purge 按授权 | ✅ 6/6 |
| TC-15/16（既有工具/编码委派迁移） | e2e/集成 | 既有 `test/assembly.test.ts`、`test/e2e.test.ts`、`test/chat/coding-agent.test.ts`、`test/tools/bash.test.ts`、`test/tools/coding-exec.test.ts`（T2/T3 内）全绿 | ✅ |
| TC-17（工作单/沙箱/A2A 旧入口） | 集成 | `test/chat/task-workorder.test.ts` 15 例：14 通过，**1 失败=签名 #2**（见 §5 对照表）；`test/tools/coding-sandbox.test.ts` 2 失败=签名 #3/#4；`test/channel/a2a-server.test.ts`（T2 内）通过 | ⚠️ 3 失败均基线签名 |
| TC-18（附件入口矩阵） | e2e | 既有 `test/channel/attachments*.test.ts`、`test/channel/attachment-document/reading.test.ts`（T2 内）全绿 | ✅ |
| TC-19/28/32（新旧数据兼容/持久化故障） | 集成 | `test/config/config.test.ts`、`test/config/runtime-config.test.ts`、`test/ops/recovery.test.ts` 全绿；durable-write/workflow-runs 新增用例覆盖 §3.4 提交边界 | ✅ |
| TC-20/21（技能目录/版本管理） | 集成 | `test/chat/skill-catalog.test.ts` 4 例：skills_list 分页过滤、skill_view 8KiB 分页+指纹+穿越/敏感拒、无人审四项全拒 0 写入、install 指纹绑定+archive 消失不可跑；既有 `skill-versions/skill-install/skill-reflection` 全绿 | ✅ |
| TC-22（历史检索作用域） | 集成 | `test/chat/session-history.test.ts` 4 例：本作用域命中+坏条跳过+空词 invalid_input、跨主体/跨 Bot 零泄漏、cursor 续读轮转失效、chat.old 快照+4MiB 扫描预算 | ✅ 4/4 |
| TC-23/24（RQ-01 澄清/Todo） | 集成 | `test/chat/task-interaction.test.ts` 5 例：答复恰一次不可变、他主体/过期零副作用、显式 resume 恰一次+dispatching 状态机、expectedRevision CAS 并发最多 1、重启原 ID/修订一致+完成清理 | ✅ 5/5 |
| TC-25/27/28/29/31/32（模型侧定时+重试 RQ-02） | 集成 | `test/ops/cronjob-manage.test.ts` 6 例 + `test/ops/workflow-runs.test.ts` 7 例（试跑绑定修订、未试跑无法启用、目标越权拒、5 分钟补跑窗口、暂停/恢复/移除/取消草稿/取消运行、确定失败显式确认恰 1、认领同发生键一次、投递状态机 §3.4、认领存储失败 not_sent、启动恢复 unconfirmed、每任务 20 条保留） | ✅ 13/13 |
| TC-26（补跑窗口/DST/投递边界） | 集成 | `test/ops/workflow-scheduler.test.ts`（既有，T0 批③/T2 内）全绿；5 分钟恰达边界与投递 §3.4 由 cronjob-manage/workflow-runs 新增用例覆盖 | ✅ |
| TC-30（NFR-1 惰性装配） | 集成 | T1 冒烟日志：启动 RSS ~76MB、`wecom disabled` 无新增连接；`test/assembly.test.ts`/e2e 工具可见性断言全绿。设备 RSS 基线差分属 Q-3 设备签收，不在本轮 | ✅（设备项另签） |
| NFR-6（T2/T3 命令与证据记录） | — | §2 命令、Node/SDK 版本、平台、退出码、通过/失败/跳过数、替身边界均记录；核心 AC 无以跳过签收（5 skip 均为 pdftotext/p7zip 环境工具缺席的既有环境用例） | ✅ |

合计（本轮直接执行的可自动化用例）：新增 65 + 重点复核 4 + 定向回归 277 + T3 命令集增量复跑；T2 全量 565 例总口径见 §4。

## 4. 回归结果

### 4.1 T0 定向回归明细

| 批次 | 套件 | 用例数 | 通过 | 失败 |
|---|---|---|---|---|
| ① 新增 11 文件 | tool-catalog / tool-invocation / approval-managed / session-history / skill-catalog / task-interaction / durable-write / tool-audit / tool-results / cronjob-manage / workflow-runs | 65 | 65 | 0 |
| ② 审批/会话/配置 | approval、brd006、task-workorder、agent/session、agent/model-work-budget、agent/tool-breaker、infra/logger、config/runtime-config | 79 | 78 | 1（签名 #2） |
| ③ 门禁/沙箱/调度/装配/CLI | coding-sandbox、coding-exec、exec-reviewer、ops/scheduler、ops/workflow-scheduler、ops/doctor、assembly、cli、chat/router、chat/commands、chat/model-commands | 94 | 92 | 2（签名 #3/#4） |
| ④ 技能/编码/记忆/任务链 | skill-versions、skill-install、skill-reflection、coding-agent、chat/memory、task-trace、task-performance、task-acceptance、recovery、tools/bash、script-shell、config/config | 104 | 104 | 0 |

收窄依据：批次按 DA 变更文件清单（24 个 src 文件）与受影响接缝圈定（审批/装配/会话/配置/调度/门禁/技能/任务链），覆盖任务指定的最低集合（`test/chat/approval*`、`test/agent/*`、`test/infra/tool-*`、`test/config/durable-write`、`test/ops/workflow-runs`、`cronjob-manage`）并外扩至全部接缝邻接套件。

### 4.2 T2 全量

- 命令：`MINIPIBOT_TEST_SDK=1 npm test`（= `node --test test/` 全套件），HEAD `1ddcf5f` 洁净树（夹具加入前）。
- 结果：**565 例，556 通过 / 4 失败 / 5 跳过**（10.2s；退出码 1，由 4 个已知失败导致）。
- 通过率：556/565 = 98.4%；失败全部为基线签名（§5 对照表），**新增失败 0**。
- 跳过 5 项与基线完全一致：pdftotext 不可用 ×4（PDF 文本层真提取）、p7zip 未安装 ×1（7z 归档）——环境性，非本变更产物。
- 与 DA 汇报对照：DA `npm test` 565 例 557/3/5（其全量中签名 #2 通过）；本轮 556/4/5（签名 #2 失败）。差异仅签名 #2 的 flake 两态，无其他差异。
- 与基线 `7dda314` 对照（03 §2 记录：500 例 491/4/5）：+65 例全部通过；失败签名集合一致。

## 5. 基线四签名对照表（实现 HEAD 重跑）

| # | 基线签名（03 §2） | 本轮复现位置与形态 | 重现？ | 相关性与 AC 影响 |
|---|---|---|---|---|
| 1 | `test/channel/wecom.test.ts:159/225`：期望 `/已启用/`，实际要求先 `/schedule test` 完成试跑 | **复现**。`wecom.test.ts:225`：actual `ℹ️ 请先描述定时任务并发送 /schedule test 完成试跑。` vs expected `/已启用/`（T2 与 T3 命令集均复现） | ✅ | 企微宿主命令启用确认链路（**AC-8/9**）。断言仍按旧预期（直接 enable），实现语义为「未试跑不可启用」的故意门禁；本区间 `workflow-scheduler.ts`/`serve.ts` 的修改（运行认领/投递状态机）未改变试跑门禁语义，失败形态与基线逐字一致。**带入终验关注清单**（终验轮 T2/T3 必跑复核；测试期望与实现的裁决交编排者/DA 定夺） |
| 2 | `test/chat/task-workorder.test.ts:352/359`：第 3 单期望出卡或失败，实际上一单仍待批准（overlap 拒） | **复现**。`:359`：actual `⚠️ 本会话已有未完成工作单 …-003（待批准，阶段 0/3）…` vs expected `/需要你的确认\|失败/`。隔离整文件 3/3 必现；T2 全量本轮失败（DA 全量曾通过） | ✅（flake 两态） | 旧工作单迁移与最近 10 单限额（**AC-4**）。失败为同一测试同一断言行；同文件其余 14 例（含一次性语义、重叠拒绝、resume、/stop）全绿。疑点：限额测试循环内前序 pending 未按预期被 deny 清场时，第 3 单命中重叠拒绝文案（该文案本身是正确行为路径，疑测试夹具时序假设）。**带入终验关注清单**并建议终验轮多次采样 |
| 3 | `test/tools/coding-sandbox.test.ts:169/186`：期望遮蔽 argv 含 `${sandboxAlias(roGrant)}/id_rsa_old`，实际缺失 | **复现**。`:186`：`actual: false, expected: true` | ✅ | 工作区敏感遮蔽（**AC-2/4**）。`tools/coding-sandbox.ts` 不在本区间变更文件内（git diff 证实），失败与实现提交无代码交集；BRD-006 起沙箱授权存储迁至 `config.json sandbox.grants`（O-2 口径），疑夹具仍读旧存储位置的陈旧期望。**带入终验关注清单**（建议 DA 在缺陷修复预算内核对夹具与 O-2 存储口径的一致性） |
| 4 | `test/tools/coding-sandbox.test.ts:231/239`：同 host 两次授权 `/ext/g-*` 别名不同 | **复现**。`:239`：actual `/ext/g-180k18` vs expected `/ext/g-19kdoz` | ✅ | 既有挂载授权别名稳定性（**AC-2/4**）。同上，代码不在本区间变更内；别名派生含随机分量，断言对同 host 二次授权的别名恒定性期望与实现派生策略不一致（基线即如此）。**带入终验关注清单** |

签名对照结论：4/4 重现、0 新增失败、0 豁免（失败与跳过均如实记录，无基线豁免诉求）。

## 6. 缺陷清单

**无新缺陷（BUG-0 条）。** 四签名外零失败；四签名本身为基线（`7dda314`）既有失败，非本变更引入，按任务要求逐签名记录于 §5 并带入终验关注清单，修复裁决交编排者（缺陷修复预算 0/2 未动用）。

### 观察项（非缺陷）

| 编号 | 描述 | 复现 | 判定 |
|---|---|---|---|
| OBS-TAE-1 | 撤权后（宿主 `deferredNames()` 已收窄），SDK `tool_search` 的回执文本不感知宿主激活过滤，仍返回「Loaded 1 tool … tae_probe available from your next call」；但行为面受控：该工具**未**进入声明集合（`getActiveToolNames()` 不含），宿主守卫拒其执行（后端 0 次） | `test/agent/tool-discovery-tae.test.ts` 撤权分支（夹具内注释 OBS-TAE-1） | 回执文案与实际声明状态不一致，无越权面（声明+执行双受控），不构成 AC-1/AC-2 违反；不建议单独修复轮，可随 DA 后续顺手将过滤计数回传 SDK 或在守卫回执中说明。已留痕供终验轮知悉 |

## 7. 未执行/无法验证用例及原因

- **Q-1 真实企微**（WebSocket 真连接、真投递回执）：无授权 Bot 环境，不在本轮（03 §2 待签收项；fake transport 链路已按 T3 覆盖）。
- **Q-2 外部服务与写入**（外部 CLI 真实回执、A2A 真远端、真实 MCP/浏览器）：按 D3/D4 受控替身验证宿主边界，真实动作留对应批次签收。
- **Q-3 Pi 4 设备签收**（TC-30 的 RSS/SD 写入/残留进程设备实测）：无目标设备，本轮仅记录本机启动 RSS ~76MB 与「无新增常驻进程」装配证据。
- **TC-11 的活体断连/真实进程退出分支**：以受控闩锁与恢复幂等用例（tool-invocation 恢复矩阵、workflow-runs 启动恢复）等价覆盖，真进程崩溃注入留终验轮按需。
- **TC-26 的真实 DST 转换日历夹具**：既有 `workflow-scheduler.test.ts` 时区/补跑夹具覆盖（全绿），独立真实 DST 日历夹具未在本轮单列。
- 以上均不属「无法验证的缺陷」；对应 AC 判据由等价自动化用例与既有套件提供，核心 AC 无跳过签收。

## 8. 重点复核取证结论（根会话指定两项）

1. **AC-1 动态发现披露窄化**：真 SDK 装配夹具（`test/agent/tool-discovery-tae.test.ts`，`createBotRuntime`+`createBotSession`+SDK `createToolSearchExtension` 经宿主受限 API 接线）取证通过——未激活 deferred 工具不入模型声明集合；`tool_search` 搜索后同会话激活可见并以稳定 ID 真实执行 1 次；撤权后旧会话持旧声明直达执行被宿主守卫拒绝（后端新增 0）；激活请求被宿主过滤不复活；重建会话不复活。声明目录中未激活工具不出现于模型请求 ✓、激活后可见 ✓、宿主守卫兜底 ✓。
2. **审批双轨四向替换矩阵（§3.1）**：`approval-managed.test.ts`（8 例）+ 新夹具 `approval-dualtrack-tae.test.ts`（3 例）合并取证——旧→新、新→旧、新→新、旧→旧（mount→command、script→task）四向齐备；受管卡裸命令查询回执（执行 0/作用域写入 0/TTL 不刷新）、A 归属失效输入（显式 ID/quote）对 B 恒为 0 影响、老路径当前卡基线行为照旧（直接结算+作用域增量恰 1）全部有断言且通过；task 卡 session/always（裸与带 ID）固定拒、pending 保留、持久作用域写入 0、随后裸 `/approve` 整单启动恰 1。

## 9. 交付与边界

- 本轮只做测试执行与报告：未改产品代码、未修缺陷、未提交、未推送；唯一写入目标为本报告 + 2 个 test/ 夹具文件（`test/agent/tool-discovery-tae.test.ts`、`test/chat/approval-dualtrack-tae.test.ts`，均通过 `tsc --noEmit` 与运行验证）。
- 缺陷修复预算：0/2（未动用）。终验轮（F-TA-F）将无条件复跑 T2 全量与 T3 真 SDK e2e，并对 §5 四签名逐项采样复核（重点：签名 #2 flake 两态）。


## 10. 终验轮（F-TA-F）

> 覆盖提交：本 feature 最终代码提交 `1ddcf5f`（完整 SHA `1ddcf5f8aabe16bf8ea90bfc92261f2c4cd4b65f`；区间 `7dda314b..1ddcf5f` 六提交：22814fa → ec66add → 3e69e75 → 80d5148 → c347cd6 → 1ddcf5f），其后本 feature 无新代码提交；另有 2 个 TA-E 夹具文件**未提交（untracked）**：`test/agent/tool-discovery-tae.test.ts`、`test/chat/approval-dualtrack-tae.test.ts`（本轮在工作树内原样保留，未改动、未提交、未推送）。终验结论：**有条件通过**（四签名关注清单带入 GATE3，均为基线遗留/测试资产问题，零新缺陷 BUG-0）。

### 10.1 执行环境与前置核对

- 代码工作路径 `/Users/jon/opensource/.ease-worktrees/MiniPiBot/feature/001-tools-foundation`（分支 `feature/001-tools-foundation`），本轮全部构建/测试命令在该工作树执行；文档路径（唯一写入目标）`docs/specs/001-tools-foundation/04-test-report.md`（常规轮 §1–§9 逐字保留，仅追加本节）。
- macOS（Darwin arm64）· Node `v26.13.1` · Pi SDK `1.7.0` · `node_modules` 就绪（未重装）。
- 输入哈希复核（执行前 `shasum -a 256`）：01-requirements.md `97746acb…038` ✓、02-architecture.md `ca6bb48a…f25` ✓、03-test-cases.md `8a3dd846…52f` ✓——与任务给定冻结值一致。
- 工作树核对：HEAD `1ddcf5f` ✓；`git status` 仅 2 个 untracked TA-E 夹具（与任务给定一致）。签名相关文件区间改动核对（`git log 7dda314..1ddcf5f`）：四签名文件中仅 `src/ops/workflow-scheduler.ts` 在区间内被修改（1ddcf5f，运行认领/投递状态机）；`test/channel/wecom.test.ts`、`test/chat/task-workorder.test.ts`、`test/tools/coding-sandbox.test.ts`、`tools/coding-sandbox.ts` 均不在区间变更内（后三者最后修改于基线 `7dda314`，即 BRD-006 R6 提交自身）。

### 10.2 档位执行（T0/T2/T3 + build 复核）

| 档位 | 执行 | 命令 / 范围 | 结果 | 耗时 |
|---|---|---|---|---|
| T0 基础 | 由 T2 全量承载（最小充分，无单独重跑必要） | 受影响套件（DA 新增 11 文件 65 例、TA-E 重点夹具 4 例、常规轮全部定向回归套件）均包含于下方 T2 全量 569 例 | 65 新增例 + 4 夹具例在全量内全部通过 | — |
| **T2 全量回归（必跑）** | 实跑 | `MINIPIBOT_TEST_SDK=1 npm test`（全套件；工作树此时含 2 个 TA-E 夹具，总例数 569 = 常规轮 565 + 夹具 4） | **569 例 561 通过 / 3 失败 / 5 跳过**（exit 1，由 3 个已知签名失败导致）。3 失败 = 签名 #1/#3/#4（**签名 #2 本轮全量通过**）；5 跳过与基线一致（pdftotext ×4、p7zip ×1，环境性）；新增 DA 65 例与 TA-E 4 例全绿 | 10.2s |
| **签名 #2 多采样（任务指定）** | 实跑 ×3 | `MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/chat/task-workorder.test.ts`（隔离整文件） | **3/3 失败**（每轮 15 例 14 通过 / 1 失败；失败均在 `task-workorder.test.ts:352`「持久化限额：每 chatKey 保留最近 10 份」→ 断言 :359，actual = 重叠拒绝文案「⚠️ 本会话已有未完成工作单 …-003（待批准，阶段 0/3）…」vs expected `/需要你的确认\|失败/`） | 每轮 ~0.27s |
| **T3 真 Pi SDK 离线 e2e（必跑）** | 实跑 | `MINIPIBOT_TEST_SDK=1 node --experimental-strip-types --test test/e2e.test.ts test/assembly.test.ts test/cli.test.ts test/channel/wecom.test.ts test/ops/workflow-scheduler.test.ts test/agent/tool-discovery-tae.test.ts test/chat/approval-dualtrack-tae.test.ts`（7 文件 53 例 = 常规轮 T3 的 6 文件 49 例 + 任务指定新增 `test/ops/workflow-scheduler.test.ts` 4 例） | **53 例 52 通过 / 1 失败 / 0 跳过**；唯一失败 = 签名 #1；重点两项全绿（`tool-discovery-tae` 1/1、`approval-dualtrack-tae` 3/3，含四向替换矩阵与 task 卡作用域固定拒）；真 SDK 离线会话（真实 `createBotRuntime`/`createBotSession` 装配、无网络）全链路 | 1.4s |
| **`npm run build`（复核）** | 实跑 | `npm run build`（tsc --noEmit） | **PASS**（exit 0，类型检查干净） | 1.8s |

无跳过档位、无降级执行方式：T2/T3/build 均按任务给定原命令实跑。

### 10.3 签名 #2 两态分布（终验采样 + 两轮全量对照）

| 运行形态 | TA-E 常规轮 | 本轮（TA-F） |
|---|---|---|
| 隔离整文件 | 3/3 失败 | 3/3 失败（同一测试 `:352`、同一断言 `:359`、同一 actual 形态） |
| T2 全量 | 失败（556/4/5） | **通过**（561/3/5） |

- 隔离两轮合计 **6/6 必现失败**；全量两态均出现过（DA 汇报通过、TA-E 失败、TA-F 通过）。定性不变：**夹具层时序/结算假设问题**——重叠拒绝文案「本会话已有未完成工作单（待批准）」本身是正确产品行为路径（同 chatKey 单活动工作单不变量），疑为循环内前序 pending 的 `/deny` 结算与下一条 `/task run` 之间的记录状态落定时序假设不成立（`listWorkOrders` 按 `createdAt` 降序，夹具读取的 `[0]` 确为最新记录，读取口径无误）；同文件其余 14 例（含一次性语义、重叠拒绝显式用例、resume、/stop）全量内全绿；文件不在本区间变更内。
- **AC-4 影响面**：工作单「最近 10 份」保留上限在通过态下验证有效（最终断言 `length === 10` 通过），限额逻辑本身无失败证据。
- 处置建议：归入测试资产维护（夹具修复轮），裁决与预算交编排者；不建议带病合入（隔离必现）。

### 10.4 四签名对照表（终验轮逐签名）

| # | 签名 | 终验复现 | 相关性与根因核对（本轮新增证据） | AC 影响 | 结论 |
|---|---|---|---|---|---|
| 1 | `test/channel/wecom.test.ts:159`（断言 :225 期望 `/已启用/`） | **复现**（T2 与 T3 均复现；actual =「ℹ️ 请先描述定时任务并发送 /schedule test 完成试跑。」） | 区间内仅 `src/ops/workflow-scheduler.ts` 被修改（1ddcf5f 运行认领/投递状态机），测试文件未改、失败形态与基线逐字一致。「未试跑不可启用」为 BRD-008 §4.7/AC-8 的**故意门禁**，新套件 `test/ops/cronjob-manage.test.ts`（含「未试跑无法启用」）与 `test/ops/workflow-runs.test.ts`（试跑绑定修订）已按新语义覆盖且全绿（T2 内）；旧测试断言沿用旧 UI 流程预期（直接 enable 即已启用），属**陈旧期望** | AC-8/9：试跑门禁语义由新用例正向覆盖 ✓；旧断言不构成实现缺陷 | **基线遗留**（测试期望未随 BRD-008 试跑门禁更新），待上游处置 |
| 2 | `test/chat/task-workorder.test.ts:352/359` | 本轮全量**未复现**（通过）；隔离采样 3/3 复现（§10.3） | 文件不在区间变更内；失败文案为正确行为路径；夹具层时序假设问题（deny 清场 → 记录落定） | AC-4：限额逻辑在通过态验证有效；同文件其余 14 例全绿 | **基线遗留 · flake 两态**（隔离必现 6/6 / 全量两态），待上游处置 |
| 3 | `test/tools/coding-sandbox.test.ts:169/186`（R2 遮蔽 argv 缺 `${sandboxAlias(roGrant)}/id_rsa_old`） | **复现**（T2） | **TA-E 的 O-2 存储口径假设经核实不成立**：夹具授权存储断言已按 BRD-006 R6 config.json 口径迁移（`tools/coding-sandbox.ts` 实读确认 `readRuntimeSection`/`updateRuntimeSection`；`test/chat/brd006.test.ts` 的「always 进 config.json `sandbox.grants` 而非 approval.always」用例本轮通过——存储迁移另有正向覆盖）。**实际根因（本轮实锤）**：夹具以**原始路径**计算 `sandboxAlias(roGrant)`，实现按 **realpath 解析后** host 计算别名——macOS `os.tmpdir()` 返回 `/var/folders/…`（符号链接 → `/private/var/folders/…`），两者 realpath 不同 → 哈希后缀不同 → 别名不匹配（本轮实测 `sandboxAlias(raw)=/ext/…-y5h8p5` ≠ `sandboxAlias(real)=/ext/…-i51sxp`）。Linux（Pi 目标平台）tmpdir 通常无符号链接，预期可通过（推断，未实测） | AC-2/4：遮蔽与别名派生机制本体由同文件其余断言覆盖且全绿（R1、R2 四层顺序、R4、R5、request_workspace_mount 均通过）；失败为**平台敏感的陈旧断言**，非遮蔽功能缺陷 | **基线遗留**（平台敏感陈旧夹具断言），待上游处置 |
| 4 | `test/tools/coding-sandbox.test.ts:231/239`（同 host 恒定别名） | **复现**（T2；actual `/ext/g-1hjac9` vs expected `/ext/g-1j3400`） | 同 #3 根因：断言比较 `sandboxAlias(grantDir)`（原始路径）与 `grant()` 记录的 `rule.sandbox`（realpath 路径）；别名恒定性本身成立（同一 resolved host 派生同一别名），失败在**比较口径**而非派生逻辑 | AC-2/4：同 #3；授权机制本体（once/session TTL、always 持久化跨实例、RW 覆盖 RO、黑名单、cap）逻辑在失败点之后的断言未及执行，其持久化路径由 `brd006` 套件正向覆盖（本轮通过） | **基线遗留**（同 #3），待上游处置 |

签名对照结论：#1/#3/#4 本轮全量复现、#2 全量未复现但隔离 3/3 复现；**四签名外零新失败**。四签名均判定为基线（`7dda314`）既有的测试资产问题，与本区间六提交无代码因果，**不计本 feature 缺陷**；关注清单带入 GATE3，测试期望上游处置裁决交编排者。

### 10.5 新失败 / BUG 清单

无（BUG-0）。T2 569 例中 3 例失败全部命中已知签名；T3 53 例中 1 例失败 = 签名 #1；四签名外任何套件零失败。缺陷修复预算 0/2 未动用。

### 10.6 覆盖提交与未提交状态（交编排者）

- 实现代码覆盖：HEAD `1ddcf5f8aabe16bf8ea90bfc92261f2c4cd4b65f`（区间 `7dda314b..1ddcf5f` 六提交），其后无新代码提交——本轮 T2/T3 覆盖本 feature 最终代码提交。
- 测试资产：2 个 TA-E 夹具文件**未提交（untracked）**，本轮全部命令在含这两文件的工作树状态执行，结果已计入 569/53 总口径。**待编排者安排 DA 证据提交轮**；GATE3 以含夹具的提交为准（届时本节覆盖提交号由编排者更新，测试结果对未提交状态有效）。

### 10.7 终验结论

**有条件通过。** 判据：

1. `npm run build` PASS；T2 全量 569 例 561/3/5（+65 新增例与 +4 夹具例全绿，3 失败 = 签名 #1/#3/#4，5 跳过 = 既有环境项）；T3 真 SDK 离线 e2e 53 例 52/1/0（唯一失败 = 签名 #1；根会话指定重点两项 `tool-discovery-tae` 1/1、`approval-dualtrack-tae` 3/3 全绿）。
2. 零新缺陷（BUG-0）：四签名均为基线既有失败，逐签名核对确认与本区间变更无代码因果（#1 陈旧 UI 断言 vs AC-8 故意门禁（新套件已正向覆盖）；#2 夹具时序假设、两态 flake；#3/#4 macOS tmpdir realpath 符号链接差异下的平台敏感陈旧断言——O-2 存储口径假设经核实不成立，夹具存储断言已在 config.json 口径且迁移路径另有正向覆盖）。
3. 条件项（带入 GATE3 关注清单）：四签名的测试期望上游处置交编排者裁决（均建议归入测试资产维护，不动用缺陷修复预算 0/2）；签名 #2 隔离必现（6/6）建议随夹具处置轮一次性修复；2 个 TA-E 夹具未提交，待证据提交轮后由编排者更新覆盖提交号。
4. 待签收边界沿常规轮 §7 既有记载（Q-1 真实企微、Q-2 外部真实动作、Q-3 Pi 4 设备实测），本轮无新增无法验证项。

### 10.8 降级留痕与局限说明

- 降级：无（T2/T3/build 按任务原命令实跑，无豁免）。
- 局限：#3/#4 的「Linux 下可通过」为推断（本机为 macOS，未在 Linux 实测）；其余沿常规轮 §7 既有边界，本轮无新增。
- 测试执行日志（本机临时目录，非项目写入）：`/var/folders/ny/sl3tct6s4p9789fk4xsytd_r0000gn/T/ta-final.mbKnvh9l/`（t2-full.log / tw-sample-1..3.log / t3-e2e.log / build.log）。
