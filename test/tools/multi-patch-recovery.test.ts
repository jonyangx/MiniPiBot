/** BRD-025 R5：multi_patch 变更集（全量预校验 / 恢复状态先持久化 / 中断三态恢复）。 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadSdk } from "../../src/infra/sdk.ts";
import { createPiCodingTools } from "../../tools/pi-coding.ts";
import type { WorkspaceLike } from "../../src/infra/workspaces.ts";
import { ManagedInvocation } from "../../src/agent/tool-invocation.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";
import { CodingTaskStore, computeResumeSurface, resolveInterruptedSteps } from "../../src/chat/coding-task-store.ts";
import { fakeConfig } from "../helpers.ts";

/** 受管调用上下文（runManaged fail-closed 要求；免审全审计口径与生产一致）。 */
function managedInvocation(stateDir: string): ManagedInvocation {
	return new ManagedInvocation({
		config: { stateDir },
		audit: new ToolAuditStore({ stateDir }),
		results: new ToolResultStore({ stateDir }),
		authorize: () => ({ ok: true }),
		execute: async () => ({ text: "" }),
	});
}

function fixture(t: { after: (fn: () => void) => void }) {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "multi-patch-state-"));
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "multi-patch-ws-"));
	t.after(() => {
		fs.rmSync(state, { recursive: true, force: true });
		fs.rmSync(ws, { recursive: true, force: true });
	});
	return { state, ws };
}

function diffOf(from: string, to: string): string {
	const fromLines = from.split("\n");
	const toLines = to.split("\n");
	const body = fromLines.map((line, index) => ` ${line}`).join("\n");
	const replaced = toLines.map((line, index) => (line === fromLines[index] ? ` ${line}` : `-${fromLines[index]}\n+${line}`)).join("\n");
	void body;
	return `--- a/f\n+++ b/f\n@@ -1,${fromLines.length} +1,${toLines.length} @@\n${replaced}`;
}

test("multi_patch：全量预校验 + 一次 capture + 恢复状态先持久化，全部写入（R5 happy path）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	fs.writeFileSync(path.join(ws, "a.ts"), "alpha\nline2\n");
	fs.writeFileSync(path.join(ws, "b.ts"), "beta\n");
	const store = new CodingTaskStore({ config });
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "变更集", workspaceRoot: ws });
	const bridge = {
		journal: store.createJournal(record),
		record: () => record,
		postShaOf: (checkpointId: string, relPath: string) => record.changes.find((change) => change.checkpointId === checkpointId && change.path === relPath)?.postSha256,
		isManagedPath: (relPath: string) => record.changes.some((change) => change.path === relPath),
	};
	const sdk = await loadSdk(config.stateDir);
	const workspace = { root: () => ws } as WorkspaceLike;
	const coding = { invocation: managedInvocation(state), scope: { botId: "demo", subject: "alice", entry: "wecom", chatKey: "bot:u:alice" } };
	const tools = createPiCodingTools(sdk, workspace, config, config.turnTimeoutMs, undefined, coding, { chatKey: "bot:u:alice", taskBridge: bridge });
	const multiPatch = tools.find((tool) => tool.name === "multi_patch")!;
	const result = await (multiPatch.execute as (id: string, params: unknown) => Promise<unknown>)("t1", {
		description: "双文件改动",
		changes: [
			{ path: "a.ts", diff: "--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n alpha\n-line2\n+LINE2\n" },
			{ path: "b.ts", diff: "--- a/b.ts\n+++ b/b.ts\n@@ -1,1 +1,1 @@\n-beta\n+BETA\n" },
		],
	});
	const text = JSON.stringify((result as { content: Array<{ text: string }> }).content);
	assert.match(text, /已写 2\/2/);
	assert.equal(fs.readFileSync(path.join(ws, "a.ts"), "utf8"), "alpha\nLINE2\n");
	assert.equal(fs.readFileSync(path.join(ws, "b.ts"), "utf8"), "BETA\n");
	const persisted = store.load(record.id, "bot:u:alice")!;
	assert.equal(persisted.steps[0].kind, "changeset");
	assert.equal(persisted.steps[0].status, "confirmed", "全部写后步骤确认");
	assert.ok(persisted.changes.some((change) => change.path === "a.ts" && change.checkpointId), "变更清单含检查点引用");
	// 恢复面：两文件均 intact。
	const surface = computeResumeSurface(persisted, ws);
	assert.deepEqual(surface.entries.map((entry) => entry.state), ["intact", "intact"]);
});

