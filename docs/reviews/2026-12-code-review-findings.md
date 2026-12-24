# MiniPiBot 全量代码审查报告（2026-12）

- **审查人**：DA（编码/架构）
- **审查日期**：2026-12-24
- **审查模式**：只读评审（未改动任何源代码）
- **方法论**：六维审查（正确性 / 安全 / 性能 / 可读性 / 可测性 / 可维护性），先全局红旗扫描定向取证，再逐文件精读
- **严重级约定**：🔴=缺陷/安全须修（P0）｜🟠=特定条件缺陷/资源风险应修（P1）｜🟡=健壮性/一致性建议（P2）｜🟢=提示级（P3）

---

## 1. 审查范围与分母

| 范围 | 文件数 | 行数 | 覆盖方式 |
|---|---|---|---|
| `bin/` | 1 | 48 | 全文精读 |
| `deploy/` | 5 | 139 | 全文精读 |
| `scripts/` | 27 | 2,546 | 全文精读（含 .sh/.mjs/.ps1/.bat/.ts） |
| 根配置 | 3 | ~60 | 全文精读（package.json / tsconfig.json / .gitignore） |
| `src/` + `tools/` | 226 | 66,754 | 分区定向审查（3 个并行审查单元：ops+infra+config / chat+agent+channel / cli+gateway+tools），单文件 >400 行先 grep 定位再分块读 |
| `test/` | 192 | 46,900 | 未逐文件审查（仅作可测性维度的量化依据），本报告不含 test/ 内部质量发现 |
| `docs/` | — | — | 仅作上下文参考，不在审查分母 |

**分母合计：源码面 262 文件 / 69,547 行；本轮全部进入审查流程。**
`node_modules/`、`dist/`、构建产物、第三方 vendored 代码按要求排除；`.DS_Store` 等非源码文件不计。

**覆盖率声明**：bin/deploy/scripts/根配置为**全文精读（100%）**；src+tools 为**分区定向审查**——每个文件均经过红旗扫描与重点文件精读，但不承诺逐行全覆盖，超长文件（>600 行）以 grep 定向取证为主。未覆盖面如实声明：`test/` 46,900 行未审、`package-lock.json` 仅作依赖清单参考未逐项审计供应链。

---

## 2. 总体结论

**总体质量：优（六维加权约 8.5/10）。** 这是一个工程纪律显著高于平均水平的代码库：

- **类型纪律**：`as any` 全库 0 处、`@ts-ignore/@ts-expect-error` 0 处、tsconfig strict + erasableSyntaxOnly；
- **测试强度**：192 个测试文件 / ~1,770 用例（46.9k 行），且具备**变异测试基建**（scripts/test-mutation.mjs + session-mutants.mjs，9 个变异体全部瞄准边界语义）；
- **安全设计**：systemd 沙箱（NoNewPrivileges/ProtectSystem=strict/PrivateTmp/内存护栏）、密钥 $ENV 引用不入库、日志/记忆带 SECRET 脱敏正则、PID 复用防护（lstart/StartTime 比对）、Windows ACL 收紧（先 grant 后切继承防空 DACL）；
- **运维可靠性**：防变砖看门狗（boot-guard 双实现语义对等）、原子写+暂存目录同盘 rename、DEP0190 规避、bun 打包外置 claude-agent-sdk。

主要短板集中在：**审批/信封放行粒度与展示不一致**（F37/F39/F25——均需特定条件才构成实际风险）、**部分资源边界无上限**（fetch/子进程输出/内存缓存/无界 Map）、**跨平台脚本行为不一致**（脏树处理、版本校验）、**一处工具脚本因依赖文件缺失完全失效**（F1）、**若干错误静默空吞点**。安全维度未发现可直接利用的注入/越权路径；发现的 2 个远端执行注入面（F23/F24）位于受信任配置驱动、需特定输入条件，按收紧项处理。

**发现统计**：共 **45 条**——🟠 应修 5 条（F1/F12/F22/F37/F38）、🟡 建议 21 条、🟢 提示 19 条；🔴 级为空。分级修复清单见第 4 节（P0×6 / P1×18 / P2×20）。

---

## 3. 逐发现

### 3.1 scripts/ 层（全文精读）

#### F1 🟠 `scripts/reflect-brd-new.sh:13-16` — 脚本依赖缺失 + sed 替换链缺陷，功能整体失效且静默

**证据**：
- `docs/brd/TEMPLATE.md` **不存在**（实测 `test -f` 失败）；`docs/brd/INDEX.md` **不存在**；
- `scripts/reflect-brd-new.sh:13-15`：`sed ... "$R/docs/brd/TEMPLATE.md" | sed "1s/.*/# $ID — $TITLE/" > "$F"`——模板缺失时 sed 报错、`$F` 被创建为**空文件**，脚本无 `set -e` 继续执行；
- `:16` `printf ... >> "$R/docs/brd/INDEX.md"` 照常登记索引 → 产出「索引有记录、BRD 正文为空」的静默损坏；
- `:13` 替换链顺序缺陷：第一条 `-e "s/BRD-YYYYMMDD-slug/$ID/"` 先把 slug 占位符改写为 `$ID`，第二条 `-e "s/提出的标题|$TITLE/"` 的目标文本（原占位串）此后已不存在，标题替换落空；且 `$TITLE` 未做 sed 特殊字符（`/`、`&`）转义，含分隔符的标题会破坏 sed 表达式。

