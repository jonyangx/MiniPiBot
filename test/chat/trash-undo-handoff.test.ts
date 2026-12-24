import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ApprovalUndoStore } from "../../src/chat/approval-undo.ts";
import { listEntries, restoreEntry, type TrashCtx } from "../../src/infra/trash.ts";

function readTextSafe(p: string): string | undefined {
	try { return readFileSync(p, "utf8"); } catch { return undefined; }
}

/**
 * T024 / TC-D002-0003：ApprovalUndoStore 结算（TTL/discard）后载荷移交 trash 持久窗
 * （BR-009 双窗：10min 内存窗 + 保留期持久窗并存）。
 * - 仅移交「existed=true 且已删」（原位不在）的备份；未删除文件不产生条目；
 * - trash off（未注入）行为逐字节不变（BR-005）；
 * - 移交失败静默保留现状语义（undo 目录照常清理，绝不影响 undo 既有行为）。
 */

function makeFixture(): {
	ws: string; stateDir: string; trash: TrashCtx; cleanup(): void;
} {
	const base = mkdtempSync(path.join(homedir(), "mpb-undo-handoff-"));
	const ws = path.join(base, "ws");
	const stateDir = path.join(base, "state");
	mkdirSync(ws, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	return {
		ws, stateDir,
		trash: { stateDir, config: { enabled: true, retentionDays: 7, maxTotalMiB: 0, roots: [ws] } },
		cleanup: () => rmSync(base, { recursive: true, force: true }),
	};
}

function makeStore(stateDir: string, trash: TrashCtx | undefined, clock: { now: number }): ApprovalUndoStore {
	// RED 期类型放宽：trash 字段随 GREEN 落地 ApprovalUndoOptions.trash 后仍兼容。
	const opts = { stateDir, trash, now: () => clock.now, ttlMs: 600_000 };
	return new ApprovalUndoStore(opts as unknown as ConstructorParameters<typeof ApprovalUndoStore>[0]);
}

/** 标准场景：快照两个文件 → 外部命令删除其一 → complete 开窗。 */
function seed(store: ApprovalUndoStore, ws: string, deleteRel: string): string {
	writeFileSync(path.join(ws, "keep.txt"), "KEEP");
	writeFileSync(path.join(ws, "gone.txt"), "GONE");
	const id = store.snapshot("bot:u:admin", 1, "rm gone.txt", ws, ["keep.txt", "gone.txt"])!;
	assert.ok(id, "快照成立");
	rmSync(path.join(ws, deleteRel), { force: true });
	store.complete(id);
	return id;
}

test("undo 移交：clear() 后已删文件备份移交 trash（origin=undo），恢复回原路径内容一致", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const clock = { now: 1_000_000 };
	const store = makeStore(f.stateDir, f.trash, clock);
	const id = seed(store, f.ws, "gone.txt");
	assert.ok(existsSync(path.join(f.ws, "keep.txt")));
	assert.ok(!existsSync(path.join(f.ws, "gone.txt")));

	store.clear();
	assert.ok(!existsSync(path.join(f.stateDir, "tmp", "approval-undo", id)), "undo 目录照常清理");

	const entries = await listEntries(f.trash);
	assert.equal(entries.length, 1, "移交恰一条 trash 条目");
	const entry = entries[0]!;
	assert.equal(entry.origin, "undo");
	assert.deepEqual(entry.originalPaths, [path.join(f.ws, "gone.txt")]);
	assert.ok(!existsSync(path.join(f.ws, "gone.txt")), "移交后工作区仍是删除态（不移交成复活）");

	const outcome = await restoreEntry(f.trash, entry.entryId);
	assert.equal(outcome.conflicts.length, 0);
	assert.equal(outcome.restored.length, 1);
	assert.equal(readTextSafe(path.join(f.ws, "gone.txt")), "GONE", "恢复内容一致（BR-009 持久窗可用）");
	assert.equal(readTextSafe(path.join(f.ws, "keep.txt")), "KEEP", "未删除文件不受移交影响");
});

test("undo 移交：sweep() TTL 届满与 undo() TTL 分支同样移交（BR-009 双窗）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const clock = { now: 1_000_000 };
	const store = makeStore(f.stateDir, f.trash, clock);
	const id = seed(store, f.ws, "gone.txt");

	clock.now += 601_000;
	store.sweep();
	let entries = await listEntries(f.trash);
	assert.equal(entries.length, 1, "TTL sweep 后已删备份入 trash");
	assert.equal(entries[0]!.origin, "undo");
	assert.ok(!existsSync(path.join(f.stateDir, "tmp", "approval-undo", id)));
	assert.equal(readTextSafe(path.join(f.ws, "gone.txt")), undefined, "工作区维持删除态");

	// undo() TTL 分支：新条目届满后经 undo() 触发移交
	writeFileSync(path.join(f.ws, "gone2.txt"), "G2");
	const id2 = store.snapshot("bot:u:admin", 2, "rm gone2.txt", f.ws, ["gone2.txt"])!;
	rmSync(path.join(f.ws, "gone2.txt"), { force: true });
	store.complete(id2);
	clock.now += 601_000;
	const reply = store.undo(id2);
	assert.match(reply, /撤销窗口已过/, "undo() TTL 回执不变（现状语义）");
	entries = await listEntries(f.trash);
	assert.equal(entries.length, 2, "undo() TTL 分支同样移交");
	assert.deepEqual(entries[0]!.originalPaths, [path.join(f.ws, "gone2.txt")]);
});

test("undo 移交：仅移交已删文件，未删除文件不进条目", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const clock = { now: 1_000_000 };
	const store = makeStore(f.stateDir, f.trash, clock);
	seed(store, f.ws, "gone.txt");
	store.clear();
	const entries = await listEntries(f.trash);
	assert.equal(entries.length, 1);
	assert.equal(entries[0]!.targets, 1, "keep.txt 原位仍在，不产生移交目标");
});

test("undo 移交：trash off（未注入）行为逐字节不变（BR-005 恒等）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const clock = { now: 1_000_000 };
	const store = makeStore(f.stateDir, undefined, clock);
	const id = seed(store, f.ws, "gone.txt");
	store.clear();
	assert.ok(!existsSync(path.join(f.stateDir, "tmp", "approval-undo", id)), "undo 目录照常删除");
	assert.ok(!existsSync(path.join(f.stateDir, "tmp", "trash")), "trash 目录不创建");
	assert.equal((await listEntries(f.trash)).length, 0);
	assert.ok(!existsSync(path.join(f.ws, "gone.txt")));
});

test("undo 移交：移交失败静默保留现状语义（undo 目录照常清理，不外抛）", async (t) => {
	const f = makeFixture();
	t.after(() => f.cleanup());
	const clock = { now: 1_000_000 };
	// trash stateDir 指向一个文件 → 入桶 mkdir 必败
	const blocker = path.join(f.stateDir, "blocker");
	writeFileSync(blocker, "not-a-dir");
	const broken: TrashCtx = { stateDir: blocker, config: f.trash.config };
	const store = makeStore(f.stateDir, broken, clock);
	const id = seed(store, f.ws, "gone.txt");

	assert.doesNotThrow(() => store.clear(), "移交失败绝不影响既有 undo 行为");
	assert.ok(!existsSync(path.join(f.stateDir, "tmp", "approval-undo", id)), "undo 目录照常清理");
	assert.equal(readTextSafe(path.join(f.ws, "gone.txt")), undefined, "回植残留被清理（工作区维持删除态）");
	assert.ok(existsSync(blocker), "阻塞文件不被人破坏");
});
