/**
 * /ease 宿主直答命令（BRD-052 盯守登记面＋排障面，2026-12-31 补齐）纯函数与流程测试：
 * 解析（非 /ease 文本放行——不截胡普通消息）、目标解析（精确/唯一前缀/UUID 直通/多义报错
 * 不臆断）、status 渲染（事件档/跟踪表/推送目标缺失明示）、watch/unwatch 流程（注入 fake
 * 桥 + fake task list，零真实 CLI）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	handleEaseCommand,
	parseEaseCommand,
	renderEaseStatus,
	resolveEaseTarget,
	type EaseCommandDeps,
	type EaseTaskRow,
} from "../../src/ops/ease-watch.ts";
import type { EaseBridgeHandle, EaseBridgeState } from "../../src/ops/ease-bridge.ts";
import { fakeConfig } from "../helpers.ts";

const ROWS: EaseTaskRow[] = [
	{ id: "32715127-b02e-414a-805e-fa00ee26fcaa", code: "T-32715127-b02e-414a-805e-fa00ee26fcaa", sessionId: "e1492468-293e-442d-95b4-274ba8834d16", status: "completed" },
	{ id: "e21de955-592e-462c-9256-372d156b9023", code: "T-e21de955-592e-462c-9256-372d156b9023", sessionId: "8df8e2a3-6f87-43b9-9cb4-d64444a13925", status: "running" },
	{ id: "e21de966-0000-0000-0000-000000000000", code: "T-e21de966-0000-0000-0000-000000000000", sessionId: "8df8e2a3-0000-0000-0000-000000000000", status: "running" },
];

test("/ease 解析：命令形态与非 /ease 文本放行", () => {
	assert.deepEqual(parseEaseCommand("/ease"), { kind: "status" });
	assert.deepEqual(parseEaseCommand("/ease status"), { kind: "status" });
	assert.deepEqual(parseEaseCommand("/ease watch T-e21de955"), { kind: "watch", target: "T-e21de955" });
	assert.deepEqual(parseEaseCommand(" /ease unwatch  8df8e2a3-6f87-43b9-9cb4-d64444a13925 "), { kind: "unwatch", target: "8df8e2a3-6f87-43b9-9cb4-d64444a13925" });
	assert.equal(parseEaseCommand("/ease help")?.kind, "help");
	assert.equal(parseEaseCommand("/ease watch")?.kind, "help", "无目标给 help");
	assert.equal(parseEaseCommand("/easex 什么"), undefined, "/easex 不命中");
	assert.equal(parseEaseCommand("ease watch x"), undefined, "无斜杠前缀放行");
	assert.equal(parseEaseCommand("帮我看下任务"), undefined, "普通消息放行（绝不截胡）");
});

test("/ease 目标解析：精确/唯一前缀/UUID 直通/多义与未命中不臆断", () => {
	const exact = resolveEaseTarget(ROWS, "T-e21de955-592e-462c-9256-372d156b9023");
	assert.ok(exact.ok);
	assert.equal(exact.sessionId, "8df8e2a3-6f87-43b9-9cb4-d64444a13925");
	const prefix = resolveEaseTarget(ROWS, "T-e21de955");
	assert.ok(prefix.ok);
	assert.equal(prefix.sessionId, "8df8e2a3-6f87-43b9-9cb4-d64444a13925", "截断码唯一前缀命中");
	const bySession = resolveEaseTarget(ROWS, "8df8e2a3-6f87-43b9-9cb4-d64444a13925");
	assert.ok(bySession.ok);
	const uuid = resolveEaseTarget(ROWS, "11111111-2222-3333-4444-555555555555");
	assert.ok(uuid.ok, "UUID 形态直通（不在清单也允许登记）");
	assert.equal(uuid.sessionId, "11111111-2222-3333-4444-555555555555");
	const ambiguous = resolveEaseTarget(ROWS, "T-e21de9");
	assert.ok(!ambiguous.ok, "多义前缀报错不猜");
	assert.match(ambiguous.error, /2 个任务/);
	const miss = resolveEaseTarget(ROWS, "T-not-exist");
	assert.ok(!miss.ok);
	assert.match(miss.error, /task list/);
});

function fakeBridge(state: EaseBridgeState): EaseBridgeHandle & { noted: string[]; removed: string[]; labels: Array<string | undefined> } {
	const noted: string[] = [];
	const removed: string[] = [];
	const labels: Array<string | undefined> = [];
	const handle = {
		stop: () => {},
		tickNow: async () => {},
		readSync: async () => {},
		noteSession: (sessionId: string, chatKey?: string, label?: string) => { noted.push(`${sessionId}|${chatKey ?? ""}`); labels.push(label); },
		removeSession: (sessionId: string) => { removed.push(sessionId); return true; },
		snapshot: () => state,
	} as unknown as EaseBridgeHandle;
	return Object.assign(handle, { noted, removed, labels });
}

function depsFor(bridge: EaseBridgeHandle, rows: EaseTaskRow[] | { error: string }, stateDir: string): EaseCommandDeps {
	return {
		config: fakeConfig(stateDir),
		bridge,
		listTasks: () => Promise.resolve(Array.isArray(rows) ? { ok: true, rows } : { ok: false, error: rows.error }),
	};
}

test("/ease watch：登记成功回执（含推送目标缺失与事件档未武装的诚实警告）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-watch-"));
	try {
		const bridge = fakeBridge({ capability: { cursorMode: false, checkedAt: "2026-12-31T00:00:00.000Z" }, sessions: [] });
		const deps = depsFor(bridge, ROWS, stateDir);
		const reply = await handleEaseCommand({ kind: "watch", target: "T-e21de955" }, deps, "bot:u:alice");
		assert.match(reply, /盯守已登记/);
		assert.match(reply, /T-e21de955/);
		assert.match(reply, /running/);
		assert.match(reply, /推送目标未配置/, "缺目标必须警告（本机实发缺口）");
		assert.match(reply, /事件档未武装/, "legacy 档必须警告");
		assert.deepEqual((bridge as ReturnType<typeof fakeBridge>).noted, ["8df8e2a3-6f87-43b9-9cb4-d64444a13925|bot:u:alice"]);
		// [会话 id→任务 id] watch 登记带任务 code（事件卡对外标识的 label 源头；前缀命中返回 code 全形）。
		assert.deepEqual((bridge as ReturnType<typeof fakeBridge>).labels, ["T-e21de955-592e-462c-9256-372d156b9023"], "登记携带任务号 label");

		// 武装 + 配置齐 → 无警告行。
		const bridge2 = fakeBridge({ capability: { cursorMode: true, messagesCommand: "task", schemaVersion: 3, checkedAt: "2026-12-31T00:00:00.000Z" }, sessions: [] });
		const deps2 = { ...depsFor(bridge2, ROWS, stateDir), config: { ...fakeConfig(stateDir), ease: { ...fakeConfig(stateDir).ease, bridgeNotifyChatid: "u1" } } };
		const reply2 = await handleEaseCommand({ kind: "watch", target: "T-e21de955" }, deps2, "bot:u:alice");
		assert.doesNotMatch(reply2, /未武装/);
		assert.doesNotMatch(reply2, /未配置/);

		// task list 失败 → 诚实回执并指向 /ease status。
		const reply3 = await handleEaseCommand({ kind: "watch", target: "T-x" }, depsFor(bridge, { error: "NOT_LOGGED_IN" }, stateDir), "bot:u:alice");
		assert.match(reply3, /查询失败/);
		assert.match(reply3, /\/ease status/);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("/ease unwatch：注销成功与未登记回执", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-unwatch-"));
	try {
		const bridge = fakeBridge({ sessions: [{ sessionId: "8df8e2a3-6f87-43b9-9cb4-d64444a13925", registeredAt: new Date().toISOString() }] });
		const reply = await handleEaseCommand({ kind: "unwatch", target: "T-e21de955" }, depsFor(bridge, ROWS, stateDir), "bot:u:alice");
		assert.match(reply, /盯守已注销/);
		assert.deepEqual((bridge as ReturnType<typeof fakeBridge>).removed, ["8df8e2a3-6f87-43b9-9cb4-d64444a13925"], "按 code 解析到 sessionId 注销");
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("/ease status：桥态渲染（事件档/跟踪表/推送目标缺失/静默原因修复指引）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-status-"));
	try {
		const bridge = fakeBridge({
			diag: { health: "running", easeState: "healthy", lastPollOkAt: new Date().toISOString() },
			capability: { cursorMode: true, messagesCommand: "task", schemaVersion: 3, checkedAt: new Date().toISOString() },
			sessions: [{ sessionId: "8df8e2a3-6f87-43b9-9cb4-d64444a13925", registeredAt: new Date().toISOString() }],
			cursors: { "8df8e2a3-6f87-43b9-9cb4-d64444a13925": 2273 },
		});
		const reply = await handleEaseCommand({ kind: "status" }, depsFor(bridge, ROWS, stateDir), "bot:u:alice");
		assert.match(reply, /运行中/);
		assert.match(reply, /cursor（task 面/);
		assert.match(reply, /盯守：会话 8df8e2a3/);
		assert.match(reply, /游标 2273/);
		assert.match(reply, /推送目标未配置/);

		const quiet = renderEaseStatus(
			{ diag: { health: "quiet", quietReason: "cli-missing", lastPollOkAt: new Date().toISOString() } },
			undefined,
		);
		assert.match(quiet, /静默/);
		assert.match(quiet, /ease-cli 缺失\/死链/);
		assert.match(quiet, /盯守表：空/);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

/** [A: 短引用] /ease watch 直受 task-list 序号列引用（A:＋任务 id 尾位，omnisight CLI
 * resolveShortRef 同语义：id endsWith 唯一命中；多义列候选；未命中统一报错）——实发缺口：
 * 用户贴「A:4f9a05」报「未在任务清单中找到」（尾位引用被前缀/精确路径全漏）。 */
