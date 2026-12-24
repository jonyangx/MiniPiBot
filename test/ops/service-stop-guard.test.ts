/**
 * F15（BRD-046）回归：daemonStop 90s 等待后的强杀身份复核。
 *
 * 缺陷（审查报告 §3.2 F15）：daemonStop 入口做过一次 checkPidIdentity（228 行），但
 * 90s 轮询等待后 `if (isPidAlive(pid)) { … killTree(pid); }` 不再复核——等待期间目标
 * 退出且 pid 被无关进程复用时强杀误杀无辜进程；与本文件「身份不匹配绝不 kill」不变量
 * 相悖（update-recovery.ts:159 已有正确复核口径）。
 *
 * 修复契约：强杀前经 identitySafeToForceKill 再调 checkPidIdentity——mismatch/gone 跳过
 * 强杀（记日志 + 清 pid 文件如实报告）；unknown（旧格式 pid 文件）按既有语义放行。
 *
 * 测试形态：真实子进程（sleep）+ 平台单点 processIdentity 取真实身份写 pid 文件，
 * mismatch/gone/match/unknown 四态 + 结构回归（daemonStop 的 killTree 必须被身份复核
 * 守卫先行）。守卫导出在未修复代码上不存在 → RED。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";
import { fakeConfig } from "../helpers.ts";
import { processIdentity } from "../../src/infra/platform.ts";
import { identitySafeToForceKill, pidFilePath } from "../../src/ops/service.ts";

const SERVICE_TS = path.resolve(import.meta.dirname, "../../src/ops/service.ts");

/** POSIX 真实子进程（sleep 长驻）+ 其真实身份（darwin ps / linux /proc）。 */
function spawnSleeper(): { child: ChildProcess; identity: string } | undefined {
	const child = spawn("sleep", ["30"], { stdio: "ignore" });
	const pid = child.pid;
	if (pid === undefined) return undefined;
	const identity = processIdentity(pid);
	if (!identity) {
		child.kill("SIGKILL");
		return undefined;
	}
	return { child, identity };
}

function writePidFile(stateDir: string, pid: number, identity: string | undefined): void {
	writeFileSync(path.join(stateDir, "minipibot.pid"), identity ? `${pid} ${identity}` : String(pid));
}

test("F15 结构回归：daemonStop 的 killTree 必须被强杀前身份复核守卫先行", () => {
	const src = readFileSync(SERVICE_TS, "utf8");
	const start = src.indexOf("export async function daemonStop");
	const end = src.indexOf("/** LSB 约定", start);
	assert.ok(start > 0 && end > start, "daemonStop 定位");
	const body = src.slice(start, end);
	const guardAt = body.indexOf("identitySafeToForceKill");
	const killAt = body.indexOf("killTree(pid)");
	assert.ok(guardAt > -1, "daemonStop 应调用 identitySafeToForceKill 复核（强杀前身份复核）");
	assert.ok(killAt > guardAt, "身份复核必须先于 killTree");
});

test("F15：身份不匹配（pid 已被复用）→ 跳过强杀（返回 false）", { ...skipUnless(!isWindows, "POSIX 真实子进程 + ps/proc 探测") }, (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-stop-guard-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const sleeper = spawnSleeper();
	t.after(() => sleeper?.child.kill("SIGKILL"));
	assert.ok(sleeper, "sleep 子进程应存活且身份可探测");
	const { child, identity } = sleeper;
	const config = fakeConfig(state);
	// pid 文件记录的是「原进程」身份：与当前身份不同 = 复用形态
	writePidFile(state, child.pid!, `${identity.replace(/\s+/g, "_")}-stale`);
	assert.equal(identitySafeToForceKill(config, child.pid!), false, "mismatch → 跳过强杀");
});

test("F15：身份匹配（确是原进程）→ 允许强杀（返回 true）", { ...skipUnless(!isWindows, "POSIX 真实子进程 + ps/proc 探测") }, (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-stop-guard-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const sleeper = spawnSleeper();
	t.after(() => sleeper?.child.kill("SIGKILL"));
	assert.ok(sleeper);
	const { child, identity } = sleeper;
	const config = fakeConfig(state);
	writePidFile(state, child.pid!, identity.replace(/\s+/g, "_"));
	assert.equal(identitySafeToForceKill(config, child.pid!), true, "match → 可强杀");
});

test("F15：身份探测为空（目标已死/gone）→ 跳过强杀", { ...skipUnless(!isWindows, "POSIX 真实子进程 + ps/proc 探测") }, async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-stop-guard-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const sleeper = spawnSleeper();
	assert.ok(sleeper);
	const { child, identity } = sleeper;
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	child.kill("SIGKILL");
	await exited;
	// pid 文件仍是原身份；目标已死（身份探测为 null）→ gone → 跳过强杀
	const config = fakeConfig(state);
	writePidFile(state, child.pid!, identity.replace(/\s+/g, "_"));
	assert.equal(identitySafeToForceKill(config, child.pid!), false, "gone → 跳过强杀");
});

test("F15：旧格式 pid 文件（无身份）→ unknown 按既有语义放行", { ...skipUnless(!isWindows, "POSIX 真实子进程 + ps/proc 探测") }, (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-stop-guard-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const sleeper = spawnSleeper();
	t.after(() => sleeper?.child.kill("SIGKILL"));
	assert.ok(sleeper);
	const config = fakeConfig(state);
	writePidFile(state, sleeper.child.pid!, undefined);
	assert.equal(identitySafeToForceKill(config, sleeper.child.pid!), true, "unknown（旧格式）→ 放行（既有部署不阻塞）");
});
