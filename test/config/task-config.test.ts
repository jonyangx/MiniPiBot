/**
 * BRD-049 配置段 task.*：缺省值、分层读取（env > config.json > 默认）、schema fail-closed。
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
	"MINIPIBOT_TASK_NOTIFY_ENABLED",
	"MINIPIBOT_TASK_NOTIFY_CHATID",
	"MINIPIBOT_TASK_HEARTBEAT_MINUTES",
	"MINIPIBOT_TASK_STALL_MINUTES",
] as const;

function withIsolatedState(configJson?: string): { dir: string; restore(): void } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-task-config-"));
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

test("task.* 缺省：notifyEnabled=false（off=现状零推送）、heartbeat=2min、stall=10min", (t) => {
	const env = withIsolatedState();
	t.after(env.restore);
	const cfg = loadConfig();
	assert.equal(cfg.task.notifyEnabled, false, "R2 缺省关（fail-closed opt-in）");
	assert.equal(cfg.task.heartbeatMinutes, 2, "R3 缺省 2 分钟");
	assert.equal(cfg.task.stallMinutes, 10, "R4 缺省 10 分钟");
	assert.equal(cfg.task.notifyChatid, undefined, "缺省无推送目标（回落 wecom.notifyChatid）");
});

test("task.* 分层：env > config.json > 默认；非法值 fail-closed 拒启", (t) => {
	// config.json 值
	const env1 = withIsolatedState(JSON.stringify({ task: { notifyEnabled: true, notifyChatid: "ops-chat", heartbeatMinutes: 5, stallMinutes: 30 } }));
	t.after(env1.restore);
	const fromConfig = loadConfig();
	assert.equal(fromConfig.task.notifyEnabled, true);
	assert.equal(fromConfig.task.notifyChatid, "ops-chat");
	assert.equal(fromConfig.task.heartbeatMinutes, 5);
	assert.equal(fromConfig.task.stallMinutes, 30);

	// env 覆盖
	const env2 = withIsolatedState(JSON.stringify({ task: { notifyEnabled: false } }));
	t.after(env2.restore);
	process.env.MINIPIBOT_TASK_NOTIFY_ENABLED = "1";
	process.env.MINIPIBOT_TASK_HEARTBEAT_MINUTES = "7";
	const fromEnv = loadConfig();
	assert.equal(fromEnv.task.notifyEnabled, true, "env 覆盖 config.json");
	assert.equal(fromEnv.task.heartbeatMinutes, 7);
});

test("task.* schema fail-closed：类型/边界非法 → validateConfigObject 报错（启动即拒）", () => {
	assert.deepEqual(validateConfigObject({ task: { notifyEnabled: "yes" } }).join(""), "task.notifyEnabled 类型非法：\"yes\"");
	assert.deepEqual(validateConfigObject({ task: { heartbeatMinutes: 0 } }).join(""), "task.heartbeatMinutes 类型非法：0");
	assert.deepEqual(validateConfigObject({ task: { stallMinutes: 99999 } }).join(""), "task.stallMinutes 类型非法：99999");
	assert.deepEqual(validateConfigObject({ task: { notifyChatid: 42 } }).join(""), "task.notifyChatid 类型非法：42");
	assert.deepEqual(validateConfigObject({ task: { notifyEnabled: true, heartbeatMinutes: 3, stallMinutes: 12, notifyChatid: "x" } }), [], "合法 task 段零错误");
});

test("task.* env 非法值拒启（loadConfig throw）", (t) => {
	const env = withIsolatedState();
	t.after(env.restore);
	process.env.MINIPIBOT_TASK_HEARTBEAT_MINUTES = "abc";
	assert.throws(() => loadConfig(), /MINIPIBOT_TASK_HEARTBEAT_MINUTES|task\.heartbeatMinutes/, "env 非法值必须拒启");
});
