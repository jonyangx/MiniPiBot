/**
 * DOCX/XLSX（OOXML）正文提取：零依赖，zip 访问由调用方注入（见 archives.readZipEntry），
 * XML 用自带小扫描器。规则移植自 hermes-agent read_extract.py：
 * 段落级文本，跳过注音（ruby）、域代码、修订删除；xlsx 支持共享字符串、
 * 内联字符串、布尔与数字；行/列/表均有上限。
 */

const MAX_SHEETS = 20;
const MAX_ROWS_PER_SHEET = 5_000;
const MAX_COLS = 256;
const MAX_CELL_CHARS = 300;

function decodeEntities(text: string): string {
	const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
	return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (source, entity: string) => {
		const key = entity.toLowerCase();
		if (!key.startsWith("#")) return named[key] ?? source;
		const code = key.startsWith("#x") ? parseInt(key.slice(2), 16) : Number(key.slice(1));
		return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
	});
}

interface XmlHandlers {
	onStart(localName: string, attrs: Record<string, string>): void;
	onText(text: string): void;
	onEnd(localName: string): void;
}

const XML_TOKENS = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s[^<>]*?)?\/?)>|([^<]+)/g;

function localName(raw: string): string {
	const index = raw.indexOf(":");
	return index >= 0 ? raw.slice(index + 1) : raw;
}

function parseAttrs(raw: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	for (const [, name, value] of raw.matchAll(/([A-Za-z_][\w.:-]*)="([^"]*)"/g)) {
		// 捕获组 (name)(value) 非可选：匹配成功必为 string；undefined 为不可达防御分支（跳过该属性）。
		if (name === undefined || value === undefined) continue;
		attrs[name] = decodeEntities(value);
	}
	return attrs;
}

/** 遍历栈中的注音/域代码/修订删除不是正文。 */
function suppressed(stack: string[]): boolean {
	return stack.some((name) => name === "rt" || name === "instrText" || name === "delText" || name === "rPh");
}

/** 轻量 XML 遍历：不构建 DOM，事件按文档顺序触发。 */
function scanXml(xml: string, handlers: XmlHandlers): void {
	const stack: string[] = [];
	for (const [source, cdata, closing, tag, attrRaw] of xml.matchAll(XML_TOKENS)) {
		if (cdata !== undefined) {
			if (!suppressed(stack)) handlers.onText(cdata);
		} else if (tag) {
			const name = localName(tag);
			// XML_TOKENS 第 5 组（属性段）为「必参与、可匹配空串」的捕获组 ⇒ 匹配成功恒为 string；
			// ?? "" 仅为类型面兜底（不可达分支），运行时行为与既有逐字一致。
			const attrsRaw = attrRaw ?? "";
			if (closing) {
				const open = stack.pop();
				if (open === name && !suppressed(stack)) handlers.onEnd(name);
			} else if (attrsRaw.endsWith("/")) {
				if (!suppressed(stack)) {
					handlers.onStart(name, parseAttrs(attrsRaw));
					handlers.onEnd(name);
				}
			} else {
				stack.push(name);
				if (!suppressed(stack)) handlers.onStart(name, parseAttrs(attrsRaw));
			}
		} else if (source && !suppressed(stack)) handlers.onText(decodeEntities(source));
	}
}

export type ReadMember = (member: string) => Promise<Buffer>;

/* ---------------- DOCX ---------------- */

export async function extractDocx(readMember: ReadMember): Promise<string> {
	const xml = (await readMember("word/document.xml")).toString("utf8");
	const lines: string[] = [];
	let inPara = false;
	let depth = 0;
	let inText = false;
	let para = "";
	scanXml(xml, {
		onStart(name) {
			if (name === "p" && !inPara) {
				inPara = true;
				depth = 0;
				para = "";
				return;
			}
			if (!inPara) return;
			depth++;
			if (name === "t") inText = true;
			else if (!inText && (name === "tab" || name === "br" || name === "cr")) para += name === "tab" ? "\t" : "\n";
		},
		onText(text) { if (inPara && inText) para += text; },
		onEnd(name) {
			if (!inPara) return;
			if (inText && name === "t") inText = false;
			depth--;
			if (name === "p" && depth < 0) {
				inPara = false;
				lines.push(para);
			}
		},
	});
	const joined = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	if (!joined) throw new Error("DOCX 中没有可提取的正文。");
	return joined;
}

