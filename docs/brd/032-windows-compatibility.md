# BRD-032 Windows 环境兼容补齐（业务代码 + 运维/开发脚本）

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-12-15，R1–R6 全量落地；macOS build/测试通过；Windows CI 矩阵与真机实测待跑）**；定案：D1 `dev.sh`/`dev-deps.sh`/`build.sh` 改为 `.mjs` 薄包装（`boot-guard.sh` 留纯 shell 兜底）、D2 `writeJsonDurable` 目录 fsync 降级在平台/持久化层单点收口、D3 `install-windows.ps1` 保持默认 SSH 克隆（支持 `-RepoUrl` 覆盖）、D4 Windows 自修复维持默认关闭至 `boot-guard.mjs` 冒烟通过 |
| 日期 | 2026-12-15 |
| 目标用户 | Windows 11 / Server 2022+ 运营者、终端操作员与开发者 |
| 需求一句话 | 在 BRD-013 平台抽象基座之上，补齐后续演进（BRD-014～031）与 `scripts/`/`package.json` 暴露的 **Windows 原生兼容缺口**，覆盖平台抽象层缺陷、持久化提交与审计契约、子进程/Shell/路径调用、服务更新与重启链路、以及全部开发/构建/安装/运维脚本的原生 Windows 运行能力 |
| 关联 | [BRD-012 反思自修复](012-reflection-self-repair.md)、[BRD-013 跨平台支持](013-cross-platform-support.md)、[BRD-016 CLI 模块化](016-cli-module.md)、[BRD-028 Shell 运维任务](028-shell-task-verification.md)、[BRD-031 评审与经验证据标准](031-review-evidence-standard.md) |
| 明确不做 | 不改变树莓派 Pi 4 作为一级生产平台的资源纪律（Linux 热路径零额外开销）；不引入 Docker/容器后端（沿用 BRD-013 用户定则）；不支持 32 位 Windows 或 Windows 10 以下老旧构建 |

> **2026-12-16 更新（用户拍板，取代上表「不把 PowerShell 开放为自由 Shell 方言（维持 git-bash 唯一语义）」一行）**：win32 脚本/命令/作业/编码执行弃 git-bash，改 **cmd.exe（ComSpec）为默认方言、失效回退 powershell.exe**——`src/infra/platform.ts` 新增 `resolveShell`/`shellScriptSpec`/`shellCommandSpec`/`checkShellReady`/`scriptFileExt`/`scriptFileContent`/`writeCommandBatchFile` 单点；win32 脚本自动 `.cmd` 落盘 + `@echo off` 静默 + CRLF + `exit /b %errorlevel%`；命令串经临时批处理执行（规避 `/c` 内联引号转义陷阱）；执行前 `checkShellReady` 校验 PATH/ComSpec（fail-closed 可读原因）；skill 固定脚本按平台落盘 `script.<sh|cmd|ps1>`；后台作业 `process_manage` win32 本地解禁。POSIX 分支逐字节不变（Linux 零回退）。

## 1. 背景与现状盘点（代码核实）

BRD-013 建立了 `src/infra/platform.ts` 单点抽象、平台化命令门禁、任务计划程序后端与基础 Windows 脚本（`start.ps1`/`*.bat`/`install-windows.ps1`）。但在其后的 BRD-014～031 迭代及开发脚本扩充中，业务代码与脚本层仍存在一批会在原生 Windows（PowerShell / cmd.exe）直接失败或静默退化的真实缺口：

