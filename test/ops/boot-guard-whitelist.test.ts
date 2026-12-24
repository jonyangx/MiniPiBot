/**
 * F6（BRD-047）回归：boot-guard.sh / boot-guard.mjs 对 active.json 字段驱动路径的
 * 白名单校验行为测试（stub 环境实跑两份看门狗脚本，不 mock 命令本身）。
 *
 * 缺陷（审查报告 §3.1 F6）：repoDir/backupBinary/backupNodeModules/binaryPath 均取自
 * active.json 字段后直接进入 `git -C reset --hard`、`rm -rf node_modules`、`mv -f`、
 * `cp -f`——字段被污染即对任意路径执行删除/移动/覆写。看门狗的存在意义就是应对系统
 * 不可信场景，belt-and-braces 原则下对自身输入更应不信任。
 *
 * 修复契约（白名单锚点 = 写端唯一合法落点，读 src/ops/self-repair-install.ts 定谳）：
 *   - repoDir：等于或位于信任锚点（MINIPIBOT_REPO_DIR，缺省安装根 script_dir/..）之内，
 *     且不含 .. 路径段；
 *   - backupNodeModules：位于 <repoDir>/.git/minipibot-repair-backups 之内（写端
 *     stashNodeModules 的唯一落点）；
 *   - backupBinary：位于 <stateDir>/self-repair/backups 之内（写端 installBinary 的
 *     selfRepairPath(stateDir, "backups", ...)）。
 * 任一越界 → 告警（boot-guard.log 白名单违规行）+ 拒绝执行回滚（事务保留 phase 不变，
 * exit 1 兜底交 systemd Restart / 人工处置）。放行面不扩大：合法字段全链路回滚不回归。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { hasUnixShell, isWindows, skipUnless } from "../helpers.ts";
import { readTransaction, writeTransaction, type RepairTransaction } from "../../src/ops/self-repair-store.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BOOT_GUARD_SH = path.join(PROJECT_ROOT, "scripts", "boot-guard.sh");
const BOOT_GUARD_MJS = path.join(PROJECT_ROOT, "scripts", "boot-guard.mjs");

/** 建两段式 git 仓库（baseline=fromCommit → broken=HEAD），返回双 commit。 */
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
	return { fromCommit, toCommit };
}

function headOf(repo: string): string {
	return spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout!.trim();
}

interface Fixture {
	root: string;
	stateDir: string;
	repo: string;
	fromCommit: string;
	toCommit: string;
	logFile: string;
}

/** 根夹具：state + 合法 repo（信任锚点）双目录，repo 含空 src/cli/index.ts（TS 分支必败 → 纯 shell 兜底）。 */
function makeFixture(t: TestContext): Fixture {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-bgwl-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const stateDir = path.join(root, "state");
	const repo = path.join(root, "repo");
	mkdirSync(stateDir, { recursive: true });
	const { fromCommit, toCommit } = makeRepo(repo);
	mkdirSync(path.join(repo, "src", "cli"), { recursive: true });
	writeFileSync(path.join(repo, "src", "cli", "index.ts"), "");
	return { root, stateDir, repo, fromCommit, toCommit, logFile: path.join(stateDir, "logs", "boot-guard.log") };
}

function makeTx(repo: string, fromCommit: string, toCommit: string, repairId: string, extra?: Partial<RepairTransaction>): RepairTransaction {
	return {
		repairId,
		project: "self",
		deployMode: "source",
		repoDir: repo,
		branch: `autofix/${repairId}`,
		worktreeDir: path.join(path.dirname(repo), "wt"),
		fromCommit,
		toCommit,
		chatKey: "b:u:admin",
		owner: "admin",
		phase: "restarting",
		startedAt: Date.now(),
		updatedAt: Date.now(),
		...extra,
	};
}

function guardEnv(fx: Fixture, extra: Record<string, string>): NodeJS.ProcessEnv {
	return {
		...process.env,
		MINIPIBOT_STATE_DIR: fx.stateDir,
		MINIPIBOT_REPO_DIR: fx.repo,
		MINIPIBOT_BIN: path.join(fx.root, "nonexistent-bin"),
		MINIPIBOT_BOOT_FAILED_FAST: "1",
		INVOCATION_ID: "test-systemd",
		...extra,
	};
}

/** 回滚兜底所需的 node_modules 双目录（live 标记 + backup 标记）。 */
function makeNmPair(repo: string, backupNm: string, liveMarker: string, backupMarker: string): void {
	mkdirSync(path.join(repo, "node_modules"), { recursive: true });
	writeFileSync(path.join(repo, "node_modules", "marker.txt"), liveMarker);
	mkdirSync(path.dirname(backupNm), { recursive: true });
	mkdirSync(backupNm, { recursive: true });
	writeFileSync(path.join(backupNm, "marker.txt"), backupMarker);
}

