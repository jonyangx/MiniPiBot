import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { processIdentity } from "../../src/infra/platform.ts";
import {
	isLauncherManaged,
	launcherPidPath,
	readLauncherPidEntry,
	resolveRestartStopTarget,
	resolveRestartStrategy,
	spawnRestart,
	spawnRestartScript,
} from "../../src/ops/service.ts";
import type { AppConfig } from "../../src/config/config.ts";
import { newUpdateTransaction, opsScriptsForPlatform, readPendingUpdateBoot, writeUpdateTransaction } from "../../src/ops/update-recovery.ts";

/**
 * /restart 与 /update 末尾的重启策略矩阵（按部署形态自动选择）。
 *
 * launcher 托管判定（2026-12-07 修正）：launcher.pid 记录的是 start.sh `nohup "$bin" run &`
 * 的 `$!`——serve 进程自身的 pid（不是父 shell）。判定 = 该 pid 指向存活进程且身份与记录
 * 一致（start.sh 同源 ps 格式，防 pid 复用误判；旧单数格式仅认自指）。测试注入 fake
 * identityOf 保持跨平台确定性（Windows CI 无 ps）。
 */

const FAKE_ID = "Mon_Dec_7_21_25_00_2026_bin_node";

/** start.sh 形态：`<pid> <identity>`（身份可含空格）；identity 缺省写旧单数格式。 */
function seedLauncherPid(config: AppConfig, pid: number, identity?: string): void {
	mkdirSync(config.stateDir, { recursive: true });
	writeFileSync(launcherPidPath(config), identity ? `${pid} ${identity}` : String(pid));
}

/** 身份匹配注入：仅 seededPid 报告 FAKE_ID，其余 null（不可确认）。 */
const identityOfSeeded = (seededPid: number) => (pid: number) => (pid === seededPid ? FAKE_ID : null);

test("systemd strategy requires ownership of the running service", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const executable = path.join(dir, "bin", "minipibot");
	mkdirSync(path.dirname(executable), { recursive: true });
	const script = path.join(path.dirname(executable), "restart.sh");
	writeFileSync(script, "#!/bin/sh\nexit 0\n");
	seedLauncherPid(config, process.pid, FAKE_ID);
	const options = { currentService: true, platform: "linux", identityOf: identityOfSeeded(process.pid) };
	assert.deepEqual(resolveRestartStrategy(config, executable, { ...options, systemdPid: () => process.pid }),
		{ mode: "systemd" });
	assert.deepEqual(resolveRestartStrategy(config, executable, { ...options, systemdPid: () => process.pid + 1 }),
		{ mode: "launcher-script", script });
	assert.deepEqual(resolveRestartStrategy(config, executable, { ...options, systemdPid: () => undefined }),
		{ mode: "launcher-script", script });
	assert.deepEqual(resolveRestartStrategy(config, executable, { platform: "linux", systemdPid: () => process.pid + 1 }),
		{ mode: "systemd" });
});

test("launchd strategy recognizes the supervised serve process (产物即应用进程，无包装启动器)", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const executable = path.join(dir, "bin", "minipibot");
	assert.equal(resolveRestartStrategy(config, executable, {
		currentService: true, platform: "darwin", launchdPid: () => process.pid,
	}).mode, "launchd");
});

test("resolveRestartStrategy: launcher 托管（自指 + 身份匹配）+ 安装目录旁 restart.sh → 执行该脚本", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.pid, FAKE_ID);
	const executable = path.join(dir, "bin", "minipibot");
	mkdirSync(path.dirname(executable), { recursive: true });
	const script = path.join(path.dirname(executable), "restart.sh");
	writeFileSync(script, "#!/bin/sh\nexit 0\n");
	const strategy = resolveRestartStrategy(config, executable, {
		launchdPid: () => undefined,
		identityOf: identityOfSeeded(process.pid),
	});
	assert.equal(strategy.mode, "launcher-script");
	assert.equal(strategy.script, script);
});

