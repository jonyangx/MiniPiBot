/**
 * BRD-008 B（FR-1）：统一 diff 补丁的解析与应用（纯函数，可独立单测）。
 *
 * D4（GATE2 裁决）：精确上下文匹配、零模糊回退——任一 hunk 失配 → 零部分应用
 * 并报告首个失配位置（hunk 序号 + 目标文件行号 + 期望/实际行）。
 * 刻意不引入 Hermes 式 fuzzy offset 搜索：静默错位补丁在 Strict 档不可接受。
 *
 * 支持形态：单个 `diff --git` 的统一 diff（`@@ -a[,b] +c[,d] @@` hunk 头，
 * 空格/`-`/`+` 行，`\ No newline at end of file` 标记跳过）。
 */

export interface PatchHunk {
	/** 旧文件起始行（1-based；count=0 时为插入点之前一行号，git 约定）。 */
	oldStart: number;
	oldCount?: number;
	newStart: number;
	newCount?: number;
	/** 期望在目标文件中精确出现的行（上下文 + 删除行）。 */
	expected: string[];
	/** 替换后的行（上下文 + 新增行）。 */
	replacement: string[];
}

export type ParsedPatch = { hunks: PatchHunk[] } | { error: string };

function parseHunkHeader(line: string): { oldStart: number; oldCount?: number; newStart: number; newCount?: number } | undefined {
	const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
	if (!match) return undefined;
	const oldStart = match[1];
	const oldCount = match[2];
	const newStart = match[3];
	const newCount = match[4];
	return {
		oldStart: Number(oldStart),
		...(oldCount !== undefined ? { oldCount: Number(oldCount) } : {}),
		newStart: Number(newStart),
		...(newCount !== undefined ? { newCount: Number(newCount) } : {}),
	};
}

/** 解析统一 diff；结构性问题（多文件/坏 hunk 头/计数不符）返回 error。 */
export function parseUnifiedDiff(diffText: string): ParsedPatch {
	const text = diffText.replace(/\r\n/g, "\n");
	if (!text.trim()) return { error: "补丁为空。" };
	if ((text.match(/^diff --git /gm) ?? []).length > 1) return { error: "一次只能应用一个文件的补丁（diff 包含多个文件头）。" };
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const hunks: PatchHunk[] = [];
	let current: { header: ReturnType<typeof parseHunkHeader>; body: string[] } | undefined;
	let bodyLineNo = 0;
	for (const line of lines) {
		if (line.startsWith("@@")) {
			const header = parseHunkHeader(line);
			if (!header) return { error: `无法解析 hunk 头：${line.slice(0, 80)}` };
			if (current) {
				const built = buildHunk(current);
				if ("error" in built) return built;
				hunks.push(built.hunk);
			}
			current = { header, body: [] };
			bodyLineNo = 0;
			continue;
		}
		if (!current) continue; // hunk 之前的文件头行（diff/index/---/+++ 等）跳过
		if (line.startsWith("\\")) continue; // "\ No newline at end of file" 标记：按换行结尾语义处理
		if (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-")) {
			current.body.push(line);
			bodyLineNo += 1;
			continue;
		}
		return { error: `hunk 内出现无法识别的行（第 ${bodyLineNo + 1} 行）：${line.slice(0, 80)}` };
	}
	if (current) {
		const built = buildHunk(current);
		if ("error" in built) return built;
		hunks.push(built.hunk);
	}
	if (!hunks.length) return { error: "补丁不含任何 hunk。" };
	return { hunks };
}

