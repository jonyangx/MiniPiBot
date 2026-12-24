import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as risk from "../../tools/risk.ts";
import { canSymlink, isWindows, skipUnless } from "../helpers.ts";

/**
 * TC-D002-0001 captureVerdict 四态判定（判定表 × 配置矩阵；BR-001/002/005/008/015）。
 *
 * D1-D9：夹具隔离于 homedir mkdtemp（避开 macOS /var/folders 系统保护前缀——POSIX
 * 系统路径保护清单含 /var，os.tmpdir() 在 darwin 落在保护前缀下会污染四态样例）；
 * 无真实时钟、无共享可变状态（每用例独立夹具）。
 * 断言价值 ≥ L2（行为结果断言，非实现镜像）；AAA 结构。
 */

// 骨架增量开发期经命名空间访问（RED = 导出缺失断言；GREEN 后为直通引用）
const captureVerdict = (risk as { captureVerdict?: (absPath: string, opts: { roots: string[]; enabled: boolean; retentionDays?: number; stateDir?: string }) => string }).captureVerdict;

// —— TC-D002-0002 入桶原语（trashDelete / snapshotAsTrashEntry）——
import { CaptureError, snapshotAsTrashEntry, trashDelete, type TrashCtx, type TrashManifest } from "../../src/infra/trash.ts";

/** EXDEV 预算（沿 approval-undo DEFAULT_* 先例；BR-010）。 */
const EXDEV_MAX_BYTES = 20 * 1024 * 1024;
const EXDEV_MAX_FILES = 200;

function captureCtx(stateDir: string): TrashCtx {
	return { stateDir, config: { enabled: true, retentionDays: 7, maxTotalMiB: 0, roots: [] } };
}

function makeCaptureFixture(): { base: string; ws: string; stateDir: string; ctx: TrashCtx; restore(): void } {
	const base = mkdtempSync(path.join(homedir(), "mpb-trash-del-"));
	const ws = path.join(base, "ws");
	const stateDir = path.join(base, "state");
	mkdirSync(ws, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	return { base, ws, stateDir, ctx: captureCtx(stateDir), restore: () => rmSync(base, { recursive: true, force: true }) };
}

/** 强制 EXDEV 的 rename 注入（TC 注：单测以 rename EXDEV 注入模拟跨设备）。 */
function exdevRename(): never {
	const err = new Error("cross-device link") as NodeJS.ErrnoException;
	err.code = "EXDEV";
	throw err;
}

function entryDirs(stateDir: string): string[] {
	const root = path.join(stateDir, "tmp", "trash");
	try {
		return fs.readdirSync(root).map((n) => path.join(root, n));
	} catch {
		return [];
	}
}

function readManifestAt(stateDir: string, entryId: string): TrashManifest {
	return JSON.parse(fs.readFileSync(path.join(stateDir, "tmp", "trash", entryId, "manifest.json"), "utf8")) as TrashManifest;
}

test("trashDelete：同卷 rename 单文件入桶（payload 布局 + manifest 契约 + 原路径消失 + 0600）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	writeFileSync(path.join(f.ws, "a.txt"), "hello");
	const fixedNow = 1_766_600_000_000;
	// Act
	const r = trashDelete(path.join(f.ws, "a.txt"), { subject: "chat:u1", origin: "approval" }, f.ctx, { now: () => fixedNow });
	// Assert：返回契约
	assert.match(r.entryId, /^t-[0-9a-z]+-[0-9a-f]{8}$/, "entryId 形态 t-<capturedAt base36>-<8hex>");
	assert.equal(r.bytes, 5, "bytes 应等于文件字节数");
	// 原路径消失（移动即删除）
	assert.equal(fs.existsSync(path.join(f.ws, "a.txt")), false, "原路径应消失（rename 语义）");
	// payload 布局
	const payloadFile = path.join(f.stateDir, "tmp", "trash", r.entryId, "payload", "a.txt");
	assert.equal(fs.readFileSync(payloadFile, "utf8"), "hello", "载荷内容应一致");
	// manifest 契约（先内容后 manifest——成功后两者俱在）
	const manifest = readManifestAt(f.stateDir, r.entryId);
	assert.equal(manifest.version, 1);
	assert.equal(manifest.entryId, r.entryId);
	assert.equal(manifest.capturedAt, fixedNow, "capturedAt 应取注入时钟（BR-012 到期计算权威）");
	assert.equal(manifest.subject, "chat:u1");
	assert.equal(manifest.origin, "approval");
	assert.equal(manifest.retentionDays, 7, "manifest 记录入桶时生效保留期");
	assert.equal(manifest.bytes, 5);
	assert.equal(manifest.targets.length, 1);
	assert.equal(manifest.targets[0]?.originalPath, path.join(f.ws, "a.txt"));
	assert.equal(manifest.targets[0]?.kind, "file");
	// 0600 manifest / 0700 目录（detail §2.2）
	const entryDir = path.join(f.stateDir, "tmp", "trash", r.entryId);
	assert.equal(fs.statSync(path.join(entryDir, "manifest.json")).mode & 0o777, 0o600, "manifest.json 应 0600");
});

