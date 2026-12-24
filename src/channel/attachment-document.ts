import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, type BigIntStats } from "node:fs";
import { mkdtemp, open, readFile, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { externalToolInstallHint, spawnSpec } from "../infra/platform.ts";

export interface PrepareAttachmentDocumentOptions {
	file: string;
	name: string;
	dir: string;
	signal: AbortSignal;
	/** ASCII-equivalent size budget. Non-ASCII UTF-16 units cost three. */
	chunkChars?: number;
}

export interface AttachmentChunkRef {
	location: string;
}

export interface AttachmentChunk extends AttachmentChunkRef {
	text: string;
}

export interface AttachmentDocument {
	chunks: readonly AttachmentChunkRef[];
	readChunk(index: number, signal?: AbortSignal): Promise<AttachmentChunk>;
	search(query: string, limit: number, signal?: AbortSignal): Promise<number[]>;
	warnings?: readonly string[];
}

type DocumentKind = "markdown" | "text" | "pdf";
type LineEnding = "line" | "page" | "buffer" | "eof";
type StoredChunk = AttachmentChunkRef & { offset: number; bytes: number; continuesWord: boolean };
type PendingChunk = AttachmentChunk & { continuesWord: boolean };
type Manifest = { chunks: StoredChunk[]; warnings: string[] };

const INDEX_VERSION = 2;
const DEFAULT_CHUNK_CHARS = 12_000;
const MAX_CHUNK_CHARS = 64 * 1024;
const READ_BYTES = 64 * 1024;
const LINE_FRAGMENT_CHARS = 16 * 1024;
const MAX_CHUNKS = 100_000;
const MAX_INDEX_BYTES = 128 * 1024 * 1024;
const PDFTOTEXT_TIMEOUT_MS = 60_000;
const MAX_QUERY_CHARS = 1024;
const MAX_WARNING_PAGES = 12;
const ASCII = /^[\x00-\x7f]*$/;

function documentKind(name: string): DocumentKind | undefined {
	switch (path.extname(name).toLowerCase()) {
		case ".md": case ".markdown": return "markdown";
		case ".txt": return "text";
		case ".pdf": return "pdf";
	}
}

export function supportsAttachmentIndex(name: string): boolean {
	return documentKind(name) !== undefined;
}

/** Keep ASCII runs economical and give non-ASCII text a more conservative budget. */
function textPrefix(text: string, budget: number): { length: number; cost: number } {
	if (ASCII.test(text)) {
		const length = Math.min(text.length, budget);
		return { length, cost: length };
	}
	let length = 0;
	let cost = 0;
	for (const char of text) {
		const units = char.length === 1 && char.charCodeAt(0) <= 0x7f ? 1 : 3 * char.length;
		if (cost + units > budget) break;
		length += char.length;
		cost += units;
	}
	return { length, cost };
}

class Chunker {
	private readonly kind: DocumentKind;
	private readonly budget: number;
	private pendingLine = "";
	private lineContinued = false;
	private skipLf = false;
	private first = true;
	private line = 1;
	private page = 1;
	private pageHasInput = false;
	private pageHasText = false;
	private blankPages = 0;
	private readonly blankPageSample: number[] = [];
	private heading = "";
	private fence?: string;
	private text = "";
	private textCost = 0;
	private startLine = 1;
	private endLine = 0;
	private part = 1;
	private locationHeading = "";

	constructor(kind: DocumentKind, budget: number) {
		this.kind = kind;
		this.budget = budget;
	}

	*push(text: string): Generator<PendingChunk> {
		if (this.first) {
			this.first = false;
			if (text.startsWith("\ufeff")) text = text.slice(1);
		}
		if (this.skipLf && text.startsWith("\n")) text = text.slice(1);
		this.skipLf = text.endsWith("\r");
		const breaks = this.kind === "pdf" ? /\r\n|[\r\n\f]/g : /\r\n|[\r\n]/g;
		let offset = 0;
		for (const match of text.matchAll(breaks)) {
			const end = match[0] === "\f" ? "page" : "line";
			yield* this.consumeLine(text.slice(offset, match.index), end);
			if (end === "page") yield* this.finishPage();
			offset = match.index + match[0].length;
		}
		yield* this.consumeLine(text.slice(offset), "buffer");
	}

	*finish(): Generator<PendingChunk> {
		yield* this.consumeLine("", "eof");
		if (this.kind === "pdf" && this.pageHasInput) yield* this.finishPage();
		if (this.text) yield this.flush();
	}

	warnings(): string[] {
		if (!this.blankPages) return [];
		const pages = this.blankPageSample.join("、");
		const remainder = this.blankPages - this.blankPageSample.length;
		return [`PDF 有 ${this.blankPages} 页未提取到文本（第 ${pages} 页${remainder ? `，另有 ${remainder} 页` : ""}），可能是扫描页或空白页。`];
	}

	private *consumeLine(text: string, end: LineEnding): Generator<PendingChunk> {
		let offset = 0;
		while (this.pendingLine.length + text.length - offset > LINE_FRAGMENT_CHARS) {
			let split = offset + LINE_FRAGMENT_CHARS - this.pendingLine.length;
			const next = text.charCodeAt(split);
			if (split > offset && next >= 0xdc00 && next <= 0xdfff) split--;
			yield* this.append(this.pendingLine + text.slice(offset, split));
			this.pendingLine = "";
			this.lineContinued = true;
			offset = split;
		}
		this.pendingLine += text.slice(offset);
		if (end === "buffer") return;
		const line = this.pendingLine + (end === "line" ? "\n" : "");
		if (line) yield* this.append(line);
		this.pendingLine = "";
		this.lineContinued = false;
		if (end === "line") this.line++;
	}

	private *append(text: string): Generator<PendingChunk> {
		if (this.kind === "pdf") {
			this.pageHasInput = true;
			this.pageHasText ||= Boolean(text.trim());
			if (!this.pageHasText) return;
		} else if (this.kind === "markdown" && !this.lineContinued) {
			const heading = this.markdownHeading(text);
			if (heading) {
				if (this.textCost >= this.budget / 2) yield this.flush();
				this.heading = heading;
				if (!this.locationHeading) this.locationHeading = heading;
			}
		}
		// When a line fits on its own, prefer a chunk boundary before that line.
		let prefix = textPrefix(text, this.budget);
		if (this.text && prefix.length === text.length && this.textCost + prefix.cost > this.budget) yield this.flush(text);
		while (text) {
			if (this.textCost) prefix = textPrefix(text, this.budget - this.textCost);
			if (prefix.length) {
				if (!this.text) {
					this.startLine = this.line;
					this.part = this.endLine === this.line ? this.part + 1 : 1;
					this.locationHeading = this.heading;
				}
				this.text += text.slice(0, prefix.length);
				this.textCost += prefix.cost;
				this.endLine = this.line;
				text = text.slice(prefix.length);
			}
			if (text) {
				yield this.flush(text);
				prefix = textPrefix(text, this.budget);
			}
		}
	}

	private markdownHeading(text: string): string | undefined {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(text);
		if (marker) {
			const token = marker[1];
			const tail = marker[2];
			// token/tail 来自必参与捕获组（围栏符与围栏后文本），非空匹配时恒有定义；undefined 分支不改变围栏状态、仅 satisfy noUncheckedIndexedAccess。
			if (!this.fence) this.fence = token;
			else if (token !== undefined && tail !== undefined
				&& token[0] === this.fence[0] && token.length >= this.fence.length && !tail.trim()) this.fence = undefined;
			return;
		}
		if (this.fence) return;
		// 捕获组必参与，[1] 恒有定义；?. 仅 satisfy noUncheckedIndexedAccess，undefined 回落与无标题路径一致。
		const heading = /^ {0,3}#{1,6}[ \t]+([^\n]+)/.exec(text)?.[1]?.replace(/[ \t]+#+[ \t]*$/, "").trim();
		if (heading) return Array.from(heading.slice(0, 145)).slice(0, 72).join("");
	}

	private flush(next = ""): PendingChunk {
		const lines = this.startLine === this.endLine ? `${this.startLine}` : `${this.startLine}–${this.endLine}`;
		const range = `第 ${lines} 行${this.part > 1 ? ` · 片段 ${this.part}` : ""}`;
		const prefix = this.kind === "pdf" ? `第 ${this.page} 页` : this.locationHeading;
		const continuesWord = /[a-z0-9]$/i.test(this.text) && /^[a-z0-9]/i.test(next);
		const chunk = { location: prefix ? `${prefix} · ${range}` : range, text: this.text, continuesWord };
		this.text = "";
		this.textCost = 0;
		this.locationHeading = "";
		return chunk;
	}

	private *finishPage(): Generator<PendingChunk> {
		if (this.text) yield this.flush();
		if (!this.pageHasText) {
			this.blankPages++;
			if (this.blankPageSample.length < MAX_WARNING_PAGES) this.blankPageSample.push(this.page);
		}
		this.page++;
		this.line = 1;
		this.endLine = 0;
		this.pageHasInput = false;
		this.pageHasText = false;
	}
}

async function* pdfText(file: string, signal: AbortSignal, warnings: string[]): AsyncGenerator<string> {
	const combined = AbortSignal.any([signal, AbortSignal.timeout(PDFTOTEXT_TIMEOUT_MS)]);
	let spec: { program: string; args: string[]; windowsVerbatimArguments: boolean };
	try {
		spec = spawnSpec("pdftotext", ["-enc", "UTF-8", "-eol", "unix", file, "-"]);
	} catch {
		throw new Error(`为 PDF 建立带页码的索引需要 pdftotext，${externalToolInstallHint("pdftotext")}。`);
	}
	const child = spawn(spec.program, spec.args, {
		stdio: ["ignore", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments, signal: combined, killSignal: "SIGKILL",
	});
	let error: NodeJS.ErrnoException | undefined;
	let hasDiagnostics = false;
	child.on("error", (failure: NodeJS.ErrnoException) => { error = failure; });
	child.stderr.on("data", () => { hasDiagnostics = true; });
	const closed = new Promise<number | null>((resolve) => { child.once("close", resolve); });
	try {
		for await (const text of child.stdout.setEncoding("utf8")) yield text;
		const code = await closed;
		signal.throwIfAborted();
		if (error?.code === "ENOENT") throw new Error(`为 PDF 建立带页码的索引需要 pdftotext，${externalToolInstallHint("pdftotext")}。`);
		if (error || code !== 0) throw new Error("PDF 无法读取，文件可能已加密或损坏。");
		if (hasDiagnostics) warnings.push("PDF 提取程序报告解析警告，部分页面文本可能不完整。");
	} finally {
		if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill("SIGKILL");
		await closed;
	}
}

/** Detect the same UTF-8/UTF-16 BOMs accepted by the existing document reader. */
export async function* readAttachmentText(file: string, signal: AbortSignal): AsyncGenerator<string> {
	let decoder: TextDecoder | undefined;
	for await (const chunk of createReadStream(file, { highWaterMark: READ_BYTES, signal })) {
		if (!decoder) {
			let encoding = "utf-8";
			if (chunk[0] === 0xff && chunk[1] === 0xfe) encoding = "utf-16le";
			if (chunk[0] === 0xfe && chunk[1] === 0xff) encoding = "utf-16be";
			decoder = new TextDecoder(encoding, { fatal: true });
		}
		yield decoder.decode(chunk, { stream: true });
	}
	if (decoder) yield decoder.decode();
}

async function writeIndex(file: string, kind: DocumentKind, budget: number, dir: string, signal: AbortSignal): Promise<Manifest> {
	const warnings: string[] = [];
	const chunker = new Chunker(kind, budget);
	const chunks: StoredChunk[] = [];
	let offset = 0;
	let hasText = false;
	const output = await open(path.join(dir, "text"), "wx", 0o600);
	try {
		const write = async ({ text, location, continuesWord }: PendingChunk): Promise<void> => {
			signal.throwIfAborted();
			const bytes = Buffer.byteLength(text);
			if (chunks.length >= MAX_CHUNKS || offset + bytes > MAX_INDEX_BYTES) throw new Error("附件文本超过索引容量上限。");
			await output.writeFile(text, "utf8");
			chunks.push({ location, offset, bytes, continuesWord });
			offset += bytes;
			hasText ||= Boolean(text.trim());
		};
		const source = kind === "pdf" ? pdfText(file, signal, warnings) : readAttachmentText(file, signal);
		for await (const text of source) {
			signal.throwIfAborted();
			for (const chunk of chunker.push(text)) await write(chunk);
		}
		for (const chunk of chunker.finish()) await write(chunk);
	} finally {
		await output.close();
	}
	if (!hasText) throw new Error(kind === "pdf" ? "PDF 中没有可提取的文本层（可能是扫描件或纯图片）。" : "附件中没有可索引的文本。");
	return { chunks, warnings: [...chunker.warnings(), ...warnings] };
}

function sourceKey(file: string, source: BigIntStats, kind: DocumentKind, budget: number): string {
	const identity = [INDEX_VERSION, file, kind, budget, source.dev, source.ino, source.size, source.mtimeNs, source.ctimeNs].join("\0");
	return createHash("sha256").update(identity).digest("hex");
}

function errorCode(error: unknown): string | undefined {
	if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

async function loadIndex(dir: string, signal: AbortSignal): Promise<Manifest | undefined> {
	try {
		const manifestFile = path.join(dir, "index.json");
		const [metadata, data] = await Promise.all([stat(manifestFile), stat(path.join(dir, "text"))]);
		const invalid = () => new Error("附件索引不完整或已损坏。");
		if (!metadata.isFile() || !data.isFile() || metadata.size > MAX_CHUNKS * 400 || data.size > MAX_INDEX_BYTES) throw invalid();
		const saved: unknown = JSON.parse(await readFile(manifestFile, { encoding: "utf8", signal }));
		if (!isRecord(saved) || !Array.isArray(saved.chunks) || saved.chunks.length === 0 || saved.chunks.length > MAX_CHUNKS ||
			!Array.isArray(saved.warnings) || saved.warnings.length > 2 || !saved.warnings.every((warning) => typeof warning === "string")) throw invalid();
		const chunks: StoredChunk[] = [];
		let offset = 0;
		for (const chunk of saved.chunks) {
			if (!isRecord(chunk) || typeof chunk.location !== "string" || chunk.offset !== offset || typeof chunk.bytes !== "number" ||
				!Number.isSafeInteger(chunk.bytes) || chunk.bytes < 1 || chunk.bytes > MAX_CHUNK_CHARS * 4 || typeof chunk.continuesWord !== "boolean") throw invalid();
			chunks.push({ location: chunk.location, bytes: chunk.bytes, offset, continuesWord: chunk.continuesWord });
			offset += chunk.bytes;
		}
		if (offset !== data.size) throw invalid();
		return { chunks, warnings: saved.warnings };
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
}

async function readText(handle: FileHandle, chunk: StoredChunk, signal?: AbortSignal): Promise<string> {
	const data = Buffer.allocUnsafe(chunk.bytes);
	let offset = 0;
	while (offset < data.length) {
		signal?.throwIfAborted();
		const { bytesRead } = await handle.read(data, offset, data.length - offset, chunk.offset + offset);
		if (bytesRead === 0) throw new Error("附件索引不完整或已损坏。");
		offset += bytesRead;
	}
	signal?.throwIfAborted();
	return data.toString("utf8");
}

function* lexicalTerms(text: string, hanSingles: boolean, clippedStart = false, clippedEnd = false): Generator<string> {
	for (const match of text.matchAll(/[a-z0-9]+|\p{Script=Han}+/gu)) {
		const term = match[0];
		if (/^[a-z0-9]/.test(term)) {
			if (!(clippedStart && match.index === 0) && !(clippedEnd && match.index + term.length === text.length)) yield term;
			continue;
		}
		let previous = "";
		for (const char of term) {
			if (hanSingles) yield char;
			if (previous) yield previous + char;
			previous = char;
		}
		if (!hanSingles && previous.length === term.length) yield term;
	}
}

type Hit = { index: number; score: number };

function better(a: Hit, b: Hit): boolean {
	return a.score > b.score || (a.score === b.score && a.index < b.index);
}

/** A min-heap keeps the worst retained hit at the root. */
function retainHit(hits: Hit[], hit: Hit, limit: number): void {
	// 堆不变量：parent/left/right/worse 恒为 [0, hits.length) 内的有效索引（调用方已保证 limit ≥ 1 且
	// 上浮/下沉循环的索引关系成立），取到的元素不可能 undefined；undefined 分支走同分支既有 break/return，仅 satisfy noUncheckedIndexedAccess。
	if (hits.length < limit) {
		let i = hits.length;
		hits.push(hit);
		while (i > 0) {
			const parent = Math.floor((i - 1) / 2);
			const parentHit = hits[parent];
			if (parentHit === undefined || !better(parentHit, hit)) break;
			hits[i] = parentHit;
			i = parent;
		}
		hits[i] = hit;
		return;
	}
	const root = hits[0];
	if (root === undefined || !better(hit, root)) return;
	let i = 0;
	while (2 * i + 1 < hits.length) {
		const left = 2 * i + 1;
		const right = left + 1;
		const leftHit = hits[left];
		const rightHit = right < hits.length ? hits[right] : undefined;
		const worse = leftHit !== undefined && rightHit !== undefined && better(leftHit, rightHit) ? right : left;
		const worseHit = hits[worse];
		if (worseHit === undefined || !better(hit, worseHit)) break;
		hits[i] = worseHit;
		i = worse;
	}
	hits[i] = hit;
}

function openDocument(dir: string, { chunks, warnings }: Manifest): AttachmentDocument {
	const file = path.join(dir, "text");
	return {
		chunks,
		warnings,
		async readChunk(index, signal) {
			signal?.throwIfAborted();
			const chunk = Number.isSafeInteger(index) && chunks[index];
			if (!chunk) throw new RangeError("附件分块索引越界。");
			const handle = await open(file, "r");
			try { return { location: chunk.location, text: await readText(handle, chunk, signal) }; }
			finally { await handle.close(); }
		},
		async search(query, limit, signal) {
			signal?.throwIfAborted();
			const count = Math.min(chunks.length, Math.floor(limit));
			if (!Number.isFinite(count) || count <= 0) return [];
			const phrase = query.slice(0, MAX_QUERY_CHARS).toLowerCase().trim();
			const terms = new Set(lexicalTerms(phrase, false));
			if (!terms.size) return [];
			const hanSingles = [...terms].some((term) => /^\p{Script=Han}$/u.test(term));
			const hits: Hit[] = [];
			const handle = await open(file, "r");
			try {
				for (const [index, chunk] of chunks.entries()) {
					const text = (await readText(handle, chunk, signal)).toLowerCase();
					const matched = new Set<string>();
					for (const term of lexicalTerms(text, hanSingles, chunks[index - 1]?.continuesWord, chunk.continuesWord)) {
						if (terms.has(term)) matched.add(term);
					}
					if (!matched.size) continue;
					const phraseMatch = terms.size > 1 && matched.size === terms.size && text.includes(phrase);
					retainHit(hits, { index, score: 2 * matched.size + Number(phraseMatch) }, count);
				}
			} finally { await handle.close(); }
			signal?.throwIfAborted();
			return hits.sort((a, b) => b.score - a.score || a.index - b.index).map(({ index }) => index);
		},
	};
}

export async function prepareAttachmentDocument(options: PrepareAttachmentDocumentOptions): Promise<AttachmentDocument> {
	const { name, signal, chunkChars = DEFAULT_CHUNK_CHARS } = options;
	const dir = path.resolve(options.dir);
	signal.throwIfAborted();
	const kind = documentKind(name);
	if (!kind) throw new Error("此附件格式不支持文档索引。");
	if (!Number.isSafeInteger(chunkChars) || chunkChars < 8 || chunkChars > MAX_CHUNK_CHARS) throw new RangeError("附件分块大小无效。");
	const file = path.resolve(options.file);
	const source = await stat(file, { bigint: true });
	if (!source.isFile()) throw new Error("附件不是常规文件。");
	const key = sourceKey(file, source, kind, chunkChars);
	const target = path.join(dir, `attachment-index-${key}`);
	const cached = await loadIndex(target, signal);
	signal.throwIfAborted();
	if (cached) return openDocument(target, cached);

	const working = await mkdtemp(path.join(dir, ".attachment-index-"));
	try {
		const manifest = await writeIndex(file, kind, chunkChars, working, signal);
		const after = await stat(file, { bigint: true });
		if (key !== sourceKey(file, after, kind, chunkChars)) throw new Error("附件在建立索引时已发生变化，请重试。");
		await writeFile(path.join(working, "index.json"), JSON.stringify(manifest), { mode: 0o600, signal });
		signal.throwIfAborted();
		try { await rename(working, target); }
		catch (error) {
			const code = errorCode(error);
			if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") throw error;
			const winner = await loadIndex(target, signal);
			if (!winner) throw error;
			signal.throwIfAborted();
			return openDocument(target, winner);
		}
		signal.throwIfAborted();
		return openDocument(target, manifest);
	} finally {
		await rm(working, { recursive: true, force: true });
	}
}
