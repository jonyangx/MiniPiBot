import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

/**
 * BRD-019 R4：视觉语言守卫（platform-guard 同款扫描机制）。
 * src/ 全量源码禁止 ui.ts 词典之外的裸符号字面量——新增符号只进词典（R1 准入契约）。
 * 白名单：词典本体 + redact.ts（脱敏掩码，非视觉语言）。
 * 字符类 = 词典五族并集（emoji 面 / 杂项符号 / 技术符号 / 几何形状 / 盲文 / 键帽 VS16），
 * 刻意排除排版标点（— → ≥ · …）与数学符号，避免误报行文。
 */
const SYMBOL_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{25A0}-\u{25FF}\u{2800}-\u{28FF}\u{21A9}\u{21AA}\u{FE0F}]/u;
const ALLOWLIST_FILES = new Set([
	path.join("src", "chat", "ui.ts"),
	path.join("src", "infra", "redact.ts"),
]);

function scanSrc(): string[] {
	const root = path.resolve(import.meta.dirname ?? ".", "..", "..", "src");
	const findings: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.name.endsWith(".ts")) continue;
			if (ALLOWLIST_FILES.has(path.relative(path.resolve(root, ".."), full))) continue;
			const lines = fs.readFileSync(full, "utf8").split("\n");
			lines.forEach((line, i) => {
				const m = line.match(SYMBOL_RE);
				if (m) findings.push(`${path.relative(root, full)}:${i + 1}: ${m[0]} — ${line.trim().slice(0, 60)}`);
			});
		}
	};
	walk(root);
	return findings;
}

test("ui-guard: src 全量源码无词典外裸符号字面量", () => {
	const findings = scanSrc();
	assert.deepEqual(findings, [], `发现词典外符号（收口到 src/chat/ui.ts 词典后引用）:\n${findings.join("\n")}`);
});

test("ui-guard: 守卫正则能定位人为注入的坏例（sanity）", () => {
	assert.match("const x = \"✅ 完成\";".match(SYMBOL_RE)![0], /✅/);
	assert.equal(SYMBOL_RE.test("普通 — 行文 · 无符号 ✓"), true, "词典字符类内符号命中");
	assert.equal(SYMBOL_RE.test("行文 — 箭头 → 省略号 … 中点 · 大于等于 ≥"), false, "排版标点不误报");
	assert.equal(SYMBOL_RE.test("mask •••• sk-1"), false, "脱敏圆点不误报");
});
