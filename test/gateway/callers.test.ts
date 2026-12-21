/**
 * Gateway 多 caller 凭据（BRD-015 R7.1）：MINIPIBOT_GATEWAY_CALLERS 解析矩阵（fail-closed）、
 * callerAllowsProtocol 协议门、caller→协议越权 403、未命中走公共 token 兜底、审计 caller:<name>。
 */
import assert from "node:assert/strict";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { callerAllowsProtocol, callerEffectiveSkills, parseGatewayCallers } from "../../src/gateway/callers.ts";
import { matchCaller } from "../../src/gateway/middleware.ts";
import { createGatewayListener } from "../../src/gateway/server.ts";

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

/** 直连监听宿主（callers 可注入；handle 回显 caller 上下文）。 */
async function startListener(over: {
	token?: string;
	callers?: Array<{ name: string; tokenEnv: string; protocols?: string[]; skills?: string[] }>;
}) {
	const entries: Array<{ callerId: string; status: number }> = [];
	const listener = createGatewayListener({
		protocol: "a2a",
		bind: "127.0.0.1",
		port: await freePort(),
		version: "test",
		token: over.token ?? "",
		callers: over.callers ?? [],
		allowedOrigins: [],
		rateLimitPerMin: 10_000,
		requestTimeoutMs: 30_000,
		handle: async (ctx) => {
			ctx.capability = "echo";
			ctx.res.writeHead(200, { "content-type": "application/json" });
			ctx.res.end(JSON.stringify({ ok: true, caller: ctx.caller?.name ?? null, callerId: ctx.callerId, skills: ctx.caller?.skills ?? null }));
		},
		audit: (e) => entries.push({ callerId: e.callerId, status: e.status }),
	});
	const { port } = await listener.start();
	const base = `http://127.0.0.1:${port}`;
	const post = async (headers: Record<string, string> = {}) => {
		const res = await fetch(base, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(5_000) });
		return { status: res.status, json: await res.json().catch(() => null) as any };
	};
	return { base, entries, post, close: () => listener.close() };
}

