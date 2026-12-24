/**
 * F5（BRD-047）回归：bin/minipibot.js shim 的 Node 版本守卫行为测试。
 *
 * 缺陷（审查报告 §3.1 F5）：shim 直接以 `--experimental-strip-types` 拉起 src/——
 * Node <22.6 无该 flag（报晦涩 "bad option"）、22.6–22.18 strip-types 语义不完整，
 * 而 engines 仅在 npm install 时告警（npm i -g 甚至不告警），用户第一入口拿到的是
 * 与版本无关的语法错误堆栈。
 *
 * 修复契约：shim 头部守卫在任何子进程拉起之前执行；major.minor 不满足
 * `>22 || ==22 && >=19`（engines: >=22.19.0）时输出一行明确版本要求后 exit 1。
 * 版本注入口径：MINIPIBOT_TEST_NODE_VERSION（测试专用，同 MINIPIBOT_TEST_SDK 先例）——
 * 无法在本机安装真旧 Node，以注入版本驱动守卫路径实跑 shim 本体（spawn 真实
 * process.execPath，不 mock 命令本身）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHIM = path.join(PROJECT_ROOT, "bin", "minipibot.js");

function runShim(fakeNodeVersion: string | undefined) {
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (fakeNodeVersion === undefined) delete env.MINIPIBOT_TEST_NODE_VERSION;
	else env.MINIPIBOT_TEST_NODE_VERSION = fakeNodeVersion;
	return spawnSync(process.execPath, [SHIM, "--version"], {
		cwd: PROJECT_ROOT,
		encoding: "utf8",
		timeout: 60_000,
		env,
	});
}

test("F5：注入版本 22.5.0（<22.6 无 strip-types flag）→ 明确报错 exit 1（不再晦涩堆栈）", () => {
	const res = runShim("22.5.0");
	assert.equal(res.status, 1, `旧 Node 应被守卫拒绝（缺陷形态：无守卫直接拉起 CLI）。stdout: ${res.stdout}`);
	assert.match(res.stderr ?? "", /22\.19/, `报错应明确 >=22.19.0 门槛，stderr: ${res.stderr}`);
	assert.match(res.stderr ?? "", /22\.5\.0/, `报错应带当前版本，stderr: ${res.stderr}`);
	assert.ok(!(res.stdout ?? "").includes("minipibot"), "守卫拒绝时不应继续拉起 CLI");
});

test("F5：注入版本 22.18.9（边界下沿）→ exit 1", () => {
	const res = runShim("22.18.9");
	assert.equal(res.status, 1, `22.18.9 应被守卫拒绝。stdout: ${res.stdout}`);
	assert.match(res.stderr ?? "", /22\.19/, `报错应明确 >=22.19.0 门槛，stderr: ${res.stderr}`);
});

test("F5：注入版本 22.19.0（边界上沿）→ 照常拉起 CLI --version exit 0（放行面不扩大）", () => {
	const res = runShim("22.19.0");
	assert.equal(res.status, 0, `22.19.0 应判定就绪照常拉起。stderr: ${res.stderr}`);
	assert.match(res.stdout ?? "", /minipibot/, "应输出 CLI --version 结果");
});

test("F5：注入版本 24.3.1 → 照常拉起 CLI --version exit 0", () => {
	const res = runShim("24.3.1");
	assert.equal(res.status, 0, `24.3.1 应判定就绪照常拉起。stderr: ${res.stderr}`);
	assert.match(res.stdout ?? "", /minipibot/, "应输出 CLI --version 结果");
});

test("F5：注入版本非法串（NaN 防御）→ exit 1 明确报错", () => {
	const res = runShim("not-a-version");
	assert.equal(res.status, 1, `非法版本串应按不满足处理。stdout: ${res.stdout}`);
	assert.match(res.stderr ?? "", /22\.19/, `报错应明确 >=22.19.0 门槛，stderr: ${res.stderr}`);
});
