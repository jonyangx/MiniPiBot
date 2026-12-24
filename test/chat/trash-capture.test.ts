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
