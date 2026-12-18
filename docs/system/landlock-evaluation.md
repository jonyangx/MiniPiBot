# Landlock 评估：Linux 次选沙箱可行性（BRD-013 D7）

| 项 | 内容 |
|---|---|
| 状态 | **评估文档（缓议，不改动代码）**——结论：维持 BRD-013 D7「Landlock 缓议」定案 |
| 关联 | BRD-013 §4 R5（沙箱分层：Linux=bwrap 现状、Landlock 列为次选）、D7（评审待决项）、BRD-004（bwrap 四层挂载模型）、UC-004（AppArmor 限制非特权 userns 场景） |
| 资料源 | kernel 官方文档 `docs.kernel.org/userspace-api/landlock.html`（2026-12 核实）；`man7.org landlock(7)`；landlock.io |
| 触发复评条件 | userns 受限发行版（Ubuntu 23.10+ 等）出现真实部署诉求，或目标发行版 bwrap 长期不可用 |

## 1. 背景与定案引用

BRD-013 R5 的平台沙箱矩阵中，Linux 主路线是 **bwrap 四层挂载**（基础只读系统层 → workspace → 外部授权 `/ext/<alias>` → 敏感遮蔽最后，BRD-004）；macOS 降级 gate-only（用户定则不用 docker，容器后端不做）。评审待决项 D7 提出把 **Landlock** 纳入「Linux 次选」评估：无需 userns、开销低，适合 bwrap 因非特权 userns 被 AppArmor 限制的发行版（Ubuntu 23.10+ 默认 `kernel.apparmor_restrict_unprivileged_userns=1`，裸 bwrap 直接被拦，对应 BRD-013 UC-004 场景）；但**只限文件访问、不隔离 pid/网络**，能力报告必须如实标注。

本文档即 D7 要求的评估：给出能力边界、与现行 bwrap 四层的对照矩阵、集成草图与 PoC 验收标准，**不写生产代码**。

## 2. 能力边界（如实标注）

Landlock 是内核自 5.13 引入的非特权访问控制 LSM：进程构造 ruleset 并对自身施加后，**该线程及其全部后代**进入只能收紧的域（不可撤销、子进程继承、最多叠 16 层，超出 `landlock_restrict_self(2)` 返回 `E2BIG`）。三条 syscall：`landlock_create_ruleset(2)` / `landlock_add_rule(2)` / `landlock_restrict_self(2)`。

**能做什么（截至本文核实时的 ABI）：**

- 文件系统层级授权（ABI 1 起，5.13）：`LANDLOCK_RULE_PATH_BENEATH` 按 hierarchy 授予/拒绝始终按 `handled_access_fs` 声明的权限位（READ_FILE / READ_DIR / EXECUTE / WRITE_FILE / REMOVE_* / MAKE_* / REFER / TRUNCATE 等），未授一律拒绝；
- TCP 端口 bind/connect 白名单（ABI 4，内核 6.7 起）：`LANDLOCK_ACCESS_NET_BIND_TCP` / `LANDLOCK_ACCESS_NET_CONNECT_TCP`；UDP 同类权限 ABI 10 才有；
- 抽象 unix socket 与 signal 跨域限制（ABI 6，内核 6.12 起）；capability / namespace 使用限制（ABI 12）。

**不能做什么（对 MiniPiBot 语义的关键差距）：**

- **不隔离 pid / IPC / uts**：沙箱内 `ps` 仍见全机进程，SysV/POSIX IPC 与宿主共享——Landlock 是访问控制不是 namespace（ABI 6 的 scope 只限 signal 与抽象 unix socket 跨域；ABI 12 才能限制沙箱内进程自己创建 namespace）。
- **不能整体断网**：对照现状 `MINIPIBOT_SANDBOX_NET=0`（bwrap `--unshare-net`，新 netns 除 lo 外无接口）——Landlock 网络权限只覆盖 TCP（6.7+）与 UDP（ABI 10）的端口级 bind/connect，ICMP、raw socket、unix socket、以及 6.1 内核上的一切网络动作都不可限制；「仅允许 localhost」「整体断网」语义表达不了。
- **不能遮蔽文件内容，只能拒绝访问**：bwrap mask 把文件 ro-bind 成 `/dev/null`（路径存在、内容为空）或目录 tmpfs；Landlock 对 mask 路径只能「不加规则即拒」（读操作得 `EACCES`），工具看到的错误语义不同（ENOENT vs EACCES），"路径可见但内容为空"无法表达。
- **不重写路径**：bwrap 把 workspace 重映射到 `/workspace`、外部授权挂到 `/ext/<alias>`（不向模型暴露宿主目录结构，`sandboxAlias`）；Landlock 无 mount namespace，规则只能钉在**真实宿主路径**上，模型/命令看到的就是宿主路径。
- 文件相关动作中 `chdir(2)`、`stat(2)`、`flock(2)`、`chmod(2)`、`chown(2)`、`setxattr(2)`、`utime(2)`、`fcntl(2)`、`access(2)` **当前不可限制**（kernel 文档明示的未来演进项）。
- 沙箱域内不能 `mount(2)` / `pivot_root(2)`（`chroot(2)` 不拒）——Landlock 自身不能用来在域内继续组装挂载视图。
- `/proc/<pid>/fd/*`、nsfs 等特殊内核文件系统不能显式限制（仅靠 ptrace 域层级间接收敛）。

