/**
 * F8（BRD-048）回归：scripts/start.sh restart 成功信息的 pid 归属（stub 实跑）。
 *
 * 缺陷（审查报告 §3.1 F8）：restart 分支 `stop && start && printf '✅ …（PID %s）' "$pid"`
 * 依赖 POSIX sh 函数全局变量耦合——`$pid` 是否为新值取决于 start() 是否走到 `pid=$!`
 * （stop 先把 $pid 写成旧值；start 若因「已在运行」提前 return，打印值来自共享变量而非
 * 本次动作）。成功行的 pid 与「新拉起进程」之间没有绑定保证，属结构性脆弱。
 *
 * 修复契约：重启成功信息由 start() 自身输出（带 restart 标签调用，在 `pid=$!` 处打印，
 * pid 恒为新拉起进程真实值）——restart 分支不再引用共享 $pid，重启模式不再出现
 * start() 成功行 + restart 分支行的双 pid 行；「已在运行」提前 return 形态打印
 * pid_file 校验通过的存活进程 pid（并发竞态下同样真实）。
 *
 * 测试以 stub 环境实跑 start.sh（stub 可执行文件向 marker 写入自身 $$，4s 后自行退出；
 * 超稳定窗口存活），断言重启成功行打印的 pid == marker 记录的新进程真实 pid。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { hasUnixShell, isWindows, skipUnless } from "../helpers.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const START_SH = path.join(PROJECT_ROOT, "scripts", "start.sh");

interface RestartFixture {
	root: string;
	stateDir: string;
	marker: string;
	pidFile: string;
	run: (args: string[]) => { status: number | null; stdout: string; stderr: string };
}

function makeFixture(t: TestContext): RestartFixture {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const scriptsDir = path.join(root, "scripts");
	const stateDir = path.join(root, "state");
	mkdirSync(scriptsDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	copyFileSync(START_SH, path.join(scriptsDir, "start.sh"));

	const marker = path.join(root, "spawned-pids.marker");
	const bin = path.join(scriptsDir, "stub.bin");
	writeFileSync(bin, "#!/bin/sh\nprintf '%s\\n' \"$$\" >> \"$MINIPIBOT_RESTART_MARKER\"\nsleep 4\n");
	chmodSync(bin, 0o755);

	const run = (args: string[]) => {
		const res = spawnSync("/bin/sh", [path.join(scriptsDir, "start.sh"), ...args], {
			cwd: root,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				MINIPIBOT_STATE_DIR: stateDir,
				MINIPIBOT_COMPILED_EXECUTABLE: bin,
				MINIPIBOT_RESTART_MARKER: marker,
			},
		});
		return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
	};
	return { root, stateDir, marker, pidFile: path.join(stateDir, "launcher.pid"), run };
}

/** 与 start.sh process_identity 同口径：ps 输出去掉首个 stat 词段（identity 可含空格）。 */
function processIdentity(pid: number): string {
	const entry = spawnSync("ps", ["-p", String(pid), "-o", "stat=", "-o", "lstart=", "-o", "comm="], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C" },
	}).stdout ?? "";
	const trimmed = entry.trim();
	const sp = trimmed.indexOf(" ");
	assert.ok(sp > 0, `ps 输出异常: ${entry}`);
	return trimmed.slice(sp + 1);
}

/** 拉起一个存活 sleep 进程并按 start.sh 真实格式预写 pid_file（模拟脚本托管中的进程）。 */
async function seedLivePidFile(t: TestContext, fx: RestartFixture): Promise<{ pid: number; waitReaped: () => Promise<void> }> {
	const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
	t.after(() => {
		try { process.kill(child.pid!, "SIGKILL"); } catch { /* already dead */ }
	});
	// ps lstart 就绪需要短暂窗口
	await new Promise((resolve) => setTimeout(resolve, 200));
	const identity = processIdentity(child.pid!);
	writeFileSync(fx.pidFile, `${child.pid} ${identity}\n`);
	// stop() 杀掉该进程后 node 侧异步 SIGCHLD 回收——回收前 kill(pid,0) 对僵尸仍成功，
	// 死亡断言前必须等 exit 事件（回收完成）。
	const waitReaped = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		await new Promise<void>((resolve) => {
			child.once("exit", () => resolve());
			const deadline = setTimeout(() => resolve(), 5_000);
			child.once("exit", () => clearTimeout(deadline));
		});
	};
	return { pid: child.pid!, waitReaped };
}

