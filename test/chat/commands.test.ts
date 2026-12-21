import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import type { TurnSession } from "../../src/agent/session.ts";
import type { BotModel } from "../../src/agent/session.ts";
import { defaultCommands, formatStatusModelLine, modelCommands, type BotCommand, type CommandContext } from "../../src/chat/commands.ts";
import { ChatRouter } from "../../src/chat/router.ts";

class FakeSession {
	listeners = new Set<Parameters<TurnSession["subscribe"]>[0]>();
	calls: string[] = [];
	private release?: () => void;
	// TurnSession 只读面（/status 聚合用）：真实路由测试里给最小实现。
	sessionManager = { getSessionId: () => "test-session", getSessionFile: () => undefined } as never;
	getContextUsage(): undefined { return undefined; }
	messages: never[] = [];
	subscribe: TurnSession["subscribe"] = (handler) => { this.listeners.add(handler); return () => { this.listeners.delete(handler); }; };
	async prompt(text: string) {
		this.calls.push(text);
		await new Promise<void>((resolve) => { this.release = resolve; });
		for (const handler of this.listeners) handler({ type: "message_end", message: {
			role: "assistant", content: [{ type: "text", text: `answer:${text}` }],
		} } as Parameters<typeof handler>[0]);
	}
	finish() { this.release?.(); }
	async abort() { this.finish(); }
	async waitForIdle() {}
	dispose() {}
}
const meta = { isGroup: false, fromUserid: "u1" };

const fakeModel = { provider: "magpie", id: "m1" } as BotModel;

/** /status 用的最小只读会话 fake（sessionManager + usage 聚合面）。 */
function statusSession(over: {
	sessionId?: string;
	file?: string;
	headerTimestamp?: string;
	branch?: Array<{ timestamp: string; message?: { role: string } }>;
	usage?: { tokens: number | null; contextWindow: number; percent: number | null };
	messages?: Array<{ role: string; usage?: { totalTokens?: number; cost?: { total?: number } } }>;
} = {}): TurnSession {
	return {
		sessionManager: {
			getSessionId: () => over.sessionId ?? "20261129_091733_ab12cd34",
			getSessionFile: () => over.file,
			getHeader: () => over.headerTimestamp
				? { type: "session" as const, id: over.sessionId ?? "20261129_091733_ab12cd34", timestamp: over.headerTimestamp, cwd: "/tmp" }
				: null,
			getBranch: () => over.branch ?? [],
		},
		getContextUsage: () => over.usage,
		messages: over.messages ?? [],
	} as unknown as TurnSession;
}

function fakeCtx(over: Partial<CommandContext> = {}): CommandContext {
	return {
		key: "k",
		session: {} as TurnSession,
		isGroup: false,
		runtime: {
			getModels: () => [fakeModel, { provider: "anthropic", id: "catalog-model" } as BotModel],
			getModel: (p: string, i: string) => (p === "magpie" && i === "m1" ? fakeModel : undefined),
		} as never,
		configuredModels: () => [{ provider: "magpie", id: "m1" }],
		getSelectedModel: () => undefined,
		setSelectedModel: () => {},
		currentModel: () => fakeModel,
		switchModel: async () => {},
		...over,
	};
}

test("文档与打包命令：门禁、固定流程与参数解析", async () => {
	const doc = defaultCommands().find((command) => command.matches("/doc"))!;
	const pack = defaultCommands().find((command) => command.matches("/pack"))!;
	const calls: string[] = [];
	const ctx = fakeCtx({ docs: {
		read: async (target, member) => { calls.push(`read:${target}:${member ?? ""}`); return "正文"; },
		pack: async (source, output) => { calls.push(`pack:${source}:${output ?? ""}`); return "已打包"; },
	} });
	assert.ok(doc.matches("/doc /tmp/a.pdf"));
	assert.ok(doc.matches("/doc"));
	assert.ok(!doc.matches("/docx"));
	assert.ok(pack.matches("/pack /tmp/dir"));
	assert.ok(!pack.matches("/package"));
	assert.equal(await doc.execute(ctx, "/doc /tmp/a.pdf --member notes.txt"), "正文");
	assert.equal(await doc.execute(ctx, "/doc /tmp/a.docx"), "正文");
	assert.equal(await pack.execute(ctx, "/pack /tmp/dir /tmp/out.7z"), "已打包");
	assert.equal(await pack.execute(ctx, "/pack /tmp/log"), "已打包");
	assert.deepEqual(calls, ["read:/tmp/a.pdf:notes.txt", "read:/tmp/a.docx:", "pack:/tmp/dir:/tmp/out.7z", "pack:/tmp/log:"]);
	assert.match(await doc.execute(ctx, "/doc"), /用法/);
	assert.match(await pack.execute(ctx, "/pack"), /用法/);
	for (const [command, request] of [[doc, "/doc /x"], [pack, "/pack /x"]] as const) {
		assert.match(await command.execute({ ...ctx, isGroup: true }, request), /仅在管理员/);
		assert.match(await command.execute(fakeCtx(), request), /仅在管理员/);
	}
	assert.equal(doc.barrier, true);
	assert.equal(pack.barrier, true);
});

