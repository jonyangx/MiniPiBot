/**
 * 消息图标（emoji）与符号词典—— 全局唯一来源（BRD-019 解码环）。
 *
 * 系统消息、命令直答、进度提示都从这里取符号，避免各模块各写一套导致风格漂移。
 * 只做「装饰」，不含业务逻辑：业务文案仍在各自模块，符号只提供可读性锚点。
 *
 * 词典分五族（对照 docs/ui-symbols.md，新增符号两处各加一行）：
 * - ICON    情态族（emoji）：消息级标题/直答前缀，IM 可读性优先；
 * - STATE   状态族（紧凑几何符号）：行级状态标记（列表行/阶段行/状态行），终端与 IM 通用；
 * - RISK    风险族：审批风险分级色点（判定在 tools/risk.ts，色符在此）；
 * - NUM/OPT 选项族：审批卡与附件菜单的选项键帽与选项符；
 * - SPINNER 终端忙时帧（BRD-019 R5）：仅终端状态行消费，IM 不用。
 */

/** 情态族：语义名 → emoji。新增图标只在此处加一行。 */
export const ICON = {
	thinking: "🤔", // 思考中
	deepThinking: "💭", // 深入思考
	search: "🔍", // 检索 / 阅读
	write: "📝", // 组织回答 / 写文件
	shell: "💻", // 执行命令
	memory: "🧠", // 记忆读写
	agent: "🤖", // 委派子 Agent
	link: "🔗", // 调用远程 Agent
	tool: "🔧", // 通用工具
	model: "🧩", // 模型相关
	status: "📊", // 状态查询
	chat: "💬", // 会话
	job: "🗓️", // 定时任务
	queue: "⏳", // 排队 / 稍候
	note: "📎", // 附带说明
	resume: "📋", // 审批续跑 / 宿主事件唤醒（BRD-009）
	warn: "⚠️", // 提醒
	error: "❌", // 失败
	ok: "✅", // 成功
	info: "ℹ️", // 提示
	hello: "👋", // 欢迎
	deny: "🚫", // 拒绝 / 无权限
	stop: "🛑", // 停止任务
	alert: "⚡", // 待人裁决 / 阻塞提醒（/tasks 顶部、/inbox 阻塞区）
	// —— BRD-019 R2 收口新增（语义此前散落内联）——
	retry: "🔄", // 重试 / 重新加载（会话生效等）
	folder: "📁", // 目录 / 路径范围
	save: "💾", // 保存
	trash: "🗑️", // 删除 / 丢弃
	compass: "🧭", // 配置向导
	undo: "↩️", // 撤销（审批 /undo 窗口）
	id: "🆔", // 审批 ID 标识
	target: "🎯", // 任务目标
	steps: "📋", // 步骤清单
	gear: "⚙️", // 受管操作
	timer: "⏱", // 计时 / 限期
	question: "❓", // 提问 / 问答入口
	location: "📍", // 位置 / 安装路径
	source: "📄", // 来源 / 文档
	identity: "🪪", // 身份 / 元信息
	list: "🧾", // 清单 / 明细
	image: "🎨", // 图片编辑 / 换背景
	// —— BRD-037 Orca 编排桥新增 ——
	notify: "🔔", // 通用通知（Orca 邮箱事件等）
	mailbox: "📬", // 邮箱 / 多条消息聚合
	// —— BRD-051 R4 动态检查点工作单新增 ——
	checkpoint: "🔁", // 人工检查点（完成后暂停等确认）
} as const;

export type IconName = keyof typeof ICON;

/** 状态族：状态语义 → 紧凑几何符号（语义逐项对齐 Hermes 子任务 overlay / goals）。 */
export const STATE = {
	pending: "○", // 待执行 / 排队中
	running: "●", // 执行中
	done: "✓", // 已完成
	failed: "✗", // 失败
	interrupted: "■", // 中止（人工取消 / 被打断）
	timeout: "⌛", // 超时 / 等确认超窗
	errored: "⚠", // 异常（可恢复告警）
	paused: "⏸", // 暂停 / 阻塞（等外因）
} as const;

export type StateName = keyof typeof STATE;

