import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createBotRuntime } from "../../src/agent/session.ts";
import { createWorkflowRunner } from "../../src/ops/workflow-runner.ts";
import { checkTaskResult, validateResultChecks } from "../../src/ops/task-acceptance.ts";
import { fakeConfig } from "../helpers.ts";

const weather = [
	"- **城市：** 深圳", "日期：2026-06-10", "气温：26°C", "来源：[Open-Meteo](https://api.open-meteo.com/v1/forecast)",
].join("\n");

function news(number: number): string {
	return [
		`## 新闻 ${number}`, "English: Officials opened a new library.", "中文：官员开放了一座新图书馆。",
		"词汇：library 图书馆", "短语：open to the public 向公众开放", "句子联想：The park opened to the public yesterday.",
	].join("\n");
}

const newsOutput = [news(1), news(2), news(3)].join("\n\n");

test("validates optional literal, line-count and Markdown section checks", () => {
	assert.deepEqual(validateResultChecks(undefined), []);
	const checks = validateResultChecks([
		{ kind: "contains", text: "[OK]" },
		{ kind: "line-count", min: 3, max: 3 },
		{ kind: "section", title: "详情" },
	]);
	assert.deepEqual(checkTaskResult("[OK]\r\n\r\n## 详情\r\n内容", checks), []);
	const misses = checkTaskResult("OK\n### 详情\n## 其他", checks);
	assert.equal(misses.length, 2);
	assert.match(misses[0], /\[OK\]/);
	assert.match(misses[1], /详情/);
	assert.match(checkTaskResult("[OK]\n## 详情\n内容\n补充", checks)[0], /最多输出 3/);
	for (const invalid of [null, {}, [null], new Array(1), [{ kind: "regex", pattern: ".*" }],
		[Object.assign(Object.create({ kind: "bbc-learning" }), { extra: true })],
		[{ kind: "contains", text: " " }], [{ kind: "section", title: "两\n行" }],
		[{ kind: "contains", text: "x", pattern: ".*" }], [{ kind: "line-count" }], [{ kind: "line-count", min: 5, max: 2 }],
	]) assert.throws(() => validateResultChecks(invalid), /验收/);
});

test("Shenzhen weather needs a city, valid date, Celsius temperature and source URL", () => {
	const checks = [{ kind: "shenzhen-weather" }] as const;
	assert.deepEqual(checkTaskResult(weather, checks), []);
	const incomplete = checkTaskResult("城市：广州\n日期：2026-02-30\n气温：未知\n来源：https://api.open-meteo.com.example.org/", checks);
	assert.equal(incomplete.length, 4);
	for (const [i, required] of ["深圳", "日期", "气温", "Open-Meteo"].entries()) assert.ok(incomplete[i].includes(required));
});

test("BBC requires exactly three numbered sections with bilingual and learning content in each", () => {
	const checks = [{ kind: "bbc-learning" }] as const;
	assert.deepEqual(checkTaskResult(newsOutput, checks), []);
	assert.match(checkTaskResult(`${newsOutput}\n${news(4)}`, checks)[0], /恰好 3/);
	assert.match(checkTaskResult([news(1), news(1), news(3)].join("\n"), checks)[0], /1、2、3/);
	assert.match(checkTaskResult([news(2), news(1), news(3)].join("\n"), checks)[0], /1、2、3/);
	assert.deepEqual(checkTaskResult(newsOutput.replace("中文：官员开放了一座新图书馆。", "中文：English only"), checks), ["新闻 1：补充中文对照"]);
	const nested = ["## 新闻 1", news(2).replace("## 新闻 2", "### 新闻 2"), news(3)].join("\n");
	assert.deepEqual(checkTaskResult(nested, checks), [
		"新闻 1：补充英文正文", "新闻 1：补充中文对照", "新闻 1：补充词汇", "新闻 1：补充短语", "新闻 1：补充句子联想",
	]);
	const partial = newsOutput.slice(0, newsOutput.lastIndexOf("词汇："));
	assert.deepEqual(checkTaskResult(`${partial}词汇：无\n## 补充\n词汇：library 图书馆\n短语：open to the public\n句子联想：A new park opened.`, checks), [
		"新闻 3：补充词汇", "新闻 3：补充短语", "新闻 3：补充句子联想",
	]);
});

test("the runner classifies source failures and deadline aborts before model execution", async (t) => {
	const directory = await mkdtemp(path.join(tmpdir(), "mpb-task-acceptance-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const config = fakeConfig(directory);
	const runtime = await createBotRuntime(config, "unused-test");
	const run = createWorkflowRunner(config, runtime, {
		resolveHost: async () => [{ address: "93.184.216.34" }],
		fetchImpl: async () => Response.json({ current: { temperature_2m: null } }),
	});
	await assert.rejects(run("查询深圳天气", AbortSignal.abort(new DOMException("Deadline reached", "TimeoutError"))), { name: "TaskResultError", category: "timeout" });
	await assert.rejects(run("查询深圳天气", new AbortController().signal), { name: "TaskResultError", category: "source-unavailable" });
});

test("the runner enforces custom acceptance and observes model usage for rejected output", async (t) => {
	const directory = await mkdtemp(path.join(tmpdir(), "mpb-task-acceptance-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const config = fakeConfig(directory);
	config.thinkingLevel = "off";
	let payload = "";
	let modelAvailable = true;
	const answer = "已有正文";
	const server = createServer(async (request, response) => {
		for await (const chunk of request) payload += chunk.toString();
		if (!modelAvailable) {
			response.writeHead(401, { "content-type": "application/json" });
			response.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid API key" } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of [
			{ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], usage: { input_tokens: 123, output_tokens: 0 } } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
			{ type: "message_stop" },
		]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		response.end();
	});
	t.after(() => { server.closeAllConnections(); server.close(); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	await writeFile(config.modelsJsonPath, JSON.stringify({ providers: { anthropic: {
		baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "workflow-test",
	} } }));
	const run = createWorkflowRunner(config, await createBotRuntime(config, "workflow-test"));
	const observed: Array<{ cost?: number; retries: number }> = [];
	const options = {
		checks: [{ kind: "contains", text: "验收标记" }] as const,
		instructions: "使用固定的说明文字",
		onUsage: (usage: { cost?: number; retries: number }) => { observed.push(usage); },
	};
	await assert.rejects(run("整理笔记", new AbortController().signal, options), {
		name: "TaskResultError", category: "output-missing", message: /验收标记/, partialOutput: answer,
	});
	assert.match(payload, /使用固定的说明文字/);
	assert.match(payload, /验收标记/);
	assert.equal(observed.length, 1);
	assert.equal(observed[0].retries, 0);
	assert.ok(observed[0].cost !== undefined && observed[0].cost >= 0);
	assert.equal(await run("整理笔记", new AbortController().signal), answer);
	modelAvailable = false;
	await assert.rejects(run("整理笔记", new AbortController().signal), { name: "TaskResultError", category: "execution-error" });
});
