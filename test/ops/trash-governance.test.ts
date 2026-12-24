import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { enforceTrashCapacity, sweepExpired, trashDelete, type TrashCtx } from "../../src/infra/trash.ts";
import { fakeConfig } from "../helpers.ts";

/**
 * TC-D002-0008/0009 治理双接口（BR-012/BR-013）+ T009 tmp-cleanup 串行挂接。
 * D1-D9：时钟全部注入（capturedAt 经 trashDelete now 注入；损坏条目经 utimesSync 定桩
 * mtime）；夹具经真实原语（trashDelete）构造，不手写 manifest（避免夹具漂移）。
 */

const DAY_MS = 86_400_000;

function makeGovFixture(): {
	base: string; ws: string; stateDir: string; ctxOn: TrashCtx; ctxOff: TrashCtx; ctxZero: TrashCtx; restore(): void;
} {
	const base = mkdtempSync(path.join(homedir(), "mpb-trash-gov-"));
	const ws = path.join(base, "ws");
	const stateDir = path.join(base, "state");
	mkdirSync(ws, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	const cfg = { maxTotalMiB: 0, roots: [] };
	return {
		base, ws, stateDir,
		ctxOn: { stateDir, config: { enabled: true, retentionDays: 7, ...cfg } },
		ctxOff: { stateDir, config: { enabled: false, retentionDays: 7, ...cfg } },
		ctxZero: { stateDir, config: { enabled: true, retentionDays: 0, ...cfg } },
		restore: () => rmSync(base, { recursive: true, force: true }),
	};
}

function makeEntry(f: ReturnType<typeof makeGovFixture>, name: string, content: string, capturedAt: number): string {
	writeFileSync(path.join(f.ws, name), content);
	const { entryId } = trashDelete(path.join(f.ws, name), { subject: "gov-test", origin: "approval" }, f.ctxOn, { now: () => capturedAt });
	return entryId;
}

function entryPath(f: ReturnType<typeof makeGovFixture>, entryId: string): string {
	return path.join(f.stateDir, "tmp", "trash", entryId);
}

test("sweepExpired：retentionDays=0 或 disabled → no-op（BR-012/BR-005，条目原样）", async (t) => {
	const f = makeGovFixture();
	t.after(f.restore);
	const base = 1_766_600_000_000;
	const e1 = makeEntry(f, "a.txt", "aaa", base - 30 * DAY_MS); // 远超期
	// Act
	const off = await sweepExpired(f.ctxOff, base);
	const zero = await sweepExpired(f.ctxZero, base);
	// Assert
	assert.deepEqual(off, { removed: 0, bytes: 0 }, "disabled 应 no-op");
	assert.deepEqual(zero, { removed: 0, bytes: 0 }, "retentionDays=0 应 no-op");
	assert.equal(fs.existsSync(entryPath(f, e1)), true, "no-op 时条目原样");
});

test("sweepExpired：过期整条删除；恰等于截止（capturedAt+7d==now）即过期；未到期保留；幂等（BR-012）", async (t) => {
	const f = makeGovFixture();
	t.after(f.restore);
	const base = 1_766_600_000_000;
	const expired = makeEntry(f, "old.txt", "x", base - 8 * DAY_MS);
	const boundary = makeEntry(f, "edge.txt", "y", base - 7 * DAY_MS); // 恰等于截止
	const fresh = makeEntry(f, "new.txt", "z", base - 6 * DAY_MS);
	// Act
	const r = await sweepExpired(f.ctxOn, base);
	// Assert
	assert.equal(r.removed, 2, "过期（含恰等于截止）条目应整条删除");
	assert.equal(fs.existsSync(entryPath(f, expired)), false, "超期条目删除");
	assert.equal(fs.existsSync(entryPath(f, boundary)), false, "恰等于截止应判过期（<= 语义）");
	assert.equal(fs.existsSync(entryPath(f, fresh)), true, "未到期条目保留");
	assert.equal(r.bytes, 2, "bytes 为删除条目字节合计（x=1, y=1）");
	// 幂等：二次清扫无动作
	const again = await sweepExpired(f.ctxOn, base);
	assert.deepEqual(again, { removed: 0, bytes: 0 }, "sweep 幂等（mtime/capturedAt 判定）");
});

test("sweepExpired：损坏条目按 mtime 届满垃圾清理（capturedAt 不可读时 mtime 判），新鲜损坏保留", async (t) => {
	const f = makeGovFixture();
	t.after(f.restore);
	const base = 1_766_600_000_000;
	// 损坏条目：无 manifest + 老 mtime
	const corruptOld = path.join(f.stateDir, "tmp", "trash", "t-brokenold-00000000");
	mkdirSync(path.join(corruptOld, "payload"), { recursive: true });
	utimesSync(corruptOld, (base - 30 * DAY_MS) / 1000, (base - 30 * DAY_MS) / 1000);
	// 损坏条目：坏 JSON + 新鲜 mtime
	const corruptFresh = path.join(f.stateDir, "tmp", "trash", "t-brokennew-00000000");
	mkdirSync(path.join(corruptFresh, "payload"), { recursive: true });
	fs.writeFileSync(path.join(corruptFresh, "manifest.json"), "{broken");
	utimesSync(corruptFresh, base / 1000, base / 1000);
	// Act
	const r = await sweepExpired(f.ctxOn, base);
	// Assert
	assert.equal(fs.existsSync(corruptOld), false, "老损坏条目按垃圾清理");
	assert.equal(fs.existsSync(corruptFresh), true, "新鲜损坏条目保留（下轮届满收敛）");
	assert.equal(r.removed >= 1, true, "清理计数含损坏条目");
});

test("enforceTrashCapacity：capturedAt 升序驱逐最旧优先至限内；限额内 no-op；maxBytes=0 no-op（BR-013）", async (t) => {
	const f = makeGovFixture();
	t.after(f.restore);
	const base = 1_766_600_000_000;
	const e1 = makeEntry(f, "a.txt", "a".repeat(100), base - 3 * DAY_MS); // 100B
	const e2 = makeEntry(f, "b.txt", "b".repeat(200), base - 2 * DAY_MS); // 200B
	const e3 = makeEntry(f, "c.txt", "c".repeat(300), base - 1 * DAY_MS); // 300B
	// 限额内（600 ≤ 700）：不动
	const none = await enforceTrashCapacity(f.ctxOn, 700);
	assert.deepEqual(none, { removed: 0, bytes: 0 }, "限额内 no-op");
	// 超限（600 > 350）：驱逐最旧两条（100+200）→ 300 ≤ 350 停
	const r = await enforceTrashCapacity(f.ctxOn, 350);
	assert.equal(r.removed, 2, "应按 capturedAt 升序驱逐至限内");
	assert.equal(r.bytes, 300, "驱逐字节 = 被驱逐条目合计");
	assert.equal(fs.existsSync(entryPath(f, e1)), false, "最旧条目 1 先驱逐");
	assert.equal(fs.existsSync(entryPath(f, e2)), false, "次旧条目 2 驱逐");
	assert.equal(fs.existsSync(entryPath(f, e3)), true, "最新条目保留（限内）");
	// maxBytes=0 → no-op（护栏关，BR-013 默认）
	const zero = await enforceTrashCapacity(f.ctxOn, 0);
	assert.deepEqual(zero, { removed: 0, bytes: 0 }, "maxBytes=0 应 no-op");
});

test("enforceTrashCapacity：单条驱逐失败跳过续驱逐（容错口径，注入 rm 失败）", async (t) => {
	const f = makeGovFixture();
	t.after(f.restore);
	const base = 1_766_600_000_000;
	const e1 = makeEntry(f, "a.txt", "a".repeat(100), base - 3 * DAY_MS);
	const e2 = makeEntry(f, "b.txt", "b".repeat(200), base - 2 * DAY_MS);
	const e3 = makeEntry(f, "c.txt", "c".repeat(300), base - 1 * DAY_MS);
	// 注入：对 e2（第二个驱逐对象）抛错 → 跳过续驱逐 e3
	const r = await enforceTrashCapacity(f.ctxOn, 350, {
		rmTree: (p) => {
			if (p === entryPath(f, e2)) throw new Error("injected rm failure");
			fs.rmSync(p, { recursive: true, force: true });
		},
	});
	assert.equal(fs.existsSync(entryPath(f, e1)), false, "e1 正常驱逐");
	assert.equal(fs.existsSync(entryPath(f, e2)), true, "e2 驱逐失败跳过（条目保留）");
	assert.equal(fs.existsSync(entryPath(f, e3)), false, "续驱逐 e3（失败不中止）");
	assert.equal(r.removed, 2, "removed 只计成功驱逐");
});

test("T009 tmp-cleanup 串行挂接：maybeRun 驱动 trash 清扫（trash on）与 off 恒等（off 不动 trash）", async (t) => {
	const { createTempCleaner } = await import("../../src/ops/tmp-cleanup.ts");
	const f = makeGovFixture();
	t.after(f.restore);
	const base = 1_766_600_000_000;
	// on 配置：tmp 每日清理 + trash 开（7 天保留）
	const cfgOn = fakeConfig(f.stateDir);
	cfgOn.tmpCleanup = { enabled: true, olderThanDays: 3, hour: 0, maxTotalMiB: 0 };
	cfgOn.delete = { trash: { enabled: true, retentionDays: 7, maxTotalMiB: 0, roots: [] } };
	const expired = makeEntry(f, "gone.txt", "g", base - 8 * DAY_MS);
	const fresh = makeEntry(f, "keep.txt", "k", base - 1 * DAY_MS);
	// Act：注入时钟（hour=0 后任意时刻 due）
	const cleaner = createTempCleaner(cfgOn);
	const r = await cleaner.maybeRun(base + 3600_000);
	// Assert：trash 过期条目被串行清扫
	assert.equal(r.ran, true, "maybeRun 应执行");
	assert.equal(fs.existsSync(entryPath(f, expired)), false, "tmp-cleanup 后 trash 过期条目应被清扫（串行挂接）");
	assert.equal(fs.existsSync(entryPath(f, fresh)), true, "未到期条目保留");
	// off 配置：trash 恒等（条目不动）
	const f2 = makeGovFixture();
	t.after(f2.restore);
	const cfgOff = fakeConfig(f2.stateDir);
	cfgOff.tmpCleanup = { enabled: true, olderThanDays: 3, hour: 0, maxTotalMiB: 0 };
	cfgOff.delete = { trash: { enabled: false, retentionDays: 7, maxTotalMiB: 0, roots: [] } };
	const kept = makeEntry(f2, "stay.txt", "s", base - 30 * DAY_MS);
	const cleanerOff = createTempCleaner(cfgOff);
	await cleanerOff.maybeRun(base + 3600_000);
	assert.equal(fs.existsSync(entryPath(f2, kept)), true, "off 态 trash 条目不被清扫（BR-005 off 恒等）");
});
