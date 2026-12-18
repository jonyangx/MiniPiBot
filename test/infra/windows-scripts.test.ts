import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("package.json scripts 无 POSIX 内联环境变量与裸 sh 调用（BRD-032 R5）", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
	for (const [name, cmd] of Object.entries(pkg.scripts)) {
		assert.equal(/^[A-Z][A-Z0-9_]*=/.test(cmd), false, `npm script "${name}" 不能用 POSIX 内联 env 前缀: ${cmd}`);
		assert.equal(/^sh\s+/.test(cmd), false, `npm script "${name}" 不能直接调用 sh: ${cmd}`);
	}
});

test("Windows PowerShell 脚本具备 UTF-8 BOM 并满足关键契约（BRD-032 R5/D3）", () => {
	for (const rel of ["scripts/start.ps1", "scripts/install-windows.ps1"]) {
		const buf = fs.readFileSync(path.join(root, rel));
		assert.equal(buf[0], 0xef, `${rel} 缺少 UTF-8 BOM 首字节`);
		assert.equal(buf[1], 0xbb, `${rel} 缺少 UTF-8 BOM 次字节`);
		assert.equal(buf[2], 0xbf, `${rel} 缺少 UTF-8 BOM 末字节`);
	}
	const startPs1 = fs.readFileSync(path.join(root, "scripts", "start.ps1"), "utf8");
	assert.match(startPs1, /Request-GracefulStop/, "start.ps1 必须优先走控制通道优雅关停");
	assert.match(startPs1, /boot-guard\.mjs/, "start.ps1 必须接入跨平台 boot-guard.mjs");

	const installPs1 = fs.readFileSync(path.join(root, "scripts", "install-windows.ps1"), "utf8");
	assert.match(installPs1, /git@github\.com:jonyangx\/MiniPiBot\.git/, "D3：默认保持 SSH 仓库地址");
	assert.match(installPs1, /\$RepoUrl/, "支持 -RepoUrl 覆盖仓库地址");
	assert.match(installPs1, /\$minor\s+-ge\s+19/, "必须校验 Node >= 22.19");
	assert.match(installPs1, /MINIPIBOT_STATE_DIR/, "必须尊重 MINIPIBOT_STATE_DIR");
	assert.match(installPs1, /pi.*install/, "必须执行 pi install");
	assert.match(installPs1, /\$LASTEXITCODE/, "原生命令必须校验 $LASTEXITCODE");
});

test("scripts/dev-deps.mjs: worktree 锁一致时借用 node_modules（Windows junction / POSIX symlink）", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-devdeps-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const mainCheckout = path.join(dir, "main");
	const wtCheckout = path.join(dir, "wt");
	for (const co of [mainCheckout, wtCheckout]) {
		fs.mkdirSync(path.join(co, "src"), { recursive: true });
		fs.mkdirSync(path.join(co, "scripts"), { recursive: true });
		fs.writeFileSync(path.join(co, "package.json"), '{"name":"minipibot"}');
		fs.writeFileSync(path.join(co, "package-lock.json"), '{"lockfileVersion":3}');
	}
	fs.mkdirSync(path.join(mainCheckout, "node_modules", "demo"), { recursive: true });
	fs.writeFileSync(path.join(mainCheckout, "node_modules", "demo", "index.js"), "export const ok = 1;\n");
	fs.copyFileSync(path.join(root, "scripts", "dev-deps.mjs"), path.join(wtCheckout, "scripts", "dev-deps.mjs"));

	const res = spawnSync(process.execPath, [path.join(wtCheckout, "scripts", "dev-deps.mjs")], {
		cwd: wtCheckout,
		env: { ...process.env, MINIPIBOT_DEPS_CHECKOUT: mainCheckout },
		encoding: "utf8",
	});
	assert.equal(res.status, 0, res.stderr || res.stdout);
	const nm = path.join(wtCheckout, "node_modules");
	assert.equal(fs.lstatSync(nm).isSymbolicLink(), true);
	assert.equal(fs.existsSync(path.join(nm, "demo", "index.js")), true);
});

test("scripts/dev.mjs: 非数字 MINIPIBOT_CHAT_SLOT 返回退出码 2（BRD-032 R5）", () => {
	const res = spawnSync(process.execPath, [path.join(root, "scripts", "dev.mjs"), "--help"], {
		cwd: root,
		env: { ...process.env, MINIPIBOT_CHAT_SLOT: "abc" },
		encoding: "utf8",
	});
	assert.equal(res.status, 2);
	assert.match(res.stderr, /纯数字/);
});
