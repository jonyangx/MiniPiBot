import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { auditReviewReceipts } from "../../src/ops/review-audit.ts";

function fixture(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-revaudit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(path.join(dir, "tmp", "reviews"), { recursive: true });
	return dir;
}

test("评审回执体检：合规回执零缺陷；缺证据/缺行号/缺 Dropped/结论不一致逐条记账", (t) => {
	const dir = fixture(t);
	const good = `结论：ISSUES\n\n## 发现\n- 高｜src/a.ts:42 空指针：传 null 时崩溃；建议判空。证据：code-pointed\n- 中｜src/b.ts:7 并发写未加锁。证据：inferred\n\n## Dropped\n无遗漏\n\n评审结论：有 2 项发现（高 1 / 中 1 / 低 0）\n`;
	const bad = `## 发现\n- 高｜这里可能有问题\n- 中｜src/c.ts:9 某处\n\n评审结论：通过\n`;
	writeFileSync(path.join(dir, "tmp", "reviews", "r1.md"), good);
	writeFileSync(path.join(dir, "tmp", "reviews", "r2.md"), bad);
	const report = auditReviewReceipts(dir);
	assert.equal(report.total, 2);
	const good1 = report.receipts.find((r) => r.file === "r1.md")!;
	assert.deepEqual(good1.defects, [], "合规回执不得误报缺陷");
	assert.equal(good1.findings, 2);
	assert.equal(good1.verdict, "ISSUES");
	assert.equal(good1.missingEvidence, 0);
	const bad1 = report.receipts.find((r) => r.file === "r2.md")!;
	assert.ok(bad1.defects.some((d) => /缺首行三值结论/.test(d)));
	assert.ok(bad1.defects.some((d) => /缺证据等级标注/.test(d)));
	assert.ok(bad1.defects.some((d) => /缺 文件:行号/.test(d)));
	assert.ok(bad1.defects.some((d) => /缺 Dropped 清单/.test(d)));
	assert.ok(report.needsAttention.includes("r2.md"));
	assert.equal(report.compliant, 1);
});

test("评审回执体检：目录缺失返回空报告（只读、不抛错）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-revaudit-empty-"));
	const report = auditReviewReceipts(dir);
	rmSync(dir, { recursive: true, force: true });
	assert.equal(report.total, 0);
	assert.deepEqual(report.needsAttention, []);
});