function runSh(fx: Fixture, extra: Record<string, string>) {
	return spawnSync("/bin/sh", [BOOT_GUARD_SH], { env: guardEnv(fx, extra), encoding: "utf8", timeout: 30_000 });
}

function runMjs(fx: Fixture, extra: Record<string, string>) {
	return spawnSync(process.execPath, [BOOT_GUARD_MJS], {
		env: { ...guardEnv(fx, extra), MINIPIBOT_BOOT_GUARD_NO_RELAUNCH: "1" },
		encoding: "utf8",
		timeout: 30_000,
	});
}

function assertRefused(fx: Fixture, victimRepo: string, liveMarker: string | undefined, res: { status: number | null; stderr?: string }): void {
	assert.equal(res.status, 1, `白名单越界应 exit 1（事务保留兜底）。stderr: ${res.stderr}`);
	assert.equal(headOf(victimRepo), readCommitFile(victimRepo), "HEAD 不得被回滚（拒绝执行回滚）");
	if (liveMarker === undefined) {
		assert.ok(!existsSync(path.join(victimRepo, "node_modules")), "node_modules 不得被创建/触碰");
	} else {
		assert.ok(
			existsSync(path.join(victimRepo, "node_modules", "marker.txt"))
			&& readFileSync(path.join(victimRepo, "node_modules", "marker.txt"), "utf8") === liveMarker,
			"node_modules 不得被 rm -rf/mv 破坏",
		);
	}
	const tx = readTransaction(fx.stateDir);
	assert.equal(tx?.phase, "restarting", "事务必须保留（phase 不得被改写为 rolled-back）");
	assert.ok(existsSync(fx.logFile) && readFileSync(fx.logFile, "utf8").includes("whitelist violation"), "boot-guard.log 应有白名单违规告警");
}

/** 记录各 victim repo 修复前时刻的 HEAD（broken commit），供拒绝断言比对。 */
const commitMemory = new Map<string, string>();
function readCommitFile(repo: string): string {
	return commitMemory.get(repo)!;
}

// ————————————————————————————— boot-guard.sh —————————————————————————————

test("F6 sh：repoDir 越界（锚点外绝对路径）→ 拒绝回滚并告警，污染路径零破坏（事务保留）", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	const evil = path.join(fx.root, "evil");
	const { fromCommit, toCommit } = makeRepo(evil);
	commitMemory.set(evil, toCommit);
	makeNmPair(evil, path.join(evil, ".git", "minipibot-repair-backups", "rep-evil", "node_modules.prev"), "live-nm\n", "backup-nm\n");
	writeTransaction(fx.stateDir, makeTx(evil, fromCommit, toCommit, "rep-evil"));
	const res = runSh(fx, {});
	assertRefused(fx, evil, "live-nm\n", res);
});

test("F6 sh：repoDir 含 .. 路径段（锚点拼接逃逸）→ 拒绝回滚（前缀拼接逃逸失效）", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	const evil = path.join(fx.root, "evil");
	const { fromCommit, toCommit } = makeRepo(evil);
	commitMemory.set(evil, toCommit);
	const traversed = `${fx.repo}/../../${path.basename(fx.root)}/evil`;
	writeTransaction(fx.stateDir, makeTx(traversed, fromCommit, toCommit, "rep-traverse"));
	const res = runSh(fx, {});
	assertRefused(fx, evil, undefined, res);
	assert.ok(!existsSync(path.join(evil, "node_modules")), ".. 逃逸目标不得被创建/触碰");
});

test("F6 sh：repoDir 同级前缀伪装（<锚点>-evil，字符串前缀但非包含）→ 拒绝回滚", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	const evil = `${fx.repo}-evil`;
	const { fromCommit, toCommit } = makeRepo(evil);
	commitMemory.set(evil, toCommit);
	writeTransaction(fx.stateDir, makeTx(evil, fromCommit, toCommit, "rep-spoof"));
	const res = runSh(fx, {});
	assertRefused(fx, evil, undefined, res);
});

test("F6 sh：backupNodeModules 越界（锚点外受害目录）→ 拒绝回滚，受害目录不被 mv 吞并", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	commitMemory.set(fx.repo, fx.toCommit);
	const victimNm = path.join(fx.root, "victim-nm");
	makeNmPair(fx.repo, victimNm, "live-nm\n", "victim-nm-marker\n");
	writeTransaction(fx.stateDir, makeTx(fx.repo, fx.fromCommit, fx.toCommit, "rep-nm-evil", { backupNodeModules: victimNm }));
	const res = runSh(fx, {});
	assertRefused(fx, fx.repo, "live-nm\n", res);
	assert.ok(
		existsSync(path.join(victimNm, "marker.txt"))
		&& readFileSync(path.join(victimNm, "marker.txt"), "utf8") === "victim-nm-marker\n",
		"受害目录必须原位保留（不得被 mv -f 吞并为 node_modules）",
	);
});

