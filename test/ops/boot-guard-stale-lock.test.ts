/**
 * F9（BRD-048）回归：boot-guard.mjs 重拉路径对 launcher 锁的 stale 检测（stub 环境实跑）。
 *
 * 缺陷（审查报告 §3.1 F9）：重拉段 `while (fs.existsSync(lockDir) && Date.now() < lockEnd)
 * await sleep(500)` 只等 5s 后照常调 start.sh——start.sh 崩溃（kill -9）残留的锁目录让
 * start.sh `mkdir` 失败 exit 1，自动重拉永久失败（systemd 模式不依赖此路径，影响限于
 * daemon 自拉形态）。
 *
 * 修复契约（判据与 start.sh 锁形态对齐——锁目录常见崩溃形态为 EXIT trap 未跑的空目录，
 * start.sh 仅在 spawn 稳定窗口内向锁内短暂写 "<pid> <identity>" pid 文件）：
 *   - 超龄兜底：锁目录 mtime 超过阈值（10min）→ 一律视为残留清理。阈值依据：start.sh
 *     最长合法持锁 ≈ stop 退出等待 130s + 启动稳定窗口 3s + 余量 < 3min，10min ≈ 最坏
 *     合法持锁的 3×（健康慢操作永不误判），与 verifyDeadline clamp 上界 300s 同量级；
 *   - 存活检测优先（阈值内短路）：锁内 pid 已死 → 残留即清；pid 存活且未超龄 → 活操作
 *     持有不清理（含 mkdir 后尚未写 pid 的持锁窗口）。
 * 清理记录 boot-guard.log；5s 等待循环语义不变（活锁照旧等待后交 start.sh 自行拒绝）。
 *
 * stub start.sh 记录锁可用性（lock-ok / lock-blocked）：boot-guard 清理陈旧锁后
 * stub start.sh 的 mkdir 应成功。rollback 链路走 shell 兜底（空 src/cli/index.ts 使
 * TS CLI 分支必败、backupBinary 缺省 → binaryRestored 恒真），同 boot-guard-whitelist 先例。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { readTransaction, writeTransaction, type RepairTransaction } from "../../src/ops/self-repair-store.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BOOT_GUARD_MJS = path.join(PROJECT_ROOT, "scripts", "boot-guard.mjs");

/** 建两段式 git 仓库（baseline=fromCommit → broken=toCommit），repo 含空 src/cli/index.ts（TS 分支必败 → shell 兜底）。 */
function makeRepo(dir: string): { fromCommit: string; toCommit: string } {
	mkdirSync(dir, { recursive: true });
	const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
	git(["init", "-q"]);
	try { git(["symbolic-ref", "HEAD", "refs/heads/main"]); } catch { /* 兼容 git < 2.28 */ }
	git(["config", "user.email", "t@example.invalid"]);
	git(["config", "user.name", "tester"]);
	writeFileSync(path.join(dir, "app.txt"), "baseline-v1\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "v1"]);
	const fromCommit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout!.trim();
	writeFileSync(path.join(dir, "app.txt"), "broken-v2\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "v2-broken"]);
	const toCommit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout!.trim();
	mkdirSync(path.join(dir, "src", "cli"), { recursive: true });
	writeFileSync(path.join(dir, "src", "cli", "index.ts"), "");
	return { fromCommit, toCommit };
}

interface Fixture {
	root: string;
	stateDir: string;
	repo: string;
	lockDir: string;
	marker: string;
	logFile: string;
	run: () => { status: number | null };
}

/** 根夹具：boot-guard.mjs 复制进夹具 scripts/（scriptDir 锚定夹具，stub start.sh 可控）+
 * 合法回滚事务（shell 兜底全链路，同 boot-guard-whitelist 先例）+ 记录锁可用性的 stub start.sh。 */
function makeFixture(t: TestContext): Fixture {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-bgstale-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const stateDir = path.join(root, "state");
	const repo = path.join(root, "repo");
	const scriptsDir = path.join(root, "scripts");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(scriptsDir, { recursive: true });
	copyFileSync(BOOT_GUARD_MJS, path.join(scriptsDir, "boot-guard.mjs"));

	const marker = path.join(root, "start-invoked.marker");
	const startSh = path.join(scriptsDir, "start.sh");
	writeFileSync(startSh, [
		"#!/bin/sh",
		`printf 'invoked\\n' >> "$MINIPIBOT_STUB_MARKER"`,
		`if mkdir "$MINIPIBOT_STATE_DIR/.launcher.lock" 2>/dev/null; then`,
		`  printf 'lock-ok\\n' >> "$MINIPIBOT_STUB_MARKER"`,
		`  rmdir "$MINIPIBOT_STATE_DIR/.launcher.lock"`,
		"else",
		`  printf 'lock-blocked\\n' >> "$MINIPIBOT_STUB_MARKER"`,
		"fi",
		"exit 0",
		"",
	].join("\n"));
	chmodSync(startSh, 0o755);

	const { fromCommit, toCommit } = makeRepo(repo);
	const backupNm = path.join(repo, ".git", "minipibot-repair-backups", "rep-stale", "node_modules.prev");
	mkdirSync(path.dirname(backupNm), { recursive: true });
	mkdirSync(backupNm, { recursive: true });
	writeFileSync(path.join(backupNm, "marker.txt"), "backup-nm\n");
	mkdirSync(path.join(repo, "node_modules"), { recursive: true });
	writeFileSync(path.join(repo, "node_modules", "marker.txt"), "live-nm\n");
	const tx: RepairTransaction = {
		repairId: "rep-stale",
		project: "self",
		deployMode: "source",
		repoDir: repo,
		branch: "autofix/rep-stale",
		worktreeDir: path.join(path.dirname(repo), "wt"),
		fromCommit,
		toCommit,
		chatKey: "b:u:admin",
		owner: "admin",
		phase: "restarting",
		startedAt: Date.now(),
		updatedAt: Date.now(),
		backupNodeModules: backupNm,
	};
	writeTransaction(stateDir, tx);

	const run = () => {
		const res = spawnSync(process.execPath, [path.join(scriptsDir, "boot-guard.mjs")], {
			cwd: root,
			encoding: "utf8",
			timeout: 90_000,
			env: {
				...process.env,
				MINIPIBOT_STATE_DIR: stateDir,
				MINIPIBOT_REPO_DIR: repo,
				MINIPIBOT_BIN: path.join(root, "nonexistent-bin"),
				MINIPIBOT_BOOT_FAILED_FAST: "1",
				MINIPIBOT_LAUNCH_MODE: "launcher",
				MINIPIBOT_STUB_MARKER: marker,
				// 注意：无 INVOCATION_ID、无 MINIPIBOT_BOOT_GUARD_NO_RELAUNCH——重拉段必须实跑。
			},
		});
		return { status: res.status };
	};
	return {
		root, stateDir, repo, marker,
		lockDir: path.join(stateDir, ".launcher.lock"),
		logFile: path.join(stateDir, "logs", "boot-guard.log"),
		run,
	};
}

function markerBody(fx: Fixture): string {
	return existsSync(fx.marker) ? readFileSync(fx.marker, "utf8") : "";
}

function logBody(fx: Fixture): string {
	return existsSync(fx.logFile) ? readFileSync(fx.logFile, "utf8") : "";
}

test("F9：崩溃残留的空陈旧锁（mtime 20min > 阈值 10min）→ boot-guard 清理后 start.sh 拿锁成功", (t) => {
	const fx = makeFixture(t);
	mkdirSync(fx.lockDir, { recursive: true });
	const old = new Date(Date.now() - 20 * 60_000);
	utimesSync(fx.lockDir, old, old);
	const res = fx.run();
	assert.equal(res.status, 1, "重拉后仍以 exit 1 收场（systemd 契约不变）");
	const body = markerBody(fx);
	assert.ok(body.includes("invoked"), `stub start.sh 应被拉起，marker: ${body}`);
	assert.ok(
		body.includes("lock-ok"),
		`陈旧锁应被清理使 start.sh mkdir 成功（缺陷形态：锁残留 → lock-blocked，自动重拉永久失败）: ${body}`,
	);
	assert.ok(logBody(fx).includes("stale launcher lock removed"), "boot-guard.log 应有陈旧锁清理记录");
	assert.ok(!existsSync(fx.lockDir), "陈旧锁目录应已删除");
});

test("F9：锁内 pid 已死（残留形态）→ 不等超龄立即清理，start.sh 拿锁成功", (t) => {
	const fx = makeFixture(t);
	mkdirSync(fx.lockDir, { recursive: true });
	writeFileSync(path.join(fx.lockDir, "pid"), "999999 Mon Jan  1 00:00:00 2020 /dead/thing\n");
	const res = fx.run();
	assert.equal(res.status, 1);
	const body = markerBody(fx);
	assert.ok(body.includes("invoked"), `marker: ${body}`);
	assert.ok(body.includes("lock-ok"), `死 pid 残留锁应即清（存活检测优先）: ${body}`);
	assert.ok(!existsSync(fx.lockDir));
});

test("F9：新鲜空锁（活操作持锁窗口形态）→ 不清理，等待 5s 后 start.sh 照旧被拒（放行面不扩大）", (t) => {
	const fx = makeFixture(t);
	mkdirSync(fx.lockDir, { recursive: true });
	const res = fx.run();
	assert.equal(res.status, 1);
	const body = markerBody(fx);
	assert.ok(body.includes("invoked"), `marker: ${body}`);
	assert.ok(body.includes("lock-blocked"), "新鲜锁不应被清理（活操作持有），start.sh 应照旧拒绝");
	assert.ok(existsSync(fx.lockDir), "新鲜锁目录必须原位保留");
	assert.ok(!logBody(fx).includes("stale launcher lock removed"), "未清理不应有清理记录");
});

test("F9：锁内 pid 存活（活操作持有）→ 不清理，等待后 start.sh 照旧被拒", (t) => {
	const fx = makeFixture(t);
	mkdirSync(fx.lockDir, { recursive: true });
	// 测试进程自身 pid——运行期恒存活；identity 形态照 start.sh 真实写入格式。
	writeFileSync(path.join(fx.lockDir, "pid"), `${process.pid} Thu Dec 24 00:00:00 2026 minipibot-test-holder\n`);
	const res = fx.run();
	assert.equal(res.status, 1);
	const body = markerBody(fx);
	assert.ok(body.includes("invoked"), `marker: ${body}`);
	assert.ok(body.includes("lock-blocked"), "存活 pid 持有的锁不应被清理");
	assert.ok(existsSync(fx.lockDir), "锁目录必须原位保留");
	assert.ok(logBody(fx).includes("stale launcher lock removed") === false, "不应有清理记录");
	assert.equal(readTransaction(fx.stateDir)?.phase, "rolled-back", "回滚链路不受锁清理逻辑影响");
});