**内核与启用前提：**

- 内核 ≥ 5.13 且 `CONFIG_SECURITY_LANDLOCK=y`、`CONFIG_LSM` 含 `landlock`（缺省可用 `lsm=landlock,...` 启动参数补）；无 AppArmor LSM 时 `landlock_create_ruleset` 返回 `EOPNOTSUPP`，未编译返回 `ENOSYS`。
- **无需 userns、无需特权**：非特权进程自限即可，前提是 `prctl(PR_SET_NO_NEW_PRIVS)`（或进程已有 namespace 内 `CAP_SYS_ADMIN`）——这正是它对「userns 被 AppArmor 限制的发行版」的价值。
- ABI 版本决定能力上限（`landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)` 实测）：

| ABI | 内核 | 新增能力 |
|---|---|---|
| 1 | 5.13 | 文件系统权限位（无 REFER，跨目录 rename/link 一律拒） |
| 2 | 5.19 | `LANDLOCK_ACCESS_FS_REFER`（跨目录重命名/链接可控） |
| 3 | 6.2 | `LANDLOCK_ACCESS_FS_TRUNCATE`（< 3 时 truncate 不可限制） |
| 4 | 6.7 | TCP bind/connect 端口限制 |
| 5 | 6.10 | `LANDLOCK_ACCESS_FS_IOCTL_DEV` |
| 6 | 6.12 | signal / 抽象 unix socket scope |
| 9/10/12 | 更新 | 路径 unix socket / UDP / capability+namespace 限制 |

Pi OS Bookworm 常见内核为 **6.1 → ABI 2**：文件系统只读/读写可表达（含 REFER），但 **truncate 不可限、网络完全不可限、无 scope**；Bookworm 仓库亦提供 6.6（ABI 3）/ 6.12（ABI 6）内核可升级。上机时以探测 syscall 返回值为准，勿按本文档表硬编码。

## 3. 与现行 bwrap 四层挂载的对照矩阵

现行模型见 `tools/coding-sandbox.ts`（`loadSandboxConfig` → `bwrapInvocation`）与 BRD-004：顺序即语义、后挂载覆盖先挂载；网络经 `MINIPIBOT_SANDBOX_NET=0` → `--unshare-net`。逐层对照 Landlock 的表达方式：

