import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { hasUnixShell, skipUnless } from "../helpers.ts";
import { prepareAttachmentDocument, supportsAttachmentIndex } from "../../src/channel/attachment-document.ts";

async function fixture(t: TestContext, name: string, contents?: string | Buffer) {
	const dir = await mkdtemp(path.join(tmpdir(), "mpb-attachment-index-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, name);
	if (contents !== undefined) await writeFile(file, contents);
	return { file, name, dir, signal: new AbortController().signal };
}

test("attachment index supports Markdown, TXT and PDF case insensitively", () => {
	for (const name of ["notes.md", "notes.Markdown", "notes.TXT", "report.PDF"]) assert.equal(supportsAttachmentIndex(name), true, name);
	for (const name of ["notes", "notes.docx", "notes.txt.zip"]) assert.equal(supportsAttachmentIndex(name), false, name);
});

test("Markdown locations preserve chapter, source lines and the unterminated last block", async (t) => {
	const input = await fixture(t, "notes.md", "\ufeff# 架构\r\n\r\n系统说明\r\n\r\n## 报告\r\n\r\n最后一行 final");
	const document = await prepareAttachmentDocument({ ...input, chunkChars: 32 });
	const chunks = await Promise.all(document.chunks.map((_, index) => document.readChunk(index)));
	assert.match(chunks[0].location, /架构.*第 1/);
	assert.match(chunks.at(-1)!.location, /报告.*第 [567]/);
	assert.match(chunks.at(-1)!.text, /最后一行 final$/);
	assert.equal(chunks.map(({ text }) => text).join(""), "# 架构\n\n系统说明\n\n## 报告\n\n最后一行 final");
	await assert.rejects(document.readChunk(document.chunks.length), RangeError);
});

test("a short Markdown preamble keeps the chapter name when it shares a chunk with a heading", async (t) => {
	const input = await fixture(t, "notes.md", "Preface\n\n# Chapter One\n\nBody\n");
	const document = await prepareAttachmentDocument(input);
	assert.match(document.chunks[0].location, /Chapter One.*第 1–5 行/);
});

test("a 100 MiB text line stays bounded across UTF-8 reads and retains its tail", async (t) => {
	const input = await fixture(t, "long.txt");
	const handle = await open(input.file, "w");
	try {
		const megabyte = Buffer.alloc(1024 * 1024, "x");
		for (let i = 0; i < 100; i++) await handle.writeFile(megabyte);
		// The first Han character starts one byte before a file-stream buffer boundary.
		const tail = Buffer.from("界𠮷end");
		await handle.write(tail, 0, tail.length, 100 * megabyte.length - 1);
	} finally { await handle.close(); }
	const document = await prepareAttachmentDocument(input);
	assert.ok(document.chunks.length > 1);
	const first = await document.readChunk(0);
	const last = await document.readChunk(document.chunks.length - 1);
	assert.match(first.location, /第 1 行/);
	assert.match(last.location, /第 1 行/);
	assert.ok(first.text.length < 64 * 1024);
	assert.ok(last.text.length < 64 * 1024);
	assert.match(last.text, /界𠮷end$/);
	assert.doesNotMatch(last.text, /\uFFFD/);
	assert.deepEqual(await document.search("end", 1), [document.chunks.length - 1]);
});

test("Markdown detects UTF-16 BOMs and retrieves their original text", async (t) => {
	for (const endian of ["LE", "BE"]) {
		const input = await fixture(t, `encoded-${endian}.md`);
		const text = Buffer.from("\ufeff# 最后一章\nTAIL 编号 123", "utf16le");
		await writeFile(input.file, endian === "BE" ? text.swap16() : text);
		const document = await prepareAttachmentDocument(input);
		assert.deepEqual(await document.search("TAIL", 1), [0]);
		assert.match((await document.readChunk(0)).text, /# 最后一章\nTAIL 编号 123/);
	}
});

test("search ranks Chinese bigram and exact alphanumeric hits and returns no unrelated chunks", async (t) => {
	const input = await fixture(t, "report.txt", "DeploymentX 备份计划\nDeployment 状态\nDeployment 备份计划 完成\n结尾");
	const document = await prepareAttachmentDocument({ ...input, chunkChars: 42 });
	const ranks = await document.search("Deployment 备份计划", 2);
	assert.equal(ranks.length, 2);
	assert.match((await document.readChunk(ranks[0])).text, /Deployment 备份计划/);
	assert.match((await document.readChunk(ranks[1])).text, /DeploymentX 备份计划/);
	const exact = await document.search("deployment", 3);
	assert.ok(exact.length >= 1);
	for (const index of exact) assert.match((await document.readChunk(index)).text, /\bDeployment\b/);
	assert.deepEqual(await document.search("unrelated", 5), []);
	assert.deepEqual(await document.search("备份", 0), []);
});

test("search ignores artificial token ends created by splitting an oversized line", async (t) => {
	const input = await fixture(t, "report.txt", "........TAILneedle\nneedle TAIL\n");
	const document = await prepareAttachmentDocument({ ...input, chunkChars: 12 });
	assert.deepEqual(await document.search("tail", 4), [2]);
	assert.deepEqual(await document.search("needle", 4), [2]);
});

test("a completed index can be reopened and a changed source creates a fresh artifact", async (t) => {
	const input = await fixture(t, "notes.txt", "original content");
	const [original, simultaneous] = await Promise.all([prepareAttachmentDocument(input), prepareAttachmentDocument(input)]);
	const cachedFiles = await readdir(input.dir);
	assert.equal(cachedFiles.length, 2);
	assert.equal((await simultaneous.readChunk(0)).text, "original content");
	const reopen = await prepareAttachmentDocument(input);
	assert.deepEqual(reopen.chunks, original.chunks);
	assert.deepEqual(await readdir(input.dir), cachedFiles);
	await writeFile(input.file, "changed contents");
	const updated = await prepareAttachmentDocument(input);
	assert.equal((await updated.readChunk(0)).text, "changed contents");
	assert.equal((await original.readChunk(0)).text, "original content");
});

test("aborted reads, search and preparation reject without publishing a partial index", async (t) => {
	const input = await fixture(t, "notes.txt", "report text");
	const aborted = AbortSignal.abort();
	await assert.rejects(prepareAttachmentDocument({ ...input, signal: aborted }), { name: "AbortError" });
	assert.deepEqual(await readdir(input.dir), [input.name]);
	const document = await prepareAttachmentDocument(input);
	await assert.rejects(document.readChunk(0, aborted), { name: "AbortError" });
	await assert.rejects(document.search("report", 1, aborted), { name: "AbortError" });
});

test("aborting a running PDF extractor waits for it to exit and removes its scratch index", { ...skipUnless(hasUnixShell, "依赖 POSIX 可执行位与 shell 脚本") }, async (t) => {
	const input = await fixture(t, "report.pdf", "PDF extractor fixture");
	const binary = path.join(input.dir, "pdftotext");
	const marker = path.join(input.dir, "started");
	await writeFile(binary, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
	await chmod(binary, 0o700);
	const oldPath = process.env.PATH;
	process.env.PATH = input.dir;
	const controller = new AbortController();
	try {
		const indexed = prepareAttachmentDocument({ ...input, signal: controller.signal });
		const rejected = assert.rejects(indexed, { name: "AbortError" });
		let pidText = "";
		try {
			for (let attempt = 0; attempt < 200; attempt++) {
				pidText = (await readFile(marker, "utf8").catch(() => "")).trim();
				if (/^\d+$/.test(pidText)) break;
				await delay(10);
			}
			assert.match(pidText, /^\d+$/, "pdftotext 假进程应写入有效 PID");
		} finally {
			controller.abort();
			await rejected;
		}
		const pid = Number(pidText);
		assert.ok(Number.isInteger(pid) && pid > 0);
		// 满载下 SIGKILL 到进程消失（含父进程收尸）有短暂延迟——轮询直至 ESRCH（验证的语义是
		// 「中止后抽取器一定会退出」，不是「kill 探测立即失败」）。
		let exited = false;
		for (let attempt = 0; attempt < 100 && !exited; attempt++) {
			try { process.kill(pid, 0); await delay(50); }
			catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); exited = true; }
		}
		assert.ok(exited, "中止后 PDF 抽取器进程应退出（ESRCH）");
		assert.deepEqual((await readdir(input.dir)).sort(), ["pdftotext", "report.pdf", "started"]);
	} finally {
		if (oldPath === undefined) delete process.env.PATH;
		else process.env.PATH = oldPath;
	}
});

function pdf(pages: readonly string[]): Buffer {
	const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
	const pageReferences: string[] = [];
	for (const text of pages) {
		const page = objects.length + 1;
		const content = text ? `BT /F1 12 Tf 24 200 Td (${text}) Tj ET\n` : "";
		pageReferences.push(`${page} 0 R`);
		objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page + 1} 0 R >>`);
		objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`);
	}
	objects[1] = `<< /Type /Pages /Kids [${pageReferences.join(" ")}] /Count ${pages.length} >>`;
	let body = "%PDF-1.4\n";
	const offsets = ["0000000000 65535 f \n"];
	for (const [index, object] of objects.entries()) {
		offsets.push(`${String(Buffer.byteLength(body)).padStart(10, "0")} 00000 n \n`);
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
	}
	return Buffer.from(`${body}xref\n0 ${offsets.length}\n${offsets.join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${Buffer.byteLength(body)}\n%%EOF\n`);
}