test("/ease watch：A: 短引用受理（唯一尾位命中→登记带 code label）", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-watch-aref-"));
	try {
		const bridge = fakeBridge({ capability: { cursorMode: true, messagesCommand: "task", schemaVersion: 3, checkedAt: "2026-12-31T00:00:00.000Z" }, sessions: [] });
		const rows: EaseTaskRow[] = [
			...ROWS,
			{ id: "2c76d3cf-70ef-41ca-9d70-f0dfce4f9a05", code: "T-2c76d3cf-70ef-41ca-9d70-f0dfce4f9a05", sessionId: "09479b03-6ae3-4845-a3a6-296412326384", status: "running" },
		];
		const reply = await handleEaseCommand({ kind: "watch", target: "A:4f9a05" }, depsFor(bridge, rows, stateDir), "bot:u:alice");
		assert.match(reply, /盯守已登记/);
		assert.match(reply, /T-2c76d3cf/);
		assert.deepEqual((bridge as ReturnType<typeof fakeBridge>).noted, ["09479b03-6ae3-4845-a3a6-296412326384|bot:u:alice"]);
		assert.deepEqual((bridge as ReturnType<typeof fakeBridge>).labels, ["T-2c76d3cf-70ef-41ca-9d70-f0dfce4f9a05"], "A: 命中带 code label（事件卡任务号源头）");
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});

