import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMinimaxImageProvider, MINIMAX_IMAGE_MODEL } from '../../tools/media-minimax.ts';
import { defaultMediaProviders, mediaReadiness, readMediaConfig } from '../../tools/media.ts';

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'minipibot-media-test-'));
}

/** 注入 fetch：按脚本依次应答，并记录请求。 */
function fakeFetch(responses: Array<{ status?: number; body: string }>, log: Array<{ url: string; init?: RequestInit }>): typeof fetch {
	let i = 0;
	return (async (url: string | URL, init?: RequestInit) => {
		log.push({ url: String(url), init });
		const r = responses[Math.min(i, responses.length - 1)];
		i++;
		return new Response(r.body, { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } });
	}) as typeof fetch;
}

test('defaultMediaProviders 新增 minimax 不覆盖 fake（BRD-008 FR-5 真实 provider 并存）', () => {
	const providers = defaultMediaProviders();
	assert.ok(providers.fake, 'fake 保留');
	assert.ok(providers.minimax, 'minimax 新增');
	assert.equal(providers.minimax.id, 'minimax');
	assert.deepEqual(providers.minimax.capabilities, ['generate_image', 'edit_image']);
	assert.ok(providers.fake.capabilities.includes('generate_image'), 'fake 能力面不变');
});

test('mediaReadiness：minimax + 凭据 env 就绪；缺凭据/未启用不可用', () => {
	process.env.MINIMAX_TEST_KEY = 'k';
	try {
		assert.deepEqual(mediaReadiness({ ...readMediaConfig(os.tmpdir()), enabled: true, provider: 'minimax', apiKeyEnv: 'MINIMAX_TEST_KEY' }, defaultMediaProviders()), { ready: true });
		assert.ok(!mediaReadiness({ ...readMediaConfig(os.tmpdir()), enabled: true, provider: 'minimax', apiKeyEnv: 'MINIMAX_MISSING_KEY' }, defaultMediaProviders()).ready, '凭据缺失');
	} finally {
		delete process.env.MINIMAX_TEST_KEY;
	}
	assert.ok(!mediaReadiness(readMediaConfig(os.tmpdir()), defaultMediaProviders()).ready, '缺省 enabled=false 三 0');
});