const hasPoppler = spawnSync("pdftotext", ["-v"], { stdio: "ignore", windowsHide: true }).status === 0;

test("real PDF extraction retains the original page numbers and warns about blank pages", { skip: !hasPoppler && "pdftotext unavailable" }, async (t) => {
	const input = await fixture(t, "report.pdf", pdf(["First chapter", "", "Final appendix", ""]));
	const document = await prepareAttachmentDocument(input);
	assert.equal(document.chunks.length, 2);
	assert.match((await document.readChunk(0)).location, /第 1 页/);
	assert.match((await document.readChunk(1)).location, /第 3 页/);
	assert.deepEqual(await document.search("appendix", 1), [1]);
	assert.match(document.warnings?.join("\n") ?? "", /2.*4/s);
	assert.deepEqual((await prepareAttachmentDocument(input)).warnings, document.warnings);
});

test("each PDF chunk stays on its source page and warnings sample long runs of blank pages", { skip: !hasPoppler && "pdftotext unavailable" }, async (t) => {
	const input = await fixture(t, "report.pdf", pdf(["First page split across chunks", ...Array<string>(30).fill(""), "Last page split across chunks"]));
	const document = await prepareAttachmentDocument({ ...input, chunkChars: 8 });
	const locations = document.chunks.map(({ location }) => location);
	assert.ok(locations.filter((location) => /^第 1 页/.test(location)).length > 1);
	assert.ok(locations.filter((location) => /^第 32 页/.test(location)).length > 1);
	assert.ok(locations.every((location) => /^第 (1|32) 页/.test(location)));
	assert.match(document.warnings?.[0] ?? "", /30 页.*另有 18 页/);
	assert.ok(document.warnings![0].length < 160);
});

