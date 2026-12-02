/**
 * 消息图标（emoji）—— 全局唯一来源。
 *
 * 系统消息、命令直答、进度提示都从这里取图标，避免各模块各写一套导致风格漂移。
 * 只做「装饰」，不含业务逻辑：业务文案仍在各自模块，图标只提供可读性锚点。
 */

/** 语义名 → 图标。新增图标只在此处加一行。 */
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
} as const;

export type IconName = keyof typeof ICON;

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