test('generate_image：请求形态（端点/Bearer/model/b64）与产物落盘', async () => {
	const dir = tmpDir();
	const log: Array<{ url: string; init?: RequestInit }> = [];
	process.env.MINIMAX_TEST_KEY = 'sk-test';
	try {
		const provider = createMinimaxImageProvider({
			apiKeyEnv: 'MINIMAX_TEST_KEY',
			artifactDir: dir,
			fetchFn: fakeFetch([{ body: JSON.stringify({ data: [{ b64_json: Buffer.from('png-bytes').toString('base64'), size: '2048x2048' }], output_format: 'png' }) }], log),
		});
		const outcome = await provider.run({ kind: 'generate_image', prompt: '一只橘猫' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
		assert.ok(outcome.ok, outcome.text);
		assert.equal(log.length, 1);
		assert.equal(log[0].url, 'https://api.minimax.cn/v1/images/generations');
		assert.equal((log[0].init?.headers as Record<string, string>).Authorization, 'Bearer sk-test');
		const body = JSON.parse(String(log[0].init?.body)) as Record<string, unknown>;
		assert.equal(body.model, MINIMAX_IMAGE_MODEL);
		assert.equal(body.prompt, '一只橘猫');
		assert.equal(body.response_format, 'b64_json');
		assert.equal(body.n, 1);
		assert.equal(outcome.artifactPath, path.join(dir, path.basename(String(outcome.artifactPath))));
		assert.ok(fs.existsSync(String(outcome.artifactPath)));
		assert.equal(fs.readFileSync(String(outcome.artifactPath), 'utf8'), 'png-bytes');
		assert.ok(fs.statSync(String(outcome.artifactPath)).mode & 0o600, '0600 权限');
		assert.ok(String(outcome.artifactPath).endsWith('.png'));
		assert.ok(outcome.costUsd > 0);
		assert.ok(outcome.text.includes('h3img-'), '文本含产物路径（终端形态报本地路径；投递由宿主自动完成）');
	} finally {
		delete process.env.MINIMAX_TEST_KEY;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('generate_image：url 回退下载；per-item error 与 HTTP 错误映射 ok:false', async () => {
	const dir = tmpDir();
	process.env.MINIMAX_TEST_KEY = 'sk-test';
	try {
		// url 回退：第一个请求生成（返 url），第二个请求下载图片字节。
		const log: Array<{ url: string; init?: RequestInit }> = [];
		const provider = createMinimaxImageProvider({
			apiKeyEnv: 'MINIMAX_TEST_KEY',
			artifactDir: dir,
			fetchFn: fakeFetch([
				{ body: JSON.stringify({ data: [{ url: 'https://cdn.minimax.cn/img/1' }], output_format: 'jpeg' }) },
				{ body: 'jpeg-bytes' },
			], log),
		});
		const outcome = await provider.run({ kind: 'generate_image', prompt: 'p' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
		assert.ok(outcome.ok, outcome.text);
		assert.equal(log[1].url, 'https://cdn.minimax.cn/img/1');
		assert.ok(String(outcome.artifactPath).endsWith('.jpg'));
		assert.equal(fs.readFileSync(String(outcome.artifactPath), 'utf8'), 'jpeg-bytes');

		const itemError = createMinimaxImageProvider({ apiKeyEnv: 'MINIMAX_TEST_KEY', artifactDir: dir, fetchFn: fakeFetch([{ body: JSON.stringify({ data: [{ error: { message: 'content filtered' } }] }) }], []) });
		const denied = await itemError.run({ kind: 'generate_image', prompt: 'p' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
		assert.equal(denied.ok, false);
		assert.ok(denied.text.includes('content filtered'));

		const httpError = createMinimaxImageProvider({ apiKeyEnv: 'MINIMAX_TEST_KEY', artifactDir: dir, fetchFn: fakeFetch([{ status: 401, body: '{"error":"bad key"}' }], []) });
		const unauthorized = await httpError.run({ kind: 'generate_image', prompt: 'p' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
		assert.equal(unauthorized.ok, false);
		assert.ok(unauthorized.text.includes('401'));
		assert.equal(unauthorized.costUsd, 0);
	} finally {
		delete process.env.MINIMAX_TEST_KEY;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('generate_image：非生成动作/缺凭据/空 prompt 拒绝；费用预估只对 generate_image', async () => {
	const provider = createMinimaxImageProvider({ apiKeyEnv: 'MINIMAX_TEST_KEY', fetchFn: fakeFetch([{ body: '{}' }], []) });
	const unsupported = await provider.run({ kind: 'transcribe' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
	assert.equal(unsupported.ok, false);
	delete process.env.MINIMAX_TEST_KEY;
	const noKey = await provider.run({ kind: 'generate_image', prompt: 'p' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
	assert.equal(noKey.ok, false);
	assert.ok(noKey.text.includes('凭据缺失'));
	process.env.MINIMAX_TEST_KEY = 'k';
	try {
		const noPrompt = await provider.run({ kind: 'generate_image', prompt: '  ' }, { signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
		assert.equal(noPrompt.ok, false);
		assert.ok(noPrompt.text.includes('prompt'));
	} finally {
		delete process.env.MINIMAX_TEST_KEY;
	}
	assert.equal(provider.estimatedCostUsd({ kind: 'generate_image' }), 0.03);
	assert.equal(provider.estimatedCostUsd({ kind: 'edit_image' }), 0.03);
	assert.equal(provider.estimatedCostUsd({ kind: 'analyze_image' }), 0);
});

test('edit_image：MiniMax /images/edits JSON data URI 协议与产物落盘、GIF 拒绝', async () => {
	const dir = tmpDir();
	const src = path.join(dir, 'portrait.jpg');
	const srcBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
	fs.writeFileSync(src, srcBytes);
	const log: Array<{ url: string; init?: RequestInit }> = [];
	process.env.MINIMAX_TEST_KEY = 'sk-mm-edit';
	try {
		const provider = createMinimaxImageProvider({
			apiKeyEnv: 'MINIMAX_TEST_KEY',
			artifactDir: dir,
			fetchFn: fakeFetch([{ body: JSON.stringify({ data: [{ b64_json: Buffer.from('edited-jpg').toString('base64'), size: '1440x1920' }], output_format: 'jpeg' }) }], log),
		});
		const outcome = await provider.run(
			{ kind: 'edit_image', prompt: '把背景换成蓝天白云，人物保持不变', inputPath: src, inputMime: 'image/jpeg' },
			{ signal: AbortSignal.timeout(5000), timeoutMs: 5000 },
		);
		assert.ok(outcome.ok, outcome.text);
		assert.equal(log.length, 1);
		assert.equal(log[0].url, 'https://api.minimax.cn/v1/images/edits');
		const body = JSON.parse(String(log[0].init?.body)) as { model: string; prompt: string; images: Array<{ image_url: string }>; area: string; response_format: string };
		assert.equal(body.model, MINIMAX_IMAGE_MODEL);
		assert.equal(body.area, '2K');
		assert.equal(body.response_format, 'b64_json');
		assert.equal(body.images[0].image_url, `data:image/jpeg;base64,${srcBytes.toString('base64')}`);
		assert.ok(path.basename(String(outcome.artifactPath)).startsWith('h3edit-'));
		assert.equal(fs.readFileSync(String(outcome.artifactPath), 'utf8'), 'edited-jpg');
		assert.ok(outcome.text.includes('已编辑'));

		const gifDenied = await provider.run(
			{ kind: 'edit_image', prompt: '换背景', inputPath: src, inputMime: 'image/gif' },
			{ signal: AbortSignal.timeout(5000), timeoutMs: 5000 },
		);
		assert.equal(gifDenied.ok, false);
		assert.ok(gifDenied.text.includes('JPEG、PNG 或 WebP'));
	} finally {
		delete process.env.MINIMAX_TEST_KEY;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
