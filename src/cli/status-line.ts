/**
 * BRD-019 R5：终端忙时状态行（Hermes status-bar 最小对照）。
 *
 * TTY 轮次等待期在当前行原位渲染：spinner 帧 + 最新进度提示 + 计时（如「检索资料中… 12s」）。
 * 非 TTY（管道 / --json / 测试流）整体自禁用——调用方退化为独立行打印，行为与历史一致（D4）。
 *
 * 行所有权：只在轮次等待期（readline prompt 未武装）占用行；stop() 幂等清行停帧，
 * 调用方在 finally 语义下收尾（含超时/abort/异常路径），timer 无泄漏。
 * 覆写方式用「回车 + 空格补位」而非 ANSI 清行——对 conhost/git-bash 等终端兼容面最大。
 */
import { ICON, SPINNER_FRAMES, STATE } from "../chat/ui.ts";

export class TurnStatusLine {
	private timer?: NodeJS.Timeout;
	private frame = 0;
	private hintText = "";
	private startedAt = 0;
	private drawn = false;
	private lastLen = 0;
	private readonly output: NodeJS.WritableStream;
	/** 非 TTY 为 false——调用方可据此判断「是否需要独立行回退」。 */
	readonly enabled: boolean;
	private readonly intervalMs: number;
	private readonly now: () => number;

	constructor(output: NodeJS.WritableStream, opts?: { intervalMs?: number; now?: () => number }) {
		this.output = output;
		this.enabled = (output as { isTTY?: boolean }).isTTY === true;
		this.intervalMs = opts?.intervalMs ?? 250;
		this.now = opts?.now ?? Date.now;
	}

	/** 开始一轮：记录起点并起帧推进；重复调用（上一轮未收尾）先复位再重开。 */
	start(): void {
		this.stop();
		if (!this.enabled) return;
		this.startedAt = this.now();
		this.hintText = "";
		this.frame = 0;
		this.timer = setInterval(() => this.tick(), this.intervalMs);
		this.timer.unref?.();
	}

	/** 更新提示文案并重绘（同一文案不重绘；非 TTY 空操作）。 */
	hint(text: string): void {
		if (!this.enabled || text === this.hintText) return;
		this.hintText = text.replaceAll("\n", " ");
		this.tick();
	}

	/** 工具收束标记（BRD-019 R5：状态族符号收束该工具段）：把提示行换成「标记 + 工具名」后重绘。 */
	toolEnd(toolName: string, isError: boolean): void {
		if (!this.enabled) return;
		this.hintText = `${isError ? STATE.failed : STATE.done} ${toolName}`.slice(0, 48);
		this.tick();
	}

	/** 单帧推进（timer 与测试共用）。 */
	tick(): void {
		if (!this.enabled || !this.timer) return;
		this.draw();
	}

	/** 收尾：清行、停帧（幂等；未开启时零操作）。 */
	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		if (this.enabled && this.drawn) {
			// 回车 + 空格补位覆盖残行，光标回到行首交还答案/提示输出。
			this.output.write(`\r${" ".repeat(this.lastLen)}\r`);
			this.drawn = false;
		}
		this.lastLen = 0;
		this.hintText = "";
	}

	private draw(): void {
		const elapsed = Math.max(0, Math.round((this.now() - this.startedAt) / 1000));
		const elapsedLabel = elapsed >= 60
			? `${Math.floor(elapsed / 60)}m${String(elapsed % 60).padStart(2, "0")}s`
			: `${elapsed}s`;
		const body = `${SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length]} ${this.hintText} ${ICON.timer} ${elapsedLabel}`;
		// 超宽截断（按码点），留一个字符余量防换行抖动。
		const columns = (this.output as { columns?: number }).columns;
		const width = typeof columns === "number" && columns > 4 ? columns - 1 : 120;
		const chars = Array.from(body);
		const line = chars.length > width ? chars.slice(0, width).join("") : body;
		const lineLen = Array.from(line).length;
		const pad = Math.max(0, this.lastLen - lineLen);
		this.output.write(`\r${line}${" ".repeat(pad)}`);
		this.lastLen = lineLen;
		this.drawn = true;
		this.frame++;
	}
}
