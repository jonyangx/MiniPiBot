import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { classifySources, localConflicts, resolveDependencies, runtimeReport, uninstallRuntime, verifyExtensions, withRuntimeLock } from "../../src/ops/pi-runtime.ts";
import { currentRuntime, loadSdk, managedExtensionPaths, MEMORY_PACKAGE, pruneOldRuntimes, SDK_PACKAGE } from "../../src/infra/sdk.ts";

function stateDir(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-runtime-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function release(dir: string, name: string): string {
	const root = path.join(dir, "runtime", "releases", name);
	const pkg = path.join(root, "node_modules", SDK_PACKAGE);
	fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
	fs.mkdirSync(path.join(root, "node_modules", "test-extension"));
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { [SDK_PACKAGE]: "1.6.1", "test-extension": "1.0.0" } }));
	fs.writeFileSync(path.join(pkg, "package.json"), '{"type":"module"}');
	fs.writeFileSync(path.join(pkg, "dist", "index.js"), `export const version = ${JSON.stringify(name)};`);
	return root;
}

function activate(dir: string, name: string): void {
	const root = path.join(dir, "runtime");
	const next = path.join(root, "next");
	fs.symlinkSync(path.join("releases", name), next);
	fs.renameSync(next, path.join(root, "current"));
}

test("SDK 与托管扩展都从启动时选定的私有版本加载", async (t) => {
	const dir = stateDir(t);
	const oldEnv = process.env.PI_CODING_AGENT_DIR;
	t.after(() => {
		if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldEnv;
	});
	process.env.PI_CODING_AGENT_DIR = path.join(dir, "global");
	const first = release(dir, "first");
	release(dir, "second");
	activate(dir, "first");
	const sdk = await loadSdk(dir);
	assert.equal(Reflect.get(sdk, "version"), "first");
	assert.equal(process.env.PI_CODING_AGENT_DIR, path.join(dir, ".pi"));
	activate(dir, "second");
	assert.equal(path.basename(currentRuntime(dir)!), "second");
	assert.equal(await loadSdk(dir), sdk);
	assert.deepEqual(managedExtensionPaths(dir), [path.join(fs.realpathSync(first), "node_modules", "test-extension")]);
});

