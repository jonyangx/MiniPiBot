---
name: orca-ide
description: 操作 Orca IDE 的 CLI 技能(441 条命令、95 组)。当用户需要启动/管理 Orca 运行时、编排 agent 会话、管理终端/工作树/仓库/项目、集成 Linear/Jira/Slack/Google、桌面控制、浏览器自动化、管理插件与 skills 时使用。命令细节不记在本文档——先用本 skill 的 scripts/orca-help 查询再执行。
---

# Orca IDE CLI 技能

- 二进制:`orca-ide`(符号链接 `/usr/local/bin/orca-ide` → Orca 安装目录)
- 通式:`orca-ide <组> <子命令> [flags]`;只读用 `list/show/read/get`,变更用 `create/edit/rm/set/clear/add/remove`
- 规模与版本以 CLI 为准:`orca-help --info`(本文档写作时为 441 条命令 / 95 组,schema v1)
- **权威来源是 CLI 自身**:`orca-ide <命令> --help` 打印 usage/flags/notes;`orca-ide agent-context --json` 输出全量机器可读 schema。本 skill 的知识已全部收敛进 `scripts/orca-help`,不维护静态参考文档。

## 先查后跑(核心工作流)

1. 不确定命令名 → 运行本 skill 目录下的 `scripts/orca-help <关键词>`
   (完整路径 `<stateDir>/skills/orca-ide/scripts/orca-help`,本机即 `~/.minipibot/skills/orca-ide/scripts/orca-help`)
   - 唯一命中自动展开完整条目(usage / flags / 示例 / 备注);多个命中列出候选,加词精确化。
   - 例:`orca-help serve service`、`orca-help linear issue`、`orca-help worker`。
2. 只知道大概功能 → `orca-help --search <文本>`(全文搜 summary/notes/examples)或 `orca-help --groups`(95 组按域浏览)。
3. 已知命令 → 可直接 `orca-ide <命令> --help` 查看原生帮助,或 `orca-help <命令>` 看条目。
4. 执行前按条目里的 usage/示例/备注构造命令;拿不准 flags 就加 `--help` 试跑(只读命令安全)。

## 全局 flags(所有 parsed 命令可用,usage 里不显示)

- `--json` 输出机器可读 JSON(自动化/脚本场景优先加)
- `--pairing-code <code>` 对远程 Orca 服务器执行(`orca://pair?...` 配对码)
- `--environment <selector>` 对已保存的远程环境执行(id/name/WSL 中继/`local`)

## 能力地图(9 域 → 组名)

| 域 | 组 |
|---|---|
| 1 运行时与会话 | open · serve · status · pair · auth · account · environment · host |
| 2 Agent 编排 | orchestration · agent · automations · workspace · intercept · claude-teams |
| 3 开发资源 | repo · worktree · project · file · terminal · tab · vm · emulator · ports |
| 4 外部集成 | linear · jira · slack · calendar · drive · gmail · google · contacts · bot · cookie · speech · set |
| 5 桌面控制 | computer · mouse · capture · clipboard · dialog · window · focus · screenshot · full-screenshot · snapshot · highlight |
| 6 浏览器自动化 | goto · reload · back/forward · click · dblclick · hover · scroll · fill · select · inserttext · keypress · drag · get/is/find · wait · open-url · download · pdf · network · geolocation · browser |
| 7 内容与知识 | docs · artifacts · skills · reference · search · console · eval · chat |
| 8 配置与插件 | plugin · mcp · extension · storage · profile · diagnostics · check |
| 9 其他 | agent-context · clear · exec · sheets · terminal-daemon · type · uncheck · upload · viewport |

各域命令清单:`orca-help --domain <1-9>`。

## 常用任务速查(细节一律经 orca-help 展开)

- **启动/健康**:`open` 启动(仅当用户要求,或 `status --json` 显示未运行且等待约 30 秒仍连不上)· `serve` 无头服务 · `status` 健康检查
- **服务化/配对**:`serve service install/status/uninstall` 后台服务 · `pair` / `pair devices` / `pair revoke`
- **编排**:`orchestration run-create/run-list/run-show` · `task-create/task-list/task-update` · `worker-start/worker-list/worker-show` · `dispatch` · `inbox` · `gate-create/gate-resolve`
- **开发资源**:`repo list` · `worktree` · `project` · `file` · `terminal list` · `tab list` · `vm` · `emulator`
- **集成**:`linear issue` / `linear list-issues` · `jira issue` · `slack` · `calendar` · `drive` · `gmail` · `bot`
- **桌面**:`computer`(应用元素点击/拖拽/热键/快照)· `screenshot` · `clipboard` · `dialog`
- **浏览器**:域6 的原子命令逐个执行(`goto`、`click`、`fill`、`wait`…)
- **内容**:`docs` · `artifacts` · `skills get <name>`(取与当前版本匹配的 skill 指南)· `search`
- **插件**:`plugin catalog list/add` · `plugin check` · `mcp` · `storage`

