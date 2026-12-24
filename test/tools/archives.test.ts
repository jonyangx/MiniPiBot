import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
	DEFAULT_LIMITS,
	extract7z,
	extract7zMember,
	extractTar,
	extractZip,
	gunzipFile,
	gzipFile,
	has7z,
	list7z,
	listTar,
	listZip,
	pack7z,
	readZipEntry,
	writeZipFromEntries,
	type ArchiveLimits,
} from "../../tools/archives.ts";

function fixture(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-archives-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeTar(entries: Array<{ name: string; data: Buffer; type?: string }>): Buffer {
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
		header.write(entry.type ?? "0", 156, "utf8");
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

const smallLimits: ArchiveLimits = {
	maxArchiveBytes: 8 * 1024 * 1024,
	maxMembers: 100,
	maxTotalUncompressed: 1024 * 1024,
	maxMemberUncompressed: 512 * 1024,
	maxListEntries: 50,
};

test("zip 写入→列表→读取→解压往返（压缩与存储混合）", async (t) => {
	const dir = fixture(t);
	const zip = path.join(dir, "bundle.zip");
	const text = Buffer.from("日志行\n".repeat(1000), "utf8");
	const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) % 256));
	await writeZipFromEntries([
		{ name: "notes/日志.txt", data: text },
		{ name: "data.bin", data: binary },
		{ name: "empty/", data: Buffer.alloc(0) },
	], zip);
	const entries = await listZip(zip);
	assert.equal(entries.length, 3);
	assert.ok(entries.find((e) => e.name === "notes/日志.txt"));
	const empty = entries.find((e) => e.name === "empty/");
	assert.ok(empty);
	assert.ok(empty.isDir);
	assert.deepEqual(await readZipEntry(zip, "notes/日志.txt"), text);
	assert.deepEqual(await readZipEntry(zip, "data.bin"), binary);

	const outDir = path.join(dir, "out");
	const result = await extractZip(zip, outDir);
	assert.equal(result.files, 2);
	assert.deepEqual(await fsp.readFile(path.join(outDir, "notes/日志.txt")), text);
	assert.deepEqual(await fsp.readFile(path.join(outDir, "data.bin")), binary);
	assert.ok(fs.existsSync(path.join(outDir, "empty")));
});

test("zip-slip 成员（绝对路径与 ..）在解压时被拒绝", async (t) => {
	const dir = fixture(t);
	for (const name of ["../evil.txt", "/etc/evil.txt", "a/../../evil.txt"]) {
		const zip = path.join(dir, `slip-${name.replace(/[^\w]/g, "_")}.zip`);
		await writeZipFromEntries([{ name, data: Buffer.from("boom") }], zip);
		await assert.rejects(extractZip(zip, path.join(dir, "out")), /不安全路径|绝对路径/);
	}
});

test("解压炸弹：单成员与总量限额生效", async (t) => {
	const dir = fixture(t);
	const zip = path.join(dir, "bomb.zip");
	const zeros = Buffer.alloc(2 * 1024 * 1024);
	await writeZipFromEntries([{ name: "zeros.bin", data: zeros }], zip);
	await assert.rejects(
		extractZip(zip, path.join(dir, "out"), smallLimits),
		/上限/,
	);
	await assert.rejects(
		writeZipFromEntries([{ name: "big.bin", data: Buffer.alloc(1024 * 1024) }], path.join(dir, "cap.zip"), smallLimits),
		/单成员上限/,
	);
});

test("gzip 压缩/解压往返；解压限额拦截", async (t) => {
	const dir = fixture(t);
	const src = path.join(dir, "app.log");
	await fsp.writeFile(src, Buffer.from("hello gzip\n".repeat(500), "utf8"));
	const packed = await gzipFile(src, path.join(dir, "app.log.gz"));
	assert.ok(packed.bytes > 0 && packed.bytes < 6 * 1024);
	const { outPath } = await gunzipFile(path.join(dir, "app.log.gz"), path.join(dir, "gz-out"));
	assert.equal(await fsp.readFile(outPath, "utf8"), "hello gzip\n".repeat(500));
	await assert.rejects(
		gunzipFile(path.join(dir, "app.log.gz"), path.join(dir, "gz-cap"), { ...smallLimits, maxTotalUncompressed: 1024 }),
		/上限/,
	);
});

test("tar 列表与解压；危险成员名拒绝", async (t) => {
	const dir = fixture(t);
	const tar = makeTar([
		{ name: "docs/readme.txt", data: Buffer.from("tar 内容", "utf8") },
		{ name: "docs/", data: Buffer.alloc(0), type: "5" },
	]);
	const tarPath = path.join(dir, "bundle.tar");
	await fsp.writeFile(tarPath, tar);
	const entries = await listTar(tarPath);
	assert.deepEqual(entries.map((e) => e.name), ["docs/readme.txt", "docs/"]);
	const out = path.join(dir, "tar-out");
	const result = await extractTar(tarPath, out);
	assert.equal(result.files, 1);
	assert.equal(await fsp.readFile(path.join(out, "docs/readme.txt"), "utf8"), "tar 内容");

	const evil = path.join(dir, "evil.tar");
	await fsp.writeFile(evil, makeTar([{ name: "../evil.txt", data: Buffer.from("boom") }]));
	await assert.rejects(extractTar(evil, path.join(dir, "tar-evil")), /不安全路径/);
});

