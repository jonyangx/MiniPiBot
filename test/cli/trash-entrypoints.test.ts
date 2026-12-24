import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { listEntries, type TrashCtx, type TrashManifest } from "../../src/infra/trash.ts";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";

/**
 * TC-D002-0004（列表注册表读取侧；三入口同源断言见 T020 段）。
 * 注册表契约（detail §2.2）：`<stateDir>/tmp/trash/<entryId>/manifest.json` + `payload/`；
 * listEntries 只读——绝不创建 trash 根（BR-005 off 恒等前置）；损坏条目跳过（非有效条目
 * = manifest 不可解析 / version≠1 / payload 缺失）；capturedAt 降序；limit 缺省 20。
 * D1-D9：全部真实 fs 于进程级临时目录，无真实时钟依赖（capturedAt 手工固定值）。
 */

function makeCtx(stateDir: string): TrashCtx {
	return { stateDir, config: { enabled: true, retentionDays: 7, maxTotalMiB: 0, roots: [] } };
}

function withStateDir(): { dir: string; restore(): void } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-trash-reg-"));
	return { dir, restore: () => rmSync(dir, { recursive: true, force: true }) };
}

let seq = 0;
function writeEntry(stateDir: string, opts: { capturedAt: number; paths?: string[]; origin?: string; corrupt?: "no-manifest" | "bad-json" | "no-payload" | "bad-version"; entryId?: string }): string {
	seq += 1;
	const entryId = opts.entryId ?? `t-zz000000${seq}-aaaaaaaa`;
	const entryDir = path.join(stateDir, "tmp", "trash", entryId);
	fs.mkdirSync(path.join(entryDir, "payload"), { recursive: true });
	if (opts.corrupt === "no-manifest") return entryId;
	const manifest: TrashManifest = {
		version: 1,
		entryId,
		capturedAt: opts.capturedAt,
		subject: "test-subject",
		origin: opts.origin ?? "approval",
		retentionDays: 7,
		targets: (opts.paths ?? ["/ws/a.txt"]).map((p) => ({
			originalPath: p,
			kind: "file",
			size: 3,
			mode: 0o600,
			relInside: "a.txt",
			workspaceRoot: "/ws",
		})),
		bytes: 3,
	};
	if (opts.corrupt === "bad-json") {
		fs.writeFileSync(path.join(entryDir, "manifest.json"), "{broken");
	} else if (opts.corrupt === "bad-version") {
		fs.writeFileSync(path.join(entryDir, "manifest.json"), JSON.stringify({ ...manifest, version: 2 }));
	} else {
		fs.writeFileSync(path.join(entryDir, "manifest.json"), JSON.stringify(manifest));
	}
	if (opts.corrupt === "no-payload") fs.rmSync(path.join(entryDir, "payload"), { recursive: true, force: true });
	return entryId;
}

test("listEntries：trash 根不存在 → 空列表且不创建目录（读路径零副作用）", async (t) => {
	const s = withStateDir();
	t.after(s.restore);
	const ctx = makeCtx(s.dir);
	// Act
	const entries = await listEntries(ctx);
	// Assert
	assert.deepEqual(entries, [], "trash 根不存在应返回空列表");
	assert.equal(fs.existsSync(path.join(s.dir, "tmp", "trash")), false, "listEntries 绝不创建 trash 根（BR-005）");
});

test("listEntries：capturedAt 降序 + limit 截断 + 摘要携带原路径（TC-D002-0004）", async (t) => {
	const s = withStateDir();
	t.after(s.restore);
	const ctx = makeCtx(s.dir);
	// Arrange：三个条目，capturedAt 乱序写入
	writeEntry(s.dir, { capturedAt: 1000, paths: ["/ws/old.txt"] });
	writeEntry(s.dir, { capturedAt: 3000, paths: ["/ws/new.md", "/ws/new2.md"] });
	writeEntry(s.dir, { capturedAt: 2000, paths: ["/ws/mid.log"] });
	// Act
	const entries = await listEntries(ctx);
	// Assert：降序
	assert.deepEqual(entries.map((e) => e.capturedAt), [3000, 2000, 1000], "应按 capturedAt 降序（最新在前）");
	assert.equal(entries[0]?.originalPaths?.length, 2, "摘要应携带原路径清单（展示用）");
	assert.deepEqual(entries[0]?.originalPaths, ["/ws/new.md", "/ws/new2.md"]);
	// limit 截断
	const limited = await listEntries(ctx, { limit: 2 });
	assert.equal(limited.length, 2, "limit 应截断降序列表头部");
	assert.deepEqual(limited.map((e) => e.capturedAt), [3000, 2000]);
});

