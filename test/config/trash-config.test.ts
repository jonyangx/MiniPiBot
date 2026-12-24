import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/config/config.ts";
import { OPERATOR_SCHEMA, reloadHotConfig, validateConfigObject } from "../../src/config/runtime-config.ts";

/**
 * TC-D002-0016 配置门 fail-closed 与重启门（BR-019/BR-015/BR-005）。
 * 隔离 stateDir（临时 config.json）+ env 注入（D1-D9：无真实时间、无共享可变状态——
 * 每个 case 独立临时目录，KNOBS 全量保存/恢复）。
 */
const KNOBS = [
	"MINIPIBOT_STATE_DIR",
	"MINIPIBOT_TRASH_ENABLED",
	"MINIPIBOT_TRASH_RETENTION_DAYS",
	"MINIPIBOT_TRASH_MAX_TOTAL_MIB",
	"MINIPIBOT_TRASH_ROOTS",
] as const;

const DEFAULT_TRASH = { enabled: false, retentionDays: 7, maxTotalMiB: 0, roots: [] };

function withIsolatedState(configJson?: string): { dir: string; restore(): void } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-trash-config-"));
	if (configJson !== undefined) {
		fs.writeFileSync(path.join(dir, "config.json"), configJson);
	}
	const saved = Object.fromEntries(KNOBS.map((k) => [k, process.env[k]]));
	for (const k of KNOBS) delete process.env[k];
	process.env.MINIPIBOT_STATE_DIR = dir;
	return {
		dir,
		restore(): void {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function readTrashSection(config: unknown): unknown {
	return (config as { delete?: { trash?: unknown } }).delete?.trash;
}

test("delete.trash 缺省 = off/7/0/空；无 delete 段的旧 config.json 完全合法（BR-005/BR-019）", (t) => {
	const env1 = withIsolatedState();
	t.after(env1.restore);
	// Arrange & Act：无 config.json、无 env
	const defaults = loadConfig();
	// Assert：缺省四键（BR-005 off=现状；BR-012 保留期默认 7；BR-013 容量默认关；BR-015 追加根空）
	assert.deepEqual(readTrashSection(defaults), DEFAULT_TRASH, "缺省 delete.trash 段应产出 off/7/0/空");
	// 旧 config.json（无 delete 段）完全合法
	const env2 = withIsolatedState(JSON.stringify({ tmp: { hour: 5 } }));
	t.after(env2.restore);
	const legacy = loadConfig();
	assert.deepEqual(readTrashSection(legacy), DEFAULT_TRASH, "旧 config.json 无 delete 段应合法且缺省产出");
	assert.equal(legacy.tmpCleanup.hour, 5, "既有段读取不受影响");
});

test("delete.trash 四键 config.json 深化装载 + env 覆盖三层取值（BRD-006：env > config > 默认）", (t) => {
	const env1 = withIsolatedState(JSON.stringify({
		delete: { trash: { enabled: true, retentionDays: 14, maxTotalMiB: 512, roots: ["/srv/data"] } },
	}));
	t.after(env1.restore);
	// Arrange & Act：仅 config.json
	const fromConfig = loadConfig();
	// Assert：四键逐键深化
	assert.deepEqual(
		readTrashSection(fromConfig),
		{ enabled: true, retentionDays: 14, maxTotalMiB: 512, roots: ["/srv/data"] },
		"config.json delete.trash 四键应逐键装载",
	);
	// env 逐键覆盖（env 永远赢）
	process.env.MINIPIBOT_TRASH_ENABLED = "0";
	assert.equal((readTrashSection(loadConfig()) as { enabled: boolean }).enabled, false, "MINIPIBOT_TRASH_ENABLED=0 应覆盖 config.json enabled=true");
	delete process.env.MINIPIBOT_TRASH_ENABLED;
	process.env.MINIPIBOT_TRASH_RETENTION_DAYS = "30";
	assert.equal((readTrashSection(loadConfig()) as { retentionDays: number }).retentionDays, 30, "MINIPIBOT_TRASH_RETENTION_DAYS 应覆盖 config.json");
	delete process.env.MINIPIBOT_TRASH_RETENTION_DAYS;
	process.env.MINIPIBOT_TRASH_MAX_TOTAL_MIB = "64";
	assert.equal((readTrashSection(loadConfig()) as { maxTotalMiB: number }).maxTotalMiB, 64, "MINIPIBOT_TRASH_MAX_TOTAL_MIB 应覆盖 config.json");
	delete process.env.MINIPIBOT_TRASH_MAX_TOTAL_MIB;
	process.env.MINIPIBOT_TRASH_ROOTS = "/tmp/a,/tmp/b";
	assert.deepEqual((readTrashSection(loadConfig()) as { roots: string[] }).roots, ["/tmp/a", "/tmp/b"], "MINIPIBOT_TRASH_ROOTS 逗号分隔应覆盖 config.json roots");
	delete process.env.MINIPIBOT_TRASH_ROOTS;
});

test("仅 env 配置（无 config.json delete 段）四键生效", (t) => {
	const env1 = withIsolatedState();
	t.after(env1.restore);
	process.env.MINIPIBOT_TRASH_ENABLED = "1";
	process.env.MINIPIBOT_TRASH_RETENTION_DAYS = "3";
	process.env.MINIPIBOT_TRASH_MAX_TOTAL_MIB = "128";
	process.env.MINIPIBOT_TRASH_ROOTS = "/srv/extra";
	try {
		assert.deepEqual(
			readTrashSection(loadConfig()),
			{ enabled: true, retentionDays: 3, maxTotalMiB: 128, roots: ["/srv/extra"] },
			"仅 env 四键应生效（缺省兜底其余键）",
		);
		// env 值不经 schema——loader 侧同口径校验（相对路径拒，BR-015 绝对路径硬要求）
		process.env.MINIPIBOT_TRASH_ROOTS = "relative/path";
		assert.throws(() => loadConfig(), /delete\.trash\.roots|MINIPIBOT_TRASH_ROOTS/, "env 相对路径根应拒启");
	} finally {
		for (const k of ["MINIPIBOT_TRASH_ENABLED", "MINIPIBOT_TRASH_RETENTION_DAYS", "MINIPIBOT_TRASH_MAX_TOTAL_MIB", "MINIPIBOT_TRASH_ROOTS"]) {
			delete process.env[k];
		}
	}
});

test("retentionDays 边界：0 合法（不启用语义）/365 合法/-1 与 366 拒启且错误带 delete.trash 路径（BR-019 fail-closed）", (t) => {
	// 边界内：0 与 365
	const env0 = withIsolatedState(JSON.stringify({ delete: { trash: { enabled: true, retentionDays: 0 } } }));
	t.after(env0.restore);
	assert.equal((readTrashSection(loadConfig()) as { retentionDays: number }).retentionDays, 0, "retentionDays=0 合法（0=不启用 trash 语义）");
	const env365 = withIsolatedState(JSON.stringify({ delete: { trash: { retentionDays: 365 } } }));
	t.after(env365.restore);
	assert.equal((readTrashSection(loadConfig()) as { retentionDays: number }).retentionDays, 365, "retentionDays=365 合法（INT_IN 上边界）");
	// 越界拒启（错误带 delete.trash.retentionDays 路径）
	const envNeg = withIsolatedState(JSON.stringify({ delete: { trash: { retentionDays: -1 } } }));
	t.after(envNeg.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.retentionDays/, "retentionDays=-1 应 fail-closed 拒启");
	const envOver = withIsolatedState(JSON.stringify({ delete: { trash: { retentionDays: 366 } } }));
	t.after(envOver.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.retentionDays/, "retentionDays=366 应 fail-closed 拒启");
	// env 路径同口径
	const envEnv = withIsolatedState();
	t.after(envEnv.restore);
	process.env.MINIPIBOT_TRASH_RETENTION_DAYS = "400";
	try {
		assert.throws(() => loadConfig(), /MINIPIBOT_TRASH_RETENTION_DAYS|delete\.trash\.retentionDays/, "env 越界同口径拒启");
	} finally {
		delete process.env.MINIPIBOT_TRASH_RETENTION_DAYS;
	}
});

test("maxTotalMiB 越界拒启；enabled 非布尔拒启（错误带 delete.trash.<key> 路径）", (t) => {
	const envNeg = withIsolatedState(JSON.stringify({ delete: { trash: { maxTotalMiB: -5 } } }));
	t.after(envNeg.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.maxTotalMiB/, "maxTotalMiB=-5 应拒启");
	const envOver = withIsolatedState(JSON.stringify({ delete: { trash: { maxTotalMiB: 1048577 } } }));
	t.after(envOver.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.maxTotalMiB/, "maxTotalMiB 超上限应拒启");
	const envBool = withIsolatedState(JSON.stringify({ delete: { trash: { enabled: "yes" } } }));
	t.after(envBool.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.enabled/, "enabled 非布尔应拒启");
});

test("roots 追加根校验：相对路径/超 16 项/超长路径拒启；绝对路径合法（BR-015）", (t) => {
	const envRel = withIsolatedState(JSON.stringify({ delete: { trash: { roots: ["relative/path"] } } }));
	t.after(envRel.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.roots/, "相对路径根应拒启（绝对路径硬要求）");
	const envMany = withIsolatedState(JSON.stringify({ delete: { trash: { roots: Array.from({ length: 17 }, (_, i) => `/srv/r${i}`) } } }));
	t.after(envMany.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.roots/, "超 16 项应拒启");
	const envLong = withIsolatedState(JSON.stringify({ delete: { trash: { roots: [`/${"a".repeat(4096)}`] } } }));
	t.after(envLong.restore);
	assert.throws(() => loadConfig(), /delete\.trash\.roots/, "超 4096 字符路径应拒启");
	const envOk = withIsolatedState(JSON.stringify({ delete: { trash: { roots: ["/srv/data", "/srv/b"] } } }));
	t.after(envOk.restore);
	assert.deepEqual((readTrashSection(loadConfig()) as { roots: string[] }).roots, ["/srv/data", "/srv/b"], "合法绝对路径数组应装载（16 项内）");
});

test("trash 段未知键 fail-closed 拒（BR-019：门禁面多余键拒，错误带 delete.trash 路径）", (t) => {
	const env1 = withIsolatedState(JSON.stringify({ delete: { trash: { enabled: true, unknownKey: 1 } } }));
	t.after(env1.restore);
	assert.throws(() => loadConfig(), /delete\.trash/, "trash 段未知键应 fail-closed 拒启");
	// schema 级同口径（validateConfigObject 直接可校验）
	const errors = validateConfigObject({ delete: { trash: { enabled: true, unknownKey: 1 } } });
	assert.ok(errors.length > 0 && errors.some((e) => e.includes("delete.trash")), "validateConfigObject 应报 delete.trash 未知键");
});

test("delete 段 schema 注册且为重启门（reloadHotConfig 不更新 delete.trash.*；BR-019 需重启）", (t) => {
	// Arrange：schema 声明 delete.trash（P0-3 对账口径：声明即须有读取方）
	const env1 = withIsolatedState(JSON.stringify({ delete: { trash: { enabled: true } } }));
	t.after(env1.restore);
	assert.ok(OPERATOR_SCHEMA["delete"], "OPERATOR_SCHEMA 应注册 delete 段");
	assert.ok(OPERATOR_SCHEMA["delete"]?.trash, "OPERATOR_SCHEMA.delete 应注册 trash 形状");
	// Act：运行态热加载（config.json 已含 delete.trash.enabled=true）
	const changed = reloadHotConfig(env1.dir, {
		bashAllowlist: ["echo *"],
		tmpCleanup: { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 },
		approvalReadonlyAuto: false,
		orcaPreflight: false,
		toolCallLimit: 20,
		toolResultMaxChars: 100_000,
		skillReflection: true,
		skillReflectionTurns: 10,
		skillReflectionToolCalls: 10,
		skillReflectionTraceCooldownMin: 120,
		skillReflectionDailyProposals: 2,
		skillReflectionSkipCooldownHours: 24,
		approvalResume: true,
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
	});
	// Assert：无任何 delete.* 键被热更（改配置需重启生效）
	assert.equal(changed.filter((k) => k.startsWith("delete.")).length, 0, "reloadHotConfig 不得热更 delete 段（BR-019 重启门）");
});
