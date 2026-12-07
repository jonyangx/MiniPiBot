import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import {
	launcherPidPath,
	readLauncherPidEntry,
	resolveRestartStopTarget,
	resolveRestartStrategy,
	spawnRestartScript,
} from "../../src/ops/service.ts";
import type { AppConfig } from "../../src/config/config.ts";

/**
 * /restart 与 /update 末尾的重启策略矩阵（按部署形态自动选择）。
 *
 * launcher 托管判定（2026-12-07 修正）：launcher.pid 记录的是 start.sh `nohup "$bin" run &`
 * 的 `$!`——serve 进程自身的 pid（不是父 shell）。判定 = 该 pid 指向存活进程且身份与记录
 * 一致（start.sh 同源 ps 格式，防 pid 复用误判；旧单数格式仅认自指）。测试注入 fake
 * identityOf 保持跨平台确定性（Windows CI 无 ps）。
 */

/** systemd 形态：/run/systemd/system + unit 文件存在（resolveBackend 注入）。 */
const systemdExists = (p: string) => p === "/run/systemd/system" || p.endsWith("minipibot.service");

const FAKE_ID = "Mon_Dec_7_21_25_00_2026_bin_node";

/** start.sh 形态：`<pid> <identity>`（身份可含空格）；identity 缺省写旧单数格式。 */
function seedLauncherPid(config: AppConfig, pid: number, identity?: string): void {
	mkdirSync(config.stateDir, { recursive: true });
	writeFileSync(launcherPidPath(config), identity ? `${pid} ${identity}` : String(pid));
}

/** 身份匹配注入：仅 seededPid 报告 FAKE_ID，其余 null（不可确认）。 */
const identityOfSeeded = (seededPid: number) => (pid: number) => (pid === seededPid ? FAKE_ID : null);

test("resolveRestartStrategy: systemd 托管优先——即使 launcher.pid 指向本进程（脚本托管形态）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.pid, FAKE_ID); // 脚本托管形态也压不过 systemd（避免双实例）
	const strategy = resolveRestartStrategy(config, path.join(dir, "bin", "minipibot"), {
		exists: systemdExists,
		platform: "linux",
		identityOf: identityOfSeeded(process.pid),
	});
	assert.equal(strategy.mode, "systemd");
	assert.equal(strategy.script, undefined);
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
		exists: () => false,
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
		exists: () => false,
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
		exists: () => false,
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
		exists: () => false,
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
		resolveRestartStrategy(reused, undefined, { exists: () => false, identityOf: () => "other_identity" }).mode,
		"daemon",
	);
	// 死 pid（identityOf null 模拟进程已不存在）
	const dead = mk(t);
	seedLauncherPid(dead, 424242, FAKE_ID);
	assert.equal(
		resolveRestartStrategy(dead, undefined, { exists: () => false, identityOf: () => null }).mode,
		"daemon",
	);
	// 旧单数格式且非自指（无身份可比）→ 不算托管
	const stale = mk(t);
	seedLauncherPid(stale, process.pid + 2);
	assert.equal(resolveRestartStrategy(stale, undefined, { exists: () => false }).mode, "daemon");
	// pid 文件缺失 → daemon
	const emptyDir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
	assert.equal(resolveRestartStrategy(fakeConfig(emptyDir), undefined, { exists: () => false }).mode, "daemon");
});

test("resolveRestartStrategy: Windows 无脚本路径（BRD-013 零 shell 依赖不变）→ daemon", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.pid, FAKE_ID);
	const executable = path.join(dir, "bin", "minipibot.exe");
	mkdirSync(path.dirname(executable), { recursive: true });
	writeFileSync(path.join(path.dirname(executable), "restart.sh"), "#!/bin/sh\nexit 0\n");
	const strategy = resolveRestartStrategy(config, executable, { exists: () => false, platform: "win32" });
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

test("spawnRestartScript: 冒烟——脚本输出落入 restart.log 且返回 true", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const script = path.join(dir, "restart.sh");
	writeFileSync(script, "#!/bin/sh\nprintf 'restart-smoke-ok\\n'\n");
	assert.equal(spawnRestartScript(config, script), true);
	const logPath = path.join(dir, "logs", "restart.log");
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	let content = "";
	for (let i = 0; i < 60; i++) {
		try { content = readFileSync(logPath, "utf8"); } catch { content = ""; }
		if (content.includes("restart-smoke-ok")) break;
		await sleep(50);
	}
	assert.match(content, /restart-smoke-ok/, "detached 脚本输出应并入 logs/restart.log");
});
