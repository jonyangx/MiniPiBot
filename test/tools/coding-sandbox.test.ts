import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { hasCodingSandbox, linuxInvocation, runInCodingSandbox, sandboxMounts } from "../../tools/coding-sandbox.ts";
import { CodingWorkspace } from "../../src/infra/workspaces.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("a selected workspace is locked for the complete turn and released on failure", async (t) => {
	const dir = fixture(t);
	const state = path.join(dir, "state");
	const project = path.join(dir, "project");
	mkdirSync(state);
	mkdirSync(project);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project, state } }));
	const first = new CodingWorkspace(fakeConfig(state), "first");
	const second = new CodingWorkspace(fakeConfig(state), "second");
	assert.throws(() => first.select("state"), /状态目录/);
	assert.throws(() => first.select("unknown"), /未配置/);
	first.select("project");
	second.select("project");
	await assert.rejects(first.run(async () => {
		await assert.rejects(second.run(async () => assert.fail("second owner")), /已有任务运行/);
		throw new Error("test failure");
	}), /test failure/);
	assert.equal(await second.run(async () => "available"), "available");
});

test("isolated Bash runs build commands, clears env, and times out（Linux 另含外部读取隔离）", async (t) => {
	if (!hasCodingSandbox()) return t.skip("sandbox program is unavailable");
	const dir = fixture(t);
	const root = path.join(dir, "workspace");
	mkdirSync(root);
	writeFileSync(path.join(dir, "private.txt"), "private-content");
	const key = "MINIPIBOT_CODING_TEST_SECRET";
	process.env[key] = "private-env-value";
	t.after(() => { delete process.env[key]; });
	// Linux bwrap 含文件系统隔离（../private.txt 不可读）；macOS 降级直跑仅 cwd+env+超时边界。
	const outsideReadGuard = process.platform === "linux" ? 'if cat ../private.txt 2>/dev/null; then exit 8; fi;' : ':;';
	const output = await runInCodingSandbox(
		`test -z "\${${key}-}" && ${outsideReadGuard} printf 'passed' > result.txt && cat result.txt`,
		{ root: realpathSync(root), timeoutMs: 3000 },
	);
	assert.equal(output.code, 0, output.stderr);
	assert.equal(output.stdout, "passed");
	assert.equal(readFileSync(path.join(root, "result.txt"), "utf8"), "passed");
	await assert.rejects(runInCodingSandbox("sleep 20 & wait", { root: realpathSync(root), timeoutMs: 150 }), /超时/);
});

test("附加挂载形态：obsidian 只读 + /scratch 可写；bwrap 参数序列含对应 bind（Windows 上仅验证构造）", (t) => {
	const dir = fixture(t);
	const config = fakeConfig(path.join(dir, "state"));
	const mounts = sandboxMounts(config);
	assert.equal(mounts.length, 2);
	assert.deepEqual(mounts[0], { host: path.join(config.stateDir, "obsidian"), sandboxPath: "/obsidian", readOnly: true });
	assert.deepEqual(mounts[1], { host: path.join(config.stateDir, "tmp", "shared"), sandboxPath: "/scratch" });
	assert.ok(fs.existsSync(path.join(config.stateDir, "obsidian")), "obsidian 目录已创建");
	assert.ok(fs.existsSync(path.join(config.stateDir, "tmp", "shared")), "shared 目录已创建");
	// linuxInvocation 参数序列（export 供测试：在非 Linux 平台也验证构造逻辑）
	const args = linuxInvocation("true", { root: dir, timeoutMs: 1000, mounts });
	const obsidianIdx = args.indexOf("/obsidian");
	assert.ok(obsidianIdx > 0, "挂载点出现在 bwrap 参数中");
	assert.equal(args[obsidianIdx - 2], "--ro-bind", "obsidian 只读挂载（--ro-bind host /obsidian）");
	const scratchIdx = args.indexOf("/scratch");
	assert.ok(scratchIdx > 0);
	assert.equal(args[scratchIdx - 2], "--bind", "scratch 可写挂载（--bind host /scratch）");
	// 挂载点必须在 workspace bind 之后、外部引擎 bind 之前（顺序无关正确性，但保证 workspace 优先存在）
	// 非法挂载点被拒（防路径穿越/相对路径）
	assert.throws(() => linuxInvocation("true", { root: dir, timeoutMs: 1000, mounts: [{ host: dir, sandboxPath: "relative" }] }), /不合法/);
	assert.throws(() => linuxInvocation("true", { root: dir, timeoutMs: 1000, mounts: [{ host: dir, sandboxPath: "/a/../b" }] }), /不合法/);
});
