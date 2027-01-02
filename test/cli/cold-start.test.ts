import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const loaderAbsPath = path.join(repoRoot, "test", "helpers", "forbid-heavy.mjs");
const loaderUrl = pathToFileURL(loaderAbsPath).href;

function makeTmpDir(t: TestContext, prefix = "mpb-cold-start-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function runCliWithGuard(args: string[], stateDir: string) {
	return spawnSync(
		process.execPath,
		["--experimental-strip-types", "--import", loaderUrl, "src/cli/index.ts", ...args],
		{
			cwd: repoRoot,
			encoding: "utf8",
			env: { ...process.env, MINIPIBOT_STATE_DIR: stateDir },
			timeout: 30_000,
		},
	);
}

test("cold-start: --version exits 0 without loading heavy modules", (t) => {
	const stateDir = makeTmpDir(t);
	const res = runCliWithGuard(["--version"], stateDir);
	assert.equal(res.status, 0, `stderr: ${res.stderr}`);
	assert.match(res.stdout, /minipibot/);
});

test("cold-start: help exits 0 without loading heavy modules", (t) => {
	const stateDir = makeTmpDir(t);
	const res = runCliWithGuard(["help"], stateDir);
	assert.equal(res.status, 0, `stderr: ${res.stderr}`);
});

test("cold-start: --json memory status exits 0 with valid JSON ok:true", (t) => {
	const stateDir = makeTmpDir(t);
	const res = runCliWithGuard(["--json", "memory", "status"], stateDir);
	assert.equal(res.status, 0, `stderr: ${res.stderr}`);
	const parsed = JSON.parse(res.stdout) as { ok?: boolean };
	assert.equal(parsed.ok, true);
});

test("cold-start: --json job list exits 0 without loading heavy modules", (t) => {
	const stateDir = makeTmpDir(t);
	const res = runCliWithGuard(["--json", "job", "list"], stateDir);
	assert.equal(res.status, 0, `stderr: ${res.stderr}`);
	const parsed = JSON.parse(res.stdout) as { ok?: boolean };
	assert.equal(parsed.ok, true);
});

test("cold-start: BRD-059 只读入口（runlog/review）不加载 Pi SDK 等重模块", (t) => {
	const stateDir = makeTmpDir(t);
	// runlog：无事件时的空态路径（纯读 runs/ 目录）；review audit：无回执的空报告路径。
	const runlog = runCliWithGuard(["runlog", "list"], stateDir);
	assert.equal(runlog.status, 0, `stderr: ${runlog.stderr}`);
	assert.match(runlog.stdout, /暂无 run 事件日志|run 事件日志/);
	const review = runCliWithGuard(["review", "audit"], stateDir);
	assert.equal(review.status, 0, `stderr: ${review.stderr}`);
	assert.match(review.stdout, /暂无评审回执|评审回执体检/);
});

test("cold-start: positive control rejects forbidden heavy module import", (t) => {
	const tmpDir = makeTmpDir(t, "mpb-cold-start-probe-");
	const probePath = path.join(tmpDir, "probe.mjs");
	fs.writeFileSync(probePath, 'import "@modelcontextprotocol/sdk/server/mcp.js";\n', "utf8");

	const res = spawnSync(
		process.execPath,
		["--experimental-strip-types", "--import", loaderUrl, probePath],
		{
			cwd: repoRoot,
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	assert.notEqual(res.status, 0, "expected guard to abort import of heavy module");
	assert.match(res.stderr, /\[cold-start\]/);
});

test("cold-start: dist/minipibot --version inherits guard via NODE_OPTIONS", (t) => {
	// dist/minipibot 是 gitignore 的构建产物——fresh clone 未跑 build:bin 时跳过（本机开发常态已构建）。
	const distBin = path.join(repoRoot, "dist", "minipibot");
	if (!fs.existsSync(distBin)) {
		t.skip("dist/minipibot 未构建（先跑 npm run build:bin）");
		return;
	}
	const res = spawnSync(
		process.execPath,
		[distBin, "--version"],
		{
			cwd: repoRoot,
			encoding: "utf8",
			env: { ...process.env, NODE_OPTIONS: `--import ${loaderUrl}` },
			timeout: 30_000,
		},
	);
	assert.equal(res.status, 0, `stderr: ${res.stderr}`);
	const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
	assert.ok(res.stdout.startsWith(`minipibot ${version} ·`), res.stdout);
});