test("/ease watch：A: 短引用多义/未命中/缺尾位的诚实报错", async () => {
	const stateDir = await mkdtemp(path.join(tmpdir(), "mpb-ease-watch-aref2-"));
	try {
		const bridge = fakeBridge({ sessions: [] });
		// 多义：两行 id 同尾位 990000
		const ambiguous: EaseTaskRow[] = [
			{ id: "11111111-1111-1111-1111-1111990000", code: "T-1", sessionId: "s-1", status: "running" },
			{ id: "22222222-2222-2222-2222-2222990000", code: "T-2", sessionId: "s-2", status: "running" },
		];
		const multi = await handleEaseCommand({ kind: "watch", target: "A:990000" }, depsFor(bridge, ambiguous, stateDir), "bot:u:alice");
		assert.match(multi, /命中 2 个任务/);
		assert.match(multi, /更长尾位/);
		// 未命中：尾位无行 → 统一未找到（文案含 A: 口径提示）
		const miss = await handleEaseCommand({ kind: "watch", target: "A:4f9a05" }, depsFor(bridge, ROWS, stateDir), "bot:u:alice");
		assert.match(miss, /未在任务清单中找到/);
		assert.match(miss, /A:短引用/);
		// 缺尾位
		const empty = await handleEaseCommand({ kind: "watch", target: "A:" }, depsFor(bridge, ROWS, stateDir), "bot:u:alice");
		assert.match(empty, /缺尾位/);
	} finally {
		await rm(stateDir, { recursive: true, force: true });
	}
});