/** env 临时设置（测试结束恢复）。 */
function withEnv(t: TestContext, vars: Record<string, string | undefined>): void {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(vars)) {
		prev[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	t.after(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

/* ---------------- 解析矩阵（fail-closed） ---------------- */

test("parseGatewayCallers：空/未设 → []；合法条目全字段与缺省字段", () => {
	assert.deepEqual(parseGatewayCallers(undefined), []);
	assert.deepEqual(parseGatewayCallers(""), []);
	assert.deepEqual(parseGatewayCallers("   "), []);
	const ok = parseGatewayCallers(JSON.stringify([
		{ name: "ci-bot", tokenEnv: "CI_BOT_TOKEN", protocols: ["mcp"], skills: ["weather", "docs"] },
		{ name: "full", tokenEnv: "FULL_TOKEN" },
	]));
	assert.equal(ok.length, 2);
	assert.deepEqual(ok[0], { name: "ci-bot", tokenEnv: "CI_BOT_TOKEN", protocols: ["mcp"], skills: ["weather", "docs"] });
	assert.equal(ok[1]!.name, "full");
	assert.equal(ok[1]!.tokenEnv, "FULL_TOKEN");
	assert.equal(ok[1]!.protocols, undefined, "protocols 缺省 = 不限协议");
	assert.equal(ok[1]!.skills, undefined, "skills 缺省 = 继承名单");
	// skills 去重
	const dedup = parseGatewayCallers('[{"name":"x","tokenEnv":"T","skills":["a","a","b"]}]');
	assert.deepEqual(dedup[0]!.skills, ["a", "b"]);
});

test("parseGatewayCallers：fail-closed 拒收矩阵（每例指名条目与原因）", () => {
	const bad: Array<[string, RegExp]> = [
		["not json", /不是合法 JSON/],
		["{}", /必须是 JSON 数组/],
		['[42]', /\[0\] 必须是对象/],
		['[{}]', /\.name 缺失或非法/],
		['[{"name":"坏名字","tokenEnv":"T"}]', /\.name 缺失或非法/],
		['[{"name":"a","tokenEnv":"T"},{"name":"a","tokenEnv":"T"}]', /\[1\]\.name 重复: a/],
		['[{"name":"a"}]', /\.tokenEnv 缺失或非法/],
		['[{"name":"a","tokenEnv":"lower"}]', /\.tokenEnv 缺失或非法/],
		['[{"name":"a","tokenEnv":"T","token":"sk-live"}]', /拒绝明文凭据.*tokenEnv/],
		['[{"name":"a","tokenEnv":"T","botToken":"x"}]', /拒绝明文凭据/],
		['[{"name":"a","tokenEnv":"T","protocols":[]}]', /\.protocols 仅允许/],
		['[{"name":"a","tokenEnv":"T","protocols":["http"]}]', /\.protocols 仅允许/],
		['[{"name":"a","tokenEnv":"T","skills":[]}]', /\.skills 必须是/],
		['[{"name":"a","tokenEnv":"T","skills":[42]}]', /\.skills 必须是/],
		['[{"name":"a","tokenEnv":"T","skills":["Bad_Name"]}]', /\.skills 必须是/],
	];
	for (const [raw, re] of bad) {
		assert.throws(() => parseGatewayCallers(raw), re, `应拒收: ${raw}`);
	}
});

test("callerAllowsProtocol：缺省不限协议；子集命中/越权", () => {
	assert.equal(callerAllowsProtocol({ name: "a", tokenEnv: "T" }, "a2a"), true);
	assert.equal(callerAllowsProtocol({ name: "a", tokenEnv: "T" }, "mcp"), true);
	assert.equal(callerAllowsProtocol({ name: "a", tokenEnv: "T", protocols: ["mcp"] }, "mcp"), true);
	assert.equal(callerAllowsProtocol({ name: "a", tokenEnv: "T", protocols: ["mcp"] }, "a2a"), false);
});

/* ---------------- callerEffectiveSkills（R7.1 投影单源，A2A/MCP 共用） ---------------- */

test("callerEffectiveSkills：缺省继承协议名单；配置取交集不可扩权；名单外名字静默裁掉", () => {
	const proto = ["weather", "digest", "report"];
	assert.deepEqual(callerEffectiveSkills(undefined, proto), proto, "匿名/公共 token = 协议全名单");
	assert.deepEqual(callerEffectiveSkills({ name: "c", tokenEnv: "T" }, proto), proto, "skills 缺省 = 继承不裁剪");
	assert.deepEqual(
		callerEffectiveSkills({ name: "c", tokenEnv: "T", skills: ["digest", "ghost"] }, proto),
		["digest"],
		"名单外名字被交集裁掉——caller 配置不可能扩权超出协议名单",
	);
	assert.deepEqual(
		callerEffectiveSkills({ name: "c", tokenEnv: "T", skills: ["ghost"] }, proto),
		[],
		"全不在协议名单 → 生效名单为空（doctor 负责提示拼写错）",
	);
	assert.deepEqual(callerEffectiveSkills({ name: "c", tokenEnv: "T", skills: ["digest"] }, []), [], "协议空名单（=全拒）下 caller 也无可调");
});

/* ---------------- matchCaller 三态 ---------------- */

test("matchCaller：命中返回 caller；env 未设跳过；不命中 undefined", (t) => {
	withEnv(t, { CI_TOKEN: "ci-secret", FULL_TOKEN: "full-secret" });
	const callers = [
		{ name: "ci", tokenEnv: "CI_TOKEN" },
		{ name: "unset", tokenEnv: "NOT_SET_TOKEN" },
	];
	assert.equal(matchCaller("Bearer ci-secret", callers)?.name, "ci");
	assert.equal(matchCaller("Bearer wrong", callers), undefined);
	assert.equal(matchCaller(undefined, callers), undefined);
	// env 未设的 caller 跳过（空串不产生误命中）
	assert.equal(matchCaller("Bearer ", callers), undefined);
	// 第二个 caller 命中
	assert.equal(matchCaller("Bearer full-secret", [...callers, { name: "full", tokenEnv: "FULL_TOKEN" }])?.name, "full");
});

/* ---------------- 认证序（listener 级） ---------------- */

test("R7.1 认证序：caller 命中放行（携带 caller 上下文与 caller:<name> 审计）；协议越权 403；错 token 走兜底 401", async (t) => {
	withEnv(t, { CI_TOKEN: "ci-secret", MCP_ONLY: "mcp-secret" });
	const h = await startListener({
		token: "fallback-token",
		callers: [
			{ name: "ci-bot", tokenEnv: "CI_TOKEN", skills: ["weather"] },
			{ name: "mcp-only", tokenEnv: "MCP_ONLY", protocols: ["mcp"] },
		],
	});
	t.after(() => h.close());

	// 命中放行：ctx.caller 投影到 handle；审计 callerId = caller:<name>
	const ok = await h.post({ authorization: "Bearer ci-secret" });
	assert.equal(ok.status, 200);
	assert.equal(ok.json.caller, "ci-bot");
	assert.equal(ok.json.callerId, "caller:ci-bot");
	assert.deepEqual(ok.json.skills, ["weather"]);

	// 协议越权：认证成功但该 caller 无 a2a 权限 → 403（区别于 401）
	const forbidden = await h.post({ authorization: "Bearer mcp-secret" });
	assert.equal(forbidden.status, 403);
	assert.match(forbidden.json.error.message, /forbidden/);

	// 未命中 caller → 公共 token 兜底链（存量部署零改动）
	const fallback = await h.post({ authorization: "Bearer fallback-token" });
	assert.equal(fallback.status, 200);
	assert.equal(fallback.json.caller, null);

	// 全败 → 401（caller 不命中 + 公共 token 不匹配）
	const unauthorized = await h.post({ authorization: "Bearer bogus" });
	assert.equal(unauthorized.status, 401);

	await new Promise((r) => setTimeout(r, 10));
	const ids = h.entries.map((e) => e.callerId);
	assert.ok(ids.includes("caller:ci-bot"), `审计含 caller:<name>: ${ids.join(",")}`);
	const raw = JSON.stringify(h.entries);
	assert.ok(!raw.includes("ci-secret") && !raw.includes("fallback-token"), "审计绝不记 token 原文");
});

test("R7.1：无 token 时 caller 提供命名身份；loopback 匿名面不受 callers 影响（现状语义）", async (t) => {
	withEnv(t, { SOLO_TOKEN: "solo" });
	const h = await startListener({ callers: [{ name: "solo", tokenEnv: "SOLO_TOKEN" }] });
	t.after(() => h.close());
	const ok = await h.post({ authorization: "Bearer solo" });
	assert.equal(ok.status, 200);
	assert.equal(ok.json.caller, "solo", "caller token → 命名身份");
	const none = await h.post({});
	assert.equal(none.status, 200);
	assert.equal(none.json.caller, null, "未携带 Bearer 仍匿名放行（loopback 无 token 现状语义，存量零改动）");
});
