import fsp from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { inflateRawSync, inflateSync } from "node:zlib";

/**
 * 最小 PDF 文本抽取：扫描各对象流，FlateDecode 用 node:zlib 解压，
 * 文本操作符 (Tj/TJ/BT/Td…) 提取字符串，ToUnicode CMap 映射 CID 字体（中文可读）。
 * 纯文本层过少时回退 pdftotext（poppler-utils，若已安装）。扫描件无文本层会明确报错。
 */

const exec = promisify(execFile);

const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_STREAMS = 3_000;
const MAX_INFLATED_BYTES = 12 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 200_000;
const execOptions = { timeout: 20_000, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" as const, windowsHide: true };

type CodeMap = Map<number, string>;

function utf16beToText(hex: string): string {
	const clean = hex.replace(/\s+/g, "");
	let out = "";
	for (let i = 0; i + 4 <= clean.length; i += 4) out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
	return out;
}

function parseCMap(text: string): CodeMap {
	const map: CodeMap = new Map();
	for (const [, block] of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
		// 捕获组非可选：匹配成功即已参与捕获，undefined 分支不可达（防御跳过，不改变可达行为）。
		if (block === undefined) continue;
		for (const [, src, dst] of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
			if (map.size >= 65_536) return map;
			// 同上：src/dst 捕获组匹配成功必为 string，防御跳过。
			if (src === undefined || dst === undefined) continue;
			map.set(parseInt(src, 16), utf16beToText(dst.slice(0, 64)));
		}
	}
	for (const [, block] of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
		if (block === undefined) continue;
		for (const [, start, end, dst] of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
			// 同上：start/end/dst 捕获组匹配成功必为 string，防御跳过。
			if (start === undefined || end === undefined || dst === undefined) continue;
			const lo = parseInt(start, 16);
			const hi = Math.min(parseInt(end, 16), lo + 65_535);
			const basePoints = utf16beToText(dst);
			const base = basePoints.codePointAt(0);
			if (base === undefined) continue;
			for (let code = lo; Number.isSafeInteger(code) && code <= hi && map.size < 65_536 && base + (code - lo) <= 0x10ffff; code++) {
				map.set(code, String.fromCodePoint(base + (code - lo)));
			}
		}
	}
	return map;
}

/** 字体→CMap 关联需要解析页面资源树；这里取条目最多的映射兜底（常见单中日文字体场景）。 */
function selectCmap(cmaps: CodeMap[]): CodeMap | null {
	let best: CodeMap | null = null;
	for (const map of cmaps) if (!best || map.size > best.size) best = map;
	return best && best.size > 0 ? best : null;
}

function stripControls(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) out += text[i];
	}
	return out;
}

function decodeString(bytes: Buffer, cmap: CodeMap | null): string {
	if (cmap && bytes.length >= 2 && bytes.length % 2 === 0) {
		let out = "";
		let hits = 0;
		const codes = bytes.length / 2;
		for (let i = 0; i < bytes.length; i += 2) {
			// 不变量：length 为偶数且 i < length ⇒ i 与 i+1 均在界内；缺字节为不可达防御分支（跳过该码点）。
			const hiByte = bytes[i];
			const loByte = bytes[i + 1];
			if (hiByte === undefined || loByte === undefined) continue;
			const mapped = cmap.get((hiByte << 8) | loByte);
			if (mapped !== undefined) { out += mapped; hits++; }
		}
		if (hits / codes >= 0.5) return out;
	}
	return stripControls(bytes.toString("latin1"));
}

function readLiteral(text: string, start: number): { bytes: Buffer; next: number } {
	let depth = 1;
	let raw = "";
	let i = start + 1;
	while (i < text.length && depth > 0) {
		const ch = text[i];
		if (ch === "\\") {
			const next = text[i + 1];
			if (next === undefined) break;
			if (next === "n") raw += "\n";
			else if (next === "r") raw += "\r";
			else if (next === "t") raw += "\t";
			else if (next === "b" || next === "f") raw += " ";
			else if (next >= "0" && next <= "7") {
				const octalRe = /[0-7]{1,3}/y;
				octalRe.lastIndex = i + 1;
				const octal = octalRe.exec(text)?.[0] ?? "";
				if (octal) { raw += String.fromCharCode(parseInt(octal, 8)); i += octal.length; }
				else raw += next;
			} else raw += next;
			i += 2;
		} else if (ch === "(") { depth++; raw += ch; i++; }
		else if (ch === ")") { depth--; if (depth > 0) { raw += ch; } i++; }
		else { raw += ch; i++; }
	}
	return { bytes: Buffer.from(raw, "latin1"), next: i };
}

function readHex(text: string, start: number): { bytes: Buffer; next: number } {
	const end = text.indexOf(">", start + 1);
	const body = text.slice(start + 1, end < 0 ? text.length : end).replace(/[\s<>]/g, "");
	const padded = body.length % 2 ? `${body}0` : body;
	return { bytes: Buffer.from(padded, "hex"), next: end < 0 ? text.length : end + 1 };
}

