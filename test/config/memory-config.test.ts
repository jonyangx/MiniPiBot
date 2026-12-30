/**
 * BRD-054 配置段 memory.*（守卫水位，与 memory.router 同段）：缺省值、分层读取
 * （env > config.json > 默认）、schema fail-closed、max ≥ warn+16 跨键校验。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/config/config.ts";
import { validateConfigObject } from "../../src/config/runtime-config.ts";

const KNOBS = [
	"MINIPIBOT_STATE_DIR",
	"MINIPIBOT_MEMORY_GUARD",
	"MINIPIBOT_MEMORY_WARN_MIB",
	"MINIPIBOT_MEMORY_MAX_MIB",
	"MINIPIBOT_MEMORY_SHED_CODING",
] as const;

function withIsolatedState(configJson?: string): { dir: string; restore(): void } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-memory-config-"));
	if (configJson !== undefined) fs.writeFileSync(path.join(dir, "config.json"), configJson);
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

test("memory.* 缺省：guardEnabled=true（保护性护栏缺省开）、warn=300、max=400、shedCoding=false", (t) => {
	const env = withIsolatedState();
	t.after(env.restore);
	const cfg = loadConfig();
	assert.equal(cfg.memory.guardEnabled, true, "纯保护性护栏缺省开（与工具熔断/轮超时同列）");
	assert.equal(cfg.memory.warnMib, 300, "告警线缺省 300（systemd MemoryHigh 350M − 50）");
	assert.equal(cfg.memory.maxMib, 400, "临界线缺省 400（systemd MemoryMax 450M − 50）");
	assert.equal(cfg.memory.shedCoding, false, "L3 用户可见行为改变缺省关");
});

test("memory.* 与 memory.router 同段共存：config.json memory 段双用途互不干扰", (t) => {
	const env = withIsolatedState(JSON.stringify({ memory: { router: true, guardEnabled: true, warnMib: 256, maxMib: 512 } }));
	t.after(env.restore);
	const cfg = loadConfig();
	assert.equal(cfg.memoryRouter, true, "既有 memory.router 键不受影响");
	assert.equal(cfg.memory.warnMib, 256);
	assert.equal(cfg.memory.maxMib, 512);
});

test("memory.* 分层：env > config.json > 默认", (t) => {
	const env1 = withIsolatedState(JSON.stringify({ memory: { guardEnabled: true, warnMib: 256, maxMib: 512, shedCoding: true } }));
	t.after(env1.restore);
	const fromConfig = loadConfig();
	assert.equal(fromConfig.memory.warnMib, 256);
	assert.equal(fromConfig.memory.shedCoding, true);

	process.env.MINIPIBOT_MEMORY_WARN_MIB = "320";
	process.env.MINIPIBOT_MEMORY_MAX_MIB = "480";
	process.env.MINIPIBOT_MEMORY_SHED_CODING = "1";
	t.after(() => {
		delete process.env.MINIPIBOT_MEMORY_WARN_MIB;
		delete process.env.MINIPIBOT_MEMORY_MAX_MIB;
		delete process.env.MINIPIBOT_MEMORY_SHED_CODING;
	});
	const fromEnv = loadConfig();
	assert.equal(fromEnv.memory.warnMib, 320, "env 优先于 config.json");
	assert.equal(fromEnv.memory.maxMib, 480);
	assert.equal(fromEnv.memory.shedCoding, true);
});

test("memory.* 跨键校验：maxMib < warnMib+16 fail-closed 拒启（env 与 config.json 双路径）", (t) => {
	const env1 = withIsolatedState(JSON.stringify({ memory: { guardEnabled: true, warnMib: 300, maxMib: 310 } }));
	t.after(env1.restore);
	assert.throws(() => loadConfig(), /滞回带/, "config.json 路径拒启");

	const env2 = withIsolatedState();
	t.after(env2.restore);
	process.env.MINIPIBOT_MEMORY_WARN_MIB = "300";
	process.env.MINIPIBOT_MEMORY_MAX_MIB = "300";
	assert.throws(() => loadConfig(), /滞回带/, "env 路径同样拒启");
});

test("memory.* 守卫关闭态：矛盾水位不拒启（off = 现状逐字节一致，校验只约束启用态）", (t) => {
	const env = withIsolatedState(JSON.stringify({ memory: { guardEnabled: false, warnMib: 300, maxMib: 300 } }));
	t.after(env.restore);
	const cfg = loadConfig();
	assert.equal(cfg.memory.guardEnabled, false);
	assert.equal(cfg.memory.warnMib, 300);
	assert.equal(cfg.memory.maxMib, 300, "关闭态下矛盾值原样保留——护栏关闭即 systemd 唯一防线，不因死配置拒启");
});

test("memory.* 范围：warn/max 超 128..4096 fail-closed 拒启（layeredIntInRange 语义）", (t) => {
	const env = withIsolatedState();
	t.after(env.restore);
	process.env.MINIPIBOT_MEMORY_WARN_MIB = "1";
	assert.throws(() => loadConfig(), /must be an integer in \[128, 4096\]/);
	delete process.env.MINIPIBOT_MEMORY_WARN_MIB;
	process.env.MINIPIBOT_MEMORY_MAX_MIB = "99999";
	assert.throws(() => loadConfig(), /must be an integer in \[128, 4096\]/);
});

test("schema fail-closed：config.json memory 段非法键值拒绝", () => {
	assert.match(validateConfigObject({ memory: { guardEnabled: "yes" } }).join(""), /memory\.guardEnabled/);
	assert.match(validateConfigObject({ memory: { warnMib: 1 } }).join(""), /memory\.warnMib/);
	assert.deepEqual(validateConfigObject({ memory: { guardEnabled: true, warnMib: 300, maxMib: 400, shedCoding: false } }), []);
});