test("resolveRestartStrategy: launcher 托管——launcher.pid 指向其他存活进程但身份匹配（终端 /restart 视角）", (t) => {
	// 终端 chat 进程不是 serve：launcher.pid 指向 serve（非自指），身份匹配即判托管。
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const servePid = process.pid + 1; // 任意非自指 pid；identityOf 注入让它「存活且匹配」
	seedLauncherPid(config, servePid, FAKE_ID);
	mkdirSync(path.join(config.repoDir, "scripts"), { recursive: true });
	const repoScript = path.join(config.repoDir, "scripts", "restart.sh");
	writeFileSync(repoScript, "#!/bin/sh\nexit 0\n");
	const strategy = resolveRestartStrategy(config, undefined, {
		launchdPid: () => undefined,
		identityOf: identityOfSeeded(servePid),
	});
	assert.equal(strategy.mode, "launcher-script");
	assert.equal(strategy.script, repoScript);
});

test("resolveRestartStrategy: 安装目录无脚本时回退仓库 scripts/restart.sh", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.pid, FAKE_ID);
	const repoScripts = path.join(config.repoDir, "scripts");
	mkdirSync(repoScripts, { recursive: true });
	const repoScript = path.join(repoScripts, "restart.sh");
	writeFileSync(repoScript, "#!/bin/sh\nexit 0\n");
	const executable = path.join(dir, "bin", "minipibot"); // 旁边没有 restart.sh
	mkdirSync(path.dirname(executable), { recursive: true });
	const strategy = resolveRestartStrategy(config, executable, {
		launchdPid: () => undefined,
		identityOf: identityOfSeeded(process.pid),
	});
	assert.equal(strategy.mode, "launcher-script");
	assert.equal(strategy.script, repoScript);
});

test("resolveRestartStrategy: launcher 托管但脚本全缺 → 回退 daemon 并提示", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.pid, FAKE_ID);
	const strategy = resolveRestartStrategy(config, path.join(dir, "bin", "minipibot"), {
		launchdPid: () => undefined,
		identityOf: identityOfSeeded(process.pid),
	});
	assert.equal(strategy.mode, "daemon");
	assert.equal(strategy.script, undefined);
});

test("resolveRestartStrategy: 非托管矩阵 → daemon（pid 复用/身份不匹配/死 pid/旧格式非自指/缺失）", (t) => {
	const mk = (t: import("node:test").TestContext) => {
		const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		return fakeConfig(dir);
	};
	// 自指 pid 但身份不匹配（陈旧 launcher.pid 恰被新进程复用）→ 绝不误判
	const reused = mk(t);
	seedLauncherPid(reused, process.pid, FAKE_ID);
	assert.equal(
		resolveRestartStrategy(reused, undefined, { launchdPid: () => undefined, identityOf: () => "other_identity" }).mode,
		"daemon",
	);
	// 死 pid（identityOf null 模拟进程已不存在）
	const dead = mk(t);
	seedLauncherPid(dead, 424242, FAKE_ID);
	assert.equal(
		resolveRestartStrategy(dead, undefined, { launchdPid: () => undefined, identityOf: () => null }).mode,
		"daemon",
	);
	// 旧单数格式且非自指（无身份可比）→ 不算托管
	const stale = mk(t);
	seedLauncherPid(stale, process.pid + 2);
	assert.equal(resolveRestartStrategy(stale, undefined, { launchdPid: () => undefined }).mode, "daemon");
	// pid 文件缺失 → daemon
	const emptyDir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
	assert.equal(resolveRestartStrategy(fakeConfig(emptyDir), undefined, { launchdPid: () => undefined }).mode, "daemon");
});

test("resolveRestartStrategy: Windows 无脚本路径（BRD-013 零 shell 依赖不变）→ daemon", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.pid, FAKE_ID);
	const executable = path.join(dir, "bin", "minipibot.exe");
	mkdirSync(path.dirname(executable), { recursive: true });
	writeFileSync(path.join(path.dirname(executable), "restart.sh"), "#!/bin/sh\nexit 0\n");
	const strategy = resolveRestartStrategy(config, executable, { launchdPid: () => undefined, platform: "win32" });
	assert.equal(strategy.mode, "daemon");
});

