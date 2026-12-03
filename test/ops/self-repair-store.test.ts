import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
	archiveTransaction, BOOT_READY_FILE, bootReadyPath, clearTransaction, fingerprintOf,
	GovernanceStore, IssueStore, loadProjects, PROJECT_NAME_RE, projectsFilePath,
	readHistory, readTransaction, resolveProject, saveProjects, selfRepairPath,
	transactionPath, validateProjectRepo, writeTransaction,
	type RepairTransaction,
} from "../../src/ops/self-repair-store.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-srstore-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	return dir;
}

let clock = 1_000_000;
const tick = () => { clock += 1_000; return clock; };

function baseTx(stateDir: string, repoDir: string, repairId = "rep-abc123"): RepairTransaction {
	return {
		repairId, project: "self", repoDir,
		branch: "autofix/iss-1-ab12", worktreeDir: selfRepairPath(stateDir, "tmp", repairId),
		fromCommit: "0123456789abcdef0123456789abcdef01234567",
		chatKey: "b:u:admin", owner: "admin", phase: "installing",
		startedAt: 1, updatedAt: 1,
	};
}

/* ---------------- fingerprint ---------------- */

test("fingerprintOf 标准化后稳定；标题/模块差异产生不同指纹", () => {
	const a = fingerprintOf("Router 超时!", "src/chat/router.ts");
	const b = fingerprintOf("router 超时！", "src/chat/router.ts");
	assert.equal(a, b, "标点/大小写差异应归一");
	assert.notEqual(a, fingerprintOf("router 时间超时", "src/chat/router.ts"));
	assert.notEqual(a, fingerprintOf("router 超时", "src/other.ts"));
	assert.equal(a, fingerprintOf("ROUTER  超时", "src/chat/router.ts"), "大小写与空白宽度归一");
	assert.match(a, /^[0-9a-f]{16}$/);
});

/* ---------------- IssueStore ---------------- */

test("IssueStore 同指纹合并计数、证据上限与容量淘汰", (t) => {
	const dir = fixture(t);
	const store = new IssueStore(dir, tick);
	const fp = fingerprintOf("重复超时", "src/chat/router.ts");
	const first = store.upsert({ fingerprint: fp, title: "重复超时", symptom: "s1", severity: "high" });
	assert.equal(first.merged, false);
	assert.equal(first.issue.occurrences, 1);
	const second = store.upsert({ fingerprint: fp, title: "重复超时", symptom: "s2", evidenceRefs: ["e1", "e2"] });
	assert.equal(second.merged, true);
	assert.equal(second.issue.occurrences, 2);
	assert.equal(second.issue.symptom, "s2");
	assert.ok(second.issue.evidenceRefs.includes("e1"));
	// 证据环形上限 8
	store.upsert({ fingerprint: fp, title: "重复超时", evidenceRefs: Array.from({ length: 20 }, (_, i) => `x${i}`) });
	assert.ok(store.get(first.issue.id)!.evidenceRefs.length <= 8);
	// 冷却
	store.dismiss(first.issue.id, 86_400_000);
	assert.equal(store.isCoolingDown(fp), true);
	// 不同指纹新建；塞满超过 50 条触发淘汰（优先终态）
	for (let i = 0; i < 55; i++) {
		store.upsert({ fingerprint: `fp-${i}`, title: `问题 ${i}` });
	}
	// dismiss 掉的是终态，会被优先淘汰
	const list = store.list();
	assert.ok(list.length <= 50, `容量上限 50，实际 ${list.length}`);
	// schema fail-closed
	writeFileSync(selfRepairPath(dir, "issues.json"), '{"issues": "bad"}');
	assert.throws(() => store.list(), /结构非法/);
});

test("IssueStore dismiss 未命中返回提示；get 兼容省略 iss- 前缀", (t) => {
	const dir = fixture(t);
	const store = new IssueStore(dir, tick);
	const { issue } = store.upsert({ fingerprint: "fp-x", title: "标题" });
	assert.match(store.dismiss("iss-nope", 1000), /未找到/);
	assert.equal(store.get("nope"), undefined);
	assert.equal(store.get(issue.id.replace(/^iss-/, ""))?.id, issue.id);
});

