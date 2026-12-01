import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { answerAttachmentQuestion, summarizeAttachment, type AttachmentAsk } from "../../src/channel/attachment-reading.ts";

const documentId = "a".repeat(64);

function fixture(texts: readonly string[], matches: number[] = [], warnings: readonly string[] = []) {
	const reads: number[] = [];
	const chunks = texts.map((_, i) => ({ location: `第 ${i + 1} 页` }));
	return {
		reads, chunks, warnings,
		async readChunk(index: number, signal?: AbortSignal) {
			signal?.throwIfAborted();
			reads.push(index);
			return { ...chunks[index], text: texts[index] };
		},
		async search(_question: string, limit: number, signal?: AbortSignal) {
			signal?.throwIfAborted();
			return matches.slice(0, limit);
		},
	};
}

async function job(t: TestContext) {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-reading-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return { dir, documentId, signal: new AbortController().signal };
}

function promptBytes(prompt: string, prefix?: string) {
	return Buffer.byteLength(prompt) + (prefix ? Buffer.byteLength(prefix) + 2 : 0);
}

test("question answering uses stable document evidence and orders lexical hits with their neighbors", async () => {
	const doc = fixture(["static introduction", "first neighbor", "LEXICAL ONE", "shared neighbor", "LEXICAL TWO", "last neighbor", "unselected"], [4, 2, 4, -1, 19]);
	const signal = new AbortController().signal;
	const calls: { prompt: string; prefix: string }[] = [];
	const ask: AttachmentAsk = async (prompt, options) => {
		assert.equal(options.signal, signal);
		assert.ok(options.stablePrefix);
		calls.push({ prompt, prefix: options.stablePrefix });
		return '"LEXICAL TWO" [片段 5]';
	};
	const answer = await answerAttachmentQuestion(doc, "Question one?", { ask, signal, documentId });
	await answerAttachmentQuestion(doc, "Question two?", { ask, signal, documentId });
	assert.equal(calls.length, 2);
	assert.equal(calls[0].prefix, calls[1].prefix);
	assert.match(calls[0].prefix, /static introduction/);
	assert.match(calls[0].prefix, new RegExp(documentId));
	assert.doesNotMatch(calls[0].prefix, /Question|unselected/);
	assert.match(calls[0].prefix, /first neighbor[\s\S]*LEXICAL ONE[\s\S]*shared neighbor[\s\S]*LEXICAL TWO[\s\S]*last neighbor/);
	assert.match(calls[0].prefix, /第 5 页/);
	assert.match(calls[0].prefix, /引用/);
	assert.match(calls[0].prompt, /Question one\?/);
	assert.doesNotMatch(calls[0].prompt, /Question two|unselected/);
	assert.match(answer, /"LEXICAL TWO" \[片段 5\]/);
	assert.match(answer, /6\/7/);
});

test("a change of question can select a different set of evidence", async () => {
	const doc = fixture(["intro", "only alpha", "separator a", "separator b", "only omega", "tail"]);
	doc.search = async (query) => query === "alpha?" ? [1] : [4];
	const calls: { prompt: string; prefix?: string }[] = [];
	const ask: AttachmentAsk = async (prompt, { stablePrefix }) => {
		calls.push({ prompt, prefix: stablePrefix });
		return "answer";
	};
	const opts = { ask, signal: new AbortController().signal, documentId };
	await answerAttachmentQuestion(doc, "alpha?", opts);
	await answerAttachmentQuestion(doc, "omega?", opts);
	assert.notEqual(calls[0].prefix, calls[1].prefix);
	assert.match(calls[0].prefix ?? "", /intro.*only alpha/s);
	assert.doesNotMatch(calls[0].prefix ?? "", /only omega/);
	assert.match(calls[1].prefix ?? "", /intro.*only omega/s);
	assert.doesNotMatch(calls[1].prefix ?? "", /only alpha/);
});

test("no lexical matches return an explicit coverage notice without a model call", async () => {
	const doc = fixture(["background"], [], ["图表未提取"]);
	const ask: AttachmentAsk = async () => assert.fail("no evidence should not call the model");
	const answer = await answerAttachmentQuestion(doc, "missing", { ask, signal: new AbortController().signal, documentId });
	assert.match(answer, /未找到.*匹配/);
	assert.match(answer, /0\/1/);
	assert.match(answer, /图表未提取/);
	assert.deepEqual(doc.reads, []);
});

test("question budget includes multibyte evidence, the stable prefix and the full question", async () => {
	const doc = fixture(["头部🛰️".repeat(300), "大段正文🛰️".repeat(1000), "邻段🛰️".repeat(100)], [1]);
	const maxInputTokens = 950;
	let asks = 0;
	const ask: AttachmentAsk = async (prompt, { stablePrefix }) => {
		asks++;
		assert.ok(promptBytes(prompt, stablePrefix) <= maxInputTokens);
		assert.doesNotMatch(`${prompt}${stablePrefix}`, /\uFFFD|[\uD800-\uDFFF]/u);
		assert.match(stablePrefix ?? "", /大段正文/);
		assert.match(prompt, /最后问句\?/);
		return "answer";
	};
	const opts = { ask, signal: new AbortController().signal, documentId, maxInputTokens };
	assert.match(await answerAttachmentQuestion(doc, "最后问句?", opts), /截取/);
	assert.match(await answerAttachmentQuestion(doc, "问题".repeat(1000), opts), /预算/);
	assert.equal(asks, 1);
});