/* ---------------- XLSX ---------------- */

function collectSharedStrings(xml: string): string[] {
	const strings: string[] = [];
	let inSi = -1;
	let parts: string[] = [];
	let inT = false;
	scanXml(xml, {
		onStart(name) {
			if (name === "si" && inSi < 0) {
				inSi = 0;
				parts = [];
			} else if (inSi >= 0) inSi++;
			if (inSi >= 0 && name === "t") inT = true;
		},
		onText(text) { if (inT) parts.push(text); },
		onEnd(name) {
			if (inT && name === "t") inT = false;
			if (name === "si" && inSi <= 0) {
				inSi = -1;
				strings.push(parts.join(""));
			} else if (inSi > 0) inSi--;
		},
	});
	return strings;
}

function collectSheetRefs(xml: string): Array<{ name: string; rid: string }> {
	const sheets: Array<{ name: string; rid: string }> = [];
	scanXml(xml, {
		onStart(name, attrs) {
			if (name === "sheet" && attrs.name) sheets.push({ name: attrs.name, rid: attrs["r:id"] ?? attrs.id ?? "" });
		},
		onText() {},
		onEnd() {},
	});
	return sheets.slice(0, MAX_SHEETS);
}

function collectRelTargets(xml: string): Record<string, string> {
	const targets: Record<string, string> = {};
	scanXml(xml, {
		onStart(name, attrs) {
			if (name === "Relationship") {
				const id = attrs.Id ?? attrs.id;
				const target = attrs.Target ?? attrs.target;
				if (id && target) targets[id] = target;
			}
		},
		onText() {},
		onEnd() {},
	});
	return targets;
}

