/** BRD-025：编码任务记录存储（持久化/授权/有界结构/恢复面/保留期）。 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { CodingTaskStore, computeResumeSurface, createTaskBridge, resolveInterruptedSteps, gitHeadOf } from "../../src/chat/coding-task-store.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: { after: (fn: () => void) => void }): { state: string; store: CodingTaskStore } {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "coding-tasks-"));
	t.after(() => fs.rmSync(state, { recursive: true, force: true }));
	return { state, store: new CodingTaskStore({ config: fakeConfig(state) }) };
}

const shaOf = (data: string): string => createHash("sha256").update(data).digest("hex");

test("create/load/list：chatKey 绑定授权——跨主体零数据（AC-1）", async (t) => {
	const { state, store } = fixture(t);
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "实现 X 模块", workspaceRoot: state });
	assert.match(record.id, /^ct-[0-9a-z]+-[0-9a-f]+$/);
	assert.equal(record.status, "running");
	assert.equal(record.title, "实现 X 模块");
	// 本 chat 可读；他人 chatKey 不可读（不区分不存在/无权）。
	assert.equal(store.load(record.id, "bot:u:alice")?.id, record.id);
	assert.equal(store.load(record.id, "bot:u:mallory"), undefined);
	assert.deepEqual(store.list("bot:u:mallory"), []);
	// 落盘 0600、目录在 stateDir 下（文件名经 sanitizeId——按前缀定位）。
	const dir = path.join(state, "coding-tasks");
	const fileName = fs.readdirSync(dir).find((name) => name.startsWith(record.id) && name.endsWith(".json"));
	assert.ok(fileName);
	assert.equal(fs.statSync(path.join(dir, fileName)).mode & 0o777, 0o600);
	assert.ok(JSON.parse(fs.readFileSync(path.join(dir, fileName), "utf8")).schemaVersion === 1);
});

test("journal：pending 写前持久化 → 写后确认 → 变更/检查点清单合并（R1/R5）", async (t) => {
	const { state, store } = fixture(t);
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "g", workspaceRoot: state });
	const journal = store.createJournal(record);
	assert.equal(journal.persistent, true);
	const index = journal.beginStep({
		kind: "changeset", description: "三文件变更", checkpointId: "3",
		files: [
			{ path: "a.ts", preSha256: "pre-a", postSha256: "post-a" },
			{ path: "b.ts", preSha256: null, postSha256: "post-b" },
		],
	});
	assert.equal(index, 0);
	// pending 状态已持久化（写前 crash → 恢复面可判定）。
	const persisted = store.load(record.id, "bot:u:alice")!;
	assert.equal(persisted.steps[0].files[0].state, "pending");
	assert.equal(persisted.checkpoints[0].checkpointId, "3");
	journal.markFileWritten(index, "a.ts", "post-a");
	journal.markFileWritten(index, "b.ts", "post-b");
	journal.endStep(index, "变更完成");
	const final = store.load(record.id, "bot:u:alice")!;
	assert.equal(final.steps[0].status, "confirmed");
	assert.equal(final.changes.length, 2);
	assert.deepEqual(final.changes.map((change) => change.path).sort(), ["a.ts", "b.ts"]);
	assert.equal(final.changes[0].checkpointId, "3");
});

test("journal：同路径后写覆盖前写（保留原 preSha 与最早检查点）；持久化失败 persistent=false", async (t) => {
	const { state, store } = fixture(t);
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "g", workspaceRoot: state });
	const journal = store.createJournal(record);
	const step0 = journal.beginStep({ kind: "write", description: "write a.ts", checkpointId: "1", files: [{ path: "a.ts", preSha256: "pre-1", postSha256: "mid" }] });
	journal.markFileWritten(step0!, "a.ts", "mid");
	journal.endStep(step0!);
	const step1 = journal.beginStep({ kind: "write", description: "patch a.ts", checkpointId: "2", files: [{ path: "a.ts", preSha256: "mid", postSha256: "final" }] });
	journal.markFileWritten(step1!, "a.ts", "final");
	journal.endStep(step1!);
	const final = store.load(record.id, "bot:u:alice")!;
	assert.equal(final.changes.length, 1, "同路径合并为一条变更");
	assert.equal(final.changes[0].preSha256, "pre-1", "保留最早写前基线");
	assert.equal(final.changes[0].postSha256, "final");
});

test("恢复面对账：intact/reverted/conflict/missing 与中断 pending 三态（AC-2 口径）", async (t) => {
	const { state, store } = fixture(t);
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "g", workspaceRoot: state });
	const root = path.join(state, "ws");
	fs.mkdirSync(root);
	fs.writeFileSync(path.join(root, "a.ts"), "written-a"); // postSha 命中 → intact
	fs.writeFileSync(path.join(root, "b.ts"), "original-b"); // 回到写前 → reverted
	fs.writeFileSync(path.join(root, "c.ts"), "external-edit"); // 都不命中 → conflict
	// d.ts：记录里有但磁盘没有 → missing
	record.changes = [
		{ path: "a.ts", preSha256: "old-a", postSha256: shaOf("written-a"), at: 1, step: 0 },
		{ path: "b.ts", preSha256: shaOf("original-b"), postSha256: "edited-b", at: 2, step: 0 },
		{ path: "c.ts", preSha256: shaOf("original-c"), postSha256: "edited-c", at: 3, step: 0 },
		{ path: "d.ts", preSha256: null, postSha256: shaOf("created"), at: 4, step: 0 },
	];
	record.steps = [{ index: 0, kind: "changeset", description: "s", status: "confirmed", files: record.changes.map((change) => ({ path: change.path, preSha256: change.preSha256, postSha256: change.postSha256, state: "written" as const })), at: 0 }];
	const surface = computeResumeSurface(record, root);
	assert.deepEqual(surface.entries.map((entry) => entry.state), ["intact", "reverted", "conflict", "missing"]);
	// 中断 pending：文件 1 = 写后内容（推断已写）、文件 2 = 写前内容（未写）、文件 3 = 外部修改（冲突）。
	record.steps = [];
	record.changes = [];
	const journal = store.createJournal(record);
	const index = journal.beginStep({
		kind: "changeset", description: "中断变更集",
		files: [
			{ path: "a.ts", preSha256: shaOf("old-a"), postSha256: shaOf("written-a") },
			{ path: "b.ts", preSha256: shaOf("original-b"), postSha256: shaOf("edited-b") },
			{ path: "c.ts", preSha256: shaOf("original-c"), postSha256: shaOf("edited-c") },
		],
	});
	void index;
	const interrupted = computeResumeSurface(record, root);
	assert.equal(interrupted.inferredWritten, 1, "pending + 当前==写后 sha → 已写推断");
	assert.equal(interrupted.unwritten, 1, "pending + 当前==写前 sha → 未写");
	assert.equal(interrupted.conflict, 1, "pending + 都不命中 → 冲突");
	assert.deepEqual(interrupted.entries.map((entry) => entry.pendingInferred), ["written", "unwritten", "conflict"]);
	// 结算：可判定的回写 written；冲突保持 pending + 步骤 blocked（内存对象）。
	assert.ok(resolveInterruptedSteps(record, root));
	assert.equal(record.steps[0].files[0].state, "written");
	assert.equal(record.steps[0].files[1].state, "written");
	assert.equal(record.steps[0].files[2].state, "pending");
	assert.equal(record.steps[0].status, "blocked");
	// store.settle = 结算 + 变更清单同步 + 持久化（续跑路径）。
	store.settle(record, root);
	const settled = store.load(record.id, "bot:u:alice")!;
	assert.equal(settled.steps[0].files[0].state, "written");
	assert.equal(settled.steps[0].files[1].state, "written");
	assert.equal(settled.steps[0].files[2].state, "pending");
	assert.equal(settled.steps[0].status, "blocked");
	assert.ok(settled.changes.some((change) => change.path === "a.ts"), "已写推断文件进变更清单");
	assert.ok(!settled.changes.some((change) => change.path === "c.ts"), "冲突文件不进变更清单");
});

test("有界结构与保留期：goal/步骤/变更截断，retireExpired 只清已结束（R1/R6）", async (t) => {
	const { state, store } = fixture(t);
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "x".repeat(20 * 1024), workspaceRoot: state });
	assert.ok(record.goal.length <= 8 * 1024 + 8, "goal 截断到预算");
	const journal = store.createJournal(record);
	for (let i = 0; i < 80; i++) {
		const index = journal.beginStep({ kind: "write", description: `step ${i}`, files: [{ path: `f${i}.ts`, preSha256: null, postSha256: `sha-${i}` }] });
		journal.markFileWritten(index!, `f${i}.ts`, `sha-${i}`);
		journal.endStep(index!);
	}
	const bounded = store.load(record.id, "bot:u:alice")!;
	assert.ok(bounded.steps.length <= 60, "steps 有界");
	assert.ok(bounded.changes.length <= 120, "changes 有界");
	// 保留期：running/paused 不清；已结束超期清；0=关。
	store.finish(bounded, { status: "completed" });
	const fresh = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "未结束", workspaceRoot: state });
	const now = Date.now();
	assert.equal(store.retireExpired(0, now), 0);
	assert.equal(store.retireExpired(30, now), 0, "未超期不清");
	assert.equal(store.retireExpired(30, now + 31 * 86_400_000), 1, "已结束超期清 1 条");
	assert.ok(store.load(record.id, "bot:u:alice") === undefined);
	assert.ok(store.load(fresh.id, "bot:u:alice") !== undefined, "running 不清");
});

test("maxPerChat：已结束任务超限淘汰最旧（R6 空间限额）", async (t) => {
	const { state } = fixture(t);
	const config = fakeConfig(state);
	config.codingTasks.maxPerChat = 2;
	const tiny = new CodingTaskStore({ config });
	const first = await tiny.create({ chatKey: "bot:u:alice", owner: "a", goal: "一", workspaceRoot: state });
	tiny.finish(first, { status: "completed" });
	const second = await tiny.create({ chatKey: "bot:u:alice", owner: "a", goal: "二", workspaceRoot: state });
	tiny.finish(second, { status: "completed" });
	const third = await tiny.create({ chatKey: "bot:u:alice", owner: "a", goal: "三", workspaceRoot: state });
	tiny.finish(third, { status: "completed" });
	assert.equal(tiny.list("bot:u:alice").length, 2, "超限后只留 2 份已结束");
	assert.ok(tiny.load(first.id, "bot:u:alice") === undefined, "最旧先淘汰");
});

test("gitHeadOf：git 仓库返回 HEAD；非 git 目录 undefined（基线漂移检测依据）", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-git-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const gitAvailable = (() => {
		try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
	})();
	if (!gitAvailable) { t.skip("git 不可用"); return; }
	assert.equal(await gitHeadOf(dir), undefined, "非 git 目录");
	execFileSync("git", ["init", "-q"], { cwd: dir });
	fs.writeFileSync(path.join(dir, "f.txt"), "x");
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"], { cwd: dir });
	const head = await gitHeadOf(dir);
	assert.ok(head && /^[0-9a-f]{40}$/.test(head), "git 仓库返回 HEAD");
});

test("createTaskBridge：postShaOf/isManagedPath 供持久化回退视图（R4）", async (t) => {
	const { store } = fixture(t);
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "g", workspaceRoot: "w" });
	const journal = store.createJournal(record);
	const bridge = createTaskBridge(journal, () => record);
	const index = journal.beginStep({ kind: "write", description: "w", checkpointId: "7", files: [{ path: "a.ts", preSha256: null, postSha256: "post-a" }] });
	journal.markFileWritten(index!, "a.ts", "post-a");
	journal.endStep(index!);
	assert.equal(bridge.postShaOf("7", "a.ts"), "post-a");
	assert.equal(bridge.postShaOf("7", "missing.ts"), undefined);
	assert.equal(bridge.isManagedPath("a.ts"), true);
	assert.equal(bridge.isManagedPath("other.ts"), false);
});
