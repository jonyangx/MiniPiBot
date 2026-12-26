# MiniPiBot 符号词典（解码环）

> BRD-019。MiniPiBot 全部用户可见符号的参考页——对照 [Hermes Agent《CLI Symbols Glossary》](https://hermesagent.com/docs/zh-Hans/reference/cli-symbols)的治理思路：单一来源、语义正交、有表可查。
>
> **单一来源：`src/chat/ui.ts`**。新增符号只在该词典加一行 + 本文档对应表格加一行（准入契约，扫描守卫 `test/chat/ui-guard.test.ts` 钉死：src/ 内不允许词典之外的裸符号字面量）。

## 情态族（ICON，emoji）

消息级标题、命令直答、系统通知的前缀锚点。IM（企微 markdown）与终端通用。

| 符号 | 语义 | 典型使用面 |
|---|---|---|
| 🤔 | 思考中 | 进度提示 |
| 💭 | 深入思考 | 进度提示（thinking 阶段） |
| 🔍 | 检索 / 阅读 | 进度提示（read/grep 类工具） |
| 📝 | 组织回答 / 写文件 | 进度提示、附件菜单 |
| 💻 | 执行命令 | 进度提示、审批卡命令行 |
| 🧠 | 记忆读写 | 进度提示（memory_* 工具） |
| 🤖 | 委派子 Agent | 进度提示（claude_code 等） |
| 🔗 | 调用远程 Agent | 进度提示（a2a_call） |
| 🔧 | 通用工具 | 进度提示兜底 |
| 🧩 | 模型相关 | /model 等 |
| 📊 | 状态查询 | /status |
| 💬 | 会话 | 会话相关直答 |
| 🗓️ | 定时任务 | job 相关 |
| ⏳ | 排队 / 稍候 | 忙时排队提示、/update 互斥提示 |
| 📎 | 附带说明 | 影响预览、附件接收、规则建议 |
| 📋 | 审批续跑 / 步骤清单 | 宿主事件唤醒（BRD-009）、计划卡步骤、工作单卡 |
| ⚠️ | 提醒（warn） | 审批卡标记原因、超时提醒 |
| ❌ | 失败（error） | 错误提示 |
| ✅ | 成功（ok） | 命令直答、完成回执 |
| ℹ️ | 提示（info） | 中性信息 |
| 👋 | 欢迎 | 问候直答、终端告别 |
| 🚫 | 拒绝 / 无权限 | 权限文案、取消选项 |
| 🛑 | 停止 | /stop 回执 |
| ⚡ | 待人裁决 / 阻塞提醒（alert） | /tasks 顶部阻塞提示、/inbox 阻塞区 |
| 🔄 | 重试 / 重新加载 | /update 安装等待、skill 会话生效 |
| 📁 | 目录 / 路径范围 | 挂载卡、计划卡路径、工作单目标 |
| 💾 | 保存 | 附件菜单保存项 |
| 🗑️ | 删除 / 丢弃 | 附件菜单取消项 |
| 🧭 | 配置向导 | setup wizard 横幅 |
| ↩️ | 撤销 | /undo 撤销窗口提示 |
| 🆔 | 审批 ID | 审批卡 ID 行 |
| 🎯 | 任务目标 | 计划卡目标 |
| ⚙️ | 受管操作 | 受管审批卡 |
| ⏱ | 计时 / 限期 | 审批卡 TTL、终端状态行 |
| ❓ | 提问 | 附件菜单问答项 |
| 📍 | 位置 | skill 安装报告 |
| 📄 | 来源 / 文档 | skill 安装报告 |
| 🪪 | 身份 | skill 安装报告 |
| 🧾 | 清单 / 明细 | skill 安装文件列表 |
| 🎨 | 图片编辑 / 换背景 | 图片附件菜单编辑入口 |
| 🔔 | 通用通知 | Orca 编排桥邮箱事件 |
| 📬 | 邮箱 / 多条聚合 | Orca 编排桥多条消息推送头 |

## 状态族（STATE，紧凑几何符号）

行级状态标记：阶段行、任务列表、投递状态。终端与 IM 列行通用；**不做消息级标题**（那是情态族的职责）。语义逐项对齐 Hermes 子任务 overlay / goals 生命周期。

| 符号 | 语义键 | 覆盖的英文状态值（`iconForState` 别名表） |
|---|---|---|
| ○ | pending | pending / queued / todo / waiting |
| ● | running | running / in_progress / active / review / sending / claimed |
| ✓ | done | done / completed / delivered / ok / success |
| ✗ | failed | failed / error |
| ■ | interrupted | interrupted / cancelled / stopped（人工中止） |
| ⌛ | timeout | timeout / unconfirmed / expired（等确认超窗） |
| ⚠ | errored | 异常告警（如配置缺项提示） |
| ⏸ | paused | paused / blocked（等外因，Hermes goals 同语义） |

接入面（BRD-019 R3）：任务工作单阶段标/汇总、delegate 子任务、task-panel、workflow 投递态、`/update` 步骤行。未知状态回退 `○` 不抛错。

## 风险族（RISK）

审批风险分级色点；**判定逻辑在 `tools/risk.ts`（`riskBadge`），此处只供色符**（D6）。

| 符号 | 级别 |
|---|---|
| 🔴 | 高风险（不可逆优先标注） |
| 🟡 | 中风险 |
| 🟢 | 低风险 |

## 选项族（NUM / OPT）

审批卡与附件菜单的选项键帽与操作符。

| 符号 | 语义 | | 符号 | 语义 |
|---|---|---|---|---|
| 1️⃣ | 选项 1（批准） | | ✅ | 仅本次执行 |
| 2️⃣ | 选项 2（会话） | | 🔁 | 本会话放行 |
| 3️⃣ | 选项 3（永久） | | ♾️ | 永久放行 |
| 4️⃣ | 选项 4 | | 🚫 | 取消 / 拒绝 |
| 5️⃣ | 选项 5（图片编辑/换背景） | | | |
| 0️⃣ | 选项 0（取消） | | | |

## 终端专用（SPINNER_FRAMES / TERMINAL_PROMPT）

仅终端 REPL 消费；IM 不用（D5/D4）。

| 符号 | 语义 |
|---|---|
| `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏` | 忙时状态行 braille 帧（Hermes 同款帧序列），250ms/帧 |
| `❯ ` | 终端输入提示符（固定，不做换肤——D7） |
| 状态行格式 | `帧 + 最新进度提示 + ⏱ 耗时`，原位刷新；首个流式增量到达即清行封笔；`tool_execution_end` 以 `✓/✗ 工具名` 收束（isError 分支） |

## 准入契约（对新增消息面的开发者）

1. 新符号先入 `src/chat/ui.ts` 对应族（一行：键名 + 符号 + 语义注释），再在本文档对应表格加一行。
2. 情态族（emoji）只做消息级标题/直答前缀；行级状态一律走 `iconForState()`——不新增 emoji 状态方言。
3. 风险色点不由调用方内联，走 `riskBadge()` 或 `RISK` 常量。
4. `src/` 任何文件出现词典之外的裸符号字面量，`test/chat/ui-guard.test.ts` 会指名 文件:行号 拦下。
5. 词典保持**零依赖叶子模块**：ui.ts 不 import 任何业务模块（只做装饰，文案与判定留在各业务模块）。

## 已知边界

- 企微 markdown 对几何符号（○●■⌛⏸）的真机渲染未验证（通道真机联通性本就未验证）；若发现渲染异常，回退方案是状态族换用 emoji——改 `STATE` 常量与 `iconForState` 一处即可，调用方零改动。
- 终端状态行仅 TTY 启用；管道 / `--json` / 测试流整体自禁用，非 TTY 行为与历史逐字节一致（BRD-016 管道契约不破）。
