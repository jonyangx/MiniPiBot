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

test("GovernanceStore 每日配额、指纹上限与冷却过期、旧格式兼容、连续回滚冻结与解冻", (t) => {
	const dir = fixture(t);
	let now = 1_700_000_000_000;
	const store = new GovernanceStore(dir, () => now);
	const cooldownMs = 7 * 86_400_000;
	const opts = { dailyQuota: 2, maxPerFingerprint: 2, cooldownMs };
	assert.equal(store.canStartRepair("fp-a", opts).ok, true);
	// recordRepairStarted 只记指纹尝试，不消耗每日发布配额
	store.recordRepairStarted("fp-a", "rep-1", cooldownMs);
	store.recordRepairStarted("fp-a", "rep-2", cooldownMs);
	assert.equal(store.snapshot().dailyCount.count, 0, "started 不应消耗每日发布配额");
	assert.equal(store.canStartRepair("fp-b", opts).ok, true, "未发布时其他指纹不受每日配额阻塞");
	// 同指纹达到上限，在冷却期内拒绝
	const fpGate = store.canStartRepair("fp-a", opts);
	assert.equal(fpGate.ok, false);
	assert.match(fpGate.reason!, /上限 2/);
	// 冷却期满后自动重置，允许重新进入修复，且重新计数从 1 开始
	now += cooldownMs;
	assert.equal(store.canStartRepair("fp-a", opts).ok, true, "冷却期满后应自动放行");
	store.recordRepairStarted("fp-a", "rep-3", cooldownMs);
	assert.deepEqual(store.snapshot().fingerprintAttempts["fp-a"], { count: 1, updatedAt: now });
	// recordRepairPublished 才消耗每日发布配额
	store.recordRepairPublished("rep-3");
	store.recordRepairPublished("rep-4");
	const quota = store.canStartRepair("fp-b", opts);
	assert.equal(quota.ok, false);
	assert.match(quota.reason!, /每日自修发布上限/);
	// 跨天后每日发布配额自动清零
	now += 86_400_000;
	assert.equal(store.canStartRepair("fp-b", opts).ok, true);
	// 兼容旧盘 number 格式 fingerprintAttempts
	writeFileSync(selfRepairPath(dir, "state.json"), JSON.stringify({
		paused: false,
		consecutiveRollbacks: 0,
		dailyCount: { day: "", count: 0 },
		fingerprintAttempts: { "fp-legacy": 2 },
	}));
	assert.deepEqual(store.snapshot().fingerprintAttempts["fp-legacy"], { count: 2, updatedAt: 0 });
	assert.equal(store.canStartRepair("fp-legacy", opts).ok, false);
	// 连续回滚 ≥2 冻结
	assert.deepEqual(store.recordRollback("原因一"), { frozen: false });
	const second = store.recordRollback("原因二");
	assert.equal(second.frozen, true);
	const paused = store.canStartRepair("fp-c", opts);
	assert.equal(paused.ok, false);
	assert.match(paused.reason!, /冻结/);
	// resume 解冻并清空 fingerprintAttempts
	store.resume();
	assert.equal(store.snapshot().paused, false);
	assert.deepEqual(store.snapshot().fingerprintAttempts, {});
	assert.equal(store.canStartRepair("fp-legacy", opts).ok, true);
	// recordVerified 清零连续回滚并记 lastPublishedAt
	store.recordRepairStarted("fp-c", "rep-5", cooldownMs);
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

test("validateProjectRepo：允许 HOME 内子仓库；拒绝覆盖 HOME、非 git 目录与 stateDir 重叠", (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-srstore-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const fakeHome = path.join(root, "home");
	const dir = path.join(fakeHome, ".minipibot");
	const appRepo = path.join(fakeHome, "my-app");
	mkdirSync(dir, { recursive: true });
	mkdirSync(appRepo, { recursive: true });
	const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
	git(appRepo, ["init", "-q"]);
	git(appRepo, ["config", "user.email", "t@example.invalid"]);
	git(appRepo, ["config", "user.name", "t"]);
	// HOME 内的子仓库（如 /home/pi/my-app）必须放行
	assert.match(validateProjectRepo(appRepo, dir, fakeHome), /my-app$/);
	// HOME 本身与 HOME 的父目录必须拒绝（即使不是 git 仓库也明确提示覆盖主目录）
	assert.throws(() => validateProjectRepo(fakeHome, dir, fakeHome), /主目录/);
	assert.throws(() => validateProjectRepo(root, dir, fakeHome), /主目录/);
	// 非 git 目录拒绝
	const plain = path.join(fakeHome, "plain");
	mkdirSync(plain);
	assert.throws(() => validateProjectRepo(plain, dir, fakeHome), /git 仓库/);
	// stateDir 本身与 stateDir 内部路径均拒绝
	git(dir, ["init", "-q"]);
	assert.throws(() => validateProjectRepo(dir, dir, fakeHome), /状态目录重叠/);
	const inner = path.join(dir, "inner");
	mkdirSync(inner, { recursive: true });
	git(inner, ["init", "-q"]);
	assert.throws(() => validateProjectRepo(inner, dir, fakeHome), /状态目录重叠/);
});

test("resolveProject：self 默认 patch-only 且尊重 selfApplyMode；按运行态识别 deployMode；未注册项目报错", (t) => {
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
	assert.equal(self.applyMode, "patch-only");
	assert.equal(self.deployMode, process.env.MINIPIBOT_COMPILED_EXECUTABLE ? "binary" : "source");
	const fullConfig = { ...config, selfRepair: { ...config.selfRepair, selfApplyMode: "full" as const } };
	assert.equal(resolveProject(fullConfig, "self").applyMode, "full");
	assert.equal(resolveProject(config).name, "self");
	assert.throws(() => resolveProject(config, "ghost"), /未注册的源代码项目/);
	// 外部项目注册后可解析
	saveProjects(dir, [{ name: "demo", repoDir: repo, applyMode: "full" }]);
	assert.equal(resolveProject(config, "demo").name, "demo");
	assert.equal(BOOT_READY_FILE, "self-repair/boot-ready.json");
});