| bwrap 层 / 机制 | bwrap 现行为 | Landlock 表达 | 差距结论 |
|---|---|---|---|
| 1. 基础只读系统层 | 系统目录 ro-bind + proc/dev/tmpfs；绝不挂 `/home`；未挂载路径视图里不存在（`ENOENT`） | `handled_access_fs` 收全权限位，对 `/usr`、`/lib`、`/bin` 等按 hierarchy 授 `READ_FILE\|READ_DIR\|EXECUTE`；其余 hierarchy 不授即拒（`EACCES`） | **大体可表达**。但语义是「拒」不是「不可见」：工具探测路径存在性/错误分支行为不同；`/proc`、`/dev` 内容无法像 bwrap 一样挂 tmpfs 重建，只能拒读，pid 空间照样可见 |
| 2. workspace | `--bind <root> /workspace --chdir /workspace`（路径重映射） | 对真实 workspace hierarchy 授读写全集（`READ_*`、`WRITE_FILE`、`TRUNCATE`(ABI≥3)、`REMOVE_*`、`MAKE_*`、按需 `REFER`） | **权限可表达，路径不可重映射**：模型与命令看到宿主真实路径；且 6.1（ABI 2）上 `TRUNCATE` 不可限（kernel 文档建议 WRITE_FILE 与 TRUNCATE 成对授予，ABI<3 只能授 WRITE_FILE 并接受 truncate 旁路） |
| 3. 外部授权 `/ext/<alias>` | 静态 `sandbox.json` + 动态授权卡，RO/RW 统一 `/ext/<alias>` 前缀（`sandboxAlias` 不暴露宿主目录结构） | ro/rw 权限位同上，但规则只能钉真实宿主路径——`/ext/<alias>` 抽象层消失 | **半可表达**。授权语义在，路径匿名化丢失（宿主目录结构泄漏给命令输出）；黑名单/嵌套/重复校验可继续复用 `loadSandboxConfig` |
| 4. 敏感遮蔽（必须最后） | 文件 → `--ro-bind /dev/null`（路径在、内容空）；目录 → `--tmpfs`；RW 授权目录内 `.git/hooks` → `--tmpfs`；顺序即覆盖语义 | 只能「拒绝」：mask 路径不加规则即 `EACCES`（bwrap 叠层覆盖 = 后挂载赢；Landlock 多层 ruleset 取**交集**——mask 作为后叠一层不授即可压掉前层授权，方向一致） | **表达不了遮蔽**：无法让路径呈现为空文件/空目录。安全效果仍有（敏感内容读不到），但「存在性 + 空内容」的工具兼容语义丢失，git 等对 EACCES 的行为需实测 |
| `--unshare-net`（`MINIPIBOT_SANDBOX_NET=0`） | 新 netns，除 lo 无接口，整体断网 | ABI≥4（6.7）仅能按端口限 TCP bind/connect（ABI 10 加 UDP）；**白名单/黑名单端口**语义，无「整体断网」 | **明显差距**。6.1（ABI 2）上网络完全不可限 → 沙箱网络开关在 Landlock 路线上不可实现（除非 Pi 升级 ≥6.7 且接受「端口白名单」的弱语义） |
| pid/ipc/uts 隔离（旧 bwrap 曾 `--unshare-user/pid/ipc/uts --cap-drop ALL`） | 进程/IPC 视图隔离 | 无对应能力（ABI 12 起才能限沙箱内进程**自建** namespace；不能隐藏宿主 pid） | **无对应**。需要如实写进能力报告与 `/status` |
| 每命令独立拉起 | bwrap 毫秒级启动、`--die-with-parent` | ruleset+restrict+exec 一次完成，开销同为毫秒级；域随进程消亡 | **对等甚至更轻**（无 userns 前提） |
| 降级可见 | 不可用 → gate-only 并在 `/status`/doctor/审批卡明示 | 探测 `ENOSYS`/`EOPNOTSUPP`/ABI 不足 → 同样 gate-only + 明示 | **对等**，复用现有披露链路 |

## 4. 集成草图（不写代码）

若触发复评并立项，接入面如下（与现有装配不变量兼容，`MINIPIBOT_SANDBOX=auto|on|off` 语义不变）：

**权限映射表（sandbox.mounts ro/rw → Landlock ruleset）：**

| 配置 | `handled_access_fs`（按探测到的 ABI 裁剪，best-effort） | 规则 |
|---|---|---|
| 基础只读层 | 全部 FS 位 | `/usr`、`/lib`、`/bin`、`/opt`（枚举清单，绝不含 `/home`）→ `READ_FILE\|READ_DIR\|EXECUTE` |
| workspace ro（现无此形态，预留） | 同上 | workspace hierarchy → 只读位 |
| workspace rw | 全部 FS 位 | workspace hierarchy → 读写全集（`TRUNCATE` 仅 ABI≥3，与 `WRITE_FILE` 成对） |
| `/ext/<alias>` ro / rw | 同上 | 各授权 host hierarchy → 只读位 / 读写全集 |
| mask | 同上 | **不加规则**（交集语义天然拒绝）；文档与 `/status` 标注「拒绝而非遮蔽」 |
| handled_access_net（ABI≥4） | `BIND_TCP\|CONNECT_TCP`（按需） | 仅 `MINIPIBOT_SANDBOX_NET=0` 且内核 ≥6.7 时：不加任何 net 规则 = TCP 全禁（非整体断网，弱语义需在能力报告标注） |

**接缝（与 `tools/coding-sandbox.ts` 的关系）：**

- `loadSandboxConfig(stateDir, { repoDir, sensitivePatterns })` 返回 `{ ro, rw, mask }` 的校验（`validateMountHost` 黑名单/嵌套/重复、敏感 union）**原样复用**——Landlock 路线只换「如何执行这份配置」，不换「配置长什么样」；
- 与 `bwrapInvocation` 并列新增一个 invocation 构造（同 `BwrapRequest` 形状的 `LandlockRequest`），`SandboxMountRule.sandbox`（`/ext/<alias>` 字段）在 Landlock 路线下不参与规则（规则用 `host`），字段保留兼容；
- 探测顺序建议：`auto` = bwrap 可用 → bwrap；否则探测 Landlock（ABI ≥ 2 且能建 ruleset）→ Landlock；都不可用 → gate-only。每级降级在 `/status`、doctor、审批卡披露（复用现有「降级可见、不静默放宽」约束），并标注 Landlock 的两项能力缺口（mask=拒绝、无 pid/net 隔离）；
- **应用方式**：Node 无原生 Landlock API，`landlock_restrict_self` 又只限当前线程（Node 多线程下不可在主进程直接施加）。两条调研点：(a) **最小 launcher**（C/sandboxer 形态）：每次命令 spawn 一个 preexec 助手，`prctl(PR_SET_NO_NEW_PRIVS)` → 建 ruleset → add_rule → restrict_self → `exec` 目标命令，与 bwrap「每命令独立拉起」模型一致，多线程问题自然消失；(b) Node 绑定库——生态成熟度与维护代价需 PoC 时评估，不预设具体包名。
- fail-closed：launcher 探测失败或 restrict 失败 → 命令拒绝执行并记因，**不得**回退到无沙箱直跑（同 bwrap 现契约：降级要可见）。