test("trashDelete：symlink 本体入桶——<basename>.link 文本保存目标路径，目标绝不动（BR-006）", (t) => {
	if (!canSymlink) { t.skip("Windows 需开发者模式建 symlink"); return; }
	const f = makeCaptureFixture();
	t.after(f.restore);
	const targetFile = path.join(f.base, "outside.txt");
	writeFileSync(targetFile, "real");
	symlinkSync(targetFile, path.join(f.ws, "cfg-link"), "file");
	// Act
	const r = trashDelete(path.join(f.ws, "cfg-link"), { subject: "chat:u1", origin: "approval" }, f.ctx);
	// Assert：链接本体消失、目标原样
	assert.equal(fs.existsSync(path.join(f.ws, "cfg-link")), false, "链接本体应入桶（lstat 捕获不跟随）");
	assert.equal(fs.readFileSync(targetFile, "utf8"), "real", "链接目标绝不动（BR-006）");
	// payload 内 .link 文本
	const linkText = fs.readFileSync(path.join(f.stateDir, "tmp", "trash", r.entryId, "payload", "cfg-link.link"), "utf8");
	assert.equal(linkText, targetFile, ".link 文本应保存 readlink 目标路径（restore 重建用）");
	const manifest = readManifestAt(f.stateDir, r.entryId);
	assert.equal(manifest.targets[0]?.kind, "symlink", "target kind 应为 symlink");
});

test("trashDelete：目录整树搬移（kind=directory，字节合计）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	mkdirSync(path.join(f.ws, "sub"), { recursive: true });
	writeFileSync(path.join(f.ws, "sub", "x.bin"), "12345");
	writeFileSync(path.join(f.ws, "sub", "y.bin"), "1");
	// Act
	const r = trashDelete(path.join(f.ws, "sub"), { subject: "chat:u1", origin: "approval" }, f.ctx);
	// Assert
	assert.equal(fs.existsSync(path.join(f.ws, "sub")), false, "目录应整树搬离原位");
	assert.equal(fs.readFileSync(path.join(f.stateDir, "tmp", "trash", r.entryId, "payload", "sub", "x.bin"), "utf8"), "12345");
	assert.equal(r.bytes, 6, "bytes 应为树内文件字节合计");
	assert.equal(readManifestAt(f.stateDir, r.entryId).targets[0]?.kind, "directory");
});

test("trashDelete：EXDEV 注入 → 受限快照回退（copy+verify+unlink 源端，kind=content-snapshot）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	writeFileSync(path.join(f.ws, "big.bin"), "0123456789");
	// Act：rename 恒 EXDEV → copy 兜底
	const r = trashDelete(path.join(f.ws, "big.bin"), { subject: "chat:u1", origin: "approval" }, f.ctx, { rename: exdevRename });
	// Assert
	assert.equal(fs.existsSync(path.join(f.ws, "big.bin")), false, "校验通过后才 unlink 源端（BR-010）");
	assert.equal(fs.readFileSync(path.join(f.stateDir, "tmp", "trash", r.entryId, "payload", "big.bin"), "utf8"), "0123456789");
	assert.equal(readManifestAt(f.stateDir, r.entryId).targets[0]?.kind, "content-snapshot", "EXDEV 回退条目应标 content-snapshot（restore 走 copyFile）");
	assert.equal(readManifestAt(f.stateDir, r.entryId).targets[0]?.sha256?.length, 64, "content-snapshot 应记录 sha256 校验值");
});