test("listEntries：损坏条目跳过（无 manifest/坏 JSON/version≠1/payload 缺失均非有效条目）", async (t) => {
	const s = withStateDir();
	t.after(s.restore);
	const ctx = makeCtx(s.dir);
	// Arrange：1 有效 + 4 损坏
	const good = writeEntry(s.dir, { capturedAt: 5000, paths: ["/ws/good.txt"] });
	writeEntry(s.dir, { capturedAt: 4000, corrupt: "no-manifest" });
	writeEntry(s.dir, { capturedAt: 4100, corrupt: "bad-json" });
	writeEntry(s.dir, { capturedAt: 4200, corrupt: "bad-version" });
	writeEntry(s.dir, { capturedAt: 4300, corrupt: "no-payload" });
	// Act
	const entries = await listEntries(ctx);
	// Assert：只返回有效条目，不抛错
	assert.equal(entries.length, 1, "损坏条目应跳过（非有效条目不可寻址）");
	assert.equal(entries[0]?.entryId, good);
});

test("listEntries：空目录 / 散落非条目文件忽略；off 态 ctx 照常只读列出（治理入口独立于 enabled）", async (t) => {
	const s = withStateDir();
	t.after(s.restore);
	const ctx = makeCtx(s.dir);
	fs.mkdirSync(path.join(s.dir, "tmp", "trash"), { recursive: true });
	fs.writeFileSync(path.join(s.dir, "tmp", "trash", "stray.txt"), "not an entry");
	assert.deepEqual(await listEntries(ctx), [], "空桶与非条目文件应返回空列表");
	// off 态 ctx：list 仍可读（BR-020 关闭态披露需要存量条目可见）
	const offCtx: TrashCtx = { stateDir: s.dir, config: { enabled: false, retentionDays: 7, maxTotalMiB: 0, roots: [] } };
	writeEntry(s.dir, { capturedAt: 100, paths: ["/ws/x"] });
	const listed = await listEntries(offCtx);
	assert.equal(listed.length, 1, "off 态存量条目仍应可列（运营者可见，防数据黑箱）");
});

// —— T016：restoreEntry（TC-D002-0005/0006；BEH-023/024）——
// restore 只认 manifest，不重判 verdict（判定在 capture 前已完成）；fixtures 用 homedir
// （os.tmpdir() /var 前缀在 darwin 会命中受保护清单——夹具纪律同 trash-capture.test.ts）。

import { purgeAll, restoreEntry, snapshotAsTrashEntry, trashDelete } from "../../src/infra/trash.ts";
import { symlinkSync, readlinkSync, lstatSync, readdirSync } from "node:fs";
import os from "node:os";

function homedirTmp(label: string): string {
	return mkdtempSync(path.join(os.homedir(), `mpb-trash-rst-${label}-`));
}

/** EXDEV 注入：rename 抛 EXDEV → content-snapshot 降级路径（同 trash-capture.test.ts 口径）。 */
function exdevRename(): never {
	const err = new Error("move EXDEV") as NodeJS.ErrnoException;
	err.code = "EXDEV";
	throw err;
}

