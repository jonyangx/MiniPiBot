# BRD-047：code-review P1 修复批（健壮性/性能×18 + 安全收紧×5）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | **已实现（2026-12-24，feature/047-p1-fixes 41 commits，§3 实施记录）** |
| 日期 | 2026-12-24 |
| 来源 | VTO 平台 code-review 任务 `tsk_82c9dee9ec72` 交付报告 `docs/reviews/2026-12-code-review-findings.md` §4 P1 表（18 条，其中 F23/F24/F25/F39/F6 属安全收紧面） |
| 需求一句话 | 收敛审查报告 §4 P1 十八条：远端命令注入收口、审批 fail-open 收紧、路径前缀校验补洞、流式下载上限、无界缓冲治理、cron 静默失效、脚本解析脆弱性、安装守卫对齐、rm -rf 白名单——行为恒收紧不扩权。 |
| 范围 | 十八处各自局部修复，按域分四组实施：**tools/ 安全收紧组**（F23/F24/F25/F26/F27/F28/F29）、**src/ 健壮性组**（F39/F40/F41/F42/F13/F14/F16）、**scripts/ 守卫组**（F2/F3/F4/F5/F6）、**性能组**（F28/F29）——F6/F28/F29 跨组归属以其主修面计 |
| 不做 | 审批安全边界语义不动（敏感/硬拒先行不可放行、删除类永不自动放行）；不放宽任何现有拒绝面；P2×20 另批（BRD-048）；不新增常驻进程与重依赖 |
| 验收 | ①每条带回归测试（先失败后通过）；②`npm test` 全量绿 + `npm run build`（tsc --noEmit）绿；③平台守卫测试（platform-guard）不破；④安全收紧五条（F23/F24/F25/F39/F6）正反两路测试：放行面不扩大 + 合法路径不误伤 |

## 1. 十八条修复项（与报告 §4 P1 表一一对应）

### tools/ 安全收紧组

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F23 | `tools/remote-backend.ts:65,102` | authorizedDir 未转义进远端 bash 串——目录名含 shell 元字符即注入 | 目录统一 shlex 转义 |
| F24 | `tools/remote-backend.ts:102` | transport 接受绝对 remotePath 未收口 | containsPath(authorizedDir) 强制收口，越界拒绝 |
| F25 | `tools/orca-cli.ts:205` | `--help` 出现即判只读——变更命令带 `--help` 字样即绕过审批（fail-open） | 收紧为尾参 + 无副作用 flag 判定，或按子命令 schema 校验只读性 |
| F26 | `tools/risk.ts:445` | 绝对路径 glob 按 cwd 解析——审批影响预览报「不存在」，误导审批人 | isAbsolute 时以根段锚点 walk |
| F27 | `tools/archives.ts:434` | tar 解压不执行单成员 64MiB 限额（zip 有、tar 无）——解压炸弹单成员可撑爆磁盘 | 成员解压前校验 header.size 上限 |

### src/ 健壮性组

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F39 | `src/chat/approval-envelope.ts:161` | 路径前缀约束对裸相对文件名不生效——`rm foo.txt` 绕过 workspaceRoot 前缀校验 | 文件操作族把裸名 token 按 workspaceRoot 解析后参与前缀校验 |
| F40 | `src/channel/wecom.ts:229` | 群聊流式气泡到期无兜底——超窗答复静默丢失 | 群聊到期降级 sendMessage(chatid)，或 clamp 轮超时 < 安全窗口 |
| F41 | `src/channel/attachments.ts:501` | setExpiry 在 try 外——磁盘异常使图片追问整次失败 | 移入 try / 降级仅内存续期 |
| F42 | `src/channel/wecom.ts:267` | 附件错误零日志吞掉——链路故障无法定位 | catch 补 log.warn |
| F13 | `src/ops/update-artifact.ts:32` | 下载体无上限整包入内存——Pi 450M 上限可 OOM | content-length 预检或流式读取超限中止 |
| F14 | `src/ops/orca-bridge.ts:199` | CLI stdout/stderr 无上限累积，口径与全库不一致 | 复用 runProcess 的截断 capture 模式 |
| F16 | `src/ops/scheduler.ts:28` | jobs.json 解析失败空吞返回 []——全部 cron 静默失效零日志 | catch 加 log.warn（fail-open 保可用）或 fail-closed 上抛，以实现最小扰动为准 |

