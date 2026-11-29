import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	extractReadableText,
	createFetchUrlTool,
	isPublicIp,
	validateUrlTarget,
} from "../src/tools/fetch-url.ts";

const resolver = async (host: string) => {
	const table: Record<string, string[]> = {
		"localhost": ["127.0.0.1"],
		"internal.corp": ["10.1.2.3"],
		"metadata.cloud": ["169.254.169.254"],
		"example.com": ["93.184.216.34"],
		"v6.example.com": ["2607:f8b0:4006:81a::200e"],
		"ula.example.com": ["fd12:3456:789a::1"],
	};
	return (table[host] ?? []).map((address) => ({ address }));
};

function fakeFetch(responses: Array<{ status: number; headers?: Record<string, string>; body: string | URLSearchParams; location?: string }>) {
	let call = 0;
	const calls: string[] = [];
	const impl = async (url: URL | string) => {
		calls.push(String(url));
		const res = responses[Math.min(call, responses.length - 1)];
		call++;
		const headers = new Headers(res.headers ?? {});
		if (res.location) headers.set("location", res.location);
		return new Response(res.body instanceof URLSearchParams ? res.body.toString() : res.body, { status: res.status, headers });
	};
	(impl as unknown as { calls: string[] }).calls = calls;
	return impl as unknown as typeof fetch;
}