function buildHunk(entry: { header: ReturnType<typeof parseHunkHeader>; body: string[] }): { hunk: PatchHunk } | { error: string } {
	const header = entry.header;
	if (!header) return { error: "hunk 缺少头。" };
	const expected: string[] = [];
	const replacement: string[] = [];
	for (const line of entry.body) {
		if (line.startsWith(" ")) { expected.push(line.slice(1)); replacement.push(line.slice(1)); }
		else if (line.startsWith("-")) expected.push(line.slice(1));
		else if (line.startsWith("+")) replacement.push(line.slice(1));
	}
	if (header.oldCount !== undefined && header.oldCount !== expected.length) {
		return { error: `hunk 头旧行数 ${header.oldCount} 与实际 ${expected.length} 不符。` };
	}
	if (header.newCount !== undefined && header.newCount !== replacement.length) {
		return { error: `hunk 头新行数 ${header.newCount} 与实际 ${replacement.length} 不符。` };
	}
	if (!header.oldCount && !expected.length) {
		// 纯插入 hunk：replacement 必须非空。
		if (!replacement.length) return { error: "空 hunk（无上下文、无变更）。" };
	}
	const hunk: PatchHunk = {
		oldStart: header.oldStart,
		...(header.oldCount !== undefined ? { oldCount: header.oldCount } : {}),
		newStart: header.newStart,
		...(header.newCount !== undefined ? { newCount: header.newCount } : {}),
		expected,
		replacement,
	};
	return { hunk };
}

export interface PatchMismatch {
	hunkIndex: number;
	/** 目标文件中首个失配的行（1-based）。 */
	line: number;
	expected: string;
	actual: string;
}

export type ApplyPatchResult =
	| { ok: true; content: string; appliedHunks: number }
	| { ok: false; firstMismatch: PatchMismatch };

/**
 * 全部 hunk 精确匹配才产出新内容（全有或全无；写盘由调用方在 ok 后执行）。
 * 每个 hunk 在「oldStart + 前序偏移」处精确匹配 expected 行——不做模糊偏移搜索（D4）。
 */
export function applyPatchAllOrNothing(current: string, patch: { hunks: PatchHunk[] }): ApplyPatchResult {
	const hadTrailingNewline = current.endsWith("\n");
	const lines = current.split("\n");
	if (hadTrailingNewline && lines.at(-1) === "") lines.pop();
	let offset = 0;
	for (const [index, hunk] of patch.hunks.entries()) {
		if (!hunk.expected.length) {
			// 纯插入：git 约定 oldStart = 插入位置之前的行数（@@ -N,0 +…）。
			const at = hunk.oldStart + offset;
			if (at < 0 || at > lines.length) {
				const actual = lines[Math.min(Math.max(at, 0), lines.length - 1)] ?? "";
				return { ok: false, firstMismatch: { hunkIndex: index, line: at + 1, expected: "<插入点在文件范围内>", actual } };
			}
			lines.splice(at, 0, ...hunk.replacement);
			offset += hunk.replacement.length;
			continue;
		}
		const pos = hunk.oldStart - 1 + offset;
		let mismatch: PatchMismatch | undefined;
		for (let i = 0; i < hunk.expected.length; i++) {
			const at = pos + i;
			const expectedLine = hunk.expected[i];
			// 不变量：i < hunk.expected.length ⇒ 元素必存在；undefined 为不可达防御分支（按比较终止）。
			if (expectedLine === undefined) break;
			const actualLine = at >= 0 && at < lines.length ? lines[at] : undefined;
			if (actualLine !== expectedLine) {
				mismatch = {
					hunkIndex: index,
					line: at + 1,
					expected: expectedLine,
					actual: actualLine === undefined ? "<文件在此处已结束>" : actualLine,
				};
				break;
			}
		}
		if (mismatch) return { ok: false, firstMismatch: mismatch };
		lines.splice(pos, hunk.expected.length, ...hunk.replacement);
		offset += hunk.replacement.length - hunk.expected.length;
	}
	// split/join 保真：原文件以换行结尾时 lines 已去尾部空串，此处补回；原本不以换行结尾则不加。
	return { ok: true, content: hadTrailingNewline ? `${lines.join("\n")}\n` : lines.join("\n"), appliedHunks: patch.hunks.length };
}
