# BRD-037：Orca 编排集成修复（调 claude / 澄清卡 / 通知）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-20；优先级 P1）——三个断链实测闭环（worker 1/1 succeeded、escalation/worker_done ≤60s 推送企微、跨重启复验），实测记录见 §4。**后续变更（同日）**：追加根治层 R6/R7——`orca_exec` 受管工具 + 桥句柄保活自愈（见 §6），v1.0.6 发布 |
| 日期 | 2026-12-20（提出并实现）；同日按编号规范改名（原 BRD-20261220-orca-bridge，正文未重写） |
| 来源 | 用户目标（2026-12-19 会话失败链复盘）：「定位和修复 minipibot 与 orca-ide 集成问题」 |
| 目标用户 | 管理员企微单聊（经 orca skill 委派 Orca agent 任务的用户）；无新增模型工具面 |
| 需求一句话 | 修复三断链：①经 orca-ide CLI 调 Orca 跑 claude 任务；②Orca 澄清 ask/权限升级推送企微（澄清卡）；③worker 完成等邮箱事件推送（通知）——宿主侧新增旁观轮询桥，不触碰审批/门禁/硬拒语义。 |
| 架构边界 | 新增 `src/ops/orca-bridge.ts`（默认关）+ config.json `orca.*` + env 四键 + serve 装配一行 + skill 文档层（Headless 调用要点）+ 本机运营白名单（只读 orca 查询）；**不改**信任矩阵、审批链、装配不变量；变更类 orca 命令刻意保留审批卡 |
| 关联 | `skills/orca`（orca skill；2026-12-20 由 orca-ide 改名；CLI 二进制仍名 orca-ide）、`src/ops/orca-bridge.ts`、`docs/brd/_digest/2026-12-19.md`、BRD-036（同为通知断链家族，minipibot 自身 digest 通知另案） |

---

## 1. 背景与证据（2026-12-19 会话，sessions/…/2026-12-19T13-48-10Z）

用户在企微单聊要求「用 orca-ide skill 提交并执行任务，定时盯任务」，整链路反复失败：

- E1 **claude worker 起不来**：`orchestration worker-start --agent claude` 创建 dispatch 后 state=failed，terminal read 显示 "Unable to connect to Anthropic services"——worker 终端内 claude CLI 无网络凭据。根因：`~/.claude/settings.json` 当时无 `env` 段。用户当晚已补（env 含 ANTHROPIC_BASE_URL/AUTH_TOKEN + model），`claude -p` 冒烟已通（2026-12-20 验证输出 ok）。
- E2 **headless 调用知识缺口**（消耗 10+ 轮审批试错）：`no_active_sender_terminal`（编排变更命令必须 `--from <自己终端句柄>`，不得借用他人 pane）；`--worktree new-child` 报 workspace 无法解析（非 Orca 管理工作区需 `new-top-level --repo`）；`run-show <id>` 位置参数报 Unknown command（须 `--run <id>`）；`--wait` 阻塞超 bash 工具 120s 上限。
- E3 **数据根漂移**：无头 serve 用独立 profile（`~/.minipibot/.config/orca`），不带 `ORCA_USER_DATA_PATH` 的 CLI 调用报 `runtime_unavailable`。守护进程 env 无此键，白天会话能通靠的是已被清理的 `~/.config/orca` 元数据残留——不可依赖。
- E4 **澄清/通知零回流**：Orca 的 ask/escalation/worker 事件进编排邮箱，minipibot 无任何轮询者；用户在企微侧对「任务执行情况/澄清」完全无感（用户原话「澄清问题没有收到」）。
- E5 **审批摩擦放大**：审批模式下 orca 命令全走 run_shell_script 出卡；连只读的 `orca-help <cmd>` 查询都被 exec-reviewer 判 ask（reviewer 无法内省脚本）。

## 2. 方案（已实现）