test("a clipped lexical excerpt includes a match near the end of its source", async () => {
	const doc = fixture(["intro", `${"This is unrelated 🛰️ ".repeat(800)}\nNEEDLE is 42`], [1]);
	const maxInputTokens = 900;
	const answer = await answerAttachmentQuestion(doc, "How much is NEEDLE?", {
		ask: async (prompt, { stablePrefix }) => {
			assert.ok(promptBytes(prompt, stablePrefix) <= maxInputTokens);
			assert.match(stablePrefix ?? "", /NEEDLE is 42/);
			assert.doesNotMatch(`${stablePrefix}${prompt}`, /\uFFFD|[\uD800-\uDFFF]/u);
			return "42";
		},
		signal: new AbortController().signal, documentId, maxInputTokens,
	});
	assert.match(answer, /42/);
	assert.match(answer, /截取/);
});

test("question answering propagates cancellation from a model that rejects after the signal", async () => {
	const doc = fixture(["source"], [0]);
	const controller = new AbortController();
	const reason = new Error("cancel this question");
	await assert.rejects(answerAttachmentQuestion(doc, "source?", {
		ask: async () => {
			controller.abort(reason);
			throw new Error("provider error during cancellation");
		},
		signal: controller.signal, documentId,
	}), (error) => error === reason);
});

test("summary reduces a multi-level document including its last chunk within the byte limit", async (t) => {
	const opts = await job(t);
	const texts = Array.from({ length: 17 }, (_, i) => `DATA_${i.toString().padStart(2, "0")}`);
	const doc = fixture(texts, [], ["扫描页不可读"]);
	const maxInputTokens = 900;
	let active = 0;
	let reductions = 0;
	const ask: AttachmentAsk = async (prompt, { signal, stablePrefix }) => {
		assert.equal(signal, opts.signal);
		assert.equal(++active, 1);
		try {
			assert.ok(promptBytes(prompt, stablePrefix) <= maxInputTokens);
			const markers = prompt.match(/DATA_\d{2}/g) ?? [];
			if (markers.length > 1) reductions++;
			return markers.join(" ");
		} finally {
			active--;
		}
	};
	const result = await summarizeAttachment(doc, { ...opts, ask, maxInputTokens });
	assert.deepEqual(doc.reads, texts.map((_, i) => i));
	assert.ok(reductions >= 2);
	assert.match(result, /17\/17/);
	assert.match(result, /扫描页不可读/);
	assert.match(result, new RegExp(texts.join(" ")));
});

test("summary retries failed and malformed leaf summaries, reuses checkpoints, and isolates model changes", async (t) => {
	const opts = await job(t);
	const doc = fixture(["DATA_OK", "DATA_THROW", "DATA_EMPTY", "DATA_HUGE", "DATA_LAST"]);
	let retry = false;
	const ask: AttachmentAsk = async (prompt) => {
		if (!retry && prompt.includes("DATA_THROW")) throw new Error("provider rejected this chunk");
		if (!retry && prompt.includes("DATA_EMPTY")) return " \n ";
		if (!retry && prompt.includes("DATA_HUGE")) return "超".repeat(2400);
		return (prompt.match(/DATA_[A-Z]+/g) ?? []).join(" ");
	};
	const first = await summarizeAttachment(doc, { ...opts, ask, modelKey: "model-a" });
	assert.match(first, /2\/5/);
	assert.match(first, /第 2 页.*第 3 页.*第 4 页/s);
	assert.match(first, /DATA_LAST/);
	assert.deepEqual(doc.reads, [0, 1, 2, 3, 4]);
	const files = await readdir(opts.dir, { recursive: true });
	assert.equal(files.filter((name) => name.endsWith(".txt")).length, 2);
	assert.ok(files.every((name) => !name.endsWith(".tmp")));

	retry = true;
	doc.reads.length = 0;
	assert.match(await summarizeAttachment(doc, { ...opts, ask, modelKey: "model-a" }), /5\/5/);
	assert.deepEqual(doc.reads, [1, 2, 3]);
	doc.reads.length = 0;
	assert.match(await summarizeAttachment(doc, { ...opts, ask, modelKey: "model-b" }), /5\/5/);
	assert.deepEqual(doc.reads, [0, 1, 2, 3, 4]);
	doc.reads.length = 0;
	assert.match(await summarizeAttachment(doc, { ...opts, ask, modelKey: "model-b", documentId: "b".repeat(64) }), /5\/5/);
	assert.deepEqual(doc.reads, [0, 1, 2, 3, 4]);
});

