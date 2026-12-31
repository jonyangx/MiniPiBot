# BRD-018 `<stateDir>/tmp` 定期自动清理机制：生命周期总账、每日低峰清扫与结构化容器保护

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-11 起随 BRD-006 批次扩展；本文档 2026-12-08 澄清整理为独立 BRD；缓议 F1–F4 已于 2026-12-08 转正实现）** |
| 日期 | 2026-12-08 |
| 来源 | 用户需求澄清：「定期自动清理 `~/.minipibot/tmp` 目录机制」——机制已落地（`src/ops/tmp-cleanup.ts`），本文档把散落在 BRD-006/014/017 与 AGENTS.md 各处的临时文件生命周期收口为单一需求文档 |
| 目标用户 | MiniPiBot 运营者（SD 卡寿命）、新增 tmp 写入能力的开发者（总账准入规则） |
| 需求一句话 | `<stateDir>/tmp`（默认 `~/.minipibot/tmp`）必须有界：每个写入方要么自声明过期语义，要么被每日低峰清扫兜底；清扫绝不误删在途数据、绝不跟随 symlink、绝不整树删除结构化容器目录 |
| 架构边界 | 清理是**唯一无新常驻进程**的宿主内调度（挂既有 60s sweeper，符合装配不变量）；fail-open——单条目删除失败不阻断本轮，清扫整体失败只记日志 |
| 关联 | [src/ops/tmp-cleanup.ts](../../src/ops/tmp-cleanup.ts)、[test/ops/tmp-cleanup.test.ts](../../test/ops/tmp-cleanup.test.ts)、BRD-006 R4（spillover）/R6（tmp.\* 热键）、BRD-014 R6.3（approval-undo）、BRD-017 R1（sessions/ 保留期——同族但独立路径，不入本文档范围） |

## 1. 背景与需求澄清

Pi 的第一故障源是断电坏 SD 卡，`<stateDir>/tmp` 是全系统**写入频率最高、单文件最大**的目录（附件下载 ≤100MiB/个、工具结果溢出、生图产物、撤销快照、编码暂存）。没有自动清理时它是无界写盘点——与 sessions/（BRD-017 R1）、日志（轮转）同类，是 SD 保护原则「进程写盘点均有界」的一部分。

需求澄清为三个正交问题：

1. **谁负责清理**——写入方自己（自过期语义，如附件 15min）还是统一清扫器（兜底 3 天）？答案：**双层**，活跃期语义由写入方实现（分钟级），尘归尘由每日清扫兜底（天级）。
2. **怎么判「可删」**——mtime：文件/目录最后一次写入时间即「最近使用」；无登记表、无引用计数，判定与回收零协调成本。
3. **怎么不误删**——三类保护：在途数据 mtime 天然新鲜（正在用的文件刚被写过）；symlink 只按自身 mtime 判定、绝不跟随（unlink 不影响目标）；结构化容器目录只递归清理内部过期子项、绝不整树删除。

## 2. 现状盘点（代码核实）

| 组件 | 位置 | 行为 |
|---|---|---|
| 调度器 | `createTempCleaner(config)`（tmp-cleanup.ts:87） | 挂 serve 60s sweeper（`serve-background.ts` startSweeper）；每天到达 `tmp.hour`（本地时区）后执行一次，当日去重（lastRunDate 内存态）；`tmp.enabled=false` 短路 |
| 判定与删除 | `cleanTempDir(tmpDir, cutoff)` | 递归清理 mtime 早于 cutoff 的条目；老目录整树删（树内年轻文件一并删——目录已停用）；年轻目录递归清老孩子、清空后移除（tmpDir 根除外） |
| 结构化容器保护 | `STRUCTURAL_ROOTS`（tmp-cleanup.ts） | `coding` / `wecom-attachments` / `tool-results` / `media` / `approval-undo` / `scripts` / `npm-cache` / `checkpoints` / `self-repair` / `trash` 十个顶层目录：即使自身 mtime 较旧也**永不整树删除**，只递归清理内部过期子项，容器自身永不移除（preserveSelf）；npm-cache / checkpoints 为 F3 守卫发现补登，trash 为 001-trash-mechanism 准入补登（BR-014） |
| symlink 安全 | `cleanEntry` lstat 判定 | symlink 按自身 mtime 判过期，`rm` 只 unlink 链接本身；不计释放字节（lstat.size 是目标路径长度） |
| 幂等性 | lastRun 仅内存 | 进程重启后同日可能重跑一次——删除是幂等的，无副作用 |
| 启动保障 | doctor（doctor.ts:61） | `tmpDir` 在 wantedDirs 内，启动体检确保存在 |
| 可观测 | 日志 | 有删除才记 `[tmp-cleanup] cleaned {removed, mib}`；失败 warn 不抛 |