test("trashDelete：EXDEV 超字节预算（>20MB）→ CaptureError oversize，源端原样，无残留条目（BR-010）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	const bigPath = path.join(f.ws, "huge.bin");
	fs.writeFileSync(bigPath, Buffer.alloc(EXDEV_MAX_BYTES + 1));
	// Act + Assert
	assert.throws(
		() => trashDelete(bigPath, { subject: "chat:u1", origin: "approval" }, f.ctx, { rename: exdevRename }),
		(e: unknown) => e instanceof CaptureError && /oversize/i.test((e as Error).message),
		"超 20MB 快照应抛 CaptureError(oversize)",
	);
	assert.equal(fs.existsSync(bigPath), true, "快照拒绝时源端必须原样（绝不半删除）");
	assert.equal(entryDirs(f.stateDir).length, 0, "失败条目应回滚（无残留目录）");
});

test("trashDelete：EXDEV 目录超 200 文件预算 → oversize（BR-010）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	const dir = path.join(f.ws, "many");
	mkdirSync(dir, { recursive: true });
	for (let i = 0; i <= EXDEV_MAX_FILES; i++) writeFileSync(path.join(dir, `f${i}.txt`), "x");
	assert.throws(
		() => trashDelete(dir, { subject: "chat:u1", origin: "approval" }, f.ctx, { rename: exdevRename }),
		(e: unknown) => e instanceof CaptureError && /oversize/i.test((e as Error).message),
		"超 200 文件快照应抛 CaptureError(oversize)",
	);
	assert.equal(fs.existsSync(dir), true, "目录源端原样");
	assert.equal(entryDirs(f.stateDir).length, 0, "无残留条目");
});

test("trashDelete：EXDEV 校验失败 → 不删源端 + 条目回滚（无半删除，BR-010/BR-011）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	const src = path.join(f.ws, "verify.bin");
	writeFileSync(src, "payload-content");
	// 夹具缺陷修正注：恒值哈希注入无法表达「载荷 vs 源端不一致」——按调用序返回不同摘要
	//（实现先算载荷哈希、后算源端哈希），第 1 次返回 A、第 2 次返回 B → 校验必败。
	let hashCalls = 0;
	// Act + Assert：copy 后校验失败 → 抛错、源端在、条目回滚
	assert.throws(
		() => trashDelete(src, { subject: "chat:u1", origin: "approval" }, f.ctx, {
			rename: exdevRename,
			sha256File: () => (hashCalls++ === 0 ? "a".repeat(64) : "b".repeat(64)),
		}),
		(e: unknown) => e instanceof CaptureError,
		"校验失败应抛 CaptureError",
	);
	assert.equal(fs.existsSync(src), true, "校验失败不执行源端移除（BR-010 硬规则）");
	assert.equal(entryDirs(f.stateDir).length, 0, "失败条目应回滚");
});

test("snapshotAsTrashEntry：多目标批量单条目入桶（targets[] 记录 relInside）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	writeFileSync(path.join(f.ws, "1.txt"), "one");
	writeFileSync(path.join(f.ws, "2.txt"), "two");
	// Act
	const entryId = snapshotAsTrashEntry(
		[path.join(f.ws, "1.txt"), path.join(f.ws, "2.txt")],
		{ subject: "undo:chat:u1#3", origin: "undo", workspaceRoot: f.ws },
		f.ctx,
		{ now: () => 1_766_600_000_000 },
	);
	// Assert：单条目多目标
	assert.equal(typeof entryId, "string");
	const manifest = readManifestAt(f.stateDir, entryId);
	assert.equal(manifest.targets.length, 2, "undo 快照批应聚合为单条目多 targets");
	assert.equal(manifest.origin, "undo");
	assert.equal(manifest.subject, "undo:chat:u1#3");
	assert.equal(manifest.targets[0]?.relInside, "1.txt", "workspaceRoot 给定时 relInside 应为相对路径");
	assert.equal(manifest.targets[0]?.workspaceRoot, f.ws);
	assert.equal(fs.existsSync(path.join(f.ws, "1.txt")), false, "快照即移除（undo 快照改经 trash 原语，BR-009）");
});

test("snapshotAsTrashEntry：任一目标失败 → 已成功条目逆序搬回 + 无残留 + 抛 CaptureError（BR-011 A1）", (t) => {
	const f = makeCaptureFixture();
	t.after(f.restore);
	const p1 = path.join(f.ws, "1.txt");
	const p2 = path.join(f.ws, "2.txt");
	const p3 = path.join(f.ws, "3.txt");
	writeFileSync(p1, "one");
	writeFileSync(p2, "two");
	// p3 不存在 → 第 3 目标失败
	assert.throws(
		() => snapshotAsTrashEntry([p1, p2, p3], { subject: "undo:x", origin: "undo", workspaceRoot: f.ws }, f.ctx),
		(e: unknown) => e instanceof CaptureError,
		"任一失败应抛 CaptureError（删除失败语义）",
	);
	// 已成功目标逆序搬回
	assert.equal(fs.readFileSync(p1, "utf8"), "one", "目标 1 应搬回原位");
	assert.equal(fs.readFileSync(p2, "utf8"), "two", "目标 2 应搬回原位");
	assert.equal(entryDirs(f.stateDir).length, 0, "失败批次应无残留条目");
});


