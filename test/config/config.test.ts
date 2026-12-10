import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync as fsWrite } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/config/config.ts";
import { MAX_LOG_BYTES } from "../../src/infra/logger.ts";

const KNOBS = [
	"MINIPIBOT_STATE_DIR",
	"MINIPIBOT_LOG_MAX_BYTES",
	"MINIPIBOT_LOG_FILES",
	"MINIPIBOT_TMP_CLEANUP",
	"MINIPIBOT_TMP_CLEANUP_DAYS",
	"MINIPIBOT_TMP_CLEANUP_HOUR",
	"MINIPIBOT_TMP_CLEANUP_MAX_MIB",
];

test("log rotation and temp cleanup knobs parse, clamp, and validate", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = Object.fromEntries(KNOBS.map((k) => [k, process.env[k]]));
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});
	for (const knob of KNOBS) delete process.env[knob];
	process.env.MINIPIBOT_STATE_DIR = dir;

	const defaults = loadConfig();
	assert.equal(defaults.logMaxBytes, MAX_LOG_BYTES);
	assert.equal(defaults.logFiles, 3);
	assert.deepEqual(defaults.tmpCleanup, { enabled: true, olderThanDays: 3, hour: 4, maxTotalMiB: 0 });

	process.env.MINIPIBOT_LOG_MAX_BYTES = String(MAX_LOG_BYTES + 1);
	assert.equal(loadConfig().logMaxBytes, MAX_LOG_BYTES, "超过硬顶回落 100 MiB");
	process.env.MINIPIBOT_LOG_MAX_BYTES = "1048576";
	assert.equal(loadConfig().logMaxBytes, 1048576);
	process.env.MINIPIBOT_LOG_FILES = "7";
	assert.equal(loadConfig().logFiles, 7);
	process.env.MINIPIBOT_LOG_FILES = "11";
	assert.throws(() => loadConfig(), /MINIPIBOT_LOG_FILES/);
	process.env.MINIPIBOT_LOG_FILES = "3";
	process.env.MINIPIBOT_TMP_CLEANUP = "0";
	assert.equal(loadConfig().tmpCleanup.enabled, false);
	delete process.env.MINIPIBOT_TMP_CLEANUP;
	process.env.MINIPIBOT_TMP_CLEANUP_DAYS = "0";
	assert.throws(() => loadConfig(), /MINIPIBOT_TMP_CLEANUP_DAYS/);
	delete process.env.MINIPIBOT_TMP_CLEANUP_DAYS;
	process.env.MINIPIBOT_TMP_CLEANUP_HOUR = "24";
	assert.throws(() => loadConfig(), /MINIPIBOT_TMP_CLEANUP_HOUR/);
	process.env.MINIPIBOT_TMP_CLEANUP_HOUR = "23";
	assert.equal(loadConfig().tmpCleanup.hour, 23);
	delete process.env.MINIPIBOT_TMP_CLEANUP_HOUR;
	// BRD-018 F1：容量护栏（MiB，0 = 关）——越界 fail-closed 拒启（与 hour 同口径），正值生效
	process.env.MINIPIBOT_TMP_CLEANUP_MAX_MIB = "-1";
	assert.throws(() => loadConfig(), /MINIPIBOT_TMP_CLEANUP_MAX_MIB/);
	process.env.MINIPIBOT_TMP_CLEANUP_MAX_MIB = "512";
	assert.equal(loadConfig().tmpCleanup.maxTotalMiB, 512);
	process.env.MINIPIBOT_TMP_CLEANUP_MAX_MIB = "1048577";
	assert.throws(() => loadConfig(), /MINIPIBOT_TMP_CLEANUP_MAX_MIB/);
});