## 通用注意

- 多数命令需要 Orca 在运行:先 `orca-ide status --json` 确认 app/runtime/graph 就绪;未运行时按上文规则决定是否 `open`/`serve`。
- `claude-teams` 是唯一 passthrough 命令:参数原样透传,无 flag 解析(也没有全局 flags)。
- 14 条命令有别名(如 `rm`/`remove`、`get`/`show`),`orca-help --aliases` 可查;查询工具已同时按别名匹配。
- CLI 报"Unknown command"时会带 suggestions,可直接采纳。

## Headless 调用要点（minipibot bash 工具 / 无 Orca 终端环境）——必读

从 minipibot 的 bash 工具（argv 直跑、不经 shell、120s 超时）调用 orca-ide 时：

1. **数据根**：无头 serve 用独立 profile，必须带 env 前缀（bash 工具不支持 `VAR=x cmd` 语法，用 `env`）：
   `env ORCA_USER_DATA_PATH=<stateDir>/.config/orca orca-ide <命令>`
   （本机即 `env ORCA_USER_DATA_PATH=/home/jonyang/.minipibot/.config/orca orca-ide …`；config.json `orca.userDataPath` 是同一口径的宿主侧单源。）不带此前缀会报 `runtime_unavailable: Could not read Orca runtime metadata`。
2. **编排归属句柄**：所有 orchestration 变更命令（run-create/task-create/worker-start/dispatch/gate-resolve/reply/deny…）必须 `--from <自己专属的终端句柄>`，否则报 `no_active_sender_terminal`。专属句柄由宿主 Orca 桥维护：`cat <stateDir>/orca-bridge.json` 读 `terminalHandle`（cat 只读免审）。**绝不借用其他终端的句柄**（会占用别人的邮箱）。
   - **句柄时效**：会话历史/旧 transcript 里的 `term_*` 句柄可能已随终端守护重启而失效——**每次编排动作前现读 orca-bridge.json 取当前句柄**，不要沿用历史轮次记下的句柄；旧句柄失效的特征是 unknown terminal / no_active_sender_terminal。
   - **接管历史 run**：要继续协调旧会话创建的 run（其原句柄已死），先 `orca-ide orchestration run-use --id <run_id> --from <当前桥句柄>` 重绑协调权，再继续 task/worker 操作。
   - **环境探测**：验证终端 HOME/env 等环境时，用桥句柄对应的常驻终端（`terminal read --terminal <桥句柄>`）探测；**不要为探测一次性 `terminal create`**（命令退出后终端即消失，读回为空会误判环境异常）。
3. **worktree 选型**：调用方不在 Orca 管理的工作区里，`--worktree new-child` 会报 workspace 无法解析——用 `--worktree new-top-level --repo <repo-id|路径>`（repo id 用 `repo list --json` 查）。
4. **查询命令用 flag 不用位置参数**：`run-show --run <id>`、`task-list --run <id>`；写 `orchestration run-show run_xxx` 会报 Unknown command。
5. **禁止 `--wait`**：`check --wait`/`ask --wait` 会阻塞到 10 分钟，超过 bash 工具 120s 超时。等待由宿主 Orca 桥承担（见下）。
6. **澄清/通知到达方式**：worker 的 ask/escalation/完成事件由宿主 Orca 桥轮询邮箱并推送到企微；答复时执行
   `orca-ide orchestration reply --id <消息id> --body '<答复>' --from <专属句柄>`（含引号文本经 run_shell_script 提交）。
7. **claude worker 的环境前置**：worker 终端里的 `claude` 读 `~/.claude/settings.json` 的 `env` 段（ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN 等）与 `model` 键；缺失时 worker 启动即失败，escalation 显示 "Unable to connect to Anthropic services"。修复后用 `worker-start --retry-of <dispatchId> --task <taskId>` 重试同一任务。
8. **启动无头运行时**（仅当 status 显示未运行且用户要求）：`ORCA_USER_DATA_PATH=<上述根> orca-ide serve --project-root <仓库> --supervise`（前台进程，后台化运行；已在运行时重复启动会 exit 3，无害）。

## 维护

- `orca-help --refresh`:Orca 升级后强制重拉 schema(平时自动检测版本变化,并缓存于 `cache/schema.json`,二进制不在时回退缓存)。
- `orca-help --dump-md --all`:如需静态 markdown 参考(旧版 SKILL.md 的形态),可随时再生成,内容以 CLI schema 为准。
