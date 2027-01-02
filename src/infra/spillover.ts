/**
 * BRD-006 R4：工具结果溢出落盘（Hermes spillover 同构）。
 *
 * 超过阈值的工具输出不再整块截断丢弃：原文写 `<stateDir>/tmp/spillover/<tool>-<UTC戳>-<hash8>.txt`
 * （0600、原子写），上下文里留一个桩——首尾各 2KB 预览 + 完整路径 + 「用 read 分页读取」提示。
 * 落盘文件纳入既有 tmp-cleanup（默认 3 天过期）；阈值内行为完全不变（无谓不写 SD）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { log } from "./logger.ts";

/** 默认阈值（BRD-006 D4 裁定：对齐 Hermes 100K 字符）。 */
export const DEFAULT_RESULT_MAX_CHARS = 100_000;
/** 桩内首/尾预览各保留的字符数。 */
const PREVIEW_CHARS = 2_000;

export interface SpilloverResult {
	/** 桩文本（替代原截断文本进入上下文）。 */
	stub: string;
	/** 落盘文件绝对路径（未落盘 = undefined）。 */
	file?: string;
}

/**
 * 溢出落盘：输出超阈值时写文件并返回桩；否则返回 undefined（调用方维持内联原文）。
 * 写盘失败不阻塞工具结果（回退纯截断桩，只记日志）。
 * previewChars/hint：桩形态定制（BRD-009 R3 审批回执用紧凑桩——note 有 1500 字符上限，
 * 2KB×2 预览的默认桩会被截掉路径之后的主体；chat 会话无 read 工具，提示语也不同）。
 */
export function spillResult(opts: { stateDir: string; tool: string; output: string; maxChars?: number; previewChars?: number; hint?: string }): SpilloverResult | undefined {
	const maxChars = opts.maxChars ?? DEFAULT_RESULT_MAX_CHARS;
	const previewChars = opts.previewChars ?? PREVIEW_CHARS;
	const hint = opts.hint ?? "用 read 工具按该路径分页读取";
	const output = opts.output;
	if (output.length <= maxChars) return undefined;
	const file = spilloverFile(opts.stateDir, opts.tool, output);
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		fs.writeFileSync(file, output, { mode: 0o600 });
	} catch (err) {
		log.warn("[spillover] 落盘失败，回退纯截断:", (err as Error).message);
		return { stub: `${output.slice(0, PREVIEW_CHARS)}\n…(truncated, ${output.length} chars total; spillover persist failed)` };
	}
	log.info("[spillover] persisted", { tool: opts.tool, chars: output.length, file });
	return { stub: [
		`<persisted-output>`,
		`完整输出已保存到：${file}`,
		`（共 ${output.length} 字符 / ${countLines(output)} 行，超内联上限 ${maxChars}；${hint}——文件不会重算，内容与原始输出逐字节一致。）`,
		``,
		`—— 首部预览 ——`,
		output.slice(0, previewChars),
		``,
		`—— 尾部预览 ——`,
		output.slice(-previewChars),
		`</persisted-output>`,
	].join("\n"), file };
}

/**
 * 行数（与 `split("\n").length` 同口径：无换行 = 1 行，结尾换行多算 1）。
 * 溢出路径上输出动辄 100K+ 字符，split 只为取长度会实例化上万个字符串；
 * 这里对不可变原串 indexOf 递进扫描，不分配中间数组。
 */
export function countLines(text: string): number {
	let lines = 1;
	let idx = text.indexOf("\n");
	while (idx !== -1) {
		lines += 1;
		idx = text.indexOf("\n", idx + 1);
	}
	return lines;
}

/** 确定性落盘路径：<stateDir>/tmp/spillover/<tool>-<UTC戳>-<hash8>.txt。 */
function spilloverFile(stateDir: string, tool: string, output: string): string {
	const stamp = new Date().toISOString().replaceAll(/[-:]/g, "").replaceAll(".", "");
	const hash = createHash("sha256").update(output).digest("hex").slice(0, 8);
	const safeTool = tool.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 24) || "tool";
	return path.join(stateDir, "tmp", "spillover", `${safeTool}-${stamp}-${hash}.txt`);
}