function spawnedPids(fx: RestartFixture): number[] {
	if (!existsMarker(fx.marker)) return [];
	return readFileSync(fx.marker, "utf8").split("\n").filter(Boolean).map(Number);
}

function existsMarker(p: string): boolean {
	try { return readFileSync(p, "utf8").length >= 0; } catch { return false; }
}

function assertRestartPidMatchesSpawn(fx: RestartFixture, stdout: string): number {
	const m = /重启成功（PID (\d+)）/.exec(stdout);
	assert.ok(m, `重启成功行缺失或无 pid。stdout: ${stdout}`);
	const printed = Number(m[1]);
	const spawned = spawnedPids(fx);
	assert.equal(spawned.length, 1, `应恰好拉起一个新进程，marker: ${spawned}`);
	assert.equal(printed, spawned[0], `重启成功行打印的 pid（${printed}）必须是新拉起进程真实 pid（${spawned[0]}）`);
	return printed;
}

test("F8：重启成功行由 start() 输出——单行真实 pid，无 start() 行 + restart 行的双 pid 行", {
	...skipUnless(hasUnixShell && !isWindows, "start.sh 需 POSIX /bin/sh（非 Windows）"),
}, async (t) => {
	const fx = makeFixture(t);
	const seeded = await seedLivePidFile(t, fx);
	const oldPid = seeded.pid;
	const res = fx.run(["restart"]);
	assert.equal(res.status, 0, `restart 应成功，stderr: ${res.stderr}`);
	assertRestartPidMatchesSpawn(fx, res.stdout);
	// 修复契约：重启模式的成功信息只有 start() 输出的一行（pid 属实）——
	// 缺陷形态下 start() 先打「已在后台启动（PID X）」、restart 分支再打一行，双 pid 行。
	assert.ok(!res.stdout.includes("已在后台启动"), `重启模式不应再有 start() 通用成功行（双 pid 行来源）: ${res.stdout}`);
	assert.ok((res.stdout.match(/重启成功/g) ?? []).length === 1, `重启成功行应恰一行: ${res.stdout}`);
	// 旧进程已被 stop 停止（先等 node 侧回收，僵尸形态下 kill(pid,0) 仍成功）。
	await seeded.waitReaped();
	let oldDead = false;
	try { process.kill(oldPid, 0); } catch { oldDead = true; }
	assert.ok(oldDead, `旧进程（${oldPid}）应已被停止。stdout: ${res.stdout} | pid_file: ${readFileSync(fx.pidFile, "utf8")}`);
	// pid_file 应指向新进程。
	assert.equal(readFileSync(fx.pidFile, "utf8").split(" ")[0], String(spawnedPids(fx)[0]), "pid_file 应写新进程 pid");
});

test("F8：崩溃残留陈旧 pid_file（死 pid）→ 重启成功行仍打印新进程真实 pid", {
	...skipUnless(hasUnixShell && !isWindows, "start.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	writeFileSync(fx.pidFile, "999999 Mon Jan  1 00:00:00 2020 /dead/thing\n");
	const res = fx.run(["restart"]);
	assert.equal(res.status, 0, `stderr: ${res.stderr}`);
	const printed = assertRestartPidMatchesSpawn(fx, res.stdout);
	assert.equal(readFileSync(fx.pidFile, "utf8").split(" ")[0], String(printed), "pid_file 应写新进程 pid");
});

test("F8：无运行进程（stop 空转）→ 重启成功行打印新进程真实 pid（非空）", {
	...skipUnless(hasUnixShell && !isWindows, "start.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	const res = fx.run(["restart"]);
	assert.equal(res.status, 0, `stderr: ${res.stderr}`);
	assert.ok(res.stdout.includes("没有通过脚本运行的 MiniPiBot 进程"), "stop 应空转告知");
	assertRestartPidMatchesSpawn(fx, res.stdout);
});