1. **`src/ops/orca-bridge.ts`（新）**：60s 轮询 `orchestration inbox --json`（Orca 官方旁观口径：只读 inbox，绝不 `check`——消费式会夺走 agent 的邮件）；新邮件去重后推企微（澄清 ask→❓卡含 reply 命令、升级 escalation→⚠️卡含 deny 命令、完成→✅通知；redact 脱敏 + 截断）；首轮基线跳过；Orca 不可达静默待恢复；推送失败不标 seen 下轮重试。专属编排终端句柄 `terminal create` 一次持久化 `<stateDir>/orca-bridge.json`。
2. **配置**：config.json `orca.{bridgeEnabled,bridgePollMs,bridgeTerminalHandle,bridgeNotifyChatid,bin,userDataPath}`（schema fail-closed，默认关）+ env `MINIPIBOT_ORCA_BRIDGE`/`_BIN`/`_USER_DATA_PATH`/`_BRIDGE_POLL_MS`。serve.ts 装配/关停；无企微通道或推送目标不启动。
3. **skill 知识**：SKILL.md 新增「Headless 调用要点（必读）」——env 前缀数据根、`--from` 专属句柄（cat orca-bridge.json 读取）、new-top-level --repo、flag 形态查询、禁 --wait、claude 环境前置与 --retry-of 重试、serve 启动口径。仓库与已安装副本已同步。
4. **运营配置（本机）**：`tools.bash.allowlist` 增 19 条只读 orca 模式（`env ORCA_USER_DATA_PATH=… orca-ide status/repo list/orchestration inbox|run-list|run-show|task-list|gate-list|worker-list|worker-show|worker-read|brief|dispatch-show/terminal list|show|read/agent list|installed|models *` + `bash …/orca-help*`）；**变更类命令（run-create/worker-start/gate-resolve/reply/deny…）刻意不进白名单**，仍走审批卡（BRD-014 R7 规则学习可后续放行）。`orchestration check` 刻意不进白名单（默认形态会消费邮件）。

## 3. 验收

- 单测 `test/ops/orca-bridge.test.ts` 8 用例全绿（基线/去重/重试/静默/句柄/脱敏/dispatch 过滤/空轮次不推）。
- `npm run build` 干净。
- 端到端（本机 live serve 运行时）：见 §4 实测记录。

## 4. 实测记录（BRD-031 R4 口径）

本机（UOS ARM64，Node v26.0.0，Orca 1.4.314 无头 serve，2026-12-20 00:0x–00:2x CST）：

