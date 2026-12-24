/**
 * Gateway 安全中间件（BRD-015 R2）：恒定时间 Bearer、Origin/DNS Rebinding 防护、
 * 固定窗口限流、跨协议共享并发槽、结构化审计（callerId 不泄露 token）。
 */
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { timingSafeBearerMatch, callerIdOf, originAllowed, FixedWindowRateLimiter } from "../../src/gateway/middleware.ts";
import { createGatewayListener, type GatewayAuditEntry } from "../../src/gateway/server.ts";

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

/** 直连监听宿主（不经 createGateway——逐项钉中间件行为）。 */
async function startListener(over: {
	token?: string; allowedOrigins?: string[]; rateLimitPerMin?: number; requestTimeoutMs?: number;
	handle?: (body: Buffer, signal: AbortSignal) => Promise<void>;
}) {
	const entries: GatewayAuditEntry[] = [];
	const listener = createGatewayListener({
		protocol: "test",
		bind: "127.0.0.1",
		port: await freePort(),
		version: "test",
		token: over.token ?? "",
		allowedOrigins: over.allowedOrigins ?? [],
		rateLimitPerMin: over.rateLimitPerMin ?? 10_000,
		requestTimeoutMs: over.requestTimeoutMs ?? 30_000,
		handle: async (ctx) => {
			await over.handle?.(ctx.body, ctx.signal);
			ctx.res.writeHead(200, { "content-type": "application/json" });
			ctx.res.end(JSON.stringify({ ok: true, capability: ctx.capability ?? null }));
		},
		audit: (e) => entries.push(e),
	});
	const { port } = await listener.start();
	const base = `http://127.0.0.1:${port}`;
	const post = async (body: unknown, headers: Record<string, string> = {}) => {
		const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
		return { status: res.status, json: await res.json().catch(() => null) as any };
	};
	return { base, port, entries, post, close: () => listener.close() };
}

test("恒定时间 Bearer：长度/内容变体不泄漏（摘要等长比较）+ callerId 摘要 8 位", () => {
	assert.equal(timingSafeBearerMatch(undefined, "t"), false);
	assert.equal(timingSafeBearerMatch("Bearer t", "t"), true);
	assert.equal(timingSafeBearerMatch("bearer t", "t"), true, "scheme 大小写不敏感（RFC 7235，F32 修正）");
	assert.equal(timingSafeBearerMatch("Bearer tt", "t"), false);
	assert.equal(timingSafeBearerMatch("Bearer " + "x".repeat(10_000), "t"), false, "超长头不抛错");
	assert.match(callerIdOf("Bearer s3cret"), /^[0-9a-f]{8}$/);
	assert.equal(callerIdOf(undefined), "anonymous");
	assert.ok(!callerIdOf("Bearer s3cret").includes("s3cret"), "callerId 不可反推 token");
	// Origin 白名单纯函数
	assert.equal(originAllowed(undefined, []), true);
	assert.equal(originAllowed("https://a.dev", ["https://a.dev"]), true);
	assert.equal(originAllowed("https://evil.dev", ["https://a.dev"]), false);
	// 限流器固定窗口
	const t0 = 1_770_000_000_000;
	let now = t0;
	const limiter = new FixedWindowRateLimiter(2, () => now);
	assert.equal(limiter.allow(), true);
	assert.equal(limiter.allow(), true);
	assert.equal(limiter.allow(), false);
	now = t0 + 60_001;
	assert.equal(limiter.allow(), true, "窗口滚动后恢复");
});

test("F32（BRD-048）：Bearer scheme 大小写不敏感（RFC 7235）——凭证仍恒时比较", () => {
	assert.equal(timingSafeBearerMatch("bearer t", "t"), true, "小写 scheme 应可解析（RFC 7235 scheme 不区分大小写）");
	assert.equal(timingSafeBearerMatch("BEARER t", "t"), true);
	assert.equal(timingSafeBearerMatch("BeArEr  t", "t"), true, "scheme 后多空白仍按规范解析");
	// 非 Bearer scheme / 缺凭证 / 错凭证仍拒绝（兼容性收敛不等于放行面放宽）
	assert.equal(timingSafeBearerMatch("Basic t", "t"), false);
	assert.equal(timingSafeBearerMatch("Bearer ", "t"), false, "空凭证拒绝");
	assert.equal(timingSafeBearerMatch("bearert", "t"), false, "scheme 与凭证之间必须有空白");
	assert.equal(timingSafeBearerMatch("Bearer wrong", "t"), false);
	assert.equal(timingSafeBearerMatch("Bearer t ", "t"), false, "凭证尾随空白 ≠ token（fail-closed 保持）");
	assert.equal(timingSafeBearerMatch(undefined, "t"), false);
});

