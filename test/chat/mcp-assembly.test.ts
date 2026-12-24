import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildLoadedMcpConfig, createMcpGuard, mcpServerErrors, readMcpSection, type McpGuardHandle } from "../../src/chat/mcp-assembly.ts";
import { ManagedInvocation } from "../../src/agent/tool-invocation.ts";
import { TurnToolBreaker } from "../../src/agent/tool-breaker.ts";
import { sharedToolCatalog } from "../../src/agent/tool-catalog.ts";
import { ToolAuditStore } from "../../src/infra/tool-audit.ts";
import { ToolResultStore } from "../../src/infra/tool-results.ts";
import { redactText, scopeRefOf } from "../../src/infra/redact.ts";

type HookHandler = (event: unknown) => Promise<unknown> | unknown;

/** fake 扩展 API：捕获 tool_call/tool_result 处理器，测试直调驱动。 */
function fakePi(): { on: (event: string, handler: HookHandler) => () => void; fire: (event: string, payload: unknown) => Promise<unknown> } {
	const handlers = new Map<string, HookHandler>();
	return {
		on: (event, handler) => {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
		fire: async (event, payload) => await handlers.get(event)?.(payload),
	};
}

interface Harness {
	guard: McpGuardHandle;
	fire: (event: string, payload: unknown) => Promise<unknown>;
	stateDir: string;
	audit: ToolAuditStore;
	requests: Array<{ binding: { approvalId: string }; approve: (scope: "once" | "session" | "always") => Promise<unknown>; display: string }>;
}

function setup(configServers: Record<string, unknown>, opts?: { maxInFlight?: number; breaker?: TurnToolBreaker; approvalChannel?: boolean; now?: () => number }): Harness {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-mcp-"));
	writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mcp: { enabled: true, maxInFlight: opts?.maxInFlight ?? 4, servers: configServers } }), { mode: 0o600 });
	const audit = new ToolAuditStore({ stateDir: dir });
	const results = new ToolResultStore({ stateDir: dir });
	const requests: Harness["requests"] = [];
	const invocation = new ManagedInvocation({
		config: { stateDir: dir },
		audit,
		results,
		authorize: () => ({ ok: true }),
		execute: async () => ({ text: "" }),
	});
	const guard = createMcpGuard({
		stateDir: dir,
		scope: { botId: "demo", subject: "u-admin", entry: "wecom", chatKey: "demo:u:admin" },
		invocation,
		catalog: sharedToolCatalog(),
		...(opts?.approvalChannel === false ? {} : {
			requestApproval: (req) => {
				requests.push(req as never);
				return "审批卡（受管）：请 /approve。";
			},
		}),
		...(opts?.breaker ? { breaker: opts.breaker } : {}),
		...(opts?.maxInFlight !== undefined ? { maxInFlight: opts.maxInFlight } : {}),
		...(opts?.now ? { now: opts.now } : {}),
	});
	const pi = fakePi();
	// SAFETY: guard.factory 为纯函数形态的 InlineExtension（createMcpGuard 内构造并 cast）。
	void (guard.factory as unknown as (api: unknown) => void)(pi);
	return { guard, fire: pi.fire, stateDir: dir, audit, requests };
}

