import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import {
	migrateLegacyConfig,
	migrateRunStateOut,
	readConfigJson,
	readRuntimeSection,
	reloadHotConfig,
	staleLegacyFiles,
	updateConfigJson,
	updateRuntimeSection,
	validateConfigJson,
	writeConfigJson,
} from "../../src/config/runtime-config.ts";
import { loadConfig, type AppConfig } from "../../src/config/config.ts";
import { runSetupCommand } from "../../src/cli/commands/setup-compat.ts";
import { defaultAllowlist } from "../../tools/guard-defaults.ts";
import { platformId } from "../../src/infra/platform.ts";

function tmp(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-cfg-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function withEnv(t: TestContext, vars: Record<string, string | undefined>, run: () => void): void {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(vars)) {
		prev[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	t.after(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
	run();
}

/* ---------------- 读写与运行段 ---------------- */

test("readConfigJson：缺失返回 {}；空文件返回 {}；损坏 JSON 抛错（fail-closed）", (t) => {
	const dir = tmp(t);
	assert.deepEqual(readConfigJson(dir), {});
	fs.writeFileSync(path.join(dir, "config.json"), "");
	assert.deepEqual(readConfigJson(dir), {});
	fs.writeFileSync(path.join(dir, "config.json"), "{broken");
	assert.throws(() => readConfigJson(dir), /不是有效 JSON/);
	fs.writeFileSync(path.join(dir, "config.json"), "[]");
	assert.throws(() => readConfigJson(dir), /必须是对象/);
});

test("updateRuntimeSection：只改目标段、保留运营者键与未知键", (t) => {
	const dir = tmp(t);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		bash: { allowlist: ["uptime"] },
		approval: { mode: "off", always: ["ls"] },
		unknownSection: { keep: true },
	}));
	updateRuntimeSection(dir, "pairing", () => ({ admins: ["u1"], pending: [] }));
	const doc = readConfigJson(dir);
	assert.deepEqual((doc.pairing as { admins: string[] }).admins, ["u1"]);
	assert.deepEqual((doc.bash as { allowlist: string[] }).allowlist, ["uptime"], "运营者 bash.allowlist 保留");
	assert.equal((doc.approval as { mode: string }).mode, "off", "运营者 approval.mode 保留");
	assert.deepEqual((doc.approval as { always: string[] }).always, ["ls"], "approval.always（原运行段）保留");
	assert.deepEqual((doc.unknownSection as { keep: boolean }).keep, true, "未知段保留");
	// 再次更新另一段仍不覆盖
	updateRuntimeSection(dir, "sandbox", () => ({ grants: [] }));
	assert.deepEqual((doc2(readConfigJson(dir)).pairing as { admins: string[] }).admins, ["u1"]);
	function doc2(d: Record<string, unknown>) { return d; }
});

