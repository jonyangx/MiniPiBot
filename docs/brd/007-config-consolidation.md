# BRD-007 配置文件全量收敛：五个 setup 专属文件并入 config.json

| | |
|---|---|
| 状态 | 草案（存档待排期——用户裁定「新建 BRD 需求，暂时不实现」，2026-12-02） |
| 日期 | 2026-12-02 |
| 来源 | BRD-006 决策点 D7'（用户拍板拆出）：五个「有家」的系统配置文件是否一并并入单文件 |
| 需求一句话 | 把 channels.json / jobs.json / hooks.json / workspaces.json / sandbox.json 并入 `<stateDir>/config.json`，实现「单文件可审计」的完整形态 |

## 1. 背景

BRD-006 R6 已落地：config.json 承载运营参数（env > .env > config.json > 默认）+ 五个系统状态段（approval.always / sandbox.grants / pairing / models.enabled / reflection.state）。pi agent 私有文件（models.json / models-store.json / `.pi/`）明确不合并。**BRD-010 修正（2026-12-04）**：原第六段 runtime.runState（run-state.json 遥测）已退出 config.json、恢复独立文件——纯遥测与运营配置故障域分离；本 BRD 范围不受影响。

剩余五个散落的系统配置文件各有专属 `setup` 子命令与独立读写路径，用户裁定本轮不动、存档为 BRD-007。

## 2. 五个文件现状与合并挑战

| 文件 | 内容 | 现有读写路径 | 合并挑战 |
|---|---|---|---|
| `channels.json` | 企微通道（botId/secret/notifyChatid，`$ENV` 插值），同步 `<stateDir>/env` | `setup channel wecom`（setup.ts setChannel/showChannel）；serve 经 resolveChannelEnv 读；**含 secret** | secret 进 config.json 需要 `$ENV` 插值强约束（裸 secret 拒绝或警告）；与 env 双写同步逻辑迁移 |
| `jobs.json` | 定时任务（name/intervalMs/prompt） | `setup job add/remove`；scheduler `loadJobs` 启动读（重启生效） | 低——启动一次读 + setup 写，语义与 models.enabled 同构 |
| `hooks.json` | 事件钩子（id/event/cmd/url） | `setup hook add/remove`；**每次触发重读**（改完即生效） | 每次事件触发都重读 config.json（解析整个文件）——高频路径 parse 成本与损坏容错（一次误写 = 全部钩子失效） |
| `workspaces.json` | 工作区别名 → root | 每次 `/work` 操作读 + **沙箱嵌套校验每次 grant/validate 读**（workspaceRoots） | 热路径（每次编码命令的挂载校验都读）——需要缓存 + 失效策略，否则 SD 读放大 |
| `sandbox.json` | 静态挂载声明（ro/rw/mask；**fail-closed 校验在启动**） | 启动 `loadSandboxConfig` 一次（非法即拒启） | 低——启动一次读 + fail-closed 校验，语义与 models 目录同构 |

## 3. 需求条目（草案，未排期）

### R1 合并结构
`config.json` 增加 `channels.wecom` / `jobs.list` / `hooks.list` / `workspaces.map` / `sandbox.mounts` 五段；旧文件一次性迁移（同 BRD-006 迁移模式：导入→保留旧文件→doctor 标注陈旧副本）。

### R2 secret 边界
`channels.wecom.secret` 只接受 `$ENV:NAME` 引用（读时插值）；**写入裸 secret 值时 setup 拒绝并提示改用 env 引用**（保持「秘密永不进 config.json」原则的可执行性）。

### R3 热路径缓存
`workspaces`（挂载校验每次读）与 `hooks`（每次触发读）改为 mtime+size 签名缓存（参照 `src/chat/refresh.ts` 的 stat 签名模式）：文件未变走缓存，变了才重 parse。损坏 config.json 在这两个路径 fail-open（按空处理 + 日志，钩子/工作区不可用不能拖垮主流程）——与启动路径的 fail-closed（拒启）形成分层。

### R4 setup 子命令迁移
`setup channel/job/hook` 的读写改走 config.json 对应段（`updateRuntimeSection` 同款读改写回保留运营者键；这三个段属运营配置，setup 是运营者入口）。

## 4. 决策点（实现前需定夺）

| | 问题 |
|---|---|
| D1 | hooks 每次触发重读整本 config.json 是否可接受（钩子事件频率低时无感；高频事件流需评估）？还是改 mtime 缓存（R3）？ |
| D2 | channels 的 secret 强制 `$ENV` 引用（R2）是否接受？现状允许裸 secret 写 channels.json（600 权限） |
| D3 | 迁移后 `<stateDir>/env` 双写同步（channels.json 现在同步写 env 文件供 systemd 用）是否保留？ |
| D4 | 排期：建议 BRD-006 R6 稳定运行一段时间（验证热加载/迁移无回归）后再启动 |

## 5. 已知边界

- 本 BRD 未实现，五文件现状不动（BRD-006 §5 D7' 记录为非目标）；
- pi agent 私有文件（models.json / models-store.json / `.pi/`）永久排除（SDK 自有读写路径）；
- 实现时须沿用 BRD-006 的测试基线：迁移幂等、运营者键保留、fail-closed/fail-open 分层、e2e 装配级断言。
