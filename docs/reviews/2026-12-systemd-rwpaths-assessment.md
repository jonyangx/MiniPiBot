# F11 systemd ReadWritePaths 写入面评估（BRD-048 基建层，2026-12-24）

> 只评估不改形态：`deploy/minipibot.service` 未动。结论明确且经 Human 确认后才实施（BRD §2 硬边界）。

## 1. 现状

- `ProtectSystem=strict` 全盘只读，`ReadWritePaths=/opt/minipibot` 一条打开整个安装树（含 src/、scripts/、deploy/、.git、node_modules、dist/）。
- 状态面另有 `BindPaths=/home/minipibot/.minipibot`（可写）+ `BindReadOnlyPaths=-/home/minipibot/.ssh`（只读 git 凭据）。
- 现行 ExecStart 为**源码态**（`/usr/bin/node --experimental-strip-types src/index.ts`）；二进制态（`/opt/minipibot/dist/minipibot run`）在 unit 中注释保留未启用。

## 2. 安装树写入面盘点（谁在什么时机写哪里）

常驻运行态（serve / scheduler / chat）：**零写入**。配置、日志、会话、定时任务、Pi 运行时（`releases/current`）全部落 stateDir（`~/.minipibot`），已由 BindPaths 覆盖。安装树可写完全为以下两条运维链路存在：

**/update（update-recovery.ts / ops.ts）**
| 写入目标 | 时机 |
|---|---|
| `git` fetch/checkout → 工作树全部变更文件（src/、scripts/、package.json、deploy/…） | 源码态更新主体 |
| `.git/`（objects、refs、index、worktrees 元数据） | 每次 fetch/merge/reset |
| `<repoDir>/.minipibot-update-repo-<id>/`（事务暂存 clone，位于仓库根） | 每次 /update；目录名含事务 id，**无法静态枚举** |
| `<dirname(可执行文件)>/.minipibot-update-bin-<id>/` + start/stop/restart/boot-guard 脚本还原到同目录 | 二进制态更新 |
| `node_modules/`（npm ci） | lockfile 变更时 |

**self-repair（self-repair-install.ts，BRD-012 R5/R6）**
| 写入目标 | 时机 |
|---|---|
| 修复 worktree：`<stateDir>/tmp/self-repair/<id>` | 已在 stateDir，不受本条影响 |
| `.git/worktrees/`（worktree add/remove/prune 元数据） | 每次修复会话 |
| `git add -A` + ff-merge / resetTo → 工作树全部变更文件 | 安装/回滚 |
| `<repoDir>/.git/minipibot-repair-backups/<id>/node_modules.prev` | npm ci 前备份（同文件系统 rename 前提） |
| `node_modules/`（npm ci / stash / restore） | lockfile 变更时 |
| `MINIPIBOT_COMPILED_EXECUTABLE` 指向文件（同目录暂存+原子替换） | 二进制态安装/回滚 |
| win32：计划任务 XML 重注册（非 Linux 面，本评估不涉） | win32 安装/回滚 |

## 3. 结论：现行源码态下，安装树可写是**载荷性的**，精确窄化无免费切口

报告原建议（窄化为 `dist/ + .git + node_modules`）在源码态下**直接打断两条运维链路**：

1. git 工作树写入（src/、scripts/、package.json、deploy/…）不在白名单 → /update 与 self-repair 源码安装全部 EACCES 失败；
2. 事务暂存目录 `<repoDir>/.minipibot-update-repo-<id>` 名含动态 id 且位于仓库根，ReadWritePaths 不支持 glob，无法白名单化——除非改代码把暂存迁进 stateDir（跨文件系统 rename 会破坏既有「暂存与目标同盘」的原子替换前提）；
3. boot-guard.sh（ExecStartPost）经 git 更新，scripts/ 必须可写。

即：**保持现有自更新/自修复能力 ⇔ 安装树整体可写**，二者当前是同一枚硬币。

## 4. 可行切口与 trade-off