/**
 * 英文状态枚举值 → 状态族符号（宽容语义：未知状态回退 pending，不抛错——
 * 与 iconForTool 同款约定，状态渲染不该成为故障源）。
 */
export function iconForState(state: string): string {
	const s = state.toLowerCase();
	if (["running", "in_progress", "active", "review", "sending", "claimed"].includes(s)) return STATE.running;
	if (["done", "completed", "delivered", "ok", "success"].includes(s)) return STATE.done;
	if (["failed", "error"].includes(s)) return STATE.failed;
	if (["interrupted", "cancelled", "canceled", "stopped"].includes(s)) return STATE.interrupted;
	if (["timeout", "timed_out", "timedout", "unconfirmed", "expired"].includes(s)) return STATE.timeout;
	if (["paused", "blocked"].includes(s)) return STATE.paused;
	return STATE.pending;
}

/** 风险族：风险分级 → 色点（判定逻辑在 tools/risk.ts 的 riskBadge，此处只供色符）。 */
export const RISK = {
	high: "🔴",
	medium: "🟡",
	low: "🟢",
} as const;

/** 选项键帽：数字 → 键帽 emoji（审批卡 / 附件菜单选项编号）。 */
export const NUM = {
	"0": "0️⃣",
	"1": "1️⃣",
	"2": "2️⃣",
	"3": "3️⃣",
	"4": "4️⃣",
	"5": "5️⃣",
} as const;

/** 选项符：审批卡操作 → emoji。 */
export const OPT = {
	approve: "✅", // 仅本次执行
	session: "🔁", // 本会话放行
	always: "♾️", // 永久放行
	deny: "🚫", // 取消
} as const;

/** 终端忙时帧（braille，Hermes 同款帧序列；仅终端状态行消费，IM 不用）。 */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

/** 终端输入提示符（Hermes 输入提示同款；BRD-019 R5，固定不换肤——D7）。 */
export const TERMINAL_PROMPT = "❯ ";

/** 给文本加图标前缀；已是图标开头则不重复加。 */
export function icon(text: string, name: IconName): string {
	const prefix = `${ICON[name]} `;
	return text.startsWith(prefix) ? text : `${prefix}${text}`;
}

/**
 * 工具名 → 图标语义名。匹配用子串（工具名可能带前缀/后缀），
 * 未知工具归入通用 tool，不抛错——提示文案不该成为故障源。
 */
export function iconForTool(toolName: string): IconName {
	const n = toolName.toLowerCase();
	if (n.includes("memory")) return "memory";
	if (n.includes("claude")) return "agent";
	if (n.includes("a2a")) return "link";
	if (n.includes("bash") || n.includes("shell") || n.includes("command")) return "shell";
	if (n.includes("read") || n.includes("grep") || n.includes("glob") || n.includes("search")) return "search";
	if (n.includes("write") || n.includes("edit")) return "write";
	return "tool";
}

/**
 * BRD-039 R2：紧凑英文通道徽章（单源生成，全链路统一区分本地 `/code` 与 Orca 编排）。
 * - 本地：`[local:pi]` / `[local:claude]` / `[local:claude:spec]` / `[local:agy]` / `[local:codex]`
 * - Orca：`[orca]` / `[orca:ctx_1234]`
 */
export function channelTag(channel: string, detail?: string): string {
	const clean = (s: string) => s.replace(/[\r\n\]\x00-\x1f]+/g, "").trim();
	const c = clean(channel).toLowerCase();
	if (c === "orca" || c.startsWith("orca:")) {
		const rawId = detail ? clean(detail) : c.startsWith("orca:") ? c.slice("orca:".length) : "";
		return rawId ? `[orca:${rawId.slice(0, 12)}]` : "[orca]";
	}
	if (c === "ease" || c.startsWith("ease:")) {
		const rawId = detail ? clean(detail) : c.startsWith("ease:") ? c.slice("ease:".length) : "";
		return rawId ? `[ease:${rawId.slice(0, 12)}]` : "[ease]";
	}
	const normalized = (c.startsWith("local:") ? c.slice("local:".length) : c) || "local";
	const d = detail ? clean(detail) : "";
	return d ? `[local:${normalized}:${d}]` : `[local:${normalized}]`;
}
