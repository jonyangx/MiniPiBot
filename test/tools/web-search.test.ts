import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { chatToolsFor, type ChatToolset } from "../../src/chat/assembly.ts";
import { createWebSearchTools, readWebSearchSettings, webSearchReadiness, type WebSearchProvider } from "../../tools/web-search.ts";
import { fetchPublicText } from "../../tools/fetch-url.ts";

/** SDK ToolDefinition.execute 5 参（signal/onUpdate/ctx）；测试直调按惯例收窄为 2-3 参。 */
type ExecResult = { content: Array<{ text: string }>; details?: unknown; isError?: boolean };
type Exec = (id: string, params: unknown, signal?: AbortSignal) => Promise<ExecResult>;
function exec(tool: { execute: unknown }, id: string, params: unknown, signal?: AbortSignal): Promise<ExecResult> {
	return (tool.execute as Exec)(id, params, signal);
}

/* ---------------- 受控本地网页夹具 ---------------- */

let server: Server;
let baseUrl = "";
/** 夹具主机名（非 IP 字面量）：SSRF 边界对字面量私网先拒，测试经 fetchImpl 重写打到 loopback。 */
const FIXTURE_HOST = "mpb-fixture.test";
let fixtureBase = "";

before(async () => {
	server = createServer((request, response) => {
		const url = request.url ?? "";
		if (url === "/page") {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end("<html><head><title>夹具页</title></head><body><p>正文内容 hello</p></body></html>");
			return;
		}
		if (url === "/searxng") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({
				results: [
					{ url: "https://example.com/a", title: "结果 A sk-syntheticsecret123456", content: "摘要 甲 Bearer syntheticvalue98765", publishedDate: "2026-12-01" },
					{ url: "https://example.com/b", title: "结果 B", content: "摘要 乙" },
				],
			}));
			return;
		}
		if (url === "/loop") {
			// 无限重定向（>5 跳拒绝）。
			response.writeHead(302, { location: "/loop" });
			response.end();
			return;
		}
		response.writeHead(404, { "content-type": "text/plain" });
		response.end("not found");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	fixtureBase = `http://${FIXTURE_HOST}:${(server.address() as { port: number }).port}`;
});