test("F6 sh：backupBinary 越界（锚点外受害文件）→ 拒绝回滚，binaryPath 目标不被覆写", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	commitMemory.set(fx.repo, fx.toCommit);
	const victimBackup = path.join(fx.root, "victim-backup.bin");
	writeFileSync(victimBackup, "VICTIM-CONTENT\n");
	const targetBin = path.join(fx.root, "target-bin");
	writeFileSync(targetBin, "ORIGINAL-BINARY\n");
	chmodSync(targetBin, 0o755);
	writeTransaction(fx.stateDir, makeTx(fx.repo, fx.fromCommit, fx.toCommit, "rep-bb-evil", { backupBinary: victimBackup, binaryPath: targetBin }));
	const res = runSh(fx, {});
	assert.equal(res.status, 1);
	assert.equal(headOf(fx.repo), readCommitFile(fx.repo), "HEAD 不得被回滚");
	assert.equal(readFileSync(targetBin, "utf8"), "ORIGINAL-BINARY\n", "binaryPath 目标不得被 cp -f 覆写为越界备份内容");
	assert.equal(readTransaction(fx.stateDir)?.phase, "restarting", "事务保留");
	assert.ok(readFileSync(fx.logFile, "utf8").includes("whitelist violation"), "应有白名单违规告警");
});

test("F6 sh：合法字段（repoDir=锚点 + backupNodeModules 合法落点）→ 纯 shell 兜底全链路回滚不回归（放行面不扩大）", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t);
	const backupNm = path.join(fx.repo, ".git", "minipibot-repair-backups", "rep-ok", "node_modules.prev");
	makeNmPair(fx.repo, backupNm, "broken-nm\n", "restored-nm\n");
	writeTransaction(fx.stateDir, makeTx(fx.repo, fx.fromCommit, fx.toCommit, "rep-ok", { backupNodeModules: backupNm }));
	const res = runSh(fx, {});
	assert.equal(res.status, 1, "回滚成功路径仍以 exit 1 收场（systemd 重启契约不变）");
	assert.equal(headOf(fx.repo), fx.fromCommit, "合法事务 HEAD 应回滚至 fromCommit");
	assert.equal(readFileSync(path.join(fx.repo, "node_modules", "marker.txt"), "utf8"), "restored-nm\n", "合法备份 node_modules 库还原");
	assert.equal(readTransaction(fx.stateDir)?.phase, "rolled-back", "合法事务应改写为 rolled-back");
});

// ————————————————————————————— boot-guard.mjs —————————————————————————————

test("F6 mjs：repoDir 越界（锚点外绝对路径）→ 拒绝回滚并告警，污染路径零破坏", (t) => {
	const fx = makeFixture(t);
	const evil = path.join(fx.root, "evil");
	const { fromCommit, toCommit } = makeRepo(evil);
	commitMemory.set(evil, toCommit);
	makeNmPair(evil, path.join(evil, ".git", "minipibot-repair-backups", "rep-mjs-evil", "node_modules.prev"), "live-nm\n", "backup-nm\n");
	writeTransaction(fx.stateDir, makeTx(evil, fromCommit, toCommit, "rep-mjs-evil"));
	const res = runMjs(fx, {});
	assertRefused(fx, evil, "live-nm\n", res);
});

test("F6 mjs：合法字段 → 纯 shell 兜底全链路回滚不回归（放行面不扩大）", (t) => {
	const fx = makeFixture(t);
	const backupNm = path.join(fx.repo, ".git", "minipibot-repair-backups", "rep-mjs-ok", "node_modules.prev");
	makeNmPair(fx.repo, backupNm, "broken-nm\n", "restored-nm\n");
	writeTransaction(fx.stateDir, makeTx(fx.repo, fx.fromCommit, fx.toCommit, "rep-mjs-ok", { backupNodeModules: backupNm }));
	const res = runMjs(fx, {});
	assert.equal(res.status, 1);
	assert.equal(headOf(fx.repo), fx.fromCommit, "合法事务 HEAD 应回滚至 fromCommit");
	assert.equal(readFileSync(path.join(fx.repo, "node_modules", "marker.txt"), "utf8"), "restored-nm\n", "合法备份 node_modules 库还原");
	assert.equal(readTransaction(fx.stateDir)?.phase, "rolled-back", "合法事务应改写为 rolled-back");
});
