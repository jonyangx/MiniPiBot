import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { hasUnixShell, isWindows, skipUnless } from "../helpers.ts";
import { bootReadyPath, readTransaction, writeTransaction, type RepairTransaction } from "../../src/ops/self-repair-store.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BOOT_GUARD_SH = path.join(PROJECT_ROOT, "scripts", "boot-guard.sh");
const CLI_INDEX_TS = path.join(PROJECT_ROOT, "src", "cli", "index.ts");

function setupRepo(t: TestContext): { root: string; stateDir: string; repo: string; fromCommit: string; toCommit: string } {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-bootguard-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const stateDir = path.join(root, "state");
	const repo = path.join(root, "repo");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(repo, { recursive: true });
	const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git(["init", "-q"]);
	try { git(["symbolic-ref", "HEAD", "refs/heads/main"]); } catch {} // 兼容 git < 2.28
	git(["config", "user.email", "t@example.invalid"]);
	git(["config", "user.name", "tester"]);
	writeFileSync(path.join(repo, "app.txt"), "baseline-v1\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "v1"]);
	const fromCommit = git(["rev-parse", "HEAD"]);
	writeFileSync(path.join(repo, "app.txt"), "broken-v2\n");
	git(["add", "-A"]);
	git(["commit", "-q", "-m", "v2-broken"]);
	const toCommit = git(["rev-parse", "HEAD"]);
	return { root, stateDir, repo, fromCommit, toCommit };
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

function headOf(repo: string): string {
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
}

test("boot-guard.sh：快失败（MINIPIBOT_BOOT_FAILED_FAST=1）经 TS CLI 回滚 HEAD 并置 phase=rolled-back", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const { root, stateDir, repo, fromCommit, toCommit } = setupRepo(t);
	const repairId = "rep-bg-fastfail";
	writeTransaction(stateDir, makeTx(repo, fromCommit, toCommit, repairId));

	// 构造指向真实 TS CLI 的可执行包装，验证 boot-guard.sh → TS boot-rollback 全链路
	const fakeBin = path.join(root, "fake-minipibot");
	writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types "${CLI_INDEX_TS}" "$@"\n`);
	chmodSync(fakeBin, 0o755);

	const res = spawnSync("/bin/sh", [BOOT_GUARD_SH], {
		env: {
			...process.env,
			MINIPIBOT_STATE_DIR: stateDir,
			// F6（BRD-047）白名单锚点：部署形态本就显式供给（systemd unit 写 Environment=
			// MINIPIBOT_REPO_DIR=...），fixture 对齐部署形态——tx.repoDir 须等于或位于锚点内。
			MINIPIBOT_REPO_DIR: repo,
			MINIPIBOT_BIN: fakeBin,
			MINIPIBOT_BOOT_FAILED_FAST: "1",
			INVOCATION_ID: "test-systemd",
		},
		encoding: "utf8",
		timeout: 30_000,
	});
	assert.equal(res.status, 1, "启动失败回滚后应以 exit 1 退出供 systemd 重启");
	assert.equal(headOf(repo), fromCommit, "HEAD 应已回滚至 fromCommit");
	assert.equal(readFileSync(path.join(repo, "app.txt"), "utf8"), "baseline-v1\n");
	const after = readTransaction(stateDir);
	assert.equal(after?.phase, "rolled-back");
	assert.equal(after?.repairId, repairId);
});

test("boot-guard.sh：匹配 repairId 且 pid 存活的 boot-ready.json 退出 0 且不回滚", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const { root, stateDir, repo, fromCommit, toCommit } = setupRepo(t);
	const repairId = "rep-bg-ready";
	writeTransaction(stateDir, makeTx(repo, fromCommit, toCommit, repairId));
	writeFileSync(bootReadyPath(stateDir), JSON.stringify({ repairId, pid: process.pid, at: Date.now() }, null, 2));

	const res = spawnSync("/bin/sh", [BOOT_GUARD_SH], {
		env: {
			...process.env,
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_REPO_DIR: repo, // F6 白名单锚点（对齐部署形态，见首例注）
			MINIPIBOT_BIN: path.join(root, "nonexistent-bin"),
			MINIPIBOT_REPAIR_BOOT_TIMEOUT_S: "5",
			INVOCATION_ID: "test-systemd",
		},
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(res.status, 0, "有效 boot-ready 应退出 0");
	assert.equal(headOf(repo), toCommit, "就绪成功不应回滚 HEAD");
	assert.equal(readTransaction(stateDir)?.phase, "restarting", "不应改动 active.json phase");
});

test("boot-guard.sh：TS CLI 不可用时纯 shell git 兜底仍回滚 HEAD、还原 node_modules 并置 rolled-back", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const { root, stateDir, repo, fromCommit, toCommit } = setupRepo(t);
	const repairId = "rep-bg-shellfallback";
	const backupNm = path.join(repo, ".git", "minipibot-repair-backups", repairId, "node_modules.prev");
	mkdirSync(backupNm, { recursive: true });
	writeFileSync(path.join(backupNm, "marker.txt"), "restored-nm\n");
	mkdirSync(path.join(repo, "node_modules"), { recursive: true });
	writeFileSync(path.join(repo, "node_modules", "marker.txt"), "broken-nm\n");

	writeTransaction(stateDir, makeTx(repo, fromCommit, toCommit, repairId, { backupNodeModules: backupNm }));
	writeFileSync(bootReadyPath(stateDir), JSON.stringify({ repairId: "stale-other", pid: 999999 }));

	const res = spawnSync("/bin/sh", [BOOT_GUARD_SH], {
		env: {
			...process.env,
			MINIPIBOT_STATE_DIR: stateDir,
			MINIPIBOT_REPO_DIR: repo, // F6 白名单锚点（对齐部署形态，见首例注）
			MINIPIBOT_BIN: path.join(root, "nonexistent-bin"),
			MINIPIBOT_BOOT_FAILED_FAST: "1",
			INVOCATION_ID: "test-systemd",
		},
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(res.status, 1);
	assert.equal(headOf(repo), fromCommit, "纯 shell 兜底应将 HEAD 重置回 fromCommit");
	assert.equal(readFileSync(path.join(repo, "app.txt"), "utf8"), "baseline-v1\n");
	assert.equal(readFileSync(path.join(repo, "node_modules", "marker.txt"), "utf8"), "restored-nm\n", "纯 shell 兜底应还原 node_modules");
	assert.equal(readTransaction(stateDir)?.phase, "rolled-back", "active.json 应被改写为 rolled-back");
	assert.ok(!existsSync(bootReadyPath(stateDir)), "旧 boot-ready.json 应被清除");
});

test("boot-guard: 新回滚事务应使用当前源码处理，保留旧二进制直到核验恢复", {
	...skipUnless(hasUnixShell && !isWindows, "boot-guard.sh 需 POSIX /bin/sh"),
}, (t) => {
	const { root, stateDir, repo, fromCommit, toCommit } = setupRepo(t);
	const repairId = "rep-bg-current-cli";
	const bin = path.join(root, "minipibot");
	// F6（BRD-047）白名单：backupBinary fixture 移至写端唯一合法落点
	// <stateDir>/self-repair/backups/<repairId>/minipibot.prev（self-repair-install.ts installBinary）。
	const backup = path.join(stateDir, "self-repair", "backups", repairId, "minipibot.prev");
	mkdirSync(path.dirname(backup), { recursive: true });
	writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	writeFileSync(backup, "#!/bin/sh\nexit 0\n# previous binary\n", { mode: 0o755 });
	const cli = path.join(repo, "src", "cli", "index.ts");
	mkdirSync(path.dirname(cli), { recursive: true });
	writeFileSync(cli, `export { main } from ${JSON.stringify(CLI_INDEX_TS)};\n`);
	writeTransaction(stateDir, makeTx(repo, fromCommit, toCommit, repairId, { deployMode: "binary", installPrepared: true, binaryPath: bin, backupBinary: backup }));
	const res = spawnSync("/bin/sh", [BOOT_GUARD_SH], {
		env: { ...process.env, MINIPIBOT_STATE_DIR: stateDir, MINIPIBOT_REPO_DIR: repo,
			MINIPIBOT_BIN: bin, MINIPIBOT_COMPILED_EXECUTABLE: bin,
			MINIPIBOT_BOOT_FAILED_FAST: "1", INVOCATION_ID: "test-systemd" },
		encoding: "utf8", timeout: 15_000,
	});
	assert.equal(res.status, 1);
	assert.equal(headOf(repo), fromCommit);
	assert.equal(readTransaction(stateDir)?.phase, "rolled-back");
	assert.equal(readFileSync(bin, "utf8"), readFileSync(backup, "utf8"));
});