**修复建议**：模板入库（或脚本内 heredoc 内置模板兜底）；`set -eu`；替换统一为一次 sed 前先校验模板存在；`$TITLE`/`$PRIO` 做转义或改用 node 一行式替换。

#### F2 🟡 `scripts/start.sh:66,79` — 以 grep 固定串解析 active.json，脆弱契约

**证据**：`grep -q '"phase": "restarting"' "$state_dir/self-repair/active.json"`——依赖 `JSON.stringify(x, null, 2)` 的带空格格式（实测写入端 `src/config/durable-write.ts:48` 确为 `null, 2`，当前一致）。但 boot-guard.sh 同文件用宽松 `field()` sed 提取、boot-guard.mjs 用 JSON.parse——三处解析方式不一；一旦写入端改为紧凑序列化或键序调整，start.sh 将**静默不拉起看门狗**（防变砖第一道防线失效，且无告警）。

**修复建议**：start.sh 改用与 boot-guard.sh 相同的 `field()` 提取 phase，消除对序列化格式的隐式依赖。

#### F3 🟡 `scripts/install-macos.sh:35` — Node 版本检查只看 major，与 engines 声明不一致

**证据**：`[[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]]`——Node 22.0–22.18 被误判就绪；而 package.json `engines: >=22.19.0`，install-pi.sh:50-53 与 install-windows.ps1:41-50 均校验 major.minor ≥ 22.19。22.6 以下无 `--experimental-strip-types`，装完即启动失败。

**修复建议**：对齐 install-pi.sh 的 minor 校验（`major > 22 || (major === 22 && minor >= 19)`）。

#### F4 🟡 `scripts/install-macos.sh:48-50`、`scripts/install-windows.ps1:77-84` — 更新既有仓库时 `reset --hard` 不检查工作树，三平台行为不一致

**证据**：install-pi.sh:85-89 先 `git status --porcelain` 检查脏树并拒绝安装；macOS/Windows 脚本直接 `fetch + reset --hard origin/$REF`——部署目录若有本地改动（现场排障补丁、配置误提交到工作区）会被**静默丢弃**。

**修复建议**：三平台统一「脏树拒绝 + 提示」，或至少 `reset --keep` 并对拒绝场景给出明确报错。

#### F5 🟡 `bin/minipibot.js:7` — 无 Node 版本守卫，旧 Node 报错晦涩

**证据**：shim 直接 `spawn(process.execPath, ["--experimental-strip-types", ...])`。Node <22.6 无该 flag（报 "bad option"），22.6–22.18 strip-types 语义不完整；engines 仅在安装时告警，npm install -g 甚至不警告。用户第一入口拿到的是与版本无关的语法错误堆栈。

**修复建议**：shim 头部加 `process.versions.node` major.minor 守卫，不满足时输出一行「需要 Node >=22.19.0（当前 x.y.z）」后 exit 1。

#### F6 🟡 `scripts/boot-guard.sh:70-76`、`scripts/boot-guard.mjs:150-163` — JSON 字段驱动的路径未做白名单/前缀校验即用于 rm -rf / mv / git reset

**证据**：`repo_dir`/`backup_binary`/`backup_nm`/`binary_path` 均取自 active.json 字段（`field repoDir` 等）后直接进入 `git -C "$repo_dir" reset --hard`、`rm -rf "$repo_dir/node_modules"`、`mv -f "$backup_nm" ...`。威胁模型内（active.json 0600、同 uid）风险有限，但**看门狗的存在意义就是应对系统不可信场景**，belt-and-braces 原则下对自身输入更应不信任。

**修复建议**：对 repoDir 校验「位于 MINIPIBOT_REPO_DIR/state_dir 之内且不含 `..`」；backupNodeModules 校验前缀属于 state_dir；不满足则拒绝执行回滚并保留事务（走 exit 1 兜底）。

#### F7 🟢 `scripts/reflect-digest.sh:39-43` — 日志错误聚合未过敏感信息脱敏

**证据**：错误行仅做时间戳/UUID/长数字归一后**原样**写入 `lessons.md`；若错误文本含 URL query token/secret 片段会随反思素材留存。项目在 `src/chat/memory-history.ts:26` 已有 SECRET 正则，此处未复用。lessons.md 与日志同在 0600 state dir，泄漏面限于本机。

**修复建议**：聚合管道追加一层 `sed -E` 对 `token|secret|key|Bearer` 模式打码，或标注「该文件勿外传」。