function colToIndex(ref: string): number {
	let col = 0;
	for (const ch of ref.replace(/[0-9]/g, "").toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
	return col;
}

function clipCell(text: string): string {
	return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

function sheetRows(xml: string, shared: string[]): string[] {
	const rows: string[] = [];
	let rowCount = 0;
	let cells: Array<{ col: number; text: string }> = [];
	let cell: { col: number; kind: string; value: string; inline: string } | null = null;
	let inV = false;
	let inInline = false;
	let inT = false;
	scanXml(xml, {
		onStart(name, attrs) {
			if (name === "row") {
				rowCount++;
				return;
			}
			if (rowCount > MAX_ROWS_PER_SHEET) return;
			if (name === "c") cell = { col: attrs.r ? colToIndex(attrs.r) : cells.length + 1, kind: attrs.t ?? "", value: "", inline: "" };
			else if (name === "v") inV = true;
			else if (name === "is") inInline = true;
			else if (name === "t" && inInline) inT = true;
		},
		onText(text) {
			if (!cell) return;
			if (inV) cell.value += text;
			else if (inT) cell.inline += text;
		},
		onEnd(name) {
			if (name === "row") {
				if (rowCount <= MAX_ROWS_PER_SHEET && cells.some((c) => c.text !== "")) {
					const columns: string[] = [];
					for (const c of cells) {
						while (columns.length < c.col - 1 && columns.length < MAX_COLS) columns.push("");
						if (columns.length < MAX_COLS) columns.push(c.text);
					}
					rows.push(columns.join("\t"));
				}
				cells = [];
				return;
			}
			if (rowCount > MAX_ROWS_PER_SHEET) return;
			if (name === "v") inV = false;
			else if (name === "t") inT = false;
			else if (name === "is") inInline = false;
			else if (name === "c" && cell) {
				const raw = cell.kind === "s" ? shared[Number(cell.value)] ?? "" : cell.value;
				let text = raw || cell.inline;
				if (cell.kind === "b") text = cell.value === "1" ? "TRUE" : "FALSE";
				cells.push({ col: cell.col, text: clipCell(text) });
				cell = null;
			}
		},
	});
	return rows;
}

/** rels Target 归一化为 zip 内路径（/开头为绝对；相对路径挂在 xl/ 下）。 */
function sheetMemberPath(target: string): string {
	if (target.startsWith("/")) return target.slice(1);
	if (target.startsWith("xl/")) return target;
	return `xl/${target}`;
}

const MAX_SLIDES = 50;
const MAX_LINES_PER_SLIDE = 100;

function collectSlideRefs(xml: string): string[] {
	const rids: string[] = [];
	scanXml(xml, {
		onStart(name, attrs) {
			const rid = attrs["r:id"] ?? attrs.id;
			if (name === "sldId" && rid) rids.push(rid);
		},
		onText() {},
		onEnd() {},
	});
	return rids.slice(0, MAX_SLIDES);
}

function slideLines(xml: string): string[] {
	const lines: string[] = [];
	let inP = false;
	let depth = 0;
	let inText = false;
	let line = "";
	scanXml(xml, {
		onStart(name) {
			if (name === "p" && !inP) {
				inP = true;
				depth = 0;
				line = "";
				return;
			}
			if (!inP) return;
			depth++;
			if (name === "t") inText = true;
			else if (!inText && name === "br") line += "\n";
		},
		onText(text) { if (inP && inText) line += text; },
		onEnd(name) {
			if (!inP) return;
			if (inText && name === "t") inText = false;
			depth--;
			if (name === "p" && depth < 0) {
				inP = false;
				if (line.trim()) lines.push(line);
			}
		},
	});
	return lines.slice(0, MAX_LINES_PER_SLIDE);
}

/** 单个 OOXML 文档累计提取字符预算（防 XLSX sharedStrings / 多页 PPTX 膨胀炸弹击穿 Pi 4 内存）。 */
const MAX_OOXML_OUTPUT_CHARS = 2 * 1024 * 1024;

/** PPTX：按演示文稿顺序提取各页文本（跳过母版/主题等非页面部件）。 */
export async function extractPptx(readMember: ReadMember): Promise<string> {
	const refs = collectSlideRefs((await readMember("ppt/presentation.xml")).toString("utf8"));
	if (!refs.length) throw new Error("PPTX 中没有幻灯片。");
	const relTargets = collectRelTargets((await readMember("ppt/_rels/presentation.xml.rels")).toString("utf8"));
	const sections: string[] = [];
	let totalChars = 0;
	let index = 0;
	for (const rid of refs) {
		if (totalChars >= MAX_OOXML_OUTPUT_CHARS) break;
		index++;
		const target = relTargets[rid];
		if (!target) continue;
		const member = target.startsWith("/") ? target.slice(1) : `ppt/${target}`;
		if (!member.startsWith("ppt/slides/")) continue;
		try {
			const lines = slideLines((await readMember(member)).toString("utf8"));
			if (lines.length) {
				const sec = `## 幻灯片 ${index}\n${lines.join("\n")}`;
				sections.push(sec);
				totalChars += sec.length;
			}
		} catch { /* 单页损坏跳过 */ }
	}
	const joined = sections.join("\n\n").trim();
	if (!joined) throw new Error("PPTX 中没有可提取的文本。");
	return joined.length > MAX_OOXML_OUTPUT_CHARS ? joined.slice(0, MAX_OOXML_OUTPUT_CHARS) : joined;
}

export async function extractXlsx(readMember: ReadMember): Promise<string> {
	const refs = collectSheetRefs((await readMember("xl/workbook.xml")).toString("utf8"));
	if (!refs.length) throw new Error("XLSX 中没有工作表。");
	const relTargets = collectRelTargets((await readMember("xl/_rels/workbook.xml.rels")).toString("utf8"));
	let shared: string[] = [];
	try { shared = collectSharedStrings((await readMember("xl/sharedStrings.xml")).toString("utf8")); } catch { /* 可选部件 */ }
	const sections: string[] = [];
	let totalChars = 0;
	for (const ref of refs) {
		if (totalChars >= MAX_OOXML_OUTPUT_CHARS) break;
		const target = relTargets[ref.rid];
		if (!target) continue;
		const member = sheetMemberPath(target);
		try {
			const rows = sheetRows((await readMember(member)).toString("utf8"), shared);
			const sec = `## ${ref.name}\n${rows.join("\n")}`;
			sections.push(sec);
			totalChars += sec.length;
		} catch { /* 单个坏表跳过 */ }
	}
	const joined = sections.join("\n\n").trim();
	if (!joined) throw new Error("XLSX 中没有可提取的内容。");
	return joined.length > MAX_OOXML_OUTPUT_CHARS ? joined.slice(0, MAX_OOXML_OUTPUT_CHARS) : joined;
}