### scripts/ 守卫组

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F2 | `scripts/start.sh:66,79` | grep 固定串解析 active.json——格式漂移即静默不拉看门狗 | 改用字段宽松提取（field-level 提取 phase） |
| F3 | `scripts/install-macos.sh:35` | Node 版本只查 major ≥22——22.0–22.18 缺 22.19+ 修复仍误判就绪 | 对齐 22.19 minor 校验 |
| F4 | `scripts/install-macos.sh:48`、`install-windows.ps1:77` | 更新仓库 reset --hard 不查脏树（Pi 版有检查）——静默丢本地改动 | 三平台统一脏树拒绝 |
| F5 | `bin/minipibot.js:7` | 无 Node 版本守卫——旧 Node 晦涩报错 | shim 头部版本检查 + 明确报错 |
| F6 | `scripts/boot-guard.sh/mjs` | active.json 字段驱动路径无白名单校验即 rm -rf/git reset——字段被污染即任意路径删除 | repoDir/backup 路径前缀校验（白名单内才执行），不满足拒绝回滚并告警 |

### 性能组

| # | 位置 | 问题 | 改法 |
|---|---|---|---|
| F28 | `tools/job-process.ts:366` | 环形缓冲每 chunk 全量 concat——高频输出 Pi 单核跑满 | 预分配固定容量 + 偏移轮转 |
| F29 | `tools/coding-sandbox.ts:404` | 每条沙箱命令同步重扫授权目录阻塞事件循环 | (host, mtime) 缓存扫描结果 |

## 2. 实施约束

- TDD：每条先写失败回归测试（锁定报告所述缺陷行为）再修，测试与修复同分支提交。
- 安全收紧五条（F23/F24/F25/F39/F6）正反两路：①放行面不扩大（原放行行为不受新校验误伤）；②拒绝面生效（构造越界/注入/绕过输入被拒）。缺任一路不算验收通过。
- 平台守卫：新增代码不直读 `process.platform`、不硬编码 `/bin/bash`、`/bin/sh`（`test/infra/platform-guard.test.ts` 扫描守卫红线）；跨平台语义走 `src/infra/platform.ts`。
- 行为恒收紧：所有改动方向为「减少静默失败 / 减少无界资源 / 收紧放行面」，不得借机扩权或放宽任何现有拒绝逻辑。
- F4 三平台统一以 Pi 版（Linux）检查逻辑为口径基准，macOS/Windows 对齐。

## 3. 实施记录（2026-12-24，四组代理 TDD 实施，编排者独立复核）

### 3.1 commit 对（RED → fix，分支 feature/047-p1-fixes，41 commits）

**组1 tools/ 安全收紧（10 commits）**

| # | RED | fix |
|---|---|---|
| F23 | `2144513` | `eee397e` authorizedDir 双层 shlex 单引号转义（内层 cd 载荷 + 外层 bash -c，空格/单引号双保真） |
| F24 | `6e6705f` | `12ef60f` transport 四操作（read/write/list/stat）全收口：containsPath 单点 + 单引号转义（修全族而非单点） |
| F25 | `54e3d27` | `09b157c` 删除 `--help` 无条件放行 fail-open 分支，READONLY 白名单为唯一判据；连带两处存量测试按新语义更新 + 六处指引文案改口径 |
| F26 | `f7b3ee6` | `9eb077e` 绝对 glob 通配前缀 statSync 落位（处理 macOS `/var` 符号链接）+ 根段锚点 walk |
| F27 | `2d8f6e1` | `c6bb9a8` tar 成员解压前校验 header.size 上限（校验位置在 mkdir/pipeline 前，超限零副作用） |

**组2 src/ 健壮性（15 commits，含类型收口）**