## 3. 生命周期总账（R1 契约：每个 tmp 生产者的过期语义与清理责任方）

| 子路径 | 生产者 | 自过期语义（活跃期） | 兜底责任方 | 是否 STRUCTURAL_ROOT |
|---|---|---|---|---|
| `tmp/wecom-attachments/` | `src/channel/attachments.ts` AttachmentInbox | 普通附件 15min（`ATTACHMENT_TTL_MS`）、总结任务 24h（`SUMMARY_TTL_MS`）；inbox sweep 主动清 + 取消/替换/过期清理 + 启动恢复 | tmp-cleanup（递归内部过期子项） | ✅（内部有活跃子任务语义） |
| `tmp/spillover/` | `src/infra/spillover.ts`（BRD-006 R4） | 无自过期（工具结果溢出落盘桩，0600 原子写） | tmp-cleanup（默认 3 天） | ❌（flat 文件无活跃子项语义，可整树删） |
| `tmp/tool-results/` | `src/infra/tool-results.ts`（BRD-008） | 3 天 TTL（读取时判定）+ 64 MiB 总额淘汰 | tmp-cleanup 兜底 | ✅ |
| `tmp/approval-undo/` | `src/chat/approval-undo.ts`（BRD-014 R6.3） | 撤销窗口 10min；24 条/50MB 单笔、24 条/50MB 总量 | tmp-cleanup 兜底 | ✅ |
| `tmp/media/` | `tools/media.ts`（openai-images provider，2026-12） | 无自过期（生图产物 b64 落盘，投递即用） | tmp-cleanup | ✅ |
| `tmp/coding/<sanitizeId(chatKey)>/` | `src/infra/workspaces.ts` CodingWorkspace scratch | 随编码工作区生命周期 | tmp-cleanup 兜底 | ✅（活跃编码会话的暂存不可整树删） |
| `tmp/scripts/` | `tools/script-shell.ts` run_shell_script | 执行完即删（工具自清理，0600 临时脚本） | tmp-cleanup 兜底 | ✅ |
| `tmp/npm-cache/` | `src/ops/ops.ts` /update npm `--cache` | 无自过期（npm 自管容量） | tmp-cleanup 兜底 | ✅（**F3 发现补登**：根 mtime 只在首次创建时更新，而 /update 运行期间 npm 持续写缓存——整树删可能砸中在途 update，npm ci 读写缓存被 ENOENT 打断） |
| `tmp/checkpoints/<sanitizeId(workspaceRoot)>/<seq>/` | `tools/workspace-state.ts` 工作区检查点 | 自管 20 文件 / 64 MiB 配额淘汰 | tmp-cleanup 兜底 | ✅（**F3 发现补登**：根目录只在新增工作区时更新 mtime，内层检查点随编码会话持续写入——整树删会误删活跃工作区的新鲜检查点） |
| `tmp/jobs/<jobId>.out` | `tools/job-process.ts` job 运行输出 | close 时发布为授权产物；运行中 mtime 恒新鲜 | tmp-cleanup 兜底 | ❌（每次运行新建顶层文件——父目录 mtime 恒随使用更新，无陈旧根风险） |
| `tmp/self-repair/<repairId>/` | `src/chat/self-repair/repair.ts` | worktree 隔离目录（完成后/取消/超时主动清理） | tmp-cleanup 兜底 | ✅（在途自修 worktree 不可整树删） |
| `tmp/trash/<entryId>/` | `src/infra/trash.ts` 删除暂存容器（001-trash-mechanism，BR-014） | 条目过期由 trash 保留期清扫（UC-004，每日随 tmp-cleanup 时刻串行驱动）+ 容量护栏驱逐；manifest/payload 共存亡 | tmp-cleanup 兜底（容器根 preserveSelf） | ✅（trash 条目与 tmp-cleanup 的 mtime 语义正交——条目生命周期由 capturedAt 权威，整树误删会砸中未到期可恢复条目） |
| `tmp/reviews/<时间戳>.md` | `src/chat/code-review.ts` 评审回执 | 无自过期（落盘供后续任务引用） | tmp-cleanup（默认 3 天） | ❌（flat 文件无活跃子项语义，可整树删） |
| `tmp/verify/<主体与工作区摘要>.json` | `src/chat/project-verify-evidence.ts` 宿主验证回执 | 每主体与工作区保留最近一份，读取时核对 Git 基线与变更摘要 | tmp-cleanup（默认 3 天） | ❌（可重新验证） |
| `tmp/lock-stage/` | `src/infra/directory-lock.ts`（调用方 `runtime-config.ts`/`pi-runtime.ts` 收敛） | acquireDirectoryLock 暂存目录，毫秒级存在；进程被 SIGKILL/断电打断时残留 | tmp-cleanup 兜底 | ✅（**2026-12 散落收敛补登**：暂存自 `<stateDir>` 根收敛到 tmp/；parent mtime 更新与 mkdtemp 之间有窄窗口，宁可漏保护不可误删） |
| `tmp/root-swept/<批次>/` | `src/ops/tmp-cleanup.ts` `sweepRootScatter`（`minipibot tmp sweep-root`） | 收敛 stateDir 根/skills/bin 散落临时产物（移动不删除，保留原 mtime） | tmp-cleanup 兜底（收敛产物过期即随常规保留期回收） | ❌（批次目录整体可清，无活跃子项语义） |
| `tmp/skill-install-<random>/` | `src/chat/skill-install.ts` 安装暂存（自 `skills/.install-*` 收敛） | 安装完成/失败即清；崩溃残留靠保留期回收 | tmp-cleanup 兜底 | ❌（tmp 顶层一次性 mkdtemp 目录） |
| `tmp/swarm-agent/<任务草稿>/` | `src/ops/swarm-agent.ts`（BRD-053 agent-session 档 Claude Agent SDK 草稿 cwd） | 每任务一次性目录，任务结束 finally 即删；崩溃残留靠保留期回收 | tmp-cleanup 兜底 | ❌（tmp 顶层一次性目录，无活跃子项语义） |
| 根下散文件/临时子目录 | 各工具临时输出 | 无自过期 | tmp-cleanup（老条目整树删；年轻目录递归清老孩子 + 清空移除） | —（根自身永不删） |