test("real PDF extraction rejects a document with no extractable text", { skip: !hasPoppler && "pdftotext unavailable" }, async (t) => {
	const input = await fixture(t, "scanned.pdf", pdf(["", ""]));
	await assert.rejects(prepareAttachmentDocument(input), /文本层/);
	assert.deepEqual(await readdir(input.dir), [input.name]);
});

function openInNewProcess(input: { file: string; name: string; dir: string }) {
	return spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		const {prepareAttachmentDocument} = await import('./src/channel/attachment-document.ts');
		const options = JSON.parse(process.argv[1]);
		const document = await prepareAttachmentDocument({...options, signal: new AbortController().signal});
		console.log((await document.readChunk(0)).text);
	`, JSON.stringify(input)], { cwd: new URL("../../", import.meta.url), encoding: "utf8", env: { ...process.env, PATH: input.dir } });
}

test("indexed PDF reports its dependency when pdftotext is missing", async (t) => {
	const input = await fixture(t, "report.pdf", pdf(["First chapter"]));
	const proc = openInNewProcess(input);
	assert.equal(proc.status, 1);
	assert.match(proc.stderr, /pdftotext.*[Pp]oppler/);
});

test("a new process opens a complete PDF index without running the extractor again", { skip: !hasPoppler && "pdftotext unavailable" }, async (t) => {
	const input = await fixture(t, "report.pdf", pdf(["First chapter"]));
	await prepareAttachmentDocument(input);
	const proc = openInNewProcess(input);
	assert.equal(proc.status, 0, proc.stderr);
	assert.match(proc.stdout, /First chapter/);
});