| 类别 | 核实问题 | 代码/脚本位置 | 影响 |
|---|---|---|---|
| 平台抽象层 | `resolveExecutable()` 缺省 `pathEnv` 为 `""` 而非 `process.env.PATH`（`pathExt` 亦未读 `process.env.PATHEXT`） | [platform.ts](../../src/infra/platform.ts#L158-L203) | 真实调用（[coding-exec.ts](../../tools/coding-exec.ts#L267)、[doctor.ts](../../src/ops/doctor.ts#L112)）在 Windows 解析裸命令名必抛「PATH 上找不到可执行文件」 |
| 平台抽象层 | `safeOpenNoFollow` / `safeOpenAsyncNoFollow` 以 `real !== p` 严格字符串比较判定链接 | [platform.ts](../../src/infra/platform.ts#L369-L395) | 合法路径若含 `/` 或盘符大小写差异，在 Windows 误抛 `ELOOP` |
| 平台抽象层 | `isOwnerOnly` 依赖英文 `icacls` 组名子串；`{ ...process.env }` 浅拷贝未处理 Windows `Path`/`PATH` 大小写重键 | [platform.ts](../../src/infra/platform.ts#L309-L343)、[code-review.ts](../../src/chat/code-review.ts#L69) | 非英文 Windows ACL 判定脆弱；展开 env 可能产生重复 PATH 键 |
| 持久化与审计 | `fsyncDir()` / `syncDir()` 对目录执行 `fs.openSync(dir, "r")` + `fsyncSync`，Windows 恒抛 `EPERM` 返回 `uncertain` | [durable-write.ts](../../src/config/durable-write.ts#L25-L92)、[tool-audit.ts](../../src/infra/tool-audit.ts#L246-L418) | 除 `update-recovery.ts` 外，受管工具强制审计（`audit_unavailable`）、定时工作流认领/投递（[workflow-runs.ts](../../src/ops/workflow-runs.ts#L117-L309)）、任务面板与编码任务存储等在 Windows 退化或阻断 |
| 子进程与 Shell | 后台作业硬编码 `spawn("/bin/bash", ...)`，未走 `defaultShell()` 且缺 `windowsHide` | [job-process.ts](../../tools/job-process.ts#L304-L309) | Windows 启动后台作业必报 `ENOENT` |
| 子进程与 Shell | BRD-028 统一启动器直接 `execFile`，未走 `resolveExecutable`/`cmdExeCommandLine`、`decodeConsoleOutput`、`killTree` 与 `windowsHide` | [shell-launcher.ts](../../tools/shell-launcher.ts#L46-L54) | `.cmd`/`.bat` 无法启动、非 UTF-8 代码页（CP936/CP950）中文乱码、超时残留孙进程、控制台闪烁 |
| 外部工具与路径 | `pdftotext`、`7z`、`git`、`risk.ts` 预览命令未统一走平台可执行解析/隐藏窗口；`pi-runtime` `classifySources` 不认 `.\`/`..\`/`~\` 相对路径；多处残留 `stateDir + "/tmp/..."` 字符串拼接与裸 `fs.chmodSync` | [attachment-document.ts](../../src/channel/attachment-document.ts#L232)、[archives.ts](../../tools/archives.ts#L460-L470)、[pi-runtime.ts](../../src/ops/pi-runtime.ts#L76)、[tool-assembly.ts](../../src/chat/tool-assembly.ts#L245) | Windows 相对路径误判非法包名、缺失工具安装提示缺 `winget`/`scoop`、敏感文件权限未收口 ACL |
| 更新/重启/看门狗 | `OPS_SCRIPTS` 仅含 4 个 `.sh`；`resolveRestartStrategy` 未识别 `schtasks` 与 `start.ps1` 托管；`daemonRestartDetached` 写死 `/bin/sh` + `start.sh`；`spawnBootGuardIfNeeded` 在 win32 直接跳过；`update-worker.ts` 未处理 `.cmd` 且自杀 `taskkill` 与收尾竞态 | [update-recovery.ts](../../src/ops/update-recovery.ts#L19)、[ops.ts](../../src/ops/ops.ts#L110-L125)、[service.ts](../../src/ops/service.ts#L294-L317)、[service.ts](../../src/ops/service.ts#L562-L718)、[update-worker.ts](../../src/ops/update-worker.ts#L14-L28) | Windows `/update` 不更新 `.ps1`/`.bat`；计划任务/脚本托管下 `/restart` 脱管；自修复看门狗缺失 |
| npm Scripts | `"test": "MINIPIBOT_TEST_SDK=1 node ..."` 用 POSIX 环境变量前缀；`"dev": "sh scripts/dev.sh"` 依赖 `sh` | [package.json](../../package.json#L15-L19) | 原生 Windows `cmd.exe` / PowerShell 下 `npm test` 与 `npm run dev` 直接报错 |
| 开发/构建脚本 | `scripts/dev.sh`、`scripts/dev-deps.sh`、`scripts/build.sh`、`scripts/boot-guard.sh` 仅有 POSIX sh 实现；`scripts/build-bin.mjs` 用 `shell: win32`（Node 24 `DEP0190`）且 `fs.renameSync` 无占用重试 | [dev.sh](../../scripts/dev.sh)、[dev-deps.sh](../../scripts/dev-deps.sh)、[build.sh](../../scripts/build.sh)、[boot-guard.sh](../../scripts/boot-guard.sh)、[build-bin.mjs](../../scripts/build-bin.mjs#L17-L81) | worktree 借依赖、本地部署、打包构建、自修看门狗无法在原生 Windows 运行或易被 AV/索引器锁打断 |
| Windows 运维/安装脚本 | `start.ps1` 停止时直接 `taskkill /F /T` 绕过控制通道（恒记 `unclean`）；`install-windows.ps1` 仅判 `$major -ge 22`（漏检 `22.19`）、不支持自定义仓库地址、忽略 `MINIPIBOT_STATE_DIR`、缺 `pi install` 且未校验原生命令 `$LASTEXITCODE` | [start.ps1](../../scripts/start.ps1#L96-L118)、[install-windows.ps1](../../scripts/install-windows.ps1#L32-L74) | 一键安装在新机易失败、每次停止误记异常崩溃 |

## 2. 需求条目

### R1 平台抽象层缺陷修复与原语补齐（P0）

**需求。** 继续坚持 `src/infra/platform.ts` 为平台差异唯一来源（`test/infra/platform-guard.test.ts` 守卫不变），修复并补齐以下原语：

1. **`resolveExecutable` 默认环境回退**：Windows 下 `opts.pathEnv` 缺省读取 `process.env.PATH ?? process.env.Path ?? ""`，`opts.pathExt` 缺省读取 `process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD"`；同时支持统一封装 `spawnSpec(executable, args)`，向所有子进程调用点输出 `{ program, args, windowsVerbatimArguments }`。
2. **`safeOpenNoFollow` / `safeOpenAsyncNoFollow` 路径规范化**：比对前对输入路径先做 `path.resolve` 规范分隔符（`\`）与驱动器字母大小写归一，再与 `fs.realpathSync.native` 比对——确保合法路径不误报 `ELOOP`，同时 junction / symlink / 挂载点仍 fail-closed 拒绝。
3. **跨语言 ACL 判定**：`isOwnerOnly` 消除对英文 `icacls` 提示语与英文组名的脆弱依赖（优先按 well-known SID / 退出码 / 非本地化查询口径判定，查询失败仍 fail-closed 返回 `false`）。
4. **Windows 环境变量合并原语**：提供 `mergeEnv(base, patch)`，在 Windows 上按不区分大小写去重合并键名（避免同时残留 `Path` 与 `PATH`），POSIX 保持 `{ ...base, ...patch }` 零开销。
5. **目录同步平台能力封装**：提供 `syncDirIfSupported(dir)`，显式区分「平台不支持目录级 fsync（win32 `EPERM`/`EINVAL`）」与「真实 IO 错误」。

**验收。** `test/infra/platform.test.ts` 覆盖上述每项修复的真实复现用例（未传 `pathEnv` 解析裸名、`C:/a/b` 与 `c:\a\b` 规范化、重复 `Path`/`PATH` 合并、junction 逃逸拒绝）。

### R2 持久化提交与受管工具审计 Windows 契约（P0）

**需求。** 解决 `durable-write.ts` 与 `tool-audit.ts` 在 Windows 上因目录 fsync 不可用导致全链路退化/阻断的问题，同时守住「不静默吞掉真实磁盘错误、不静默放宽安全声明」红线：

1. **`writeJsonDurable`（D2 定案）**：保留 POSIX 三态提交契约（`temp write + fsync + atomicReplace + dir fsync`）逐字节不变；在平台/持久化层单点收口 Windows「文件级已提交（无目录级 fsync）」语义（完成 `temp write + fsync + atomicReplace` 退避重试后，仅当目录 fsync 命中平台不支持错误时按文件级提交放行并记降级标志），消除各调用方散落的 `platformId() === "win32"` 特判，**绝不吞掉**文件写/fsync/rename 失败。
2. **`ToolAuditStore`（`src/infra/tool-audit.ts`）**：`syncDir` 接入平台能力封装——文件级写入与 `fs.fsyncSync(fd)` 仍强制执行并作为审计提交硬门槛；仅在 Windows 平台明确不支持目录 fsync 时允许继续，避免所有受管工具在 Windows 首写/轮转即触发 `audit_unavailable`。
3. **透明披露**：`doctor` 平台分组与诊断信息明示 Windows 持久化级别为「文件级 fsync + 原子替换（无目录级 fsync）」，符合 BRD-013「降级可见、不静默放宽」原则。

**验收。** 在 Windows CI runner 上，`writeJsonDurable`、`ToolAuditStore` 建段与轮转、受管工具调用（`tool-invocation`）及定时工作流 `claimOccurrence` 全部实跑通过；注入文件 `fsync` 失败仍 fail-closed 返回失败/阻断。

### R3 业务代码与工具层的 Windows 兼容补齐（P0）

**需求。** 消除业务代码与 `tools/` 中遗留的 POSIX 硬编码，确保核心聊天、运维、附件、代码评审与受控编码能力在 Windows 一致可用：

1. **后台作业（`tools/job-process.ts`）**：移除硬编码 `/bin/bash`，改用 `defaultShell()`（与 `coding-backend.ts`/`script-shell.ts` 同口径）；补充 `windowsHide: true` 与 `decodeConsoleOutput` 输出解码；超时/取消统一走 `killTree()`。
2. **Shell 统一启动器（`tools/shell-launcher.ts`）**：Windows 下经 `resolveExecutable` / `cmdExeCommandLine` 解析可执行目标（支持 `.exe`/`.cmd`/`.bat`，仍禁止自由 shell 解释）；加 `windowsHide: true`；stdout/stderr 经 `decodeConsoleOutput` 解码为 UTF-8；超时/取消改用 `killTree` 清理进程树，防止孙进程残留。
3. **外部工具调用收口**：
   - `attachment-document.ts`（`pdftotext`）、`archives.ts`（`7z`）、`code-review.ts` / `coding-experience.ts`（`git`）、`risk.ts` 预览命令均经平台可执行解析（或补 `windowsHide: true` 与统一错误提示）；
   - `code-review.ts` 的 `git` 子进程在 Windows 核验英文错误输出所需环境变量（`LC_ALL=C` + `LANG=C`），确保非 git 仓库守卫不随中文 Windows 区域漂移；
   - 缺失 `pdftotext` / `7z` 等外部依赖时的错误提示按平台输出对应安装命令（Linux `apt` / macOS `brew` / Windows `winget` 或 `scoop`）。
4. **路径与权限收敛**：
   - `src/ops/pi-runtime.ts` `classifySources` 识别 Windows 相对路径（`.\`、`..\`、`~\`）与盘符路径，不再误判为 npm 包名；
   - 清理全库字符串拼接路径（如 `src/chat/tool-assembly.ts` `config.stateDir + "/tmp/tool-results"`）改用 `path.join`；
   - 梳理残留的裸 `fs.chmodSync(..., 0o600/0o700)`：敏感凭据/配置/备份路径收口到 `restrictToOwner`，非敏感路径明确注释或封装，避免 Windows 误报或静默失效。

**验收。** Windows CI 上 `shell-launcher`（含 `.cmd` 与中文输出）、`job-process`、`pi-runtime` 相对路径分类、`code-review` git 守卫、以及扫描守卫测试全部通过。

### R4 服务更新、重启与自修复链路的 Windows 闭环（P1）

**需求。** 打通 Windows 下 `service` / `/restart` / `/update` / 自修复看门狗的完整运维链路：

1. **按平台分发运维脚本**：`OPS_SCRIPTS` 改为按平台分集——POSIX 分发 `start.sh`、`stop.sh`、`restart.sh`、`boot-guard.sh`；Windows 分发 `start.ps1`、`start.bat`、`stop.bat`、`restart.bat`（及跨平台 `boot-guard.mjs`）；`copyOpsScripts` 在 Windows 跳过 `chmod 0o755`。
2. **重启策略识别 Windows 托管态**：`resolveRestartStrategy` 增加 `schtasks` 与 Windows `launcher-script`（`start.ps1` / `restart.bat`）识别——计划任务托管走 `schtasksBackend.restart`（控制通道先停再拉起），脚本托管走 `powershell -NoProfile -ExecutionPolicy Bypass -File <start.ps1> restart`，不再一律误回退 `daemon` 导致双实例或脱管。
3. **更新工作进程硬化（`src/ops/update-worker.ts`）**：子命令经平台解析（兼容 `.cmd` 包装）；修复 `stop()` 中对自身 PID 同步执行 `taskkill /T /F` 的竞态，改为优先终止 `child.pid` 进程树再退出。
4. **跨平台启动看门狗（`scripts/boot-guard.mjs`）**：把 `scripts/boot-guard.sh` 的核心协议（读取 `active.json`/`boot-ready.json`、轮询就绪窗口、超时停止并触发 `boot-rollback`、按模式重拉旧版）提炼为零依赖 Node 脚本 `scripts/boot-guard.mjs`；`service.ts` 在 Windows 通过 `process.execPath` 脱离拉起 `boot-guard.mjs`（POSIX 保留 `boot-guard.sh` 兼容 systemd `ExecStartPost` 与无 Node 兜底）。

**验收。** 注入/真实集成测试覆盖 Windows 下 `copyOpsScripts`、`resolveRestartStrategy`（`schtasks` 与 `launcher-script` 分支）、`update-worker` 超时终止、以及 `boot-guard.mjs` 正常就绪与超时回滚两条路径。

### R5 `package.json` 与 `scripts/` 全量 Windows 兼容（P0，核心）

**需求。** 仓库内所有开发者常用命令与运维/安装脚本在原生 Windows（PowerShell 5.1+ / PowerShell 7 / cmd.exe）下均无需手改、无需强依赖 Git Bash 即可运行，同时保持 POSIX 既有入口 100% 向后兼容：

| 入口 / 脚本 | 现行问题 | 目标方案 |
|---|---|---|
| `npm test`（`package.json`） | `MINIPIBOT_TEST_SDK=1 node ...` 在 cmd/PowerShell 语法报错 | 统一改用跨平台写法（如与 `test:e2e` 同款的 `node --import "data:text/javascript,process.env.MINIPIBOT_TEST_SDK='1'"` 或极简 Node 启动器 `scripts/run-tests.mjs`），三平台一致可跑且支持透传参数 |
| `npm run dev`（`package.json`） | `sh scripts/dev.sh` 在原生 Windows 失败 | 指向跨平台 `node scripts/dev.mjs`；`scripts/dev.sh` 保留为薄包装（或同逻辑代理），参数、槽位隔离与退出码契约（参数错=2）完全一致 |
| `scripts/dev-deps.sh` | 仅 POSIX sh，依赖 `ln -s`/`cmp`/`readlink` | 新增 `scripts/dev-deps.mjs` 为单一真相源（`fs.readFileSync` 比对 `package-lock.json`、Windows 用 `junction` 借用 `node_modules`、POSIX 用符号链接）；`dev-deps.sh` 改为薄包装转发（D1 定案） |
| `scripts/dev.sh` | 仅 POSIX sh，依赖 `$HOME`/`chmod 600`/`exec` | 新增 `scripts/dev.mjs` 为单一真相源（`os.homedir()` + `path.join` 槽位隔离、`.env` 播种经 `restrictToOwner`、自动 `pi install`、信号转发与退出码透传）；`dev.sh` 改为薄包装转发（D1 定案） |
| `scripts/build.sh` | 仅 POSIX sh，写死部署 `dist/minipibot` | 新增 `scripts/build.mjs` 为单一真相源（调用 `build-bin.mjs`、按平台落位 `minipibot` / `minipibot.mjs` 及对应运维脚本、退避原子替换防占用冲突）；`build.sh` 改为薄包装转发（D1 定案） |
| `scripts/build-bin.mjs` | `shell: win32` 触发 Node 24 `DEP0190`；直接 `fs.renameSync` 无占用重试 | 改为解析 `bun` 可执行文件直跑（去 `shell: true`）；最终落位改用带 Windows EPERM/EBUSY 退避重试的替换逻辑 |
| `scripts/start.ps1` + `*.bat` | `Stop-MiniPiBot` 直接 `taskkill /F /T` 绕过控制通道，恒记 `unclean`；未处理陈旧锁提示与看门狗钩子 | 1) `stop` 优先经控制通道优雅关停（调用 `node <bin> stop` 或命名管道），超时（默认 15s）才 `taskkill /F /T` 强杀；2) 启动时若存在 `self-repair/active.json`（`phase=restarting`）拉起 `boot-guard.mjs`；3) 修复带空格路径引号、明确区分源码与产物模式、锁冲突输出锁目录持有提示；4) `start.bat`/`stop.bat`/`restart.bat` 透传退出码并兼容 `pwsh` / Windows PowerShell 5.1 |
| `scripts/install-windows.ps1` | 版本检查漏 `22.19`；不支持自定义仓库地址；忽略 `MINIPIBOT_STATE_DIR`；缺 `pi install`；外部命令非零 `$LASTEXITCODE` 不中止 | 1) 精确校验 Node `>= 22.19.0`；2) 保持默认 SSH 克隆（`git@github.com:jonyangx/MiniPiBot.git`，D3 定案），新增可选 `-RepoUrl` 参数支持按需指定 HTTPS 或镜像源；3) 尊重 `$env:MINIPIBOT_STATE_DIR`；4) 补齐 `node bin\minipibot.js pi install` 与 `minipibot doctor` 校验；5) 所有外部命令（`git`/`npm`/`icacls`/`node`）封装退出码断言，非 0 立即 fail-fast；6) 文件编码统一 UTF-8 with BOM（兼容 PowerShell 5.1 中文输出不乱码） |
| `scripts/boot-guard.sh` | 仅 POSIX sh | 配套 `scripts/boot-guard.mjs`（见 R4.4），三平台统一自修看门狗逻辑 |
| 其余 `.mjs`/`.ts` 脚本 | `test-mutation.mjs`、`bench-attachments.mjs`、`check-mcp-sdk.mjs`、`verify-compaction.ts` | 逐一核验无 POSIX 专属命令/硬编码路径分隔符/未归一 CRLF；确认在 Windows PowerShell 下可直接执行 |

**验收。** 在 Windows CI runner（原生 PowerShell，不切 Git Bash）执行：`npm run build`、`npm test`、`npm run test:e2e`、`node scripts/dev-deps.mjs`、PowerShell 脚本语法解析检查（`[System.Management.Automation.Language.Parser]::ParseFile` 覆盖所有 `.ps1`）以及 `start.ps1` / `build.mjs` / `boot-guard.mjs` 离线集成冒烟全部通过。

### R6 守卫测试、CI 矩阵硬化与文档同步（P0）

**需求。** 遵循 BRD-031 R5「架构 → 类型 → lint/CI → 测试 → 文档」的防回归优先级：

1. **扩展平台守卫测试**：在 `test/infra/platform-guard.test.ts`（或同目录新守卫）中，针对真实历史踩坑（`job-process.ts` 硬编码 `/bin/bash`、`service.ts` 硬编码 `/bin/sh`）增加白名单扫描，禁止业务代码在平台抽象层与明确标注的 POSIX-only 路径之外新增裸 `/bin/bash`、`/bin/sh` 字面量。
2. **Windows 测试清零与能力探测**：清理历史遗留的 Windows 测试失败，平台能力受限项（如无开发者模式的 `symlink`）统一通过 `test/helpers.ts` 的 `skipUnless(...)` 输出跳过原因，不允许存在「已知常红用例」。
3. **CI 矩阵补全（`.github/workflows/ci.yml`）**：`windows-latest` runner 在默认 PowerShell shell 下跑通 `npm ci` → `npm run build` → `npm test` → 跨平台脚本冒烟（含 `.ps1` 语法校验与 `dev-deps.mjs` / `boot-guard.mjs` 测试）；不再把关键验证只放在 `ubuntu-latest`。
4. **文档与实测纪律（BRD-031 R4）**：同步更新 `AGENTS.md`「跨平台支持」「验证状态」及部署说明；凡仅在 GitHub Actions `windows-latest` 跑通、尚未在真实中文 Windows 本机实测的项（如中文代码页 CP936、计划任务重启、企微实连），必须按「CI 已验 / 真机待验」如实区分标注。

**验收。** CI 矩阵全部 runner（含 `windows-latest` Node 22.19 与 Node 24）全绿；守卫测试在刻意注入硬编码 `/bin/bash` 时稳定失败。

## 3. 核心场景用例

| 编号 | 场景 | 预期结果 | 追溯 |
|---|---|---|---|
| UC-001 | 开发者在 Windows 原生 PowerShell 克隆仓库并执行 `npm ci && npm run build && npm test` | 无需安装 Git Bash 或手改环境变量语法，全量单测与 e2e 正常执行并绿灯（能力受限项明确 skip 说明） | R1、R2、R5、R6 |
| UC-002 | 开发者在 Windows 创建 git worktree，运行 `npm run dev -- --help` | `scripts/dev.mjs` → `scripts/dev-deps.mjs` 校验锁一致后自动以目录 `junction` 借用主 checkout `node_modules`（免管理员权限），透传退出码 0 | R5 |
| UC-003 | Windows 运营者执行 `powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1` | 校验 Node `>=22.19`、克隆仓库（默认 SSH，支持 `-RepoUrl` 覆盖）、装依赖、`pi install`、按 `MINIPIBOT_STATE_DIR` 收紧 ACL、注册计划任务并跑 `doctor` 体检通过 | R1、R5 |
| UC-004 | Windows 常驻实例执行 `scripts\stop.bat` 或企微 `/restart` | `start.ps1` / `service.ts` 优先经命名管道控制通道优雅关停，`run-state.json` 记为 `clean`；计划任务或脚本托管重启后不产生双实例 | R4、R5 |
| UC-005 | Windows 管理员单聊执行受管工具与 `shell_task`（含中文输出命令或 `.cmd` 程序） | `ToolAuditStore` 与 `writeJsonDurable` 正常提交不报 `audit_unavailable`；`shell-launcher` 正确解析可执行文件、解码 CP936/UTF-8 无乱码、超时完整终止进程树 | R1、R2、R3 |
| UC-006 | Windows 本地执行 `npm run build:bin` 与 `node scripts/build.mjs` | 无 Node 24 `DEP0190` 警告，产出 `dist\minipibot.mjs` 并带退避重试落位到状态目录 `bin\`，同步分发 `.ps1`/`.bat`/`boot-guard.mjs` | R4、R5 |

## 4. 安全与低资源约束

- **Pi 4 零回退**：所有新增平台分支与环境合并原语必须保持 Linux/macOS 热路径无额外子进程、无新增常驻依赖；不引入 `cross-env`、`which`、`rimraf` 等第三方 npm 包，全部用 Node 内置模块实现。
- **安全不静默放宽**：Windows 上目录 fsync 降级、无 bwrap 文件系统围栏、ACL 查询异常等情况均须在 `doctor` / `/status` 明确披露；`resolveExecutable` + `cmdExeCommandLine` 维持 fail-closed（遇 `%`/换行直接拒绝，绝不回退 `shell: true`）。
- **POSIX 向后兼容**：`scripts/dev.sh`、`scripts/dev-deps.sh`、`scripts/build.sh`、`scripts/start.sh`、`scripts/boot-guard.sh` 原调用路径与参数契约全部保留，不影响现有树莓派与 macOS 部署。

## 5. 评审定案（2026-12-15）

| 编号 | 问题 | 定案 |
|---|---|---|
| D1 | `scripts/dev.sh` / `dev-deps.sh` / `build.sh` 与新 `.mjs` 的维护关系 | **已定案（改）**：以 `.mjs` 为单一真相源，原 `.sh` 改为薄包装转发 `exec node ...`；`boot-guard.sh` 保留独立纯 shell 兜底供树莓派 systemd 极端损坏场景 |
| D2 | `writeJsonDurable` 在 Windows 上无目录 fsync 时的返回值形态 | **已定案（是）**：在平台/持久化层单点收口「文件级已提交（`win32` 无目录 fsync）」与「真实 IO 失败」区分，消除调用方散落的 `platformId() === "win32"` 特判 |
| D3 | `install-windows.ps1` 默认仓库地址 | **已定案（否）**：保持默认 SSH 地址（`git@github.com:jonyangx/MiniPiBot.git`），仅增加可选 `-RepoUrl` 参数按需覆盖 |
| D4 | Windows 原生自修复（BRD-012）开关策略 | **已定案（按默认）**：在 `boot-guard.mjs` 落地并通过 Windows 离线回滚冒烟前，维持 Windows `selfRepair` 默认关闭；验证后再开放文档说明 |

## 6. 分期建议

| 阶段 | 范围 | 里程碑 |
|---|---|---|
| Phase 1（P0 止血） | R1 平台层缺陷修复、R2 持久化/审计 Windows 契约、R3 业务与工具层补齐、`package.json` `npm test`/`npm run dev` 修复 | Windows 原生 PowerShell 下 `npm run build && npm test` 全绿，受管工具与 `shell_task` 可用 |
| Phase 2（P0 脚本跨平台） | R5 全部开发/构建/安装/运维脚本迁移与修复（`dev.mjs`/`dev-deps.mjs`/`build.mjs`/`build-bin.mjs`/`start.ps1`/`install-windows.ps1`） | Windows worktree 开发、本地打包部署、一键安装与优雅关停全流程打通 |
| Phase 3（P1 闭环与守卫） | R4 服务更新/重启/看门狗（`boot-guard.mjs`）、R6 守卫扫描 + CI 矩阵增强 + 文档实测表更新 | CI 四平台（含 `windows-latest` 原生 PowerShell）全绿，防回归守卫落地 |
