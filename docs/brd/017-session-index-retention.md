# BRD-017 会话存储派生索引与保留期：sessions/ 无界补洞、跨重启计费统计、轮转血缘与测试隔离守卫

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-12-08，macOS 全绿：tsc 干净 + 全量 `npm test` 0 fail）** |
| 日期 | 2026-12-08 |
| 来源 | Hermes Agent《会话存储》（state.db SQLite 方案）对照反思——采纳其派生统计/保留期/血缘/测试守卫思想，**不采纳数据库化正本**（单进程 + SD 卡场景 JSONL 正本 + 派生索引更优，且已是 memory-history 既定范式） |
| 目标用户 | MiniPiBot 运营者（成本可见性、SD 卡寿命、诊断） |
| 需求一句话 | 补上 `sessions/` 目录长期运行只增不减的 SD 卡无界写盘点；把 `/status` 的进程态计费统计升级为跨重启连续的会话派生索引；记录 chat.old 轮转血缘；给测试进程加 stateDir 隔离守卫 |
| 架构边界 | JSONL 会话正本一字不动（pi SDK `SessionManager.continueRecent` 语义）；派生索引与保留期清理全部 fail-open，任何索引/清理故障不影响对话主流程 |
| 关联 | [src/chat/session-index.ts](../../src/chat/session-index.ts)、[src/ops/session-retention.ts](../../src/ops/session-retention.ts)、BRD-011（memory-history 同范式）、BRD-016（CLI session 命令、D4 服务存活拒绝） |

## 1. 背景与反思结论

对照 Hermes 的单库方案（sessions/messages 表 + FTS5 + WAL + 血缘 + prune_sessions）逐项评估后定案：

**采纳（本文档）**：① 保留期清理（Hermes `prune_sessions` 思想）；② 会话元数据派生索引（Hermes sessions 表的运营统计列——tokens/成本/模型/时间）；③ 轮转血缘（Hermes `parent_session_id` 链的轻量版）；④ 测试隔离守卫（Hermes live-system guard）。

**不采纳及理由**：
- **SQLite 替代 JSONL 正本**：单进程无并发需求；SD 断电场景 append-only JSONL 恢复性优于 WAL 库；损坏隔离按 chatKey 天然分区；改格式需侵入 pi SDK SessionManager（`continueRecent` 是 JSONL 语义），违反复用原则。
- **写入竞争处理**（短超时/抖动重试/BEGIN IMMEDIATE/checkpoint）：为 Hermes 多进程共写而生；唯一保留其 reader/writer 分离精神——CLI 读索引绝不写。
- **命名 profile / 会话标题唯一索引 / source 来源标记**：stateDir + chatKey 前缀天然覆盖。

**缓议（R4，本期不做）**：session 检索升级为 trigram 派生索引（泛化 memory-history 内核，默认关）。现有流式扫描（session-history.ts，每页 ≤4MiB + cursor 绑定文件身份）对「最多 20 条」的定位已够，升级收益依赖低频诊断场景，独立可裁。

## 2. 现状缺口（代码核实）

| 编号 | 缺口 | 后果 | 对应 |
|---|---|---|---|
| G1 | `sessions/` 只轮转不清理：单 chatKey 内 2MB→chat.old 有界，但 chatKey 目录数量无界；tmp-cleanup 只作用 `tmp/` | 长期运行的 Pi 上 sessions/ 只增不减（100 个闲置 chatKey ≈ 400MB 量级），SD 卡第一故障源的项目不允许 | R1 |
| G2 | `/status` Lifetime tokens/cost 是进程内对**加载中会话**求和（`commands.ts` lifetimeUsage） | 重启归零、轮转后归零、多 chatKey 历史不可见 | R2 |
| G3 | 轮转（2MB 超限开新会话）无血缘记录 | 新会话不知道自己替换过谁，诊断「上下文为何变浅」靠猜 | R3 |
| G4 | 测试进程无 stateDir 守卫：忘注入临时目录的测试会静默写真实 `~/.minipibot` | fixture 污染真实会话/记忆数据（Hermes 用 live-system guard 防同类事故） | R5 |

## 3. 需求（R）

### R1 会话保留期清理

- 每日随 tmp-cleanup 同一低峰时刻（`MINIPIBOT_TMP_CLEANUP_HOUR`，独立 lastRunDate 去重）扫描 `sessions/`。
- 判定：目录内 transcript 文件（`*.jsonl` / `chat.old`）的**最大 mtime** 早于 `session.retentionDays`（默认 90，`MINIPIBOT_SESSION_RETENTION_DAYS` 可调，0 = 关闭）即过期——mtime 只被真实消息推进（TTL dispose→重开不触碰 JSONL），**index.json 刻意排除**（R2 flush 不得给会话续命）；无 transcript 时回退目录 mtime。
- 护栏（fail-closed 方向）：只处理名字匹配 sanitizeId 输出格式（前缀 ≤41 + `-` + 64 hex）的目录，其余跳过计数绝不删除；`router.activeKeys()`（slots ∪ retiring）命中的目录跳过（在途会话 JSONL 被删会让写入落进已 unlink 的 inode）；删除失败记 error 继续其余。
- CLI：`minipibot session prune [--days N] [--yes]`——默认 dry-run 只列候选；`--yes` 才删除；运行中服务拒绝 `--yes`（D4，同 session clear）。

### R2 会话元数据派生索引（index.json）

