import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { WorkspaceStateManager, isSensitivePath } from "../../tools/workspace-state.ts";
import { fakeConfig } from "../helpers.ts";

function sha(data: string): string {
	return createHash("sha256").update(data).digest("hex");
}

function setup(opts?: { checkpointEnabled?: boolean; maxFiles?: number; maxTotalBytes?: number }): { dir: string; root: string; state: WorkspaceStateManager } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-wsstate-"));
	const root = path.join(dir, "ws");
	mkdirSync(root, { recursive: true });
	const config = { ...fakeConfig(dir), checkpointEnabled: opts?.checkpointEnabled ?? true, checkpointMaxFiles: opts?.maxFiles ?? 20, checkpointMaxTotalBytes: opts?.maxTotalBytes ?? 64 * 1024 * 1024 };
	return { dir, root, state: new WorkspaceStateManager({ config, now: () => 1_700_000_000_000 }) };
}

test("beforeManagedWrite：无 base 放行；基准失配拒绝；文件被外部删除拒绝（版本 CAS）", async () => {
	const { root, state } = setup();
	writeFileSync(path.join(root, "a.txt"), "v1\n");
	// 首次写（无跟踪 base）→ 放行。
	assert.deepEqual(state.beforeManagedWrite(root, "a.txt", sha("v1\n")), { ok: true });
	state.recordWrite(root, "a.txt", sha("v2\n"), "1");
	// 当前内容仍等于上次受管写入 → 放行。
	assert.deepEqual(state.beforeManagedWrite(root, "a.txt", sha("v2\n")), { ok: true });
	// 外部修改（内容漂移）→ 拒绝。
	const rejected = state.beforeManagedWrite(root, "a.txt", sha("external\n"));
	assert.ok(!rejected.ok && rejected.reason.includes("外部修改"));
	// 文件被外部删除 → 拒绝。
	assert.ok(!state.beforeManagedWrite(root, "a.txt", null).ok);
	// 同文件并发受管写：两个写入者基于同一 base（v2），先写者落盘 v3，后写者校验 currentSha≠base → 拒。
	state.recordWrite(root, "a.txt", sha("v3\n"), "2");
	assert.ok(!state.beforeManagedWrite(root, "a.txt", sha("v2\n")).ok, "后写者（持旧 base）被拒并要求重读");
	rmSync(path.join(root, "a.txt"), { force: true });
});

test("capture/rollback：恢复受管写集；窗口后外部修改保留用户版本并逐文件列明", async () => {
	const { root, state } = setup();
	writeFileSync(path.join(root, "a.txt"), "v1\n");
	writeFileSync(path.join(root, "b.txt"), "b1\n");
	// 第一次受管写 a.txt：capture（pre=v1）→ 写 v2 → recordWrite。
	const cp1 = state.capture(root, ["a.txt"]);
	assert.ok(!("error" in cp1));
	if ("error" in cp1) return;
	writeFileSync(path.join(root, "a.txt"), "v2\n");
	state.recordWrite(root, "a.txt", sha("v2\n"), cp1.checkpointId);
	// 第二次受管写 b.txt：capture → 写 b2 → record。
	const cp2 = state.capture(root, ["b.txt"]);
	assert.ok(!("error" in cp2));
	if ("error" in cp2) return;
	writeFileSync(path.join(root, "b.txt"), "b2\n");
	state.recordWrite(root, "b.txt", sha("b2\n"), cp2.checkpointId);
	// 外部进程改写 a.txt（回退窗口后修改）。
	writeFileSync(path.join(root, "a.txt"), "hacked\n");
	// 回退到最近检查点（cp2：b.txt）→ b 恢复；a 不在 cp2 清单内不动。
	const rb2 = await state.rollback(root);
	assert.deepEqual(rb2.restored.map((entry) => entry.path), ["b.txt"]);
	assert.equal(readFileSync(path.join(root, "b.txt"), "utf8"), "b1\n");
	assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "hacked\n");
	// 回退到 cp1（a.txt）：当前 sha≠检查点记录的写入后 sha → 保留用户版本并列明原因。
	const rb1 = await state.rollback(root, cp1.checkpointId);
	assert.deepEqual(rb1.restored, []);
	assert.equal(rb1.keptUserVersion.length, 1);
	assert.match(rb1.keptUserVersion[0].reason, /被修改/);
	assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "hacked\n");
	// 外部恢复 a.txt=v2 后回退 cp1 → 恢复到 v1。
	writeFileSync(path.join(root, "a.txt"), "v2\n");
	const rb1b = await state.rollback(root, cp1.checkpointId);
	assert.deepEqual(rb1b.restored.map((entry) => entry.path), ["a.txt"]);
	assert.equal(readFileSync(path.join(root, "a.txt"), "utf8"), "v1\n");
});

test("rollback：从未受管写入的文件不动；不存在/淘汰的检查点给可定位回执", async () => {
	const { root, state } = setup();
	writeFileSync(path.join(root, "x.txt"), "x1\n");
	const cp = state.capture(root, ["x.txt"]);
	assert.ok(!("error" in cp));
	if ("error" in cp) return;
	writeFileSync(path.join(root, "x.txt"), "x2\n");
	// 未 recordWrite（模拟非本会话受管写入）→ 回退拒绝。
	const rb = await state.rollback(root, cp.checkpointId);
	assert.deepEqual(rb.restored, []);
	assert.match(rb.keptUserVersion[0].reason, /未受管写入/);
	const missing = await state.rollback(root, "999");
	assert.deepEqual(missing.restored, []);
	assert.match(missing.keptUserVersion[0].reason, /不存在或已过清理期/);
});

test("检查点配额：先到先淘汰（maxFiles FIFO）", async () => {
	const { root, state } = setup({ maxFiles: 3 });
	const stateDir = path.dirname(root);
	const checkpointRoot = path.join(stateDir, "tmp", "checkpoints");
	for (let i = 1; i <= 4; i++) {
		const file = path.join(root, `f${i}.txt`);
		writeFileSync(file, `content ${i}\n`);
		const cp = state.capture(root, [`f${i}.txt`]);
		assert.ok(!("error" in cp));
	}
	const dirs = readdirSync(checkpointRoot).flatMap((name) => {
		const ws = path.join(checkpointRoot, name);
		return existsSync(ws) ? readdirSync(ws) : [];
	}).sort((a, b) => Number(a) - Number(b));
	assert.deepEqual(dirs, ["2", "3", "4"], "最旧（seq 1）被淘汰，保留最近 3 份");
	// 淘汰的检查点不可再回退。
	const evicted = await state.rollback(root, "1");
	assert.match(evicted.keptUserVersion[0].reason, /不存在或已过清理期/);
});

test("checkpoints.enabled=false：受管写入放行但无检查点、无回退能力", async () => {
	const { root, state } = setup({ checkpointEnabled: false });
	assert.equal(state.enabled, false);
	const cp = state.capture(root, ["a.txt"]);
	assert.ok(!("error" in cp) && cp.checkpointId === "disabled");
	const rb = await state.rollback(root);
	assert.deepEqual(rb.restored, []);
	rmSync(root, { recursive: true, force: true });
});

test("isSensitivePath：大小写不敏感子串命中（AC-1 拓宽的判定函数）", () => {
	const patterns = [".env", "id_rsa", "auth.json"];
	assert.ok(isSensitivePath("project/.env.local", patterns));
	assert.ok(isSensitivePath("keys/ID_RSA", patterns));
	assert.ok(isSensitivePath("config/AUTH.JSON", patterns));
	assert.ok(!isSensitivePath("src/env.ts", patterns));
	assert.ok(!isSensitivePath("anything", []));
});