test("网页直读走固定流程，只在请求总结且抓取成功时调用摘要", async () => {
	const cmd = defaultCommands().find((command) => command.matches("/fetch"))!;
	const url = "https://example.com/article?a=1&b=2";
	const calls: string[] = [];
	const ctx = fakeCtx({ web: {
		read: async (target) => { calls.push(target); return "正文"; },
		summarize: async (page) => { calls.push(page); return "摘要"; },
	} });
	for (const request of [`/fetch ${url}`, `/skill:fetch-url ${url}`, `请阅读 ${url}`]) {
		assert.ok(cmd.matches(request));
		assert.equal(await cmd.execute(ctx, request), "正文");
	}
	assert.deepEqual(calls, [url, url, url]);
	for (const request of [`/fetch --summary ${url}`, `访问 ${url}，阅读文字，总结`, `阅读${url}，并总结`]) {
		assert.ok(cmd.matches(request));
		assert.equal(await cmd.execute(ctx, request), "摘要");
	}
	assert.deepEqual(calls.slice(3), [url, "正文", url, "正文", url, "正文"]);
	assert.match(await cmd.execute({ ...ctx, isGroup: true }, `/fetch ${url}`), /仅在管理员/);
	assert.match(await cmd.execute(fakeCtx(), `/fetch ${url}`), /仅在管理员/);
	assert.match(await cmd.execute({ ...ctx, web: {
		read: async () => { throw new Error("HTTP 403"); },
		summarize: async () => assert.fail("抓取失败不能调用模型"),
	} }, `/fetch --summary ${url}`), /HTTP 403/);
});

test("modelCommands：matches 真值表与 barrier 屏障标记", () => {
	const cmds = modelCommands();
	const modelsCmd = cmds.find((c) => c.matches("/models"))!;
	const modelCmd = cmds.find((c) => c.matches("/model magpie/m1"))!;
	assert.ok(modelsCmd && modelCmd, "应注册 /models 与 /model 两条命令");
	assert.notEqual(modelsCmd, modelCmd, "/models 与 /model 不串台");
	assert.equal(modelsCmd.barrier, true);
	assert.equal(modelCmd.barrier, true);
	for (const text of ["/modelsfoo", "/modelx", "models", "普通消息", "/ model"]) {
		for (const c of cmds) assert.equal(c.matches(text), false, `命令不应命中 ${text}`);
	}
});

test("modelCommands：bare /model、目录缺失、切换失败文案", async () => {
	const cmds = modelCommands();
	const modelCmd = cmds.find((c) => c.matches("/model"))!;

	// bare /model：当前模型 + 用法
	assert.match(await modelCmd.execute(fakeCtx(), "/model"), /当前模型：magpie\/m1/);
	assert.match(await modelCmd.execute(fakeCtx(), "/model"), /用法：\/model/);

	// 未注入 configuredModels 时按目录校验；目录缺失 → 模型不存在
	const noConfig = fakeCtx({ configuredModels: undefined, currentModel: () => undefined,
		runtime: { getModels: () => [], getModel: () => undefined } });
	assert.match(await modelCmd.execute(noConfig, "/model magpie/m1"), /模型不存在：magpie\/m1/);
	assert.match(await modelCmd.execute(fakeCtx({ runtime: undefined }), "/model magpie/m1"), /模型命令未启用/);
	assert.match(await modelCmd.execute(fakeCtx({ runtime: undefined }), "/models"), /模型命令未启用/);

	// 未注入 configuredModels 时 /models 回退全目录
	const fallback = fakeCtx({ configuredModels: undefined });
	assert.match(await cmds.find((c) => c.matches("/models"))!.execute(fallback, "/models"), /模型目录/);
	assert.match(await cmds.find((c) => c.matches("/models"))!.execute(fallback, "/models"), /anthropic\/catalog-model/);

	// switchModel 失败 → 文案反馈且不记选中状态
	let selected: unknown;
	const failing = fakeCtx({
		switchModel: async () => { throw new Error("boom"); },
		setSelectedModel: (m) => { selected = m; },
	});
	assert.match(await modelCmd.execute(failing, "/model magpie/m1"), /模型切换失败：boom/);
	assert.equal(selected, undefined);
});