const NEWLINE_OPS = new Set(["BT", "ET", "T*", "TD", "Td", "Tm", "TL"]);
const TEXT_OPS = new Set(["Tj", "TJ", "'", '"']);

function extractContent(content: Buffer, cmap: CodeMap | null): string {
	const text = content.toString("latin1");
	let out = "";
	const pending: string[] = [];
	const flush = (): void => { if (pending.length) { out += pending.join(""); pending.length = 0; } };
	const newline = (): void => { flush(); if (!out.endsWith("\n")) out += "\n"; };
	let i = 0;
	while (i < text.length && out.length < MAX_OUTPUT_CHARS) {
		const ch = text[i];
		// 不变量：循环条件 i < text.length ⇒ 字符必存在；undefined 为不可达防御分支。
		if (ch === undefined) break;
		if (ch === "(") { const s = readLiteral(text, i); pending.push(decodeString(s.bytes, cmap)); i = s.next; }
		else if (ch === "<" && text[i + 1] !== "<") { const s = readHex(text, i); pending.push(decodeString(s.bytes, cmap)); i = s.next; }
		else if (/[A-Za-z'"]/.test(ch)) {
			let word = "";
			// 同上：i < text.length ⇒ text[i] 必存在；?? "" 仅类型面收窄，不可达。
			while (i < text.length && /[A-Za-z0-9'"*]/.test(text[i] ?? "")) word += text[i++];
			if (TEXT_OPS.has(word)) flush();
			else if (NEWLINE_OPS.has(word)) newline();
		} else i++;
	}
	flush();
	return out;
}

function normalize(text: string): string {
	return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function extractPdfText(file: string): Promise<string> {
	const stat = await fsp.stat(file);
	if (!stat.isFile()) throw new Error("不是常规文件。");
	if (stat.size > MAX_PDF_BYTES) throw new Error(`PDF 超过 ${(MAX_PDF_BYTES / 1024 / 1024) | 0} MiB 上限。`);
	const buf = await fsp.readFile(file);
	if (!buf.subarray(0, 5).toString("latin1").startsWith("%PDF")) throw new Error("不是有效的 PDF 文件。");

	try {
		const { stdout } = await exec("pdftotext", ["-q", file, "-"], execOptions);
		const text = normalize(stdout);
		if (!text) throw new Error("PDF 中没有可提取的文本层（可能是扫描件或纯图片）。");
		return text;
	} catch (error) {
		if (!(error instanceof Error) || !("code" in error)) throw error;
		const { code } = error;
		if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("PDF 文本超过解析上限。");
		if (code !== "ENOENT" && code !== 1) throw new Error("PDF 无法读取，可能已加密、损坏或处理超时。");
	}
	const cmaps: CodeMap[] = [];
	const contents: Buffer[] = [];
	let remaining = MAX_INFLATED_BYTES;
	let streams = 0;
	let pos = buf.indexOf("stream");
	while (pos >= 0 && streams < MAX_STREAMS && remaining > 0) {
		const keyword = buf.indexOf("stream", pos);
		if (keyword < 0) break;
		pos = keyword;
		const dictStart = Math.max(0, keyword - 4096);
		const dict = buf.subarray(dictStart, keyword).toString("latin1");
		const lastObj = dict.lastIndexOf("obj");
		const dictText = lastObj >= 0 ? dict.slice(lastObj) : dict;
		let dataStart = keyword + "stream".length;
		if (buf[dataStart] === 0x0d) dataStart++;
		if (buf[dataStart] === 0x0a) dataStart++;
		const dataEnd = buf.indexOf("endstream", dataStart);
		pos = dataEnd < 0 ? -1 : dataEnd + 9;
		if (dataEnd < 0) break;
		if (/\/(XRef|ObjStm|Image|DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode)\b/.test(dictText)) continue;
		const data = buf.subarray(dataStart, dataEnd);
		let inflated: Buffer | null = null;
		if (dictText.includes("FlateDecode")) {
			try { inflated = inflateSync(data, { maxOutputLength: remaining }); }
			catch {
				try { inflated = inflateRawSync(data, { maxOutputLength: remaining }); }
				catch { continue; }
			}
		} else if (dictText.includes("/Length")) {
			inflated = data;
		}
		if (!inflated) continue;
		if (inflated.length > remaining) break;
		remaining -= inflated.length;
		streams++;
		const streamText = inflated.toString("latin1");
		if (/(?:beginbfchar|beginbfrange)\b/.test(streamText) && cmaps.length < 8) cmaps.push(parseCMap(streamText));
		else contents.push(inflated);
	}
	const cmap = selectCmap(cmaps);
	let out = "";
	for (const content of contents) {
		if (out.length >= MAX_OUTPUT_CHARS) break;
		out += extractContent(content, cmap);
	}

	const extracted = normalize(out);
	if (extracted) return extracted;
	throw new Error("PDF 中没有可提取的文本层（可能是扫描件或纯图片）。");
}
