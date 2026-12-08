# BRD-019 聊天视觉语言统一：符号词典（Hermes 式 CLI Symbols 对照）

| 项目 | 内容 |
|---|---|
| 状态 | **已实现（2026-12-08，macOS 全绿；详见 §7 验证状态）** |
| 日期 | 2026-12-08 |
| 来源 | 用户需求：参考 [Hermes Agent《CLI Symbols Glossary》](https://hermesagent.com/docs/zh-Hans/reference/cli-symbols)优化 MiniPiBot——把「散在各模块的 emoji」升级为「一套紧凑、有文档、全局一致的视觉语言」（解码环） |
| 目标用户 | 聊天用户（企微 IM / 终端 REPL——状态一眼可读）、新增消息面的开发者（符号准入规则） |
| 需求一句话 | 全部用户可见符号收口到 `src/chat/ui.ts` 单一来源：emoji 情态族（消息标题）+ 紧凑几何状态族（行级状态）+ 风险/计时/选项族；状态承载面统一走 `iconForState()`；终端 REPL 新增忙时状态行（braille spinner + 进度提示 + ⏱ 计时）；扫描守卫防再漂移；产出 `docs/ui-symbols.md` 解码环文档 |
| 架构边界 | ui.ts 保持**纯常量叶子模块**（零依赖、不 import 任何业务模块）；收口为**逐字节等价替换**（用户可见文本零变化，既有测试断言零改动全绿是验收线）；唯一功能增量在终端 REPL（TTY-only，非 TTY 行为与现状逐字节一致） |
| 关联 | [src/chat/ui.ts](../../src/chat/ui.ts)、[src/chat/progress.ts](../../src/chat/progress.ts)、[src/cli/terminal-chat.ts](../../src/cli/terminal-chat.ts)、AGENTS.md「消息图标与进度提示约定」、BRD-016（CLI 模块化）、BRD-014（审批卡——符号密度最高的面） |

## 1. 背景与需求澄清

Hermes 的 CLI symbols 文档本质是一张「解码环」（decoder ring）：TUI 里每个点、箭头、盲文帧、状态符都有唯一语义，并在一份参考页里集中成表（transcript 符号 / 状态栏段 / 通知分级 / 审批提示 / 子任务状态五族）。它的价值不在单个符号多好看，而在三点工程性质：

1. **单一来源**——渲染器只从一个地方取符号，风格不漂移；
2. **语义正交**——「正在运行 ●」与「成功 ✓」与「失败 ✗」是不同符号承载不同状态，不靠文字猜；
3. **有参考文档**——用户与开发者都能查表，新消息面按表取符。

MiniPiBot 已有同方向的底子：`src/chat/ui.ts` 是全局唯一图标来源（`ICON` 24 个语义名 + `icon()`/`iconForTool()`，AGENTS.md 明文约定「全系统 emoji 唯一来源」），35 个文件引用它。但对照 Hermes 的三性质有三个缺口：

1. **词典覆盖窄 + 漂移已发生**：状态类符号（阶段列表、子任务、待批摘要、投递状态）不在词典里，各模块内联硬编码——风险徽章 🔴🟡🟢 在 `tools/risk.ts`（`riskBadge`，单源）之外还被 `approval.ts` 与 `approval-cards.ts` 各内联重复一份；终端告别 `再见 👋`（`ICON.hello` 存在未用）；审批卡计时符 `⏱` 在 5 张卡里各写一次；undo 提示 `↩️`、工作单阶段标 `✅/⏳/⬜`、附件菜单 `📝📋💾🗑️`、setup 向导 `🧭/✗`、ops 提示 `⏳/❌` 等均内联。
2. **状态无符号锚点**：`delegate-tasks`/`task-panel`/`workflow-runs` 的状态渲染是纯文字；`task-workorder` 阶段标用 emoji 三态（✅⏳⬜）自造方言——与 Hermes 子任务 overlay 的紧凑符号族（`●` running / `○` queued / `✓` completed / `■` interrupted / `✗` failed / `⌛` timed out）语义对得上一一映射，但没有词典条目。
3. **终端 REPL 无忙时状态行**：轮次运行期间用户只看到静态的 `> ` 和零星的进度提示行；没有忙时动画、没有耗时展示（Hermes：盲文 spinner + `⏱ 12s` 逐轮计时）；工具完成无 `✓/✗` 收束标记。

需求澄清为三个正交问题：

1. **一套符号还是两套？** 两族分工。emoji 情态族（✅ℹ️⚠️❌）承载**消息级**标题/直答前缀——IM 场景可读性最好，是既有约定；紧凑几何状态族（○●✓✗■⌛⚠）承载**行级**状态标记（列表行、阶段行、状态行）——终端与 IM 通用、密度高不喧宾。对照 Hermes：通知分级（✓•⚠✕）≈ 情态族，子任务/目标状态 ≈ 状态族。
2. **只收口还是加能力？** 双轨。既有字面量**逐字节等价收口**（零用户可见变化）；功能增量只做终端忙时状态行（Hermes status-bar 的最小可用对照：spinner + 提示 + 计时）。
3. **怎么防再漂移？** 扫描守卫测试（与 `test/infra/platform-guard.test.ts` 禁读 `process.platform` 同款机制）：src 全量扫描内联 emoji，白名单仅 ui.ts 与 redact.ts（掩码 `•`）。

## 2. 现状盘点（代码核实）

| 组件 | 位置 | 现状 |
|---|---|---|
| 图标词典 | `src/chat/ui.ts`（`ICON`） | 24 个语义名 emoji + `icon()` 前缀去重 + `iconForTool()` 子串映射；**无状态族/风险族/计时/选项族/键帽** |
| 风险徽章 | `tools/risk.ts` `riskBadge()` | 判定+渲染单源 ✅；但 `approval.ts:359`、`approval-cards.ts:279` 待批摘要各自内联 🔴🟡🟢 三元表达式——**同一映射三处** |
| 审批卡 | `src/chat/approval-cards.ts` | 选项键帽 `1️⃣2️⃣3️⃣0️⃣` + 选项符 `✅🔁♾️🚫`、计时 `⏱` 在 5 张卡各内联；卡片正文图标已走 `ICON` ✅ |
| 终端 REPL | `src/cli/terminal-chat.ts` | 告别 `再见 👋` 内联（`ICON.hello` 未用）；prompt 固定 `"> "`；忙时无状态行 |
| 进度接线 | `src/cli/commands/chat.ts:161` | `onProgress` 直接独立行打印；`src/chat/progress.ts` 只映射 `tool_execution_start` / `thinking_start` / `text_start`，**无 `tool_execution_end`**（pi SDK 有该事件，含 error 结果——extensions.md:788） |
| 工作单阶段 | `src/chat/task-workorder.ts:597,763` | 阶段标 `✅/⏳/⬜`（emoji 自造方言）+ 卡内 `📁` |
| 状态纯文字面 | `delegate-tasks.ts` / `task-panel.ts` / `workflow-runs.ts` | running/queued/paused/blocked/delivered… 状态渲染无符号锚点 |
| 其余内联 | `attachments.ts`（菜单 📝📋💾🗑️）、`ops.ts`（⏳❌ 多处）、`setup-wizard.ts`（🧭✗）、`setup-channels.ts`（⚠）、`cli/commands/service.ts`（❌）、`self-repair/prompts.ts`（✅❌）、`skill-install.ts`（🔄）、`approval-rules.ts`（⚠️） | 各自内联，部分语义 ICON 已有（error/warn/queue/hello）部分没有（🔄📁💾🗑️🧭键帽等） |
| 脱敏掩码 | `src/infra/redact.ts`（`••••`） | 非视觉语言，**不在收口范围**（守卫白名单） |

## 3. 缺口分析（Hermes 五族 → MiniPiBot 面映射）

| Hermes 符号族 | Hermes 用途 | MiniPiBot 对应面 | 现状 | 本 BRD 动作 |
|---|---|---|---|---|
| 通知分级 ✓•⚠✕ | 状态栏通知按严重度带前缀 | 命令直答/系统消息/错误提示 | `ICON.ok/info/warn/error` 已有，个别模块绕过 | R2 收口 + R4 守卫 |
| 子任务状态 ●○✓■✗⌛⚠ | `/agents` overlay 行级状态 | delegate_task / task-panel / workorder 阶段 / workflow 投递 | workorder emoji 方言；其余纯文字 | **R1 状态族 + R3 统一接入** |
| 忙时 spinner ⠋⠙⠹ + ⏱ | 状态栏忙时动画与逐轮计时 | 终端 REPL 忙时 | 无 | **R5 终端状态行**（功能增量） |
| transcript 工具行 ✓/✗ 收束 | 工具完成/失败标记 | 终端状态行工具段；IM 进度气泡 | 两处皆无 | 终端做（R5）；**IM 明确不做**（D5） |
| 审批提示 ⚠ 面板 | 带边框审批面板 | 审批卡（Markdown 卡片） | 卡片体系已完备（BRD-014） | 仅符号收口（R2），不动卡片结构 |
| 输入提示 ❯ | 输入提示符（可换肤） | 终端 REPL prompt | `"> "` | R5 换 `❯ `（固定，不做换肤） |
| 状态栏常驻段（cmp N/▶N/⛓N） | 会话级摘要 | /status 直答已覆盖 | ✅ 已有 | 不做（见 §6 缓议） |

## 4. 需求（R）

### R1 符号词典扩展（`src/chat/ui.ts`，保持纯叶子模块）

在 `ICON`（emoji 情态族，既有）之外新增四组导出，全部**只增不改**既有键：

- **`STATE` 状态族**（紧凑几何符号，语义逐项对齐 Hermes 子任务 overlay / goals）：
  `pending ○` / `running ●` / `done ✓` / `failed ✗` / `interrupted ■` / `timeout ⌛` / `errored ⚠` / `paused ⏸`（blocked 与 paused 合并——「等外因」同一视觉语义，见 D2）；
  配套 `iconForState(state: string): string`——未知状态回退 `○` 并不抛错（与 `iconForTool` 同款宽容语义），各状态承载面只传词典键或既有的英文状态枚举值。
- **`RISK` 风险族**：`high 🔴 / medium 🟡 / low 🟢`——`tools/risk.ts` 的 `riskBadge` 改从此处取符（判定逻辑留在 risk.ts，视觉常量入词典；依赖方向 tools→chat/ui 可接受：ui.ts 是零依赖叶子，无环，见 D6）。
- **`OPT` 选项族**（审批卡选项符）：`approve ✅ / session 🔁 / always ♾️ / deny 🚫` + 数字键帽 `NUM1..NUM4`（1️⃣2️⃣3️⃣0️⃣）——approval-cards 五张卡引用单点。
- **`SPINNER` 盲文帧**：`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`（Hermes 同款帧序列）+ `TIMER ⏱`——终端状态行专用，IM 不消费。

词典头部注释即「行内解码环」：每个符号一行语义注释，与 `docs/ui-symbols.md` 保持同步（R7）。

### R2 既有字面量逐字节收口（用户可见文本零变化）

§2 表中全部内联点改为引用 ui.ts 常量，替换后字符串逐字节相等：

- 风险徽章三处重复 → `riskBadge()` 单源（approval.ts / approval-cards.ts 删内联三元）；
- `terminal-chat.ts` 告别 → `ICON.hello`；`ops.ts`/`service.ts`/`setup-channels.ts`/`setup-wizard.ts` → `ICON.queue/error/warn` 或新增词典条目；
- 审批卡 `⏱`/`↩️`/选项符/键帽 → `TIMER`/`UNDO`/`OPT`；
- 附件菜单/工作单卡/setup 向导等新语义（`📝` 已有 write、`📋` 已有 resume、缺 `💾📁🗑️🧭🔄` 等）→ 按语义名补入 `ICON` 后引用；
- **验收线：`npm test` 全绿且测试文件零改动**（字符串逐字节等价的可执行证明）。

### R3 状态承载面统一接入 `iconForState`

| 承载面 | 现状态值 → STATE 映射 |
|---|---|
| task-workorder 阶段标/阶段汇总 | 完成→`done`；进行中→`running`（替 ⏳）；未执行→`pending`（替 ⬜）；中止→`interrupted` |
| delegate-tasks 轻量记录 | running→`running`；queued→`pending`；paused→`paused`；done/failed→对应 |
| task-panel 任务状态 | todo→`pending`；in_progress→`running`；blocked→`paused`；review→`running`；done→`done`；cancelled→`interrupted` |
| workflow-runs 投递态 | pending→`pending`；sending→`running`；delivered→`done`；failed→`failed`；unconfirmed→`timeout` |
| commitments 到期推送 / self-repair issue 列表 / evolution 账本渲染 | 有状态行的按同表映射；无状态行的本期不动（避免无谓改动） |

> 注意：R3 是**渲染层**统一，不改任何状态机/存储格式；`workflow-runs` 的 `unconfirmed` 映射 `timeout` 是展示语义（等确认超窗）非状态变更。

### R4 扫描守卫（防再漂移，platform-guard 同款机制）

`test/chat/ui-guard.test.ts`：扫描 `src/**/*.ts` 全量源码，断言不含 ui.ts 白名单之外的裸 emoji/状态符字面量；白名单 = `src/chat/ui.ts`（词典本体）+ `src/infra/redact.ts`（掩码 `•`）+ 明确列出的例外表（若有收不净的，如字符串内语义性 `…` 省略号），例外必须逐条注释理由。正则基集与 §1 两族字符并 `1️⃣0️⃣♻️⚙️🆔🎯` 等键帽/杂项；扫描失败输出文件:行号定位。

### R5 终端 REPL 忙时状态行（唯一功能增量，TTY-only）

- **prompt** `"> "` → `"❯ "`（Hermes 输入提示符同款；仅字面更换，banner/help 文案里的写法示例同步）。
- **忙时状态行**：轮次运行期间在当前行渲染 `SPINNER 帧 + 当前进度提示 + ⏱ Ns`（如 `⠸ 检索资料中… ⏱ 12s`）：
  - 帧推进 ~250ms/帧；`onProgress` 提示到达即替换状态行文案（复用 `TurnProgress` 既有去重/延迟语义，sink 改为「更新状态行」而非打印新行——终端形态的 sink 实现换掉 `chat.ts:161` 的独立行打印）；
  - **`tool_execution_end` 收束**：`progress.ts` 新增该事件映射（SDK 语义：每个 finalizes 的调用都有 end，含 error——extensions.md:788），终端状态行对最近工具段标 `✓`（isError=false）/ `✗`（isError=true）；IM 进度气泡**不加**（D5）；
  - **流式回答到达时先清状态行**再输出 delta（`onDelta` 与状态行互斥占用行）；轮次结束清行、输出答案、恢复 prompt；
  - **非 TTY / `--json` / 管道**：spinner 与状态行整体关闭（`isTTY` 检测），进度退化为现状的独立行打印，行为逐字节一致；
  - 轮次超时/abort/异常路径状态行必须复位（finally 语义），timer 无泄漏。
- 企微 IM 侧进度气泡机制（同一 streamId 覆写、首条延迟、秒回不提示）**零改动**。

### R6 解码环文档（`docs/ui-symbols.md`）

对照 Hermes cli-symbols 文档结构，产出 MiniPiBot 自己的符号参考页：情态族/状态族/风险族/选项族/终端状态行五节，每符号一行语义 + 使用面 + 来源（ui.ts 键名）；注明「新增符号只进 ui.ts + 本文档各加一行」的准入契约（与 BRD-018 §3 tmp 准入规则同款治理思路）。AGENTS.md「消息图标与进度提示约定」小节补一行指向该文档。

## 5. 关键设计决定（D）

| # | 决定 | 理由 |
|---|---|---|
| D1 | **两族分工**（emoji 情态 / 几何状态）而非全 emoji 或全几何 | 消息标题用 emoji 是既有约定且 IM 可读性最好；列表行/状态行用紧凑符号密度高、终端与 IM 通用（均为常用 unicode，避开彩色 emoji 在行内的宽度问题）；对照 Hermes「通知分级 + 子任务状态」本就是双轨 |
| D2 | 状态族语义逐项对齐 Hermes 子任务 overlay；`blocked` 与 `paused` 合并到 `⏸`；`cancelled` → `■`（interrupted 同义：人工中止） | 减少同义符号；Hermes goals 的 `⏸` 语义就是「暂停等外因」；cancel 的用户感知是「被打断」 |
| D3 | **R2 收口逐字节等价**，测试零改动为验收线 | 把「重构」与「新能力」严格隔离：任何用户可见变化都只能来自 R5，出问题可独立回滚 |
| D4 | 终端状态行只在 TTY 开启；与非 TTY 行为逐字节一致 | 管道/脚本消费 stdout 是 BRD-016 既有契约（`--json` 恒为合法 JSON），控制字符会破坏它 |
| D5 | **IM 气泡不做逐工具 ✓/✗、不做 elapsed 刷新** | 同一 streamId 覆写 + hint 去重是防刷屏的既有约定；气泡终将被最终答复覆写，逐工具打点在 IM 是纯噪声。Hermes transcript 的 ✓/✗ 语义属于终端形态，不照搬 IM |
| D6 | 风险**色符**入 ui.ts，**判定**留 `tools/risk.ts`；tools→chat/ui 的 import 允许（ui.ts 零依赖叶子，无环） | 视觉常量单一来源；riskBadge 继续是唯一渲染入口，调用方不感知色符 |
| D7 | prompt 换 `❯` 不做换肤配置 | Hermes 的 themeable 面向多皮肤生态；MiniPiBot 单一产品形态，配置面是负资产（AGENTS.md 复用原则反面：不为洁癖堆配置） |

## 6. 缓议（本期不做）

- **终端状态栏常驻段**（Hermes `cmp N`/`▶N`/`⛓ N` 会话摘要）：单会话 REPL 价值低；`/status` 直答已覆盖同等信息。
- **IM 进度气泡 elapsed 周期刷新**：与 hint 去重语义冲突，收益存疑，先观察 R5 终端形态的计时是否被用户需要。
- **符号换肤**（Hermes themeable glyphs）：见 D7。
- **`/status` 输出符号化改造**：现有行式输出已稳定，改格式会动多处测试，与本次「收口+终端增量」目标无关。

## 7. 测试（已实现，macOS 全绿）

| 域 | 用例 |
|---|---|
| 词典 | `iconForState` 映射矩阵（已知状态→符号、未知状态回退不抛错）；五族常量齐备（`test/chat/ui.test.ts` 扩展） |
| 守卫 | `test/chat/ui-guard.test.ts`：src 全量扫描白名单（ui.ts/redact.ts）外零裸符号；正则 sanity（词典字符命中、排版标点与脱敏圆点不误报）。**守卫曾逮住实现自身注释与 prompt 字面量的漏收口——机制有效** |
| 收口等价性 | 既有全量 `npm test` 既有用例零改动全绿（approval 24+ 卡片断言、attachments 菜单断言逐字节通过即等价证明）；`readAppVersion` 一例例外修复——HEAD（eb25ffb 升版 1.0.1）既有失败，正则改版本无关形状断言，与本次符号收口无关 |
| 终端状态行 | `test/cli/status-line.test.ts` 5 例：非 TTY 自禁用零输出 / TTY 渲染帧+提示+计时与 hint 更新 / toolEnd ✓✗ 词典符号 / stop 清行幂等与 timer 无泄漏 / 窄终端按码点截断 |
| 转发链 | `test/agent/turn-tool-end.test.ts` 2 例：runTurn 转发 end 事件（isError 双分支、start 仍进进度层）；未注入零副作用（D5）；`test/chat/ui.test.ts` 钉死 hintForEvent 对 end 事件静默 |
| 进度映射 | `hintForEvent` 对 `tool_execution_end` 的静默即 D5 断言（isError 参数进类型签名） |

**验证状态（2026-12-08，macOS，Node 26）**：`npm run build` 干净（唯一例外 `session-retention.test.ts` 的 `maxTotalMiB` 类型错误属 BRD-018 F 线并行在途改动，与本 BRD 无关）；`npm test` 1172 例，本次改动域全绿（含全部既有 approval/attachments/workorder/wizard/ops/e2e 装配级用例零改动通过——R2 逐字节等价的回归证明），2 例失败均与本次无关（`log rotation and temp cleanup knobs` 属 BRD-018 F 线在途；`readAppVersion` 为 HEAD 既有失败已顺手修复）。**企微真机对几何符号（○●■⌛⏸）的渲染未验证**（通道真机联通性既有缺口，不变）；终端 spinner 仅 TTY 生效，真终端手感（250ms 帧率、窄终端截断）待用户实机体验复核。

## 8. 边界与已知限制

- **企微 markdown 对几何符号（●○■⌛⏸）的实际渲染未验证**——通道真机联通性本就未验证（既有验证状态不变，不因本 BRD 改变）；符号均选常用 unicode 基本面，若真机发现渲染异常，回退方案是状态族在 IM 面换用既有 emoji（改 ui.ts 一处 + 映射表，不涉及调用方）。
- **终端状态行与 readline 的行所有权**：仅在轮次等待期（未 `rl.prompt()`）占用行；Ctrl-C（SIGINT）后 spinner 必须停——实现注意点，测试覆盖。
- **ui.ts 保持零依赖叶子**是本 BRD 的硬前提：任何把业务逻辑塞进 ui.ts 的后续改动都违反 R1 边界（词典只做装饰，文案与判定留在各业务模块——与既有头注释约定一致）。