**方案 A：整体保持现状（接受 trade-off，零改动）**
- 代价：安装树含 git 仓库全可写 + NoNewPrivileges/ProtectSystem 之下，进程被攻破可篡改自身代码并借 Restart=always 持久化。
- 缓解现状已具备：服务以专用 `minipibot` 用户跑、.ssh 只读绑定、agent 工具面有 allowlist；写面已在 /update 与 self-repair 事务单（active.json + 回滚）治理下。

**方案 B：部署形态切到二进制态 + ReadWritePaths 窄化到 `dist/`（须两处代码改动配合）**
- 切口：`ReadWritePaths=/opt/minipibot/dist`。二进制产物、OPS_SCRIPTS（restore 到 dirname(bin)=dist/）、update-bin 暂存全部落在 dist/ 内。
- **前置条件（不满足则该方案不成立）**：
  1. `installSelfBinary` 在 `toCommit !== fromCommit` 时仍 ff-merge 主仓（写工作树 + .git）——需改为二进制态跳过 git 合入（修复提交只换二进制，源码树由人工 /update 对齐），或在二进制态把该步骤降级为告警；
  2. node_modules 暂存备份（`.git/minipibot-repair-backups`）在二进制态不再发生（npm ci 不跑）——现状成立，无需改；
  3. unit ExecStartPost 路径改指 dist/boot-guard.sh 或保持 scripts/ 只读（boot-guard 只读执行即可，需验证其零写入）。
- 得失：安装树除 dist/ 外全只读（src/ 篡改不可持久化、git 元数据不可改写）；代价是 self-repair 的源码基线同步弱化——二进制修复后主仓 HEAD 可能落后于运行产物，需人工收口。
- 适用前提：Pi 部署面接受 build-bin 产物分发链（unit 注释显示该形态已预留）。

**方案 C：拆分运维单元（结构性收窄，改动面最大）**
- 常驻 unit 安装树**零** ReadWritePaths（真正只读跑）；`/update` 与 self-repair 安装动作移入独立 oneshot unit（`minipibot-update.service`，同样 minipibot 用户、只挂安装树写权限），常驻进程经 `systemctl start` 触发（需保留 NoNewPrivileges 下的 dbus/systemd 授权路径或 sudo 白名单）。
- 得失：攻击面收窄最彻底（常驻进程零安装树写权）；代价是引入 systemd 单元间编排 + 授权面，/update 事务单与 worker 管道（update-worker 进程树）需跨单元重构，超出本批范围。
- 风险：BRD-012 R6 看门狗回滚链路（boot-guard / boot-rollback）横跨两单元，回滚时序须重验。

## 5. 建议

1. **本批不动 unit**（硬边界遵守）。现行源码态 + 单 unit 形态下，`ReadWritePaths=/opt/minipibot` 是自更新能力的必要条件，无免费窄化切口——F11 以「已评估、保持现状」收口。
2. 若 Human 决意收窄：**方案 B（二进制态 + dist/ 写面）是改动最小的真切口**，代价清单见 §4-B 三条前置条件，建议与二进制部署落地同批实施，不与本次结构批捆绑。
3. 方案 C 作为长期方向记录（常驻零写权），需要独立的立项与看门狗回归验证，不建议在 BRD-048 内启动。

## 6. 裁定收口（2026-12-24，Human 授权完善项①）

**裁定：方案 A——保持现状**，F11 以「已评估、保持现状」正式收口。

- 现行源码态 + 单 unit 部署形态下，安装树整体可写是自更新/自修复能力的必要条件（§3 等价关系），无免费窄化切口；
- 方案 B 触发锚点固化：**Pi 部署面切换二进制产物分发链（build-bin 产物 + unit 预留形态激活）时，本评估必须随批重开**，按 §4-B 三条前置条件实施（`installSelfBinary` 二进制态跳过 git 合入 / node_modules 备份路径核实 / ExecStartPost 写面验证）；
- 方案 C 作为长期方向留档（§4-C），须独立立项 + BRD-012 R6 看门狗回归验证，不在任何结构批内搭车；
- 部署形态未变前，本文件为 F11 的终态结论，后续批次不得在本文件基础上继续扩张评估面。
