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

## 维护

- `orca-help --refresh`:Orca 升级后强制重拉 schema(平时自动检测版本变化,并缓存于 `cache/schema.json`,二进制不在时回退缓存)。
- `orca-help --dump-md --all`:如需静态 markdown 参考(旧版 SKILL.md 的形态),可随时再生成,内容以 CLI schema 为准。