| # | RED | fix |
|---|---|---|
| F39 | `38e9ca2` | `1db0fe2` + `8f9b6eb` FILE_OPERAND_PROGRAMS 白名单裸名位置参数按 workspaceRoot 解析走 pathAllowed（含 safeReal 符号链接防护）；已知收紧面：`kubectl get pods` 类非文件裸名需显式声明 paths |
| F40 | `ce8f9dc` | `51b95dd` 群聊气泡到期降级 pushMarkdown(chatid) 补发未送达分片（取补发案非 clamp 超时，不动宿主配置面） |
| F41 | `bd19ce7` | `855a965` setExpiry 独立 try/catch 降级仅内存续期 |
| F42 | `ce164c6` | `0000c19` 附件 catch 补 log.warn，用户固定文案不变 |
| F13 | `46aadcd` | `619771a` 下载双保底：content-length 预检 + 流式累计超限中止（chunked 由流式侧兜住），超限回落 fallback；上限 100MiB |
| F14 | `e79be97` | `3671f6f` cappedCapture 单点复用（自 runProcess 提出），256KiB 口径 |

**组3 scripts/ 守卫（10 commits）**

| # | RED | fix |
|---|---|---|
| F2 | `4a8957b` | `2fbda92` active.json phase 字段宽松提取 |
| F3 | `27101f7` | `884eda4` Node 版本对齐 22.19 minor 校验（字段化数值比较，零 sort -V） |
| F4 | `2fe8622` | `5931fca` 三平台统一脏树拒绝（macOS/Windows 对齐 install-pi.sh 口径，检查先于 fetch/reset） |
| F5 | `2016aa9` | `5e7b86a` shim 头部版本守卫（纯 ES5 形态压可解析下限；`MINIPIBOT_TEST_NODE_VERSION` 注入口径照 MINIPIBOT_TEST_SDK 先例） |
| F6 | `4a550a3` | `f077b3b` 字段驱动路径白名单：repoDir 锚=安装根缺省链 / backupNodeModules 锚=`<repoDir>/.git/minipibot-repair-backups` / backupBinary 锚=`<stateDir>/self-repair/backups`（**按写端定谳，审查报告建议与写端不符**）；越界即告警+exit 1+事务保留。残余呈报：binaryPath 无单一锚点可依不入强制白名单（危险面仅在 backupBinary 已过白名单时可达） |

**组4 性能 + 追加（6 commits）**

| # | RED | fix |
|---|---|---|
| F28 | `b85b872` | `d69dee4` 环形缓冲预分配固定容量 + 偏移轮转（Buffer.concat 计数缝判据；读出口径逐字节不变不变量锁定） |
| F29 | `1adacfc` | `8734a81` 授权目录扫描缓存键 (host, mode, mask, mtime)（比原口径多进 mode/mask 防串表），mtime 未变 O(1) stat |
| 追加-1 | `c16dfb8` | `2c7ba43` **范围外致命修复**：Apple 自带 /bin/bash 3.2.57 `set -u` 下 `$VAR（`（标识符紧邻全角括号）解析为多字节变量名 → unbound variable，库存 macOS 跑更新路径必死（组3 实测复现）。修 install-macos.sh 并扫同类形态（`/$VAR/ 紧邻非 ASCII/`）追加修复 install-pi.sh×2、reflect-brd-new.sh×1，源码形态断言永久守卫 |

### 3.2 验证组（编排者独立复跑）

- 全量 `npm test`：**1840 tests / 1832 pass / 0 fail / 8 skipped**（skip 全为既有环境条件：python3/poppler/root/已知红测）
- `npm run build`（tsc --noEmit）：exit 0
- platform-guard 2/2（新增代码零 `process.platform`、零硬编码 shell 路径）
- 安全收紧五条正反两路齐备：F23 注入 bomb 零落盘 / F24 越界六形态全拒 + 授权内不误拒 / F25 变更命令出审批卡 + 合法只读免审 / F26 预览命中正确 / F6 污染字段零破坏 + 合法控制组全链路回滚
- 新增测试文件 12 个：remote-backend-brd047 / orca-cli-brd047 / wecom-brd047 / attachments-brd047 / update-artifact-brd047 / orca-bridge-brd047 / scheduler-brd047 / approval-envelope-brd047 / start-sh-watchdog / install-scripts / minipibot-shim / boot-guard-whitelist
