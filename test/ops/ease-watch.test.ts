/**
 * /ease 宿主直答命令（BRD-052 排障面，2027-01-01 流面重构收窄）纯函数测试：
 * 解析（非 /ease 文本放行——不截胡普通消息；watch/unwatch 已退役→help 说明不静默吞）、
 * status 渲染（事件档 stream/legacy、流面游标/帧计数/退窗、推送目标缺失明示）。
 * 零真实 CLI（注入 fake 桥）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { handleEaseCommand, parseEaseCommand, renderEaseStatus, type EaseCommandDeps } from "../../src/ops/ease-watch.ts";
import type { EaseBridgeHandle, EaseBridgeState } from "../../src/ops/ease-bridge.ts";
import { fakeConfig } from "../helpers.ts";

test("/ease 解析：命令形态与非 /ease 文本放行；watch/unwatch 退役落 help 不静默", () => {
	assert.deepEqual(parseEaseCommand("/ease"), { kind: "status" });
	assert.deepEqual(parseEaseCommand("/ease status"), { kind: "status" });
	assert.equal(parseEaseCommand("/ease help")?.kind, "help");
	assert.equal(parseEaseCommand("/ease watch T-e21de955")?.kind, "help", "已退役命令落 help（流面全自动，无需登记）");
	assert.equal(parseEaseCommand("/ease unwatch 8df8e2a3")?.kind, "help");
	assert.equal(parseEaseCommand("/easex 什么"), undefined, "/easex 不命中");
	assert.equal(parseEaseCommand("ease status"), undefined, "无斜杠前缀放行");
	assert.equal(parseEaseCommand("帮我看下任务"), undefined, "普通消息放行（绝不截胡）");
});

function fakeBridge(state: EaseBridgeState): EaseBridgeHandle {
	return {
		stop: () => {},
		tickNow: async () => {},
		readSync: async () => {},
		snapshot: () => state,
	};
}

test("/ease status：stream 档渲染（流面游标/帧计数/退窗/推送目标）与 help", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-watch-"));
	try {
		const now = new Date().toISOString();
		const state: EaseBridgeState = {
			cursor: 2107,
			diag: {
				health: "running",
				easeState: "healthy",
				lastPollOkAt: now,
				eventsMode: "stream",
				stream: { running: true, lastFrameAt: now, frames: 12, lastLineAt: now },
			},
			capability: { schemaVersion: 5, streamMode: true, checkedAt: now },
		};
		const deps: EaseCommandDeps = { config: fakeConfig(stateDir), bridge: fakeBridge(state) };
		const reply = await handleEaseCommand({ kind: "status" }, deps);
		assert.match(reply, /运行中/);
		assert.match(reply, /stream（agent-context schema v5/);
		assert.match(reply, /流面：游标 2107｜已推 12 张事件卡/);
		assert.match(reply, /流订阅在途/);
		assert.match(reply, /推送目标未配置/, "缺目标必须警告");
		const help = await handleEaseCommand({ kind: "help" }, deps);
		assert.match(help, /\/ease status/);
		assert.match(help, /全自动/);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("/ease status：legacy 档与静默形态（CLI 缺失修复指引/无流面行）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-watch-quiet-"));
	try {
		const state: EaseBridgeState = {
			diag: { health: "quiet", quietReason: "cli-missing", lastPollOkAt: new Date().toISOString() },
			capability: { schemaVersion: 3, streamMode: false, checkedAt: new Date().toISOString() },
		};
		const reply = await handleEaseCommand({ kind: "status" }, { config: fakeConfig(stateDir), bridge: fakeBridge(state) });
		assert.match(reply, /静默/);
		assert.match(reply, /ease-cli 缺失\/死链/);
		assert.match(reply, /legacy/);
		assert.doesNotMatch(reply, /流面：/);
		// 配置了推送目标 → 无警告行。
		const ok = renderEaseStatus({ diag: { health: "running", easeState: "healthy" } }, "wohR_x");
		assert.match(ok, /推送目标：已配置/);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});
