import { readableError } from "../infra/error-message.ts";
/**
 * BRD-016 R1/R8：统一输出通道——stdout/stderr 注入、--json 封套（{ok,data}/{ok:false,error}）、
 * 脱敏掩码（src/infra/redact.ts 单一来源）。`--json` 时 stdout 只输出可 JSON.parse 的载荷，
 * 诊断信息一律 stderr（R8.3 日志隔离）。
 */
import { maskObject, maskSecretsInText } from "../infra/redact.ts";
import type { CliFlags, CliIo } from "./framework.ts";

export class Out {
	private readonly io: CliIo;
	private readonly jsonMode: boolean;
	private readonly quiet: boolean;

	constructor(io: CliIo, flags: Pick<CliFlags, "json" | "quiet">) {
		this.io = io;
		this.jsonMode = flags.json;
		this.quiet = flags.quiet;
	}

	/** 普通信息（文本模式 stdout；--json 模式缓存为 data 载荷——json() 优先）。 */
	line(text: string): void {
		if (this.jsonMode) return;
		this.io.stdout.write(`${text}\n`);
	}

	/** 静默可省的提示（--quiet 抑制）。 */
	note(text: string): void {
		if (this.quiet || this.jsonMode) return;
		this.io.stdout.write(`${text}\n`);
	}

	/** 诊断/错误信息：恒 stderr（文本模式）；--json 模式由 error() 收口进载荷。 */
	diag(text: string): void {
		this.io.stderr.write(`${maskSecretsInText(text)}\n`);
	}

	/** 机器可读成功载荷：{ok:true, data}（自动脱敏；文本模式回退 human 渲染或 JSON.stringify）。 */
	json(data: unknown, human?: string): number {
		if (this.jsonMode) {
			this.io.stdout.write(`${JSON.stringify({ ok: true, data: maskObject(data) }, null, 2)}\n`);
			return 0;
		}
		this.io.stdout.write(`${human ?? JSON.stringify(data, null, 2)}\n`);
		return 0;
	}

	/** 机器可读错误载荷 + stderr 诊断；code 由调用方给（默认 1，参数错 2）。 */
	error(message: string, code = 1): number {
		message = readableError(message);
		if (this.jsonMode) {
			this.io.stdout.write(`${JSON.stringify({ ok: false, error: maskSecretsInText(message) }, null, 2)}\n`);
		} else {
			this.io.stderr.write(`${maskSecretsInText(message)}\n`);
		}
		return code;
	}
}

/** 简单列表对齐渲染（名字列左对齐）。 */
export function renderRows(rows: Array<[string, string]>, indent = "  "): string {
	const width = Math.max(0, ...rows.map(([k]) => k.length));
	return rows.map(([k, v]) => `${indent}${k.padEnd(width + 2)}${v}`).join("\n");
}
