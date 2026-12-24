# Orca 操作模式 Playbook(跨命令工作法)

> 来源:社区指南 [air-xvc/orca-guide](https://github.com/air-xvc/orca-guide) `docs/cli-commands.md`(2026-07)。
> 所有命令与 flag 已逐条对照本机 `orca-ide 1.4.314` schema 核验(2026-12-20);选择器语法与坐标语义以本机 `--help` 为准(比指南更全,本机支持 `identity:`/`folder:`/`name:` 等指南未列形式)。
> 执行方式:除 `serve` 启动与 `orca-help` 查询外,一律经 `orca_exec` 工具传 args 数组,不走 bash 拼命令行(见 SKILL.md「执行入口」)。

## 三层心智模型

| 层 | 回答的问题 | 典型命令 |
|---|---|---|
| 运行时层 | Orca 服务在不在、能不能用 | `status --json` · `serve` |
| 资源层 | 有哪些仓库/worktree,哪个是当前对象 | `repo list` · `worktree list/current/ps` |
| 操作层 | 对终端/文件/浏览器/桌面的具体动作 | `terminal …` · `file …` · `goto/click …` |

## 选择器:先锁定对象,别赌当前焦点

| 选择器 | 形式 |
|---|---|
| `--repo` | `id:<id>` · `name:<name>` · `path:<path>` |
| `--worktree` | `active` · `current` · `id:<repo-id>::<path>` · `identity:<identity>` · `folder:<id>` · `name:<显示名>` · `branch:<分支>` · `issue:<编号>` · `path:<绝对路径>` |

orchestration 子命令另有 `new-child` / `new-top-level`(调用方不在 Orca 管理的工作区时用 `--worktree new-top-level --repo <id>`)。

多 Agent 并行时焦点随时被抢:每轮动作前先用选择器/现查句柄确认对象有效。

## 句柄现查现用(占位符不落盘)

- 终端句柄 `<h>`:先 `terminal list --worktree <sel>` 取真句柄,不从会话历史复用。
- 浏览器元素 `ref`(`@eN`):只信最近一次 `snapshot` 的输出;导航/点击后旧 ref 立即失效。
- repo/worktree id:`repo list --json` / `worktree list --json` 现查。

## 终端闭环:read → send → wait → read

```text
terminal list --worktree active
terminal read --terminal <h>                          # 增量:--cursor <c> --limit 1000
terminal send --terminal <h> --text "continue" --enter
terminal wait --terminal <h> --for tui-idle --timeout-ms 300000
```

- `wait --for tui-idle`(或 `exit`)等命令跑完再读,避免读到半截输出;`--enter` 相当于替你敲回车。
- serve 重启恢复的空壳 tab(`verdict: exited` / `ptyId: null`)可列不可写,可靠常驻终端见 SKILL.md「编排领域要点」。
- **等待任务结果的有界模板**（BRD-044 B4）：`--wait` 被 orca_exec 拒收——确需在轮内等待时用 SKILL.md「有界等待」节的模板（窗口 ≤96s + 心跳 + 到期退出报现状），勿自写无界轮询（run_shell_script 预算 120s，超时即被强杀）。

## 浏览器三步循环:snapshot → act → snapshot

```text
goto --url http://localhost:3000
snapshot
click --element @e3
fill --element @e1 --value "user@example.com"
wait --text "Welcome"
snapshot
```

- 导航或点击之后必须重新 `snapshot`——页面变了旧 ref 就失效,不能沿用。
- 取证与调试:`screenshot` · `full-screenshot` · `console --limit 50` · `network --limit 50` · `set device --name "iPhone 12"`。

## 模拟器与桌面

- 模拟器坐标是 **0..1 归一化**(`emulator tap 0.5 0.7` = 横向中点、纵向 70%),不是像素;硬件键 `emulator button home`,旋转 `emulator rotate landscape_left`。
- 桌面按「应用 + 元素索引」操作:`computer list-apps` → `computer click --app <bundle-id> --element-index <n>`;粘贴 `computer paste-text --app <bundle-id> --text "…"`。

## 收尾复核(删除放最后)

```text
file diff <path> --staged --worktree <sel>
file open-changed --mode both --worktree <sel>
worktree rm --worktree <sel> --force      # 不可逆:看过 diff、任务确认结束后才执行
```

## 端到端节奏示例(句柄以现场为准)

1. **看现场**:`status --json` → `repo list`
2. **开隔离 worktree 并派 Agent**:`worktree create --name fix-login --repo id:<id> --agent <id> --prompt "…"`(父子关系 `--parent-worktree active` / `--no-parent`;初始化 `--setup run|skip|inherit`;本机还支持 `--model`/`--effort`/`--base-branch`/`--linear-issue` 等)
3. **跑测试读结果**:`terminal create --worktree <sel> --title "tests" --command "npm test"` → `read` → `wait --for tui-idle`
4. **浏览器端到端验证**:`goto` → `snapshot` → `click` → `snapshot`
5. **收尾**:`file diff`/`open-changed` 看变更 → 确认无误后 `worktree rm --force`

## 五条铁律

1. 参数不确定就 `--help`,别猜。
2. 关键查询一律 `--json`,Agent 解析更稳。
3. 先读后写:`status`/`list`/`show`/`read`/`snapshot` 把现场读清楚,再 `create`/`send`/`click` 动手。
4. 长流程拆小循环:终端 `read→send→wait→read` 收口,浏览器 `snapshot→act→snapshot` 收口,每步可自查。
5. 并行任务各自绑定独立 worktree;删除不可逆,看过 diff 放在最后。

## 派发时使用 ease skill 开发（worker 侧已就绪）

沙箱 worker 的 claude 已安装 ease 插件（skills 实测可见）。派发 spec 直接点名流程即可：

- **小需求（<200 行）**：`使用 ease:quick-develop skill 完成 <需求>，遵循其 TDD 与两阶段审查纪律`
- **规范三阶段**：`按 ease:flow-1-analyze-brd → ease:flow-2-design → ease:flow-3-implement 依次执行 <需求>`（技术类需求换 flow-1-analyze-trd）
- **存量改造/逆向**：`ease:analyze-code`（提炼领域模型）；架构文档 `ease:arch-docs`
- **整链一键**：`ease:starter`（BRD→设计→实现三阶段自动编排，含断点续跑）

注意：
1. worker 在隔离 worktree——ease 产物（BRD/docs/specs）落在 worktree 内，合并时随分支一并带回 ✓
2. **澄清交互**：headless worker 无人值守——spec 明示「需澄清处按合理默认继续并在产出中标注假设」；重要决策点让 worker 用 `orchestration ask` 升级到协调者邮箱 → 宿主桥推企微 → 用户答复 → `reply --id` 转达（闭环既有通道）
3. 插件升级两侧独立（沙箱 ~/.minipibot/.claude/plugins 与用户 ~/.claude/plugins 各自更新），版本可能漂移——任务对 skill 版本敏感时在 spec 里钉版本要求

## 派发 spec 约定（BRD-044 C1/C2——同步/批量任务模板，环境类降级、决策类升级）

派发同步类/批量类任务（拉取/同步/批量改写仓库）时，spec 开头固定带两步（单点成文于此；SKILL.md「编排领域要点」有互链提示）：

1. **网络可达性预检（防网络半途死）**：先探测各 origin 可达——浅探测带超时上限（如 `git ls-remote <origin>` / 浅 fetch），不可达的直接标注 `unreachable` 并**跳过该 origin，不中途提问**；产出中汇总各 origin 的可达结论。**环境类不可达 = 降级标注跳过；只有重要决策点才经 `orchestration ask` 升级提问**（与「澄清交互」纪律并列——环境类与决策类拆开，网络半途死不再卡在提问态）。
2. **换行符噪音判别（防 CRLF 虚惊）**：同步/批量任务遇报大量差异的「脏」仓库，先做 `git diff --ignore-all-space --stat` 判别换行符噪音与真实冲突，再决定同步策略；判别结论进产出（正例固化：503 个文件 CRLF 虚惊用 `--ignore-all-space` 排除噪音）。

示例 spec 模板开头（可照抄）：
```text
【前置】先探测各 origin 可达（git ls-remote，每 origin 超时 ≤10s）；不可达的标注 unreachable 跳过、产出中汇总结论，不中途提问。
对报大量差异的仓库先 git diff --ignore-all-space --stat 区分换行符噪音与真实冲突，再定同步策略。
【任务】<正文…>
```

## 开发任务闭环(feature 分支 → 人审 → 合并推送)

minipibot 经 orca 跑开发任务的标准闭环。全程复用既有件,不造新轮:

1. **派发(隔离分支)**:`orca_exec` worker-start,`--worktree new-top-level --repo <id> --base-branch develop`;spec 约定:新建 `orca/<slug>` feature 分支、实现后自验证(build/test)、提交并在结束语输出结构化摘要(分支名/提交/改动文件/验证结果/遗留项)。
2. **完成回收**:桥推 worker_done 卡 → `worker-read --source transcript` 取摘要;`run-show`/`task-list` 核状态。
3. **审核引导(人审产出)**:向用户推「审核包」——分支、提交清单、diff 统计、worker 验证回执;叠加 minipibot 自身独立评审 `/review`(BRD-026,`--base develop` 对 feature 分支差异,证据分级报告)。给用户三选项:确认合并 / 需修改(worker 续跑或新 dispatch) / 放弃(删分支)。
4. **确认后分支处理**:用户确认 → 经 run_shell_script 提交合并收尾脚本(**审批卡即人工确认动作**,用户看到确切命令):
   `git checkout develop && git merge --no-ff orca/<slug> && npm run build && <定向测试> && git push origin develop && git branch -d orca/<slug>`
   守卫:build/测试不过不 push。Orca 侧回收:`orca_exec {"args":["worktree","rm","--worktree",<sel>]}`(变更类,同走审批)。
5. **回执**:push 结果 + 分支删除 + worktree 释放三项齐报,闭环。

纪律:git 变更(merge/push/删分支)一律经审批卡;feature 分支统一 `orca/` 前缀便于识别清理;放弃路径同样要清 worktree(分支可留待人工复核后删)。