test("modelCommands：切换成功记选中状态；配置外模型拒绝", async () => {
	const cmds = modelCommands();
	const modelCmd = cmds.find((c) => c.matches("/model magpie/m1"))!;
	let setCalls = 0;
	const ctx = fakeCtx({ setSelectedModel: () => { setCalls++; } });
	assert.match(await modelCmd.execute(ctx, "/model magpie/m1"), /已切换模型：magpie\/m1/);
	assert.equal(setCalls, 1);

	// 目录里认识、但不在配置列表 → 拒绝
	const rejected = await modelCmd.execute(ctx, "/model anthropic/catalog-model");
	assert.match(rejected, /不在 minipibot 配置列表/);
	assert.equal(setCalls, 1, "拒绝时不得记选中状态");
});

test("modelCommands：群聊拒绝（共享会话模型切换影响全群，评审 #9）", async () => {
	const cmds = modelCommands();
	let setCalls = 0;
	const ctx = fakeCtx({ isGroup: true, setSelectedModel: () => { setCalls++; } });
	for (const text of ["/models", "/model", "/model magpie/m1"]) {
		const cmd = cmds.find((c) => c.matches(text))!;
		assert.match(await cmd.execute(ctx, text), /群聊不支持模型命令/, text);
	}
	assert.equal(setCalls, 0, "群聊不得切换模型");
});