test("multi_patch：任一目标预校验失败 → 整集拒绝零写入（R5 all-or-nothing）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	fs.writeFileSync(path.join(ws, "a.ts"), "alpha\nline2\n");
	fs.writeFileSync(path.join(ws, "bad.ts"), "different content\n");
	const store = new CodingTaskStore({ config });
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "变更集", workspaceRoot: ws });
	const bridge = {
		journal: store.createJournal(record),
		record: () => record,
		postShaOf: () => undefined,
		isManagedPath: () => false,
	};
	const sdk = await loadSdk(config.stateDir);
	const workspace = { root: () => ws } as WorkspaceLike;
	const coding = { invocation: managedInvocation(state), scope: { botId: "demo", subject: "alice", entry: "wecom", chatKey: "bot:u:alice" } };
	const tools = createPiCodingTools(sdk, workspace, config, config.turnTimeoutMs, undefined, coding, { chatKey: "bot:u:alice", taskBridge: bridge });
	const multiPatch = tools.find((tool) => tool.name === "multi_patch")!;
	const result = await (multiPatch.execute as (id: string, params: unknown) => Promise<unknown>)("t1", {
		changes: [
			{ path: "a.ts", diff: "--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n alpha\n-line2\n+LINE2\n" },
			{ path: "bad.ts", diff: "--- a/bad.ts\n+++ b/bad.ts\n@@ -1,1 +1,1 @@\n-完全不同\n+OK\n" },
		],
	});
	const text = JSON.stringify((result as { content: Array<{ text: string }> }).content);
	assert.match(text, /失配|未应用/, "hunk 失配拒绝");
	assert.equal(fs.readFileSync(path.join(ws, "a.ts"), "utf8"), "alpha\nline2\n", "有效文件也未写（整集拒绝）");
	assert.equal(store.load(record.id, "bot:u:alice")!.steps.length, 0, "零写入 → 零步骤");
});

test("multi_patch：无任务记录桥 → fail-closed 拒绝（恢复无法保证）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	fs.writeFileSync(path.join(ws, "a.ts"), "alpha\n");
	const sdk = await loadSdk(config.stateDir);
	const workspace = { root: () => ws } as WorkspaceLike;
	const coding = { invocation: managedInvocation(state), scope: { botId: "demo", subject: "alice", entry: "wecom", chatKey: "bot:u:alice" } };
	const tools = createPiCodingTools(sdk, workspace, config, config.turnTimeoutMs, undefined, coding);
	const multiPatch = tools.find((tool) => tool.name === "multi_patch")!;
	const result = await (multiPatch.execute as (id: string, params: unknown) => Promise<unknown>)("t1", { changes: [{ path: "a.ts", diff: "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-alpha\n+BETA\n" }] });
	const text = JSON.stringify((result as { content: Array<{ text: string }> }).content);
	assert.match(text, /任务记录不可用|已拒绝/);
	assert.equal(fs.readFileSync(path.join(ws, "a.ts"), "utf8"), "alpha\n", "未写入");
});

test("中断变更集恢复：逐文件三态判定——已写推断/未写/冲突，用户改动保持原样（AC-2）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	const { createHash } = await import("node:crypto");
	const shaOf = (data: string) => createHash("sha256").update(data).digest("hex");
	// 写前现场。
	fs.writeFileSync(path.join(ws, "one.ts"), "original-one\n");
	fs.writeFileSync(path.join(ws, "two.ts"), "original-two\n");
	fs.writeFileSync(path.join(ws, "three.ts"), "original-three\n");
	const preOne = shaOf("original-one\n");
	const preTwo = shaOf("original-two\n");
	const preThree = shaOf("original-three\n");
	const postOne = shaOf("written-one\n");
	const postTwo = shaOf("written-two\n");
	const postThree = shaOf("written-three\n");
	const store = new CodingTaskStore({ config });
	const record = await store.create({ chatKey: "bot:u:alice", owner: "alice", goal: "中断任务", workspaceRoot: ws });
	const journal = store.createJournal(record);
	journal.beginStep({ kind: "changeset", description: "三文件变更集", files: [
		{ path: "one.ts", preSha256: preOne, postSha256: postOne },
		{ path: "two.ts", preSha256: preTwo, postSha256: postTwo },
		{ path: "three.ts", preSha256: preThree, postSha256: postThree },
	] });
	// 模拟进程中断后的磁盘现场：one 已写、two 未写、three 被用户改成别的。
	fs.writeFileSync(path.join(ws, "one.ts"), "written-one\n");
	fs.writeFileSync(path.join(ws, "three.ts"), "user-edited-three\n");
	const surface = computeResumeSurface(store.load(record.id, "bot:u:alice")!, ws);
	const byPath = new Map(surface.entries.map((entry) => [entry.path, entry]));
	assert.equal(byPath.get("one.ts")?.pendingInferred, "written", "已写（推断恢复）");
	assert.equal(byPath.get("two.ts")?.pendingInferred, "unwritten", "未写");
	assert.equal(byPath.get("three.ts")?.pendingInferred, "conflict", "冲突（用户改动）");
	assert.equal(surface.inferredWritten, 1);
	assert.equal(surface.unwritten, 1);
	assert.equal(surface.conflict, 1);
	// 结算后：one/two 进变更清单；three 保持 pending 可见，用户改动文件未被触碰。
	store.settle(store.load(record.id, "bot:u:alice")!, ws);
	const settled = store.load(record.id, "bot:u:alice")!;
	assert.ok(settled.changes.some((change) => change.path === "one.ts"));
	assert.ok(settled.changes.some((change) => change.path === "two.ts", ), "未写文件也结算入清单（写前基线可追溯）");
	assert.ok(settled.steps[0].files.find((file) => file.path === "three.ts")?.state === "pending");
	assert.equal(fs.readFileSync(path.join(ws, "three.ts"), "utf8"), "user-edited-three\n", "用户改动保持原样");
	void resolveInterruptedSteps;
});