#### F8 🟢 `scripts/start.sh:110-115` — restart 分支打印的 `$pid` 可能陈旧/为空

**证据**：`stop && start && printf '✅ MiniPiBot 重启成功（PID %s）。\n' "$pid"`——POSIX sh 函数内赋值是全局的，`$pid` 依赖 start() 是否走到 `pid=$!`；若 start() 因「已在运行」提前 return，打印的是旧值或空。

**修复建议**：restart 分支改为由 start() 输出成功信息（或读 pid_file）后再打印。

#### F9 🟢 `scripts/boot-guard.mjs:340-347` — 等待 launcher 锁无 stale 检测

**证据**：`while (fs.existsSync(lockDir) && Date.now() < lockEnd) await sleep(500)`——start.sh 崩溃（kill -9）残留锁目录时，5 秒后仍调 start.sh，后者因 `mkdir` 失败 exit 1，自动重拉失败。systemd 模式不依赖此路径（exit 1 交 Restart=always），影响限于 daemon 自拉形态。

**修复建议**：锁目录超过 10 分钟视为 stale 并清理（记录锁内 pid 文件时间戳）。

#### F10 🟢 `scripts/dev.mjs:102-114` 与 `bin/minipibot.js` — 信号转发/退出码映射逻辑重复且口径不一

**证据**：bin shim 退出码复刻 `130/129/149/143`（SIGHUP/SIGBREAK 细化），dev.mjs 仅 `130/143` 两类；两处逻辑近重复。

**修复建议**：抽出 `scripts/forward-signals.mjs` 共用；或 dev.mjs 注释指明与 shim 的差异是有意的（可接受）。

#### F11 🟢 `deploy/minipibot.service:ReadWritePaths` — 安装树整体可写

**证据**：`ReadWritePaths=/opt/minipibot`（自更新需写 dist/ 与 git 工作区）。ProtectSystem=strict 下这一条打开了整个安装树（含 scripts/、deploy/）。自更新确实需要，属 trade-off。

**修复建议**：可评估窄化为 `ReadWritePaths=/opt/minipibot/dist /opt/minipibot/.git /opt/minipibot/node_modules`（按 /update 实际写入面），保持提示级。

### 3.2 src/ops + src/infra + src/config（分区定向审查）

#### F12 🟠 `src/ops/update-artifact.ts:31` — 预构建产物拉取 fetch 无超时/AbortSignal

**证据**：`const res = await fetch(url); const body = Buffer.from(await res.arrayBuffer());`——产物源挂起时 `/update` 事务无限期阻塞（模块自述「任一步失败返回 fallback」，但挂起不是失败）。同库其它网络点均有超时（hooks.ts:150、check-mcp-sdk.mjs:15 用 `AbortSignal.timeout`）。

**修复建议**：加 `signal: AbortSignal.timeout(30_000)`，超时走既有 fallback 分支。

#### F13 🟡 `src/ops/update-artifact.ts:32` — 下载体无大小上限，整包读入内存

**证据**：二进制+SHA+REV 三次下载均 `Buffer.from(await res.arrayBuffer())`；产物源异常返回超大响应时，在 Pi（MemoryMax=450M）上可 OOM。

**修复建议**：校验 `content-length` 或流式读取、超上限（如 100MiB）中止回落 fallback。

#### F14 🟡 `src/ops/orca-bridge.ts:199` — 子进程 stdout/stderr 无上限累积

**证据**：`out += d.toString("utf8")` 无截断；与全库其它 exec 点口径不一致（update-worker 4MiB、coding-exec 128KiB、orca-status 256KiB）。30s 超时窗口内 CLI 刷屏可耗尽 Pi 内存。

**修复建议**：复用 coding-exec.ts runProcess 的 capture 模式（超限截断+标记）。

#### F15 🟡 `src/ops/service.ts:249` — daemonStop 强杀前未复核 pid 身份

**证据**：90s 轮询后 `if (isPidAlive(pid)) { ... killTree(pid); }`——等待期间目标退出且 pid 被复用时误杀无辜进程；与本文件入口（228 行只查一次）及自建不变量「身份不匹配绝不 kill」相悖；update-recovery.ts:159 已有正确的复核口径可对齐。

**修复建议**：killTree 前再调一次 `checkPidIdentity(config, pid)`，mismatch/gone 则清 pid 文件并跳过强杀。

#### F16 🟡 `src/ops/scheduler.ts:28` — jobs.json 解析失败被空吞，全部 cron 静默失效且零日志

**证据**：`} catch { return []; }`——一个 JSON 语法错误即静默禁用所有定时任务，用户只看到「任务再不触发」，与 config.json 的 fail-closed 校验风格不一致。

**修复建议**：catch 中至少 `log.warn("[scheduler] jobs.json 读取失败，全部任务未加载", err)`，或 fail-closed 上抛由启动路径呈现。

