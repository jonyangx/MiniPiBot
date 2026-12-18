/** BRD-025 R4：检查点预览 / 持久化视图回退 / 恢复受限说明。 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { WorkspaceStateManager } from "../../tools/workspace-state.ts";

const shaOf = (data: string) => createHash("sha256").update(data).digest("hex");
import { fakeConfig } from "../helpers.ts";

function fixture(t: { after: (fn: () => void) => void }): { state: string; ws: string } {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-persist-state-"));
	const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-persist-ws-"));
	t.after(() => {
		fs.rmSync(state, { recursive: true, force: true });
		fs.rmSync(ws, { recursive: true, force: true });
	});
	return { state, ws };
}

test("previewRollback：受管恢复 / 保留用户版本 / 新建不删除三分类（R4）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	const manager = new WorkspaceStateManager({ config });
	// 第一次受管写入：f.ts v1（capture 1 → 写）。
	fs.writeFileSync(path.join(ws, "f.ts"), "v1\n");
	const cap1 = manager.capture(ws, ["f.ts"]);
	if (!("checkpointId" in cap1)) throw new Error(cap1.error);
	assert.ok(!("error" in cap1));
	fs.writeFileSync(path.join(ws, "f.ts"), "v2\n");
	manager.recordWrite(ws, "f.ts", shaOf("v2\n"), cap1.checkpointId);
	// 第二次受管写入：新建 g.ts（capture 2 → 新文件无预映像）。
	const cap2 = manager.capture(ws, ["g.ts"]);
	if (!("checkpointId" in cap2)) throw new Error(cap2.error);
	assert.ok(!("error" in cap2));
	fs.writeFileSync(path.join(ws, "g.ts"), "created\n");
	manager.recordWrite(ws, "g.ts", shaOf("created\n"), cap2.checkpointId);
	// 回退到检查点 1：f.ts 应恢复 v1；g.ts 属「检查点之后新建」，预览列出但不动。
	const preview = manager.previewRollback(ws, "1");
	assert.deepEqual(preview.restored.map((entry) => entry.path), ["f.ts"]);
	assert.deepEqual(preview.createdAfter.map((entry) => entry.path), ["g.ts"]);
	assert.ok(preview.createdAfter[0].note.includes("不自动删除"));
	assert.deepEqual(preview.keptUserVersion, []);
	// 执行回退：f.ts 恢复 v1；g.ts 保留。
	const outcome = await manager.rollback(ws, "1");
	assert.deepEqual(outcome.restored.map((entry) => entry.path), ["f.ts"]);
	assert.equal(fs.readFileSync(path.join(ws, "f.ts"), "utf8"), "v1\n");
	assert.equal(fs.readFileSync(path.join(ws, "g.ts"), "utf8"), "created\n", "新建文件回退不删除");
});

test("回退窗口后被外部修改 → 保留用户版本（R4 用户内容保护）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	const manager = new WorkspaceStateManager({ config });
	fs.writeFileSync(path.join(ws, "f.ts"), "v1\n");
	const cap = manager.capture(ws, ["f.ts"]);
	if (!("checkpointId" in cap)) throw new Error(cap.error);
	assert.ok(!("error" in cap));
	fs.writeFileSync(path.join(ws, "f.ts"), "v2\n");
	manager.recordWrite(ws, "f.ts", shaOf("v2\n"), cap.checkpointId);
	// 用户在回退窗口内改了文件（sha 不再是写后 sha）。
	fs.writeFileSync(path.join(ws, "f.ts"), "user-edit\n");
	const outcome = await manager.rollback(ws, cap.checkpointId);
	assert.deepEqual(outcome.restored, []);
	assert.equal(outcome.keptUserVersion[0].path, "f.ts");
	assert.match(outcome.keptUserVersion[0].reason, /保留用户版本/);
	assert.equal(fs.readFileSync(path.join(ws, "f.ts"), "utf8"), "user-edit\n");
});

test("持久化视图：内存无状态（新会话）时由任务记录承接回退依据（R4/R3 续跑场景）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	const manager = new WorkspaceStateManager({ config });
	fs.writeFileSync(path.join(ws, "f.ts"), "v1\n");
	const cap = manager.capture(ws, ["f.ts"]);
	if (!("checkpointId" in cap)) throw new Error(cap.error);
	fs.writeFileSync(path.join(ws, "f.ts"), "v2\n");
	// 内存只有 capture，没有 recordWrite（模拟进程重启：写后确认丢了）。
	const fresh = new WorkspaceStateManager({ config }); // 新会话内存为空
	const persisted = {
		postSha: (checkpointId: string, relPath: string) => checkpointId === cap.checkpointId && relPath === "f.ts" ? shaOf("v2\n") : undefined,
		isManagedPath: (relPath: string) => relPath === "f.ts",
		managedPaths: () => ["f.ts"],
	};
	const preview = fresh.previewRollback(ws, cap.checkpointId, persisted);
	assert.deepEqual(preview.restored.map((entry) => entry.path), ["f.ts"], "持久化 postSha 顶上");
	const outcome = await fresh.rollback(ws, cap.checkpointId, persisted);
	assert.deepEqual(outcome.restored.map((entry) => entry.path), ["f.ts"]);
	assert.equal(fs.readFileSync(path.join(ws, "f.ts"), "utf8"), "v1\n");
	// 无持久化视图：内存无写入资格 → 恢复受限（kept + 原因）。
	const limited = fresh.previewRollback(ws, cap.checkpointId);
	assert.deepEqual(limited.restored, []);
	assert.match(limited.keptUserVersion[0].reason, /未受管写入|记录缺失/);
});

test("检查点实体被清理 → 恢复受限明示，不伪称可回退（R4/R6）", async (t) => {
	const { state, ws } = fixture(t);
	const config = fakeConfig(state);
	const manager = new WorkspaceStateManager({ config });
	fs.writeFileSync(path.join(ws, "f.ts"), "v1\n");
	const cap = manager.capture(ws, ["f.ts"]);
	if (!("checkpointId" in cap)) throw new Error(cap.error);
	fs.writeFileSync(path.join(ws, "f.ts"), "v2\n");
	manager.recordWrite(ws, "f.ts", shaOf("v2\n"), cap.checkpointId);
	// 模拟 tmp-cleanup 清掉实体。
	fs.rmSync(path.join(state, "tmp", "checkpoints"), { recursive: true, force: true });
	assert.equal(manager.checkpointAvailable(ws, cap.checkpointId), false);
	const preview = manager.previewRollback(ws, cap.checkpointId);
	assert.deepEqual(preview.restored, []);
	assert.match(preview.keptUserVersion[0].reason, /清理期|不存在/);
	const outcome = await manager.rollback(ws, cap.checkpointId);
	assert.deepEqual(outcome.restored, []);
	assert.match(outcome.keptUserVersion[0].reason, /清理期|不存在/);
});