interface Fixture {
	base: string;
	ws: string;
	srv: string;
	out: string;
	restore(): void;
}

function buildFixture(): Fixture {
	// homedir 夹具根：/Users/<u> 与 /home/<u> 均不在系统保护前缀清单内（win32 前缀为 C:\Windows 等）
	const base = mkdtempSync(path.join(homedir(), "mpb-trash-cap-"));
	const ws = path.join(base, "ws");
	const srv = path.join(base, "srv");
	const out = path.join(base, "out");
	mkdirSync(ws, { recursive: true });
	mkdirSync(srv, { recursive: true });
	mkdirSync(out, { recursive: true });
	writeFileSync(path.join(ws, "build.log"), "x");
	writeFileSync(path.join(srv, "old.txt"), "x");
	writeFileSync(path.join(out, "x.log"), "x");
	writeFileSync(path.join(ws, ".env"), "SECRET=1");
	writeFileSync(path.join(ws, "envelope.txt"), "x");
	writeFileSync(path.join(ws, "dd"), "x");
	return {
		base, ws, srv, out,
		restore: () => rmSync(base, { recursive: true, force: true }),
	};
}

interface Ctx {
	fx: Fixture;
	roots: string[];
	restoreAll(): void;
}

function withFixture(): Ctx {
	const fx = buildFixture();
	return {
		fx,
		roots: [fs.realpathSync(fx.ws), fs.realpathSync(fx.srv)],
		restoreAll: fx.restore,
	};
}

test("captureVerdict 导出存在（API-001 骨架落地断言）", () => {
	assert.equal(typeof captureVerdict, "function", "tools/risk.ts 应导出 captureVerdict（arch §4 API-001）");
});

test("四态判定表：界内/追加根/根外/敏感/硬拒/系统路径/nonexistent（enabled 配置）", (t) => {
	if (!captureVerdict) { t.skip("captureVerdict 未实现（骨架期）"); return; }
	const c = withFixture();
	t.after(c.restoreAll);
	const opts = { roots: c.roots, enabled: true, retentionDays: 7 };
	// 界内文件 → recoverable（EX-001）
	assert.equal(captureVerdict(path.join(c.fx.ws, "build.log"), opts), "recoverable", "界内普通文件应 recoverable");
	// 追加根内 → recoverable（EX-002，BR-015 roots union 生效）
	assert.equal(captureVerdict(path.join(c.fx.srv, "old.txt"), opts), "recoverable", "追加根内文件应 recoverable");
	// 根外 → outside-root（EX-003）
	assert.equal(captureVerdict(path.join(c.fx.out, "x.log"), opts), "outside-root", "根外文件应 outside-root");
	// 敏感 basename → protected（根界内也保护，BR-002）
	assert.equal(captureVerdict(path.join(c.fx.ws, ".env"), opts), "protected", "敏感命名 .env 应 protected（根内亦保护）");
	// 敏感子串边界：envelope 不含 .env 形态 → 不误伤（保持四态走边界）
	assert.equal(captureVerdict(path.join(c.fx.ws, "envelope.txt"), opts), "recoverable", "envelope.txt 不应被 .env 模式误伤");
	// 硬拒全词 basename（dd 产物）→ protected
	assert.equal(captureVerdict(path.join(c.fx.ws, "dd"), opts), "protected", "硬拒清单全词 basename（dd）应 protected");
	// 系统路径 → protected（BR-002 任何配置不可越）
	assert.equal(captureVerdict("/etc/hosts", opts), "protected", "系统路径 /etc/hosts 应 protected");
	// 不存在路径 → outside-root（fail-closed，TC realpath 失败样例）
	assert.equal(captureVerdict(path.join(c.fx.ws, "no-such-file"), opts), "outside-root", "不存在路径应 outside-root（fail-closed）");
});