#### F17 🟡 `src/ops/serve.ts:64` — serveMain 单函数约 620 行

**证据**：64 行起至 ~682 行，串装 config/通道/router/sweeper/shutdown 全部装配，是该分区唯一显著超长函数。

**修复建议**：按既有 buildApprovalStack/buildBackgroundServices 模式继续拆（channel/router/shutdown 各自成函数）。

#### F18 🟢 `src/ops/scheduler.ts:53` — start() 同名 job 覆盖不清旧 interval

**证据**：`this.timers.set(job.name, setInterval(...))`——jobs.json 出现重复 name 或 start() 被调用两次时，旧 timer 泄漏（busy 守卫防住双跑，但空拍唤醒翻倍）。

**修复建议**：start() 先 `this.stop()` 或 set 前 `if (this.timers.has(...)) clearInterval`。

#### F19 🟢 `src/ops/serve.ts:301` — memoryAdmins Map 按 chatKey 无界增长

**证据**：仅失败或 /clear 时删除；长期运行对每个曾写记忆候选的会话永久持有 Promise 实例。

**修复建议**：加 LRU 上限（可参照 serve-approval.ts:102 workspaceRegistry 的 64 条 FIFO 淘汰）或 sweeper 按会话存活态淘汰。

#### F20 🟢 `src/ops/boot-recovery.ts:77` — isPidAlive 把 EPERM 判为「已死」，与 workspaces.ts:141 口径相反

**证据**：`try { process.kill(pid, 0); return true; } catch { return false; }`——跨用户场景（如系统服务 vs 用户进程）误判进行中的实例并重复拉起。同文件库内两种语义并存。

**修复建议**：统一为 `return err?.code === "EPERM"`（视为存活）。

#### F21 🟢 `src/config/config.ts:391` — .env 模板首写用 existsSync 预检 + "w" flag，存在 TOCTOU 覆盖窗口

**证据**：`if (!fs.existsSync(dotenv)) fs.writeFileSync(dotenv, ..., { mode: 0o600 })`——两进程并发首次启动时后写者可把先写者的 .env 截断为模板；同库 ctrl-token（control-channel.ts:47）已用 `flag: "wx"` 的正确口径。

**修复建议**：改 `{ mode: 0o600, flag: "wx" }`，EEXIST 跳过。

### 3.3 src/chat + src/agent + src/channel（分区定向审查）

#### F37 🟠 `src/chat/approval-envelope.ts:90` — 任务信封族匹配放行粒度过宽：批准 `npm run build` 即放行 `npm run <任意脚本>`

**证据**：register() 构造家族键 `[parts.exec, parts.positional[0] ?? ""].join(" ")`（`npm run build` → 家族 "npm run"），allows() 按同粒度匹配且不比较 flag——审批卡展示的精确命令与实际放行族不一致（approval-cards.ts:418 只展示模型声明的原始命令）。

**修复建议**：家族键纳入计划声明的首个完整位置序列（或在 planApprovalCard 明示实际放行粒度为 exec+子命令），allows() 对非路径位置参数做与规则层一致的约束。

#### F38 🟠 `src/chat/shell-task.ts:420` — fallback 审批路径下 'executed' 结局不对账，任务永久停留在 awaiting_approval

**证据**：outcome.status === "fallback" 时步骤置 awaiting_approval 后返回；而对账单点 settleAwaitingShellTasks 首行 `if (event.kind !== "denied" && ... && event.kind !== "superseded") return;`——批准并真实执行的结局（exitCode/terminal）不进对账：任务无终态、执行事实丢失，BRD-029 复盘桥 onTerminal 永不触发。

**修复建议**：settleAwaitingShellTasks 增加 executed/approved_only/approved_failed 结局对账，按 event.exitCode/terminal 将匹配内容的 awaiting_approval 步置 done/failed 并收敛终态。

#### F39 🟡 `src/chat/approval-envelope.ts:161` — 信封路径前缀约束只作用于 isPathLike 的 token，裸相对文件名不受约束