test("配置事务：并发进程明确收到忙，重试保留先提交的变更", (t) => {
	const dir = tmp(t);
	const configModule = new URL("../../src/config/runtime-config.ts", import.meta.url);
	const child = () => spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import { updateRuntimeSection } from ${JSON.stringify(configModule.href)};
		updateRuntimeSection(process.argv[1], "pairing", () => ({ admins: ["operator"], pending: [] }));
	`, dir], { encoding: "utf8", timeout: 5_000 });
	updateConfigJson(dir, (doc, save) => {
		doc.gateway = { a2aSkills: [] };
		save();
		const blocked = child();
		assert.ifError(blocked.error);
		assert.equal(blocked.status, 1);
		assert.match(blocked.stderr, /config\.json 正在更新/);
		assert.deepEqual(readConfigJson(dir), {});
	});
	const retry = child();
	assert.ifError(retry.error);
	assert.equal(retry.status, 0, retry.stderr);
	assert.deepEqual(readConfigJson(dir), {
		gateway: { a2aSkills: [] },
		pairing: { admins: ["operator"], pending: [] },
	});
	assert.throws(() => updateRuntimeSection(dir, "gateway", () => ({ a2aServerPort: -1 })), /gateway\.a2aServerPort/);
	assert.deepEqual(readConfigJson(dir).gateway, { a2aSkills: [] });
});

test("readRuntimeSection：缺失段返回 fallback；损坏容错返回 fallback", (t) => {
	const dir = tmp(t);
	assert.deepEqual(readRuntimeSection(dir, "pairing", { admins: [] }), { admins: [] });
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ pairing: { admins: ["a"] } }));
	assert.deepEqual(readRuntimeSection<{ admins: string[] }>(dir, "pairing", { admins: [] }).admins, ["a"]);
	fs.writeFileSync(path.join(dir, "config.json"), "{broken");
	assert.deepEqual(readRuntimeSection(dir, "pairing", { admins: [] }), { admins: [] }, "损坏不抛错");
});

/* ---------------- 迁移 ---------------- */

test("migrateLegacyConfig：五个旧文件一次性导入 config.json；幂等（重跑不再导入）；旧文件保留", (t) => {
	const dir = tmp(t);
	fs.writeFileSync(path.join(dir, "approvals.json"), JSON.stringify({ commands: ["systemctl status nginx"] }));
	fs.writeFileSync(path.join(dir, "sandbox-grants.json"), JSON.stringify({ grants: [{ host: "/data/proj", mode: "rw", at: 1 }] }));
	fs.writeFileSync(path.join(dir, "pairings.json"), JSON.stringify({ admins: ["u1"], pending: [{ code: "AB2CD3", userid: "u2", expiresAt: 9e15 }] }));
	fs.writeFileSync(path.join(dir, "models.enabled.json"), JSON.stringify({ models: ["magpie/glm-5"] }));
	fs.writeFileSync(path.join(dir, "skill-proposals.json"), JSON.stringify({ chats: { "bot:u:u1": { adopted: ["sk"], rejected: [] } } }));

	const migrated = migrateLegacyConfig(dir);
	assert.deepEqual(new Set(migrated), new Set(["approval", "sandbox", "pairing", "models", "reflection"]));
	const doc = readConfigJson(dir);
	assert.deepEqual((doc.approval as { always: string[] }).always, ["systemctl status nginx"]);
	assert.deepEqual((doc.sandbox as { grants: Array<{ host: string }> }).grants.map((g) => g.host), ["/data/proj"]);
	assert.deepEqual((doc.pairing as { admins: string[] }).admins, ["u1"]);
	assert.deepEqual((doc.models as { enabled: string[] }).enabled, ["magpie/glm-5"]);
	assert.deepEqual(Object.keys((doc.reflection as { state: Record<string, unknown> }).state), ["bot:u:u1"]);
	// BRD-010：run-state.json 不再迁入（遥测恢复独立文件）
	assert.equal(doc.runtime, undefined, "runtime 段不再是迁移目标");
	// 旧文件仍在盘（回滚安全）
	for (const name of ["approvals.json", "sandbox-grants.json", "pairings.json", "models.enabled.json", "skill-proposals.json"]) {
		assert.ok(fs.existsSync(path.join(dir, name)), `${name} 保留`);
	}
	// 幂等：重跑不重复导入（段已存在）
	assert.deepEqual(migrateLegacyConfig(dir), []);
	// 已手工配置的段不被旧文件覆盖
	fs.writeFileSync(path.join(dir, "pairings.json"), JSON.stringify({ admins: ["hacker"] }));
	assert.deepEqual(migrateLegacyConfig(dir), []);
	assert.deepEqual(readRuntimeSection<{ admins: string[] }>(dir, "pairing", { admins: [] }).admins, ["u1"], "已配置段优先于旧文件");
});

test("staleLegacyFiles：config.json 存在 + 旧文件在盘 → 标注为陈旧副本", (t) => {
	const dir = tmp(t);
	assert.deepEqual(staleLegacyFiles(dir), []);
	fs.writeFileSync(path.join(dir, "approvals.json"), "{}");
	fs.writeFileSync(path.join(dir, "config.json"), "{}");
	assert.deepEqual(staleLegacyFiles(dir), ["approvals.json"]);
});

/* ---------------- BRD-010：run-state 反向迁移 ---------------- */

test("migrateRunStateOut：config 段导出回独立文件并删段；幂等；运营者键保留；runtime 段空壳收敛", (t) => {
	const dir = tmp(t);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		bash: { allowlist: ["uptime"] },
		runtime: { runState: { runs: [{ pid: 7, startedAt: 1_700_000_000_000 }] } },
	}));
	assert.equal(migrateRunStateOut(dir), true, "首次迁移返回 true");
	const runs = (JSON.parse(fs.readFileSync(path.join(dir, "run-state.json"), "utf8")) as { runs: Array<{ pid: number }> }).runs;
	assert.deepEqual(runs.map((r) => r.pid), [7], "遥测数据完整落地独立文件");
	const doc = readConfigJson(dir);
	assert.equal(doc.runtime, undefined, "runtime 段删空后整段收敛（D2 不留空壳）");
	assert.deepEqual((doc.bash as { allowlist: string[] }).allowlist, ["uptime"], "运营者键保留");
	// 幂等：段已删，重跑无动作
	assert.equal(migrateRunStateOut(dir), false);
});

test("migrateRunStateOut：双写冲突以 run-state.json 为准（D1：只删 config 段，不覆盖文件）", (t) => {
	const dir = tmp(t);
	fs.writeFileSync(path.join(dir, "run-state.json"), JSON.stringify({ runs: [{ pid: 100, startedAt: 1 }] }));
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		runtime: { runState: { runs: [{ pid: 200, startedAt: 2 }] } },
	}));
	assert.equal(migrateRunStateOut(dir), true);
	const runs = (JSON.parse(fs.readFileSync(path.join(dir, "run-state.json"), "utf8")) as { runs: Array<{ pid: number }> }).runs;
	assert.deepEqual(runs.map((r) => r.pid), [100], "独立文件不被迁移覆盖");
	assert.equal(readConfigJson(dir).runtime, undefined, "config 段仍被清除");
});

test("migrateRunStateOut：runtime 段有其他键时只删 runState（保留同段兄弟键）；空/非法 runs 只删段不建文件", (t) => {
	const dir = tmp(t);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		runtime: { futureKey: { keep: true }, runState: { runs: "junk" } },
	}));
	assert.equal(migrateRunStateOut(dir), true);
	const doc = readConfigJson(dir);
	assert.deepEqual((doc.runtime as { futureKey: { keep: boolean } }).futureKey, { keep: true }, "同段其他键保留");
	assert.equal((doc.runtime as Record<string, unknown>).runState, undefined);
	assert.ok(!fs.existsSync(path.join(dir, "run-state.json")), "无合法 runs 不建文件");
});

test("migrateRunStateOut：损坏 config.json fail-open 不抛错；无 runtime 段无动作", (t) => {
	const dir = tmp(t);
	fs.writeFileSync(path.join(dir, "config.json"), "{broken");
	assert.equal(migrateRunStateOut(dir), false, "损坏不抛错、不迁移");
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ bash: { allowlist: ["ls"] } }));
	assert.equal(migrateRunStateOut(dir), false, "无 runtime.runState 段无动作");
	assert.deepEqual((readConfigJson(dir) as { bash: { allowlist: string[] } }).bash, { allowlist: ["ls"] }, "原文件未被重写");
});

test("loadConfig 启动路径：存量 runtime.runState 段被自动反向迁出；schema 校验不受影响", (t) => {
	const dir = tmp(t);
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		approval: { mode: "off" },
		runtime: { runState: { runs: [{ pid: 42, startedAt: 1_700_000_000_000 }] } },
	}));
	withEnv(t, { MINIPIBOT_STATE_DIR: dir }, () => {
		const config = loadConfig();
		assert.equal(config.approvalMode, "off");
		assert.ok(fs.existsSync(path.join(dir, "run-state.json")), "loadConfig 完成反向迁移：独立文件落地");
		assert.equal(readConfigJson(dir).runtime, undefined, "config.json 段已删除");
	});
});

/* ---------------- schema 校验 ---------------- */

test("validateConfigJson：类型错误报错；未知键不报错（前向兼容）", (t) => {
	const dir = tmp(t);
	assert.deepEqual(validateConfigJson(dir), []);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ bash: { allowlist: "not-array" } }));
	assert.match(validateConfigJson(dir).join(""), /bash\.allowlist/);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ approval: { mode: "weird" } }));
	assert.match(validateConfigJson(dir).join(""), /approval\.mode/);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ futureSection: { x: 1 }, tmp: { hour: 99 } }));
	assert.match(validateConfigJson(dir).join(""), /tmp\.hour/);
	assert.ok(!validateConfigJson(dir).join("").includes("futureSection"), "未知段不报错");
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ limits: { toolCallLimit: 20, toolResultMaxChars: 100000 } }));
	assert.deepEqual(validateConfigJson(dir), []);
});

test("validateConfigJson：models.vision / models.imageGen / models.fallback 角色键（provider/id 格式）", (t) => {
	const dir = tmp(t);
	// 合法：provider/id 格式通过
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { vision: "minimax/MiniMax-H3-Image", imageGen: "openai/gpt-image-1", fallback: "openai/gpt-4o-mini" } }));
	assert.deepEqual(validateConfigJson(dir), []);
	// 非法：缺 id 段 / 缺 provider 段 / 非字符串
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { vision: "nosep" } }));
	assert.match(validateConfigJson(dir).join(""), /models\.vision/);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { vision: "/no-provider" } }));
	assert.match(validateConfigJson(dir).join(""), /models\.vision/);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { imageGen: 42 } }));
	assert.match(validateConfigJson(dir).join(""), /models\.imageGen/);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { fallback: "nosep" } }));
	assert.match(validateConfigJson(dir).join(""), /models\.fallback/);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { fallback: true } }));
	assert.match(validateConfigJson(dir).join(""), /models\.fallback/);
	// models.enabled 仍为数组语义
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { enabled: ["minimax/MiniMax-H3-Image"], vision: "minimax/MiniMax-H3-Image", fallback: "openai/gpt-4o-mini" } }));
	assert.deepEqual(validateConfigJson(dir), []);
});

test("validateConfigJson：BRD-008 B 六新段（mcp/web/jobs/checkpoints/panel/agents）fail-closed 边界", (t) => {
	const dir = tmp(t);
	// 合法：全部新段合法值。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		mcp: { enabled: true, maxInFlight: 4, servers: { docs: { url: "https://mcp.internal/mcp", exposure: "deferred" } } },
		web: { searchProvider: "searxng", searchBaseUrl: "http://10.0.0.5:8080", searchMaxResults: 10, extractMaxUrls: 5 },
		jobs: { maxActive: 16, timeoutMs: 7_200_000, ringBufferBytes: 2 * 1024 * 1024, spillEnabled: false },
		checkpoints: { enabled: true, maxFiles: 100, maxTotalBytes: 256 * 1024 * 1024 },
		panel: { maxActiveTasks: 500, retentionDays: 365, dueActions: true },
		agents: { maxParallelSubtasks: 4 },
	}));
	assert.deepEqual(validateConfigJson(dir), [], "恰达上限全部接受");
	// OBS-3：作业时限超 7200s 拒启。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ jobs: { timeoutMs: 7_200_001 } }));
	assert.match(validateConfigJson(dir).join(""), /jobs\.timeoutMs/);
	// 恰达下限。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ jobs: { timeoutMs: 1000 } }));
	assert.deepEqual(validateConfigJson(dir), []);
	// mcp.servers 非对象拒。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mcp: { servers: [] } }));
	assert.match(validateConfigJson(dir).join(""), /mcp\.servers/);
	// web.searchBaseUrl 非 http(s) 拒；面板活跃任务越界拒；委派并行越界拒。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ web: { searchBaseUrl: "ftp://x" }, panel: { maxActiveTasks: 501 }, agents: { maxParallelSubtasks: 5 } }));
	const errors = validateConfigJson(dir).join("");
	assert.match(errors, /web\.searchBaseUrl/);
	assert.match(errors, /panel\.maxActiveTasks/);
	assert.match(errors, /agents\.maxParallelSubtasks/);
});

/* ---------------- loadConfig 分层（env > .env > config.json > 默认） ---------------- */

test("loadConfig 分层：config.json 键生效；env 显式设置永远赢；非法 config.json 拒启（fail-closed）", (t) => {
	const dir = tmp(t);
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		bash: { allowlist: ["uptime", "whoami"] },
		tmp: { cleanup: false, days: 7, hour: 5 },
		limits: { toolCallLimit: 30 },
		reflection: { enabled: false, turns: 25, toolCalls: 7 },
		approval: { mode: "off", ttlMs: 600000 },
		session: { queueMax: 4 },
	}));
	withEnv(t, { MINIPIBOT_STATE_DIR: dir }, () => {
		const config = loadConfig();
		assert.deepEqual(config.bashAllowlist, ["uptime", "whoami"], "config.json bash.allowlist 生效");
		assert.equal(config.tmpCleanup.enabled, false);
		assert.equal(config.tmpCleanup.olderThanDays, 7);
		assert.equal(config.tmpCleanup.hour, 5);
		assert.equal(config.toolCallLimit, 30);
		assert.equal(config.skillReflection, false);
		assert.equal(config.skillReflectionTurns, 25);
		assert.equal(config.skillReflectionToolCalls, 7);
		assert.equal(config.approvalMode, "off");
		assert.equal(config.approvalTtlMs, 600_000);
		assert.equal(config.queueMax, 4);
		// env 覆盖 config.json
		withEnv(t, { MINIPIBOT_STATE_DIR: dir, MINIPIBOT_BASH_ALLOWLIST: "date" }, () => {
			assert.deepEqual(loadConfig().bashAllowlist, ["date"], "env > config.json");
		});
		// 非法 schema → 启动失败
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ limits: { toolCallLimit: "many" } }));
		assert.throws(() => loadConfig(), /校验失败.*toolCallLimit/);
	});
});

test("loadConfig 运行段不进分层（approval.always/models.enabled 等由专用读点访问）", (t) => {
	const dir = tmp(t);
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		approval: { always: ["ls"], mode: "admin" },
		models: { enabled: ["p/m"] },
	}));
	withEnv(t, { MINIPIBOT_STATE_DIR: dir }, () => {
		const config = loadConfig();
		assert.equal(config.approvalMode, "admin", "运营键参与分层");
		// always/enabled 是运行段：不进 AppConfig（由 ApprovalGate/模型读点直读 config.json）
		assert.ok(!("approvalAlways" in config));
	});
});

/* ---------------- 热加载 ---------------- */

test("reloadHotConfig：config.json 变更原地更新（返回变更键）；env 显式设置不覆盖；无效 config.json 跳过", (t) => {
	const dir = tmp(t);
	const config: Pick<AppConfig, "bashAllowlist" | "tmpCleanup" | "toolCallLimit" | "toolResultMaxChars" | "skillReflection" | "skillReflectionTurns" | "skillReflectionToolCalls" | "skillReflectionTraceCooldownMin" | "skillReflectionDailyProposals" | "skillReflectionSkipCooldownHours" | "approvalResume" | "approvalReadonlyAuto" | "orcaPreflight" | "webSearchMaxResults" | "webExtractMaxUrls" | "jobsMaxActive" | "jobsTimeoutMs" | "jobsRingBufferBytes" | "checkpointMaxFiles" | "checkpointMaxTotalBytes" | "panelMaxActiveTasks" | "panelRetentionDays" | "maxParallelSubtasks" | "mcpMaxInFlight"> = {
		bashAllowlist: ["uptime"],
		tmpCleanup: { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 },
		toolCallLimit: 20,
		toolResultMaxChars: 100_000,
		skillReflection: true,
		skillReflectionTurns: 10,
		skillReflectionToolCalls: 10,
		skillReflectionTraceCooldownMin: 120,
		skillReflectionDailyProposals: 2,
		skillReflectionSkipCooldownHours: 24,
		approvalResume: true,
		approvalReadonlyAuto: false,
		orcaPreflight: false,
		webSearchMaxResults: 5,
		webExtractMaxUrls: 3,
		jobsMaxActive: 4,
		jobsTimeoutMs: 600_000,
		jobsRingBufferBytes: 512 * 1024,
		checkpointMaxFiles: 20,
		checkpointMaxTotalBytes: 64 * 1024 * 1024,
		panelMaxActiveTasks: 100,
		panelRetentionDays: 30,
		maxParallelSubtasks: 2,
		mcpMaxInFlight: 4,
	};
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		bash: { allowlist: ["uptime", "date"] },
		limits: { toolCallLimit: 33 },
		tmp: { days: 9 },
		reflection: { toolCalls: 12 },
	}));
	const changed = reloadHotConfig(dir, config);
	assert.ok(changed.includes("bash.allowlist"));
	assert.ok(changed.includes("limits.toolCallLimit"));
	assert.ok(changed.includes("tmp.days"));
	assert.ok(changed.includes("reflection.toolCalls"));
	assert.deepEqual(config.bashAllowlist, ["uptime", "date"]);
	assert.equal(config.toolCallLimit, 33);
	assert.equal(config.tmpCleanup.olderThanDays, 9);
	assert.equal(config.tmpCleanup.hour, 4, "未变更的子键保持");
	assert.equal(config.skillReflectionToolCalls, 12);
	// 无变更 → 空列表
	assert.deepEqual(reloadHotConfig(dir, config), []);
	// env 显式设置：热加载不覆盖
	withEnv(t, { MINIPIBOT_BASH_ALLOWLIST: "fixed-by-env" }, () => {
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ bash: { allowlist: ["from-config"] } }));
		assert.deepEqual(reloadHotConfig(dir, config), [], "env 设置时热键不更新");
		assert.deepEqual(config.bashAllowlist, ["uptime", "date"], "值不被 config.json 覆盖");
	});
	// 损坏 config.json → 跳过不抛错
	fs.writeFileSync(path.join(dir, "config.json"), "{broken");
	assert.deepEqual(reloadHotConfig(dir, config), []);
});

/* ---------------- setup config 命令 ---------------- */

test("runSetupCommand: setup config --set/--unset/--show 往返；未知键拒绝", (t) => {
	const dir = tmp(t);
	const config = fakeConfig(dir);
	assert.equal(runSetupCommand(config, ["config", "--set", "bash.allowlist", '["uptime","date"]']), 0);
	assert.deepEqual(readRuntimeSection<{ allowlist: string[] }>(dir, "bash", { allowlist: [] }).allowlist, ["uptime", "date"]);
	assert.equal(runSetupCommand(config, ["config", "--set", "tmp.days", "9"]), 0);
	assert.equal((readRuntimeSection<Record<string, unknown>>(dir, "tmp", {}).days as number), 9, "数值解析");
	assert.equal(runSetupCommand(config, ["config", "--set", "limits.toolCallLimit", "35"]), 0);
	assert.equal(readRuntimeSection<Record<string, unknown>>(dir, "limits", {}).toolCallLimit as number, 35);
	// --unset 回落
	assert.equal(runSetupCommand(config, ["config", "--unset", "limits.toolCallLimit"]), 0);
	assert.deepEqual(readRuntimeSection<Record<string, unknown>>(dir, "limits", {}), {}, "键已移除");
	// 未知键拒绝
	assert.equal(runSetupCommand(config, ["config", "--set", "pairing.admins", '["x"]']), 1, "运行段不可经 setup 写");
	assert.equal(runSetupCommand(config, ["config", "--set", "nope.key", "1"]), 1);
});

/* ---------------- BRD-009 R5：approval.resume 热加载与分层 ---------------- */

test("热开关 unset 后恢复默认值，非法配置保留最后有效值", (t) => {
	const dir = tmp(t);
	const config = fakeConfig(dir);
	withEnv(t, { MINIPIBOT_ORCA_PREFLIGHT: "", MINIPIBOT_APPROVAL_READONLY_AUTO: "" }, () => {
		writeConfigJson(dir, { orca: { preflight: true }, approval: { readonlyAuto: true } });
		reloadHotConfig(dir, config);
		assert.equal(config.orcaPreflight, true);
		assert.equal(config.approvalReadonlyAuto, true);
		writeConfigJson(dir, { orca: { preflight: "false" }, approval: {} });
		reloadHotConfig(dir, config);
		assert.equal(config.orcaPreflight, true);
		assert.equal(config.approvalReadonlyAuto, false);
		writeConfigJson(dir, {});
		reloadHotConfig(dir, config);
		assert.equal(config.orcaPreflight, false);
	});
});

test("reloadHotConfig approval.resume：config.json 变更原地更新（返回变更键）；重跑无变更；env 显式设置不覆盖", (t) => {
	const dir = tmp(t);
	const config: Pick<AppConfig, "bashAllowlist" | "tmpCleanup" | "toolCallLimit" | "toolResultMaxChars" | "skillReflection" | "skillReflectionTurns" | "skillReflectionToolCalls" | "skillReflectionTraceCooldownMin" | "skillReflectionDailyProposals" | "skillReflectionSkipCooldownHours" | "approvalResume" | "approvalReadonlyAuto" | "orcaPreflight" | "webSearchMaxResults" | "webExtractMaxUrls" | "jobsMaxActive" | "jobsTimeoutMs" | "jobsRingBufferBytes" | "checkpointMaxFiles" | "checkpointMaxTotalBytes" | "panelMaxActiveTasks" | "panelRetentionDays" | "maxParallelSubtasks" | "mcpMaxInFlight"> = {
		bashAllowlist: defaultAllowlist(platformId()),
		tmpCleanup: { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 },
		toolCallLimit: 20,
		toolResultMaxChars: 100_000,
		skillReflection: true,
		skillReflectionTurns: 10,
		skillReflectionToolCalls: 10,
		skillReflectionTraceCooldownMin: 120,
		skillReflectionDailyProposals: 2,
		skillReflectionSkipCooldownHours: 24,
		approvalResume: true,
		approvalReadonlyAuto: false,
		orcaPreflight: false,
		webSearchMaxResults: 5,
		webExtractMaxUrls: 3,
		jobsMaxActive: 4,
		jobsTimeoutMs: 600_000,
		jobsRingBufferBytes: 512 * 1024,
		checkpointMaxFiles: 20,
		checkpointMaxTotalBytes: 64 * 1024 * 1024,
		panelMaxActiveTasks: 100,
		panelRetentionDays: 30,
		maxParallelSubtasks: 2,
		mcpMaxInFlight: 4,
	};
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ approval: { resume: false } }));
	assert.deepEqual(reloadHotConfig(dir, config), ["approval.resume"], "唯一变更键");
	assert.equal(config.approvalResume, false, "原地更新已活的 config 对象（读点每次取值，无需 retire）");
	// 重跑无变更
	assert.deepEqual(reloadHotConfig(dir, config), []);
	// env 显式设置：热加载不覆盖（config.json 改回 true 也不生效，值保持 false）
	withEnv(t, { MINIPIBOT_APPROVAL_RESUME: "1" }, () => {
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ approval: { resume: true } }));
		assert.deepEqual(reloadHotConfig(dir, config), [], "env 设置时热键不更新");
		assert.equal(config.approvalResume, false, "值不被覆盖");
	});
});

test("approval.resume：schema 类型错误 fail-closed；loadConfig 三层（默认 true / config.json false / env=1 true）", (t) => {
	const dir = tmp(t);
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ approval: { resume: "yes" } }));
	assert.match(validateConfigJson(dir).join(""), /approval\.resume/, "类型非法报错含键名");
	withEnv(t, { MINIPIBOT_STATE_DIR: dir, MINIPIBOT_APPROVAL_RESUME: undefined }, () => {
		fs.writeFileSync(path.join(dir, "config.json"), "{}");
		assert.equal(loadConfig().approvalResume, true, "无配置默认开");
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ approval: { resume: false } }));
		assert.equal(loadConfig().approvalResume, false, "config.json 层生效");
		withEnv(t, { MINIPIBOT_STATE_DIR: dir, MINIPIBOT_APPROVAL_RESUME: "1" }, () => {
			assert.equal(loadConfig().approvalResume, true, "env 显式设置 > config.json");
		});
	});
});

test("update.preserveDevDependencies（BRD-042 R5）：schema 布尔类型 fail-closed；loadConfig 三层（默认 false / config.json true / env=1）", (t) => {
	const dir = tmp(t);
	// 合法：布尔开关（true/false 均通过）。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ update: { preserveDevDependencies: true } }));
	assert.deepEqual(validateConfigJson(dir), []);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ update: { preserveDevDependencies: false } }));
	assert.deepEqual(validateConfigJson(dir), []);
	// 非法：非布尔类型报错（fail-closed：config.json 带坏键启动被拒）。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ update: { preserveDevDependencies: "yes" } }));
	assert.match(validateConfigJson(dir).join(""), /update\.preserveDevDependencies/);
	// 分层：缺省 false / config.json true / env=1 true（显式 env 永远赢）。
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	withEnv(t, { MINIPIBOT_STATE_DIR: dir, MINIPIBOT_UPDATE_PRESERVE_DEV: undefined, MINIPIBOT_SELF_REPAIR: undefined }, () => {
		fs.writeFileSync(path.join(dir, "config.json"), "{}");
		assert.equal(loadConfig().updatePreserveDevDependencies, false, "无配置默认 false（部署口径 --omit=dev）");
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ update: { preserveDevDependencies: true } }));
		assert.equal(loadConfig().updatePreserveDevDependencies, true, "config.json 层生效");
		withEnv(t, { MINIPIBOT_STATE_DIR: dir, MINIPIBOT_UPDATE_PRESERVE_DEV: "1" }, () => {
			assert.equal(loadConfig().updatePreserveDevDependencies, true, "env=1 同效");
		});
	});
});

test("validateConfigJson：BRD-008 C 批新段（browser/desktop/mcp 扩展键/connectors/remote/media/platform/schedule）fail-closed", (t) => {
	const dir = tmp(t);
	// 合法：全部新段恰达边界值。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		browser: { enabled: true, endpoint: "wss://browser.internal", maxSessions: 4, sessionTimeoutMs: 1_800_000, idleTtlMs: 3_600_000, allowOrigins: ["https://a.com"] },
		desktop: { enabled: true, endpoint: "https://desktop.internal", sessionTimeoutMs: 1_800_000, allowedWindows: ["Terminal"] },
		mcp: { enabled: true, sseAdapter: true, oauthEntry: true, servers: {} },
		remote: { host: "build.internal", port: 22, user: "ci", identityFileEnv: "SSH_KEY_PATH", authorizedDir: "/srv/work", connectTimeoutMs: 30_000 },
		media: { enabled: true, provider: "fake", timeoutMs: 1_800_000, maxConcurrentPerProvider: 4, maxCostPerActionUsd: 100, maxActionsPerDay: 1000, maxUploadBytes: 100 * 1024 * 1024, voiceTranscribe: true },
		platform: { reactionSupported: true, discordEnabled: true, discordEndpoint: "https://discord.internal", messageAgentTimeoutMs: 600_000 },
		schedule: { provider: "chronos", chronosEndpoint: "https://chronos.internal", chronosPollIntervalMs: 1000 },
	}));
	assert.deepEqual(validateConfigJson(dir), [], "恰达上限全部接受");
	// 非法逐项：endpoint scheme/凭据内嵌、组值越界、provider 枚举外、schedule.provider 枚举外。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		browser: { endpoint: "ftp://x" },
		media: { provider: "Bad_Provider" },
		schedule: { provider: "cronos" },
		remote: { authorizedDir: "../escape" },
		platform: { messageAgentTimeoutMs: 4999 },
	}));
	const errors = validateConfigJson(dir).join("");
	assert.match(errors, /browser\.endpoint/);
	assert.match(errors, /media\.provider/);
	assert.match(errors, /schedule\.provider/);
	assert.match(errors, /remote\.authorizedDir/);
	assert.match(errors, /platform\.messageAgentTimeoutMs/);
	// mcp 扩展键（sseAdapter/oauthEntry 缺省 false = B 逐字拒绝面）。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mcp: { sseAdapter: true, oauthEntry: false } }));
	assert.deepEqual(validateConfigJson(dir), []);
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mcp: { sseAdapter: "yes" } }));
	assert.match(validateConfigJson(dir).join(""), /mcp\.sseAdapter/);
});

test("readMcpSection：C 批受控放宽——sse/oauth 条件接受（开关缺省 false 保留 B 拒绝语义逐字）", async (t) => {
	const dir = tmp(t);
	// 开关缺省 false：oauth/sse server 被拒（B 拒绝语义逐字保留——TC-52 回归锚）。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		mcp: { enabled: true, servers: {
			sseServer: { url: "https://x/sse", type: "sse" },
			oauthServer: { url: "https://x/mcp", oauth: { provider: "x" } },
			httpServer: { url: "https://x/mcp" },
		} },
	}));
	const { readMcpSection: readMcp, mcpServerErrors } = await import("../../src/chat/mcp-assembly.ts");
	const section = readMcp(dir);
	assert.deepEqual(Object.keys(section.servers), ["httpServer"], "开关缺省 false：sse/oauth server 不进 servers（0 连接）");
	const errors = mcpServerErrors(dir);
	assert.match(errors.map((entry) => entry.error).join(""), /oauthEntry=false/);
	assert.match(errors.map((entry) => entry.error).join(""), /sseAdapter=false/);
	// 开关开启：sse/oauth server 条件接受。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		mcp: { enabled: true, sseAdapter: true, oauthEntry: true, servers: {
			sseServer: { url: "https://x/sse", type: "sse" },
			oauthServer: { url: "https://x/mcp", oauth: { provider: "x" } },
		} },
	}));
	const opened = readMcp(dir);
	assert.deepEqual(Object.keys(opened.servers).sort(), ["oauthServer", "sseServer"], "开关开启 → 条件接受");
	assert.equal(opened.servers.sseServer?.type, "sse");
	// sampling probe-gated 键透传（Q-4/OBSP-1：true 不改变行为——探针 P2 断言）。
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
		mcp: { enabled: true, servers: { docs: { url: "https://x/mcp", sampling: true } } },
	}));
	assert.equal(readMcp(dir).servers.docs?.sampling, true);
	await t;
});
