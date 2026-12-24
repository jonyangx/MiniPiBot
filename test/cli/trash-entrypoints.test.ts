import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { listEntries, type TrashCtx, type TrashManifest } from "../../src/infra/trash.ts";
import { mkdtempSync, rmSync } from "node:fs";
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