/* ---------------- GovernanceStore ---------------- */

test("GovernanceStore 每日配额、指纹上限、连续回滚冻结与解冻", (t) => {
	const dir = fixture(t);
	const store = new GovernanceStore(dir, tick);
	const opts = { dailyQuota: 2, maxPerFingerprint: 2 };
	assert.equal(store.canStartRepair("fp-a", opts).ok, true);
	store.recordRepairStarted("fp-a", "rep-1");
	store.recordRepairStarted("fp-a", "rep-2");
	// 每日配额（2/2）
	const quota = store.canStartRepair("fp-b", opts);
	assert.equal(quota.ok, false);
	assert.match(quota.reason!, /每日自修发布上限/);
	// 指纹次数（独立于配额先爆也能测：换新一天）
	store.recordRepairStarted("fp-a", "rep-3");
	const fpGate = store.canStartRepair("fp-a", { dailyQuota: 99, maxPerFingerprint: 2 });
	assert.equal(fpGate.ok, false);
	assert.match(fpGate.reason!, /上限 2/);
	// 连续回滚 ≥2 冻结
	assert.deepEqual(store.recordRollback("原因一"), { frozen: false });
	const second = store.recordRollback("原因二");
	assert.equal(second.frozen, true);
	const paused = store.canStartRepair("fp-c", opts);
	assert.equal(paused.ok, false);
	assert.match(paused.reason!, /冻结/);
	// recordVerified 清零连续回滚；resume 解冻
	store.resume();
	assert.equal(store.snapshot().paused, false);
	store.recordRepairStarted("fp-c", "rep-4");
	store.recordVerified();
	assert.equal(store.snapshot().consecutiveRollbacks, 0);
	assert.ok(store.snapshot().lastPublishedAt !== undefined);
	// 未冻结时 resume 提示
	assert.match(store.resume(), /未处于冻结/);
});

/* ---------------- 事务单 ---------------- */

test("事务单读写/归档/清除与 boot-ready 清理", (t) => {
	const dir = fixture(t);
	const repoDir = path.join(dir, "repo");
	const tx = baseTx(dir, repoDir);
	assert.equal(readTransaction(dir), undefined);
	writeTransaction(dir, tx);
	assert.equal(readTransaction(dir)?.repairId, "rep-abc123");
	assert.ok(existsSync(transactionPath(dir)));
	writeFileSync(bootReadyPath(dir), "{}\n");
	archiveTransaction(dir, { ...tx, phase: "verified" });
	assert.equal(readTransaction(dir), undefined, "归档后 active.json 应清除");
	assert.ok(!existsSync(bootReadyPath(dir)), "boot-ready 应一并清除");
	const history = readHistory(dir);
	assert.equal(history.length, 1);
	assert.equal(history[0]!.phase, "verified");
	assert.equal(readHistory(dir, "rep-abc123").length, 1);
	assert.equal(readHistory(dir, "rep-nope").length, 0);
	clearTransaction(dir);
	// 修复记录文件名经 readHistory 只认合法 JSON
	writeFileSync(selfRepairPath(dir, "history", "junk.json"), "not json");
	assert.equal(readHistory(dir).length, 1);
});

/* ---------------- 项目注册表 ---------------- */

