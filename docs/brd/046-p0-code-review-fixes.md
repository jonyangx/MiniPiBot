# BRD-046：code-review P0 修复批（六条缺陷级发现收敛）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **草案（实施中）** |
| 日期 | 2026-12-24 |
| 来源 | VTO 平台 code-review 任务 `tsk_82c9dee9ec72` 交付报告 `docs/reviews/2026-12-code-review-findings.md`（六维审查，QA 终局签退 Pass；🔴 级为空，P0 六条为本批全部范围） |
| 需求一句话 | 收敛审查报告 §4 P0 六条缺陷级发现：审批放行粒度不一致、审批结局不对账、finally 退出吞结果、脚本静默失效、fetch 无超时阻塞、PID 复用误杀——每条带回归测试，行为收窄不扩权。 |
| 范围 | 六处各自局部修复：`src/chat/approval-envelope.ts`（F37）、`src/chat/shell-task.ts`（F38）、`src/cli/commands/config.ts`（F22）、`scripts/reflect-brd-new.sh`（F1）、`src/ops/update-artifact.ts`（F12）、`src/ops/service.ts`（F15） |
| 不做 | P1×18 / P2×20（另批排期）；不改审批安全边界语义（敏感/硬拒先行、删除类永不自动放行等红线）；不新增常驻进程与重依赖；不动分类器判定顺序 |
| 验收 | ①六条各有回归测试（先失败后通过）；②`npm test` 全量绿 + `npm run build`（tsc --noEmit）绿；③平台守卫测试（platform-guard）不破；④F1 以脚本行为验证（stub 环境实跑） |
| 关联 | BRD-001（审批卡形态——F37/F38 同域）、BRD-009（审批结局事件驱动——F38 对账消费先例）、BRD-032（平台抽象层——F15 killTree 走 platform 单点）、BRD-042（审批摩擦治理——F37 家族键粒度的上游语境） |

## 1. 六条修复项（与报告 §4 P0 表一一对应）

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F37 | `src/chat/approval-envelope.ts:90` | 批准 `npm run build` 实际放行 `npm run <任意脚本>`——审批展示与放行粒度不一致 | 家族键纳入完整首个位置序列，或审批卡明示放行粒度（收紧方向，二选一以实现最小扰动为准） |
| F38 | `src/chat/shell-task.ts:420` | fallback 审批后真实执行的结局不对账，任务永久 awaiting_approval、执行事实丢失 | settleAwaitingShellTasks 对 executed/approved_* 结局补对账收敛终态 |
| F22 | `src/cli/commands/config.ts:184` | `job run --notify` 在 finally 里 `process.exit`：结果不打印、错误被吞、退出码恒 0 | 先输出结果再退出（exitCode + drain），catch 非零退出 |
| F1 | `scripts/reflect-brd-new.sh:13-16` | TEMPLATE.md/INDEX.md 双缺失 + sed 顺序/转义缺陷 → 空文件静默登记 | 模板入库（或 heredoc 内置兜底）+ `set -eu` + 标题参数转义 |
| F12 | `src/ops/update-artifact.ts:31` | 产物拉取 fetch 无超时，挂起即事务永久阻塞 | `signal: AbortSignal.timeout(30_000)` 走既有 fallback |
| F15 | `src/ops/service.ts:249` | daemonStop 90s 等待后 killTree 不复核 pid 身份，PID 复用误杀无辜进程 | killTree 前再调 checkPidIdentity，mismatch 跳过强杀 |

## 2. 实施约束

- TDD：每条先写失败回归测试（锁定报告所述缺陷行为）再修，测试与修复同分支提交。
- 平台守卫：新增代码不直读 `process.platform`、不硬编码 `/bin/bash`（`test/infra/platform-guard.test.ts` 扫描守卫红线）；跨平台语义走 `src/infra/platform.ts`。
- F15 killTree 语义走 `src/infra/platform.ts` 既有单点，不绕行。
- 范围纪律：只动六处 + 各自测试；不顺手改 P1/P2 清单内条目；文档仅新增本 BRD。

## 3. 实施记录

（实施中回写：分支 feature/046-p0-fixes；六条 commit + 测试证据待补）