**证据**：`if (!isPathLike(token)) continue;`（isPathLike 要求含 `/`、`\`、`..`、`~`）——计划 paths=["src/"] 时 `kubectl apply -f secrets.yaml` 的裸名参数仍自动放行。

**修复建议**：对文件操作语义的命令族将裸名 token 视为相对 workspaceRoot 参与前缀校验，而非跳过。

#### F40 🟡 `src/channel/wecom.ts:229` — 群聊流式气泡 10 分钟到期无兜底，超窗轮次最终答复静默丢失

**证据**：群聊 `canPushFallback=false` → checkExpired 恒 false；到期后 `throw sent.error` 进外层 catch 仅记日志（「送达失败不重跑本轮」）。turnTimeoutMs 可配置大于 STREAM_SAFE_WINDOW_MS（10 分钟）。

**修复建议**：群聊到期降级改用 sendMessage(chatid)（pushMarkdown 已支持群寻址）；或对群聊轮强制 clamp 超时 < STREAM_SAFE_WINDOW_MS。

#### F41 🟡 `src/channel/attachments.ts:501` — setExpiry（同步 writeFileSync）在 try 之外，磁盘满/权限错误使整次图片追问变成笼统报错

**证据**：`this.setExpiry(job, ...)` 位于 try 之前；同文件 resolveImage/startSummary 都对 setExpiry 包了 try/catch，口径不一致。

**修复建议**：setExpiry 移入 try 或包 try/catch 降级为仅内存续期，对齐「续期失败不阻塞读取」口径。

#### F42 🟡 `src/channel/wecom.ts:267` — 附件处理器错误被完全吞掉且零日志

**证据**：`try { answer = await handle(...); } catch { answer = "附件处理失败，请重新发送。"; }`——附件链路故障（下载/解析/视觉交接）在日志中无任何痕迹。

**修复建议**：catch 中补 `log.warn("[wecom] attachment handle failed:", err)` 后再回固定文案。

#### F43 🟢 `src/chat/memory-history.ts:625` — FTS5 MATCH 的 scope 未做引号转义，chatKey 含 `"` 时该会话历史检索恒报错

**证据**：`scope:"${scope}"` 直接内插（term 已做 `""` 转义，scope 没有）；无越权（数据行仍受 `m.scope=?` 约束），仅功能失效。

**修复建议**：scope 同样 `replaceAll('"', '""')` 或改参数化辅助列匹配。

#### F44 🟢 `src/chat/mcp-assembly.ts:446` — MCP 写操作武装表 armed 仅在「同参数原样重发」时删除，批准后未重发的条目进程生命周期内永久滞留

**修复建议**：低频 sweeper 或 session_shutdown 钩子中按 expires 清理过期条目。

#### F45 🟢 `src/chat/shell-task.ts:119` — ShellTaskStore.lastOutcome 内存 Map 按 id 无界增长（prune() 只删磁盘文件不回收内存）

**修复建议**：prune() 同步清理对应 lastOutcome 键，或改有界 LRU。

### 3.4 src/cli + src/gateway + tools/（分区定向审查）

#### F22 🟠 `src/cli/commands/config.ts:184` — runJobNow 在 finally 里 process.exit，--notify 时结果不打印、错误被吞、退出码恒 0

**证据**：`finally { await session.dispose(); if (notify) process.exit(EXIT.ok); }`——notify 分支下函数永不返回：任务结果 summary 不输出、runTurn/push 抛出的错误被吞、CLI 恒以 0 退出（调用方无法感知失败）。

**修复建议**：先由调用方输出结果再退出（process.exitCode + drain），或把 exit 移到 runJobRun 打印 summary 之后、catch 中以非 0 码退出。

#### F23 🟡 `tools/remote-backend.ts:65` — authorizedDir 未转义直接插进远端单引号 bash 串（command 有转义、目录没有）

**证据**：`return \`timeout ${...} bash -c 'cd ${config.authorizedDir} && ${command.replaceAll("'", "'\\''")}'\``——含空格/单引号的授权目录即断引号（跑错目录或形成注入面）。

**修复建议**：对 authorizedDir 做同样的 `replaceAll("'", "'\\''")` 转义，或在 readRemoteConfig 校验其匹配 `/^[\w./-]+$/`。

#### F24 🟡 `tools/remote-backend.ts:102` — RemoteWorkspaceTransport 接受绝对 remotePath 且未转义拼进远端 shell 串

**证据**：`runner(sshArgv(opts.config, \`cat "${resolved}"\`))` 与 `tee "${resolved}"`——可读/写远端任意绝对路径；含 `"` / `$` / 反引号的路径可在远端注入。

**修复建议**：transport 内强制 `containsPath(authorizedDir)` 收口（拒绝绝对逃逸路径），并对路径做 shlex 转义或白名单校验后再拼接。

#### F25 🟡 `tools/orca-cli.ts:205` — isReadOnly 对任何含 --help 的 argv 直接放行，审批门禁 fail-open

**证据**：`if (args.includes("--help")) return true;`——变更类命令的审批依赖外部 orca-ide 对 --help 先短路再执行的假设；`job delete --help` 这类 argv 即绕过审批卡。

**修复建议**：收紧为「--help 是最后一个元素且无其他副作用 flag」或按子命令 schema 校验后放行。

#### F26 🟡 `tools/risk.ts:445` — expandGlob 把绝对路径 glob 当 cwd 相对路径解析，审批影响预览失真

**证据**：`pattern.split(path.sep)` 后一律 `fs.readdirSync(path.resolve(cwd, dir || "."))`——`rm -rf /var/log/x*` 的审批卡会报「目标路径不存在或为空」，误导审批人。

**修复建议**：`path.isAbsolute(pattern)` 时以根段为锚点 walk 绝对基路径。

#### F27 🟡 `tools/archives.ts:434` — extractTar 从不执行 maxMemberUncompressed 单成员上限

