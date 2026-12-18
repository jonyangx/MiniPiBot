# BRD-013 跨平台支持：Linux / macOS / Windows 适配（含沙箱分层）

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-12-03，Phase 1+2 与核心 R5/R8 落地）**；评审定案：D1 按 §3 分级、D2 任务计划程序、D3 macOS=gate-only（**用户定则：不用 docker**，容器后端不做）、D4 维持 `~/.minipibot`、D5 PowerShell 不开放、D6 官方镜像不做（用户定则）、D7 Landlock 缓议（评估已完成 2026-12-18：`docs/system/landlock-evaluation.md`，维持缓议定案与复评触发条件）。未竟项：五平台发布产物与签名（R7.2/.3，待发布管线）、`/update` 预构建产物拉取的 ops.ts 接线（拉取模块已落地 `src/ops/update-artifact.ts` + `platformArchKey`）、三平台实机安装验收（macOS 已验） |
| 日期 | 2026-12-03 |
| 目标用户 | 运营者（树莓派/Linux 服务器、Mac mini 常驻、Windows 台式机）、本机终端操作员、开发者 |
| 需求一句话 | 把「为树莓派 Linux 设计、macOS 开发、Windows 尽力而为」的现状，收敛为**分级支持矩阵 + 单点平台抽象层**：进程/信号/服务管理、shell 与命令门禁、文件系统与权限、沙箱与执行后端、外部依赖、构建发布、体检与 CI 七个面逐项适配；**任何平台上安全能力缺失都必须显式降级可见，绝不静默放宽** |
| 不做 | 不改变 Pi 4 作为一级生产平台的资源纪律；不为 Windows 原生实现等价于 bwrap 的完整沙箱（推荐 WSL2/容器路线）；不引入 Electron/GUI；不支持 32 位系统 |
| 关联 | BRD-003 R6（执行后端抽象）、BRD-004（bwrap 沙箱）、BRD-006 R6（config.json）、BRD-012（自修复——重启/回滚脚本跨平台是前置） |

## 1. 背景

MiniPiBot 的运行假设是 Linux + systemd + POSIX shell：服务由 `deploy/minipibot.service` 托管，重启靠 `scripts/restart.sh`/`start.sh`，命令门禁按 POSIX argv 设计，沙箱只有 Linux bwrap。macOS 是开发形态（沙箱降级 gate-only），Windows 只在开发机上跑过测试，AGENTS.md 记录了 15 个 Windows 环境性失败（EPERM symlink、0600/0700 mode、claude CLI ENOENT、hooks argv 等）。

用户需要在更多机器上长期运行 Bot：Mac mini 常驻、Windows 台式机、x64 Linux 服务器/NAS、Docker 容器。散落在 40 余处的 `process.platform` 判断、`/bin/sh` 脚本与 POSIX 专属命令，会让每次新增功能都重复踩平台坑，安全边界在非 Linux 平台上的实际强度也不透明。

## 2. 现状盘点（代码核实）

