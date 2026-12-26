/**
 * BRD-051 R1：/inbox 与 /tasks 的企微装配级 e2e（FakeWeComTransport + startInboundChannel）。
 * 门禁三态（管理员单聊 / 普通用户 / 群聊）、忙时直答（不进 router 队列——模型请求数不增）、
 * /tasks 顶部阻塞计数联动、Orca 仅展示当前事项（结算写点移除后消失）、
 * 配对管理员（pairings.json ∪ env）可达。纯函数细节在 test/ops/inbox-status.test.ts。
 * 骨架照 test/e2e-session-lifecycle.test.ts（真装配、脚本化模型、无网络）。
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createBotRuntime } from "../src/agent/session.ts";
import { WeComBotClient } from "../src/channel/wecom.ts";
import { buildChatToolset, createChatResource, trustFor } from "../src/chat/assembly.ts";
import { ApprovalGate } from "../src/chat/approval.ts";
import { MemoryCandidates } from "../src/chat/memory-candidates.ts";
import { ChatRouter } from "../src/chat/router.ts";
import { ClarifyService } from "../src/chat/clarify.ts";
import { TaskInteractionStore } from "../src/chat/task-interaction.ts";
import { startInboundChannel } from "../src/ops/serve-inbound.ts";
import { settleLinkedExecTasks, TaskPanelStore } from "../src/chat/task-panel.ts";
import { managedScopeRef } from "../src/chat/tool-assembly.ts";
import { inboxStatus } from "../src/ops/inbox-status.ts";
import { orcaActionId } from "../src/ops/orca-bridge.ts";
import { FakeWeComTransport } from "./fixtures/wecom-transport.ts";
import { fakeConfig } from "./helpers.ts";

const key = "bot:u:tester";
const meta = { fromUserid: "tester", isGroup: false } as const;

interface Harness {
	config: ReturnType<typeof fakeConfig>;
	stateDir: string;
	router: ChatRouter;
	gate: ApprovalGate;
	requests: TranscriptContext["messages"][];
	responses: Array<(context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>>;
	send: (msgid: string, text: string, userid?: string) => Promise<string>;
	sendGroup: (msgid: string, text: string, userid?: string) => Promise<string>;
}

async function setup(t: TestContext, over: { bridgeEnabled?: boolean } = {}): Promise<Harness> {
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-e2e-inbox-"));
	const config = { ...fakeConfig(stateDir), approvalMode: "admin" as const, codemodeEnabled: false };
	config.adminUserids = [meta.fromUserid];
	if (over.bridgeEnabled) config.orca.bridgeEnabled = true;
	const runtime = await createBotRuntime(config, "test-key-no-network");
	const toolset = buildChatToolset(config);
	const gate = new ApprovalGate({
		stateDir,
		isAllowed: (m) => trustFor(m, config) === "admin",
		execute: async (command) => `out:${command}`,
	});
	const clarify = new ClarifyService({ store: new TaskInteractionStore({ stateDir }), push: () => {} });
	const sessions: AgentSession[] = [];
	const requests: TranscriptContext["messages"][] = [];
	const responses: Array<(context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>> = [];
	const router = new ChatRouter({
		ttlMs: 1000, maxActiveSessions: 2, queueMax: 2, timeoutMs: 5000,
		create: async (chatKey, chatMeta) => {
			const resource = await createChatResource(config, runtime, { key: chatKey, meta: chatMeta, trust: trustFor(chatMeta, config), toolset });
			const session = resource.session as AgentSession;
			sessions.push(session);
			session.agent.streamFunction = async (model, context) => {
				requests.push([...context.messages]);
				const respond = responses.shift();
				assert.ok(respond, "unexpected request to the scripted model");
				const message = await respond(context);
				const stream = createAssistantMessageEventStream();
				stream.end({ ...message, api: model.api, provider: model.provider, model: model.id });
				return stream;
			};
			return resource;
		},
	});
	t.after(async () => {
		try {
			gate.close(); // 结算全部待批并清定时器（防拖住测试进程——见 test/chat/clarify.test.ts 头部纪律）
			await router.disposeAll();
		}
		finally { rmSync(stateDir, { recursive: true, force: true }); }
	});
	const transport = new FakeWeComTransport();
	const client = new WeComBotClient({ botId: "bot", secret: "fixture", transport, onFatal: () => assert.fail("unexpected channel fatal event") });
	t.after(() => client.stop());
	// BRD-051 R1 装配：inboxStatus 闭包（approvalGate/clarify/审阅计数源）+ tasksStatus 五域数据源。
	// 审阅计数只对 tester 生效——验证 /tasks 计数只算阻塞项，且配对管理员能看到精确空态。
	const inbox = (chatKey: string) => inboxStatus({
		config, chatKey, approvalGate: gate, clarify,
		memoryCandidates: { pendingCount: (k) => (k === key ? 1 : 0) },
	});
	await startInboundChannel({
		config, runtime, client, router, approvalGate: gate, clarify,
		inboxStatus: inbox,
		tasksStatus: { config },
		memoryCandidates: new MemoryCandidates({ config, ask: async () => { throw new Error("unexpected memory extraction"); } }),
		memoryAdmins: new Map(), lastTrust: new Map(), opsDeps: { repoDir: stateDir, updateRef: "main" },
		restart: async () => false, opsInFlight: new Set(), isStopping: () => false, emitHook: () => {},
	});
	const emit = (msgid: string, text: string, userid: string, group: boolean) => {
		const body = group
			? { msgid, msgtype: "text", chattype: "group", chatid: "room-1", from: { userid }, text: { content: text } }
			: { msgid, msgtype: "text", chattype: "single", from: { userid }, text: { content: text } };
		const frame = { headers: { req_id: msgid }, body };
		const received = once(transport, "final-reply", { signal: AbortSignal.timeout(8000) });
		transport.emit("message.text", frame);
		return received.then(([reply]) => (reply as { content: string }).content);
	};
	return {
		config, stateDir, router, gate, requests, responses,
		send: (msgid, text, userid = meta.fromUserid) => emit(msgid, text, userid, false),
		sendGroup: (msgid, text, userid = meta.fromUserid) => emit(msgid, text, userid, true),
	};
}

test("e2e: /inbox 三态门禁——管理员单聊直答；普通用户与群聊拒绝；/tasks 三态文案分离", { timeout: 15_000 }, async (t) => {
	const h = await setup(t);
	await h.gate.request({ chatKey: key, fromUserid: meta.fromUserid, isGroup: false }, "uptime-detail", { ttlMs: 300_000 });
	// 管理员单聊：出聚合视图（含审批行与答复语法）
	const rendered = await h.send("inbox-admin", "/inbox");
	assert.match(rendered, /待你裁决/);
	assert.match(rendered, /#1/);
	assert.match(rendered, /\/approve 1 · \/deny 1/);
	// 普通用户与群聊：同一条无图标拒绝文案（/inbox 门禁 = trustFor，不走 env∪pairing 单独集合）
	assert.equal(await h.send("inbox-other", "/inbox", "other-user"), "仅单聊管理员可用。");
	assert.equal(await h.sendGroup("inbox-group", "/inbox"), "仅单聊管理员可用。");
	// /tasks 三态：群聊带 warn 图标拒绝、普通用户仅管理员文案（与 /inbox 文案不同）
	assert.match(await h.sendGroup("tasks-group", "/tasks"), /仅单聊管理员可用/);
	assert.match(await h.send("tasks-other", "/tasks", "other-user"), /仅管理员可查看在途任务总览/);
});

test("e2e: 配对管理员（pairings.json ∪ env）可用 /inbox；/tasks 顶部阻塞计数只数阻塞项", { timeout: 15_000 }, async (t) => {
	const h = await setup(t);
	// 种配对管理员（readRuntimeSection 读 <stateDir>/config.json 的 pairing.admins 段）
	writeFileSync(path.join(h.stateDir, "config.json"), JSON.stringify({ pairing: { pending: [], admins: ["paired"] } }));
	await h.gate.request({ chatKey: key, fromUserid: meta.fromUserid, isGroup: false }, "uptime-detail", { ttlMs: 300_000 });
	await h.gate.request({ chatKey: key, fromUserid: meta.fromUserid, isGroup: false }, "echo another", { ttlMs: 300_000 });
	// 配对管理员与 env 管理员同权（/inbox 门禁走 trustFor 并集）；收件箱按 chatKey 隔离——
	// 配对管理员看到的是自己的空收件箱（可达即证门禁通过），而不是 tester 的待办。
	assert.equal(await h.send("inbox-paired", "/inbox", "paired"), "当前没有任何待你裁决或审阅的事项。");
	assert.match(await h.send("inbox-paired-2", "/tasks", "paired"), /在途任务总览/, "配对管理员同样可通过 /tasks 门禁");
	// /tasks 顶部计数：2 项阻塞（审阅计数源恒 1 不计入）
	const overview = await h.send("tasks-admin", "/tasks");
	assert.match(overview, /⚡ 当前有 2 项待你裁决阻塞任务推进（发 \/inbox 查看并处理）/);
	// 结算两张卡（多卡并存裸数字不猜，显式编号寻址）后计数行消失
	assert.match((await h.gate.handleText({ chatKey: key, isGroup: false, fromUserid: meta.fromUserid }, "/approve 1")) ?? "", /out:|已批准/);
	assert.match((await h.gate.handleText({ chatKey: key, isGroup: false, fromUserid: meta.fromUserid }, "/approve 2")) ?? "", /out:|已批准/);
	assert.doesNotMatch(await h.send("tasks-admin2", "/tasks"), /待你裁决/, "阻塞清零后顶部计数行消失");
});

test("e2e: 忙时 /inbox 直答——绕过 router 队列，模型请求数不增；宿主渲染不含待裁决区", { timeout: 15_000 }, async (t) => {
	const h = await setup(t);
	let releaseBusy: (() => void) | undefined;
	h.responses.push(() => new Promise((resolve) => { releaseBusy = () => resolve(fauxAssistantMessage("已恢复")); }));
	const busy = h.router.handle(key, "忙碌中的第一轮", { isGroup: false, fromUserid: meta.fromUserid });
	try {
		// 有界轮询等模型被调用（create→prompt→agent 启动跨多个事件轮，单次 setImmediate 不够）。
		for (let i = 0; i < 50 && h.requests.length === 0; i++) await setImmediate();
		assert.equal(h.requests.length, 1, "第一轮已进模型");
		const requestsBefore = h.requests.length;
		const reply = await h.send("inbox-busy", "/inbox");
		assert.doesNotMatch(reply, /待你裁决/, "零阻塞动作 → 无待裁决区");
		assert.match(reply, /待审阅/, "收件箱渲染照常（宿主直答）");
		assert.equal(h.requests.length, requestsBefore, "/inbox 忙时直答，不产生新模型请求");
	} finally {
		// 恒结算在途轮：streamFunction 永不返回会拖住 disposeAll 与整个测试进程。
		releaseBusy?.();
		await busy.catch(() => {});
	}
});

test("e2e: Orca 仅展示当前事项（含 8 位短 ID 答复语法）；桥结算写点移除后条目消失", { timeout: 15_000 }, async (t) => {
	const h = await setup(t, { bridgeEnabled: true });
	const askFile = path.join(h.stateDir, "orca-bridge.json");
	const seedAsk = { originChatKey: key, msgId: "mail-e2e-1", type: "question", title: "Orca 等待澄清", summary: "worker 需要输入", pushedAt: new Date().toISOString() };
	writeFileSync(askFile, JSON.stringify({ seen: [], pendingAsks: [seedAsk] }));
	const id = orcaActionId("mail-e2e-1");
	assert.match(await h.send("inbox-orca", "/inbox"), new RegExp(`/orca reply ${id} <答复>`), "当前事项带必要标识与操作语法");
	assert.match(await h.send("tasks-orca", "/tasks"), /⚡ 当前有 1 项待你裁决/, "Orca 阻塞计入 /tasks 顶部计数");
	// 模拟桥结算写点（orca-bridge.ts respond 成功路径）：pendingAsks 移除并落盘 → 下一次查询即消失
	writeFileSync(askFile, JSON.stringify({ seen: [] }));
	assert.doesNotMatch(await h.send("inbox-orca2", "/inbox"), /orca reply/);
	assert.doesNotMatch(await h.send("tasks-orca2", "/tasks"), /待你裁决/);
});

test("e2e: /inbox 脱敏烟雾——待办摘要不漏密钥与 tmp 路径原文", { timeout: 15_000 }, async (t) => {
	const h = await setup(t);
	await h.gate.request({ chatKey: key, fromUserid: meta.fromUserid, isGroup: false }, "echo sk-e2esmoke12345 > /tmp/leak.txt", { ttlMs: 300_000 });
	const rendered = await h.send("inbox-smoke", "/inbox");
	assert.match(rendered, /\[REDACTED:key\]/);
	assert.match(rendered, /tmp\/\[路径\]/);
	assert.ok(!rendered.includes("sk-e2esmoke12345"));
	assert.ok(!rendered.includes("/tmp/leak.txt"));
});

/* ---------------- BRD-051 R4：/todo 宿主直答 + 看板终态联动（装配级） ---------------- */

