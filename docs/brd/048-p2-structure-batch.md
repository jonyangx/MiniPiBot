# BRD-048：code-review P2 结构批（可读性/结构×19 + lint 基建）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **立项（待排期，P1 批 BRD-047 之后）** |
| 日期 | 2026-12-24 |
| 来源 | VTO 平台 code-review 任务 `tsk_82c9dee9ec72` 交付报告 `docs/reviews/2026-12-code-review-findings.md` §4 P2 表（20 条：可读性/结构 19 + lint 基建 1） |
| 需求一句话 | 择机收敛审查报告 §4 P2 二十条：单函数拆分、正则反解改结构化返回、原子写、EPERM 口径统一、内存 Map 有界化、FTS5 转义、日志脱敏、lint 基建引入——重构类行为等价，修复类微收敛。 |
| 范围 | 三层分批：**行为微修层**（F31/F32/F34/F35/F43/F44/F45/F21/F18/F19/F30/F33/F36/F20——十四处小型健壮性/一致性修复，行为微变带测试）；**结构重构层**（F17/F10——serveMain 拆分、信号转发抽共用，行为等价）；**基建层**（eslint flat config 引入 + `noUncheckedIndexedAccess` 开启 + F11 systemd 写入面评估——决策项，实施前须单独裁定） |
| 不做 | 不借重构改行为语义（结构层行为等价）；eslint 首版窄基线（仅正确性规则，不开风格规则）渐进收紧；`noUncheckedIndexedAccess` 若暴露面过大允许缩窄为分模块渐进开启；F11 只评估产出结论不改部署形态（除非评估结论明确且经确认） |
| 验收 | ①行为微修层每条带回归测试；②结构层以既有全量测试零改动通过为等价证据（允许新增测试）；③基建层 eslint 首跑零 error（存量 warning 白名单登记）；④`npm test` 全量绿 + `npm run build` 绿 + platform-guard 不破 |

## 1. 二十条修复项（与报告 §4 P2 表一一对应）

### 行为微修层（14 条）

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F34 | `tools/job-process.ts:242` | 从成功文案正则反解 jobId——文案一改即静默失败 | execute 返回 `{ jobId }` 结构化值 |
| F32 | `src/gateway/middleware.ts:14` | Bearer scheme 大小写敏感（RFC 7235 应不敏感） | `/^bearer\s+/i` 解析后恒定时间比较凭证 |
| F21 | `src/config/config.ts:391` | .env 模板首写 existsSync+w flag 有 TOCTOU 覆盖窗口 | `flag: "wx"` 与 ctrl-token 口径对齐 |
| F35 | `src/cli/commands/config.ts:368` | workspaces.json 裸 writeFileSync 非原子写 | 改 writeJsonAtomic |
| F43 | `src/chat/memory-history.ts:625` | FTS5 scope 未转义——含 `"` 的会话检索恒失败 | scope 同步做 `""` 转义 |
| F44 | `src/chat/mcp-assembly.ts:446` | armed 武装表批准后未重发条目永久滞留 | sweeper/钩子按 expires 清理 |
| F45 | `src/chat/shell-task.ts:119` | lastOutcome 内存 Map 无界增长 | prune() 同步回收或 LRU |
| F30 | `tools/media.ts:123` | 额度无锁 RMW 丢自增 | RMW 重读自增 |
| F33 | `tools/media.ts:346` | 投递 readFileSync 整读阻塞 | 改异步/流式读取 |
| F31 | `tools/archives.ts:202` | 不支持的 zip method 抛错时 fd 泄漏 + 0 字节残留 | 校验提前或 else 分支 destroy |
| F36 | `tools/acp-client.ts:300` | read_text_file 无上限整读 + split 双倍内存 | fstat 限额 + 流式跳读 |
| F20 | `src/ops/boot-recovery.ts:77` | EPERM 判死与 workspaces.ts 口径相反 | 统一 EPERM 视为存活 |
| F18 | `src/ops/scheduler.ts:53` | start() 同名 job 覆盖不清旧 interval | set 前 clearInterval 或先 stop() |
| F19 | `src/ops/serve.ts:301` | memoryAdmins Map 无界增长 | LRU 上限或 sweeper 淘汰 |

### 结构重构层（2 条）

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F17 | `src/ops/serve.ts:64` | serveMain 单函数 ~620 行串装全部装配 | 按既有 builder 模式拆 channel/router/shutdown |
| F10 | `scripts/dev.mjs` vs `bin/minipibot.js` | 信号转发逻辑重复且退出码映射口径不一 | 抽共用模块或注释声明差异 |

### 基建层（4 条）

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F7 | `scripts/reflect-digest.sh:39` | 日志错误聚合未过 SECRET 脱敏 | 聚合管道追加打码层 |
| F8 | `scripts/start.sh:114` | restart 打印陈旧/空 $pid | 成功信息由 start() 输出 |
| F9 | `scripts/boot-guard.mjs:340` | launcher 锁无 stale 检测 | 超龄锁清理 |
| F11 + lint | `deploy/minipibot.service`、package.json / tsconfig | ReadWritePaths 安装树整体可写（自更新 trade-off）；无 lint 基建（仅 tsc --noEmit）；未启用 noUncheckedIndexedAccess | F11 评估窄化写入面；引入 eslint（flat config）+ 开启该开关——**决策项，实施前单独裁定** |

> 注：报告原表将 F7/F8/F9 归 P2（19 行含补充项）；本批按「脚本面微修」并入基建层实施（脚本无类型系统覆盖，测试以行为实跑/stub 环境验证，同 BRD-046 F1 先例）。

## 2. 实施约束

- 结构重构层（F17/F10）行为等价：既有全量测试零改动通过为等价证据，重构不得夹带行为修改。
- eslint 首版窄基线：仅正确性规则（no-unused-vars、no-async-promise-executor 等），风格规则不进首版；存量告警白名单登记不阻塞。
- `noUncheckedIndexedAccess` 开启前先跑一次全量 tsc 统计暴露面；若 >50 文件需修，缩窄为分模块渐进（先 src/ 后 tools/）。
- F11 是 trade-off 评估项：systemd ReadWritePaths 窄化 vs 自更新能力，只产出评估结论，不改部署形态——结论明确且经 Human 确认后才动。
- 平台守卫红线同 BRD-047；TDD 同 BRD-046 先例。

## 3. 实施记录

（实施时回写）