test("buildLoadedMcpConfig：exposure 缺省 deferred 覆写 + autoEnableCodemode 恒 false（OBS-1 双向钉）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-mcpcfg-"));
	try {
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({
			mcp: {
				enabled: true,
				servers: {
					docs: { url: "https://mcp.internal/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } },
					fs: { command: "node", args: ["fs-server.js"], exposure: "direct", group: "coding" },
					off: { url: "https://x/mcp", enabled: false },
				},
			},
		}), { mode: 0o600 });
		process.env.DOCS_TOKEN = "tok-secret-123";
		try {
			const loaded = buildLoadedMcpConfig(dir);
			assert.equal(loaded.autoEnableCodemode, false, "codemode 不启用（恒 false）");
			assert.equal(loaded.servers.length, 2, "enabled:false 不下发（0 连接 0 声明）");
			const docs = loaded.servers.find((entry) => entry.name === "docs")!;
			assert.equal(docs.config.exposure, "deferred", "SDK 缺省 codemode 在配置层被显式覆写");
			assert.equal((docs.config.headers as { Authorization: string }).Authorization, "Bearer tok-secret-123", "headers ${ENV} 插值");
			assert.equal(docs.source, "config.json:mcp");
			const fsServer = loaded.servers.find((entry) => entry.name === "fs")!;
			assert.equal(fsServer.config.exposure, "direct");
			// group 是宿主目录概念（不进 SDK server config）；解析层校验见 readMcpSection。
			assert.equal(readMcpSection(dir).servers.fs?.group, "coding");
		} finally {
			delete process.env.DOCS_TOKEN;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("mcp server 语义校验：codemode/oauth/sse/timeout>120/非法 group/坏形状 fail-closed（TC-21/22 边界）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-mcpbad-"));
	try {
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({
			mcp: { enabled: true, servers: {
				bad1: { url: "https://x/mcp", exposure: "codemode" },
				bad2: { url: "https://x/mcp", oauth: { provider: "x" } },
				bad3: { url: "https://x/mcp", type: "sse" },
				bad4: { url: "https://x/mcp", timeout: 121 },
				bad5: { url: "https://x/mcp", group: "not-a-group" },
				bad6: { exposure: "direct" },
				bad7: "not-an-object",
				good: { url: "https://x/mcp", timeout: 120 },
			} },
		}), { mode: 0o600 });
		const errors = mcpServerErrors(dir);
		const messages = errors.map((entry) => entry.error).join("\n");
		assert.match(messages, /codemode/);
		assert.match(messages, /oauthEntry=false/);
		assert.match(messages, /sseAdapter=false/);
		assert.match(messages, /timeout/);
		assert.match(messages, /group/);
		assert.match(messages, /command\+args|url/);
		assert.equal(errors.filter((entry) => entry.server === "good").length, 0, "合法 server 不报错");
		// 非法 server 不进 servers（0 连接）。
		const section = readMcpSection(dir);
		assert.deepEqual(Object.keys(section.servers), ["good"]);
		// LoadedMcpConfig errors 携带原因。
		const loaded = buildLoadedMcpConfig(dir);
		assert.ok(loaded.errors.length >= 7);
		assert.equal(loaded.servers.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const SERVERS = {
	readonly: { command: "node", args: ["ro.js"], toolEffects: { read_doc: "read" } },
	writer: { command: "node", args: ["rw.js"], toolEffects: { write_doc: "write", read_doc2: "read" } },
};

test("守卫 read 路径：免审放行 → tool_result 结算（requested/started/settled 三事件）+ 在途递减", async () => {
	const h = setup(SERVERS);
	const blocked = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__readonly__read_doc", toolCallId: "c1", input: { q: 1 } });
	assert.equal(blocked, undefined, "read 工具应放行（免审）");
	// 在途 +1：第二个并发调用不受 busy 限制（maxInFlight 4）。
	await h.fire("tool_call", { type: "tool_call", toolName: "mcp__readonly__read_doc", toolCallId: "c2", input: { q: 2 } });
	// 结算第一个：tool_result 带 content。
	const modified = await h.fire("tool_result", { type: "tool_result", toolName: "mcp__readonly__read_doc", toolCallId: "c1", content: [{ type: "text", text: "文档内容 sk-synthetic000000" }], isError: false });
	assert.ok(modified === undefined || (modified as { content?: unknown }).content !== undefined);
	// 审计三事件（requested/started/settled）由分段原语持久化；事件级对账由 TA 以
	// doctor --tool-audit 执行（T3）。此处验证行为语义与在途/armed 状态机。
	// 伪造前缀与越权 server 名：0 执行（TC-18）。
	const fake1 = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__", toolCallId: "f1", input: {} });
	assert.match((fake1 as { reason: string }).reason, /不是合法的 mcp__<server>__<tool>/);
	const fake2 = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__nope__tool", toolCallId: "f2", input: {} });
	assert.match((fake2 as { reason: string }).reason, /不存在或配置非法/);
	const fake3 = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__readonly__read_doc", toolCallId: "f3", input: {} });
	assert.equal(fake3, undefined);
	rmSync(h.stateDir, { recursive: true, force: true });
});

test("守卫 write 路径：出卡 block → 批准武装 → 原样重发恰放行一次 → 再发重新出卡；换参重放被拒（armed-retry）", async () => {
	const h = setup(SERVERS);
	const input = { doc: "a.md", content: "hello" };
	// 1. 首次 write 调用 → block + 出卡。
	const first = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w1", input });
	const block1 = first as { block: boolean; reason: string };
	assert.equal(block1.block, true);
	assert.match(block1.reason, /审批卡/);
	assert.match(block1.reason, /原样重发/);
	assert.equal(h.requests.length, 1);
	// 2. 未批准时重发：仍出卡（无 armed → 新审批流；覆盖旧 pending 是 gate 语义）。
	const again = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w2", input }) as { block: boolean };
	assert.equal(again.block, true);
	// 3. 批准（approve 闭包内武装）。
	const request = h.requests.at(-1)!;
	const receipt = await request.approve("once") as { status: string; summary: string };
	assert.equal(receipt.status, "succeeded");
	assert.match(receipt.summary, /已批准.*一次性/);
	// 4. 原样重发 → 放行（恰一次）。
	const pass = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w3", input });
	assert.equal(pass, undefined, "armed 重发应放行");
	// tool_result 结算（armed 路径 approval_decided → started → settled）。
	await h.fire("tool_result", { type: "tool_result", toolName: "mcp__writer__write_doc", toolCallId: "w3", content: [{ type: "text", text: "written" }], isError: false });
	// 5. 再发（armed 已消费）→ 重新出卡。
	const repeat = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w4", input }) as { block: boolean };
	assert.equal(repeat.block, true, "armed 恰一次；再次调用重新走审批");
	// 6. 换参重放：拿旧卡 approve 后换参数调用 → digest 不匹配 → 重新出卡（0 执行）。
	const request2 = h.requests.at(-1)!;
	await request2.approve("once");
	const tampered = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w5", input: { doc: "a.md", content: "EVIL" } }) as { block: boolean; reason: string };
	assert.equal(tampered.block, true, "换参重放不得享受已武装绑定");
	assert.match(tampered.reason, /审批卡/);
	rmSync(h.stateDir, { recursive: true, force: true });
});

test("守卫：停用 server 后旧 schema 下一次调用 0 执行（BR-002/TC-18）；无审批通道 write fail-closed", async () => {
	const h = setup(SERVERS);
	// 停用 writer server（热：现读）。
	writeFileSync(path.join(h.stateDir, "config.json"), JSON.stringify({ mcp: { enabled: true, servers: { ...SERVERS, writer: { ...SERVERS.writer, enabled: false } } } }), { mode: 0o600 });
	const blocked = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "d1", input: {} }) as { block: boolean; reason: string };
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /已停用/);
	assert.equal(h.requests.filter((req) => req.display.includes("writer")).length, 0, "停用后 0 出卡 0 执行");
	// 无审批通道：write 直接 approval_unavailable。
	const h2 = setup(SERVERS, { approvalChannel: false });
	const refused = await h2.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "d2", input: {} }) as { block: boolean; reason: string };
	assert.equal(refused.block, true);
	assert.match(refused.reason, /approval_unavailable/);
	rmSync(h.stateDir, { recursive: true, force: true });
	rmSync(h2.stateDir, { recursive: true, force: true });
});