test("e2e: /todo 门禁三态 + 与模型侧 task_panel 同看板（linkedExec 终态联动 → review → 销项）", { timeout: 15_000 }, async (t) => {
	const h = await setup(t);
	// 三态门禁（/trash、/tasks 同款）
	assert.match(await h.sendGroup("todo-g1", "/todo"), /仅单聊管理员可用/);
	assert.match(await h.send("todo-u1", "/todo", "other-user"), /仅管理员可查看任务看板/);
	// 管理员空看板
	assert.match(await h.send("todo-l1", "/todo"), /看板无活跃任务/);
	// 模型侧 task_panel 同 ownerScope 建卡并关联编码任务（serve-inbound /todo 用同构 scopeRef）
	const ownerScope = managedScopeRef(h.config.stateDir, { botId: "bot", subject: meta.fromUserid, entry: "wecom", chatKey: key });
	const store = new TaskPanelStore({ config: h.config, chatKey: key, ownerScope });
	const created = store.create("落地编码交付", undefined, { domain: "coding", refId: "ct-e2e-9" });
	if (!created.ok) assert.fail(created.reason);
	const taskId = /task_[a-z0-9]+/.exec(created.message)![0];
	// /todo list 可见（含 ↳ 关联标注）
	const list = await h.send("todo-l2", "/todo");
	assert.match(list, new RegExp(taskId));
	assert.match(list, /↳coding:ct-e2e-9/);
	// 宿主终态联动（coding 成功 → review）→ /todo 详情可见 + /todo done 销项
	assert.equal(settleLinkedExecTasks(h.config.stateDir, key, { refId: "ct-e2e-9", domain: "coding", ok: true }), 1);
	const detail = await h.send("todo-d1", `/todo ${taskId}`);
	assert.match(detail, /"status": "review"/);
	assert.match(await h.send("todo-done", `/todo done ${taskId}`), /→ done/);
	assert.match(await h.send("todo-l3", "/todo"), /看板无活跃任务/);
});
