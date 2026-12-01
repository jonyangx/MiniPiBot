import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { decryptFile } from "@wecom/aibot-node-sdk";
import * as fetchUrl from "../../tools/fetch-url.ts";

const url = "https://download.example/file";
const resolveHost: fetchUrl.HostResolver = async () => [{ address: "8.8.8.8" }];
const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
const aesKey = key.toString("base64");

function encryptPadded(padded: Buffer): Buffer {
	const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
	cipher.setAutoPadding(false);
	return Buffer.concat([cipher.update(padded), cipher.final()]);
}

function encrypt(plain: Buffer): Buffer {
	const padding = 32 - (plain.length % 32);
	return encryptPadded(Buffer.concat([plain, Buffer.alloc(padding, padding)]));
}

function streamChunks(data: Buffer, sizes: number[]): ReadableStream<Uint8Array> {
	let offset = 0;
	let chunk = 0;
	return new ReadableStream({
		pull(controller) {
			if (offset === data.length) return controller.close();
			const next = Math.min(data.length, offset + sizes[chunk++ % sizes.length]);
			controller.enqueue(data.subarray(offset, next));
			offset = next;
		},
	});
}

async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "minipibot-download-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return { dir, destination: join(dir, "download") };
}

function download(destination: string, fetchImpl: typeof fetch, overrides: Partial<fetchUrl.FetchUrlOptions & { maxBytes: number; aesKey: string }> = {}, signal = new AbortController().signal) {
	assert.equal(typeof fetchUrl.downloadAttachmentToFile, "function", "streaming attachment API is missing");
	return fetchUrl.downloadAttachmentToFile(url, destination, { fetchImpl, resolveHost, maxBytes: 1_024, ...overrides }, signal);
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

test("streams plaintext to an exclusive file with its digest and disposition", async (t) => {
	const { destination } = await fixture(t);
	const data = Buffer.from("plain attachment\0bytes\u{1f319}");
	const disposition = 'attachment; filename="a.bin"';
	const result = await download(destination, async () => new Response(streamChunks(data, [1, 5, 2]), {
		headers: { "content-disposition": disposition, "content-length": String(data.length), "content-encoding": "identity" },
	}), { maxBytes: data.length });
	assert.deepEqual(result, { bytes: data.length, disposition, sha256: sha256(data) });
	assert.deepEqual(await readFile(destination), data);
	if (process.platform !== "win32") assert.equal((await stat(destination)).mode & 0o777, 0o600);
});

test("keeps the buffered attachment API for small callers", async () => {
	const data = Buffer.from("legacy response");
	const disposition = 'attachment; filename="old.txt"';
	const options = { resolveHost, fetchImpl: async () => new Response(streamChunks(data, [2, 4]), {
		headers: { "content-disposition": disposition },
	}) };
	assert.deepEqual(await fetchUrl.downloadPublicAttachment(url, data.length, options, new AbortController().signal), {
		buffer: data, disposition,
	});
	await assert.rejects(fetchUrl.downloadPublicAttachment(url, data.length - 1, options, new AbortController().signal), /超过/);
});

test("an existing destination survives a rejected exclusive open", async (t) => {
	const { destination } = await fixture(t);
	await writeFile(destination, "existing");
	await assert.rejects(async () => download(destination, async () => new Response("replacement")), { code: "EEXIST" });
	assert.equal(await readFile(destination, "utf8"), "existing");
});

test("validates HTTPS and public DNS on every redirect before connecting", async (t) => {
	const { dir, destination } = await fixture(t);
	const calls: string[] = [];
	const fetchImpl: typeof fetch = async (target, init) => {
		assert.equal(init?.redirect, "manual");
		calls.push(String(target));
		return Response.redirect(calls.length === 1 ? "https://next.example/file" : "http://next.example/file");
	};
	const lookups: string[] = [];
	const resolver: fetchUrl.HostResolver = async (host) => {
		lookups.push(host);
		return resolveHost(host);
	};
	await assert.rejects(async () => download(destination, fetchImpl, { resolveHost: resolver }), /HTTPS/);
	assert.deepEqual(calls, [url, "https://next.example/file"]);
	assert.deepEqual(lookups, ["download.example", "next.example", "next.example"]);

	await assert.rejects(async () => download(destination, async () => Response.redirect("https://private.example/file"), {
		resolveHost: async (host) => host === "private.example" ? [{ address: "127.0.0.1" }] : resolveHost(host),
	}), /内网/);
	assert.deepEqual(await readdir(dir), []);
});

test("rejects unsupported encoding and oversized declared bodies", async (t) => {
	const { dir, destination } = await fixture(t);
	await assert.rejects(async () => download(destination, async () => new Response("text", { headers: { "content-encoding": "gzip" } })), /编码/);
	for (const [extra, keyOverride] of [[1, {}], [33, { aesKey }]] as const) {
		await assert.rejects(async () => download(destination, async () => new Response("text", {
			headers: { "content-length": String(1_024 + extra) },
		}), keyOverride), /超过/);
	}
	assert.deepEqual(await readdir(dir), []);
});

test("matches official WeCom decryption across awkward chunks and the full padding range", async (t) => {
	const { dir } = await fixture(t);
	for (let length = 0; length <= 32; length++) {
		const data = Buffer.alloc(length, length);
		const encrypted = encrypt(data);
		const expected = decryptFile(encrypted, aesKey);
		assert.deepEqual(expected, data);
		const destination = join(dir, `encrypted-${length}`);
		const result = await download(destination, async () => new Response(streamChunks(encrypted, [3, 1, 15, 33, 2, 7]), {
			headers: { "content-length": String(encrypted.length) },
		}), { maxBytes: length, aesKey });
		assert.deepEqual(result, { bytes: expected.length, disposition: null, sha256: sha256(expected) });
		assert.deepEqual(await readFile(destination), expected);
	}
});

test("discards incomplete or corrupted WeCom downloads", async (t) => {
	const { dir, destination } = await fixture(t);
	const invalidValue = Buffer.alloc(64, 33);
	const invalidTail = Buffer.alloc(64, 32);
	invalidTail[32] = 31;
	const encrypted = encrypt(Buffer.alloc(50, 7));
	for (const invalid of [encryptPadded(invalidValue), encryptPadded(invalidTail), encrypted.subarray(0, -1), Buffer.alloc(0)]) {
		assert.throws(() => decryptFile(invalid, aesKey));
		await assert.rejects(async () => download(destination, async () => new Response(streamChunks(invalid, [17, 16, 3])), { aesKey }), /解密|填充/);
		assert.deepEqual(await readdir(dir), []);
	}
	await assert.rejects(async () => download(destination, async () => assert.fail("must reject an invalid key before fetching"), {
		aesKey: "invalid",
	}), /密钥/);
});

test("removes partial files when actual plaintext or ciphertext exceeds its limit", async (t) => {
	const { dir, destination } = await fixture(t);
	for (const [data, options] of [
		[Buffer.alloc(250), { maxBytes: 200 }],
		[encrypt(Buffer.alloc(250)), { maxBytes: 200, aesKey }],
		[encrypt(Buffer.alloc(201)), { maxBytes: 200, aesKey }],
	] as const) {
		await assert.rejects(async () => download(destination, async () => new Response(streamChunks(data, [52, 17])), options), /超过/);
		assert.deepEqual(await readdir(dir), []);
	}
});

test("honors caller abort during fallback DNS resolution", async (t) => {
	const { dir, destination } = await fixture(t);
	const controller = new AbortController();
	const cause = new Error("cancelled during DNS");
	const fallbackResolveHost: fetchUrl.HostResolver = () => {
		queueMicrotask(() => controller.abort(cause));
		return new Promise(() => {});
	};
	await assert.rejects(download(destination, async () => assert.fail("must not connect"), {
		resolveHost: async () => [{ address: "198.18.0.1" }], fallbackResolveHost,
	}, controller.signal), cause);
	assert.deepEqual(await readdir(dir), []);
});

test("caller abort and download deadline cancel a stalled body and remove the partial file", async (t) => {
	const { dir, destination } = await fixture(t);
	for (const timeoutMs of [5000, 500]) {
		const controller = new AbortController();
		const cause = new Error("cancelled by caller");
		let cancelled = false;
		const body = new ReadableStream({
			start(stream) { stream.enqueue(Buffer.from("partial")); },
			cancel() { cancelled = true; },
		});
		const abort = async () => {
			for (let i = 0; i < 100; i++) {
				const file = await stat(destination).catch(() => undefined);
				if (file?.size === 7) break;
				await delay(5);
			}
			assert.equal((await stat(destination)).size, 7);
			if (timeoutMs === 5000) controller.abort(cause);
		};
		const rejection = timeoutMs === 5000 ? cause : { name: "TimeoutError" };
		await Promise.all([
			assert.rejects(async () => download(destination, async () => new Response(body), { timeoutMs }, controller.signal), rejection),
			abort(),
		]);
		assert.equal(cancelled, true);
		assert.deepEqual(await readdir(dir), []);
	}
});

test("streams a 20 MiB HTTPS file and a 100 MiB WeCom file under backpressure", async (t) => {
	const { dir } = await fixture(t);
	const chunk = Buffer.alloc(64 * 1024, 17);
	for (const [sizeMiB, encrypted] of [[20, false], [100, true]] as const) {
		const total = sizeMiB * 1024 * 1024;
		const chunkCount = total / chunk.length;
		const digest = createHash("sha256");
		for (let index = 0; index < chunkCount; index++) digest.update(chunk);
		const expected = { bytes: total, disposition: null, sha256: digest.digest("hex") };
		const destination = join(dir, encrypted ? "encrypted" : "plaintext");
		const cipher = encrypted ? createCipheriv("aes-256-cbc", key, key.subarray(0, 16)).setAutoPadding(false) : undefined;
		let count = 0;
		const body = new ReadableStream({
			async pull(controller) {
				if (count === chunkCount) {
					if (cipher) controller.enqueue(Buffer.concat([cipher.update(Buffer.alloc(32, 32)), cipher.final()]));
					controller.close();
					return;
				}
				if (count > 4 && count % 16 === 0) {
					const output = await stat(destination);
					assert.ok(output.size >= (count - 3) * chunk.length, "transport pulled ahead of disk writes");
				}
				count++;
				controller.enqueue(cipher ? cipher.update(chunk) : chunk);
			},
		});
		const result = await download(destination, async () => new Response(body), { maxBytes: total, aesKey: encrypted ? aesKey : undefined });
		assert.deepEqual(result, expected);
		assert.equal((await stat(destination)).size, total);
	}
});
