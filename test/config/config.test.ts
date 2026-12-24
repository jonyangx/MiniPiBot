import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync, writeFileSync as fsWrite } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ensureGlobalHome, loadConfig } from "../../src/config/config.ts";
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

// 2026-12 对抗审查 P0-3：bash.sensitivePatterns / bash.hardDeny 此前 schema 声明可写
// （OPERATOR_SCHEMA）但 loader 从不读取（只 union env∪默认）——运营者安全收紧静默无效
// 且无任何提示（键在 schema「已知」，连 doctor 未知键提示都不会给）。修复：分层并入
// 默认 ∪ config.json ∪ env（DENY 类 union 语义，只增不减）。
test("bash 段 DENY 类分层生效：默认 ∪ config.json ∪ env；schema fail-closed 不变", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-deny-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const knobs = ["MINIPIBOT_STATE_DIR", "MINIPIBOT_SENSITIVE_PATTERNS", "MINIPIBOT_SHELL_HARD_DENY"];
	const saved = Object.fromEntries(knobs.map((k) => [k, process.env[k]]));
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	for (const knob of knobs) delete process.env[knob];
	process.env.MINIPIBOT_STATE_DIR = dir;

	// 1) 基线：平台默认仍在
	const baseline = loadConfig();
	assert.ok(baseline.sensitivePatterns.includes(".pem"));
	assert.ok(baseline.shellHardDeny.includes("dd"));

	// 2) config.json 追加 → union 生效（修复前被静默忽略）
	fsWrite(path.join(dir, "config.json"), JSON.stringify({
		bash: { sensitivePatterns: [".git-credentials"], hardDeny: ["wipefs"] },
	}));
	const withConfig = loadConfig();
	assert.ok(withConfig.sensitivePatterns.includes(".pem"), "默认保留（union 只增不减）");
	assert.ok(withConfig.sensitivePatterns.includes(".git-credentials"), "config.json 追加生效");
	assert.ok(withConfig.shellHardDeny.includes("dd"), "默认保留");
	assert.ok(withConfig.shellHardDeny.includes("wipefs"), "config.json 追加生效");

	// 3) env 再追加 → 默认 ∪ config.json ∪ env
	process.env.MINIPIBOT_SENSITIVE_PATTERNS = ".extra-secret";
	const withEnv = loadConfig();
	assert.ok(withEnv.sensitivePatterns.includes(".pem"));
	assert.ok(withEnv.sensitivePatterns.includes(".git-credentials"));
	assert.ok(withEnv.sensitivePatterns.includes(".extra-secret"));
	delete process.env.MINIPIBOT_SENSITIVE_PATTERNS;

	// 4) schema fail-closed 不变：类型错误仍拒启
	fsWrite(path.join(dir, "config.json"), JSON.stringify({ bash: { sensitivePatterns: ["ok", 123] } }));
	assert.throws(() => loadConfig(), /bash\.sensitivePatterns/);
});

// 2026-12 对抗审查 P0-2：MINIPIBOT_A2A_AGENTS 坏条目的 throw 消息此前回显完整原文——
// 条目含 @token 时明文凭据随启动失败日志落盘（格式错分支的 throw 在 token 剥离之前，
// 原文必然含 token）。修复：错误消息截断首个 @（@***），name/url 段保留可排查。
test("A2A agents 错误消息不回显明文 token（两个坏条目分支均脱敏）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-a2a-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const knobs = ["MINIPIBOT_STATE_DIR", "MINIPIBOT_A2A_AGENTS"];
	const saved = Object.fromEntries(knobs.map((k) => [k, process.env[k]]));
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	for (const knob of knobs) delete process.env[knob];
	process.env.MINIPIBOT_STATE_DIR = dir;

	// 分支 1：无 "=" 的格式错条目（throw 在 token 剥离之前）
	process.env.MINIPIBOT_A2A_AGENTS = "broken-entry@sk-live-secret123";
	let err: Error | undefined;
	try { loadConfig(); } catch (e) { err = e as Error; }
	assert.ok(err, "坏条目应拒启");
	assert.ok(!err.message.includes("sk-live-secret123"), "格式错分支不泄漏 token 原文");
	assert.match(err.message, /broken-entry@\*\*\*/, "name 段保留可排查");

	// 分支 2：url 非 http(s)（token 已剥离但原文仍含 token）
	process.env.MINIPIBOT_A2A_AGENTS = "svc=ftp://host@sk-live-secret456";
	err = undefined;
	try { loadConfig(); } catch (e) { err = e as Error; }
	assert.ok(err, "非法 url 应拒启");
	assert.ok(!err.message.includes("sk-live-secret456"), "url 非法分支不泄漏 token 原文");
	assert.match(err.message, /svc=ftp:\/\/host@\*\*\*/, "name+url 段保留可排查");

	// 正常条目不受影响：合法条目照常解析出 token
	process.env.MINIPIBOT_A2A_AGENTS = "coder=http://10.0.0.5:41241@sk-ok";
	const config = loadConfig();
	assert.deepEqual(config.a2aAgents, [{ name: "coder", baseUrl: "http://10.0.0.5:41241", token: "sk-ok" }]);
});

// 2026-12 对抗审查对账守卫发现（P0-3 同型）：approval.sideEffects 曾 schema 声明可写
// （STR_ARRAY）但 loader 只读 env——config.json 路径静默无效。修复：union env ∪ config.json。
test("approval.sideEffects 分层生效：env ∪ config.json（DENY 类 union 只增不减）", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-sidefx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const knobs = ["MINIPIBOT_STATE_DIR", "MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS"];
	const saved = Object.fromEntries(knobs.map((k) => [k, process.env[k]]));
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	for (const knob of knobs) delete process.env[knob];
	process.env.MINIPIBOT_STATE_DIR = dir;

	fsWrite(path.join(dir, "config.json"), JSON.stringify({
		approval: { sideEffects: ["tee /etc/", "install -m"] },
	}));
	const withConfig = loadConfig();
	assert.ok(withConfig.execReviewerSideEffects.includes("tee /etc/"), "config.json 追加生效");

	process.env.MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS = "curl -X POST";
	const withEnv = loadConfig();
	assert.ok(withEnv.execReviewerSideEffects.includes("tee /etc/"));
	assert.ok(withEnv.execReviewerSideEffects.includes("curl -X POST"), "env 与 config.json 并存 union");
});

test("F21（BRD-048）：.env 模板首写走 wx 独占创建——并发首写者不被 TOCTOU 截断为模板", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-f21-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const dotenvPath = path.join(dir, ".env");
	const concurrent = "ANTHROPIC_API_KEY=sk-concurrent-first-writer\n";
	const realWrite = writeFileSync.bind(fs);
	// 注入并发首写者：在真实写 .env 到盘前抢先落盘（existsSync 预检已放行之后、写盘到达之前的竞争窗口）。
	t.mock.method(fs, "writeFileSync", (p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions | BufferEncoding) => {
		if (String(p) === dotenvPath && !fs.existsSync(dotenvPath)) {
			realWrite(dotenvPath, concurrent, { mode: 0o600 });
		}
		return realWrite(p, data, options);
	});
	ensureGlobalHome(dir);
	// 业务断言：后到者的模板写入不得截断先写者的真实凭据（wx EEXIST → 跳过）。
	assert.equal(fs.readFileSync(dotenvPath, "utf8"), concurrent);
});