test("T016 恢复往返：同卷捕获文件还原原路径（内容+权限一致，条目整条结算，TC-D002-0006）", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const file = path.join(ws, "note.txt");
	writeFileSync(file, "hello", { mode: 0o600 });
	const { entryId } = trashDelete(file, { subject: "bot:u:admin", origin: "approval" }, ctx);
	assert.ok(!fs.existsSync(file), "捕获后原路径已空");
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "trash", entryId, "payload", "note.txt")), "载荷在桶内");
	// Act
	const outcome = await restoreEntry(ctx, entryId);
	// Assert
	assert.equal(outcome.entryId, entryId);
	assert.deepEqual(outcome.restored, [{ originalPath: file }]);
	assert.deepEqual(outcome.conflicts, []);
	assert.equal(readFileSync(file, "utf8"), "hello", "内容还原");
	if (process.platform !== "win32") assert.equal(lstatSync(file).mode & 0o777, 0o600, "权限还原");
	assert.ok(!fs.existsSync(path.join(stateDir, "tmp", "trash", entryId)), "恢复成功后条目整条结算（rmTree）");
	const state = JSON.parse(fs.readFileSync(path.join(stateDir, "trash-state.json"), "utf8"));
	assert.ok(typeof state.lastRestoreAt === "number", "trash-state 记录 lastRestoreAt");
});

test("T016 恢复往返：symlink 本体形态还原（链接重建不跟随目标，TC-D002-0006）", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const outside = path.join(stateDir, "target.txt");
	writeFileSync(outside, "T");
	const link = path.join(ws, "alias");
	symlinkSync(outside, link);
	const { entryId } = trashDelete(link, { subject: "s", origin: "approval" }, ctx);
	assert.ok(!fs.existsSync(link) && fs.existsSync(outside), "仅本体入桶，链接目标不动");
	const outcome = await restoreEntry(ctx, entryId);
	assert.equal(outcome.restored.length, 1);
	assert.ok(lstatSync(link).isSymbolicLink(), "链接形态还原");
	assert.equal(readlinkSync(link), outside, "链接指向文本一致（目标绝不跟随）");
	assert.equal(readFileSync(link, "utf8"), "T", "经链接读到的目标内容不变");
});

test("T016 恢复往返：目录树整条还原", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const dir = path.join(ws, "proj");
	mkdirSync(path.join(dir, "nested"), { recursive: true });
	writeFileSync(path.join(dir, "nested", "f.txt"), "deep");
	const { entryId } = trashDelete(dir, { subject: "s", origin: "approval" }, ctx);
	assert.ok(!fs.existsSync(dir));
	const outcome = await restoreEntry(ctx, entryId);
	assert.equal(outcome.restored.length, 1);
	assert.equal(readFileSync(path.join(dir, "nested", "f.txt"), "utf8"), "deep", "目录树整条还原");
});

test("T016 恢复往返：EXDEV content-snapshot 形态还原（保内容与权限）", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const file = path.join(ws, "xdev.txt");
	writeFileSync(file, "across-devices", { mode: 0o640 });
	const { entryId } = trashDelete(file, { subject: "s", origin: "approval" }, ctx, { rename: exdevRename });
	const outcome = await restoreEntry(ctx, entryId);
	assert.equal(outcome.restored.length, 1);
	assert.equal(readFileSync(file, "utf8"), "across-devices");
	if (process.platform !== "win32") assert.equal(lstatSync(file).mode & 0o777, 0o640, "content-snapshot 还原保权限");
});

test("T016 冲突拒并保全条目（BR-017：零覆盖、明细可读、可重试）", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const file = path.join(ws, "conf.txt");
	writeFileSync(file, "old");
	const { entryId } = trashDelete(file, { subject: "s", origin: "approval" }, ctx);
	writeFileSync(file, "occupied"); // 原位置被新内容占用
	// Act
	const outcome = await restoreEntry(ctx, entryId);
	// Assert：拒并保全
	assert.deepEqual(outcome.restored, [], "冲突时零恢复");
	assert.equal(outcome.conflicts.length, 1);
	assert.equal(outcome.conflicts[0]?.originalPath, file);
	assert.ok(outcome.conflicts[0]?.reason, "冲突明细含可读原因");
	assert.equal(readFileSync(file, "utf8"), "occupied", "现况零覆盖（BR-017）");
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "trash", entryId, "manifest.json")), "条目保全（可重试）");
	// 重试：清走占用后恢复成功
	rmSync(file, { force: true });
	const retry = await restoreEntry(ctx, entryId);
	assert.equal(retry.restored.length, 1, "清走冲突后可重试成功");
	assert.equal(readFileSync(file, "utf8"), "old");
	assert.ok(!fs.existsSync(path.join(stateDir, "tmp", "trash", entryId)), "重试成功后结算");
});