- **claude CLI 连通**：干净 env（仅 HOME+PATH，无 ANTHROPIC 变量）下 `claude -p` 1 次调用返回正常回答（读 `~/.claude/settings.json` env 段生效）。limiter：单次冒烟，未测并发/延迟。
- **serve HOME 根因**：旧 serve/pty-daemon `HOME=/home/jonyang/.minipibot`（/proc/*/environ 证实），worker 终端 claude 读错 settings 直连 api.anthropic.com（ECONNRESET，2 次 worker-start 失败复现）；以 `HOME=/home/jonyang ORCA_USER_DATA_PATH=…` 重启 serve 后，桥终端内 `echo $HOME` = `/home/jonyang`（1 次探测），worker-start `state: ready`（1/1，此前 0/2）。
- **P1 闭环**：`orchestration worker-start --agent claude --worktree current --from <桥句柄> --spec <只读冒烟>` → 1/1 succeeded（27s），worker_done 正文为 claude 真实回答（「冒烟测试通过：分支 develop…未修改任何文件」）；`git status` 复核无 worker 侧改动（仅本修复自身 diff）。
- **P3 通知**：worker_done → 桥推送企微 1 次（事件 16:21:2x → 推送日志 16:21:27，≤60s 轮询间隔内）；escalation（worker 启动失败报告）→ 推送 1 次（16:16:11）。
- **P2 澄清卡**：escalation 类邮件（与 ask 同一邮箱通道）推送 1 次成功；答复传输 `orchestration reply --from <桥句柄>` 句柄被接受（对已完结 worker 的 reply 被正确拒发并给出 send --to 引导——语义验证而非缺陷）。
- **白名单**：10/10 代表用例按设计匹配（只读查询放行；worker-start/run-create/deny/check/computer 均不命中 → 走审批）。
- **单测**：`test/ops/orca-bridge.test.ts` 8/8 通过；`npm run build` 干净。
- limiter 总注：以上均为单轮功能验证（每项 1–2 次），未做长时间稳定性/内存实测；全量 `npm test` 因本机 Node 26 对 `--test test/` 目录参数解析问题需 glob 形式运行（环境问题，非本变更引入）。
- **既有卡死（非本变更）**：`test/ops/workflow-runs.test.ts` 在本机（ARM/Node v26.0.0）加载即满核旋耗、零用例完成——基线 commit 6aa3b82（本变更之前）worktree 复跑 5 分钟超时复现（exit 124），且 2026-12-19 21:49 的历史运行在同一文件卡 3.5h。全量套件在本机需排除该文件运行；参考环境（macOS）全绿见 AGENTS.md「验证状态」。
- **排除卡死文件的全量回归**（本机，1584 用例）：1542 通过 / 39 失败 / 3 跳过。失败归类：37 个为本机环境类（git <2.28 不支持 `init -b`——/reflect、BRD-026 e2e、git 助手/update/boot-guard 家族同根因；另有 case-sensitivity、codex-exec、fixture 被自动发现误报）；1 个为被终止的卡死子进程；**1 个为本变更真回归（ui-guard 裸符号）已修复**（ICON 词典新增 notify/mailbox 两行 + bridge 改引 `src/chat/ui.ts` 单源，ui-guard 与 bridge 测试 10/10 复绿）。
- **守护进程重启后复验**：注入测试邮件（msg_34fbd4412b9c）→ ≤75s 推送企微（18:26:21），seen 4→6 正确去重——桥跨重启状态延续。

## 5. 边界与已知限制

- `orchestration approve` 不在 CLI schema（v1.4.314）——权限升级的「允许」侧无 CLI 通道时卡片明示需 Orca 界面处理；deny/reply/gate-resolve 均可 CLI 完成。
- 桥推送的是邮箱事件；run/task 状态全景仍由模型按需 `run-list/run-show/task-list` 查询。
- 无过滤轮询覆盖该 serve 实例全部邮箱（单用户集成形态）；多用户桌面 Orca 不适用本桥（应配 `bridgeTerminalHandle` 收窄）。

## 6. 后续变更（2026-12-20 根治层，v1.0.6）

> **同日再变更（沙箱拓扑）**：serve 改以 `HOME=~/.minipibot` 沙箱运行——worker 侧 claude/settings/PATH 全部收进沙箱（`.claude/settings.json` + `.zshenv`/`.bashrc` + `/usr/local/bin` 链接），与用户家目录隔离；安装与自检清单固化于 `skills/orca/references/sandbox-setup.md`。此前正文「HOME 必须是真实用户家目录」的口径作废（那是沙箱未建时的过渡方案）。

三次同型事故（死句柄 term_9cd298aa / 空壳 tab term_29cadae2 / 一次性探测终端读空）证明：把「env 前缀 + 44 字符句柄 + 引号规约」压在模型每轮上下文里是设计错误——会话摘要截断句柄、serve 重启恢复空壳 tab、transcript 永久携带陈旧句柄。根治 = 把这三件事全部收进宿主：

- **R6 `orca_exec` 受管工具**（`tools/orca-cli.ts`，privileged 恒注入）：args 字符串数组直传（`--spec` 长文本免引号单元素）；数据根 env 宿主注入；`from:"@bridge"` 执行时现读 `orca-bridge.json` 活句柄，**仅 schema 声明接受 `--from` 的 16 个 orchestration 子命令**注入（无差别注入会让只读命令报 Unknown flag）；`--wait` 拒收；截断/畸形句柄拒绝（省略号句柄事故根除点）；非零退出码结构化回传 stderr 尾部。e2e 装配断言钉死可见性（管理员有、未配对无）。
- **R7 桥句柄保活自愈**（`src/ops/orca-bridge.ts`）：每 5 轮 `terminal list` 验活（`writable!==false && verdict!=="exited"`），消亡即重建并落盘——`orca-bridge.json` 永远指向活句柄；运营者固定句柄只告警不重建。
- **SKILL.md 重写**：执行入口一律 orca_exec（示例 JSON args）；bash 仅剩 orca-help 查询与一次性运维（serve 启动）；领域知识（worktree 选型/run-use 接管/claude env 前置/空壳 tab 识别）保留。
- 活体验证（真实运行时）：status/run-list（不注入）/task-list（注入）/inbox 四路经工具全通；单测 13/13、e2e 16/16。