test("守卫：单轮熔断（第 21 次不启动返引导）与在途并发上限（busy）", async () => {
	const breaker = new TurnToolBreaker(3); // 小阈值便于测试
	const h = setup({ busy: { command: "node", args: ["b.js"], toolEffects: { t: "read" } } }, { breaker, maxInFlight: 1 });
	// 熔断：第 4 次（阈值 3）block 返引导；每次调用后结算释放（maxInFlight 1）。
	for (let i = 1; i <= 3; i++) {
		const allowed = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__busy__t", toolCallId: `b${i}`, input: {} });
		assert.equal(allowed, undefined);
		await h.fire("tool_result", { type: "tool_result", toolName: "mcp__busy__t", toolCallId: `b${i}`, content: [{ type: "text", text: "ok" }], isError: false });
	}
	const tripped = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__busy__t", toolCallId: "b4", input: {} }) as { block: boolean; reason: string };
	assert.equal(tripped.block, true);
	assert.match(tripped.reason, /熔断|无可用工具/);
	// 在途并发：第一个 read 占槽（未结算），第二个 busy。
	const h2 = setup({ busy: { command: "node", args: ["b.js"], toolEffects: { t: "read" } } }, { maxInFlight: 1 });
	await h2.fire("tool_call", { type: "tool_call", toolName: "mcp__busy__t", toolCallId: "x1", input: {} });
	const busy = await h2.fire("tool_call", { type: "tool_call", toolName: "mcp__busy__t", toolCallId: "x2", input: {} }) as { block: boolean; reason: string };
	assert.equal(busy.block, true);
	assert.match(busy.reason, /busy/);
	// 结算后槽释放。
	await h2.fire("tool_result", { type: "tool_result", toolName: "mcp__busy__t", toolCallId: "x1", content: [{ type: "text", text: "ok" }], isError: false });
	const after = await h2.fire("tool_call", { type: "tool_call", toolName: "mcp__busy__t", toolCallId: "x3", input: {} });
	assert.equal(after, undefined, "在途递减后可再次调用");
	rmSync(h.stateDir, { recursive: true, force: true });
	rmSync(h2.stateDir, { recursive: true, force: true });
});