| 面 | 现状 | 代码位置 | 平台问题 |
|---|---|---|---|
| 服务管理 | systemd 优先，否则内置守护进程（detached + pid 文件）；`resolveBackend` 非 linux 一律 daemon | [service.ts](../../src/ops/service.ts#L13-L22) | 无 macOS launchd、无 Windows 服务；非 systemd Linux（OpenRC、容器内）只能靠 daemon |
| 重启 | `/restart` 触发 `/bin/sh scripts/restart.sh` → `start.sh`（`ps -o stat= -o lstart=` 校验进程身份、`kill -TERM`、`nohup`） | [service.ts](../../src/ops/service.ts#L85-L108)、[start.sh](../../scripts/start.sh#L21-L88) | Windows 无 `/bin/sh`、无 `ps`，回退 `exit(0)` 后无人拉起；脚本写死 `$HOME/.minipibot/bin/minipibot` |
| 优雅关停 | SIGTERM/SIGINT handler → shutdown；daemonStop 发 SIGTERM，90s 后 SIGKILL | [service.ts](../../src/ops/service.ts#L138-L169)、[serve.ts](../../src/ops/serve.ts#L439) | Windows 上外部进程发送的 SIGTERM 是**强制终止**，handler 不会执行，`markCleanShutdown` 永不落盘，每次停止都被记为 unclean |
| 进程树终止 | 编码命令 `spawn(detached)` + `process.kill(-pid, "SIGKILL")` 杀进程组 | [coding-exec.ts](../../tools/coding-exec.ts#L169-L180) | Windows 不支持负 pid / 进程组，超时后孙进程残留 |
| shell | 编码命令 `bash -c`；Windows 经 PATH 找 git-bash；脚本审批执行 `execFile("bash", [file])` | [coding-backend.ts](../../tools/coding-backend.ts#L45-L46)、[script-shell.ts](../../tools/script-shell.ts#L113) | Windows 依赖 git-bash 是否在 PATH；无 PowerShell 支持；脚本 CRLF 会让 bash 报错 |
| 命令执行环境 | POSIX 用固定白名单 PATH（Linux/macOS 两套），Windows 继承宿主全部 env | [coding-exec.ts](../../tools/coding-exec.ts#L160-L167) | Windows 把宿主所有环境变量（含密钥）带入编码命令，与 POSIX 的最小 env 不对等 |
| 外部命令启动 | `/update` 以 `execFile("npm"/"git"/"bash")` 固定 argv 执行 | [ops.ts](../../src/ops/ops.ts#L60-L61)、[ops.ts](../../src/ops/ops.ts#L162-L173) | Windows 上 `npm`/`claude` 是 `.cmd` 包装，Node（CVE-2024-27980 修复后）不带 `shell` 时 spawn `.cmd` 直接报错 |
| 命令门禁 | 白名单 argv 直跑；含 `\` 等元字符一律拒；硬拒/只读/副作用清单全是 POSIX 命令 | [bash.ts](../../tools/bash.ts#L92-L206)、[exec-reviewer.ts](../../tools/exec-reviewer.ts#L19-L30) | Windows 路径含 `\` 被当成元字符拒绝；`format`/`diskpart`/`Remove-Item` 等危险命令不在硬拒清单；默认白名单 `vcgencmd`、`free -m` 在 macOS/Windows 不存在 |
| 沙箱 | Linux + `/usr/bin/bwrap` 可用才开，否则 gate-only；macOS 理由「sandbox-exec 已弃用」 | [coding-sandbox.ts](../../tools/coding-sandbox.ts#L385-L429)、[doctor.ts](../../src/ops/doctor.ts#L311-L327) | Ubuntu 23.10+ 默认限制非特权 user namespace（AppArmor），bwrap 可能装了也跑不起来；macOS/Windows 只有门禁链，没有文件系统围栏 |
| docker 后端 | 每 workspace 一容器、**同路径挂载**工作区；Windows 直接 fail-closed | [coding-backend.ts](../../tools/coding-backend.ts#L118-L161) | Windows 宿主路径 `C:\…` 无法同路径挂进 Linux 容器；macOS Docker Desktop 绑定挂载慢、uid 映射不同 |
| 文件权限 | 大量 `chmod 0600/0700`，失败吞掉；doctor 按 mode 位检查 | [config.ts](../../src/config/config.ts#L168-L181)、[doctor.ts](../../src/ops/doctor.ts#L113-L150) | Windows 上 mode 位基本无效（只有只读位），密钥文件实际对同机其他用户可读却显示「已收紧」 |
| 符号链接防护 | `O_NOFOLLOW` 打开；task-trace 用 `constants.O_NOFOLLOW ?? 0` 兜底 | [pi-coding.ts](../../tools/pi-coding.ts#L45-L55)、[task-trace.ts](../../src/ops/task-trace.ts#L32) | Windows 无 `O_NOFOLLOW`，兜底为 0 即**静默失去**防软链逃逸保护（junction/symlink） |
| 原子写 | tmp + rename 原子替换；目录 fsync 在 win32 跳过 | [recovery.ts](../../src/ops/recovery.ts#L96-L110)、[task-trace.ts](../../src/ops/task-trace.ts#L89-L97) | Windows 上目标文件被其他句柄打开时 rename/rm 报 EPERM/EBUSY（杀毒软件、索引器、日志 tail 常见） |
| 路径与大小写 | `containsPath` 用 `path.relative`；工作区校验 `realpathSync` | [workspaces.ts](../../src/infra/workspaces.ts#L8-L11) | macOS（APFS 默认）与 Windows 大小写不敏感，`realpathSync`（非 native）不规范化大小写，存在包含判断被大小写变体绕过的风险，需验证 |
| 外部工具 | `pdftotext`（poppler）、`7z`（p7zip）、`git`、`docker`、`bwrap`、外部编码 CLI | [attachment-document.ts](../../src/channel/attachment-document.ts#L230-L242)、[archives.ts](../../tools/archives.ts#L442-L463) | 安装提示只有 apt/brew；Windows 可执行名、安装源（winget/scoop/choco）不同 |
| 构建发布 | bun 编译单文件启动器；macOS ad-hoc codesign；`/update` 设备端重编需 bun | [build-bin.sh](../../scripts/build-bin.sh#L1-L43)、[install-pi.sh](../../scripts/install-pi.sh#L1-L107) | 构建脚本是 bash；无 Windows `.exe` 产物与签名；安装脚本只覆盖 Pi OS |
| 体检 | systemd 状态、bwrap 探测、mode 位权限 | [doctor.ts](../../src/ops/doctor.ts#L150-L330) | 无 launchd/Windows 服务、ACL、WSL、Docker Desktop、git-bash、代码页等检查 |

## 3. 支持分级（建议，待 D1 定案）

| 级别 | 平台 | 定位 | 承诺 |
|---|---|---|---|
| **Tier 1** | Linux arm64（Raspberry Pi OS 64 位 / Debian 12+）、Linux x64（Debian/Ubuntu LTS），systemd | 生产常驻 | 全部功能；bwrap 沙箱或 docker 后端；CI 每次提交必跑；发布物与安装脚本 |
| **Tier 2** | macOS 14+（Apple 芯片优先，Intel 尽力） | 常驻（Mac mini）+ 开发 | 全部功能；沙箱经容器后端提供（R5），无容器时 gate-only 且显式告警；launchd 托管；CI 必跑 |
| **Tier 3** | Windows 11 / Server 2022+ x64 | 推荐 **WSL2 内按 Tier 1 运行**；原生为开发/轻量常驻 | 原生：聊天、记忆、定时任务、附件、白名单命令；编码执行面默认关闭或仅 docker/WSL 后端；CI 必跑单元测试 |
| 不支持 | 32 位系统、Alpine/musl 原生（容器镜像除外，见 D6）、非 systemd 发行版的服务托管（可前台运行） | — | 不承诺 |

## 4. 需求条目

### R1 单点平台抽象层（P0）

**需求。** 新增 `src/infra/platform.ts`，作为平台差异的唯一来源，集中提供：

- `platformInfo()`：os / arch / 发行版 / 是否 WSL / 是否容器内 / 是否 systemd / 文件系统是否大小写敏感（启动探测一次、缓存）；
- `resolveExecutable(name)`：按平台解析 `npm`、`git`、`claude`、`7z`、`pdftotext`、`bash`、`docker`（Windows 识别 `.exe`/`.cmd`/`.bat`，`.cmd`/`.bat` 以 `cmd.exe /d /s /c` 安全引用调用，参数逐个转义，不拼接字符串）；
- `spawnManaged()` / `killTree()`：POSIX 进程组 + SIGKILL；Windows 用 Job Object（或 `taskkill /T /F` 兜底）终止整棵进程树；
- `restrictToOwner(file)` / `isOwnerOnly(file)`：POSIX 为 chmod；Windows 为 `icacls` 去继承并只授予当前用户（或等价 ACL API）；
- `safeOpenNoFollow()`：Windows 先 `lstat` + realpath 比对拒绝 reparse point（symlink/junction），再打开；
- `atomicReplace()`：Windows 遇 EPERM/EBUSY/EACCES 有界重试（如 10 次指数退避，≤2s），仍失败明确报错；
- `defaultStateDir()`、`defaultShell()`、`codingPath()`（各平台最小 PATH 白名单）。

约束：**除 `platform.ts` 与测试外禁止直接读 `process.platform`**（加 lint 规则或测试扫描守卫），已有 40 余处判断迁移到抽象层。

**验收。** 单测在三平台以注入的 `platformInfo` 覆盖每个函数；扫描测试确认业务代码不再直接引用 `process.platform`；Windows 上 `npm --version`、`claude --version` 经 `resolveExecutable` 可执行。

### R2 服务托管、重启与优雅关停（P0）

**需求。**

1. **服务后端**：`minipibot service install|uninstall|start|stop|restart|status` 统一入口：
   - Linux：systemd（现状），非 systemd 回退内置守护进程；
   - macOS：生成 `~/Library/LaunchAgents/<label>.plist`（`KeepAlive`、`RunAtLoad`、日志路径、环境文件），`launchctl bootstrap/bootout/kickstart` 管理；
   - Windows：注册为 Windows 服务（评审选型：内置 `sc.exe` + 薄服务壳 / WinSW / NSSM），或退一步用「任务计划程序 + 登录时启动 + 失败重启」；
2. **跨平台重启器**：`scripts/restart.sh`/`start.sh` 的逻辑迁入 Node（`minipibot restart --detached`），shell 脚本保留为薄包装；进程身份校验（pid + 启动时间）在 Node 中按平台实现（Linux `/proc/<pid>/stat`，macOS `ps -o lstart=`，Windows 进程创建时间），顺带修复 AGENTS.md 记录的「pid 复用误判 live/盲杀」；
3. **Windows 优雅关停通道**：因外部 SIGTERM 不触发 handler，新增本地控制通道（命名管道或 loopback + 随机 token，仅当前用户可连）发送 `shutdown`/`restart`；`minipibot stop` 先走控制通道，超时后才 `killTree`；Ctrl+C / `SIGBREAK` 也接入 shutdown；
4. 关停语义三平台一致：优雅完成记 `clean`，超时强杀记 `unclean` 并写明原因。

**验收。** 三平台集成测试：install → start → `/restart` → 新进程身份变化 → stop 后 `run-state.json` 末条为 `clean`；Windows 强杀路径记 `unclean`；macOS 上 launchd `KeepAlive` 在进程崩溃后 10s 内拉起。

### R3 命令门禁与 shell 的平台化（P0）

**需求。**

1. **清单分平台**：默认白名单、硬拒清单、内置只读清单、敏感目标清单、reviewer 副作用清单改为「通用 ∪ 平台专属」，仍保持 union 只增不减：
   - 默认白名单：Linux `uptime, free -m, df -h`（Pi 额外 `vcgencmd measure_temp`，检测到 `vcgencmd` 才启用）；macOS `uptime, df -h, vm_stat, sw_vers`；Windows `systeminfo`、`tasklist`、`Get-PSDrive`（如启用 PowerShell）；
   - 硬拒增补：macOS `diskutil erase*`、`csrutil`、`nvram`、`bless`；Windows `format`、`diskpart`、`bcdedit`、`cipher /w`、`vssadmin delete`、`wbadmin delete`、`reg delete HKLM`、`Format-Volume`、`Clear-Disk`、`Stop-Computer`、`Restart-Computer`；
   - 敏感目标增补：macOS `Library/Keychains`、`security find-*-password`；Windows `SAM`、`SYSTEM` hive、`NTDS.dit`、`Microsoft\Credentials`、`Microsoft\Protect`（DPAPI）、`.aws\credentials`。
2. **Windows 路径与元字符**：分类器按平台区分「路径分隔符」与「shell 元字符」——Windows 下 `\` 作为路径合法字符，`^`、`%`、`!`（cmd 展开）与 `` ` ``、`$`（PowerShell）计为元字符；`..` 穿越检查同时按 `/` 与 `\` 切分；驱动器前缀与 UNC 路径（`\\server\share`）纳入敏感/穿越判断。
3. **shell 策略**：编码与脚本执行的 shell 由平台层解析——Linux/macOS 用 `/bin/bash`；Windows 优先 WSL bash（R5 后端）、其次 git-bash 绝对路径（doctor 检出并记录）、PowerShell 作为 opt-in 方言（门禁需对应规则，未就绪前不开放）。
4. **脚本换行**：`run_shell_script`、已采纳 skill 脚本、SKILL.md 解析统一把 CRLF 规范为 LF 后再扫描与执行，哈希绑定以规范化内容计算（兼容既有哈希：读取时双算比对）。
5. **编码 env 对等**：Windows 不再继承宿主全部环境变量，改为最小白名单（`SystemRoot`、`ComSpec`、`PATHEXT`、`TEMP/TMP` 指向工作区、精简 `PATH`），与 POSIX 最小 env 同口径。
6. **输出编码**：Windows 原生命令输出按活动代码页（如 CP936）解码为 UTF-8；PowerShell 设置 `[Console]::OutputEncoding = UTF8`。

**验收。** 平台分类矩阵单测（每平台 ≥30 条正/反例，含 `C:\Windows\System32\format.com`、`\\?\C:\…`、大小写变体、`.exe` 后缀绕过）；Windows 上 `type C:\Users\x\.ssh\id_rsa` 被敏感拒；CRLF 脚本在 bash 执行通过；中文输出无乱码。

### R4 文件系统、权限与状态目录（P0）

**需求。**

1. 所有密钥/状态写入经 R1 的 `restrictToOwner`，Windows 生效 ACL；doctor 的权限检查 Windows 走 ACL 判定，不再按 mode 位误报「已收紧」；
2. 符号链接/junction 防护在 Windows 不得静默失效：`O_NOFOLLOW` 不可用时改走 `safeOpenNoFollow`；skill install、附件解压、workspace 选择均覆盖 junction 场景；
3. 大小写不敏感文件系统：工作区包含判断、敏感路径匹配、沙箱挂载黑名单统一用 `realpathSync.native` + 平台大小写规则比较；
4. Windows 文件名约束：`sanitizeId` 与落盘文件名规避保留名（`CON`、`NUL`、`AUX`、`COM1`…，含扩展名形态）、结尾点/空格、`:` 等非法字符；路径超 260 字符时使用长路径前缀或给出明确错误；
5. 原子写与轮转（config.json、run-state、日志轮转、会话 JSONL 轮转、memory 备份）使用 `atomicReplace`，Windows 下目标被占用时有界重试，日志轮转改为「复制截断」或「新文件滚动」避免重命名正在写入的文件；
6. 状态目录：保持 `~/.minipibot` 默认值以兼容现有部署；Windows 可选 `%LOCALAPPDATA%\minipibot`（D4），`MINIPIBOT_STATE_DIR` 优先。

**验收。** 修复或显式标注 AGENTS.md 中 15 个 Windows 环境性失败（EPERM symlink 需开发者模式的用例用能力探测跳过并说明）；注入「文件被占用」故障，原子写在重试窗口内成功；junction 逃逸用例被拒。

### R5 沙箱与执行后端分层（P0，核心）

**需求。** 把「沙箱 = bwrap」改为**按平台可插拔的隔离后端**，门禁链（敏感/硬拒 → 只读免审 → reviewer → 审批）对所有后端一致不变（沿用 BRD-003 R6 D1）：

| 平台 | 首选隔离 | 次选 | 兜底 |
|---|---|---|---|
| Linux | bwrap（现状四层挂载） | Landlock（内核 ≥5.13，无需 userns，只限文件系统访问）/ docker | gate-only + 显式告警 |
| macOS | 容器后端：Docker Desktop / OrbStack / Colima（docker CLI 兼容）；评估 Apple Containerization（macOS 26+、Apple 芯片） | 专用低权限用户运行编码命令（`sudo -u` 受限账户，需运营者预配） | gate-only + 显式告警（现状） |
| Windows | WSL2 后端：在 WSL 发行版内运行编码命令（WSL 内可再用 bwrap） | Docker Desktop（WSL2 引擎）；AppContainer / 受限令牌 + Job Object（仅进程限制，不提供文件视图隔离） | 编码执行面默认**关闭**，运营者显式确认风险后才可 gate-only |

具体要求：

1. **bwrap 可用性探测增强**：不仅检查 `/usr/bin/bwrap` 可执行，还要实际试跑一次最小沙箱，识别 Ubuntu 23.10+ `kernel.apparmor_restrict_unprivileged_userns=1` 与 `kernel.unprivileged_userns_clone=0`，doctor 给出对应修复建议（AppArmor profile 或 sysctl），`/status` Sandbox 行写明降级原因；
2. **容器后端跨平台路径映射**：取消「同路径挂载」硬性假设——容器内统一挂载点 `/workspace`（与 bwrap 视图一致），宿主路径到容器路径的映射表由后端维护；Windows 路径（`C:\…`）与 WSL 路径（`/mnt/c/…`）互转；macOS 绑定挂载可选 `:cached`/VirtioFS 并在 doctor 提示性能；
3. **WSL2 后端**：`MINIPIBOT_CODING_BACKEND=wsl`，指定发行版（`MINIPIBOT_WSL_DISTRO`），工作区放在 WSL 文件系统内或经 `/mnt/<drive>` 访问（性能提示）；WSL 不可用时 fail-closed，不静默回退 local；
4. **能力报告统一**：`sandboxCapabilities()` 输出 `{ filesystemView, network, processLimits, killTree }` 四项实际能力，`/status`、doctor、编码委派系统提示按实际能力描述（例如「本平台无文件系统围栏，审批前请仔细核对路径」），审批卡在 gate-only 平台额外加一行「本机无沙箱兜底」；
5. **外部编码引擎**（`/code claude|agy`）在三平台走同一后端；Windows 上引擎 `.cmd` 包装经 R1 解析。

**验收。** Linux：AppArmor 限制 userns 的环境下 doctor 准确报因并降级；macOS：docker 后端在 Apple 芯片上跑通四类编码命令且只见 `/workspace` + 授权目录；Windows：WSL 后端跑通编码委派 e2e，WSL 关闭时 fail-closed；三平台 `/status` Sandbox 行与实际能力一致。

### R6 外部依赖与安装体验（P1）

**需求。**

1. 依赖目录（`pdftotext`、`7z`、`git`、`docker`、`bwrap`、`bun`、外部编码 CLI）按平台给出安装命令：apt / brew / winget（或 scoop、choco）；Windows 可执行名差异（`7z.exe`、`pdftotext.exe`）由 R1 解析；
2. 安装脚本：保留 `install-pi.sh`（Tier 1）；新增 `install-macos.sh`（Homebrew Node 24 + launchd）与 `install-windows.ps1`（winget Node 24 + 服务注册 + ACL 收紧）；Windows WSL 路线文档化为「在 WSL 内执行 install-pi.sh 的 x64 变体」；
3. Node 版本：三平台统一要求 ≥22.19，推荐 24 LTS；验证 `node:sqlite` + FTS5 trigram（BRD-011）在 macOS 与 Windows 官方构建上可用，不可用时历史检索按 BRD-011 降级。

**验收。** 三平台干净机器按文档 30 分钟内完成安装并通过 doctor；缺失 `pdftotext` 时提示对应平台命令。

### R7 构建与发布物（P1）

**需求。**

1. 构建脚本迁为 Node 实现（`scripts/build-bin.mjs`），bash 版保留薄包装；
2. 发布矩阵：`linux-arm64`、`linux-x64`（glibc）、`darwin-arm64`、`darwin-x64`、`windows-x64.exe`；产物附 SHA-256；
3. 签名：macOS ad-hoc 签名（现状），对外分发时评估公证（notarization）；Windows 评估 Authenticode 签名，未签名时文档说明 SmartScreen 提示；
4. `/update` 设备端重编依赖 bun：三平台检测 bun，缺失时明确提示或改为拉取预构建产物（与 BRD-012 本地安装管线对齐）。

**验收。** CI 产出五个平台产物，每个产物在对应 runner 上 `minipibot help` 冒烟通过。

### R8 体检、可观测与文档（P1）

**需求。** doctor 增加平台分组检查：服务后端（systemd/launchd/Windows 服务）状态；沙箱能力四项；git-bash/WSL/Docker Desktop 可用性；ACL；控制通道可连；控制台代码页；长路径支持；大小写敏感性。`/status` 增加 `Platform` 行（os/arch/服务后端/沙箱能力摘要）。INSTALL.md 拆分三平台章节，AGENTS.md「验证状态」按平台列出已验证项。

**验收。** 三平台 doctor 输出无误报；`/status` Platform 行与 `platformInfo()` 一致。

### R9 测试矩阵与 CI（P0）

**需求。**

1. GitHub Actions 矩阵：`ubuntu-latest`（x64）、`ubuntu-24.04-arm`（arm64）、`macos-latest`（arm64）、`windows-latest`；Node 22.19 与 24 两条线；
2. 平台相关测试用**能力探测跳过**（如 `skip: !canSymlink`）并输出跳过原因，替代「已知环境性失败」；Windows 失败清零或全部转为带原因的跳过；
3. 平台层 R1 的每个函数有三平台注入测试；门禁分类矩阵（R3）在三平台 runner 上都跑；
4. Tier 1 额外跑 bwrap 真实沙箱 e2e（runner 上安装 bwrap 并放开 userns）。

**验收。** 主分支 CI 四 runner 全绿；新增 `process.platform` 直接引用会让扫描测试失败。

## 5. 核心用例

| 用例 | 主流程与结果 | 追溯 |
|---|---|---|
| UC-001 Mac mini 常驻 | 运营者执行 `install-macos.sh` → launchd 托管 → 配置 OrbStack 为 docker 后端 → `/status` 显示「Sandbox: docker（文件视图隔离）」→ `/restart` 后 launchd 正常拉起，`run-state` 记 clean | R1、R2、R5、R6 |
| UC-002 Windows 台式机经 WSL2 运行 | 运营者在 WSL Ubuntu 内按 Tier 1 安装 → systemd（WSL 启用 systemd）托管 → 功能与 Pi 一致 | R5、R6 |
| UC-003 Windows 原生轻量运行 | `install-windows.ps1` 注册服务、收紧 ACL → 聊天/记忆/定时任务可用 → 编码执行面默认关闭，`/status` 写明原因 → `minipibot stop` 经控制通道优雅退出记 clean | R1–R4、R8 |
| UC-004 Ubuntu 24.04 服务器上 bwrap 被 AppArmor 拦截 | doctor 试跑沙箱失败 → 报「非特权 userns 被 AppArmor 限制」并给 profile 示例 → 运营者处理前 `/status` 显示 gate-only 降级与原因，审批卡标注「本机无沙箱兜底」 | R5、R8 |
| UC-005 Windows 上的危险命令 | 模型提交 `C:\Windows\System32\diskpart.exe` → basename + 扩展名归一后命中硬拒 → 不出审批卡直接拒绝 | R3 |

## 6. 低资源与安全约束

- **Pi 4 零回退**：平台抽象层不得增加 Linux 热路径成本（探测启动时一次、结果缓存）；Tier 1 的 RSS、启动耗时与现状对比偏差 ≤ 2%（在 Pi 上实测）。
- **降级可见、不静默放宽**：任一安全能力（沙箱、ACL、no-follow、进程树终止）在当前平台不可用时，必须同时出现在 doctor、`/status` 和相关审批卡中；fail-closed 的配置（如 `MINIPIBOT_SANDBOX=on`、docker/wsl 后端不可用）不得回退到更弱后端。
- **清单只增不减**：平台专属清单与通用清单取并集，运营者 env 追加同样只增不减。
- **密钥隔离对等**：Windows 编码命令 env 最小化、密钥文件 ACL 收紧后，才允许在 Windows 原生开放编码执行面。

## 7. 评审待决项

| 编号 | 问题 | 建议 |
|---|---|---|
| D1 | 分级矩阵 | 建议按 §3：Linux Tier 1、macOS Tier 2、Windows Tier 3（推荐 WSL2）。若用户有 Windows 原生常驻诉求，Windows 原生编码执行面需等 R4/R5 全部落地 |
| D2 | Windows 服务托管选型 | 建议先用「任务计划程序 + 失败重启」零依赖起步，WinSW/NSSM 作为可选；自研服务壳成本高，暂不做 |
| D3 | macOS 沙箱路线 | 建议容器后端为主（docker CLI 兼容即可，不绑定具体发行）；`sandbox-exec` 仍可调用但已弃用、无长期保障，不作为默认；Apple Containerization 待其稳定后评估 |
| D4 | Windows 默认状态目录 | 建议维持 `~/.minipibot`（`%USERPROFILE%\.minipibot`）保证文档与脚本一致；`%LOCALAPPDATA%` 作为可选 |
| D5 | PowerShell 方言 | 建议首期不开放 PowerShell 作为模型可用 shell（分类器规则成本高、绕过面大），Windows 编码命令统一走 WSL/git-bash 的 bash 语义 |
| D6 | Alpine/musl 与容器镜像 | 建议提供官方 Docker 镜像（Debian slim，arm64/x64）作为「任意平台一致运行」路径；musl 原生不承诺 |
| D7 | Landlock 是否纳入 Linux 次选 | 建议纳入评估：无需 userns、开销低，适合被 AppArmor 限制 userns 的发行版；但只限文件访问不隔离 pid/网络，能力报告需如实标注 |

## 8. 分期

| 阶段 | 范围 | 里程碑 |
|---|---|---|
| Phase 1 | R1 平台抽象层、R3 门禁平台化、R4 文件系统、R9 CI 矩阵 | 四 runner CI 全绿，Windows 环境性失败清零；安全清单三平台覆盖 |
| Phase 2 | R2 服务托管与重启、R5 沙箱分层（bwrap 探测增强、容器路径映射、WSL 后端） | macOS launchd 常驻、Windows 控制通道优雅关停、WSL 编码 e2e |
| Phase 3 | R6 安装体验、R7 发布矩阵、R8 体检与文档 | 三平台安装脚本与五平台产物，Pi 4 实测零回退 |
