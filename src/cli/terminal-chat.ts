import { readableError } from "../infra/error-message.ts";
/**
 * BRD-016 R2.3：自 cli.ts 拆出的终端对话 REPL（可独立单测——test/cli.test.ts 原断言不变）。
 * BRD-019 R5：TTY 忙时状态行（braille spinner + 进度提示 + 计时）；prompt 取 ui.ts 词典。
 */
import { createInterface } from "node:readline";
import { ICON, TERMINAL_PROMPT } from "../chat/ui.ts";
import type { ProgressSink } from "../chat/progress.ts";
import type { ChatMeta } from "../chat/router.ts";
import { TurnStatusLine } from "./status-line.ts";

/** 终端对话 REPL（router 可注入，便于测试）。 */
export interface RouterLike {
	handle(key: string, text: string, meta: ChatMeta, onDelta?: (delta: string) => void): Promise<string>;
	/** 该会话是否有在途轮；忙时消息进 router 缓冲队列，下一轮合并提交。 */
	isBusy?(key: string): boolean;
}
export interface ChatIo {
	input: NodeJS.ReadableStream;
	output: NodeJS.WritableStream;
}

export class TerminalChat {
	private readonly router: RouterLike;
	private readonly chatKey: string;
	private readonly meta: ChatMeta;
	private readonly io: ChatIo;
	/** 系统 slash 命令门禁（/update、/restart）：命中返回回复文案（宿主直答），null 穿透给 router。 */
	private readonly gate?: (text: string) => Promise<string | null>;
	/** 轮次进度提示回调（非 TTY 独立行打印 / TTY 封行后转交）；TTY 忙时状态行优先消费。 */
	private readonly onProgress?: ProgressSink;
	/** BRD-019 R5：忙时状态行（非 TTY 自禁用，零行为变化）。 */
	private readonly statusLine: TurnStatusLine;

	constructor(deps: {
		router: RouterLike;
		chatKey: string;
		meta: ChatMeta;
		io?: ChatIo;
		gate?: (text: string) => Promise<string | null>;
		onProgress?: ProgressSink;
	}) {
		this.router = deps.router;
		this.chatKey = deps.chatKey;
		this.meta = deps.meta;
		this.io = deps.io ?? { input: process.stdin, output: process.stdout };
		this.gate = deps.gate;
		this.onProgress = deps.onProgress;
		this.statusLine = new TurnStatusLine(this.io.output);
	}

	run(banner?: string): Promise<void> {
		const rl = createInterface({ input: this.io.input, output: this.io.output as never });
		if (banner) this.io.output.write(`${banner}\n`);
		const inFlight = new Set<Promise<void>>();
		let closed = false;
		const prompt = () => { if (!closed) rl.prompt(); };
		const processLine = async (line: string): Promise<void> => {
			const text = line.trim();
			if (!text) {
				prompt();
				return;
			}
			if (["/exit", "/quit", "/q"].includes(text.toLowerCase())) {
				rl.close();
				return;
			}
			// 系统 slash 命令门禁：命中即宿主直答，不进 LLM 路由。
			if (this.gate) {
				try {
					const gated = await this.gate(text);
					if (gated !== null) {
						this.io.output.write(`${gated}\n`);
						prompt();
						return;
					}
				} catch (err) {
					this.io.output.write(`${ICON.error} 出错了: ${readableError(err)}\n`);
					prompt();
					return;
				}
			}
			// 忙时消息交给 router 缓冲队列：下一轮与其他排队消息合并提交，收到合并提示或完整答案。
			if (this.router.isBusy?.(this.chatKey)) {
				this.io.output.write(`\n${ICON.queue} 已排队，将在下一轮一并处理\n`);
			}
			let streamed = false;
			// BRD-019 R5：TTY 忙时状态行接管进度提示；首个流式增量到达即封行（后续提示回退独立行）。
			const sealed = { value: false };
			const sink: ProgressSink = (hint) => {
				if (this.statusLine.enabled && !sealed.value) {
					this.statusLine.hint(hint);
					return;
				}
				if (this.onProgress) this.onProgress(hint);
				else if (this.statusLine.enabled) this.io.output.write(`\n${hint}\n`);
			};
			this.statusLine.start();
			try {
				await this.router
					.handle(this.chatKey, text, { ...this.meta, onProgress: sink, onToolEnd: (name, isErr) => { if (!sealed.value) this.statusLine.toolEnd(name, isErr); } }, (delta) => {
						if (!sealed.value) {
							sealed.value = true;
							this.statusLine.stop();
						}
						streamed = true;
						this.io.output.write(delta);
					})
					.then((answer) => {
						if (streamed) {
							this.io.output.write("\n");
						} else {
							this.io.output.write(answer ? `${answer}\n` : "");
						}
					})
					.catch((err: unknown) => {
						this.io.output.write(`${ICON.error} 出错了: ${readableError(err)}\n`);
					});
			} finally {
				this.statusLine.stop();
			}
		};
		return new Promise((resolve) => {
			rl.setPrompt(TERMINAL_PROMPT);
			prompt();
			rl.on("line", (line: string) => {
				if (closed) return;
				const pending = processLine(line);
				inFlight.add(pending);
				const forget = () => inFlight.delete(pending);
				void pending.then(forget, forget);
			});
			rl.on("SIGINT", () => rl.close());
			rl.on("close", () => {
				closed = true;
				this.statusLine.stop();
				// 等系统命令和会话轮完成，结束输入不会中断已经开始的更新。
				void Promise.allSettled(inFlight).then(() => {
					this.io.output.write(`再见 ${ICON.hello}\n`);
					resolve();
				});
			});
		});
	}
}