test("readLauncherPidEntry: 原始 ps 身份（含空格）整体保留；canonical 与旧单数格式兼容", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	mkdirSync(config.stateDir, { recursive: true });
	// start.sh 真实写入形态：lstart 多 token + comm（含空格路径）
	writeFileSync(launcherPidPath(config), `1234 Mon Dec  7 21:25:00 2026 /opt/homebrew/bin/node`);
	const raw = readLauncherPidEntry(config);
	assert.equal(raw?.pid, 1234);
	assert.equal(raw?.identity, "Mon Dec  7 21:25:00 2026 /opt/homebrew/bin/node");
	// canonical 单 token（writePidFile 形态）
	writeFileSync(launcherPidPath(config), "5678 Mon_Dec_7_bin_node");
	const canon = readLauncherPidEntry(config);
	assert.equal(canon?.pid, 5678);
	assert.equal(canon?.identity, "Mon_Dec_7_bin_node");
	// 旧单数格式
	writeFileSync(launcherPidPath(config), "910");
	const legacy = readLauncherPidEntry(config);
	assert.deepEqual(legacy, { pid: 910 });
	// 垃圾内容 → null
	writeFileSync(launcherPidPath(config), "not-a-pid");
	assert.equal(readLauncherPidEntry(config), null);
});

test("resolveRestartStopTarget: minipibot.pid 优先（身份校验），launcher 托管兜底，双失 → undefined", () => {
	const alive = (pid: number) => pid % 2 === 0; // 偶数视为存活
	const base = {
		selfPid: 100,
		isAlive: alive,
		identityCheck: (pid: number): "match" | "mismatch" | "unknown" | "gone" =>
			pid === 200 ? "match" : pid === 300 ? "mismatch" : "unknown",
	};
	// daemon entry 存活匹配 → 直接用
	assert.equal(
		resolveRestartStopTarget({
			...base,
			daemonEntry: { pid: 200, identity: "x" },
			launcherEntry: { pid: 400 },
			launcherManaged: () => true,
		}),
		200,
	);
	// daemon 身份不匹配（pid 复用）→ launcher 兜底
	assert.equal(
		resolveRestartStopTarget({
			...base,
			daemonEntry: { pid: 300, identity: "x" },
			launcherEntry: { pid: 400 },
			launcherManaged: () => true,
		}),
		400,
	);
	// 无 daemon entry + launcher 托管 + 存活 → launcher pid
	assert.equal(
		resolveRestartStopTarget({
			...base,
			daemonEntry: null,
			launcherEntry: { pid: 400 },
			launcherManaged: () => true,
		}),
		400,
	);
	// launcher pid 指向本进程（重启器自身）→ 不作为目标
	assert.equal(
		resolveRestartStopTarget({
			...base,
			daemonEntry: null,
			launcherEntry: { pid: 100 },
			launcherManaged: () => true,
		}),
		undefined,
	);
	// 非托管（launcher.pid 陈旧/复用，身份不匹配）→ undefined
	assert.equal(
		resolveRestartStopTarget({
			...base,
			daemonEntry: null,
			launcherEntry: { pid: 400 },
			launcherManaged: () => false,
		}),
		undefined,
	);
	// launcher 托管但 pid 已死 → undefined
	assert.equal(
		resolveRestartStopTarget({
			...base,
			daemonEntry: null,
			launcherEntry: { pid: 401 },
			launcherManaged: () => true,
		}),
		undefined,
	);
});

test("spawnRestartScript reports the detached script exit status and captures output", { skip: process.platform === "win32" }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const script = path.join(dir, "restart.sh");
	writeFileSync(script, "#!/bin/sh\nprintf 'restart-smoke-ok\\n'\nexit 23\n");
	const restarted = spawnRestartScript(config, script);
	assert.equal(await restarted.started, true);
	assert.equal(await restarted.completion, 23);
	assert.match(readFileSync(path.join(dir, "logs", "restart.log"), "utf8"), /restart-smoke-ok/);
});

test("spawnRestart invokes the CLI entry in source mode", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	mkdirSync(path.join(config.repoDir, "src", "cli"), { recursive: true });
	writeFileSync(path.join(config.repoDir, "package.json"), '{"name":"minipibot"}');
	writeFileSync(path.join(config.repoDir, "src", "cli", "index.ts"), "console.log(process.argv.slice(2).join(' '));");
	writeFileSync(path.join(config.repoDir, "src", "index.ts"), "process.exitCode = 99;");
	const restarted = spawnRestart(config, { executable: undefined });
	assert.equal(await restarted.started, true);
	assert.equal(await restarted.completion, 0);
	assert.match(readFileSync(path.join(dir, "logs", "restart.log"), "utf8"), /^restart --detached\s*$/);
});