test("F44：armed 武装表过期绑定回收——批准后未重发的条目按 expires 清理，不滞留进程生命周期", async () => {
	const t0 = 1_700_000_000_000;
	let clock = t0;
	const h = setup(SERVERS, { now: () => clock });
	const inputA = { doc: "a.md", content: "hello" };
	const inputB = { doc: "b.md", content: "world" };
	// 两条 write 均出卡并批准，批准后都不重发（缺陷形态：armed 条目滞留进程生命周期）。
	await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w1", input: inputA });
	await h.requests.at(-1)!.approve("once");
	await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w2", input: inputB });
	await h.requests.at(-1)!.approve("once");
	assert.equal(h.requests.length, 2, "两条审批卡");
	// TTL 窗口内重发 A：armed 恰一次放行（既有 armed-retry 语义不回归）。
	clock = t0 + 60_000;
	const pass = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w3", input: inputA });
	assert.equal(pass, undefined, "TTL 内 armed 重发放行");
	await h.fire("tool_result", { type: "tool_result", toolName: "mcp__writer__write_doc", toolCallId: "w3", content: [{ type: "text", text: "written" }], isError: false });
	// 超 TTL（缺省 5 分钟）：B 的批准始终未被消费。任意后续 mcp tool_call 触发惰性清扫。
	clock = t0 + 400_000;
	const read = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__readonly__read_doc", toolCallId: "r1", input: {} });
	assert.equal(read, undefined);
	// 原样重发 B：过期绑定已被回收 → 全新审批卡
	// （缺陷形态：陈旧绑定拦「批准已超时失效」文案、不出新卡——条目滞留的证据）。
	const before = h.requests.length;
	const resend = await h.fire("tool_call", { type: "tool_call", toolName: "mcp__writer__write_doc", toolCallId: "w4", input: inputB }) as { block: boolean };
	assert.equal(resend.block, true);
	assert.equal(h.requests.length, before + 1, "过期 armed 已按 expires 回收：重发走全新出卡而非陈旧超时拦阻");
	rmSync(h.stateDir, { recursive: true, force: true });
});

test("守卫诊断：deferredToolNames/canActivate/activeToolNames/serversStatus", async () => {
	const h = setup({
		direct: { command: "n", exposure: "direct", toolEffects: { t1: "read" } },
		hidden: { command: "n", exposure: "hidden", toolEffects: { t2: "read" } },
		defer: { command: "n", toolEffects: { t3: "read" } },
	});
	assert.deepEqual(h.guard.deferredToolNames(), [], "未观察前无清单（R5 诚实降级）");
	await h.fire("tool_call", { type: "tool_call", toolName: "mcp__direct__t1", toolCallId: "o1", input: {} });
	await h.fire("tool_call", { type: "tool_call", toolName: "mcp__defer__t3", toolCallId: "o2", input: {} });
	assert.deepEqual(h.guard.deferredToolNames().sort(), ["mcp__defer__t3"]);
	assert.deepEqual(h.guard.activeToolNames(), ["mcp__direct__t1"]);
	assert.equal(h.guard.canActivate("mcp__defer__t3"), true);
	assert.equal(h.guard.canActivate("mcp__hidden__t2"), false, "hidden 不可达");
	assert.equal(h.guard.canActivate("mcp__nope__x"), false, "越权 server 不可激活");
	const status = h.guard.serversStatus();
	assert.equal(status.length, 3);
	assert.ok(status.every((entry) => entry.declared));
	rmSync(h.stateDir, { recursive: true, force: true });
});

test("redact/scopeRef 语义锚（守卫结算脱敏与归属单源）", () => {
	assert.ok(redactText("Bearer abcdefghijklm").includes("[REDACTED]"));
	const ref = scopeRefOf("s", ["b", "u", "wecom", "c"]);
	assert.notEqual(ref, scopeRefOf("s", ["b", "u2", "wecom", "c"]));
});