test("projects.json 校验 fail-closed：保留名/命名/路径/枚举", (t) => {
	const dir = fixture(t);
	assert.deepEqual(loadProjects(dir), []);
	const bad = (projects: unknown[]) => {
		writeFileSync(projectsFilePath(dir), JSON.stringify({ projects }));
		assert.throws(() => loadProjects(dir));
	};
	bad([{ name: "self", repoDir: "/tmp/x" }]);
	bad([{ name: "Bad_Name", repoDir: "/tmp/x" }]);
	bad([{ name: "demo", repoDir: "relative/path" }]);
	bad([{ name: "demo", repoDir: "/tmp/x", applyMode: "auto" }]);
	bad([{ name: "demo", repoDir: "/tmp/x", repairEngine: "bogus" }]);
	bad([{ name: 42, repoDir: "/tmp/x" }]);
	bad(["not-an-object"]);
	writeFileSync(projectsFilePath(dir), '{"projects": 3}');
	assert.throws(() => loadProjects(dir), /必须是数组/);
	// 合法往返（可选字段以 undefined 回填，逐字段比较）
	const project = { name: "demo", repoDir: "/tmp/demo", applyMode: "patch-only" as const, protectedPaths: ["docs/"] };
	saveProjects(dir, [project]);
	const loaded = loadProjects(dir);
	assert.equal(loaded.length, 1);
	assert.equal(loaded[0]!.name, "demo");
	assert.equal(loaded[0]!.repoDir, "/tmp/demo");
	assert.equal(loaded[0]!.applyMode, "patch-only");
	assert.deepEqual(loaded[0]!.protectedPaths, ["docs/"]);
	assert.match(PROJECT_NAME_RE.source, /^\^/);
});

test("validateProjectRepo：非 git 目录/HOME 重叠/stateDir 重叠拒绝", (t) => {
	// repo 必须在 stateDir 之外（注册表拒绝重叠）——root/{state,repo} 布局
	const root = mkdtempSync(path.join(tmpdir(), "mpb-srstore-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const dir = path.join(root, "state");
	const repo = path.join(root, "repo");
	mkdirSync(dir, { recursive: true });
	const git = (args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
	mkdirSync(repo, { recursive: true });
	git(["init", "-q"]);
	git(["config", "user.email", "t@example.invalid"]);
	git(["config", "user.name", "t"]);
	assert.match(validateProjectRepo(repo, dir), /repo$/);
	// 非 git
	const plain = path.join(root, "plain");
	mkdirSync(plain);
	assert.throws(() => validateProjectRepo(plain, dir), /git 仓库/);
	// HOME 重叠：在 HOME 下临时建一个 git 仓库（测毕删除），验证 HOME 覆盖拒绝
	const home = process.env.HOME || process.env.USERPROFILE;
	if (home && path.resolve(home) !== path.resolve(root)) {
		const homeRepo = path.join(home, `.minipibot-selfrepair-test-${path.basename(root)}`);
		try {
			mkdirSync(homeRepo, { recursive: true });
			execFileSync("git", ["init", "-q"], { cwd: homeRepo, stdio: "ignore" });
			assert.throws(() => validateProjectRepo(homeRepo, dir), /主目录/);
		} finally {
			rmSync(homeRepo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	}
	// stateDir 本身 / stateDir 内部路径均拒绝（.git 检查在前，候选须是 git 仓库才走到重叠判定）
	execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
	assert.throws(() => validateProjectRepo(dir, dir), /状态目录重叠|主目录/);
	const inner = path.join(dir, "inner");
	mkdirSync(inner, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: inner, stdio: "ignore" });
	assert.throws(() => validateProjectRepo(inner, dir), /状态目录重叠/);
});

test("resolveProject：self 内置按运行态识别 deployMode；未注册项目报错", (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-srstore-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const dir = path.join(root, "state");
	const repo = path.join(root, "repo");
	mkdirSync(dir, { recursive: true });
	mkdirSync(repo, { recursive: true });
	writeFileSync(path.join(repo, ".gitkeep"), "");
	// self 需要 .git
	const config = { ...fakeConfig(dir), repoDir: repo };
	assert.throws(() => resolveProject(config, "self"), /不是 git 仓库/);
	execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
	const self = resolveProject(config, "self");
	assert.equal(self.isSelf, true);
	assert.equal(self.deployMode, process.env.MINIPIBOT_COMPILED_EXECUTABLE ? "binary" : "source");
	assert.equal(resolveProject(config).name, "self");
	assert.throws(() => resolveProject(config, "ghost"), /未注册的源代码项目/);
	// 外部项目注册后可解析
	saveProjects(dir, [{ name: "demo", repoDir: repo, applyMode: "full" }]);
	assert.equal(resolveProject(config, "demo").name, "demo");
	assert.equal(BOOT_READY_FILE, "self-repair/boot-ready.json");
});
