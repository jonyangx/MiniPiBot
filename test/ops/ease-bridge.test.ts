/**
 * ease 桥（BRD-052）行为测试：fake ease-cli runner 注入，验证——
 * ① 能力门控：off 零启动；agent-context 契约探针（0.9.0 = legacy，--since 契约 = cursor）；
 * ② monitor 档（status --json 结构化状态，0.9.0 实测口径）：healthy 静默运行 / recovering
 *    （未登录）提醒卡同一失效期一次 + healthy 复位 + 跨重启不重推 / unreachable 静默 /
 *    未知状态静默不猜 / CLI 缺失静默分类；
 * ③ 推送纪律：markdown 格式报错降级纯文本重试；推送失败重试有界（防毒丸）；
 * ④ 状态持久化：sessions 登记、capability、diag 落盘 ease-bridge.json。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	classifyEaseStatus,
	parseEaseCapability,
	readEaseBridgeState,
	renderLoginNotifyCard,
	startEaseBridge,
	type EaseCliRunner,
	type EaseStatusRow,
} from "../../src/ops/ease-bridge.ts";
import { fakeConfig } from "../helpers.ts";

/** 0.9.0 agent-context 契约形态（session messages 无 --since——实测快照）。 */
const CONTRACT_090 = {
	schema_version: 1,
	commands: [
		{ name: "status", options: [{ flag: "--json", description: "以 JSON 输出" }] },
		{
			name: "session",
			commands: [
				{ name: "list", options: [{ flag: "--json" }] },
				{ name: "messages", options: [{ flag: "--json" }, { flag: "--session-id <value>" }, { flag: "--limit <value>" }] },
			],
		},
	],
};

/** EM-084 P0 落地后的目标契约形态（session messages 带 --since 游标）。 */
const CONTRACT_CURSOR = {
	schema_version: 2,
	commands: [
		{
			name: "session",
			commands: [
				{ name: "messages", options: [{ flag: "--json" }, { flag: "--since <cursor>" }] },
			],
		},
	],
};

/** 可编程 fake runner：status/agent-context 按预置返回。 */
function fakeRunner(behavior: {
	status?: EaseStatusRow | (() => EaseStatusRow);
	statusFail?: string;
	contract?: Record<string, unknown>;
	contractFail?: boolean;
}): { runner: EaseCliRunner; probeCalls: () => number } {
	let probes = 0;
	const runner: EaseCliRunner = async (args) => {
		if (args[0] === "status" && args[1] === "--json") {
			if (behavior.statusFail) return { ok: false, error: behavior.statusFail };
			const row = typeof behavior.status === "function" ? behavior.status() : behavior.status;
			return { ok: true, json: (row ?? {}) as Record<string, unknown> };
		}
		if (args[0] === "agent-context" && args[1] === "--json") {
			probes += 1;
			if (behavior.contractFail) return { ok: false, error: "agent-context 失败" };
			return { ok: true, json: (behavior.contract ?? CONTRACT_090) as Record<string, unknown> };
		}
		return { ok: false, error: `unexpected args: ${args.join(" ")}` };
	};
	return { runner, probeCalls: () => probes };
}

async function withBridge(
	behavior: Parameters<typeof fakeRunner>[0],
	fn: (bridge: NonNullable<ReturnType<typeof startEaseBridge>>, pushed: string[]) => Promise<void>,
): Promise<void> {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-"));
	const config = fakeConfig(stateDir);
	try {
		const pushed: string[] = [];
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (text) => { pushed.push(text); },
			runner: fakeRunner(behavior).runner,
			pollMsOverride: 3_600_000,
		});
		assert.ok(bridge, "bridge should start when enabled");
		try {
			await fn(bridge, pushed);
		} finally {
			bridge.stop();
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
}

test("ease 桥：off（缺省）零启动；capability 探针解析（0.9.0 legacy vs --since cursor）", () => {
	const stateDir0 = fakeConfig("/tmp").stateDir;
	assert.equal(startEaseBridge({ config: fakeConfig(stateDir0), push: async () => {} }), null);

	const legacy = parseEaseCapability(CONTRACT_090);
	assert.equal(legacy.schemaVersion, 1);
	assert.equal(legacy.cursorMode, false);
	assert.ok(legacy.checkedAt);
	const cursor = parseEaseCapability(CONTRACT_CURSOR);
	assert.equal(cursor.cursorMode, true);
	assert.equal(cursor.schemaVersion, 2);
	// 未知形态 fail-closed：不猜 cursor
	assert.equal(parseEaseCapability({ schema_version: 1, commands: [] }).cursorMode, false);
	assert.equal(parseEaseCapability(undefined).cursorMode, false);
});

