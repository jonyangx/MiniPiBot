import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { uninstallRuntime, withRuntimeLock } from "../../src/ops/pi-runtime.ts";
import { currentRuntime, loadSdk, managedExtensionPaths, pruneOldRuntimes, SDK_PACKAGE } from "../../src/infra/sdk.ts";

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

test("卸载只移除私有运行时和扩展，保留会话、记忆和凭据", (t) => {
	const dir = stateDir(t);
	for (const folder of ["runtime", "extensions", "sessions", "memories", ".pi"]) fs.mkdirSync(path.join(dir, folder));
	for (const file of ["sessions/chat.jsonl", "memories/MEMORY.md", ".pi/auth.json", ".env"]) {
		fs.writeFileSync(path.join(dir, file), "preserved");
	}
	uninstallRuntime(dir);
	assert.deepEqual(fs.readdirSync(dir).sort(), [".env", ".pi", "memories", "sessions"]);
	assert.equal(fs.readFileSync(path.join(dir, ".pi", "auth.json"), "utf8"), "preserved");
});

test("更新或安装期间同状态目录拒绝另一项修改，失败后释放锁", async (t) => {
	const dir = stateDir(t);
	await assert.rejects(withRuntimeLock(dir, async () => {
		await assert.rejects(withRuntimeLock(dir, async () => {}), /在进行/);
		throw new Error("update failed");
	}), /update failed/);
	assert.equal(await withRuntimeLock(dir, async () => "ok"), "ok");
});
