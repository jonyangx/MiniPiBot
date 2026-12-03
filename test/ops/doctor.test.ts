import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runDoctor, doctorExitCode, type DoctorContext } from "../../src/ops/doctor.ts";
import { SERVICE_NAME } from "../../src/ops/service.ts";
import { saveProjects, selfRepairPath } from "../../src/ops/self-repair-store.ts";
import { fakeConfig } from "../helpers.ts";

const fsRead = (p: string) => readFileSync(p, "utf8");

function ctx(_stateDir: string, over: Partial<DoctorContext> = {}): Partial<DoctorContext> {
	return {
		env: {},
		platform: "darwin",
		nodeVersion: "24.11.0",
		now: new Date("2026-11-28T12:00:00Z"),
		pidAlive: () => false,
		exists: (p: string) => existsSync(p),
		statfs: () => ({ bsize: 4096, bavail: 1024 * 1024 }),
		readText: (p: string) => fsRead(p),
		systemdActive: () => null,
		modelProbe: async () => ({ provider: "anthropic", id: "claude-haiku-4-5" }),
		...over,
	};
}

function byId(checks: Awaited<ReturnType<typeof runDoctor>>, id: string) {
	const c = checks.find((x) => x.id === id);
	assert.ok(c, `missing check ${id}: ${checks.map((x) => x.id).join(",")}`);
	return c;
}

test("doctor: 凭据缺失 error、wecom 关闭 info、空 jobs info、无日志 info", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const checks = await runDoctor(config, { ctx: ctx(dir) });
	assert.equal(byId(checks, "model-credentials").status, "error");
	assert.equal(byId(checks, "wecom").status, "info");
	assert.equal(byId(checks, "jobs").status, "info");
	assert.equal(byId(checks, "logs").status, "info");
	assert.equal(doctorExitCode(checks), 1);
});

test("doctor: state 目录缺失可 fix，权限过宽可 fix", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-doc-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const config = { ...fakeConfig(root), stateDir: path.join(root, "nested", "state") };
	mkdirSync(path.dirname(config.stateDir), { recursive: true });
	const checks = await runDoctor(config, { fix: true, ctx: ctx(root) });
	const dirs = byId(checks, "dirs");
	assert.ok(dirs.fixedNote, "dirs should be fixed");
	assert.ok(existsSync(config.stateDir) && existsSync(config.agentDir));
	// 修复后 state 目录 700，permissions 检查应为 ok
	assert.equal((statSync(config.stateDir).mode & 0o777), 0o700);
	assert.equal(byId(checks, "permissions").status, "ok");
});

test("doctor: env/auth 权限收紧；models.json 语法错误 error、$ENV 缺失 warn", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	writeFileSync(path.join(dir, "env"), "X=1");
	chmodSync(path.join(dir, "env"), 0o644);

	writeFileSync(config.modelsJsonPath, "{broken");
	let checks = await runDoctor(config, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(checks, "models-json").status, "error");

	writeFileSync(config.modelsJsonPath, JSON.stringify({ providers: { p: { apiKey: "$MISSING_KEY" } } }));
	checks = await runDoctor(config, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(checks, "models-json").status, "warn");
	assert.match(byId(checks, "models-json").detail, /MISSING_KEY/);

	checks = await runDoctor(config, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k", MISSING_KEY: "v" } }) });
	assert.equal(byId(checks, "models-json").status, "ok");

	const perms = await runDoctor(config, { fix: true, ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(perms, "permissions").status, "ok");
	assert.equal((statSync(path.join(dir, "env")).mode & 0o777), 0o600);
});

test("doctor: jobs 无效条目 warn、语法错误 error；磁盘紧张 error", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	writeFileSync(path.join(dir, "jobs.json"), JSON.stringify({
		jobs: [{ name: "a", intervalMs: 1000, prompt: "x" }, { name: 2, intervalMs: -1, prompt: "y" }],
	}));
	const ctxBad = ctx(dir, {
		env: { ANTHROPIC_API_KEY: "k" },
		statfs: () => ({ bsize: 4096, bavail: 1000 }), // ~4MB
	});
	const checks = await runDoctor(config, { ctx: ctxBad });
	assert.equal(byId(checks, "jobs").status, "warn");
	assert.match(byId(checks, "jobs").detail, /1 条无效/);
	assert.equal(byId(checks, "disk").status, "error");

	writeFileSync(path.join(dir, "jobs.json"), "{broken");
	const broken = await runDoctor(config, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(broken, "jobs").status, "error");
});