test("R2：携带 Origin 且不在允许列表 → 403；在列表/未携带放行", async (t) => {
	const h = await startListener({ allowedOrigins: ["https://good.dev"] });
	t.after(() => h.close());
	const evil = await h.post({ x: 1 }, { origin: "https://evil.dev" });
	assert.equal(evil.status, 403);
	const good = await h.post({ x: 1 }, { origin: "https://good.dev" });
	assert.equal(good.status, 200);
	const bare = await h.post({ x: 1 });
	assert.equal(bare.status, 200, "非浏览器客户端（无 Origin）放行");
});

test("R2：固定窗口限流 → 超限 429", async (t) => {
	const h = await startListener({ rateLimitPerMin: 3 });
	t.after(() => h.close());
	for (let i = 0; i < 3; i++) {
		const ok = await h.post({});
		assert.equal(ok.status, 200, `第 ${i + 1} 个请求放行`);
	}
	const limited = await h.post({});
	assert.equal(limited.status, 429);
	assert.match(limited.json.error.message, /rate limited/);
});

test("R2：结构化审计——requestId/protocol/callerId/status/durationMs，日志不含 token 原文", async (t) => {
	const secret = "s3cret-token-value";
	const h = await startListener({ token: secret });
	t.after(() => h.close());
	await h.post({}, { authorization: `Bearer ${secret}` });
	await h.post({}, { authorization: "Bearer wrong" }); // 401 也审计
	await new Promise((r) => setTimeout(r, 10));
	assert.ok(h.entries.length >= 2, "审计条目存在");
	for (const e of h.entries) {
		assert.match(e.requestId, /^[0-9a-f-]{36}$/);
		assert.equal(e.protocol, "test");
		assert.match(e.callerId, /^(anonymous|[0-9a-f]{8})$/);
		assert.equal(typeof e.durationMs, "number");
	}
	const raw = JSON.stringify(h.entries);
	assert.ok(!raw.includes(secret), "审计绝不记录 token 原文");
	assert.match(h.entries[0]!.callerId, /^[0-9a-f]{8}$/, "合法请求 callerId 为摘要 8 位");
});

test("R2：单请求超时 → abort 透传 + 504（客户端断连同路）", async (t) => {
	let sawAbort = false;
	const h = await startListener({
		requestTimeoutMs: 80,
		handle: async (_body, signal) => {
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => { sawAbort = true; resolve(); }, { once: true });
				setTimeout(resolve, 5_000);
			});
		},
	});
	t.after(() => h.close());
	const res = await h.post({});
	assert.equal(res.status, 504);
	assert.ok(sawAbort, "适配器收到 abort 透传");
});

test("R2：/healthz 免认证免限流（业务请求仍受限流约束）", async (t) => {
	const h = await startListener({ token: "k", rateLimitPerMin: 1 });
	t.after(() => h.close());
	for (let i = 0; i < 5; i++) {
		const res = await fetch(`${h.base}/healthz`, { signal: AbortSignal.timeout(5_000) });
		assert.equal(res.status, 200, `healthz 第 ${i + 1} 次免限流`);
	}
	const first = await h.post({}, { authorization: "Bearer k" });
	assert.equal(first.status, 200);
	const second = await h.post({}, { authorization: "Bearer k" });
	assert.equal(second.status, 429, "业务请求仍受限流约束");
});

test("响应开始后超过预算时取消流，监听器继续服务", async (t) => {
	let sawAbort = false;
	const listener = createGatewayListener({
		protocol: "test", bind: "127.0.0.1", port: 0, version: "test", token: "",
		allowedOrigins: [], rateLimitPerMin: 60, requestTimeoutMs: 300,
		handle: async ({ res, signal }) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.write("stream started\n");
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
				sawAbort = true;
				resolve();
			}, { once: true }));
		},
	});
	const { port } = await listener.start();
	t.after(() => listener.close());
	const base = `http://127.0.0.1:${port}`;
	const res = await fetch(base, { signal: AbortSignal.timeout(3_000) });
	assert.equal(res.status, 200);
	await assert.rejects(res.text());
	assert.ok(sawAbort);
	assert.equal((await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(3_000) })).status, 200);
});
