import { ICON, iconForTool } from "./ui.ts";

/**
 * 轮次进度提示（thinking / searching / reading …）——
 * 把 SDK 会话事件翻译成一句人话，让用户在等待期知道 bot 在干什么。
 *
 * 提示只作「状态播报」，不承载结果：最终答复仍由 turn 的正常返回路径给出。
 */

/** 进度提示回调：宿主注入（企微推流式消息 / 终端打印 / 无提示则不传）。 */
export type ProgressSink = (hint: string) => void;

/** 工具名 → 进行中的提示文案。 */
export function toolHint(toolName: string): string {
	switch (iconForTool(toolName)) {
		case "shell": return `${ICON.shell} 执行命令中…`;
		case "memory": return `${ICON.memory} 读写记忆中…`;
		case "agent": return `${ICON.agent} 委派子 Agent 中…`;
		case "link": return `${ICON.link} 调用远程 Agent 中…`;
		case "search": return `${ICON.search} 检索资料中…`;
		case "write": return `${ICON.write} 写入中…`;
		default: return `${ICON.tool} 调用工具中…`;
	}
}

/** 事件 → 提示文案；无对应提示返回 undefined（不播报）。tool_execution_end 刻意不播报（BRD-019 D5：IM 气泡不做逐工具打点）。 */
export function hintForEvent(event: {
	type?: string;
	toolName?: string;
	isError?: boolean;
	assistantMessageEvent?: { type?: string };
}): string | undefined {
	if (event.type === "tool_execution_start") return toolHint(event.toolName ?? "");
	if (event.type === "message_update") {
		const t = event.assistantMessageEvent?.type;
		if (t === "thinking_start") return `${ICON.deepThinking} 深入思考中…`;
		if (t === "text_start") return `${ICON.write} 正在组织回答…`;
	}
	return undefined;
}

/**
 * 提示去重器：同一提示不重复播报（避免工具事件抖动刷屏）。
 * 无 sink 时全部为空操作——调用方不必判断是否配置了通道。
 *
 * 首条提示默认延迟一会儿再发（DEFAULT_DELAY_MS）：秒回的轮次干脆不提示，
 * 慢轮次才播报；等待期间若出现更具体的状态（工具调用），立即替换首条提示。
 */
export class TurnProgress {
	private last = "";
	private delivered = false;
	private timer?: NodeJS.Timeout;
	private readonly sink?: ProgressSink;
	private readonly delayMs: number;

	constructor(sink?: ProgressSink, opts?: { delayMs?: number }) {
		this.sink = sink;
		this.delayMs = opts?.delayMs ?? 0;
	}

	/** 播报一条提示（与上一条相同则忽略）。 */
	hint(text: string): void {
		if (!this.sink || text === this.last) return;
		this.last = text;
		if (this.timer) {
			// 首条提示还在等待：取消等待，用更具体的新提示立即播报。
			clearTimeout(this.timer);
			this.timer = undefined;
			this.sink(text);
			return;
		}
		if (!this.delivered) {
			this.delivered = true;
			if (this.delayMs <= 0) {
				this.sink(text);
				return;
			}
			this.timer = setTimeout(() => {
				this.timer = undefined;
				this.sink?.(text);
			}, this.delayMs);
			return;
		}
		this.sink(text);
	}

	/** 轮次结束：丢弃未发出的延迟提示（避免答复之后才冒出提示）。 */
	dispose(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	/** 按事件推导并播报；无提示的事件静默忽略。 */
	fromEvent(event: Parameters<typeof hintForEvent>[0]): void {
		const hint = hintForEvent(event);
		if (hint) this.hint(hint);
	}
}