test("checkpoints containing unusable data are retried in the original document job", async (t) => {
	const opts = await job(t);
	const doc = fixture(["source"]);
	let asks = 0;
	const ask: AttachmentAsk = async () => `summary ${++asks}`;
	assert.match(await summarizeAttachment(doc, { ...opts, ask }), /summary 1/);
	const [checkpoint] = (await readdir(opts.dir, { recursive: true })).filter((name) => name.endsWith(".txt"));
	assert.ok(checkpoint);
	await writeFile(path.join(opts.dir, checkpoint), Buffer.alloc(16_000, 0xff));
	assert.match(await summarizeAttachment(doc, { ...opts, ask }), /summary 2/);
	await writeFile(path.join(opts.dir, checkpoint), Buffer.from([0xff, 0x63]));
	assert.match(await summarizeAttachment(doc, { ...opts, ask }), /summary 3/);
	assert.deepEqual(doc.reads, [0, 0, 0]);
});

test("a failed reduction leaves visible coverage details and returns excerpts from both branches", async (t) => {
	const opts = await job(t);
	const doc = fixture(["DATA_FIRST", "DATA_LAST"]);
	let retry = false;
	const ask: AttachmentAsk = async (prompt) => {
		const markers = prompt.match(/DATA_[A-Z]+/g) ?? [];
		if (markers.length > 1 && !retry) return "太长".repeat(2000);
		return markers.join(" ");
	};
	const result = await summarizeAttachment(doc, { ...opts, ask });
	assert.match(result, /2\/2/);
	assert.match(result, /归并失败.*1.*2/s);
	assert.match(result, /DATA_FIRST[\s\S]*DATA_LAST/);
	retry = true;
	doc.reads.length = 0;
	const full = await summarizeAttachment(doc, { ...opts, ask });
	assert.doesNotMatch(full, /归并失败/);
	assert.match(full, /DATA_FIRST DATA_LAST/);
	assert.deepEqual(doc.reads, []);
});

test("an oversized chunk is extracted in bounded UTF-8 sections through its final text", async (t) => {
	const opts = await job(t);
	const doc = fixture([`DATA_FIRST ${"正文🛰️".repeat(380)} DATA_LAST`]);
	const maxInputTokens = 850;
	let calls = 0;
	const ask: AttachmentAsk = async (prompt, { stablePrefix }) => {
		calls++;
		assert.ok(promptBytes(prompt, stablePrefix) <= maxInputTokens);
		assert.doesNotMatch(prompt, /\uFFFD|[\uD800-\uDFFF]/u);
		return (prompt.match(/DATA_[A-Z]+/g) ?? []).join(" ") || "中部";
	};
	const result = await summarizeAttachment(doc, { ...opts, ask, maxInputTokens });
	assert.ok(calls >= 4);
	assert.deepEqual(doc.reads, [0]);
	assert.match(result, /DATA_FIRST[\s\S]*DATA_LAST/);
	assert.match(result, /1\/1/);
});

test("cancellation propagates and the next summary skips only completed chunks", async (t) => {
	const opts = await job(t);
	const controller = new AbortController();
	const doc = fixture(["DATA_FIRST", "DATA_STOP", "DATA_LAST"]);
	const reason = new Error("stop this job");
	await assert.rejects(summarizeAttachment(doc, {
		...opts, signal: controller.signal,
		ask: async (prompt) => {
			if (prompt.includes("DATA_STOP")) controller.abort(reason);
			return (prompt.match(/DATA_[A-Z]+/g) ?? []).join(" ");
		},
	}), (error) => error === reason);
	assert.deepEqual(doc.reads, [0, 1]);
	doc.reads.length = 0;
	const result = await summarizeAttachment(doc, { ...opts, ask: async (prompt) => (prompt.match(/DATA_[A-Z]+/g) ?? []).join(" ") });
	assert.match(result, /3\/3/);
	assert.deepEqual(doc.reads, [1, 2]);
});

test("large partial summaries bound failure and warning details while counting every omitted chunk", async (t) => {
	const opts = await job(t);
	const texts = Array.from({ length: 120 }, (_, index) => index === 119 ? "LAST" : "UNAVAILABLE");
	const warnings = Array.from({ length: 16 }, (_, index) => `warning ${index + 1}`);
	const doc = fixture(texts, [], warnings);
	const ask: AttachmentAsk = async (prompt) => prompt.includes("LAST") ? "last section" : "";
	const result = await summarizeAttachment(doc, { ...opts, ask });
	assert.equal(doc.reads.length, texts.length);
	assert.match(result, /1\/120/);
	assert.match(result, /第 8 页/);
	assert.match(result, /另有 111 项/);
	assert.match(result, /warning 8/);
	assert.match(result, /另有 8 项/);
	assert.match(result, /last section/);
});

test("an AbortError from the model is propagated during reduction", async (t) => {
	const opts = await job(t);
	const doc = fixture(["DATA_FIRST", "DATA_LAST"]);
	const abort = new DOMException("aborted", "AbortError");
	await assert.rejects(summarizeAttachment(doc, {
		...opts,
		ask: async (prompt) => {
			const markers = prompt.match(/DATA_[A-Z]+/g) ?? [];
			if (markers.length > 1) throw abort;
			return markers.join(" ");
		},
	}), (error) => error === abort);
});