/** 与 fmtDate 同一算法（本地时区格式化），供断言按机器时区对齐。 */
function fmtLocal(ms: number): string {
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

test("statusCommand：/status 直答会话信息（模型/上下文/累计 tokens/排队/平台）", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-cmd-status-"));
	try {
		const file = path.join(dir, "20261129_091733_ab12cd34.jsonl");
		fs.writeFileSync(file, "{}\n");
		const cmd = defaultCommands().find((c) => c.matches("/status"))!;
		assert.ok(cmd, "应注册 /status");
		assert.equal(cmd.barrier, true);
		for (const t of ["/statusx", "/statuses", "status", "普通消息"]) assert.equal(cmd.matches(t), false, t);

		// Created = 会话头时间；Last Activity = 分支最后一条 user/assistant 消息时间（非文件 stat）。
		const created = Date.parse("2026-11-29T01:17:33.000Z");
		const lastMsg = Date.parse("2026-11-29T01:18:00.000Z");
		const ctx = fakeCtx({
			session: statusSession({
				file,
				headerTimestamp: "2026-11-29T01:17:33.000Z",
				branch: [
					{ timestamp: "2026-11-29T01:17:33.000Z", message: { role: "user" } },
					{ timestamp: "2026-11-29T01:18:00.000Z", message: { role: "assistant" } },
				],
				usage: { tokens: 121361, contextWindow: 262144, percent: 46.3 },
				messages: [
					{ role: "assistant", usage: { totalTokens: 3078720, cost: { total: 1.234 } } },
					{ role: "user" },
					{ role: "assistant", usage: { totalTokens: 1000 } },
				],
			}),
			stats: () => ({ sessions: 3, pending: 2 }),
			platformStatus: () => "企业微信智能机器人（WebSocket，已连接）",
		});
		const out = await cmd.execute(ctx, "/status");
		assert.match(out, /Session ID:\s+20261129_091733_ab12cd34/);
		assert.ok(out.includes(`Created:     ${fmtLocal(created)}`), `Created 应为会话头时间: ${out}`);
		assert.ok(out.includes(`Last Activity: ${fmtLocal(lastMsg)}`), `Last Activity 应为最后消息时间: ${out}`);
		assert.match(out, /Model:\s+magpie\/m1/);
		assert.match(out, /Context:\s+121,361 \/ 262,144 \(46%\)/);
		assert.match(out, /Lifetime tokens billed: 3,079,720（约 \$1\.23）/);
		assert.match(out, /会话: 3 个活跃 \/ 2 条排队/);
		assert.match(out, /Connected Platforms:\n\s+企业微信智能机器人/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("statusCommand：fresh 会话尚无转录文件时 Created/Last Activity 取会话数据（不再未知）", async () => {
	// 复现线上根因：serve 新会话 continueRecent 后无文件（首条消息即 /status），旧实现两字段恒未知。
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const headerTime = Date.parse("2026-12-21T07:30:00.000Z");
	// 有会话头、无消息（fresh）→ 两字段都回退到会话头时间；有消息 → Last Activity 取最后消息。
	const fresh = await cmd.execute(fakeCtx({
		session: statusSession({ headerTimestamp: "2026-12-21T07:30:00.000Z" }),
	}), "/status");
	assert.ok(fresh.includes(`Created:     ${fmtLocal(headerTime)}`), `fresh Created 应显示会话头时间: ${fresh}`);
	assert.ok(fresh.includes(`Last Activity: ${fmtLocal(headerTime)}`), `fresh Last Activity 应回退会话头时间: ${fresh}`);
	assert.ok(!/Created:\s+未知/.test(fresh), `fresh Created 不应未知: ${fresh}`);
	assert.ok(!/Last Activity:\s+未知/.test(fresh), `fresh Last Activity 不应未知: ${fresh}`);

	const lastMsg = Date.parse("2026-12-21T07:45:00.000Z");
	const afterChat = await cmd.execute(fakeCtx({
		session: statusSession({
			headerTimestamp: "2026-12-21T07:30:00.000Z",
			branch: [
				{ timestamp: "2026-12-21T07:30:00.000Z", message: { role: "user" } },
				{ timestamp: "2026-12-21T07:40:00.000Z", message: { role: "assistant" } },
				{ timestamp: "2026-12-21T07:45:00.000Z", message: { role: "user" } },
			],
		}),
	}), "/status");
	assert.ok(afterChat.includes(`Created:     ${fmtLocal(headerTime)}`), `Created 仍为会话头时间: ${afterChat}`);
	assert.ok(afterChat.includes(`Last Activity: ${fmtLocal(lastMsg)}`), `Last Activity 为最后消息时间: ${afterChat}`);
});

test("statusCommand：元数据缺失回退未知，未注入 stats/platform 省略对应行；群聊可用", async () => {
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const out = await cmd.execute(fakeCtx({ session: statusSession() }), "/status");
	assert.match(out, /Session ID:\s+20261129_091733_ab12cd34/, "sessionId 来自 sessionManager");
	assert.match(out, /Created:\s+未知/);
	assert.match(out, /Last Activity:\s+未知/);
	assert.match(out, /Context:\s+未知/);
	assert.ok(!out.includes("Lifetime tokens billed"), "无用量不显示累计行");
	assert.ok(!out.includes("Connected Platforms"), "未注入平台状态省略该段");
	assert.ok(!out.includes("个活跃"), "未注入统计省略该行");

	// 群聊可用（只读信息，不涉及权限；显示共享会话的状态）
	const out2 = await cmd.execute(fakeCtx({ isGroup: true, session: statusSession() }), "/status");
	assert.match(out2, /Session ID:/);
	assert.ok(!out2.includes("群聊不支持"));
});

test("statusCommand：删除行不再输出（Model-Roles/Trust/Agent Running——2026-12 信息降噪整改）", async () => {
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const out = await cmd.execute(fakeCtx({
		session: statusSession(),
		trust: "admin",
	}), "/status");
	assert.ok(!out.includes("Model-Roles"), "Model-Roles 行已删除");
	assert.ok(!out.includes("Trust:"), "Trust 行已删除");
	assert.ok(!out.includes("Agent Running"), "Agent Running 行已删除（命令直答不经 LLM 是既定事实，不再占行）");
});

test("statusCommand：全量注入时按目标格式逐行输出且顺序固定（2026-12 整改）", async () => {
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const out = await cmd.execute(fakeCtx({
		session: statusSession({ usage: { tokens: 0, contextWindow: 204800, percent: 0 } }),
		appVersion: () => "1.0.6 (757cc83)",
		stats: () => ({ sessions: 1, pending: 1 }),
		platformStatus: () => "企业微信智能机器人（WebSocket，已连接）",
		platformLine: () => "Linux arm64 · 服务: daemon · 沙箱: bwrap（文件系统围栏 ✓ · 进程隔离 ✓ · 网络共享宿主）",
		sandboxStatus: () => "bwrap（grants: 0，net: on）",
		tasks: () => "无进行中工作单",
		selfRepairStatus: () => "空闲",
		gatewayStatus: () => "未启用",
		backendStatus: async () => "local",
	}), "/status");
	const expected = [
		/Session ID:\s+20261129_091733_ab12cd34/,
		/Created:\s+未知/,
		/Last Activity:\s+未知/,
		/Model:\s+magpie\/m1/,
		/Version:\s+1\.0\.6 \(757cc83\)/,
		/Context:\s+0 \/ 204,800 \(0%\)/,
		/会话: 1 个活跃 \/ 1 条排队/,
		/Connected Platforms:/,
		/企业微信智能机器人/,
		/Platform:\s+Linux arm64/,
		/Sandbox:\s+bwrap/,
		/Tasks:\s+无进行中工作单/,
		/Self-Repair:\s+空闲/,
		/Gateway:\s+未启用/,
		/Backend:\s+local/,
	];
	let cursor = -1;
	for (const pattern of expected) {
		const at = out.split("\n").findIndex((line, i) => i > cursor && pattern.test(line));
		assert.ok(at >= 0, `应含且晚于上一行：${pattern}`);
		cursor = at;
	}
});

test("statusCommand：注入 selfRepairStatus 输出 Self-Repair 行，未注入省略（BRD-012 R7）", async () => {
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const out = await cmd.execute(fakeCtx({
		session: statusSession(),
		selfRepairStatus: () => "事务无；在途修复无；今日发布 0/3；正常",
	}), "/status");
	assert.match(out, /Self-Repair: 事务无；在途修复无；今日发布 0\/3；正常/, "serve 注入 selfRepairStatus 时该行可见");
	// 未注入（CLI 终端形态 / 流水线未启用）省略该行
	const plain = await cmd.execute(fakeCtx({ session: statusSession() }), "/status");
	assert.ok(!plain.includes("Self-Repair"), "未注入 selfRepairStatus 不应出现占位行");
});

test("statusCommand：Model 行解析 failover 虚拟模型为真实主/回退模型名（2026-12 整改）", async () => {
	const cmd = defaultCommands().find((c) => c.matches("/status"))!;
	const failoverVirtual = { provider: "minipibot", id: "failover" } as BotModel;
	// 会话模型 = failover 虚拟模型 + 宿主注入解析结果 → 主模型名 + fallback 追加
	const resolved = await cmd.execute(fakeCtx({
		session: statusSession(),
		currentModel: () => failoverVirtual,
		statusModels: () => ({ primary: "gpt-prov/gpt-x", fallback: "gpt-prov/gpt-y" }),
	}), "/status");
	assert.match(resolved, /Model:\s+gpt-prov\/gpt-x, fallback gpt-prov\/gpt-y/);
	assert.ok(!resolved.includes("minipibot/failover"), "绝不输出占位字面量 minipibot/failover");
	// 虚拟模型但宿主未注入解析结果（异常形态）→ unknown，同样不给占位字面量
	const unresolved = await cmd.execute(fakeCtx({
		session: statusSession(),
		currentModel: () => failoverVirtual,
	}), "/status");
	assert.match(unresolved, /Model:\s+unknown/);
	assert.ok(!unresolved.includes("minipibot/failover"));
	// /model 显式切到物理模型（绕过转移）→ 直接显示该模型，不追加 fallback
	const explicit = await cmd.execute(fakeCtx({
		session: statusSession(),
		getSelectedModel: () => fakeModel,
		currentModel: () => failoverVirtual,
		statusModels: () => ({ primary: "gpt-prov/gpt-x", fallback: "gpt-prov/gpt-y" }),
	}), "/status");
	assert.match(explicit, /Model:\s+magpie\/m1/);
	assert.ok(!explicit.includes("fallback"), "显式物理模型无 fallback 段");
	// 无会话模型 → unknown
	const none = await cmd.execute(fakeCtx({
		session: statusSession(),
		currentModel: () => undefined,
	}), "/status");
	assert.match(none, /Model:\s+unknown/);
});

test("formatStatusModelLine：default+fallback 正常与缺省 unknown（纯函数单点）", () => {
	const failover = { primary: "gpt-prov/gpt-x", fallback: "gpt-prov/gpt-y" };
	// failover 虚拟模型：default+fallback 正常形态
	assert.equal(formatStatusModelLine({ provider: "minipibot", id: "failover" } as BotModel, failover), "gpt-prov/gpt-x, fallback gpt-prov/gpt-y");
	// failover 虚拟模型但解析结果缺失 → unknown
	assert.equal(formatStatusModelLine({ provider: "minipibot", id: "failover" } as BotModel, undefined), "unknown");
	// 物理模型直显；显式解析结果不越权覆盖物理模型显示
	assert.equal(formatStatusModelLine({ provider: "magpie", id: "m1" } as BotModel, failover), "magpie/m1");
	// 无模型 → unknown
	assert.equal(formatStatusModelLine(undefined, failover), "unknown");
	assert.equal(formatStatusModelLine(undefined, undefined), "unknown");
});

test("命令注册表：默认注册表含 /status，经真实 router 直答并注入 stats/platformStatus", async () => {
	const session = new FakeSession();
	const router = new ChatRouter({
		ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		platformStatus: () => "企微（已连接）",
		create: async () => ({ session }),
	});
	try {
		const out = await router.handle("a", "/status", meta);
		assert.match(out, /Session ID:/, "默认注册表（defaultCommands）应命中 /status 直答");
		assert.deepEqual(session.calls, [], "命令不进 LLM 轮");
	} finally {
		await router.disposeAll();
	}
});

test("命令注册表：注入命令命中时宿主直答（不经 LLM），未命中走普通轮", async () => {
	const session = new FakeSession();
	const executed: string[] = [];
	const custom: BotCommand = {
		matches: (t) => t.trim() === "/ping",
		barrier: true,
		execute: async (ctx, text) => { executed.push(text); return `pong:${ctx.key}`; },
	};
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		commands: [custom], create: async () => ({ session }) });
	try {
		assert.equal(await router.handle("a", "/ping", meta), "pong:a");
		assert.deepEqual(executed, ["/ping"]);
		assert.deepEqual(session.calls, [], "命令不应进 LLM 轮");
		const normal = router.handle("a", "hello", meta);
		await flush();
		session.finish();
		assert.equal(await normal, "answer:hello");
	} finally {
		await router.disposeAll();
	}
});

test("命令注册表：barrier 命令排队时单独成轮，不与普通消息合并", async () => {
	const session = new FakeSession();
	const custom: BotCommand = { matches: (t) => t.trim() === "/ping", barrier: true, execute: async () => "pong" };
	const router = new ChatRouter({ ttlMs: 100, maxActiveSessions: 1, timeoutMs: 1000,
		commands: [custom], create: async () => ({ session }) });
	try {
		const first = router.handle("a", "first", meta);
		await flush();
		const cmd = router.handle("a", "/ping", meta);
		const q1 = router.handle("a", "q1", meta);
		await flush();
		session.finish();
		assert.equal(await first, "answer:first");
		await flush();
		// 命令在 first 与 q1 之间直答，不产生 LLM 轮；q1 在命令轮之后单独提交。
		assert.equal(await cmd, "pong");
		assert.deepEqual(session.calls, ["first", "q1"], "命令直答不产生 LLM 轮；q1 在命令轮之后提交");
		session.finish();
		assert.equal(await q1, "answer:q1");
		assert.deepEqual(session.calls, ["first", "q1"]);
	} finally {
		await router.disposeAll();
	}
});

test("问候直答：整句问候不调模型直接回「在。有活直接说!」；非整句照常进模型", async () => {
	const greeting = defaultCommands()[0]!;
	assert.ok(greeting.matches("/status") === false && greeting.matches("你好"), "问候命令应居 defaultCommands 首位且只命中整句问候");
	for (const text of ["hi", "HI", "Hello!", "hello！！", "你好", "您好！", "你好呀", "哈喽~", "在吗", "在吗？", "在么", "在不在？", "yo!", "大家好。", "  hi  "]) {
		assert.equal(greeting.matches(text), true, `应命中: ${JSON.stringify(text)}`);
	}
	for (const text of ["hello world", "你好，帮我查下天气", "hi there", "大家好，今天聊X", "/status", "", "你好啊朋友", "总结一下"]) {
		assert.equal(greeting.matches(text), false, `不应命中: ${JSON.stringify(text)}`);
	}
	const reply = await greeting.execute(fakeCtx(), "你好");
	assert.match(reply, /在。有活直接说!/);
});
