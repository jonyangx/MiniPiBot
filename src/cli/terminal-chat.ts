/**
 * BRD-016 R2.3：自 cli.ts 拆出的终端对话 REPL（可独立单测——test/cli.test.ts 原断言不变）。
 */
import { createInterface } from "node:readline";
import { ICON } from "../chat/ui.ts";
import type { ProgressSink } from "../chat/progress.ts";
import type { ChatMeta } from "../chat/router.ts";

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
	/** 轮次进度提示（思考中 / 检索中…）；终端直接打印到输出流。 */
	private readonly onProgress?: ProgressSink;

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
					this.io.output.write(`${ICON.error} 出错了: ${(err as Error).message}\n`);
					prompt();
					return;
				}
			}
			// 忙时消息交给 router 缓冲队列：下一轮与其他排队消息合并提交，收到合并提示或完整答案。
			if (this.router.isBusy?.(this.chatKey)) {
				this.io.output.write(`\n${ICON.queue} 已排队，将在下一轮一并处理\n`);
			}
			let streamed = false;
			await this.router
				.handle(this.chatKey, text, { ...this.meta, onProgress: this.onProgress }, (delta) => {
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
					this.io.output.write(`${ICON.error} 出错了: ${(err as Error).message}\n`);
				});
		};
		return new Promise((resolve) => {
			rl.setPrompt("> ");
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
				// 等系统命令和会话轮完成，结束输入不会中断已经开始的更新。
				void Promise.allSettled(inFlight).then(() => {
					this.io.output.write("再见 👋\n");
					resolve();
				});
			});
		});
	}
}