test("spawnRestart reports asynchronous spawn errors", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const restarted = spawnRestart(fakeConfig(dir), { executable: path.join(dir, "missing") });
	assert.equal(await restarted.started, false);
	assert.equal(await restarted.completion, 1);
});

test("detached restarter stops a foreground source worker before launching the replacement", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
	if (!processIdentity(process.pid)) return t.skip("process identity probe is unavailable in this environment");
	const state = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	mkdirSync(path.join(config.repoDir, "src"), { recursive: true });
	writeFileSync(path.join(config.repoDir, "package.json"), '{"name":"minipibot","type":"module"}');
	const marker = path.join(state, "replacement-started");
	writeFileSync(path.join(config.repoDir, "src", "index.ts"), [
		'import fs from "node:fs";',
		'fs.writeFileSync(' + JSON.stringify(marker) + ', process.env.MINIPIBOT_STATE_DIR);',
		'setTimeout(() => {}, 1800);',
	].join("\n"));
	const service = new URL("../../src/ops/service.ts", import.meta.url).href;
	const recovery = new URL("../../src/ops/recovery.ts", import.meta.url).href;
	const worker = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", [
		'import { recordServiceDeployment } from ' + JSON.stringify(service) + ';',
		'import { beginRun, markCleanShutdown } from ' + JSON.stringify(recovery) + ';',
		'const config = { stateDir: process.argv[1] };',
		'beginRun(config);',
		'recordServiceDeployment(config);',
		'process.on("SIGTERM", () => {',
		'  markCleanShutdown(config, "restart");',
		'  process.exit(0);',
		'});',
		'setInterval(() => {}, 1000);',
		'console.log("ready");',
	].join("\n"), state], { stdio: ["ignore", "pipe", "inherit"] });
	t.after(() => {
		if (worker.exitCode === null && worker.signalCode === null) worker.kill();
	});
	const exited = once(worker, "exit");
	await Promise.race([
		once(worker.stdout, "data"),
		exited.then(([code]) => assert.fail("foreground worker exited before listening: " + code)),
	]);
	const restarted = spawnRestart(config, { executable: undefined, targetPid: worker.pid });
	assert.equal(await restarted.started, true);
	assert.equal(await restarted.completion, 0, readFileSync(path.join(state, "logs", "restart.log"), "utf8"));
	assert.equal((await exited)[0], 0);
	assert.equal(readFileSync(marker, "utf8"), state);
});

test("detached update restarter relaunches the baseline after a failed candidate boot", { timeout: 20_000 }, async (t) => {
	const state = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(state, { recursive: true, force: true }));
	const config = fakeConfig(state);
	mkdirSync(path.join(config.repoDir, "src"), { recursive: true });
	writeFileSync(path.join(config.repoDir, "package.json"), '{"name":"minipibot","type":"module"}');
	const marker = path.join(state, "boots");
	const updateRecovery = new URL("../../src/ops/update-recovery.ts", import.meta.url).href;
	writeFileSync(path.join(config.repoDir, "src", "index.ts"), [
		'import fs from "node:fs";',
		'import { beginPendingUpdateBoot, readPendingUpdateBoot } from ' + JSON.stringify(updateRecovery) + ';',
		'const state = process.env.MINIPIBOT_STATE_DIR;',
		'const status = readPendingUpdateBoot(state)?.status;',
		'fs.appendFileSync(' + JSON.stringify(marker) + ', status + "\\n");',
		'if (status === "awaiting_boot") {',
		'  await beginPendingUpdateBoot(state);',
		'  process.exit(25);',
		'}',
		'setTimeout(() => {}, 1800);',
	].join("\n"));
	const transaction = newUpdateTransaction(state, config.repoDir, "base", "candidate");
	writeUpdateTransaction(state, { ...transaction, phase: "awaiting_boot" });
	const restarted = spawnRestart(config, { executable: undefined, update: true });
	assert.equal(await restarted.started, true);
	assert.equal(await restarted.completion, 1);
	assert.deepEqual(readPendingUpdateBoot(state), { id: transaction.id, status: "rolled_back" });
	assert.equal(readFileSync(marker, "utf8"), "awaiting_boot\nrolled_back\n");
});

