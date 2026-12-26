/**
 * 行级 LCS 差异原语（BRD-050 R3 自 skill-evolution 抽出共用——skill 草稿 diff 与
 * 脚本修订增量 diff 消费同一实现，防两份 LCS 漂移）。纯展示用途，不影响执行语义。
 */

const DIFF_LIMIT = 400;
const DIFF_OUTPUT_LIMIT = 60;

/** 展示用行级差异（LCS，输入超限截断）：变更两侧保留最多 2 行上下文，超出 DIFF_OUTPUT_LIMIT 截断。 */
export function computeLineDiff(before: string, after: string): string[] {
	if (before === after) return [];
	const a = before.split("\n");
	const b = after.split("\n");
	const clipped = a.length > DIFF_LIMIT || b.length > DIFF_LIMIT;
	const rows = Math.min(a.length, DIFF_LIMIT);
	const cols = Math.min(b.length, DIFF_LIMIT);
	// LCS 表按行存储；差分仅用于展示，不影响执行语义。
	const table = new Uint32Array((rows + 1) * (cols + 1));
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			// 不变量：三个索引均由 rows/cols 界内循环变量推出，恒落在 (rows+1)*(cols+1) 表内；
			// ?? 0 与零初始化 LCS 表的空格语义一致（不可达兜底）。
			const below = table[(i + 1) * (cols + 1) + j] ?? 0;
			const right = table[i * (cols + 1) + j + 1] ?? 0;
			const diag = table[(i + 1) * (cols + 1) + j + 1] ?? 0;
			table[i * (cols + 1) + j] = a[i] === b[j] ? diag + 1 : Math.max(below, right);
		}
	}
	const ops: string[] = [];
	let i = 0;
	let j = 0;
	while (i < rows && j < cols) {
		if (a[i] === b[j]) { ops.push(`  ${a[i]}`); i++; j++; }
		// 同上：两索引恒在表内；?? 0 仅为类型面兜底（不可达分支）。
		else if ((table[(i + 1) * (cols + 1) + j] ?? 0) >= (table[i * (cols + 1) + j + 1] ?? 0)) { ops.push(`- ${a[i]}`); i++; }
		else { ops.push(`+ ${b[j]}`); j++; }
	}
	while (i < rows) { ops.push(`- ${a[i]!}`); i++; }
	while (j < cols) { ops.push(`+ ${b[j]!}`); j++; }
	const out: string[] = [];
	let context: string[] = [];
	for (const op of ops) {
		if (op.startsWith("  ")) { context.push(op); if (context.length > 2) context.shift(); continue; }
		if (context.length && out.length) out.push("  …");
		out.push(...context);
		context = [];
		out.push(op);
		if (out.length >= DIFF_OUTPUT_LIMIT) return [...out.slice(0, DIFF_OUTPUT_LIMIT), "…（差异展示截断）"];
	}
	if (clipped) out.push("…（超长草稿，差异仅覆盖前 400 行）");
	return out;
}

export interface LineChangeStats {
	removed: number;
	added: number;
	/** 不变行数（占比分母）。 */
	unchanged: number;
	/** 仅变更行的紧凑 -/+ 序列（无上下文；脚本 ≤16KB 有界）。 */
	ops: string[];
}

/** 变更统计（脚本修订增量 diff 用）：原始 -/+ 行与计数，无上下文无截断。 */
export function lineChangeStats(before: string, after: string): LineChangeStats {
	const a = before.split("\n");
	const b = after.split("\n");
	const rows = Math.min(a.length, DIFF_LIMIT);
	const cols = Math.min(b.length, DIFF_LIMIT);
	const table = new Uint32Array((rows + 1) * (cols + 1));
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			const below = table[(i + 1) * (cols + 1) + j] ?? 0;
			const right = table[i * (cols + 1) + j + 1] ?? 0;
			const diag = table[(i + 1) * (cols + 1) + j + 1] ?? 0;
			table[i * (cols + 1) + j] = a[i] === b[j] ? diag + 1 : Math.max(below, right);
		}
	}
	const ops: string[] = [];
	let removed = 0;
	let added = 0;
	let unchanged = 0;
	let i = 0;
	let j = 0;
	while (i < rows && j < cols) {
		if (a[i] === b[j]) { unchanged++; i++; j++; }
		else if ((table[(i + 1) * (cols + 1) + j] ?? 0) >= (table[i * (cols + 1) + j + 1] ?? 0)) { ops.push(`- ${a[i]}`); removed++; i++; }
		else { ops.push(`+ ${b[j]}`); added++; j++; }
	}
	while (i < rows) { ops.push(`- ${a[i]!}`); removed++; i++; }
	while (j < cols) { ops.push(`+ ${b[j]!}`); added++; j++; }
	return { removed, added, unchanged, ops };
}
