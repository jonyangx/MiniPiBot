import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { test } from "node:test";
import { writeJsonAtomic } from "../../src/config/config-files.ts";
import { updateRuntimeSection } from "../../src/config/runtime-config.ts";
import {
	createOpenAIImagesMediaProvider,
	effectiveMediaConfig,
	isMediaEditReady,
	isMinimaxImagesEndpoint,
	readMediaConfig,
	resolveImagesMediaProvider,
	OPENAI_IMAGES_PROVIDER_ID,
	type MediaAction,
} from "../../tools/media.ts";
import { fakeConfig } from "../helpers.ts";

function pngBody(b64: string) {
	return JSON.stringify({ data: [{ b64_json: b64 }] });
}

const genAction = (prompt = "一只戴帽子的橘猫"): MediaAction => ({ kind: "generate_image", prompt });

function tmpState(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-media-img-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("openai-images provider：请求形状 pin（URL/方法/头/body，不传 response_format）", async (t) => {
	const dir = tmpState(t);
	const requests: Array<{ url: string; init: RequestInit }> = [];
	const provider = createOpenAIImagesMediaProvider({
		baseUrl: "https://api.minimaxi.com/v1/",
		apiKey: "sk-test",
		model: "MiniMax-H3-Image",
		tmpDir: path.join(dir, "media"),
		fetchImpl: async (url, init) => {
			requests.push({ url: String(url), init: init ?? {} });
			return new Response(pngBody(Buffer.from("png-bytes").toString("base64")), { status: 200 });
		},
	});
	const outcome = await provider.run(genAction(), { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(outcome.ok, true);
	assert.equal(requests.length, 1);
	assert.equal(requests[0]!.url, "https://api.minimaxi.com/v1/images/generations", "尾斜杠归一");
	assert.equal(requests[0]!.init.method, "POST");
	const headers = requests[0]!.init.headers as Record<string, string>;
	assert.equal(headers.Authorization, "Bearer sk-test");
	const body = JSON.parse(String(requests[0]!.init.body)) as Record<string, unknown>;
	assert.deepEqual(body, { model: "MiniMax-H3-Image", prompt: "一只戴帽子的橘猫", n: 1, size: "1024x1024" }, "固定四键，不传 response_format");
	assert.ok(provider.capabilities.includes("generate_image"));
	assert.match(outcome.text, /已生成图片/);
	assert.ok(outcome.artifactPath && outcome.artifactPath.endsWith(".png"));
	assert.equal(readFileSync(outcome.artifactPath!, "utf8"), "png-bytes");
	assert.equal(outcome.costUsd, provider.estimatedCostUsd(genAction()));
});

test("b64_json 直落盘；url 下载落盘与超上限拒绝", async (t) => {
	const dir = tmpState(t);
	const mediaDir = path.join(dir, "media");
	const bigBytes = Buffer.alloc(64, 7);
	const downloadJson = JSON.stringify({ data: [{ url: "https://cdn.example.com/pic.bin" }] });
	const fetchWith = (max: number) => createOpenAIImagesMediaProvider({
		baseUrl: "https://api.example.com/v1",
		apiKey: "k",
		model: "m",
		tmpDir: mediaDir,
		maxDownloadBytes: max,
		fetchImpl: async (url) => String(url).includes("/images/generations")
			? new Response(downloadJson, { status: 200 })
			: new Response(new Uint8Array(bigBytes), { status: 200 }),
	});
	const oversize = await fetchWith(32).run(genAction(), { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(oversize.ok, false);
	assert.match(oversize.text, /超过下载上限/);

	const ok = await fetchWith(128).run(genAction(), { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(ok.ok, true);
	assert.deepEqual(readFileSync(ok.artifactPath!), bigBytes, "url 形态产物字节一致");
	assert.equal(readdirSync(mediaDir).length, 1, "超限产物不落盘，仅成功产物一份");
});

test("HTTP 500 / 非法 action / 缺数据 → ok:false 带摘要；abort 贯通", async (t) => {
	const dir = tmpState(t);
	const mediaDir = path.join(dir, "media");
	const failProvider = createOpenAIImagesMediaProvider({
		baseUrl: "https://api.example.com/v1",
		apiKey: "k",
		model: "m",
		tmpDir: mediaDir,
		fetchImpl: async () => new Response("boom", { status: 500 }),
	});
	const failed = await failProvider.run(genAction(), { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(failed.ok, false);
	assert.match(failed.text, /HTTP 500/);
	assert.match(failed.text, /boom/, "错误摘要回显（限 200 字符）");
	assert.equal(failed.costUsd, 0);

	const wrongAction = await failProvider.run({ kind: "tts" }, { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(wrongAction.ok, false);
	assert.match(wrongAction.text, /仅支持 generate_image/);

	const empty = createOpenAIImagesMediaProvider({
		baseUrl: "https://api.example.com/v1",
		apiKey: "k",
		model: "m",
		tmpDir: mediaDir,
		fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
	});
	const none = await empty.run(genAction(), { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(none.ok, false);
	assert.match(none.text, /不含可用数据/);

	// abort：外部 signal 触发 → 组合 signal 中止 → 请求拒绝 → 报「已中止」（真实 fetch 行为：reject）
	const abortController = new AbortController();
	const hanging = createOpenAIImagesMediaProvider({
		baseUrl: "https://api.example.com/v1",
		apiKey: "k",
		model: "m",
		tmpDir: mediaDir,
		fetchImpl: async (_url, init) => new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")));
		}),
	});
	const pending = hanging.run(genAction(), { signal: abortController.signal, timeoutMs: 5000 });
	await nextTick();
	abortController.abort();
	const aborted = await pending;
	assert.equal(aborted.ok, false);
	assert.match(aborted.text, /已中止/);
	assert.ok(!existsSync(mediaDir) || readdirSync(mediaDir).length === 0, "失败路径不落盘");
});

test("resolveImagesMediaProvider：角色键 + models.json provider 条目解析；缺 baseUrl/apiKey → undefined", (t) => {
	const dir = tmpState(t);
	writeJsonAtomic(path.join(dir, "models.json"), {
		providers: {
			minimax: { baseUrl: "https://api.minimaxi.com/v1", apiKey: "$MINIPIBOT_TEST_IMAGEGEN_KEY", api: "openai-completions", models: [{ id: "MiniMax-H3-Image" }] },
			literal: { baseUrl: "https://lit.example.com/v1", apiKey: "lit-key" },
			nobase: { apiKey: "k" },
			nokey: { baseUrl: "https://x.example.com/v1" },
		},
	});
	const config = fakeConfig(dir);
	const envKey = "MINIPIBOT_TEST_IMAGEGEN_KEY";
	const prior = process.env[envKey];
	t.after(() => { if (prior === undefined) delete process.env[envKey]; else process.env[envKey] = prior; });
	process.env[envKey] = "resolved-secret";

	// 未配角色键 → undefined
	assert.equal(resolveImagesMediaProvider(config), undefined);
	// 角色键 + 条目齐全 → provider（apiKey 经 $ENV 插值）
	config.imageGenModel = "minimax/MiniMax-H3-Image";
	const provider = resolveImagesMediaProvider(config);
	assert.ok(provider);
	assert.equal(provider!.id, OPENAI_IMAGES_PROVIDER_ID);
	assert.deepEqual([...provider!.capabilities], ["generate_image", "edit_image"]);
	// $ENV 指向的 env 不存在 → undefined（凭据解析为空 fail-closed）
	delete process.env[envKey];
	assert.equal(resolveImagesMediaProvider(config), undefined);
	process.env[envKey] = "resolved-secret";
	// 字面量 apiKey 直用
	config.imageGenModel = "literal/any";
	assert.ok(resolveImagesMediaProvider(config));
	// 条目缺 baseUrl / 缺 apiKey / provider 不存在 → undefined
	config.imageGenModel = "nobase/x";
	assert.equal(resolveImagesMediaProvider(config), undefined);
	config.imageGenModel = "nokey/x";
	assert.equal(resolveImagesMediaProvider(config), undefined);
	config.imageGenModel = "missing-provider/x";
	assert.equal(resolveImagesMediaProvider(config), undefined);
});

test("effectiveMediaConfig：显式 provider 优先；缺省 fake + openai-images 可解析 → openai-images；generateApproval 双态", (t) => {
	const dir = tmpState(t);
	const config = fakeConfig(dir);
	// 无角色键 → 缺省 fake 原样
	assert.equal(effectiveMediaConfig(config).provider, "fake");
	assert.equal(effectiveMediaConfig(config).generateApproval, false, "缺省免审批");

	writeJsonAtomic(path.join(dir, "models.json"), {
		providers: { minimax: { baseUrl: "https://api.minimaxi.com/v1", apiKey: "$MINIPIBOT_TEST_IMAGEGEN_KEY", api: "openai-completions", models: [{ id: "MiniMax-H3-Image" }] } },
	});
	config.imageGenModel = "minimax/MiniMax-H3-Image";
	process.env.MINIPIBOT_TEST_IMAGEGEN_KEY = "resolved-secret";
	t.after(() => { delete process.env.MINIPIBOT_TEST_IMAGEGEN_KEY; });
	assert.equal(effectiveMediaConfig(config).provider, OPENAI_IMAGES_PROVIDER_ID, "imageGen 可解析 → 缺省指向 openai-images");

	// 显式 provider 配置优先，不被缺省决策覆盖
	updateRuntimeSection(dir, "media", () => ({ provider: "fake", generateApproval: true }));
	assert.equal(effectiveMediaConfig(config).provider, "fake");
	const strict = readMediaConfig(dir);
	assert.equal(strict.generateApproval, true, "generateApproval=true = 每次出审批卡");
	// 显式指向 openai-images 也尊重配置
	updateRuntimeSection(dir, "media", () => ({ provider: OPENAI_IMAGES_PROVIDER_ID }));
	assert.equal(effectiveMediaConfig(config).provider, OPENAI_IMAGES_PROVIDER_ID);
});

test("edit_image：MiniMax 端点走 JSON /images/edits（data URI + area=2K）；OpenAI 端点走 multipart/form-data", async (t) => {
	const dir = tmpState(t);
	const mediaDir = path.join(dir, "media");
	const inputPng = path.join(dir, "subject.png");
	const srcBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
	writeFileSync(inputPng, srcBytes);

	assert.equal(isMinimaxImagesEndpoint("https://api.minimaxi.com/v1", "MiniMax-H3-Image"), true);
	assert.equal(isMinimaxImagesEndpoint("https://api.minimax.cn/v1", "custom"), true);
	assert.equal(isMinimaxImagesEndpoint("https://proxy.example.com/v1", "MiniMax-H3-Image-Highspeed"), true);
	assert.equal(isMinimaxImagesEndpoint("https://api.openai.com/v1", "gpt-image-1"), false);

	// 1) MiniMax 端点：JSON body + data:image/png;base64,...
	const mmRequests: Array<{ url: string; init: RequestInit }> = [];
	const mmProvider = createOpenAIImagesMediaProvider({
		baseUrl: "https://api.minimaxi.com/v1/",
		apiKey: "sk-mm",
		model: "MiniMax-H3-Image",
		tmpDir: mediaDir,
		fetchImpl: async (url, init) => {
			mmRequests.push({ url: String(url), init: init ?? {} });
			return new Response(pngBody(Buffer.from("edited-mm").toString("base64")), { status: 200 });
		},
	});
	const mmRes = await mmProvider.run(
		{ kind: "edit_image", prompt: "把背景换成海边日落，保持人物不变", inputPath: inputPng, inputMime: "image/png" },
		{ signal: new AbortController().signal, timeoutMs: 5000 },
	);
	assert.equal(mmRes.ok, true, mmRes.text);
	assert.equal(mmRequests.length, 1);
	assert.equal(mmRequests[0]!.url, "https://api.minimaxi.com/v1/images/edits");
	const mmBody = JSON.parse(String(mmRequests[0]!.init.body)) as { model: string; prompt: string; images: Array<{ image_url: string }>; area: string; response_format: string };
	assert.equal(mmBody.model, "MiniMax-H3-Image");
	assert.equal(mmBody.area, "2K");
	assert.equal(mmBody.response_format, "b64_json");
	assert.equal(mmBody.images[0]!.image_url, `data:image/png;base64,${srcBytes.toString("base64")}`);
	assert.match(mmRes.text, /已编辑图片/);
	assert.equal(readFileSync(mmRes.artifactPath!, "utf8"), "edited-mm");

	// 2) 标准 OpenAI 端点：FormData multipart
	const oaiRequests: Array<{ url: string; init: RequestInit }> = [];
	const oaiProvider = createOpenAIImagesMediaProvider({
		baseUrl: "https://api.openai.com/v1",
		apiKey: "sk-oai",
		model: "gpt-image-1",
		tmpDir: mediaDir,
		fetchImpl: async (url, init) => {
			oaiRequests.push({ url: String(url), init: init ?? {} });
			return new Response(pngBody(Buffer.from("edited-oai").toString("base64")), { status: 200 });
		},
	});
	const oaiRes = await oaiProvider.run(
		{ kind: "edit_image", prompt: "white studio background", inputPath: inputPng, inputMime: "image/png", size: "1024x1024", background: "opaque" },
		{ signal: new AbortController().signal, timeoutMs: 5000 },
	);
	assert.equal(oaiRes.ok, true, oaiRes.text);
	assert.equal(oaiRequests[0]!.url, "https://api.openai.com/v1/images/edits");
	assert.ok(oaiRequests[0]!.init.body instanceof FormData, "标准 OpenAI 端点使用 FormData");
	const form = oaiRequests[0]!.init.body as FormData;
	assert.equal(form.get("model"), "gpt-image-1");
	assert.equal(form.get("size"), "1024x1024");
	assert.equal(form.get("background"), "opaque");
	assert.ok(form.get("image") instanceof Blob);

	// 3) 不支持格式（GIF）与缺失原图拒绝
	const gifRes = await mmProvider.run(
		{ kind: "edit_image", prompt: "换背景", inputPath: inputPng, inputMime: "image/gif" },
		{ signal: new AbortController().signal, timeoutMs: 5000 },
	);
	assert.equal(gifRes.ok, false);
	assert.match(gifRes.text, /JPEG、PNG 或 WebP/);

	const noInput = await mmProvider.run(
		{ kind: "edit_image", prompt: "换背景" },
		{ signal: new AbortController().signal, timeoutMs: 5000 },
	);
	assert.equal(noInput.ok, false);
	assert.match(noInput.text, /缺少原图/);
});

test("isMediaEditReady：复用 models.imageGen + media.enabled 联动", (t) => {
	const dir = tmpState(t);
	const config = fakeConfig(dir);
	writeJsonAtomic(path.join(dir, "models.json"), {
		providers: { minimax: { baseUrl: "https://api.minimaxi.com/v1", apiKey: "sk-lit", api: "openai-completions", models: [{ id: "MiniMax-H3-Image" }] } },
	});
	config.imageGenModel = "minimax/MiniMax-H3-Image";
	assert.equal(isMediaEditReady(config), false, "media.enabled=false 缺省不就绪");
	updateRuntimeSection(dir, "media", () => ({ enabled: true }));
	assert.equal(isMediaEditReady(config), true, "models.imageGen + media.enabled=true 即就绪 edit_image");
});

test("图片请求保留 fetch cause，并返回网络故障的缓解措施", async (t) => {
	const provider = createOpenAIImagesMediaProvider({
		baseUrl: "https://api.example.com/v1", apiKey: "k", model: "m", tmpDir: tmpState(t),
		fetchImpl: async () => { throw new Error("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }); },
	});
	const result = await provider.run(genAction(), { signal: new AbortController().signal, timeoutMs: 5000 });
	assert.equal(result.ok, false);
	assert.match(result.text, /检查服务是否启动/);
	assert.match(result.text, /ECONNREFUSED/);
	assert.equal(result.costUsd, 0);
});