## 5. PoC 步骤与验收标准

**步骤（目标环境：Raspberry Pi 4，Pi OS Bookworm；以实测内核为准）：**

1. **可用性探测**：`dmesg | grep landlock`（期待 `landlock: Up and running`）；`zgrep -E "CONFIG_SECURITY_LANDLOCK|^CONFIG_LSM=" /boot/config-$(uname -r)`；`sed -n 's/.*lsm=\S+.*//p' /proc/cmdline`（若 LSM 列表缺 landlock 需启动参数补，Pi OS 默认值待实测）；最小 C 程序调 `landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)` 打印 ABI 版本（参考 kernel samples `samples/landlock/sandboxer.c`）。
2. **最小 ruleset 行为矩阵**：只读 `/usr` + 读写 workspace + 其余全拒 → 验证：`ls /usr` 成功；`cat /etc/passwd` 得 `EACCES`；workspace 内建文件成功；`cd /home` 后 stat 类动作的行为（该类 syscall 不受控，如实记录）。
3. **遮蔽差距实测**：对 workspace 内一个敏感文件「拒读」→ 确认返回 `EACCES`（非空内容/非 ENOENT），记录 git/grep 等常用工具在该错误下的表现，评估是否影响编码工作流。
4. **网络差距实测**：6.1 上 `handled_access_net` 不可用（应确认创建含该位的 ruleset 被拒/忽略的实测行为）；若在 ≥6.7 内核复测：不加 net 规则 → `curl` 出网失败、确认 unix socket 与 ICMP 不受限（弱语义证据）。
5. **launcher 集成**：sandboxer 助手串起「prctl → ruleset(四层映射) → restrict → exec bash -c 'echo ok'」，确认 systemd 服务环境（`NoNewPrivileges=` 设置与否两种形态）下非特权可用。
6. **Node 层方案调研**：launcher 每命令进程 vs Node 绑定库的维护性/内存增量结论（Pi 4 实测 RSS 增量，遵循「估算不得表述为实测」纪律）。

**验收标准：**

- doctor 能如实报告 Landlock 可用性 + ABI 版本；不可用时 gate-only + 原因（不静默放宽）；
- 第 2 步行为矩阵全部符合预期，第 3/4 步的差距结论写入能力报告并反映到 `/status` 的 Sandbox 行措辞（如 `sandbox: landlock (mask=deny, no pid/net isolation)`）；
- `MINIPIBOT_SANDBOX=off` 与 gate-only 路径行为与现状逐字节一致；
- 四层映射用例（ro/rw/mask × 允许/拒绝）在 Pi 上全绿，且与 bwrap 路线共用同一份 `sandbox.json` 无需运营者改配置。

## 6. 结论

**维持 BRD-013 D7「Landlock 缓议」定案。**

- 理由：现行主环境 Pi OS Bookworm（内核 6.1 → ABI 2）上，Landlock 能表达的只有「文件系统只读/读写 + 拒绝」，bwrap 四层中的**敏感遮蔽**（拒绝 vs 遮蔽）、**网络隔离**（6.1 完全不可限）与 pid/IPC 隔离三大语义无法等价表达；MiniPiBot 编码沙箱的核心价值恰在「mask 敏感遮蔽 + `--unshare-net`」，Landlock 在目标内核上补不了位，引入即产生能力落差而非增量。
- 价值保留：无需 userns、内核毫秒级开销、非特权自限——它是「bwrap 因 userns 被 AppArmor 限制而不可用」场景（Ubuntu 23.10+）的合理次选，且可与 bwrap 共用 `loadSandboxConfig` 配置面。
- **复评触发条件**：(a) userns 受限发行版出现真实部署诉求（运营者要在该环境落地且接受能力落差）；(b) Pi 部署环境升级到 ≥6.7 内核且「端口白名单」弱网络语义被接受；(c) bwrap 在目标发行版长期不可维护。届时按第 4/5 节草图与 PoC 立项，验收前不进入生产装配。
