import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runDoctor, doctorExitCode, platformLine, type DoctorContext } from "../../src/ops/doctor.ts";
import { SERVICE_NAME } from "../../src/ops/service.ts";
import { saveProjects, selfRepairPath } from "../../src/ops/self-repair-store.ts";
import { tscBinName } from "../../src/infra/platform.ts";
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
	// 修复后 state 目录 700，permissions 检查应为 ok（BRD-013 R9：Windows 无 mode 位，mode 断言仅 POSIX）
	if (process.platform !== "win32") assert.equal((statSync(config.stateDir).mode & 0o777), 0o700);
	assert.equal(byId(checks, "permissions").status, "ok");
});

test("doctor: env/auth 权限收紧；models.json 语法错误 error、$ENV 缺失 warn", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	writeFileSync(path.join(dir, ".env"), "X=1");
	chmodSync(path.join(dir, ".env"), 0o644);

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
	if (process.platform !== "win32") assert.equal((statSync(path.join(dir, ".env")).mode & 0o777), 0o600); // Windows 无 mode 位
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

test("doctor tmp 体检：占用披露 ok；超容量护栏 / 超龄条目 warn（BRD-018 F4）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-tmp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	mkdirSync(config.tmpDir, { recursive: true });

	// 空盘 + 容量护栏关闭 → ok（观测不动盘）
	let checks = await runDoctor(config, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(checks, "tmp").status, "ok");
	assert.match(byId(checks, "tmp").detail, /占用/);

	// 超龄条目 + 清扫开启 → warn 指向清扫健康
	const stale = path.join(config.tmpDir, "stale.bin");
	writeFileSync(stale, "x");
	// 远早于 ctx.now（2026-11-28）的超龄条目
	const ancient = new Date("2026-11-01T00:00:00Z");
	utimesSync(stale, ancient, ancient);
	checks = await runDoctor(config, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(checks, "tmp").status, "warn");
	assert.match(byId(checks, "tmp").suggestion ?? "", /清扫/);

	// 清扫关闭：超龄条目符合预期 → 回落 ok
	const off = { ...config, tmpCleanup: { ...config.tmpCleanup, enabled: false } };
	checks = await runDoctor(off, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(checks, "tmp").status, "ok");

	// 超容量护栏（1 MiB 上限 vs 2 MiB 文件）→ warn 指向 tmp clean
	const over = { ...config, tmpCleanup: { ...config.tmpCleanup, enabled: false, maxTotalMiB: 1 } };
	writeFileSync(path.join(config.tmpDir, "big.bin"), "x".repeat(2 * 1024 * 1024));
	checks = await runDoctor(over, { ctx: ctx(dir, { env: { ANTHROPIC_API_KEY: "k" } }) });
	assert.equal(byId(checks, "tmp").status, "warn");
	assert.match(byId(checks, "tmp").suggestion ?? "", /tmp clean/);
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
	writeFileSync(path.join(dir, "node_modules", ".bin", tscBinName()), "#!/bin/sh\n"); // 按平台命名（win32 是 tsc.cmd）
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

/* ---------------- BRD-013 R8：Platform 行 + 平台分组检查 ---------------- */

test("BRD-013 R8: platformLine——os/arch/服务后端/沙箱能力摘要（与 platformInfo 同源）", () => {
	const config = fakeConfig(mkdtempSync(path.join(tmpdir(), "mpb-dr-pl-")));
	const line = platformLine(config);
	if (process.platform === "darwin") assert.match(line, /^macOS arm64 · 服务: launchd · 沙箱: gate-only/);
	else if (process.platform === "win32") assert.match(line, /^Windows/);
	else assert.match(line, /^Linux .* · 服务: /);
	assert.ok(line.includes("沙箱:"));
});

test("BRD-013 R8: darwin 平台分组——launchctl 已加载 ok / 未加载 info + install 指引", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-dr-darwin-"));
	const config = fakeConfig(dir);
	let checks = await runDoctor(config, { ctx: ctx(dir, { platform: "darwin", run: (cmd, args) => ({ status: cmd === "launchctl" && args[0] === "print" ? 0 : 1, stdout: "", stderr: "" }) }) });
	assert.equal(byId(checks, "service-backend").status, "ok");
	checks = await runDoctor(config, { ctx: ctx(dir, { platform: "darwin", run: () => ({ status: 1, stdout: "", stderr: "error" }) }) });
	const darwin = byId(checks, "service-backend");
	assert.equal(darwin.status, "info");
	assert.match(darwin.suggestion ?? "", /service install/);
});

test("BRD-013 R8: win32 平台分组——schtasks/wsl/chcp/长路径 + shell 缺失 warn", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-dr-win-"));
	const config = fakeConfig(dir);
	const checks = await runDoctor(config, {
		ctx: ctx(dir, {
			platform: "win32",
			run: (cmd, args) => {
				if (cmd === "schtasks") return { status: 0, stdout: "TaskName: MiniPiBot", stderr: "" };
				if (cmd === "wsl.exe") return { status: 0, stdout: "", stderr: "" };
				if (cmd === "cmd.exe") return { status: 0, stdout: "活动代码页: 936", stderr: "" };
				if (cmd === "reg.exe") return { status: 0, stdout: "LongPathsEnabled REG_DWORD 0x1", stderr: "" };
				return { status: 1, stdout: "", stderr: "" };
			},
			// 注入 exists 缝：cmd.exe/powershell.exe 均不可用 → win-shell warn（fail-closed 呈现，不误报 ok）
			exists: (p: string) => !/(?:cmd|powershell)\.exe$/i.test(p) && existsSync(p),
		}),
	});
	assert.equal(byId(checks, "service-backend").status, "ok");
	const wsl = byId(checks, "win-wsl");
	assert.equal(wsl.status, "ok");
	assert.match(wsl.detail, /wsl/);
	assert.match(byId(checks, "win-codepage").detail, /936/);
	assert.match(byId(checks, "win-longpath").detail, /LongPathsEnabled 已开启/);
	const shell = byId(checks, "win-shell");
	assert.equal(shell.status, "warn");
	assert.match(shell.label, /shell（cmd\/PowerShell）/);
	assert.match(shell.suggestion ?? "", /shell|cmd\.exe|powershell/);
});

