import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import { gzipFile, has7z, listZip, readZipEntry, writeZipFromEntries } from "../../tools/archives.ts";
import { extractDocx, extractXlsx, type ReadMember } from "../../tools/ooxml.ts";
import { documentMarkdown, packArchivePath, readDocumentPath } from "../../tools/doc-read.ts";

function fixture(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-docread-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function zipReader(file: string) {
	const readMember: ReadMember = (member) => readZipEntry(file, member);
	return readMember;
}

function makeTar(entries: Array<{ name: string; data: Buffer }>): Buffer {
	const blocks: Buffer[] = [];
	const pad = (size: number): Buffer => Buffer.alloc((512 - (size % 512)) % 512);
	for (const entry of entries) {
		const header = Buffer.alloc(512);
		header.write(entry.name.slice(0, 99), 0, "utf8");
		header.write("0000644\0", 100, "utf8");
		header.write("0000000\0", 108, "utf8");
		header.write("0000000\0", 116, "utf8");
		header.write(`${entry.data.length.toString(8).padStart(11, "0")}\0`, 124, "utf8");
		header.write("00000000000\0", 136, "utf8");
		header.write("        ", 148, "utf8");
		header.write("0", 156, "utf8");
		header.write("ustar\0", 257, "utf8");
		header.write("00", 263, "utf8");
		let checksum = 0;
		for (const byte of header) checksum += byte;
		header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
		blocks.push(header, entry.data, pad(entry.data.length));
	}
	blocks.push(Buffer.alloc(1024));
	return Buffer.concat(blocks);
}

const DOC_OPTS = { stateDir: os.tmpdir(), sensitivePatterns: [".env", "auth.json"] };

test("txt/md 直读、二进制与不支持类型、敏感路径拒绝", async (t) => {
	const dir = fixture(t);
	const text = path.join(dir, "notes.txt");
	await fsp.writeFile(text, "# 标题\n正文内容", "utf8");
	const result = await readDocumentPath(text, DOC_OPTS);
	assert.match(result, /\[TXT\]/);
	assert.match(result, /正文内容/);

	const truncated = await readDocumentPath(text, { ...DOC_OPTS, maxCharsFallback: 5 });
	assert.match(truncated, /已截断：显示前 5 \/ 共 \d+ 字符/);

	const binary = path.join(dir, "blob.bin");
	await fsp.writeFile(binary, Buffer.from([0x00, 0x01, 0x02]));
	await assert.rejects(readDocumentPath(binary, DOC_OPTS), /不支持的文档类型/);

	await assert.rejects(readDocumentPath(path.join(dir, "secret.env"), DOC_OPTS), /敏感目标/);
	await assert.rejects(readDocumentPath(path.join(dir, "missing.txt"), DOC_OPTS), /文件不存在/);
});

test("DOCX：段落、制表符、注音与域代码跳过", async (t) => {
	const dir = fixture(t);
	const zip = path.join(dir, "doc.docx");
	const documentXml = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
		"<w:p><w:r><w:t>第一段</w:t><w:tab/><w:t>制表后</w:t></w:r></w:p>",
		"<w:p><w:r><w:rt><w:t>zhu yin</w:t></w:rt><w:t>第二段</w:t><w:instrText>PAGE</w:instrText></w:r></w:p>",
		"<w:p><w:r><w:t>&amp; 符号</w:t></w:r></w:p>",
		"</w:body></w:document>",
	].join("");
	await writeZipFromEntries([{ name: "word/document.xml", data: Buffer.from(documentXml, "utf8") }], zip);
	const result = await readDocumentPath(zip, DOC_OPTS);
	assert.match(result, /\[DOCX\]/);
	assert.match(result, /第一段\t制表后/);
	assert.match(result, /第二段/);
	assert.match(result, /& 符号/);
	assert.ok(!result.includes("zhu yin"));
	assert.ok(!result.includes("PAGE"));
	const extracted = await extractDocx(zipReader(zip));
	assert.match(extracted, /第一段\t制表后\n第二段\n& 符号/);
});

