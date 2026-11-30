import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareAttachmentDocument } from "../src/channel/attachment-document.ts";
import { downloadAttachmentToFile } from "../tools/fetch-url.ts";

const MIB = 1024 * 1024;
const SIZES = [20, 100];
const LAST_LINE = "TAIL_MARKER 188";

async function runSample(sizeMiB) {
	const bytes = sizeMiB * MIB;
	const dir = await mkdtemp(path.join(tmpdir(), "minipibot-attachment-benchmark-"));
	const file = path.join(dir, "payload.txt");
	const key = Buffer.alloc(32, 7);
	const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16)).setAutoPadding(false);
	const hash = createHash("sha256");
	const chunk = Buffer.alloc(64 * 1024, "a");
	const last = `\n${LAST_LINE}\n`;
	let sent = 0;
	const start = performance.now();
	try {
		const body = new ReadableStream({
			pull(controller) {
				if (sent === bytes) {
					controller.enqueue(cipher.update(Buffer.alloc(32, 32)));
					controller.enqueue(cipher.final());
					controller.close();
					return;
				}
				if (sent + chunk.length === bytes) chunk.write(last, chunk.length - last.length);
				hash.update(chunk);
				controller.enqueue(cipher.update(chunk));
				sent += chunk.length;
			},
		});
		const signal = AbortSignal.timeout(120_000);
		const result = await downloadAttachmentToFile("https://example.com/sample.txt", file, {
			maxBytes: bytes,
			aesKey: key.toString("base64"),
			timeoutMs: 120_000,
			resolveHost: async () => [{ address: "93.184.216.34" }],
			fetchImpl: async () => new Response(body, { headers: { "content-length": String(bytes + 32) } }),
		}, signal);
		assert.equal(result.bytes, bytes);
		assert.equal(result.sha256, hash.digest("hex"));
		assert.equal((await stat(file)).size, bytes);
		const downloadPeakKiB = process.resourceUsage().maxRSS;
		const downloadMs = Math.round(performance.now() - start);
		const document = await prepareAttachmentDocument({ file, dir, name: "sample.txt", signal });
		const lastChunk = document.chunks.length - 1;
		assert.ok((await document.readChunk(lastChunk, signal)).text.includes(LAST_LINE));
		assert.deepEqual(await document.search("TAIL_MARKER", 1, signal), [lastChunk]);
		console.log(JSON.stringify({
			platform: `${process.platform}/${process.arch}`, node: process.version, sizeMiB,
			downloadPeakMiB: Math.round(downloadPeakKiB / 1024),
			peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
			downloadMs, totalMs: Math.round(performance.now() - start),
			chunks: document.chunks.length, tailFound: true,
		}));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const size = Number(process.argv[2]);
if (process.argv.length > 2) {
	assert.ok(SIZES.includes(size), "样本大小必须为 20 或 100 MiB");
	await runSample(size);
} else {
	// Peak RSS is a process lifetime metric. Measure each size in a fresh process.
	for (const sizeMiB of SIZES) {
		const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), String(sizeMiB)], { stdio: "inherit" });
		if (child.error) throw child.error;
		if (child.status !== 0) process.exit(child.status ?? 1);
	}
}