test("doctor: 守护进程过期 pid 可 fix；最近 24h ERROR warn", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const exited = spawnSync("true").pid;
	writeFileSync(path.join(dir, `${SERVICE_NAME}.pid`), String(exited));
	const pidPath = path.join(dir, `${SERVICE_NAME}.pid`);

	let checks = await runDoctor(config, { fix: true, ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	const service = byId(checks, "service");
	assert.equal(service.status, "warn");
	assert.ok(service.fixedNote, "stale pid should be fixed");
	assert.ok(!existsSync(pidPath), "pid file removed");

	mkdirSync(path.join(dir, "logs"), { recursive: true });
	const old = new Date(Date.parse("2026-11-28T12:00:00Z") - 48 * 3600 * 1000).toISOString();
	const recent = "2026-11-28T11:00:00.000Z";
	writeFileSync(path.join(dir, "logs", "minipibot.log"),
		`${old} [ERROR] old-noise\n${recent} [ERROR] recent-failure\n2026-11-28T10:00:00.000Z [INFO] fine\n`);
	checks = await runDoctor(config, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	const logs = byId(checks, "logs");
	assert.equal(logs.status, "warn");
	assert.match(logs.detail, /1 条 ERROR/);
	assert.match(logs.detail, /recent-failure/);
});

test("doctor: systemd active ok / failed error", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	let active: "active" | "failed" = "active";
	const mk = () => ctx(dir, {
		env: { ANTHROPIC_API_KEY: "k" },
		platform: "linux",
		exists: (p: string) => p === "/run/systemd/system" || p.endsWith(".service"),
		systemdActive: () => active,
	});
	const ok = await runDoctor(config, { ctx: mk() });
	assert.equal(byId(ok, "service").status, "ok");
	active = "failed";
	const bad = await runDoctor(config, { ctx: mk() });
	assert.equal(byId(bad, "service").status, "error");
});

test("doctor: 管理员/配对 bootstrap 体检——未配置 warn（指引配对），配置后 ok；审批模式说明", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-admin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	// 无管理员：warn + 配对指引（会话只有 memory 的根因直接可见）
	let checks = await runDoctor(config, { ctx: ctx(dir) });
	const admin = byId(checks, "admin");
	assert.equal(admin.status, "warn");
	assert.match(admin.detail, /尚未配置任何管理员/);
	assert.match(admin.suggestion ?? "", /配对/);
	assert.equal(byId(checks, "approval").status, "ok");
	// 配对后有管理员：ok（BRD-006 R6：写 config.json pairing 段）
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({ pairing: { pending: [], admins: ["jon"] } }));
	checks = await runDoctor(config, { ctx: ctx(dir) });
	assert.equal(byId(checks, "admin").status, "ok");
	assert.match(byId(checks, "admin").detail, /配对 1 个/);
	// 审批模式 off：info（脚本工具不注入的说明）
	checks = await runDoctor({ ...config, approvalMode: "off" }, { ctx: ctx(dir) });
	assert.equal(byId(checks, "approval").status, "info");
	assert.match(byId(checks, "approval").detail, /run_shell_script 不注入/);
	// 应用版本检查存在（info；fakeConfig repoDir 非 git → 未知）
	assert.match(byId(checks, "app-version").detail, /未知|^[0-9a-f]+$/);
});

test("doctor: 自修体检——未启用 info；缺 tsc warn（D5）；坏项目 error；残留事务 warn/终态不警告", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-sr-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const config = fakeConfig(dir);
	const env = { env: { ANTHROPIC_API_KEY: "k" } };
	// 默认未启用 → info 指引
	let checks = await runDoctor(config, { ctx: ctx(dir, env) });
	const off = byId(checks, "self-repair");
	assert.equal(off.status, "info");
	assert.match(off.detail, /未启用/);
	assert.match(off.detail, /MINIPIBOT_SELF_REPAIR=1/);

	// 启用但缺 tsc（fakeConfig repoDir = stateDir，无 node_modules）→ warn + D5 建议
	const enabled = { ...config, selfRepair: { ...config.selfRepair, enabled: true } };
	checks = await runDoctor(enabled, { ctx: ctx(dir, env) });
	const warn = byId(checks, "self-repair");
	assert.equal(warn.status, "warn");
	assert.match(warn.detail, /缺 typescript/);
	assert.match(warn.suggestion ?? "", /npm install/);

	// tsc 就绪 → ok（devDependencies 就绪 + 配额展示）
	mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
	writeFileSync(path.join(dir, "node_modules", ".bin", "tsc"), "#!/bin/sh\n");
	checks = await runDoctor(enabled, { ctx: ctx(dir, env) });
	const ok = byId(checks, "self-repair");
	assert.equal(ok.status, "ok");
	assert.match(ok.detail, /devDependencies 就绪/);
	assert.match(ok.detail, /bootTimeout=30s/);

	// 注册表中坏项目（非 git 目录）→ error + remove 指引
	const plain = path.join(dir, "plain");
	mkdirSync(plain, { recursive: true });
	saveProjects(dir, [{ name: "demo", repoDir: plain, applyMode: "full" }]);
	checks = await runDoctor(enabled, { ctx: ctx(dir, env) });
	const proj = byId(checks, "self-repair-projects");
	assert.equal(proj.status, "error");
	assert.match(proj.detail, /git 仓库/);
	assert.match(proj.suggestion ?? "", /setup project remove demo/);

	// 残留未收尾事务 → warn + boot-rollback 指引；终态事务不产生该行
	mkdirSync(selfRepairPath(dir), { recursive: true });
	writeFileSync(selfRepairPath(dir, "active.json"), JSON.stringify({ repairId: "rep-doc1", phase: "installing" }));
	checks = await runDoctor(enabled, { ctx: ctx(dir, env) });
	const active = byId(checks, "self-repair-active");
	assert.equal(active.status, "warn");
	assert.match(active.detail, /rep-doc1.*installing/);
	assert.match(active.suggestion ?? "", /boot-rollback/);
	writeFileSync(selfRepairPath(dir, "active.json"), JSON.stringify({ repairId: "rep-doc1", phase: "verified" }));
	checks = await runDoctor(enabled, { ctx: ctx(dir, env) });
	assert.ok(!checks.some((c) => c.id === "self-repair-active"), "终态事务不应警告");
});
