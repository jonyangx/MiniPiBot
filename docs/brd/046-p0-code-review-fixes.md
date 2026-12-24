# BRD-046：code-review P0 修复批（六条缺陷级发现收敛）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **已实现（2026-12-24，merge 329faef，§3 实施记录）** |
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

分支 feature/046-p0-fixes；TDD 逐条小步提交——每条先失败回归测试（RED commit，锁定报告所述缺陷行为）再修复（fix commit）。

| # | RED commit | 修复 commit | 回归测试 | 证据摘要 |
|---|---|---|---|---|
| F37 | ec7d9b4 | 94d52c8 | `test/chat/approval-brd014.test.ts` | RED：族=「npm run」断言失败。GREEN 16/16：族键改 exec+完整位置序列（`npm run build`），`npm run dev/anything` 不再放行；flag 差异忽略与链式全段校验既有断言保持（familyMatches 前缀语义，声明族无位置参数时候选也不得携带——恒收紧） |
| F38 | 31c0c82 | 2a03901 | `test/chat/shell-task.test.ts` | RED：executed(exit 0)→步骤 done 断言失败（任务永久 awaiting_approval）。GREEN 20/20：settleAwaitingShellTasks 补 executed/approved_only/approved_failed 对账——exit 0→done（无检查→executed_unverified）、approved_failed→exec_failed、approved_only→不声称 done；缺失退出码保留 unknown 不推测成功（R3）；deny/expire/supersede 既有语义逐字保持 |
| F22 | b313470 | 3860238 | `test/cli/job-run-notify.test.ts` + `test/cli/commands.test.ts` | RED：seam 导出缺失 + 结构断言失败。GREEN 4/4 + 25/25：runJobNow finally 零 process.exit；runJobRun 先输出结果/错误、catch 非零码结算（用法错 2/其余 1）；`exitAfterJobNotify` = drainCliOutput（stdout/stderr 排空，1s 兜底）→exit；WeCom socket 不阻塞 CLI 退出的既有诉求保持 |
| F1 | be0921d | ab97756 | `test/ops/reflect-brd-new.test.ts` | RED：4/4（双缺失→空文件静默登记；标题含 / & 破坏 sed；替换链顺序落空）。GREEN 4/4：`set -euo pipefail` + 正文先算后写（失败零残留）+ 内置 heredoc 模板兜底 + sed_escape（\\｜&）+ 一次 sed 四个互不重叠占位符 + INDEX 首次注册带表头 + slug 校验（防路径穿越）+ `MINIPIBOT_REFLECT_REPO` stub 缝（与 reflect-digest.sh 同口径） |
| F12 | f3c985f | 9f60a84 | `test/ops/update-artifact.test.ts` | RED：真实挂起 http 源 5s 看门狗复现无限阻塞。GREEN 16/16：`AbortSignal.timeout(PREBUILT_FETCH_TIMEOUT_MS=30_000)` 三处下载统一，`fetchTimeoutMs` 可选注入（测试 400ms 短窗），超时走既有 catch→fallback；「绝不 throw」模块契约不变，注入式 fetch 签名向后兼容 |
| F15 | 1dc82d9 | ec2cafb | `test/ops/service-stop-guard.test.ts` | RED：守卫导出缺失。GREEN 5/5：新守卫 `identitySafeToForceKill`（checkPidIdentity 单点：mismatch/gone 跳过强杀记日志、unknown 旧格式放行）四态以真实 sleep 子进程 + 平台单点 processIdentity 验证 + 结构回归（killTree 被守卫先行）；killTree 仍走平台单点（BRD-013 R1） |

**收官门禁（2026-12-24，darwin 27.2.0 / Node v26.15.1）**：

- `npm test`：1789 tests / 1780 pass / 1 fail / 8 skipped。唯一 fail = `test/ops/reflect-digest.test.ts`「采集目标改道」——其 helper `repoFiles` 使用 GNU `stat -c %F`，darwin BSD stat 不支持该 flag（`stat: illegal option -- c`），属环境性失败；已在本批基线 commit 089345a 干净 worktree 复现同一失败（基线即红，非本批引入；该测试不在本批范围，未触碰）。
- `npm run build`（tsc --noEmit）：exit 0。
- platform-guard（`test/infra/platform-guard.test.ts`）：2/2 pass。

**偏差注记**：

- F15 的 RED 提交携带测试 skip 谓词反写（`skipUnless(isWindows)` 误写致四例 SKIP），随修复提交 ec2cafb 勘正为 `skipUnless(!isWindows)`，五例转实跑。
- F22 正常路径需真实 ModelRuntime + 网络，进程内回归不可达——以结构回归（源码面钉死缺陷形态与收口次序）+ 导出缝行为单测（drain/exit）双锚定，见测试文件头说明。
- F1 采用 §1 改法两选项中的「heredoc 内置兜底」（未新增 docs/brd/TEMPLATE.md 入库），实现最小扰动且对仓库快照自足。