function run(tool: { execute: (id: string, params: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> }, params: unknown) {
	return tool.execute("test", params);
}

const textOf = (result: { content: Array<{ type: string; text: string }> }) =>
	result.content.map((part) => part.text).join("\n");

test("isPublicIp rejects loopback, private, link-local and ULA ranges", () => {
	for (const bad of ["127.0.0.1", "10.0.0.9", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "198.18.0.2", "192.0.2.1", "224.0.0.1", "::1", "fe80::1", "fd12::1", "::ffff:192.168.0.5", "2002:7f00:1::", "2001:db8::1"]) {
		assert.equal(isPublicIp(bad), false, bad);
	}
	for (const good of ["93.184.216.34", "2607:f8b0:4006:81a::200e", "8.8.8.8"]) {
		assert.equal(isPublicIp(good), true, good);
	}
});

test("validateUrlTarget blocks non-http schemes and private resolutions", async () => {
	for (const bad of ["ftp://example.com/x", "file:///etc/hosts", "http://localhost/", "http://internal.corp/", "http://metadata.cloud/latest/meta-data/", "http://[fd12::1]/"]) {
		await assert.rejects(validateUrlTarget(bad, resolver), /不允许|仅支持/, bad);
	}
	const ok = await validateUrlTarget("https://example.com/a", resolver);
	assert.equal(ok.hostname, "example.com");
	const v6 = await validateUrlTarget("https://v6.example.com/", resolver);
	assert.equal(v6.hostname, "v6.example.com");
});

test("extractReadableText strips script/style/nav blocks and decodes entities", () => {
	const html = `<html><head><title>Example News</title><style>.a{color:red}</style></head>
	<body><nav>menu</nav><script>var x=1;</script>
	<header>site header</header>
	<article><h1>Hello</h1><p>First &amp; second &#39;quoted&#39; &lt;tag&gt;</p><p>Second paragraph</p></article>
	<footer>foot</footer></body></html>`;
	const text = extractReadableText(html);
	assert.match(text, /Hello/);
	assert.match(text, /First & second 'quoted' <tag>/);
	assert.match(text, /Second paragraph/);
	assert.doesNotMatch(text, /var x=1|\.a\{color|menu|site header|foot|Example News/);
});

test("fetch_url returns title and clean text for an HTML page", async () => {
	const html = `<html><head><title>Doc Page</title></head><body><nav>nav</nav><article><p>Useful paragraph one.</p><p>Useful paragraph two.</p></article></body></html>`;
	const fetchImpl = fakeFetch([{ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: html }]);
	const tool = createFetchUrlTool({ fetchImpl, resolveHost: resolver });
	const result = await run(tool, { url: "https://example.com/doc" });
	assert.equal(result.isError, undefined);
	const out = textOf(result);
	assert.match(out, /https:\/\/example\.com\/doc/);
	assert.match(out, /Doc Page/);
	assert.match(out, /Useful paragraph one\./);
	assert.doesNotMatch(out, /<p>|nav/);
});

test("fetch_url truncates long text and reports the cut", async () => {
	const long = "<p>" + "word ".repeat(8000) + "</p>";
	const fetchImpl = fakeFetch([{ status: 200, headers: { "content-type": "text/html" }, body: long }]);
	const tool = createFetchUrlTool({ fetchImpl, resolveHost: resolver, maxChars: 500 });
	const result = await run(tool, { url: "https://example.com/long" });
	const out = textOf(result);
	assert.match(out, /已截断/);
	assert.ok(out.length < 900, `output too long: ${out.length}`);
});

test("fetch_url passes JSON through and flags script-rendered shells", async () => {
	const fetchImpl = fakeFetch([
		{ status: 200, headers: { "content-type": "application/json" }, body: '{"result":"tweet text here"}' },
		{ status: 200, headers: { "content-type": "text/html" }, body: `<html><head><title>App</title></head><body><div id="root"></div><script src="app.js"></script>${"<!-- pad -->".repeat(900)}</body></html>` },
	]);
	const tool = createFetchUrlTool({ fetchImpl, resolveHost: resolver });
	const json = await run(tool, { url: "https://example.com/api.fxtwitter" });
	assert.match(textOf(json), /tweet text here/);

	const shell = await run(tool, { url: "https://example.com/spa" });
	assert.match(textOf(shell), /脚本渲染|SPA/);
});

test("fetch_url follows redirects and rejects a redirect to a private address", async () => {
	const fetchImpl = fakeFetch([
		{ status: 302, headers: { "content-type": "text/plain" }, body: "", location: "https://example.com/final" },
		{ status: 200, headers: { "content-type": "text/plain" }, body: "landing" },
	]);
	const tool = createFetchUrlTool({ fetchImpl, resolveHost: resolver });
	const ok = await run(tool, { url: "http://example.com/redirect" });
	assert.match(textOf(ok), /landing/);
	assert.match(textOf(ok), /https:\/\/example\.com\/final/);

	const evil = fakeFetch([
		{ status: 302, headers: { "content-type": "text/plain" }, body: "", location: "http://internal.corp/admin" },
	]);
	const guarded = createFetchUrlTool({ fetchImpl: evil, resolveHost: resolver });
	const result = await run(guarded, { url: "http://example.com/redirect" });
	assert.equal(result.isError, true);
});

test("fetch_url aborts stalled DNS and refuses mixed public/private records before fetching", async () => {
	const fetchImpl = async () => assert.fail("must not connect to the target");
	const mixed = createFetchUrlTool({ fetchImpl, resolveHost: async () => [{ address: "8.8.8.8" }, { address: "127.0.0.1" }] });
	assert.match(textOf(await run(mixed, { url: "https://example.com" })), /内网/);
	const stalled = createFetchUrlTool({ fetchImpl, resolveHost: () => delay(200, []), timeoutMs: 20 });
	assert.match(textOf(await run(stalled, { url: "https://example.com" })), /超时/);
});

test("fetch_url retries DNS only for synthetic hostname answers and validates the replacement", async () => {
	const synthetic = async () => [{ address: "198.18.0.130" }, { address: "::ffff:198.18.0.130" }];
	let lookups = 0;
	const fallbackResolveHost = async () => { lookups++; return [{ address: "121.43.240.138" }]; };
	const fetchImpl = fakeFetch([{ status: 200, headers: { "content-type": "text/plain" }, body: "article" }]);
	const tool = createFetchUrlTool({ fetchImpl, resolveHost: synthetic, fallbackResolveHost });
	assert.match(textOf(await run(tool, { url: "https://readhub.cn/topic/sample" })), /article/);
	for (const url of ["http://198.18.0.130/", "http://[::ffff:198.18.0.130]/", "http://127.0.0.1/"]) {
		assert.equal((await run(tool, { url })).isError, true);
	}
	const mixed = createFetchUrlTool({ fetchImpl, fallbackResolveHost, resolveHost: async () => [...await synthetic(), { address: "192.168.1.1" }] });
	assert.equal((await run(mixed, { url: "https://readhub.cn/" })).isError, true);
	assert.equal(lookups, 1);
	const badFallback = createFetchUrlTool({ resolveHost: synthetic, fallbackResolveHost: async () => [{ address: "169.254.169.254" }], fetchImpl });
	assert.equal((await run(badFallback, { url: "https://readhub.cn/" })).isError, true);
});

test("fetch_url reports HTTP errors and oversized bodies without throwing", async () => {
	const fetchImpl = fakeFetch([
		{ status: 404, headers: { "content-type": "text/plain" }, body: "gone" },
		{ status: 200, headers: { "content-type": "text/html", "content-length": String(50 * 1024 * 1024) }, body: "huge" },
	]);
	const tool = createFetchUrlTool({ fetchImpl, resolveHost: resolver });
	const missing = await run(tool, { url: "https://example.com/missing" });
	assert.equal(missing.isError, true);
	assert.match(textOf(missing), /404/);
	const huge = await run(tool, { url: "https://example.com/huge" });
	assert.equal(huge.isError, true);
	assert.match(textOf(huge), /过大|超过/);
});