test("BRD-013 R8: 沙箱能力检查——probe 归因进 detail（gate-only 降级可见 + AppArmor fix）", async (t) => {
	const { resetCodingSandboxCache } = await import("../../tools/coding-sandbox.ts");
	resetCodingSandboxCache();
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-dr-sandbox-"));
	const config = fakeConfig(dir);
	config.sandboxMode = "auto";
	const checks = await runDoctor(config, { ctx: ctx(dir, { platform: "linux" }) });
	const sandbox = byId(checks, "coding-sandbox");
	if (process.platform !== "linux") {
		// 非 linux 探测短路降级——detail 写明 gate-only + 能力摘要
		assert.match(sandbox.detail, /gate-only/);
		assert.match(sandbox.detail, /沙箱:|gate-only/);
	}
	resetCodingSandboxCache();
});

test("doctor model-roles：vision 声明矩阵 + imageGen 生效联动 + 未配置 info（多模型自适应切换）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-doc-roles-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const modelsJson = JSON.stringify({
		providers: {
			minimax: { baseUrl: "https://api.minimaxi.com/v1", apiKey: "$DOC_ROLE_KEY", api: "openai-completions", models: [
				{ id: "MiniMax-H3-Image", input: ["text", "image"] },
				{ id: "text-only", input: ["text"] },
			] },
			// 默认模型条目：fallback=主模型同键判需该条目在目录中可解析（先过 validateSelection 再判同键）
			anthropic: { baseUrl: "https://api.anthropic.com", apiKey: "$DOC_ROLE_KEY", models: [{ id: "claude-haiku-4-5" }] },
		},
	});
	writeFileSync(path.join(dir, "models.json"), modelsJson);

	// 未配置角色键 → ok，detail 提示未配置
	const base = { ...fakeConfig(dir), visionModel: undefined, imageGenModel: undefined };
	let checks = await runDoctor(base, { ctx: ctx(dir, { env: { DOC_ROLE_KEY: "k" } }) });
	const unset = byId(checks, "model-roles");
	assert.equal(unset.status, "ok");
	assert.match(unset.detail, /未配置角色模型键/);

	// vision 合法（声明 image）+ imageGen 条目齐全但 media.enabled=false → warn 联动提示
	const config = { ...fakeConfig(dir), visionModel: "minimax/MiniMax-H3-Image", imageGenModel: "minimax/MiniMax-H3-Image" };
	checks = await runDoctor(config, { ctx: ctx(dir, { env: { DOC_ROLE_KEY: "k" } }) });
	const roles = byId(checks, "model-roles");
	assert.equal(roles.status, "warn");
	assert.match(roles.detail, /vision=minimax\/MiniMax-H3-Image（图片理解）/);
	assert.match(roles.detail, /media\.enabled=false/);
	assert.match(roles.suggestion ?? "", /media 段/);

	// media.enabled=true → 全 ok
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({ media: { enabled: true } }));
	checks = await runDoctor(config, { ctx: ctx(dir, { env: { DOC_ROLE_KEY: "k" } }) });
	const healthy = byId(checks, "model-roles");
	assert.equal(healthy.status, "ok");
	assert.match(healthy.detail, /imageGen=minimax\/MiniMax-H3-Image（图片生成，额度内免审批）/);

	// vision 条目未声明 image → warn 补声明建议；imageGen 缺 $ENV 凭据 → warn
	const degraded = { ...fakeConfig(dir), visionModel: "minimax/text-only", imageGenModel: "minimax/MiniMax-H3-Image" };
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({ media: { enabled: true } }));
	checks = await runDoctor(degraded, { ctx: ctx(dir, { env: {} }) });
	const warns = byId(checks, "model-roles");
	assert.equal(warns.status, "warn");
	assert.match(warns.detail, /未声明 image 输入（input=\[text\]）/);
	assert.match(warns.detail, /DOC_ROLE_KEY|可解析的 apiKey/, "缺凭据提示");
	assert.match(warns.suggestion ?? "", /"input": \["text","image"\]/);

	// vision 键指向目录外模型 → warn 无效回退
	const invalid = { ...fakeConfig(dir), visionModel: "ghost/missing", imageGenModel: undefined };
	checks = await runDoctor(invalid, { ctx: ctx(dir, { env: {} }) });
	assert.match(byId(checks, "model-roles").detail, /vision=ghost\/missing 无效/);

	// fallback 键指向目录外模型 → warn 故障转移不可用
	const fbInvalid = { ...fakeConfig(dir), visionModel: undefined, imageGenModel: undefined, fallbackModel: "ghost/missing" };
	checks = await runDoctor(fbInvalid, { ctx: ctx(dir, { env: {} }) });
	const fbBad = byId(checks, "model-roles");
	assert.equal(fbBad.status, "warn");
	assert.match(fbBad.detail, /fallback=ghost\/missing 无效（.*）——故障转移不可用/);

	// fallback 与主模型相同 → warn 无转移效果
	const sameCfg = fakeConfig(dir);
	const fbSame = { ...sameCfg, visionModel: undefined, imageGenModel: undefined, fallbackModel: `${sameCfg.modelProvider}/${sameCfg.modelId}` };
	checks = await runDoctor(fbSame, { ctx: ctx(dir, { env: {} }) });
	assert.match(byId(checks, "model-roles").detail, /与主模型相同——无转移效果/);

	// fallback 合法且异于主模型 → ok
	const fbOk = { ...fakeConfig(dir), visionModel: undefined, imageGenModel: undefined, fallbackModel: "minimax/text-only" };
	checks = await runDoctor(fbOk, { ctx: ctx(dir, { env: { DOC_ROLE_KEY: "k" } }) });
	const fbGood = byId(checks, "model-roles");
	assert.equal(fbGood.status, "ok");
	assert.match(fbGood.detail, /fallback=minimax\/text-only（主模型不可用时故障转移，按会话黏贴）/);
});
