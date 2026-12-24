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

// —— T018/T019/T020：/trash 宿主直答 + CLI trash 三子式 + 三入口同源（TC-D002-0004..0007）——
// 三入口同源 = CMD（parseTrashCommand + renderTrash* 单点）与 CLI（runTrash）都只消费
// src/infra/trash.ts 的 listEntries/restoreEntry/purgeAll——注册表逻辑零复制。

import { main } from "../../src/cli/index.ts";
import { EXIT } from "../../src/cli/framework.ts";
import { fakeConfig } from "../helpers.ts";
import { writePidFile } from "../../src/ops/service.ts";
import { PassThrough } from "node:stream";

/** CLI 内存 io（不落真实 stdout；framework.test 同款探针）。 */
function cliIo(): { io: { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; isTTY: boolean }; out: () => string; err: () => string } {
	const stdin = new PassThrough();
	stdin.end();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const chunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	stdout.on("data", (c: Buffer) => chunks.push(c));
	stderr.on("data", (c: Buffer) => errChunks.push(c));
	return {
		io: { stdin, stdout, stderr, isTTY: false },
		out: () => Buffer.concat(chunks).toString("utf8"),
		err: () => Buffer.concat(errChunks).toString("utf8"),
	};
}

async function runCli(stateDir: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; json?: { ok: boolean; data?: unknown; error?: string } }> {
	const { io, out, err } = cliIo();
	const code = await main(["--state-dir", stateDir, ...args], io);
	const stdout = out();
	let json: { ok: boolean; data?: unknown; error?: string } | undefined;
	if (stdout.startsWith("{")) {
		try { json = JSON.parse(stdout) as { ok: boolean; data?: unknown; error?: string }; } catch { /* 非 json */ }
	}
	return { code, stdout, stderr: err(), json };
}

test("T018 parseTrashCommand：summary/list/restore 三式解析；purge 与未知形态拒绝（聊天内无 purge）", async (t) => {
	const mod = await import("../../src/ops/ops.ts");
	const parse = (mod as { parseTrashCommand?: unknown }).parseTrashCommand as
		| ((text: string) => { kind: string; limit?: number; entryId?: string } | null)
		| undefined;
	assert.equal(typeof parse, "function", "ops.ts 必须导出 parseTrashCommand（CMD-001..003 解析单点）");
	assert.deepEqual(parse!("/trash"), { kind: "summary" });
	assert.deepEqual(parse!("/trash help"), { kind: "summary" });
	assert.deepEqual(parse!("/trash LIST"), { kind: "list", limit: undefined }, "大小写不敏感");
	assert.deepEqual(parse!("/trash list 5"), { kind: "list", limit: 5 });
	assert.deepEqual(parse!("/trash restore t-abc123-ffffffff"), { kind: "restore", entryId: "t-abc123-ffffffff" });
	// 聊天内无 purge（UC-009 仅 CLI）与未知子式/非 trash 文本 → null 穿透正常路由
	assert.equal(parse!("/trash purge"), null, "聊天内无 purge 入口（BR-018）");
	assert.equal(parse!("/trash bogus"), null);
	assert.equal(parse!("/trash list 0"), null, "limit 非正整数拒绝");
	assert.equal(parse!("/trash restore"), null, "restore 缺 id 拒绝");
	assert.equal(parse!("rm -rf /"), null);
	assert.equal(parse!("/status"), null);
});