after(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

/* ---------------- 配置与就绪性 ---------------- */

test("readWebSearchSettings/webSearchReadiness：未配置/凭据缺失原因可定位；env 优先", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-web-"));
	try {
		// 未配置（provider none）。
		const none = readWebSearchSettings(dir);
		assert.equal(none.provider, "none");
		const unconfigured = webSearchReadiness(none);
		assert.equal(unconfigured.ready, false);
		assert.match(unconfigured.reason ?? "", /未配置搜索提供方/);
		assert.equal(unconfigured.reasonCode, "missing_dependency");
		// searxng + baseUrl + 凭据 env 缺失。
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ web: { searchProvider: "searxng", searchBaseUrl: `${baseUrl}/searxng`, searchApiKeyEnv: "MPB_TEST_SEARCH_KEY" } }), { mode: 0o600 });
		const missingCred = webSearchReadiness(readWebSearchSettings(dir));
		assert.equal(missingCred.ready, false);
		assert.match(missingCred.reason ?? "", /凭据缺失.*MPB_TEST_SEARCH_KEY/);
		// env 提供凭据 → 就绪；env 覆盖 config.json。
		process.env.MPB_TEST_SEARCH_KEY = "synthetic-key-value";
		try {
			assert.equal(webSearchReadiness(readWebSearchSettings(dir)).ready, true);
			process.env.MINIPIBOT_WEB_SEARCH_PROVIDER = "none";
			assert.equal(readWebSearchSettings(dir).provider, "none", "env 显式设置永远赢");
		} finally {
			delete process.env.MPB_TEST_SEARCH_KEY;
			delete process.env.MINIPIBOT_WEB_SEARCH_PROVIDER;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- web_search：未配置 0 外呼 / fake provider / 脱敏 ---------------- */

function fakeProvider(counter: { calls: number }, timeInfo = true): WebSearchProvider {
	return {
		id: "controlled",
		capabilities: { timeInfo },
		async search(query, opts) {
			counter.calls += 1;
			return [
				{ url: `${opts.baseUrl}/result`, title: `结果-${query}`, snippet: "机密 sk-syntheticsecret123456 摘要", ...(timeInfo ? { time: "2026-12-01" } : {}) },
			].slice(0, opts.maxResults);
		},
	};
}

test("web_search：未配置 → missing_dependency 且外部请求 0 次（TC-10）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-web2-"));
	try {
		const counter = { calls: 0 };
		const tools = createWebSearchTools({ stateDir: dir, providers: { searxng: fakeProvider(counter) } });
		const result = await exec(tools[0]!, "call-1", { query: "测试" });
		assert.match(result.content[0]!.text, /搜索不可用.*未配置搜索提供方/);
		assert.equal(counter.calls, 0, "未配置时 0 外呼（无探测无预连接）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("web_search：受控 provider 返回来源/摘要；redact 合成凭据 0 命中；不静默换源", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-web3-"));
	try {
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ web: { searchProvider: "searxng", searchBaseUrl: `${baseUrl}/searxng` } }), { mode: 0o600 });
		const counter = { calls: 0 };
		const tools = createWebSearchTools({ stateDir: dir, providers: { searxng: fakeProvider(counter) } });
		const result = await exec(tools[0]!, "call-1", { query: "测试" });
		assert.match(result.content[0]!.text, /result/);
		assert.equal((result.details as { provider: string }).provider, "controlled");
		assert.equal((result.details as { count: number }).count, 1);
		assert.equal(counter.calls, 1);
		// redact：合成凭据在回执中 0 命中。
		assert.ok(!result.content[0]!.text.includes("sk-syntheticsecret123456"), "注册形态凭据应被语义擦除");
		assert.ok(!result.content[0]!.text.includes("syntheticvalue98765"), "Bearer 形态凭据应被语义擦除");
		// timeInfo=false 的 provider 不返回时间字段。
		const noTime = createWebSearchTools({ stateDir: dir, providers: { searxng: fakeProvider({ calls: 0 }, false) } });
		const result2 = await exec(noTime[0]!, "call-2", { query: "测试" });
		assert.ok(!/\d{4}-\d{2}-\d{2}/.test(result2.content[0]!.text), "timeInfo=false 不返回时间");
		// provider 失败 → 明确报错不静默换源。
		const failing = createWebSearchTools({ stateDir: dir, providers: { searxng: { id: "searxng", capabilities: { timeInfo: false }, async search() { throw new Error("upstream down"); } } } });
		const result3 = await exec(failing[0]!, "call-3", { query: "测试" });
		assert.match(result3.content[0]!.text, /搜索失败.*不静默换源/);
	} finally {
		delete process.env.MINIPIBOT_WEB_SEARCH_PROVIDER;
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- web_extract：多 URL 逐条成功/失败与提取范围 ---------------- */

test("web_extract：逐条成功/失败；范围（字符数/截断）；重定向环拒绝 0 内容", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-web4-"));
	try {
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ web: { searchProvider: "searxng", searchBaseUrl: `${baseUrl}/searxng`, extractMaxUrls: 3 } }), { mode: 0o600 });
		const tools = createWebSearchTools({ stateDir: dir, fetchOptions: loopbackFetch() });
		const result = await exec(tools[1]!, "call-1", { urls: [`${fixtureBase}/page`, `${fixtureBase}/missing`, `${fixtureBase}/loop`] });
		const text = result.content[0]!.text;
		assert.match(text, /\[1\] 成功/);
		assert.match(text, /提取范围：\d+ 字符/);
		assert.match(text, /\[2\] 失败：目标资源不存在。请检查链接、接口地址或模型名称。\n原始错误：HTTP 404/);
		assert.match(text, /\[3\] 失败：重定向超过 5 次/);
		assert.ok(text.includes("正文内容 hello"), "成功条目应含正文");
		// 超过 extractMaxUrls（3）拒绝。
		const tooMany = await exec(tools[1]!, "call-2", { urls: [`${fixtureBase}/page`, `${fixtureBase}/page`, `${fixtureBase}/page`, `${fixtureBase}/page`] });
		assert.match(tooMany.content[0]!.text, /一次最多提取 3 个 URL/);
		// 非 http(s) 拒绝。
		const badScheme = await exec(tools[1]!, "call-3", { urls: ["ftp://example.com/x"] });
		assert.match(badScheme.content[0]!.text, /仅支持 http\(s\)/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** loopback 夹具的 fetch 边界替身（既有 attachment 测试同款）：resolveHost 报公网、fetchImpl 重写到本地服务。 */
function loopbackFetch(): { fetchImpl: typeof fetch; resolveHost: (host: string) => Promise<Array<{ address: string }>> } {
	return {
		resolveHost: async (host) => host === FIXTURE_HOST ? [{ address: "8.8.8.8" }] : [],
		fetchImpl: (async (input: URL | string, init?: RequestInit) => {
			const target = new URL(input instanceof URL ? input.href : String(input));
			return await fetch(new URL(`${baseUrl}${target.pathname}${target.search}`), init);
		}) as typeof fetch,
	};
}

test("fetchPublicText：结构化提取（url/title/chars/truncated）", async () => {
	const page = await fetchPublicText(`${fixtureBase}/page`, loopbackFetch(), undefined, 5);
	assert.equal(page.url, `${fixtureBase}/page`);
	assert.equal(page.title, "夹具页");
	assert.equal(page.truncated, true, "5 字符上限 → 截断标记");
	assert.equal(page.chars, 5);
	const full = await fetchPublicText(`${fixtureBase}/page`, loopbackFetch());
	assert.equal(full.truncated, false);
	assert.ok(full.text.includes("正文内容 hello"));
});

/* ---------------- 入口授权矩阵（TC-36 的 web 格断言） ---------------- */

test("chatToolsFor：web 工具仅 privileged 且就绪时声明；普通单聊/群聊恒 0", () => {
	const meta = { isGroup: false, fromUserid: "u1" };
	const groupMeta = { isGroup: true, fromUserid: "u1" };
	const makeToolset = (webReady: boolean): ChatToolset => ({
		bashTool: { name: "run_whitelisted_command" } as never,
		adminExtraTools: [{ name: "a2a_call" } as never],
		webTools: [{ name: "web_search" } as never, { name: "web_extract" } as never],
		webReady: () => webReady,
	});
	const names = (tools: readonly { name: string }[]) => tools.map((tool) => tool.name);
	// 就绪：privileged 可见。
	assert.deepEqual(names(chatToolsFor(meta, makeToolset(true), "admin")), ["run_whitelisted_command", "a2a_call", "web_search", "web_extract"]);
	assert.deepEqual(names(chatToolsFor(meta, makeToolset(true), "operator")), ["run_whitelisted_command", "a2a_call", "web_search", "web_extract"]);
	// 未就绪：privileged 也不声明（未配置提供方 → 工具不声明）。
	assert.deepEqual(names(chatToolsFor(meta, makeToolset(false), "admin")), ["run_whitelisted_command", "a2a_call"]);
	// 普通单聊（TOOLS_FOR_ALL_USERS）：仅白名单 bash——不含 MCP/搜索/面板/委派/代码执行。
	assert.deepEqual(names(chatToolsFor(meta, makeToolset(true), "all-users")), ["run_whitelisted_command"]);
	// 群聊恒 0。
	assert.deepEqual(chatToolsFor(groupMeta, makeToolset(true), "admin"), []);
	assert.deepEqual(chatToolsFor(meta, makeToolset(true), "none"), []);
});