**准入规则（对新增 tmp 写入能力的开发者的契约）**：
1. 新增 tmp 子目录生产者必须在本文档登记（路径/生产者/过期语义/责任方）。
2. 子目录内部存在「活跃子项」语义（部分子项长期有效、部分过期）的，**必须**登记 `STRUCTURAL_ROOTS`——否则整目录 mtime 变老时会被整树删除（树内年轻子项一并删）。
3. flat 文件生产者无需登记（整树删与递归清结果一致）。
4. 分钟级活跃语义（如附件 TTL）由生产者自己的 sweep 实现，tmp-cleanup 只兜天级底。

## 4. 需求（R）

### R1 生命周期总账与准入契约
见 §3——每个 tmp 生产者显式登记过期语义与清理责任方；有活跃子项语义的子目录登记 STRUCTURAL_ROOTS。

### R2 每日定时清扫
- 挂 60s sweeper，每天到达 `tmp.hour`（默认 4，本地时区）后执行一次、当日去重；`tmp.cleanup=false`（env `MINIPIBOT_TMP_CLEANUP=0`）关闭。
- cutoff = now − `tmp.days` × 24h（默认 3 天）；递归删除 mtime 早于 cutoff 的条目。
- 统计输出 removed/bytes；有删除才记 info 日志。

### R3 结构化容器保护（STRUCTURAL_ROOTS）
- 九个登记容器即使自身 mtime 过期也绝不整树删除：递归清理内部过期子项，容器自身与活跃子项保留；容器不为空时永不移除。
- 老目录整树删是「目录已停用」的语义判断（目录 mtime 老于 cutoff 说明自最后写入后无人触碰）。

### R4 symlink 安全
- 全程 lstat：symlink 按自身 mtime 判定，过期仅 unlink 链接本身，绝不跟随（目标不受影响）。