test("T018 renderTrash* 渲染单点：列表/恢复成功/冲突拒并/摘要关闭态恒等回执", async (t) => {
	const mod = await import("../../src/ops/ops.ts");
	const m = mod as {
		renderTrashListReply?: unknown;
		renderTrashRestoreReply?: unknown;
		renderTrashSummaryReply?: unknown;
	};
	assert.equal(typeof m.renderTrashListReply, "function", "ops.ts 必须导出 renderTrashListReply");
	assert.equal(typeof m.renderTrashRestoreReply, "function", "ops.ts 必须导出 renderTrashRestoreReply");
	assert.equal(typeof m.renderTrashSummaryReply, "function", "ops.ts 必须导出 renderTrashSummaryReply");
	const renderList = m.renderTrashListReply as (entries: unknown[], retentionDays: number) => string;
	const renderRestore = m.renderTrashRestoreReply as (outcome: unknown) => string;
	const renderSummary = m.renderTrashSummaryReply as (entries: unknown[], cfg: { enabled: boolean; retentionDays: number }) => string;

	const now = Date.now();
	const entries = [{
		entryId: "t-abc00000-11111111", capturedAt: now - 2 * 86400_000, origin: "approval", bytes: 2048,
		targets: 2, expiresInDays: 5, originalPaths: ["/ws/a.txt", "/ws/b.txt"],
	}];
	const listText = renderList(entries, 7);
	assert.ok(listText.includes("t-abc00000-11111111"), "列表含 entryId");
	assert.ok(listText.includes("/ws/a.txt"), "列表含原路径");
	assert.ok(listText.includes("5"), "列表含剩余保留天数");
	assert.ok(listText.includes("2.0 KiB") || listText.includes("2048"), "列表含大小");

	const ok = renderRestore({ entryId: "t-x", restored: [{ originalPath: "/ws/a.txt" }], conflicts: [], missing: undefined });
	assert.ok(ok.includes("已恢复") && ok.includes("/ws/a.txt"), "恢复成功回执含路径");
	const conflict = renderRestore({ entryId: "t-x", restored: [], conflicts: [{ originalPath: "/ws/a.txt", reason: "恢复目标已存在" }], missing: undefined });
	assert.ok(/恢复拒绝|无法恢复|已存在/.test(conflict), "冲突回执明示拒绝");
	assert.ok(conflict.includes("未覆盖") || conflict.includes("零覆盖") || conflict.includes("保留原状"), "冲突回执明示零覆盖（BR-017）");
	const summaryOff = renderSummary([], { enabled: false, retentionDays: 7 });
	assert.ok(/未启用/.test(summaryOff), "关闭态恒等回执（BR-005）");
	const summaryOn = renderSummary(entries, { enabled: true, retentionDays: 7 });
	assert.ok(summaryOn.includes("1 条"), "摘要含条目计数");
});

test("T019 CLI trash list：off+空 → 未启用提示退出码 2；有条目 → 清单渲染且 --json 与 listEntries 同源", async (t) => {
	const stateDir = homedirTmp("cli");
	t.after(() => rmSync(stateDir, { recursive: true, force: true }));
	// off + 空桶：未启用提示 + 退出码 2（BR-020）
	const offEmpty = await runCli(stateDir, ["trash", "list"]);
	assert.equal(offEmpty.code, EXIT.usage, "未启用退出码 2");
	assert.match(offEmpty.stdout + offEmpty.stderr, /未启用/);
	// 造 2 条真实条目（经 trashDelete 同源原语）
	const ws = homedirTmp("cli-ws");
	t.after(() => rmSync(ws, { recursive: true, force: true }));
	const ctx = makeCtx(stateDir);
	const f1 = path.join(ws, "one.txt");
	const f2 = path.join(ws, "two.txt");
	writeFileSync(f1, "1111");
	writeFileSync(f2, "22");
	const e1 = trashDelete(f1, { subject: "s", origin: "approval" }, ctx).entryId;
	const e2 = trashDelete(f2, { subject: "s", origin: "approval" }, ctx).entryId;
	const listed = await runCli(stateDir, ["trash", "list"]);
	assert.equal(listed.code, EXIT.ok);
	assert.ok(listed.stdout.includes(e1) && listed.stdout.includes(e2), "清单含条目 ID");
	assert.ok(listed.stdout.includes("one.txt"), "清单含原路径");
	// --json 载荷与直调 listEntries 同源（BEH-028 三入口同源）
	const jsonRun = await runCli(stateDir, ["trash", "list", "--json"]);
	assert.equal(jsonRun.code, EXIT.ok);
	const data = jsonRun.json?.data as { entries: Array<{ entryId: string }> };
	assert.deepEqual(data.entries.map((e) => e.entryId).sort(), [e1, e2].sort());
	const direct = await listEntries(ctx);
	assert.deepEqual(data.entries.map((e) => e.entryId).sort(), direct.map((e) => e.entryId).sort(), "CLI 输出与模块直调同源");
});

