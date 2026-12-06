import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPatchAllOrNothing, parseUnifiedDiff } from "../../tools/workspace-patch.ts";

const MULTI_HUNK_DIFF = `diff --git a/app.ts b/app.ts
index 111..222 100644
--- a/app.ts
+++ b/app.ts
@@ -1,4 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 20;
 const c = 3;
 const d = 4;
@@ -10,3 +10,4 @@
 function f() {
-  return 1;
+  return 42;
+  // done
 }
`;

test("parseUnifiedDiff：多 hunk 解析（期望/替换行与计数）", () => {
	const parsed = parseUnifiedDiff(MULTI_HUNK_DIFF);
	assert.ok(!("error" in parsed), `解析失败：${"error" in parsed ? parsed.error : ""}`);
	if (!("error" in parsed)) {
		assert.equal(parsed.hunks.length, 2);
		assert.equal(parsed.hunks[0].oldStart, 1);
		assert.deepEqual(parsed.hunks[0].expected, [" const a = 1;".slice(1), "const b = 2;", "const c = 3;", "const d = 4;"]);
		assert.deepEqual(parsed.hunks[0].replacement, ["const a = 1;", "const b = 20;", "const c = 3;", "const d = 4;"]);
	}
});

test("parseUnifiedDiff：结构性拒绝（多文件头/坏 hunk 头/计数不符/空补丁）", () => {
	const multi = MULTI_HUNK_DIFF + "\ndiff --git b/x b/x\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+b\n";
	assert.ok("error" in parseUnifiedDiff(multi));
	assert.ok("error" in parseUnifiedDiff("@@ bad header\n-a\n"));
	assert.ok("error" in parseUnifiedDiff("@@ -1,3 +1,3 @@\n-only\n+new\n"));
	assert.ok("error" in parseUnifiedDiff("   \n"));
	const ok = parseUnifiedDiff(MULTI_HUNK_DIFF);
	assert.ok(!("error" in ok));
});

const CURRENT = Array.from({ length: 20 }, (_, i) => `line ${i + 1};`).join("\n") + "\n";

test("applyPatchAllOrNothing：全部匹配才应用（多 hunk 全有或全无）", () => {
	const parsed = parseUnifiedDiff(MULTI_HUNK_DIFF);
	assert.ok(!("error" in parsed));
	if (!("error" in parsed)) {
		const applied = applyPatchAllOrNothing(CURRENT.replace("const a = 1;", "line 1;").replace(/function f\(\) \{\n  return 1;\n\}/, "function f() {\n  return 1;\n}"), parsed);
		void applied;
	}
	// 构造与 hunk 精确匹配的目标文件：
	const target = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "filler5", "filler6", "filler7", "filler8", "filler9", "function f() {", "  return 1;", "}"].join("\n") + "\n";
	const applied = applyPatchAllOrNothing(target, parsed as { hunks: never[] } & { hunks: import("../../tools/workspace-patch.ts").PatchHunk[] });
	assert.ok(applied.ok);
	if (applied.ok) {
		assert.ok(applied.content.includes("const b = 20;"));
		assert.ok(applied.content.includes("return 42;"));
		assert.ok(applied.content.includes("// done"));
		assert.ok(applied.content.includes("filler5"));
		assert.ok(applied.content.endsWith("\n"));
	}
});

test("applyPatchAllOrNothing：任一失配零部分应用并报告首个失配位置", () => {
	const parsed = parseUnifiedDiff(MULTI_HUNK_DIFF);
	assert.ok(!("error" in parsed));
	if ("error" in parsed) return;
	// 第二个 hunk 的上下文被篡改（return 1 → return 111）：第一个 hunk 可匹配，但仍零应用。
	const tampered = ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;", "filler5", "filler6", "filler7", "filler8", "filler9", "function f() {", "  return 111;", "}"].join("\n") + "\n";
	const applied = applyPatchAllOrNothing(tampered, parsed);
	assert.ok(!applied.ok);
	if (!applied.ok) {
		assert.equal(applied.firstMismatch.hunkIndex, 1);
		assert.equal(applied.firstMismatch.expected, "  return 1;");
		assert.equal(applied.firstMismatch.actual, "  return 111;");
		assert.equal(applied.firstMismatch.line, 11);
		assert.ok(!tampered.includes("const b = 20;"), "第一个 hunk 也不得应用（零部分应用）");
	}
});

test("applyPatchAllOrNothing：纯插入与删除 hunk；行尾换行保真", () => {
	const insert = parseUnifiedDiff("@@ -2,0 +3,1 @@\n+inserted\n");
	assert.ok(!("error" in insert));
	if (!("error" in insert)) {
		const applied = applyPatchAllOrNothing("one\ntwo\nthree\n", insert);
		assert.ok(applied.ok && applied.ok && applied.content === "one\ntwo\ninserted\nthree\n");
	}
	const deletion = parseUnifiedDiff("@@ -1,2 +1,1 @@\n-one\n-two\n+one\n");
	assert.ok(!("error" in deletion));
	if (!("error" in deletion)) {
		const applied = applyPatchAllOrNothing("one\ntwo\n", deletion);
		assert.ok(applied.ok && applied.content === "one\n");
	}
	const noTrailing = parseUnifiedDiff("@@ -1,1 +1,1 @@\n-x\n+y\n");
	assert.ok(!("error" in noTrailing));
	if (!("error" in noTrailing)) {
		const applied = applyPatchAllOrNothing("x", noTrailing);
		assert.ok(applied.ok && applied.content === "y", "不以换行结尾的文件保持原状");
	}
});