### R5 热配置
- `tmp.*` 是 BRD-006 R6 热键：60s sweeper 重读（config 对象原地更新），清理器调用时取值——改天数/时刻/开关**不需重启**；优先级 env > .env > config.json `tmp` 段 > 默认。

## 5. 关键设计决定（D）

| 编号 | 决定 | 理由 |
|---|---|---|
| D1 | mtime 判定，无登记表/引用计数 | 「文件最后被写 = 最近被用」在本场景成立（附件下载、快照、产物都是写后用）；零协调成本 |
| D2 | 双层清理：生产者自过期（分钟级）+ 每日清扫兜底（天级） | 活跃语义只有生产者自己知道；统一清扫器只保证「最终有界」 |
| D3 | 老目录整树删、年轻目录递归清老孩子 | 目录 mtime 老 = 自最后写入无人触碰，树内「年轻文件」是孤儿；避免空壳目录累积 |
| D4 | STRUCTURAL_ROOTS 显式白名单（手维护） | 活跃子项语义无法自动推断；宁可漏保护不可误删——漏登记的风险由 §3 准入规则 + F3 静态守卫缓解（守卫上线即发现 npm-cache / checkpoints / jobs 三个未登记生产者并补登） |
| D5 | spillover 不入 STRUCTURAL_ROOTS | flat 文件无活跃子项语义，整树删与逐项删等价且更快 |
| D6 | lastRun 仅内存，重启同日重跑 | 删除幂等无副作用；省一个持久化状态文件 |
| D7 | tmp/ 不并入 config.json（BRD-006 D7′） | 数据类目录有独立生命周期管理，与配置状态段故障域分离 |
| D8 | 不新增常驻进程，挂既有 60s sweeper | 装配不变量（内存预算）——Pi 2GB 档不加任何 idle 进程 |

## 6. 缓议转正（F1–F4，2026-12-08 已实现）

原缓议四项全部实现：

### F1 容量护栏（`tmp.maxTotalMiB`）

- **配置**：config.json `tmp.maxTotalMiB`（env `MINIPIBOT_TMP_CLEANUP_MAX_MIB` 同义；schema `INT_IN(0, 1048576)` fail-closed，越界拒启；**热键**——60s sweeper 重读生效）。默认 `0` = 关闭。
- **语义**（`tmp-cleanup.ts` `enforceCapacity`）：age 清理后总量仍超预算时，按 mtime **升序**驱逐最老叶子条目（文件 + symlink；symlink 只 unlink 本身不计字节），直到回到预算内；驱逐后自底向上清空残留空目录（tmpDir 根与结构化容器除外）。
- **无新鲜下限（刻意）**：预算小于单个新鲜文件时，最后手段阀门连在途数据也驱逐——否则单个大新鲜文件超预算时护栏完全失效。运营者显式开启即接受此语义（默认关）。
- **接线**：`createTempCleaner.maybeRun` 在 age 清理之后执行容量 enforcement，日志 `[tmp-cleanup] capacity enforced`，与 age 统计合并返回。

### F2 CLI 入口（`minipibot tmp`）

- `tmp status`：占用披露（总量 / 顶层分解按字节降序 / 最老条目年龄 / 叶子数 / 清扫配置 / 容量护栏余量），`collectTmpUsage` 只读不动盘。
- `tmp clean [--days N] [--yes]`：默认 dry-run 只报「将删 N 条 ~X MiB」；`--yes` 执行（与每日 sweeper 完全同一条清扫语义——cleanTempDir + enforceCapacity，在途数据靠 mtime 新鲜保护，幂等互容，**无需 D4 服务存活拒绝**）。`--days` 覆盖保留期，限定 1..3650——0/负数会删在途附件与检查点，刻意拒绝。

### F3 一致性守卫（`test/ops/tmp-cleanup-ledger.test.ts`）

- 静态扫描 `src/` + `tools/`（剥行注释）三种代码形态：`path.join(<…tmpDir…>, "X")` / `path.join(…, "tmp", "X")` / stateDir 行内 `"/tmp/X"` 拼接。
- **双向 pin**：捕获集 == §3 总账——多扫出未登记子目录红（漏登提示补登），总账虚增条目红（文档漂移）。
- 上线即发现三个未登记生产者并补登：`npm-cache`（/update npm 缓存 → ✅ 结构化）、`checkpoints`（工作区检查点 → ✅ 结构化，修复「根 mtime 陈旧误删活跃检查点」真实风险）、`jobs`（job 输出产物 → ❌，父目录 mtime 恒随使用更新）。
- 并钉死总账 ✅ 项 ⊆ STRUCTURAL_ROOTS、❌ 项（spillover/jobs）不入。
- 已知边界：扫描按代码形态识别——新增生产者换别的命名形态时先补总账，再按测试提示扩充扫描模式。