- 位置 `<stateDir>/sessions/<sanitizeId(chatKey)>/index.json`（0600，原子写），字段：`{version, turns, tokens, costUsd, model, createdAt, lastActiveAt, lineage?}`。
- 采集点：`runTurn` 返回值新增 `usage`（本轮 assistant message_end usage 求和——agent 循环多跳逐条累加，与 lifetimeUsage 同字段口径）→ `router.prompt` settle 后经 `RouterOptions.onTurnUsage` 交宿主（含 stopped/timeout/empty 轮——已产生计费照实入账；runTurn 抛错轮无 usage 可采）。model 取轮基线模型 `provider/id`。
- **写盘节流**：每轮只进内存 + 标 dirty，60s sweeper flush + 关停兜底 flush（等 router.disposeAll 之后）——避免每轮一次 SD 原子写。
- `/status` Lifetime 行取 `max(索引, transcript 求和)`——索引跨轮转/重启连续，transcript 求和覆盖索引 flush 前 60s 窗口。
- `/clear` 联动：sessions/ 清盘后 `sessionIndex.clear()` 作废内存与 dirty（防 flush 复活已删数据）。
- CLI `session list` 富化：每目录附索引统计（轮数/tokens/成本/最近模型/轮转次数），无索引显示「无索引」。
- 采集边界（明确不入索引）：编码子会话（runPiCodingAgent 独立 runTurn）、定时任务/工作流会话、终端 chat（未接线 onTurnUsage）——索引只覆盖 serve 聊天 router 的完成轮。

### R3 轮转血缘

- `openChatSessionManager` 轮转时回调 `onRotate(chatKey)`（新增可选参）→ serve 经 `createChatResource` 的 `onSessionRotate` 注入 `sessionIndex.recordLineage(chatKey, "rotate")` → index.json `lineage[]` 时间序追加，上限 20 条。
- 轻量设计说明：轮转 parent 恒为 chat.old，链式 parentId 无信息量，只记 reason+时间。

### R5 测试隔离守卫

- `test/helpers.ts` 模块加载时一次性检查（67 个测试文件经此进入测试进程）：
  - `MINIPIBOT_STATE_DIR` 显式指向真实 `~/.minipibot` → **直接抛错**（确定性误用，同 Hermes live-system guard）；
  - 未设置 → 重定向到进程级 mkdtemp 临时目录 + stderr 提示（loadConfig 兜底安全）。
- 不 import helpers 的少数测试文件由各自显式注入 stateDir 兜底。

## 4. 关键设计决定（D）

| 编号 | 决定 | 理由 |
|---|---|---|
| D1 | 正本 JSONL 不动，索引为派生单文件/目录 | 与 memory-history「JSONL 正本 + 派生索引」范式一致；按 chatKey 分区损坏隔离；直接可读可审计 |
| D2 | 索引写入节流（dirty + sweeper flush），不逐轮落盘 | Pi SD 写放大保护：100 轮/天 = 2 次写/天 而非 100 次；60s 数据窗口由 /status max() 合并兜住 |
| D3 | 索引 fail-open、prune 判定 fail-closed 方向护栏 | 遥测丢得起（丢一轮统计无事故）；误删会话不可逆（格式护栏 + 活跃保护 + dry-run + 服务存活拒绝四层） |
| D4 | 保留期随 `MINIPIBOT_TMP_CLEANUP_HOUR` 执行，不新增独立时刻键 | 同为每日低峰磁盘治理，少一个配置键；`retentionDays: 0` 即关闭 |
| D5 | prune CLI 默认 dry-run、`--yes` 才删 | 破坏性操作契约与 session clear 一致（confirmDestructive 非 TTY 语义）；dry-run 是日常诊断态 |
| D6 | 无 SQLite、无新增 npm 依赖 | R4 缓议项如启动再做，也复用 memory-history 的 node:sqlite 内核，不引第三方 |

## 5. 配置与可观测

- config.json `session.retentionDays`（schema `INT_IN(0, 3650)`，fail-closed；session 段需重启语义一致）；env `MINIPIBOT_SESSION_RETENTION_DAYS` 优先。
- 日志：`[session-retention] pruned expired sessions {retentionDays, pruned, mib, skipped}`（有删才记）；`[session-index] flush failed`（warn，fail-open）。
- `/status`：Lifetime 行升级为跨重启连续值（无索引时回退 transcript 求和，行为兼容）。

## 6. 测试（macOS 全绿）

- `test/chat/session-index.test.ts` 8 例：flush 字段齐全与 .tmp 无残留 / 跨实例增量累计与负值防御 / 血缘追加封顶 20 / peek / /clear 联动不复活 / flush 失败保留 dirty 可重试 / fail-open 三态 / 按目录名直读。
- `test/ops/session-retention.test.ts` 8 例：过期删新鲜留 / 活跃保护 / 格式护栏（42 字符前缀不匹配、绝不删除）/ retentionDays=0 关闭 / dry-run / index.json 不续命 + chat.old 算 transcript / 无 transcript 回退目录 mtime / 每日门控（hour 门 + 活跃透传 + 次日删）。
- CLI：`session prune` dry-run/--yes/--days 非法退出码 2（并入 `test/cli/commands.test.ts`）。
- 既有：`model-work-budget` TurnResult 深比较升级（usage 字段）；全量 `npm test` 0 fail（2+7 既有 skip）。

## 7. 上机待办

- Pi 实测：mtime 判定在 TTL dispose→重开路径下不触碰 JSONL 的行为验证（设计前提）；prune 大目录（>100 chatKey）扫描耗时（sweeper 60s tick 内完成性）。
- 索引 flush 与 /update 重启叠加时的数据完整性（关停兜底 flush 覆盖）。