test("F27 RED：tar 单成员超 maxMemberUncompressed 限额在解压前拒绝（与 zip 口径对齐）", async (t) => {
	const dir = fixture(t);
	// 成员 600KB > smallLimits.maxMemberUncompressed(512KB)，总量 < maxTotalUncompressed(1MB)
	// ——只应被单成员限额拦截（旧实现只查总量，单成员无限额直落盘）。
	const tar = makeTar([{ name: "big.bin", data: Buffer.alloc(600 * 1024) }]);
	const tarPath = path.join(dir, "member-cap.tar");
	await fsp.writeFile(tarPath, tar);
	const out = path.join(dir, "tar-out");
	await assert.rejects(extractTar(tarPath, out, smallLimits), /单成员|上限/, "单成员超限应拒绝");
	assert.ok(!fs.existsSync(path.join(out, "big.bin")), "超限成员不得已落盘（解压前校验）");
});

test("敏感成员名按子串跳过并上报", async (t) => {
	const dir = fixture(t);
	const zip = path.join(dir, "sensitive.zip");
	await writeZipFromEntries([
		{ name: "keep.txt", data: Buffer.from("ok") },
		{ name: "config/.env", data: Buffer.from("SECRET=1") },
	], zip);
	const result = await extractZip(zip, path.join(dir, "out"), DEFAULT_LIMITS, [".env"]);
	assert.equal(result.files, 1);
	assert.deepEqual(result.skipped, ["config/.env"]);
	assert.ok(!fs.existsSync(path.join(dir, "out/config/.env")));
});

test("7z：列表、解压、单成员提取、打包（需要 p7zip）", async (t) => {
	if (!(await has7z())) return t.skip("本机未安装 p7zip");
	const dir = fixture(t);
	const project = path.join(dir, "project");
	await fsp.mkdir(path.join(project, "nested"), { recursive: true });
	await fsp.writeFile(path.join(project, "a.txt"), "seven a");
	await fsp.writeFile(path.join(project, "nested/b.txt"), "seven b");
	const seven = path.join(dir, "bundle.7z");
	await pack7z(project, seven);
	const entries = await list7z(seven);
	assert.ok(entries.some((e) => e.name.includes("a.txt")));
	const out = path.join(dir, "seven-out");
	await extract7z(seven, out);
	assert.equal(await fsp.readFile(path.join(out, "project/a.txt"), "utf8"), "seven a");
	const memberDir = path.join(dir, "seven-member");
	const { outPath } = await extract7zMember(seven, "project/nested/b.txt", memberDir);
	assert.equal(await fsp.readFile(outPath, "utf8"), "seven b");
});

/** 手工构造单成员 zip（任意 compression method）——writeZipFromEntries 只产 method 0/8。 */
function makeZipWithMethod(name: string, method: number): Buffer {
	const nameBuf = Buffer.from(name, "utf8");
	const data = Buffer.from("AAAA", "utf8");
	const local = Buffer.alloc(30 + nameBuf.length);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0x800, 6);
	local.writeUInt16LE(method, 8);
	local.writeUInt32LE(0, 14); // crc（解压前不校验）
	local.writeUInt32LE(data.length, 18);
	local.writeUInt32LE(data.length, 22);
	local.writeUInt16LE(nameBuf.length, 26);
	nameBuf.copy(local, 30);
	const central = Buffer.alloc(46 + nameBuf.length);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0x800, 8);
	central.writeUInt16LE(method, 10);
	central.writeUInt32LE(0, 16);
	central.writeUInt32LE(data.length, 20);
	central.writeUInt32LE(data.length, 24);
	central.writeUInt16LE(nameBuf.length, 28);
	central.writeUInt32LE(0, 42); // local header offset
	nameBuf.copy(central, 46);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(central.length, 12);
	eocd.writeUInt32LE(local.length + data.length, 16);
	return Buffer.concat([local, data, central, eocd]);
}

test("F31（BRD-048）：不支持的 zip method——拒绝解压且不残留 0 字节目标文件", async (t) => {
	const dir = fixture(t);
	const zip = path.join(dir, "method12.zip");
	fs.writeFileSync(zip, makeZipWithMethod("evil.bin", 12));
	const outDir = path.join(dir, "out");
	await assert.rejects(extractZip(zip, outDir), /不支持的 zip 压缩方法：12/);
	// 业务断言：method 校验失败不得创建目标文件（0 字节残留与 fd 泄漏同源——写流已建立后抛错）。
	assert.equal(fs.readdirSync(outDir).length, 0, "不支持的 method 不得残留 0 字节目标文件");
});
