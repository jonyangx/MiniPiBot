# BRD-048：code-review P2 结构批（可读性/结构×19 + lint 基建）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **第一批已实现（2026-12-24，行为微修层 11 + 结构重构层 2；第二批 scripts/基建层待 047 后派发，见 §3.3）** |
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

### 3.1 第一批（2026-12-24，三代理并行 TDD，worktree 隔离；27 commits 全 RED/fix 成对）

**chat 组（feature/048-p2-structure，6 commits）**

| # | RED | fix |
|---|---|---|
| F43 | `0365418` | `bb490e6` ftsPhrase 纯函数抽出 + `"` → `""` 转义 + term 侧收编同口径（term 查询字节级等价）。**发现勘误**：报告原判「含 `"` scope 检索恒失败」实测不成立——search() 入口自 BRD-011（681e8c6）即经 sanitizeId 规整，双引号进不了 MATCH 表达式（探针+端到端双证）；残余形态为防御纵深缺口（裸内插寄生于 sanitizeId 字符集不变量），按纵深补强落地并新增含引号检索走 FTS 不降级契约锚 |
| F44 | `9df15ae` | `3dc3457` armed 武装表按 expires 惰性清扫（回收点：mcp tool_call 入口 + approve 闭包武装登记前；零常驻定时器；过期重发「批准已超时失效」文案路径逐字保留） |
| F45 | `589b8b8` | `ee00e18` lastOutcome prune() 同步回收（取 prune 非 LRU：LRU 逐出存活记录键破坏 BRD-029 R2 重放去重；prune 只在记录文件删除后回收，活记录零语义影响） |

**misc 组（feature/048-misc，16 commits）**

| # | RED | fix |
|---|---|---|
| F32 | `9483440` | `21b28f0` parseBearerCredential `/^bearer\s+/i`（凭证比较沿用 sha256 双摘要 + timingSafeEqual 恒时不回退；空凭证/scheme 后无空白/尾随空白仍拒） |
| F21 | `cb9cbef` | `8036a87` .env 模板首写 wx 独占创建（非 EEXIST 原样上抛） |
| F35 | `33beec9` | `f07b089` workspaces.json 走 writeJsonAtomic（缩进 tab→2 空格对 JSON.parse 读方中性，commit 已注明） |
| F20 | `b272219` | `eecb795` defaultPidAlive 导出，EPERM=存活对齐 service/workspaces 口径，消除同库两种语义并存 |
| F31 | `9226dda` | `c43cefc` zip method 校验提前到 fsp.open/createWriteStream 之前——任何资源都不创建（强于 destroy 兜底，零 0 字节残留） |
| F30 | `13ac5d5` | `bb7c99d` 额度自增写盘点内重读；writeJsonAtomicDeferred 单点拆出（残留窗口「重读→rename」注释声明，跨进程串行化需文件锁超出微修面） |
| F33 | `9a5512e` | `b5dac09` deliverMedia 改 fs.promises.readFile（stat 先行与 guardDelivery 撤权复查顺序不变） |
| F36 | `f6cbb24` | `da2942f` ACP_READ_TEXT_FILE_MAX_BYTES=10MiB stat-first + readline 流式跳读（handler 改 async，SDK MaybePromise 已核实；CRLF 确定性归一为改进向已声明） |

**serve 组（feature/048-serve，5 commits）**

| # | RED | fix |
|---|---|---|
| F19 | `e0add73` | `8c63e5f` memoryAdmins LRU 上界 256（≥maxActiveSessions=16 活跃 admin 永不驱逐；MemoryAdmin 可从盘重建驱逐安全）；沉淀 `src/infra/lru-map.ts` 通用原语 |
| F17 | —— | `0af89d2`→`6d2abb0`→`0511c9a` serveMain 拆分三步：channel（serve-channel.ts 84 行）/ router（serve-router.ts 199 行）/ shutdown（serve-shutdown.ts 164 行）；serve.ts 745→546 行、serveMain ~617→~400 纯编排。行为等价证据：邻接面 16 测试零改动通过 + tsc strict + 逐字迁移 diff（serveMain 无既有直测系 cold-start 守卫既有形态）；satellite 服务留 serveMain 缩窄 diff，晚绑定依赖 getter 注入保回读语义，wecom 校验次序/stopping 旗归属不变 |

### 3.2 第一批验证组（编排者）

- 三代理各自触碰面子集全绿（chat 83/83；misc 316 pass/0 fail；serve 16/16）+ 各自 tsc exit 0
- 三分支归并（df2e269 / 575e541）零冲突；合并后统一全量复跑见 merge commit 指令出处记录

### 3.3 第二批（待派发，依赖 BRD-047 已合并的文件基线）

- 行为微修：F34（tools/job-process.ts——047-F28 同文件）、F18（src/ops/scheduler.ts——047-F16 同文件）
- 结构重构：F10（scripts/dev.mjs vs bin/minipibot.js——047-F5 同文件）
- 基建层：F7（reflect-digest.sh 脱敏）、F8（start.sh restart 打印——047-F2 同文件）、F9（boot-guard.mjs stale 锁——047-F6 同文件）、eslint flat config 窄基线引入、noUncheckedIndexedAccess 渐进开启（暴露面 >50 文件则分模块）、F11 systemd ReadWritePaths 只评估不改形态