test("ease 桥：monitor 档分类（healthy 静默 / recovering 提醒一次+复位+跨重启 / unreachable+unknown 静默 / 探针计数）", async () => {
	await withBridge({ status: () => ({ state: "recovering", message: "服务可达但会话缺失：请先执行 ease /login 登录后重试。" }) }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 1, "recovering 首拍推登录提醒");
		assert.match(pushed[0]!, /\[ease\]/);
		assert.match(pushed[0]!, /ease-cli \/login/);
		assert.match(pushed[0]!, /EM-084/); // 事件档待上游明示
		await bridge.tickNow();
		assert.equal(pushed.length, 1, "同一失效期不重推");
	});

	await withBridge({ status: { state: "healthy", message: "" } }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "healthy 静默运行");
		const row = classifyEaseStatus({ state: "healthy", server: "http://127.0.0.1:13521" });
		assert.deepEqual(row, { state: "healthy", message: "" });
	});

	await withBridge({ status: { state: "unreachable", message: "服务端不可达" } }, async (bridge, pushed) => {
		await bridge.tickNow();
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "unreachable 静默待恢复不推卡");
	});

	await withBridge({ status: { state: "weird-thing", message: "?" } }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "未知状态静默不猜");
		assert.equal(classifyEaseStatus({ state: "weird-thing" }).state, "unknown");
	});

	await withBridge({ statusFail: "未找到 ease-cli（候选探测全失败：…）" }, async (bridge, pushed) => {
		await bridge.tickNow();
		assert.equal(pushed.length, 0, "CLI 缺失静默");
	});
});

test("ease 桥：recovering→healthy 复位 → 再 recovering 再提醒；跨重启持久不重推；推送失败重试有界", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-restart-"));
	const config = fakeConfig(stateDir);
	const easeConfig = { ...config, ease: { ...config.ease, bridgeEnabled: true } };
	try {
		// 失效期 1：recovering → 提醒一次
		let pushed = 0;
		const r1 = fakeRunner({ status: { state: "recovering", message: "未登录" } });
		const b1 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: r1.runner, pollMsOverride: 3_600_000 });
		await b1!.tickNow();
		await b1!.stop();
		assert.equal(pushed, 1);

		// 重启（同 stateDir）：loginNotified 持久 → 不重推
		const b2 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: r1.runner, pollMsOverride: 3_600_000 });
		await b2!.tickNow();
		await b2!.stop();
		assert.equal(pushed, 1, "跨重启同一失效期不重推");

		// healthy 复位 → 再 recovering 再提醒
		const rHealthy = fakeRunner({ status: { state: "healthy", message: "" } });
		const b3 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: rHealthy.runner, pollMsOverride: 3_600_000 });
		await b3!.tickNow();
		await b3!.stop();
		const st = readEaseBridgeState(stateDir);
		assert.equal(st.loginNotified, false, "healthy 复位 loginNotified");

		const b4 = startEaseBridge({ config: easeConfig, push: async () => { pushed += 1; }, runner: r1.runner, pollMsOverride: 3_600_000 });
		await b4!.tickNow();
		await b4!.stop();
		assert.equal(pushed, 2, "新失效期再提醒一次");

		// 推送失败重试有界：3 次失败后放弃并标记（本失效期不再尝试）
		const stateDir2 = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-fail-"));
		const config2 = { ...fakeConfig(stateDir2), ease: { ...fakeConfig(stateDir2).ease, bridgeEnabled: true } };
		try {
			let attempts = 0;
			const b5 = startEaseBridge({
				config: config2,
				push: async () => { attempts += 1; throw new Error("push channel down"); },
				runner: r1.runner,
				pollMsOverride: 3_600_000,
			});
			await b5!.tickNow();
			await b5!.tickNow();
			await b5!.tickNow();
			await b5!.stop();
			assert.ok(attempts >= 1, "失败也会尝试推送");
			const st2 = readEaseBridgeState(stateDir2);
			assert.equal(st2.loginNotified, true, "达到重试上限后标记（防毒丸）");
			assert.ok((st2.loginNotifyFails ?? 0) >= 1, "失败计数留痕");
			assert.ok(st2.diag?.lastPushError, "推送错误落 diag");
		} finally {
			await rm(stateDir2, { recursive: true, force: true });
		}
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("ease 桥：markdown 格式报错降级纯文本重试；状态文件落盘（sessions/capability/diag）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-bridge-fmt-"));
	const config = fakeConfig(stateDir);
	try {
		const delivered: string[] = [];
		let calls = 0;
		const r = fakeRunner({ status: { state: "recovering", message: "未登录" }, contract: CONTRACT_CURSOR });
		const bridge = startEaseBridge({
			config: { ...config, ease: { ...config.ease, bridgeEnabled: true } },
			push: async (text) => {
				calls += 1;
				if (calls === 1) throw new Error("bad markdown format: unsupported");
				delivered.push(text);
			},
			runner: r.runner,
			pollMsOverride: 3_600_000,
		});
		await bridge!.tickNow();
		await bridge!.stop();
		assert.equal(delivered.length, 1, "降级重试后送达");
		assert.match(delivered[0]!, /ease-cli \/login/);

		const st = readEaseBridgeState(stateDir);
		assert.equal(st.capability?.cursorMode, true, "探针读到 cursor 契约");
		assert.equal(st.diag?.eventsMode, "cursor");
		assert.equal(st.diag?.easeState, "recovering");
		assert.ok(st.diag?.lastPollOkAt);

		bridge!.noteSession("sess-7", "bot:u:alice");
		const onDisk = JSON.parse(readFileSync(path.join(stateDir, "ease-bridge.json"), "utf8")) as { sessions?: Array<{ sessionId: string }> };
		assert.equal(onDisk.sessions?.[0]?.sessionId, "sess-7");
		assert.equal(readEaseBridgeState(stateDir).sessions?.length, 1, "登记跨读取可见");
		assert.equal(renderLoginNotifyCard("recovering", "未登录").includes("[ease]"), true);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});