test("T019 CLI trash restore：成功回执/冲突零覆盖退出码 1/未知 id 退出码 1", async (t) => {
	const ws = homedirTmp("cli-rs-ws");
	const stateDir = homedirTmp("cli-rs-state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const f = path.join(ws, "gone.txt");
	writeFileSync(f, "payload");
	const id = trashDelete(f, { subject: "s", origin: "approval" }, ctx).entryId;
	// 成功：恢复至原路径，退出码 0
	const ok = await runCli(stateDir, ["trash", "restore", id]);
	assert.equal(ok.code, EXIT.ok);
	assert.ok(ok.stdout.includes("gone.txt"), "成功回执含恢复路径");
	assert.equal(readFileSync(f, "utf8"), "payload");
	// 冲突：捕获后原位置被新内容占用 → 退出码 1，零覆盖，条目保全
	const id2 = trashDelete(f, { subject: "s", origin: "approval" }, ctx).entryId;
	writeFileSync(f, "occupied"); // 捕获后在原路径重建（冲突源）
	const conflict = await runCli(stateDir, ["trash", "restore", id2]);
	assert.equal(conflict.code, EXIT.error, "冲突退出码 1");
	assert.match(conflict.stdout + conflict.stderr, /已存在|占用|拒绝/);
	assert.equal(readFileSync(f, "utf8"), "occupied", "现况零覆盖");
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "trash", id2, "manifest.json")), "条目保全可重试");
	// 未知 id：退出码 1
	const bad = await runCli(stateDir, ["trash", "restore", "t-nope-00000000"]);
	assert.equal(bad.code, EXIT.error);
});

test("T019 CLI trash purge：默认演练不动盘；非 TTY 无 --yes 拒（码 2）；--yes 实删；服务存活拒（码 2）", async (t) => {
	const ws = homedirTmp("cli-pg-ws");
	const stateDir = homedirTmp("cli-pg-state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const f = path.join(ws, "a.txt");
	writeFileSync(f, "aaaa");
	const id = trashDelete(f, { subject: "s", origin: "approval" }, ctx).entryId;
	// 默认演练（BR-018）：不动盘
	const dry = await runCli(stateDir, ["trash", "purge"]);
	assert.equal(dry.code, EXIT.ok);
	assert.match(dry.stdout, /dry-run|演练|将清除/);
	assert.ok(fs.existsSync(path.join(stateDir, "tmp", "trash", id)), "演练零磁盘变化");
	// 服务存活拒：写当前进程 pid（存活）→ --yes 也拒，退出码 2
	writePidFile(fakeConfig(stateDir), process.pid);
	const alive = await runCli(stateDir, ["trash", "purge", "--yes"]);
	assert.equal(alive.code, EXIT.usage, "服务存活拒绝退出码 2");
	assert.match(alive.stdout + alive.stderr, /运行中|存活|stop/);
	fs.rmSync(path.join(stateDir, "minipibot.pid"), { force: true });
	// 非 TTY 无 --yes：purge 缺省即演练（安全缺省即拒绝——无破坏动作可触发）；演练文案明示 --yes 才实删
	// 夹具修正说明：本用例初版断言「无 --yes 退出码 2」与同测试内「默认演练退出码 0」对同一输入
	// 互斥（dry 与 noYes 均为无 --yes 非 TTY purge）——按 BR-018 默认演练语义修正为演练文案断言。
	const noYes = await runCli(stateDir, ["trash", "purge"]);
	assert.equal(noYes.code, EXIT.ok, "无 --yes = 演练（安全缺省）");
	assert.match(noYes.stdout, /--yes/);
	// --yes 实删：条目清空
	const real = await runCli(stateDir, ["trash", "purge", "--yes"]);
	assert.equal(real.code, EXIT.ok);
	assert.equal(fs.readdirSync(path.join(stateDir, "tmp", "trash")).length, 0, "实删后桶空");
});

test("T020 往返幂等跨入口：CLI capture（模块）→ CLI restore → 再 purge --yes 收敛；闭环零残留", async (t) => {
	const ws = homedirTmp("rt-ws");
	const stateDir = homedirTmp("rt-state");
	t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
	const ctx = makeCtx(stateDir);
	const f = path.join(ws, "rt.txt");
	// 第一轮：capture（模块原语）→ CLI restore
	writeFileSync(f, "round1");
	const id1 = trashDelete(f, { subject: "s", origin: "approval" }, ctx).entryId;
	assert.equal((await runCli(stateDir, ["trash", "restore", id1])).code, EXIT.ok);
	assert.equal(readFileSync(f, "utf8"), "round1");
	// 第二轮：再 capture → CLI restore 成功（往返幂等，无状态残留干扰）
	writeFileSync(f, "round2");
	const id2 = trashDelete(f, { subject: "s", origin: "approval" }, ctx).entryId;
	assert.notEqual(id1, id2);
	assert.equal((await runCli(stateDir, ["trash", "restore", id2])).code, EXIT.ok);
	assert.equal(readFileSync(f, "utf8"), "round2");
	// 终态：CLI purge --yes 收敛（capture→restore→purge 闭环零残留）
	assert.equal((await runCli(stateDir, ["trash", "purge", "--yes"])).code, EXIT.ok);
	assert.equal((await listEntries(ctx)).length, 0);
	assert.deepEqual(await listEntries(ctx), [], "闭环零残留");
});