test("角色化模型键分层：env > config.json > 未配置；格式非法 fail-closed 拒启（多模型自适应切换）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-roles-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = {
		VISION: process.env.MINIPIBOT_VISION_MODEL,
		IMAGEGEN: process.env.MINIPIBOT_IMAGEGEN_MODEL,
		STATE: process.env.MINIPIBOT_STATE_DIR,
	};
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	});
	process.env.MINIPIBOT_STATE_DIR = dir;
	delete process.env.MINIPIBOT_VISION_MODEL;
	delete process.env.MINIPIBOT_IMAGEGEN_MODEL;

	// 未配置 → undefined（回归钉：不配角色键时行为与现状一致）
	assert.equal(loadConfig().visionModel, undefined);
	assert.equal(loadConfig().imageGenModel, undefined);

	// config.json 段生效
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ models: { vision: "minimax/MiniMax-H3-Image" } }));
	assert.equal(loadConfig().visionModel, "minimax/MiniMax-H3-Image");

	// env 覆盖 config.json；另一键不受影响
	process.env.MINIPIBOT_VISION_MODEL = "openai/gpt-4o";
	assert.equal(loadConfig().visionModel, "openai/gpt-4o");
	assert.equal(loadConfig().imageGenModel, undefined, "未配 imageGen 不受 vision 影响");

	// env 空串 = 未设置（envKey 剥离空值）→ 回落 config.json
	process.env.MINIPIBOT_VISION_MODEL = "";
	assert.equal(loadConfig().visionModel, "minimax/MiniMax-H3-Image");
	delete process.env.MINIPIBOT_VISION_MODEL;

	// 格式非法：config.json 段拒启（schema 校验先拦，报 models.vision 类型非法）
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ models: { vision: "nosep" } }));
	assert.throws(() => loadConfig(), /models\.vision/);
	// env 非法同样拒启（schema 放过不了的形态由 layeredRoleKey 拦——env 不经 schema）
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ models: { vision: "minimax/ok" } }));
	process.env.MINIPIBOT_VISION_MODEL = "bad key with space/x";
	assert.throws(() => loadConfig(), /provider\/id/);
	delete process.env.MINIPIBOT_VISION_MODEL;
	// imageGen 非法独立报错
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ models: { imageGen: "/no-provider" } }));
	assert.throws(() => loadConfig(), /models\.imageGen/);
});

test("P1/P3 token 效率键：codemode 开关与 compaction 触发水位分层（env > config.json > 默认）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-efficiency-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = { MINIPIBOT_CODEMODE: process.env.MINIPIBOT_CODEMODE, MINIPIBOT_COMPACTION_RESERVE_TOKENS: process.env.MINIPIBOT_COMPACTION_RESERVE_TOKENS };
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	delete process.env.MINIPIBOT_CODEMODE;
	delete process.env.MINIPIBOT_COMPACTION_RESERVE_TOKENS;
	process.env.MINIPIBOT_STATE_DIR = dir;

	// P1：codemode 缺省开（privileged/编码子会话挂载；群聊/普通单聊装配恒关不受此键影响）。
	assert.equal(loadConfig().codemodeEnabled, true);
	// env kill-switch。
	process.env.MINIPIBOT_CODEMODE = "0";
	assert.equal(loadConfig().codemodeEnabled, false);
	// config.json tools.codemode 同义；env 优先。
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ tools: { codemode: false } }));
	assert.equal(loadConfig().codemodeEnabled, false);
	delete process.env.MINIPIBOT_CODEMODE;
	assert.equal(loadConfig().codemodeEnabled, false);
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ tools: { codemode: true } }));
	assert.equal(loadConfig().codemodeEnabled, true);
	// 非布尔键 schema 拒启（fail-closed）。
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ tools: { codemode: "yes" } }));
	assert.throws(() => loadConfig(), /tools\.codemode/);
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ tools: { codemode: true } }));

	// P3：compaction 触发水位——缺省 16384（= SDK DEFAULT，settings 不下发）。
	assert.equal(loadConfig().compactionReserveTokens, 16384);
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ session: { compactionReserveTokens: 32768 } }));
	assert.equal(loadConfig().compactionReserveTokens, 32768, "config.json session.compactionReserveTokens 生效");
	// env 覆盖。
	process.env.MINIPIBOT_COMPACTION_RESERVE_TOKENS = "65536";
	assert.equal(loadConfig().compactionReserveTokens, 65536);
	delete process.env.MINIPIBOT_COMPACTION_RESERVE_TOKENS;
	// 越界（schema 2048..131072）config.json 拒启；env 越界由 layeredIntInRange 拒启。
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ session: { compactionReserveTokens: 1024 } }));
	assert.throws(() => loadConfig(), /session\.compactionReserveTokens/);
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ session: { compactionReserveTokens: 16384 } }));
	process.env.MINIPIBOT_COMPACTION_RESERVE_TOKENS = "999999";
	assert.throws(() => loadConfig(), /MINIPIBOT_COMPACTION_RESERVE_TOKENS/);
	delete process.env.MINIPIBOT_COMPACTION_RESERVE_TOKENS;
	assert.equal(loadConfig().compactionReserveTokens, 16384, "等于 SDK 缺省值合法（settings 层省略下发）");
});