test("Windows launcher identity uses the recorded process start ticks", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, 1234, "639076923501110000 minipibot");
	assert.equal(isLauncherManaged(config, { platform: "win32", identityOf: () => "639076923501110000" }), true);
	assert.equal(isLauncherManaged(config, { platform: "win32", identityOf: () => "639076923511110000" }), false);
});

test("resolveRestartStrategy: Windows 识别 schtasks 与 start.ps1 launcher 托管（BRD-032 R4）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-win-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	// 任务计划程序托管
	assert.deepEqual(
		resolveRestartStrategy(config, undefined, { platform: "win32", schtasksActive: () => true }),
		{ mode: "schtasks" },
	);
	// start.ps1 launcher 托管（自指 + 身份匹配）
	seedLauncherPid(config, process.pid, "639076923501110000 node");
	const executable = path.join(dir, "bin", "minipibot.mjs");
	mkdirSync(path.dirname(executable), { recursive: true });
	const startPs1 = path.join(path.dirname(executable), "start.ps1");
	writeFileSync(startPs1, "# start.ps1\n");
	assert.deepEqual(
		resolveRestartStrategy(config, executable, {
			platform: "win32",
			identityOf: () => "639076923501110000",
			schtasksActive: () => false,
		}),
		{ mode: "launcher-script", script: startPs1 },
	);
});

test("opsScriptsForPlatform: POSIX 分发 .sh，Windows 分发 .ps1/.bat/boot-guard.mjs（BRD-032 R4）", () => {
	assert.deepEqual(opsScriptsForPlatform("linux"), ["start.sh", "stop.sh", "restart.sh", "boot-guard.sh"]);
	assert.deepEqual(opsScriptsForPlatform("win32"), ["start.ps1", "start.bat", "stop.bat", "restart.bat", "boot-guard.mjs"]);
});

test("boot-guard.mjs: boot-ready 匹配即退出 0；超时触发回滚退出 1（BRD-032 R4）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-bootguard-mjs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const guard = path.resolve(import.meta.dirname ?? ".", "../../scripts/boot-guard.mjs");
	const srDir = path.join(dir, "self-repair");
	mkdirSync(srDir, { recursive: true });
	// 1) 无 active.json → 静默退出 0
	const idle = spawnSync(process.execPath, [guard], {
		env: { ...process.env, MINIPIBOT_STATE_DIR: dir, MINIPIBOT_BOOT_GUARD_NO_RELAUNCH: "1" },
		encoding: "utf8",
	});
	assert.equal(idle.status, 0);
	// 2) active=restarting + boot-ready 匹配本存活进程 → 退出 0
	writeFileSync(path.join(srDir, "active.json"), JSON.stringify({ phase: "restarting", project: "self", repairId: "rep-1" }));
	writeFileSync(path.join(srDir, "boot-ready.json"), JSON.stringify({ repairId: "rep-1", pid: process.pid }));
	const ok = spawnSync(process.execPath, [guard], {
		env: { ...process.env, MINIPIBOT_STATE_DIR: dir, MINIPIBOT_BOOT_GUARD_TIMEOUT_MS: "500", MINIPIBOT_BOOT_GUARD_POLL_MS: "50", MINIPIBOT_BOOT_GUARD_NO_RELAUNCH: "1" },
		encoding: "utf8",
	});
	assert.equal(ok.status, 0);
	// 3) 无 boot-ready + 超时且无可用回滚源 → 退出 1 并写日志
	rmSync(path.join(srDir, "boot-ready.json"));
	const fail = spawnSync(process.execPath, [guard], {
		env: {
			...process.env,
			MINIPIBOT_STATE_DIR: dir,
			MINIPIBOT_REPO_DIR: path.join(dir, "no-repo"),
			MINIPIBOT_BIN: path.join(dir, "no-bin"),
			MINIPIBOT_BOOT_GUARD_TIMEOUT_MS: "150",
			MINIPIBOT_BOOT_GUARD_POLL_MS: "50",
			MINIPIBOT_BOOT_GUARD_NO_RELAUNCH: "1",
		},
		encoding: "utf8",
	});
	assert.equal(fail.status, 1);
	assert.match(readFileSync(path.join(dir, "logs", "boot-guard.log"), "utf8"), /timeout waiting for boot-ready/);
});
