# BRD-018 `<stateDir>/tmp` 定期自动清理机制：生命周期总账、每日低峰清扫与结构化容器保护

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-11 起随 BRD-006 批次扩展；本文档 2026-12-08 澄清整理为独立 BRD）** |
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
| 结构化容器保护 | `STRUCTURAL_ROOTS`（tmp-cleanup.ts:35） | `coding` / `wecom-attachments` / `tool-results` / `media` / `approval-undo` / `scripts` 六个顶层目录：即使自身 mtime 较旧也**永不整树删除**，只递归清理内部过期子项，容器自身永不移除（preserveSelf） |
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
- 六个登记容器即使自身 mtime 过期也绝不整树删除：递归清理内部过期子项，容器自身与活跃子项保留；容器不为空时永不移除。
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
| D4 | STRUCTURAL_ROOTS 显式白名单（手维护） | 活跃子项语义无法自动推断；宁可漏保护不可误删——但漏登记的风险由 §3 准入规则 + 缓议 F3 守卫缓解 |
| D5 | spillover 不入 STRUCTURAL_ROOTS | flat 文件无活跃子项语义，整树删与逐项删等价且更快 |
| D6 | lastRun 仅内存，重启同日重跑 | 删除幂等无副作用；省一个持久化状态文件 |
| D7 | tmp/ 不并入 config.json（BRD-006 D7′） | 数据类目录有独立生命周期管理，与配置状态段故障域分离 |
| D8 | 不新增常驻进程，挂既有 60s sweeper | 装配不变量（内存预算）——Pi 2GB 档不加任何 idle 进程 |

## 6. 缓议（未来增强，本期不做）

| 编号 | 项 | 说明 |
|---|---|---|
| F1 | 容量护栏 | 3 天窗口内总量理论上无界（spillover/media 无上限；附件有 100MiB×8 保留上限、tool-results 64MiB 上限）。可加 `tmp.maxTotalMiB`：超限即提前清理最老条目（按 mtime 升序）。2GB 档 + 大附件场景值得评估 |
| F2 | CLI 入口 | `minipibot tmp status`（占用披露）/ `tmp clean [--dry-run]`（手动触发）——当前只能看日志与等每日窗口 |
| F3 | 一致性守卫 | 静态测试扫描代码中 `tmp` 顶层子目录字面量，断言都在 §3 总账内（漏登记 STRUCTURAL_ROOTS → 测试红）——防新增生产者被整树误删 |
| F4 | doctor tmp 体检 | doctor 披露 tmp/ 当前占用与最老条目年龄（观测，不动盘） |

## 7. 测试（已实现，macOS 全绿）

`test/ops/tmp-cleanup.test.ts` 3 例：
1. 过期条目删除、年轻目录递归修剪老孩子、tmpDir 根保留；
2. 过期 symlink 删除不跟随目标（`skipUnless(canSymlink)`——Windows 无开发者模式时按能力跳过）；
3. `maybeRun` 当日一次 + 配置小时门控 + kill switch（`tmp.cleanup=false`）。

BRD-006 R4 spillover 落盘测试覆盖「溢出文件纳入 tmp-cleanup 过期删除」链路；BRD-017 R1 的 sessions/ 保留期清理是同族机制的独立路径（**不在** tmp/ 作用域内，由 `session-retention.ts` 独立实现与门控）。

## 8. 边界与已知限制

- **进程死掉期间不清理**：清扫挂 serve sweeper——Pi 关机数天后重启，当天到达 `tmp.hour` 仍会执行一次，尘归尘；非运行期间 tmp/ 冻结（无写入方也无清理方，可接受）。
- **进行中的附件/编码文件靠 mtime 新鲜保护**：若某生产者写完文件后长时间不触碰且其活跃语义超过 3 天，会被兜底清扫删除——当前总账中所有生产者的活跃语义（15min/24h/会话生命周期）均远短于 3 天默认值，成立；运营者把 `tmp.days` 调到 1 时需自查总结任务（24h）与附件场景。
- **mtime 粒度**：文件系统 mtime 精度（ext4 ns / APFS ns）足够；触碰（touch）类操作会误续命，本仓库无 tmp 条目 touch 路径。