**证据**：只按 `maxTotalUncompressed` 累计校验，`await pipeline(source, fs.createWriteStream(...))` 前无单成员检查——单个 tar 成员可达 512MB，绕过文档化的 64MiB 成员限额（extractZip 有 limitCounter 而 tar 路径没有）。

**修复建议**：每个非目录成员解压前校验 `header.size > limits.maxMemberUncompressed` 即跳过/报错，与 extractZip 口径对齐。

#### F28 🟡 `tools/job-process.ts:366` — 环形缓冲每 chunk 全量 Buffer.concat，O(事件数×容量)

**证据**：`const merged = Buffer.concat([record.ring, chunk])`——逐行输出的作业在小 chunk 高频事件下每事件整容量拷贝，Pi 单核跑满。

**修复建议**：预分配固定容量缓冲 + 写入偏移轮转（或凑批 flush）。

#### F29 🟡 `tools/coding-sandbox.ts:404` — bwrapInvocation 每条沙箱命令同步重扫授权目录（opendirSync/readSync），阻塞事件循环

**证据**：上限 2 万条目的同步遍历发生在每条命令启动路径上。

**修复建议**：按 (host, mtime) 缓存扫描结果（TTL 内复用挂载参数），或改异步遍历。

#### F30 🟢 `tools/media.ts:123` — incrementDailyUsage 无锁 read-modify-write，并发丢自增

**证据**：`readDailyUsage` 后直接 `writeJsonAtomic(..., { count: current + 1, ... })`——当日额度计费护栏可被并发稍微击穿。

**修复建议**：写盘回调内重读再自增，或按 dateKey 串行化累加。

#### F31 🟢 `tools/archives.ts:202` — 不支持的 zip method 抛错时 dest WriteStream 不销毁，fd 泄漏 + 0 字节残留文件

**证据**：`const dest = fs.createWriteStream(target, ...)` 先创建，`else throw` 时未 `dest.destroy()`。

**修复建议**：method 校验提前到 createWriteStream 之前（或 else 分支 destroy）。

#### F32 🟢 `src/gateway/middleware.ts:14` — Bearer scheme 大小写敏感，RFC 7235 规定 scheme 不敏感

**证据**：整串 `Bearer ${token}` 哈希比对——`bearer <token>` 被拒（fail-closed 方向，属兼容性坑非漏洞）。

**修复建议**：`/^bearer\s+/i` 解析 scheme 后对凭证部分恒定时间比较。

#### F33 🟢 `tools/media.ts:346` — deliverMedia 用 readFileSync 整读产物（可配到 100MB），同步阻塞事件循环

**修复建议**：改 fs/promises.readFile 或流式上传，保持 guardDelivery 校验顺序。

#### F34 🟢 `tools/job-process.ts:242` — submit 用正则从 execute() 成功文案反解 jobId，文案一改即静默「作业注册失败」

**证据**：`/作业 (\S+) 已在后台启动/.exec(receipt.summary)?.[1]`。

**修复建议**：让 execute 直接返回 `{ jobId }` 结构化值，文案仅作展示。

#### F35 🟢 `src/cli/commands/config.ts:368` — writeWorkspaces 裸 writeFileSync 直写 workspaces.json，中断留截断 JSON

**证据**：项目其他状态文件均走原子写（writeJsonDurable/writeJsonAtomic），此处例外。

**修复建议**：改用 writeJsonAtomic，与 config-files 惯例一致。

#### F36 🟢 `tools/acp-client.ts:300` — ACP fs/read_text_file 无大小上限整读 + split 双倍内存

**证据**：`fs.readFileSync(safePath, "utf8")` 后按需 `content.split("\n")`——引擎请求大文件在 2GB Pi 上内存尖峰。

**修复建议**：先 fstat 限额（如 ≤10MB）再读；带 line/limit 时流式跳读。

---

## 4. 优化建议（按优先级）

> 与第 3 节发现一一对应（括号内为发现编号）。P0=缺陷/安全，须修；P1=性能/健壮性，应修；P2=可读性/结构，择机。

### P0（缺陷/安全，须修）

本轮**未发现**可直接利用的注入/越权漏洞（🔴 级为空）。以下为会产生错误行为或安全收紧的缺陷级项：