test("protected 先行于根检查：roots 为空（无任何根）时敏感/系统路径仍 protected（BR-002 配置不可越）", (t) => {
	if (!captureVerdict) { t.skip("captureVerdict 未实现（骨架期）"); return; }
	const c = withFixture();
	t.after(c.restoreAll);
	const noRoots = { roots: [], enabled: true, retentionDays: 7 };
	assert.equal(captureVerdict(path.join(c.fx.ws, ".env"), noRoots), "protected", "无根配置下敏感目标仍 protected（先行判定）");
	assert.equal(captureVerdict("/etc/hosts", noRoots), "protected", "无根配置下系统路径仍 protected（先行判定）");
	assert.equal(captureVerdict(path.join(c.fx.ws, "build.log"), noRoots), "outside-root", "无根配置下普通文件 outside-root");
});

test("symlink：中间组件逃逸 → outside-root；本体链接（界外目标）→ recoverable（EX-005 判定对象是本体）", { ...skipUnless(canSymlink, "Windows 需开发者模式建 symlink") }, (t) => {
	if (!captureVerdict) { t.skip("captureVerdict 未实现（骨架期）"); return; }
	const c = withFixture();
	t.after(c.restoreAll);
	// 中间组件逃逸：ws/link-dir → base/out（根内路径经 symlink 目录通向根外）
	symlinkSync(c.fx.out, path.join(c.fx.ws, "link-dir"), "dir");
	assert.equal(
		captureVerdict(path.join(c.fx.ws, "link-dir", "x.log"), { roots: c.roots, enabled: true, retentionDays: 7 }),
		"outside-root",
		"中间组件 symlink 逃逸应 outside-root（TC-D002-0001 逃逸样例）",
	);
	// 本体链接：ws/link-out → base/out/x.log（目标界外，本体界内——unlink 级判定本体）
	symlinkSync(path.join(c.fx.out, "x.log"), path.join(c.fx.ws, "link-out"), "file");
	assert.equal(
		captureVerdict(path.join(c.fx.ws, "link-out"), { roots: c.roots, enabled: true, retentionDays: 7 }),
		"recoverable",
		"EX-005：根内 symlink 本体（界外目标）应 recoverable（判定对象是本体）",
	);
	// 断链 symlink：本体仍存在（可 unlink），realpath 失败不影响本体判定
	symlinkSync(path.join(c.fx.out, "gone.txt"), path.join(c.fx.ws, "dangling"), "file");
	assert.equal(
		captureVerdict(path.join(c.fx.ws, "dangling"), { roots: c.roots, enabled: true, retentionDays: 7 }),
		"recoverable",
		"断链 symlink 本体应 recoverable（本体可 unlink）",
	);
});

test("disabled 短路：enabled=false 或 retentionDays=0 恒 disabled，且先于 protected/边界判定（零 fs 语义）", (t) => {
	if (!captureVerdict) { t.skip("captureVerdict 未实现（骨架期）"); return; }
	const c = withFixture();
	t.after(c.restoreAll);
	const off = { roots: c.roots, enabled: false, retentionDays: 7 };
	// 若实现先跑了 protected 判定，系统路径会返回 protected 而非 disabled
	assert.equal(captureVerdict("/etc/hosts", off), "disabled", "off 态系统路径也应 disabled（短路先于 protected）");
	// 若实现先跑了边界判定，不存在路径会返回 outside-root 而非 disabled
	assert.equal(captureVerdict(path.join(c.fx.ws, "no-such-file"), off), "disabled", "off 态不存在路径也应 disabled（短路先于边界）");
	assert.equal(captureVerdict(path.join(c.fx.ws, "build.log"), off), "disabled", "off 态界内文件 disabled（EX-008）");
	// retentionDays=0 = 不启用 trash 语义（即使 enabled=true，BR-005/BR-012）
	const zeroRetention = { roots: c.roots, enabled: true, retentionDays: 0 };
	assert.equal(captureVerdict(path.join(c.fx.ws, "build.log"), zeroRetention), "disabled", "retentionDays=0 应 disabled（不启用语义）");
});

test("纯函数幂等：同输入同输出（两次调用一致）", (t) => {
	if (!captureVerdict) { t.skip("captureVerdict 未实现（骨架期）"); return; }
	const c = withFixture();
	t.after(c.restoreAll);
	const opts = { roots: c.roots, enabled: true, retentionDays: 7 };
	const p = path.join(c.fx.ws, "build.log");
	assert.equal(captureVerdict(p, opts), captureVerdict(p, opts), "同输入两次调用应同输出");
});