test("T016 层级缺失重建 + 多目标单条目恢复（relInside 逐段还原）", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	mkdirSync(path.join(ws, "deep", "nested"), { recursive: true });
	const f1 = path.join(ws, "deep", "nested", "a.txt");
	const f2 = path.join(ws, "top.txt");
	writeFileSync(f1, "A");
	writeFileSync(f2, "B");
	const entryId = snapshotAsTrashEntry([f1, f2], { subject: "s", origin: "approval", workspaceRoot: ws }, ctx);
	rmSync(path.join(ws, "deep"), { recursive: true, force: true }); // 父层级缺失
	const outcome = await restoreEntry(ctx, entryId);
	assert.equal(outcome.restored.length, 2, "多目标全恢复");
	assert.equal(readFileSync(f1, "utf8"), "A", "层级缺失自动重建（BR-016）");
	assert.equal(readFileSync(f2, "utf8"), "B");
});

test("T016 未知/失效 entryId → 拒绝并给可读错误", async (t) => {
	const stateDir = homedirTmp("state");
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const ctx = makeCtx(stateDir);
	await assert.rejects(restoreEntry(ctx, "t-nope-deadbeef"), /不存在|无效|未找到/);
});

// —— T017：purgeAll（TC-D002-0007；BEH-025）——

test("T017 purgeAll 默认演练：仅返回清单与字节汇总，磁盘零变化", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const f1 = path.join(ws, "a.txt");
	const f2 = path.join(ws, "b.txt");
	writeFileSync(f1, "aaaa");
	writeFileSync(f2, "bb");
	const e1 = trashDelete(f1, { subject: "s", origin: "approval" }, ctx).entryId;
	const e2 = trashDelete(f2, { subject: "s", origin: "approval" }, ctx).entryId;
	// 损坏条目（演练清单只计有效条目）
	fs.mkdirSync(path.join(stateDir, "tmp", "trash", "t-bad0000-11111111"), { recursive: true });
	// Act：无参调用 = dryRun true（缺省演练，BR-018）
	const plan = await purgeAll(ctx);
	// Assert
	assert.equal(plan.entries.length, 2, "演练清单只计有效条目");
	assert.deepEqual(plan.entries.map((e) => e.entryId).sort(), [e1, e2].sort());
	assert.equal(plan.bytes, 6, "字节汇总与 manifest bytes 一致（a=4 b=2）");
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "trash", e1)), "演练不动磁盘");
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "trash", e2)));
	assert.equal((await listEntries(ctx)).length, 2, "演练后列表不变");
});

test("T017 purgeAll dryRun=false 实删全部条目（含损坏垃圾）并复位清单", async (t) => {
	const ws = homedirTmp("ws");
	const stateDir = homedirTmp("state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const f = path.join(ws, "a.txt");
	writeFileSync(f, "aaaa");
	trashDelete(f, { subject: "s", origin: "approval" }, ctx);
	fs.mkdirSync(path.join(stateDir, "tmp", "trash", "t-bad0000-11111111"), { recursive: true });
	// Act
	const result = await purgeAll(ctx, { dryRun: false });
	// Assert
	assert.equal(result.entries.length, 1, "结算口径只计有效条目");
	assert.ok(result.bytes >= 4);
	assert.equal(fs.readdirSync(path.join(stateDir, "tmp", "trash")).length, 0, "损坏垃圾同轮清理（detail §3.5）");
	assert.deepEqual(await listEntries(ctx), [], "purge 后列表为空");
	assert.ok(!JSON.parse(fs.readFileSync(path.join(stateDir, "trash-state.json"), "utf8")).lastRestoreAt, "trash-state 复位（state 不残留 restore 痕迹）");
});

test("T017 purgeAll 空桶：零清单零字节不抛错", async (t) => {
	const stateDir = homedirTmp("state");
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	const ctx = makeCtx(stateDir);
	const plan = await purgeAll(ctx);
	assert.deepEqual(plan.entries, []);
	assert.equal(plan.bytes, 0);
	const result = await purgeAll(ctx, { dryRun: false });
	assert.equal(result.entries.length, 0);
});
