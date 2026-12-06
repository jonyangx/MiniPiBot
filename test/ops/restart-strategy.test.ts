import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { launcherPidPath, resolveRestartStrategy, spawnRestartScript } from "../../src/ops/service.ts";
import type { AppConfig } from "../../src/config/config.ts";

/**
 * /restart 与 /update 末尾的重启策略矩阵（按部署形态自动选择）。
 *
 * launcher 托管判定用亲子关系（launcher.pid 的 pid == process.ppid），不依赖身份指纹
 * 格式——start.sh 写入的身份（ps lstart+comm）与 platform.processIdentity（linux /proc
 * starttime、darwin lstart）跨平台不一致，身份比对在 Pi 上必然失配。
 */

/** systemd 形态：/run/systemd/system + unit 文件存在（resolveBackend 注入）。 */
const systemdExists = (p: string) => p === "/run/systemd/system" || p.endsWith("minipibot.service");

function seedLauncherPid(config: AppConfig, pid: number): void {
	mkdirSync(config.stateDir, { recursive: true });
	writeFileSync(launcherPidPath(config), String(pid));
}

test("resolveRestartStrategy: systemd 托管优先——即使 launcher.pid 指向本进程父进程", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.ppid); // launcher 托管形态也压不过 systemd（避免双实例）
	const strategy = resolveRestartStrategy(config, path.join(dir, "bin", "minipibot"), {
		exists: systemdExists,
		platform: "linux",
	});
	assert.equal(strategy.mode, "systemd");
	assert.equal(strategy.script, undefined);
});

test("resolveRestartStrategy: launcher 托管 + 安装目录旁 restart.sh → 执行该脚本", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.ppid);
	const executable = path.join(dir, "bin", "minipibot");
	mkdirSync(path.dirname(executable), { recursive: true });
	const script = path.join(path.dirname(executable), "restart.sh");
	writeFileSync(script, "#!/bin/sh\nexit 0\n");
	const strategy = resolveRestartStrategy(config, executable, { exists: () => false });
	assert.equal(strategy.mode, "launcher-script");
	assert.equal(strategy.script, script);
});

test("resolveRestartStrategy: 安装目录无脚本时回退仓库 scripts/restart.sh", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.ppid);
	const repoScripts = path.join(config.repoDir, "scripts");
	mkdirSync(repoScripts, { recursive: true });
	const repoScript = path.join(repoScripts, "restart.sh");
	writeFileSync(repoScript, "#!/bin/sh\nexit 0\n");
	const executable = path.join(dir, "bin", "minipibot"); // 旁边没有 restart.sh
	mkdirSync(path.dirname(executable), { recursive: true });
	const strategy = resolveRestartStrategy(config, executable, { exists: () => false });
	assert.equal(strategy.mode, "launcher-script");
	assert.equal(strategy.script, repoScript);
});

test("resolveRestartStrategy: launcher 托管但脚本全缺 → 回退 daemon 并提示", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.ppid);
	const strategy = resolveRestartStrategy(config, path.join(dir, "bin", "minipibot"), { exists: () => false });
	assert.equal(strategy.mode, "daemon");
	assert.equal(strategy.script, undefined);
});

test("resolveRestartStrategy: launcher.pid 非本进程父进程（陈旧/被复用）→ daemon", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.pid); // 自身 pid ≠ ppid → 非 launcher 派生
	const strategy = resolveRestartStrategy(config, undefined, { exists: () => false });
	assert.equal(strategy.mode, "daemon");
	// pid 文件缺失同样回退 daemon
	const emptyDir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
	assert.equal(resolveRestartStrategy(fakeConfig(emptyDir), undefined, { exists: () => false }).mode, "daemon");
});

test("resolveRestartStrategy: Windows 无脚本路径（BRD-013 零 shell 依赖不变）→ daemon", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-restart-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	seedLauncherPid(config, process.ppid);
	const executable = path.join(dir, "bin", "minipibot.exe");
	mkdirSync(path.dirname(executable), { recursive: true });
	writeFileSync(path.join(path.dirname(executable), "restart.sh"), "#!/bin/sh\nexit 0\n");
	const strategy = resolveRestartStrategy(config, executable, { exists: () => false, platform: "win32" });
	assert.equal(strategy.mode, "daemon");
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