test("启动时清理未使用的旧版本，仍被会话占用的版本保留到下次启动", async (t) => {
	const dir = stateDir(t);
	const old = release(dir, "release-a12345");
	const unused = release(dir, "release-b12345");
	const next = release(dir, "release-c12345");
	const unmanaged = release(dir, "backup");
	activate(dir, path.basename(old));
	const sdk = new URL("../../src/infra/sdk.ts", import.meta.url).href;
	const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
		const { loadSdk } = await import(${JSON.stringify(sdk)});
		await loadSdk(process.argv[1]);
		console.log('ready');
		process.stdin.resume();
	`, dir], { stdio: ["pipe", "pipe", "inherit"] });
	const exited = once(child, "exit");
	t.after(async () => { child.stdin.end(); await exited; });
	const [output] = await Promise.race([
		once(child.stdout, "data"),
		exited.then(([code]) => assert.fail(`SDK 探测子进程提前退出：${code}`)),
	]);
	assert.equal(String(output).trim(), "ready");

	activate(dir, path.basename(next));
	assert.equal(pruneOldRuntimes(dir), 1);
	assert.equal(fs.existsSync(unused), false);
	assert.ok(fs.existsSync(old));
	assert.ok(fs.existsSync(next));
	assert.ok(fs.existsSync(unmanaged));

	child.stdin.end();
	assert.deepEqual(await exited, [0, null]);
	assert.ok(fs.existsSync(old));
	assert.equal(pruneOldRuntimes(dir), 1);
	assert.equal(fs.existsSync(old), false);
	assert.ok(fs.existsSync(next));
});

test("缺少私有运行时时提示安装", async (t) => {
	const dir = stateDir(t);
	const fallback = process.env.MINIPIBOT_TEST_SDK;
	delete process.env.MINIPIBOT_TEST_SDK;
	t.after(() => { if (fallback !== undefined) process.env.MINIPIBOT_TEST_SDK = fallback; });
	await assert.rejects(loadSdk(dir), /minipibot pi install/);
});

test("外部运行时链接被拒绝", (t) => {
	const dir = stateDir(t);
	const external = stateDir(t);
	fs.mkdirSync(path.join(dir, "runtime"));
	fs.symlinkSync(external, path.join(dir, "runtime", "current"));
	assert.throws(() => currentRuntime(dir), /必须指向/);
});

test("卸载移除私有运行时，保留 extensions/ 手放扩展与会话、记忆、凭据（BRD-002 R4）", (t) => {
	const dir = stateDir(t);
	for (const folder of ["runtime", "extensions", "sessions", "memories", ".pi"]) fs.mkdirSync(path.join(dir, folder));
	for (const file of ["sessions/chat.jsonl", "memories/MEMORY.md", ".pi/auth.json", ".env", "extensions/my-ext.ts"]) {
		fs.writeFileSync(path.join(dir, file), "preserved");
	}
	uninstallRuntime(dir);
	assert.deepEqual(fs.readdirSync(dir).sort(), [".env", ".pi", "extensions", "memories", "sessions"]);
	assert.equal(fs.readFileSync(path.join(dir, ".pi", "auth.json"), "utf8"), "preserved");
	assert.equal(fs.readFileSync(path.join(dir, "extensions", "my-ext.ts"), "utf8"), "preserved");
});

test("BRD-002 R1：来源分类——registry 与本地路径；URL/缺失路径/坏形态拒", (t) => {
	const dir = stateDir(t);
	const pkg = path.join(dir, "my-ext");
	fs.mkdirSync(pkg);
	fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"my-ext"}');
	const tgz = path.join(dir, "packed.tgz");
	fs.writeFileSync(tgz, "");
	const { registry, localPaths } = classifySources([
		"npm:@scope/ext@^1.2",
		"plain-pkg",
		pkg,
		`file:${tgz}`,
	]);
	assert.deepEqual(registry, { "@scope/ext": "^1.2", "plain-pkg": "latest" });
	assert.deepEqual(localPaths, [pkg, tgz]);
	assert.throws(() => classifySources(["https://example.com/x.tgz"]), /URL/);
	assert.throws(() => classifySources(["git+ssh://example.com/a/b"]), /URL/);
	assert.throws(() => classifySources([path.join(dir, "missing")]), /不存在/);
	assert.throws(() => classifySources([dir]), /package\.json/);
	const txt = path.join(dir, "readme.txt");
	fs.writeFileSync(txt, "x");
	assert.throws(() => classifySources([txt]), /tarball/);
});

test("BRD-002：依赖合成——合并剔除、SDK/memory 不可移除、未知移除列出可移除项", () => {
	const baseline = { [SDK_PACKAGE]: "1.6.1", [MEMORY_PACKAGE]: "^0.1.42" };
	const merged = resolveDependencies(
		{ [SDK_PACKAGE]: "1.6.1", [MEMORY_PACKAGE]: "^0.1.42", "old-ext": "file:./old" },
		baseline,
		{ "new-ext": "^2.0" },
		["old-ext"],
	);
	assert.deepEqual(merged, { [SDK_PACKAGE]: "1.6.1", [MEMORY_PACKAGE]: "^0.1.42", "new-ext": "^2.0" });
	assert.throws(() => resolveDependencies(baseline, baseline, {}, [SDK_PACKAGE]), /清单管理/);
	assert.throws(() => resolveDependencies({ "a": "1.0.0" }, baseline, {}, ["nope"]), /可移除/);
	assert.throws(() => resolveDependencies({}, baseline, { [SDK_PACKAGE]: "9.9.9" }), /清单管理/);
});

test("BRD-002 R1：本地包覆盖 registry 包名即冲突；本地→本地为升级不拦", () => {
	const declared = { "shared-name": "1.2.3", "prev-local": "file:./prev", "pure": "^1.0" };
	const staged = { "shared-name": "file:/tmp/shared", "prev-local": "file:./next", "pure": "1.0.0" };
	assert.deepEqual(localConflicts(declared, staged), ["shared-name"]);
});

test("BRD-002 R6：报告带来源与漂移标记；file: 规格进依赖清单合法", (t) => {
	const dir = stateDir(t);
	const root = path.join(dir, "runtime", "releases", "release-abc123");
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: {
		[SDK_PACKAGE]: "1.6.1", "local-ext": "file:./my-ext", "range-ext": "^1.2", "latest-ext": "latest", "pin-ext": "2.3.3",
	} }));
	for (const [name, version] of [[SDK_PACKAGE, "1.6.1"], ["local-ext", "3.1.4"], ["range-ext", "1.4.1"], ["latest-ext", "5.5.0"], ["pin-ext", "2.3.3"]] as const) {
		const pkg = path.join(root, "node_modules", name);
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version }));
	}
	const report = runtimeReport(root);
	assert.match(report, /local-ext@3\.1\.4（本地）/);
	assert.match(report, /range-ext@1\.4\.1（范围，更新时可能漂移）/);
	assert.match(report, /latest-ext@5\.5\.0（范围，更新时可能漂移）/);
	assert.match(report, /pin-ext@2\.3\.3/);
	assert.doesNotMatch(report, /pin-ext@2\.3\.3（/);
});

test("BRD-002 R2：扩展冒烟——健康包通过、坏包指名报错", async (t) => {
	const dir = stateDir(t);
	for (const [name, body] of [["good-ext", "export const ok = 1;"], ["bad-ext", "throw new Error('boom at import');"]] as const) {
		const pkg = path.join(dir, "node_modules", name);
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, type: "module", main: "index.js" }));
		fs.writeFileSync(path.join(pkg, "index.js"), body);
	}
	await verifyExtensions(dir, ["good-ext"], { ...process.env });
	await assert.rejects(verifyExtensions(dir, ["good-ext", "bad-ext"], { ...process.env }), /bad-ext.*boom at import/);
});

test("BRD-002 R2：裸 TS 入口给定向指引（Node 拒绝 node_modules 下的类型剥离，无 flag 可解）", async (t) => {
	const dir = stateDir(t);
	const pkg = path.join(dir, "node_modules", "ts-ext");
	fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "ts-ext", type: "module", main: "index.ts" }));
	fs.writeFileSync(path.join(pkg, "index.ts"), "export const ok: number = 1;");
	await assert.rejects(verifyExtensions(dir, ["ts-ext"], { ...process.env }), /TypeScript 源码.*index\.ts/s);
});

test("BRD-002 R1：--install-links 把 file: 目录依赖解出真实副本（防逃逸守卫可通过）", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-filedeps-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const app = path.join(dir, "app");
	const pkg = path.join(dir, "src-pkg");
	fs.mkdirSync(app);
	fs.mkdirSync(pkg);
	fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "demo-ext", version: "1.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(pkg, "index.js"), "export const ok = 1;");
	fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "app", version: "1.0.0", private: true }));
	// 不加 --install-links 时 npm 对 file: 目录依赖建符号链接——realpath 越出 node_modules，
	// 触发 runtimePackageDir 防逃逸拒绝（用户实测 "Pi 包超出私有运行时目录"）。
	const run = spawnSync("npm", ["install", "--install-links", "--no-audit", "--no-fund", "--save", pkg], {
		cwd: app, encoding: "utf8", shell: process.platform === "win32",
	});
	assert.equal(run.status, 0, run.stderr);
	const installed = path.join(app, "node_modules", "demo-ext");
	assert.equal(fs.lstatSync(installed).isSymbolicLink(), false, "必须是解出的真实目录而非符号链接");
	assert.ok(fs.realpathSync(installed).startsWith(fs.realpathSync(app)), "realpath 留在 node_modules 内（防逃逸守卫可通过）");
	const deps = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).dependencies as Record<string, string>;
	assert.match(deps["demo-ext"], /^file:/);
	assert.match(deps["demo-ext"], /src-pkg/);
});

test("更新或安装期间同状态目录拒绝另一项修改，失败后释放锁", async (t) => {
	const dir = stateDir(t);
	await assert.rejects(withRuntimeLock(dir, async () => {
		await assert.rejects(withRuntimeLock(dir, async () => {}), /在进行/);
		throw new Error("update failed");
	}), /update failed/);
	assert.equal(await withRuntimeLock(dir, async () => "ok"), "ok");
});