test("XLSX：共享字符串、内联字符串、数字与布尔", async (t) => {
	const dir = fixture(t);
	const zip = path.join(dir, "book.xlsx");
	await writeZipFromEntries([
		{
			name: "xl/workbook.xml",
			data: Buffer.from('<workbook xmlns="urn:ss" xmlns:r="urn:or"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>', "utf8"),
		},
		{
			name: "xl/_rels/workbook.xml.rels",
			data: Buffer.from('<Relationships xmlns="urn:pr"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>', "utf8"),
		},
		{
			name: "xl/sharedStrings.xml",
			data: Buffer.from('<sst xmlns="urn:ss"><si><t>名称</t></si><si><t>苹果</t></si></sst>', "utf8"),
		},
		{
			name: "xl/worksheets/sheet1.xml",
			data: Buffer.from(
				'<worksheet xmlns="urn:ss"><sheetData>'
				+ '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>备注</t></is></c></row>'
				+ '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>12.5</v></c><c r="C2" t="b"><v>1</v></c></row>'
				+ "</sheetData></worksheet>",
				"utf8",
			),
		},
	], zip);
	const result = await readDocumentPath(zip, DOC_OPTS);
	assert.match(result, /\[XLSX\]/);
	assert.match(result, /## 数据/);
	assert.match(result, /名称\t备注/);
	assert.match(result, /苹果\t12\.5\tTRUE/);
	const rows = await extractXlsx(zipReader(zip));
	assert.match(rows, /## 数据\n名称\t备注\n苹果\t12\.5\tTRUE/);
});

test("PDF：字面字符串与 FlateDecode + ToUnicode 中文映射", async (t) => {
	const dir = fixture(t);
	const literal = Buffer.from("BT /F1 12 Tf 72 720 Td (Hello PDF) Tj ET\n", "latin1");
	const cmapSource = "beginbfchar\n<0102> <4E2D6587>\nendbfchar";
	const cmap = deflateSync(Buffer.from(cmapSource, "latin1"));
	const chinese = deflateSync(Buffer.from("BT <0102> Tj ET\n", "latin1"));
	const head = Buffer.from("%PDF-1.4\n", "latin1");
	const obj1 = Buffer.concat([
		Buffer.from("1 0 obj\n<< /Length ", "latin1"),
		Buffer.from(String(literal.length), "latin1"),
		Buffer.from(" >>\nstream\n", "latin1"),
		literal,
		Buffer.from("\nendstream\nendobj\n", "latin1"),
	]);
	const obj2 = Buffer.concat([
		Buffer.from("2 0 obj\n<< /Filter /FlateDecode /ToUnicode 3 0 R /Length ", "latin1"),
		Buffer.from(String(cmap.length), "latin1"),
		Buffer.from(" >>\nstream\n", "latin1"),
		cmap,
		Buffer.from("\nendstream\nendobj\n", "latin1"),
	]);
	const obj3 = Buffer.concat([
		Buffer.from("3 0 obj\n<< /Filter /FlateDecode /Length ", "latin1"),
		Buffer.from(String(chinese.length), "latin1"),
		Buffer.from(" >>\nstream\n", "latin1"),
		chinese,
		Buffer.from("\nendstream\nendobj\n", "latin1"),
	]);
	const pdf = path.join(dir, "sample.pdf");
	await fsp.writeFile(pdf, Buffer.concat([head, obj1, obj2, obj3]));
	const result = await readDocumentPath(pdf, DOC_OPTS);
	assert.match(result, /\[PDF\]/);
	assert.match(result, /Hello PDF/);
	assert.match(result, /中文/);
});

test("zip/7z/tar 列表与成员读取；gz/tgz 解压预览", async (t) => {
	const dir = fixture(t);
	const zip = path.join(dir, "bundle.zip");
	await writeZipFromEntries([
		{ name: "docs/说明.txt", data: Buffer.from("压缩包里的文本", "utf8") },
		{ name: "img.bin", data: Buffer.from([0, 1, 2, 3]) },
	], zip);
	const listed = await readDocumentPath(zip, DOC_OPTS);
	assert.match(listed, /\[ZIP\].*2 个成员/);
	assert.match(listed, /docs\/说明\.txt/);
	const member = await readDocumentPath(zip, { ...DOC_OPTS, member: "docs/说明.txt" });
	assert.match(member, /压缩包里的文本/);
	const binaryMember = await readDocumentPath(zip, { ...DOC_OPTS, member: "img.bin" });
	assert.match(binaryMember, /二进制成员/);

	const tarPath = path.join(dir, "bundle.tar");
	await fsp.writeFile(tarPath, makeTar([{ name: "inner.txt", data: Buffer.from("tar 文本", "utf8") }]));
	const tarList = await readDocumentPath(tarPath, DOC_OPTS);
	assert.match(tarList, /\[TAR\].*1 个成员/);
	assert.match(await readDocumentPath(tarPath, { ...DOC_OPTS, member: "inner.txt" }), /tar 文本/);

	const gzSource = path.join(dir, "plain.log");
	await fsp.writeFile(gzSource, Buffer.from("gz 内容", "utf8"));
	await gzipFile(gzSource, `${gzSource}.gz`);
	assert.match(await readDocumentPath(`${gzSource}.gz`, DOC_OPTS), /gz 内容/);

	const tgzPath = path.join(dir, "bundle.tgz");
	await gzipFile(tarPath, tgzPath);
	const tgz = await readDocumentPath(tgzPath, DOC_OPTS);
	assert.match(tgz, /\[TAR\]/);
	assert.match(tgz, /inner\.txt/);

	const seven = path.join(dir, "seven.7z");
	await fsp.writeFile(seven, Buffer.from("not a real 7z"));
	if (await has7z()) {
		await assert.rejects(readDocumentPath(seven, DOC_OPTS), /.+/);
	} else {
		await assert.rejects(readDocumentPath(seven, DOC_OPTS), /p7zip/);
	}
});

test("pack_archive：gz/zip 往返、覆盖拒绝、7z 条件", async (t) => {
	const dir = fixture(t);
	const file = path.join(dir, "app.log");
	await fsp.writeFile(file, Buffer.from("打包内容\n".repeat(100), "utf8"));

	const gzOut = await packArchivePath(file, undefined, DOC_OPTS);
	assert.match(gzOut, /gzip.*app\.log\.gz/);
	assert.ok(fs.existsSync(`${file}.gz`));
	await assert.rejects(packArchivePath(file, undefined, DOC_OPTS), /输出已存在/);

	const project = path.join(dir, "project");
	await fsp.mkdir(path.join(project, "nested"), { recursive: true });
	await fsp.writeFile(path.join(project, "nested/a.txt"), "nested", "utf8");
	const zipOut = await packArchivePath(project, undefined, DOC_OPTS);
	assert.match(zipOut, /zip.*project\.zip/);
	const entries = await listZip(`${project}.zip`);
	assert.ok(entries.some((entry) => entry.name === "nested/a.txt"));
	assert.ok(await readZipEntry(`${project}.zip`, "nested/a.txt").then((buffer) => buffer.toString() === "nested"));

	await assert.rejects(packArchivePath(project, path.join(dir, "out.unsupported"), DOC_OPTS), /\.zip \/ \.gz \/ \.7z/);
	await assert.rejects(packArchivePath(path.join(dir, "missing"), undefined, DOC_OPTS), /文件不存在/);
	await assert.rejects(packArchivePath(path.join(dir, "x.env"), undefined, DOC_OPTS), /敏感目标/);

	if (await has7z()) {
		const sevenOut = await packArchivePath(project, path.join(dir, "packed.7z"), DOC_OPTS);
		assert.match(sevenOut, /7z/);
		assert.ok(fs.existsSync(path.join(dir, "packed.7z")));
	}
});

test("documentMarkdown：txt/docx/xlsx/pptx/pdf 转 Markdown 结构", async (t) => {
	const dir = fixture(t);

	const txt = path.join(dir, "报告.txt");
	await fsp.writeFile(txt, "纯文本内容", "utf8");
	assert.equal(await documentMarkdown(txt, "报告.txt", DOC_OPTS), "# 报告\n\n纯文本内容");

	const docx = path.join(dir, "文档.docx");
	await writeZipFromEntries([{
		name: "word/document.xml",
		data: Buffer.from('<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>第一段</w:t></w:r></w:p>'
			+ "<w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>", "utf8"),
	}], docx);
	const docxMd = await documentMarkdown(docx, "文档.docx", DOC_OPTS);
	assert.match(docxMd, /^# 文档\n/);
	assert.match(docxMd, /第一段\n第二段/);

	const xlsx = path.join(dir, "表格.xlsx");
	await writeZipFromEntries([
		{ name: "xl/workbook.xml", data: Buffer.from('<workbook xmlns="urn:ss" xmlns:r="urn:or"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/></sheets></workbook>', "utf8") },
		{ name: "xl/_rels/workbook.xml.rels", data: Buffer.from('<Relationships xmlns="urn:pr"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>', "utf8") },
		{ name: "xl/sharedStrings.xml", data: Buffer.from('<sst xmlns="urn:ss"><si><t>名称</t></si><si><t>苹果</t></si></sst>', "utf8") },
		{ name: "xl/worksheets/sheet1.xml", data: Buffer.from('<worksheet xmlns="urn:ss"><sheetData>'
			+ '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>备注</t></is></c><c r="C1"><v>9</v></c></row>'
			+ '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>12.5</v></c><c r="C2" t="b"><v>1</v></c></row>'
			+ "</sheetData></worksheet>", "utf8") },
	], xlsx);
	const xlsxMd = await documentMarkdown(xlsx, "表格.xlsx", DOC_OPTS);
	assert.match(xlsxMd, /## 数据/);
	assert.match(xlsxMd, /\| 名称 \| 备注 \| 9 \|/);
	assert.match(xlsxMd, /\| --- \| --- \| --- \|/);
	assert.match(xlsxMd, /\| 苹果 \| 12\.5 \| TRUE \|/);

	const pptx = path.join(dir, "演示.pptx");
	await writeZipFromEntries([
		{ name: "ppt/presentation.xml", data: Buffer.from('<p:presentation xmlns:p="urn:pr" xmlns:r="urn:or"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>', "utf8") },
		{ name: "ppt/_rels/presentation.xml.rels", data: Buffer.from('<Relationships xmlns="urn:pr">'
			+ '<Relationship Id="rId1" Target="slides/slide1.xml"/>'
			+ '<Relationship Id="rId99" Target="slideMasters/slideMaster1.xml"/>'
			+ '<Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>', "utf8") },
		{ name: "ppt/slides/slide1.xml", data: Buffer.from('<p:sld xmlns:a="urn:da"><p:cSld><p:spTree><p:sp><p:txBody>'
			+ "<a:p><a:r><a:t>标题一</a:t></a:r></a:p>"
			+ "<a:p><a:r><a:t>要点 A</a:t></a:r><a:br/><a:r><a:t>要点 B</a:t></a:r></a:p>"
			+ "</p:txBody></p:sp></p:spTree></p:cSld></p:sld>", "utf8") },
		{ name: "ppt/slides/slide2.xml", data: Buffer.from('<p:sld xmlns:a="urn:da"><p:cSld><p:spTree><p:sp><p:txBody>'
			+ "<a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>", "utf8") },
		{ name: "ppt/slideMasters/slideMaster1.xml", data: Buffer.from('<p:sldMaster xmlns:a="urn:da"><a:p><a:r><a:t>母版不应出现</a:t></a:r></a:p></p:sldMaster>', "utf8") },
	], pptx);
	const pptxMd = await documentMarkdown(pptx, "演示.pptx", DOC_OPTS);
	assert.match(pptxMd, /## 幻灯片 1\n标题一\n要点 A\n要点 B/);
	assert.match(pptxMd, /## 幻灯片 2\n第二页/);
	assert.ok(!pptxMd.includes("母版"), "母版页不应出现在结果中");

	const literal = Buffer.from("BT /F1 12 Tf 72 720 Td (Hello PDF) Tj ET\n", "latin1");
	const pdf = path.join(dir, "sample.pdf");
	await fsp.writeFile(pdf, Buffer.concat([
		Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length 41 >>\nstream\n", "latin1"),
		literal,
		Buffer.from("\nendstream\nendobj\n", "latin1"),
	]));
	assert.match(await documentMarkdown(pdf, "sample.pdf", DOC_OPTS), /Hello PDF/);

	const truncated = await documentMarkdown(txt, "报告.txt", { ...DOC_OPTS, maxChars: 4 });
	assert.match(truncated, /已截断：显示前 4 \/ 共 5 字符/);
});

test("hostMaxChars：宿主调用方可突破 MAX_DOC_CHARS（附件全量交付）；工具默认顶 20k", async (t) => {
	const dir = fixture(t);
	const big = path.join(dir, "大文档.txt");
	const text = "长".repeat(30_000);
	fs.writeFileSync(big, text, "utf8");
	// 工具默认（无 hostMaxChars）：20k 截断
	const capped = await readDocumentPath(big, { ...DOC_OPTS, hostMaxChars: undefined });
	assert.match(capped, /已截断：显示前 20000 \/ 共 30000 字符/);
	// 工具调用方传 max_chars 也被 20k 顶（模型不可突破）
	const toolParam = await readDocumentPath(big, { ...DOC_OPTS, maxChars: 25_000 });
	assert.match(toolParam, /已截断：显示前 20000 \/ 共 30000 字符/);
	// 宿主 hostMaxChars：全量交付
	const full = await readDocumentPath(big, { ...DOC_OPTS, hostMaxChars: 200_000 });
	assert.doesNotMatch(full, /已截断/);
	// documentMarkdown 同款：hostMaxChars 突破默认
	const md = await documentMarkdown(big, "大文档.txt", { ...DOC_OPTS, hostMaxChars: 200_000 });
	assert.doesNotMatch(md, /已截断/);
	assert.match(md, /# 大文档/);
});
