import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { activateRuntimePointer, classifySources, installRuntime, localConflicts, npmInvocation, resolveDependencies, runtimeReport, stageRuntimePointer, uninstallRuntime, verifyExtensions, withRuntimeLock } from "../../src/ops/pi-runtime.ts";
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
	assert.equal(pruneOldRuntimes(dir, old), 0, "在途自修事务引用的基线仍可用于回滚");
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

test("安装锁可在持有进程异常退出后重新获得", async (t) => {
	const dir = stateDir(t);
	const runtime = new URL("../../src/ops/pi-runtime.ts", import.meta.url).href;
	const dead = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
		const { withRuntimeLock } = await import(${JSON.stringify(runtime)});
		await withRuntimeLock(process.argv[1], async () => process.exit(42));
	`, dir], { encoding: "utf8" });
	assert.equal(dead.status, 42, dead.stderr);
	assert.equal(await withRuntimeLock(dir, async () => "recovered"), "recovered");
	assert.equal(fs.existsSync(path.join(dir, ".pi-runtime.lock")), false);
});

test("刷新已安装本地目录扩展，缓存清理失败不否定已就绪的运行时", async (t) => {
	const dir = stateDir(t);
	const npm = npmInvocation();
	const makePackage = (name: string, version: string, exports: string[]): string => {
		const pkg = path.join(dir, name, version);
		fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version, main: "dist/index.js", type: "module" }));
		fs.writeFileSync(path.join(pkg, "dist/index.js"), exports.map((key) => `export function ${key}() {}`).join("\n"));
		return pkg;
	};
	const sdkExports = ["createAgentSession", "ModelRuntime", "ModelRegistry", "SessionManager", "SettingsManager", "DefaultResourceLoader"];
	const sdk = makePackage(SDK_PACKAGE, "1.0.0", sdkExports);
	const nextSdk = makePackage(SDK_PACKAGE, "2.0.0", sdkExports);
	const memory = makePackage(MEMORY_PACKAGE, "1.0.0", ["MemoryStore", "createMemoryTools", "createExtractionRunner"]);
	const extension = makePackage("demo-ext", "1.0.0", ["activate"]);
	const sdkSpec = (pkg: string): string => {
		const result = spawnSync(npm.cmd, [...npm.preArgs, "pack", "--offline", "--ignore-scripts", "--silent", "--cache", path.join(dir, "pack-cache"), "--pack-destination", dir], { cwd: pkg, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return `file:${path.join(dir, result.stdout.trim())}`;
	};
	const manifest = path.join(dir, "manifest.json");
	const memorySpec = sdkSpec(memory);
	fs.writeFileSync(manifest, JSON.stringify({ [SDK_PACKAGE]: sdkSpec(sdk), [MEMORY_PACKAGE]: memorySpec }));
	await installRuntime(dir, { manifest, sources: [extension] });
	const previous = currentRuntime(dir);
	// 装配级断言（2026-12-21 /update E404 实发，公司镜像缺 @amaster.ai scope）：
	// stage 必须钉死清单公共 scope 的 packument 来源，机器 registry 漂移不得改变运行时解析。
	assert.match(
		fs.readFileSync(path.join(previous!, ".npmrc"), "utf8"),
		/^@amaster\.ai:registry=https:\/\/registry\.npmjs\.org\/$/m,
	);
	fs.writeFileSync(manifest, JSON.stringify({ [SDK_PACKAGE]: sdkSpec(nextSdk), [MEMORY_PACKAGE]: memorySpec }));
	const remove = fs.rmSync.bind(fs);
	const cleanup = t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
		if (target === path.join(dir, "runtime", "cache")) throw new Error("cache busy");
		return remove(target, options);
	});
	try {
		assert.match(await installRuntime(dir, { manifest, update: true }), /demo-ext@1.0.0/);
		const release = currentRuntime(dir)!;
		assert.notEqual(release, previous);
		assert.equal(fs.lstatSync(path.join(release, "node_modules", "demo-ext")).isSymbolicLink(), false);
	} finally { cleanup.mock.restore(); }
});

// —— Windows 兼容修复：npmInvocation（不经 shell 直启 npm）与 current 指针（junction 暂存 + 激活兜底）——

function pointerRoot(t: TestContext): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-pointer-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

function stageRelease(root: string, marker: string): string {
	const releases = path.join(root, "releases");
	fs.mkdirSync(releases, { recursive: true });
	const stage = fs.mkdtempSync(path.join(releases, "release-"));
	fs.writeFileSync(path.join(stage, "marker.txt"), marker);
	return stage;
}

test("npmInvocation 平台形态：win32 经 node 直跑 npm-cli.js，POSIX 维持 npm", () => {
	const npm = npmInvocation();
	if (process.platform === "win32") {
		// Node 自 CVE-2024-27980 起禁止无 shell 直启 .cmd/.bat（Windows 的 npm 即 npm.cmd），
		// 必须以当前 node 直跑随发行版自带的 npm-cli.js，全程不经 shell。
		assert.equal(npm.cmd, process.execPath);
		assert.equal(npm.preArgs.length, 1);
		assert.ok(path.isAbsolute(npm.preArgs[0]));
		assert.ok(npm.preArgs[0].endsWith("npm-cli.js"));
		assert.ok(fs.existsSync(npm.preArgs[0]));
	} else {
		assert.equal(npm.cmd, "npm");
		assert.deepEqual(npm.preArgs, []);
	}
});

test("current 指针首次激活：暂存链接 rename 为 current 且指向 stage", (t) => {
	const root = pointerRoot(t);
	const stage = stageRelease(root, "release-1");
	const pointer = path.join(root, ".current-next-1");
	stageRuntimePointer(root, stage, pointer);
	assert.ok(fs.existsSync(pointer));
	assert.equal(fs.lstatSync(pointer).isSymbolicLink(), true, "暂存指针必须是链接（win32 为 junction）");
	activateRuntimePointer(root, pointer);
	const current = path.join(root, "current");
	assert.ok(fs.existsSync(current));
	assert.equal(fs.realpathSync(current), fs.realpathSync(stage));
	assert.equal(fs.existsSync(pointer), false, "激活后暂存指针应已就位为 current");
});

test("current 指针替换（更新路径）：新链接生效，旧 release 内容不被删除波及", (t) => {
	const root = pointerRoot(t);
	const stage1 = stageRelease(root, "release-1");
	const stage2 = stageRelease(root, "release-2");
	const current = path.join(root, "current");
	const pointer1 = path.join(root, ".current-next-1");
	stageRuntimePointer(root, stage1, pointer1);
	activateRuntimePointer(root, pointer1);
	assert.equal(fs.realpathSync(current), fs.realpathSync(stage1));
	const pointer2 = path.join(root, ".current-next-2");
	stageRuntimePointer(root, stage2, pointer2);
	activateRuntimePointer(root, pointer2);
	assert.equal(fs.realpathSync(current), fs.realpathSync(stage2));
	// 链接替换只删链接本身，绝不递归旧 release 内容（Windows junction 移除安全性的关键断言）。
	assert.equal(fs.readFileSync(path.join(stage1, "marker.txt"), "utf8"), "release-1");
	assert.ok(fs.existsSync(stage1));
});

test("current 被真实目录占据时激活被拒：真实目录及其内容原样保留", (t) => {
	const root = pointerRoot(t);
	const stage = stageRelease(root, "next-release");
	const current = path.join(root, "current");
	fs.mkdirSync(current);
	fs.writeFileSync(path.join(current, "real.txt"), "operator-data");
	const pointer = path.join(root, ".current-next");
	stageRuntimePointer(root, stage, pointer);
	// win32：rename EPERM 后 lstat 发现旧 current 非链接 → 显式拒绝；POSIX：rename 覆盖
	// 真实目录同样失败（ENOTDIR/EISDIR 一类）。两平台都不得删除真实目录内容。
	assert.throws(() => activateRuntimePointer(root, pointer), /EPERM|EEXIST|ENOTEMPTY|EISDIR|ENOTDIR|无法替换|不是/);
	assert.equal(fs.lstatSync(current).isDirectory(), true, "真实目录不得被删除");
	assert.equal(fs.lstatSync(current).isSymbolicLink(), false, "真实目录不得被替换成链接");
	assert.equal(fs.readFileSync(path.join(current, "real.txt"), "utf8"), "operator-data");
});

test("classifySources: Windows 相对路径（.\\ ..\\ ~\\）与盘符路径按本地路径分支处理（BRD-032 R3）", () => {
	for (const spec of [".\\nonexistent-win-pkg", "..\\nonexistent-win-pkg", "~\\nonexistent-win-pkg", "C:\\nonexistent-win-pkg"]) {
		assert.throws(() => classifySources([spec]), /本地扩展路径不存在/, `${spec} 应走本地路径分支而非 npm 包名`);
	}
});