| # | 位置 | 问题 | 一句话改法 |
|---|---|---|---|
| 1 | `src/chat/approval-envelope.ts:90` (F37) | 批准 `npm run build` 实际放行 `npm run <任意脚本>`，审批展示与放行粒度不一致 | 家族键纳入完整首个位置序列，或审批卡明示放行粒度 |
| 2 | `src/chat/shell-task.ts:420` (F38) | fallback 审批后真实执行的结局不对账，任务永久 awaiting_approval、执行事实丢失 | settleAwaitingShellTasks 对 executed/approved_* 结局补对账收敛终态 |
| 3 | `src/cli/commands/config.ts:184` (F22) | `job run --notify` 在 finally 里 process.exit：结果不打印、错误被吞、退出码恒 0 | 先输出结果再退出（exitCode + drain），catch 非零退出 |
| 4 | `scripts/reflect-brd-new.sh:13-16` (F1) | TEMPLATE.md/INDEX.md 双缺失 + sed 顺序/转义缺陷 → 空文件静默登记 | 模板入库 + `set -eu` + 标题参数转义 |
| 5 | `src/ops/update-artifact.ts:31` (F12) | /update 产物拉取 fetch 无超时，挂起即事务永久阻塞 | `signal: AbortSignal.timeout(30_000)` 走既有 fallback |
| 6 | `src/ops/service.ts:249` (F15) | daemonStop 90s 等待后 killTree 不复核 pid 身份，PID 复用即误杀无辜进程 | killTree 前再调 checkPidIdentity，mismatch 跳过强杀 |

### P1（性能/健壮性，应修）

| # | 位置 | 问题 | 一句话改法 |
|---|---|---|---|
| 1 | `tools/remote-backend.ts:65,102` (F23/F24) | authorizedDir 未转义进远端 bash 串；transport 接受绝对 remotePath 未收口 | 目录统一 shlex 转义 + containsPath(authorizedDir) 强制收口 |
| 2 | `tools/orca-cli.ts:205` (F25) | `--help` 出现即判只读，变更命令审批 fail-open | 收紧为尾参 + 无副作用 flag，或按子命令 schema 校验 |
| 3 | `src/chat/approval-envelope.ts:161` (F39) | 路径前缀约束对裸相对文件名不生效 | 文件操作族把裸名 token 按 workspaceRoot 参与前缀校验 |
| 4 | `src/channel/wecom.ts:229` (F40) | 群聊流式气泡到期无兜底，超窗答复静默丢失 | 群聊到期降级 sendMessage(chatid)，或 clamp 轮超时 < 安全窗口 |
| 5 | `src/ops/update-artifact.ts:32` (F13) | 下载体无上限整包入内存，Pi 450M 上限可 OOM | content-length 预检或流式读取超限中止 |
| 6 | `src/ops/orca-bridge.ts:199` (F14) | CLI stdout/stderr 无上限累积，口径与全库不一致 | 复用 runProcess 的截断 capture 模式 |
| 7 | `tools/risk.ts:445` (F26) | 绝对路径 glob 按 cwd 解析，审批影响预览报「不存在」误导审批人 | isAbsolute 时以根段锚点 walk |
| 8 | `tools/archives.ts:434` (F27) | tar 解压不执行单成员 64MiB 限额（zip 有、tar 无） | 成员解压前校验 header.size 上限 |
| 9 | `src/ops/scheduler.ts:28` (F16) | jobs.json 解析失败空吞返回 []，全部 cron 静默失效零日志 | catch 加 log.warn 或 fail-closed 上抛 |
| 10 | `scripts/start.sh:66,79` (F2) | grep 固定串解析 active.json，格式漂移即静默不拉看门狗 | 改用 field() 宽松提取 phase |
| 11 | `scripts/install-macos.sh:35` (F3) | Node 版本只查 major ≥22，22.0–22.18 误判就绪 | 对齐 22.19 minor 校验 |
| 12 | `scripts/install-macos.sh:48`、`install-windows.ps1:77` (F4) | 更新仓库 reset --hard 不查脏树（Pi 版有检查），静默丢本地改动 | 三平台统一脏树拒绝 |
| 13 | `bin/minipibot.js:7` (F5) | 无 Node 版本守卫，旧 Node 晦涩报错 | shim 头部版本检查 + 明确报错 |
| 14 | `tools/job-process.ts:366` (F28) | 环形缓冲每 chunk 全量 concat，高频输出 Pi 单核跑满 | 预分配固定容量 + 偏移轮转 |
| 15 | `tools/coding-sandbox.ts:404` (F29) | 每条沙箱命令同步重扫授权目录阻塞事件循环 | (host, mtime) 缓存扫描结果 |
| 16 | `src/channel/attachments.ts:501` (F41) | setExpiry 在 try 外，磁盘异常使图片追问整次失败 | 移入 try / 降级仅内存续期 |
| 17 | `src/channel/wecom.ts:267` (F42) | 附件错误零日志吞掉，链路故障无法定位 | catch 补 log.warn |
| 18 | `scripts/boot-guard.sh/mjs` (F6) | active.json 字段驱动路径无白名单校验即 rm -rf/git reset | repoDir/backup 路径前缀校验，不满足拒绝回滚 |

### P2（可读性/结构，择机）

