# BRD-010 run-state.json 退出 config.json：恢复独立文件（配置收敛范围修正）

| | |
|---|---|
| 状态 | **方向已拍板（用户 2026-12-04 裁定：run-state.json 不并入 config.json）；草案待排期实现** |
| 日期 | 2026-12-04 |
| 来源 | 用户对 BRD-006 R6 已落地行为的复审裁定（六状态段合并中，唯独 run-state.json 退出） |
| 范围 | `src/ops/recovery.ts`（读写恢复独立文件）、`src/config/runtime-config.ts`（移除导入 + 反向迁移）、`test/config/runtime-config.test.ts` 与 recovery 相关测试、AGENTS.md / env 表口径 |
| 需求一句话 | 把进程生命周期遥测（run-state.json）从 config.json 的 `runtime.runState` 段拆回独立文件 `<stateDir>/run-state.json`，恢复「遥测 fail-open、配置 fail-closed」的故障域分离；**其余五个状态段（approval.always / sandbox.grants / pairing / models.enabled / reflection.state）维持合并不动**。 |

## 1. 背景

BRD-006 R6 已把六个状态文件并入 `<stateDir>/config.json`（`src/config/runtime-config.ts` 的 `migrateLegacyConfig`，含 `run-state.json → runtime.runState`，runtime-config.ts:15/34/137-139；读写点 `src/ops/recovery.ts:82-103`）。用户复审后裁定：**run-state.json 不合并**。这是对 R6 合并清单的范围修正，不是全盘回退。

## 2. 裁定理由（为什么要拆出来）

| # | 论点 | 说明 |
|---|---|---|
| 1 | **写入主体与频率错配** | run-state 是服务进程每次启停必写的生命周期遥测（`beginRun`/`markCleanShutdown`/`markUncleanShutdown`，环形 50 条截断）——机器高频写；config.json 是运营配置，`setup config --set` 手工低频写。合流后每次服务重启都原子重写整本 config.json，与运营者写同一文件形成不必要的写竞争面（`updateRuntimeSection` 的读改写回虽有保护，但崩溃窗口内的交叉丢失风险不必引入） |
| 2 | **故障域语义冲突** | config.json 走 fail-closed（损坏 JSON 拒启，schema 非法拒启）；遥测的原设计是 fail-open（`recovery.ts`：「缺失/损坏/结构非法一律按空历史处理——可观测性不引入新故障面」）。合并后遥测段被 config 的 fail-closed 语义裹挟——遥测损坏不该有让服务拒启的任何路径。现状 `readRuntimeSection` 容错读段缓解了读侧，但 migrate/validate/加载路径的耦合仍在 |
| 3 | **可审计性** | `setup config --show` 与 doctor 输出混入运行遥测；运营者 diff config.json 时每次重启都多一段变化的 `runState` 记录，噪声盖过自己声明的键 |
| 4 | **生命周期不同类** | run-state 有独立保留策略（环形 50 条、只增滚动），与「运营者声明的持久配置」语义不同类；config.json 的 schema 校验（已知键类型 fail-closed）也不该为遥测结构背书 |

**为什么不拆其他五段**：approval.always / sandbox.grants / pairing / models.enabled / reflection.state 是审批、配对、模型生效、反思的**语义状态**，与运营配置同类、低频写、丢失即行为回退——留在 config.json 的裁定不变。run-state 是唯一纯遥测段。

## 3. 需求条目

### R1 recovery 读写恢复独立文件（P0）

**需求**：`src/ops/recovery.ts` 的读写点改回 `<stateDir>/run-state.json`（0600、tmp+rename 原子写、环形截断 `MAX_RECOVERY_RECORDS=50` 不变——这些护栏 R6 之前已存在，恢复原实现即可）。`RECOVERY_FILE` 常量恢复生效；读侧维持 fail-open（损坏按空历史）。

**验收**：单测——beginRun/markClean/markUnclean 读写独立文件；损坏文件按空历史；环形截断 50 条。

### R2 runtime-config 移除导入 + 一次性反向迁移（P0）

**需求**：

1. `migrateLegacyConfig` 移除 `run-state.json → runtime.runState` 导入分支；`STALE_LEGACY`/doctor 陈旧副本清单相应调整（run-state.json 不再是「陈旧副本」——它重新成为事实源）。
2. **反向迁移**（对已升级到 R6 的存量 Pi）：启动时若 config.json 含 `runtime.runState` 段且 `<stateDir>/run-state.json` 不存在 → 把 `runs` 导出写回独立文件并从 config.json 删除该段（幂等：两处都在时**以 run-state.json 为准**——服务进程是遥测唯一合法写者，config 里的段视为迁移残留）；config.json 运营者键不丢（沿用 `updateRuntimeSection` 读改写回）。
3. `validateConfigJson` 对 `runtime.runState` 键的处理同步移除（若在已知键清单内）。

**验收**：单测——反向迁移幂等（重复启动不重写）；双写冲突以独立文件为准；config.json 其余段与运营者键逐字节保留；迁移后 `runtime` 段为空时整段收敛（不留空壳键，与既有段清理语义对齐）。

### R3 口径更新（P2）

**需求**：AGENTS.md（config.json「六状态段」→「五状态段」）、env 表 `MINIPIBOT_STATE_DIR` 行、doctor 提示、BRD-006 §5/§11 与 BRD-007 §1 中涉及 run-state 合并的表述追加变更记录（不 rewrite 历史裁定原文，标注「BRD-010 修正」）。

**验收**：文档评审；无代码断言。

### R4 测试基线更新（P0）

**需求**：`test/config/runtime-config.test.ts` 的六文件迁移用例改为五文件 + 反向迁移新用例；recovery 相关测试脱离 config.json 断言；既有「损坏 config.json 拒启」用例确认不受 `runtime` 段影响。

**验收**：`npm test` 全绿；迁移/热加载/setup config 往返用例数不减少（移除的 run-state 导入用例由反向迁移用例对冲）。

## 4. 决策点

| | 问题 | 建议 |
|---|---|---|
| D1 | 反向迁移冲突规则（两处都有数据） | ✅ run-state.json 为准（服务进程是唯一合法写者；config 段视为残留） |
| D2 | 迁移后 config.json 的 `runtime` 段处置 | ✅ 段内无其他键则整段删除（不留空壳）；未来若有新 runtime 键再按需建段 |
| D3 | `minipibot setup config --show` 是否保留 runState 可见性 | ✅ 不保留——遥测退出配置视野；排障走 doctor / 直接读 run-state.json |
| D4 | 是否顺带把 recovery 写盘从每次启停同步写改为异步 | ❌ 不做——启停写盘频率极低，同步原子写最简单可靠；异步化是伪优化 |

## 5. 已知边界

- 已升级 R6 的存量部署会经历一次反向迁移（config.json 一次重写）；迁移失败（盘满等）不阻塞启动——config 段残留无害，下次启动重试。
- R6 落地前的老部署（run-state.json 一直在盘上）：无迁移动作，行为与 R6 之前一致。
- BRD-007（五 setup 专属文件合并）不受影响——那是另一范围的存档，本 BRD 只修正 R6 的遥测段。