### F4 doctor tmp 体检

- doctor 新增 `tmp` 检查项（观测不动盘）：占用 / 文件数 / 最老条目年龄 / 容量护栏余量百分比。
- warn 两档：超容量护栏（`tmp 超出容量护栏：等待每日低峰清扫或运行 minipibot tmp clean --yes`）；清扫开启时存在超龄条目（保留期 + 2 天余量）→ 指向清扫健康（服务是否常驻、tmp.hour 是否已过）。清扫关闭时超龄条目符合预期不 warn。

## 7. 测试（macOS 全绿）

`test/ops/tmp-cleanup.test.ts` 9 例：
1. 过期条目删除、年轻目录递归修剪老孩子、tmpDir 根保留；
2. 过期 symlink 删除不跟随目标（`skipUnless(canSymlink)`——Windows 无开发者模式时按能力跳过）；
3. `maybeRun` 当日一次 + 配置小时门控 + kill switch（`tmp.cleanup=false`）；
4. dry-run 只统计不动盘，统计与实跑一致（F2）；
5. `enforceCapacity` 按最老优先驱逐至预算内、结构化容器自身保留、清空的非容器目录移除（F1）；
6. 容量驱逐中 symlink 零字节计龄不计字节、绝不跟随目标；预算 < 单个新鲜文件时无新鲜下限（F1）；
7. 容量驱逐 dry-run 只报驱逐计划（F1+F2）；
8. `maybeRun` 容量护栏接线（`maxTotalMiB=0` 关闭 / 开启后次日驱逐）；
9. `collectTmpUsage` 总量 / 顶层分解 / 最老叶子 / 不可读目录空盘点（F2/F4 共用）。

`test/ops/tmp-cleanup-ledger.test.ts` 2 例（F3）：扫描双向 pin（捕获集 == §3 总账）+ ✅ 项 ⊆ STRUCTURAL_ROOTS、❌ 项不入。

CLI：`tmp status` / `tmp clean` dry-run→--yes→`--days` 越界拒绝矩阵并入 `test/cli/commands.test.ts`；doctor `tmp` 检查（空盘 ok / 超龄 warn / 清扫关闭回落 ok / 超容量护栏 warn）并入 `test/ops/doctor.test.ts`；config 容量护栏键分层与越界 fail-closed 并入 `test/config/config.test.ts`。

BRD-006 R4 spillover 落盘测试覆盖「溢出文件纳入 tmp-cleanup 过期删除」链路；BRD-017 R1 的 sessions/ 保留期清理是同族机制的独立路径（**不在** tmp/ 作用域内，由 `session-retention.ts` 独立实现与门控）。

## 8. 边界与已知限制

- **容量护栏是最后手段阀门（F1）**：`tmp.maxTotalMiB` 开启后，压力下驱逐按 mtime 升序进行且**无新鲜下限**——预算小于单个在途大文件（如下载中的附件）时，护栏会驱逐在途数据。默认关闭；开启即接受此语义。常规垃圾清理仍由每日 age 清扫承担（护栏只在清扫后仍超预算时启动）。
- **进程死掉期间不清理**：清扫挂 serve sweeper——Pi 关机数天后重启，当天到达 `tmp.hour` 仍会执行一次，尘归尘；非运行期间 tmp/ 冻结（无写入方也无清理方，可接受）。
- **进行中的附件/编码文件靠 mtime 新鲜保护**：若某生产者写完文件后长时间不触碰且其活跃语义超过 3 天，会被兜底清扫删除——当前总账中所有生产者的活跃语义（15min/24h/会话生命周期）均远短于 3 天默认值，成立；运营者把 `tmp.days` 调到 1 时需自查总结任务（24h）与附件场景。
- **mtime 粒度**：文件系统 mtime 精度（ext4 ns / APFS ns）足够；触碰（touch）类操作会误续命，本仓库无 tmp 条目 touch 路径。