| # | 位置 | 问题 | 一句话改法 |
|---|---|---|---|
| 1 | `src/ops/serve.ts:64` (F17) | serveMain 单函数 ~620 行串装全部装配 | 按既有 builder 模式拆 channel/router/shutdown |
| 2 | `tools/job-process.ts:242` (F34) | 从成功文案正则反解 jobId，文案一改即静默失败 | execute 返回 `{ jobId }` 结构化值 |
| 3 | `scripts/dev.mjs` vs `bin/minipibot.js` (F10) | 信号转发逻辑重复且退出码映射口径不一 | 抽共用模块或注释声明差异 |
| 4 | `src/gateway/middleware.ts:14` (F32) | Bearer scheme 大小写敏感（RFC 7235 应不敏感） | `/^bearer\s+/i` 解析后恒定时间比较凭证 |
| 5 | `src/config/config.ts:391` (F21) | .env 模板首写 existsSync+w flag 有 TOCTOU 覆盖窗口 | `flag: "wx"` 与 ctrl-token 口径对齐 |
| 6 | `src/cli/commands/config.ts:368` (F35) | workspaces.json 裸 writeFileSync 非原子写 | 改 writeJsonAtomic |
| 7 | `tools/media.ts:123,346` (F30/F33) | 额度无锁 RMW 丢自增；投递 readFileSync 整读阻塞 | RMW 重读自增；改异步/流式读取 |
| 8 | `tools/archives.ts:202` (F31) | 不支持的 zip method 抛错时 fd 泄漏 + 0 字节残留 | 校验提前或 else 分支 destroy |
| 9 | `tools/acp-client.ts:300` (F36) | read_text_file 无上限整读 + split 双倍内存 | fstat 限额 + 流式跳读 |
| 10 | `src/ops/boot-recovery.ts:77` (F20) | EPERM 判死与 workspaces.ts 口径相反 | 统一 EPERM 视为存活 |
| 11 | `src/ops/scheduler.ts:53` (F18) | start() 同名 job 覆盖不清旧 interval | set 前 clearInterval 或先 stop() |
| 12 | `src/ops/serve.ts:301` (F19) | memoryAdmins Map 无界增长 | LRU 上限或 sweeper 淘汰 |
| 13 | `src/chat/memory-history.ts:625` (F43) | FTS5 scope 未转义，含 `"` 的会话检索恒失败 | scope 同步做 `""` 转义 |
| 14 | `src/chat/mcp-assembly.ts:446` (F44) | armed 武装表批准后未重发条目永久滞留 | sweeper/钩子按 expires 清理 |
| 15 | `src/chat/shell-task.ts:119` (F45) | lastOutcome 内存 Map 无界增长 | prune() 同步回收或 LRU |
| 16 | `scripts/reflect-digest.sh:39` (F7) | 日志错误聚合未过 SECRET 脱敏 | 聚合管道追加打码层 |
| 17 | `scripts/start.sh:114` (F8) | restart 打印陈旧/空 $pid | 成功信息由 start() 输出 |
| 18 | `scripts/boot-guard.mjs:340` (F9) | launcher 锁无 stale 检测 | 超龄锁清理 |
| 19 | `deploy/minipibot.service` (F11) | ReadWritePaths 安装树整体可写（自更新 trade-off） | 评估窄化写入面 |
| 20 | package.json / tsconfig (补充) | 无 lint 基建（仅 tsc --noEmit）；未启用 noUncheckedIndexedAccess | 引入 eslint（flat config）+ 开启该开关 |

---

## 5. 覆盖率与未覆盖面声明

- **已审查**：262 文件 / 69,547 行（bin 全文、deploy 全文、scripts 全文、根配置全文、src+tools 分区定向）；
- **未覆盖**：`test/` 46,900 行（仅作量化依据，未审内部质量）、`package-lock.json` 供应链逐项审计、`memory/`、`skills/`（非代码面）、`.github/` 工作流细节；
- **发现统计**：45 条（🟠×5 / 🟡×21 / 🟢×19），每条含 file:line 证据与修复建议；详见第 3 节，分级修复清单见第 4 节。

---

## 附录 A：量化指标（六维支撑数据）

| 指标 | 数值 | 说明 |
|---|---|---|
| `as any` / `@ts-ignore` | **0 / 0** | 类型纪律极佳 |
| TODO/FIXME 技术债标记 | **0** | 仅 TODO_ 业务常量名，非技术债 |
| 测试文件 / 用例数 / 行数 | 192 / ~1,770 / 46.9k | 测试:源码 ≈ 0.70:1（行数） |
| 变异测试 | 9 个变异体 | 全部瞄准边界语义（>= vs >、merge、retention） |
| setInterval 使用 | 8 处 | 定时器面小，泄漏点集中可审 |
| AbortSignal 使用面 | 81 文件 | 超时意识整体良好（个别遗漏见 F12） |
| `catch {}` 空吞 | 468 处 | 绝大多数为 kill/cleanup 类合法静默；危险个案见 F16 与分区发现 |
| console.* in src | 37 处 | 分布集中在 cli/entry/mcp-stdio 等 CLI 输出面，合理 |
| child_process 使用面 | 20+ 文件 | 未见用户输入直达 shell 的拼接（分区审查确认） |
