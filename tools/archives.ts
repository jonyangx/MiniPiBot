import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip, createInflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";
import { containsPath } from "../src/infra/workspaces.ts";
import { externalToolInstallHint, resolveExecutable } from "../src/infra/platform.ts";

const exec = promisify(execFile);

/** 有界限额：Pi 上防解压炸弹 / 防内存尖峰。 */
export interface ArchiveLimits {
	maxArchiveBytes: number;
	maxMembers: number;
	maxTotalUncompressed: number;
	maxMemberUncompressed: number;
	maxListEntries: number;
}

export const DEFAULT_LIMITS: ArchiveLimits = {
	maxArchiveBytes: 512 * 1024 * 1024,
	maxMembers: 20_000,
	maxTotalUncompressed: 512 * 1024 * 1024,
	maxMemberUncompressed: 64 * 1024 * 1024,
	maxListEntries: 500,
};

/* ---------------- CRC32（zip 规范要求） ---------------- */

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf: Buffer): number {
	let c = 0xFFFFFFFF;
	for (let i = 0; i < buf.length; i++) {
		// 不变量：i < buf.length ⇒ 字节必存在；表索引 & 0xFF 恒落在 256 项表内。
		// ?? 0 仅类型面兜底（不可达），且与旧 ToInt32(undefined)=0 的位运算语义恰好等价。
		const byte = buf[i] ?? 0;
		c = (CRC_TABLE[(c ^ byte) & 0xFF] ?? 0) ^ (c >>> 8);
	}
	return (c ^ 0xFFFFFFFF) >>> 0;
}

/* ---------------- 路径安全 ---------------- */

/** 归一化成员名并校验不逃逸 root（zip-slip 防护）。目录名返回不带尾斜杠的相对路径。 */
export function safeMemberPath(root: string, name: string): string {
	const normalized = name.replaceAll("\\", "/");
	if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) throw new Error(`压缩包含绝对路径成员：${name}`);
	const parts = normalized.split("/").filter((part) => part !== "" && part !== ".");
	if (!parts.length || parts.some((part) => part === "..")) throw new Error(`压缩包含不安全路径成员：${name}`);
	const resolved = path.resolve(root, ...parts);
	if (!containsPath(path.resolve(root), resolved)) throw new Error(`压缩包成员逃逸目标目录：${name}`);
	return resolved;
}

/* ---------------- ZIP 读取 ---------------- */

export interface ZipEntry {
	name: string;
	size: number;
	compressedSize: number;
	isDir: boolean;
}

interface ZipIndexEntry extends ZipEntry {
	method: number;
	localOffset: number;
}

async function readZipIndex(file: string, limits: ArchiveLimits): Promise<ZipIndexEntry[]> {
	const stat = await fsp.stat(file);
	if (!stat.isFile()) throw new Error("不是常规文件。");
	if (stat.size > limits.maxArchiveBytes) throw new Error(`压缩包超过 ${(limits.maxArchiveBytes / 1024 / 1024) | 0} MiB 上限。`);
	const fd = await fsp.open(file, "r");
	try {
		const tailSize = Math.min(stat.size, 66_560);
		const tail = Buffer.alloc(tailSize);
		await fd.read(tail, 0, tailSize, stat.size - tailSize);
		let eocd = -1;
		for (let i = tail.length - 22; i >= 0; i--) {
			if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
		}
		if (eocd < 0) throw new Error("不是有效的 zip（未找到目录结尾）。");
		const entries = tail.readUInt16LE(eocd + 10);
		const cdSize = tail.readUInt32LE(eocd + 12);
		const cdOffset = tail.readUInt32LE(eocd + 16);
		if (entries === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
			throw new Error("暂不支持 zip64 格式的大压缩包。");
		}
		if (entries > limits.maxMembers || cdSize > 4 * 1024 * 1024 || cdOffset + cdSize > stat.size - tailSize + eocd) {
			throw new Error("zip 目录超限或损坏。");
		}
		const cd = Buffer.alloc(cdSize);
		if ((await fd.read(cd, 0, cdSize, cdOffset)).bytesRead !== cdSize) throw new Error("zip 目录不完整。");
		const out: ZipIndexEntry[] = [];
		let pos = 0;
		for (let i = 0; i < entries; i++) {
			if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) throw new Error("zip 目录损坏。");
			const flags = cd.readUInt16LE(pos + 8);
			const method = cd.readUInt16LE(pos + 10);
			const size = cd.readUInt32LE(pos + 24);
			const compressedSize = cd.readUInt32LE(pos + 20);
			const nameLen = cd.readUInt16LE(pos + 28);
			const extraLen = cd.readUInt16LE(pos + 30);
			const commentLen = cd.readUInt16LE(pos + 32);
			const localOffset = cd.readUInt32LE(pos + 42);
			if (pos + 46 + nameLen + extraLen + commentLen > cd.length || localOffset + 30 + compressedSize > cdOffset) throw new Error("zip 成员越界。");
			const rawName = cd.subarray(pos + 46, pos + 46 + nameLen);
			const name = rawName.toString(flags & 0x800 ? "utf8" : "latin1");
			const extAttr = cd.readUInt32LE(pos + 38);
			out.push({ name, size, compressedSize, method, localOffset, isDir: name.endsWith("/") || Boolean(extAttr & 0x10) });
			pos += 46 + nameLen + extraLen + commentLen;
		}
		return out;
	} finally { await fd.close(); }
}

/** 列出 zip 成员（数量有界）。 */
export async function listZip(file: string, limits = DEFAULT_LIMITS): Promise<ZipEntry[]> {
	const entries = await readZipIndex(file, limits);
	if (entries.length > limits.maxMembers) throw new Error(`压缩包成员数超过 ${limits.maxMembers} 上限。`);
	return entries.slice(0, limits.maxListEntries).map(({ name, size, compressedSize, isDir }) => ({ name, size, compressedSize, isDir }));
}

/** 读取单个成员内容（整体入内存，限额 64 MiB；更大请用 extractZip）。 */
export async function readZipEntry(file: string, member: string, limits = DEFAULT_LIMITS): Promise<Buffer> {
	const entries = await readZipIndex(file, limits);
	const entry = entries.find((e) => e.name === member || e.name === `${member}/`);
	if (!entry) throw new Error(`压缩包内没有成员：${member}`);
	if (entry.isDir) throw new Error("目标是目录，请列出成员。");
	if (entry.size > limits.maxMemberUncompressed) throw new Error(`成员解压后超过 ${(limits.maxMemberUncompressed / 1024 / 1024) | 0} MiB 上限。`);
	const fd = await fsp.open(file, "r");
	try {
		const local = Buffer.alloc(30);
		await fd.read(local, 0, 30, entry.localOffset);
		if (local.readUInt32LE(0) !== 0x04034b50) throw new Error("zip 局部头损坏。");
		const nameLen = local.readUInt16LE(26);
		const extraLen = local.readUInt16LE(28);
		const dataStart = entry.localOffset + 30 + nameLen + extraLen;
		if (entry.compressedSize > limits.maxMemberUncompressed || dataStart + entry.compressedSize > (await fd.stat()).size) throw new Error("zip 成员超限或不完整。");
		if (entry.method !== 0 && entry.method !== 8) throw new Error(`不支持的 zip 压缩方法：${entry.method}`);
		const raw = Buffer.alloc(entry.compressedSize);
		if ((await fd.read(raw, 0, entry.compressedSize, dataStart)).bytesRead !== raw.length) throw new Error("zip 成员不完整。");
		const out = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
		if (out.length !== entry.size) throw new Error("zip 成员大小校验失败。");
		return out;
	} finally { await fd.close(); }
}

function limitCounter(limitBytes: number, label: string): Transform {
	let written = 0;
	return new Transform({
		transform(chunk: Buffer, _enc, callback) {
			written += chunk.length;
			if (written > limitBytes) {
				callback(new Error(`${label}超过 ${(limitBytes / 1024 / 1024) | 0} MiB 上限。`));
				return;
			}
			callback(null, chunk);
		},
	});
}

/** 解压 zip 到目录（流式，总量与单成员限额；敏感成员按子串跳过）。 */
export async function extractZip(
	file: string,
	destDir: string,
	limits = DEFAULT_LIMITS,
	sensitive: string[] = [],
): Promise<{ files: number; bytes: number; skipped: string[] }> {
	await fsp.mkdir(destDir, { recursive: true, mode: 0o700 });
	const entries = await readZipIndex(file, limits);
	if (entries.length > limits.maxMembers) throw new Error(`压缩包成员数超过 ${limits.maxMembers} 上限。`);
	const total = entries.reduce((sum, e) => sum + (e.isDir ? 0 : e.size), 0);
	if (total > limits.maxTotalUncompressed) throw new Error(`解压总量超过 ${(limits.maxTotalUncompressed / 1024 / 1024) | 0} MiB 上限。`);
	let files = 0;
	let bytes = 0;
	const skipped: string[] = [];
	for (const entry of entries) {
		const target = safeMemberPath(destDir, entry.name);
		if (entry.isDir) { await fsp.mkdir(target, { recursive: true }); continue; }
		const lower = entry.name.toLowerCase();
		if (sensitive.some((pat) => pat !== "" && lower.includes(pat.toLowerCase()))) { skipped.push(entry.name); continue; }
		await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
		// F31（BRD-048）：method 校验提前到 open/建写流之前——不支持的压缩方法在创建任何
		// 资源（fd、目标文件）前失败，不再泄漏 fd 或残留 0 字节目标文件。
		if (entry.method !== 0 && entry.method !== 8) throw new Error(`不支持的 zip 压缩方法：${entry.method}`);
		const fd = await fsp.open(file, "r");
		try {
			const local = Buffer.alloc(30);
			await fd.read(local, 0, 30, entry.localOffset);
			const nameLen = local.readUInt16LE(26);
			const extraLen = local.readUInt16LE(28);
			const start = entry.localOffset + 30 + nameLen + extraLen;
			const remainingBudget = Math.max(0, limits.maxTotalUncompressed - bytes);
			const memberLimit = Math.min(limits.maxMemberUncompressed, remainingBudget);
			const source = fd.createReadStream({ start, end: start + entry.compressedSize - 1, autoClose: false });
			const counter = limitCounter(memberLimit, `成员 ${entry.name} 解压后`);
			const dest = fs.createWriteStream(target, { mode: 0o600 });
			if (entry.method === 8) await pipeline(source, createInflateRaw(), counter, dest);
			else await pipeline(source, counter, dest);
			files++;
			bytes += (await fsp.stat(target)).size;
			if (bytes > limits.maxTotalUncompressed) {
				throw new Error(`解压总量超过 ${(limits.maxTotalUncompressed / 1024 / 1024) | 0} MiB 上限。`);
			}
			} finally { await fd.close(); }
	}
	return { files, bytes, skipped };
}

/* ---------------- ZIP 写入 ---------------- */

function dosTime(date: Date): { time: number; date: number } {
	return {
		time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
		date: (((date.getFullYear() - 1980) & 0x7f) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
	};
}

/** 从内存条目写 zip（测试与目录写入共用底层；单条 ≤64 MiB）。 */
export async function writeZipFromEntries(
	entries: Array<{ name: string; data: Buffer }>,
	outFile: string,
	limits = DEFAULT_LIMITS,
): Promise<{ files: number; bytes: number }> {
	if (entries.length > limits.maxMembers) throw new Error(`成员数超过 ${limits.maxMembers} 上限。`);
	if (entries.reduce((total, entry) => total + entry.data.length, 0) > limits.maxTotalUncompressed) throw new Error("源数据总量超过上限。");
	await fsp.mkdir(path.dirname(outFile), { recursive: true, mode: 0o700 });
	const handle = await fsp.open(outFile, "wx", 0o600);
	try {
		let offset = 0;
		const central: Buffer[] = [];
		const { time, date } = dosTime(new Date());
		for (const entry of entries) {
			const name = Buffer.from(entry.name, "utf8");
			if (entry.data.length > limits.maxMemberUncompressed) throw new Error(`成员 ${entry.name} 超过单成员上限。`);
			const deflated = deflateRawSync(entry.data);
			const useDeflate = deflated.length < entry.data.length;
			const payload = useDeflate ? deflated : entry.data;
			const method = useDeflate ? 8 : 0;
			const crc = crc32(entry.data);
			const local = Buffer.alloc(30 + name.length);
			local.writeUInt32LE(0x04034b50, 0);
			local.writeUInt16LE(20, 4);
			local.writeUInt16LE(0x800, 6);
			local.writeUInt16LE(method, 8);
			local.writeUInt16LE(time, 10);
			local.writeUInt16LE(date, 12);
			local.writeUInt32LE(crc, 14);
			local.writeUInt32LE(payload.length, 18);
			local.writeUInt32LE(entry.data.length, 22);
			local.writeUInt16LE(name.length, 26);
			name.copy(local, 30);
			await handle.write(local, null, offset);
			await handle.write(payload, null, offset + local.length);

			const head = Buffer.alloc(46);
			head.writeUInt32LE(0x02014b50, 0);
			head.writeUInt16LE(20, 4);
			head.writeUInt16LE(20, 6);
			head.writeUInt16LE(0x800, 8);
			head.writeUInt16LE(method, 10);
			head.writeUInt16LE(time, 12);
			head.writeUInt16LE(date, 14);
			head.writeUInt32LE(crc, 16);
			head.writeUInt32LE(payload.length, 20);
			head.writeUInt32LE(entry.data.length, 24);
			head.writeUInt16LE(name.length, 28);
			head.writeUInt32LE(offset, 42);
			central.push(head, name);
			offset += local.length + payload.length;
		}
		const cdOffset = offset;
		const cd = Buffer.concat(central);
		await handle.write(cd, null, offset);
		const eocd = Buffer.alloc(22);
		eocd.writeUInt32LE(0x06054b50, 0);
		eocd.writeUInt16LE(entries.length, 8);
		eocd.writeUInt16LE(entries.length, 10);
		eocd.writeUInt32LE(cd.length, 12);
		eocd.writeUInt32LE(cdOffset, 16);
		await handle.write(eocd, null, offset + cd.length);
		return { files: entries.length, bytes: offset + cd.length + 22 };
	} finally { await handle.close(); }
}

/** 递归收集常规源文件，拒绝链接、特殊文件和超限输入。 */
export async function collectArchiveSources(source: string, outFile: string, limits = DEFAULT_LIMITS): Promise<Array<{ name: string; abs: string; size: number }>> {
	const out: Array<{ name: string; abs: string; size: number }> = [];
	let total = 0;
	const walk = async (current: string, prefix: string): Promise<void> => {
		const entries = await fsp.readdir(current, { withFileTypes: true });
		for (const entry of entries) {
			if (out.length >= limits.maxMembers) throw new Error(`文件数超过 ${limits.maxMembers} 上限。`);
			const abs = path.join(current, entry.name);
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (path.resolve(abs) === path.resolve(outFile)) continue;
			if (entry.isDirectory()) {
				out.push({ name: `${rel}/`, abs, size: 0 });
				await walk(abs, rel);
			} else {
				const stat = await fsp.lstat(abs);
				if (!stat.isFile() || stat.nlink !== 1) throw new Error("打包目录不能包含链接或特殊文件。");
				if (stat.size > limits.maxMemberUncompressed) throw new Error("源文件超过单成员上限。");
				total += stat.size;
				if (total > limits.maxTotalUncompressed) throw new Error(`源数据总量超过 ${(limits.maxTotalUncompressed / 1024 / 1024) | 0} MiB 上限。`);
				out.push({ name: rel, abs, size: stat.size });
			}
		}
	};
	const stat = await fsp.lstat(source);
	if (stat.isDirectory()) await walk(source, "");
	else if (stat.isFile() && stat.nlink === 1) {
		if (stat.size > Math.min(limits.maxMemberUncompressed, limits.maxTotalUncompressed)) throw new Error("源文件超过单成员上限。");
		out.push({ name: path.basename(source), abs: source, size: stat.size });
	} else throw new Error("源必须是文件或目录。");
	return out;
}

/** 压缩文件/目录为 zip。 */
export async function writeZip(source: string, outFile: string, limits = DEFAULT_LIMITS): Promise<{ files: number; bytes: number }> {
	const sources = await collectArchiveSources(source, outFile, limits);
	const entries: Array<{ name: string; data: Buffer }> = [];
	for (const item of sources) {
		if (item.name.endsWith("/")) { entries.push({ name: item.name, data: Buffer.alloc(0) }); continue; }
		entries.push({ name: item.name, data: await fsp.readFile(item.abs) });
	}
	return writeZipFromEntries(entries, outFile, limits);
}

/* ---------------- GZIP ---------------- */

/** 解压 .gz 到 destDir（流式限额；返回输出文件路径）。 */
export async function gunzipFile(src: string, destDir: string, limits = DEFAULT_LIMITS): Promise<{ outPath: string; bytes: number }> {
	await fsp.mkdir(destDir, { recursive: true, mode: 0o700 });
	const base = path.basename(src).replace(/\.t?gz$|\.gzip$/i, "");
	const outPath = path.join(destDir, base || "decompressed");
	const handle = await fsp.open(outPath, "wx", 0o600);
	try {
		await pipeline(fs.createReadStream(src), createGunzip(), limitCounter(limits.maxTotalUncompressed, "解压总量"), handle.createWriteStream());
		return { outPath, bytes: (await fsp.stat(outPath)).size };
	} catch (error) {
		await fsp.rm(outPath, { force: true });
		throw error;
	} finally { await handle.close(); }
}

/** 压缩单个文件为 .gz。 */
export async function gzipFile(src: string, outFile: string): Promise<{ bytes: number }> {
	await fsp.mkdir(path.dirname(outFile), { recursive: true, mode: 0o700 });
	await pipeline(fs.createReadStream(src), createGzip(), fs.createWriteStream(outFile, { flags: "wx", mode: 0o600 }));
	const stat = await fsp.stat(outFile);
	return { bytes: stat.size };
}

/* ---------------- TAR（tar / tar.gz 的内层） ---------------- */

export interface TarEntry {
	name: string;
	size: number;
	isDir: boolean;
}

function octal(buf: Buffer, start: number, length: number): number {
	const text = buf.subarray(start, start + length).toString("latin1").replace(/\0.*$/, "").trim();
	return text ? parseInt(text, 8) || 0 : 0;
}

async function* tarEntries(file: string, limits: ArchiveLimits): AsyncGenerator<{ header: TarEntry; dataOffset: number; longName?: string }> {
	const stat = await fsp.stat(file);
	if (stat.size > limits.maxArchiveBytes) throw new Error(`tar 超过 ${(limits.maxArchiveBytes / 1024 / 1024) | 0} MiB 上限。`);
	const fd = await fsp.open(file, "r");
	try {
		const header = Buffer.alloc(512);
		let pos = 0;
		let pendingLongName: string | undefined;
		let count = 0;
		for (;;) {
			const { bytesRead } = await fd.read(header, 0, 512, pos);
			if (bytesRead < 512) return;
			if (header.subarray(0, 512).every((b) => b === 0)) return;
			const size = octal(header, 124, 12);
			const type = String.fromCharCode(header[156] || 0x30);
			const magic = header.subarray(257, 262).toString("latin1");
			let name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
			if (magic === "ustar") {
				const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
				if (prefix) name = `${prefix}/${name}`;
			}
			const dataOffset = pos + 512;
			const padded = size + ((512 - (size % 512)) % 512);
			pos = dataOffset + padded;
			count++;
			if (count > limits.maxMembers) throw new Error(`tar 成员数超过 ${limits.maxMembers} 上限。`);
			if (type === "L") {
				// GNU LongName 长度硬上限 64 KiB 且不可越过归档实际长度（防恶意 8GiB size 触发 Buffer.alloc OOM）。
				if (size <= 0 || size > 64 * 1024 || dataOffset + size > stat.size) {
					throw new Error(`tar 长文件名段大小异常（${size}B），拒绝解析。`);
				}
				const data = Buffer.alloc(size);
				await fd.read(data, 0, size, dataOffset);
				pendingLongName = data.toString("utf8").replace(/\0.*$/, "");
				continue;
			}
			if (type === "x" || type === "g") { pendingLongName = undefined; continue; }
			if (pendingLongName !== undefined) { name = pendingLongName; pendingLongName = undefined; }
			const isDir = type === "5" || name.endsWith("/");
			if (type !== "0" && type !== "\0" && type !== "5") continue;
			yield { header: { name, size, isDir }, dataOffset, };
		}
	} finally { await fd.close(); }
}

export async function listTar(file: string, limits = DEFAULT_LIMITS): Promise<TarEntry[]> {
	const out: TarEntry[] = [];
	for await (const { header } of tarEntries(file, limits)) out.push(header);
	if (out.length > limits.maxMembers) throw new Error(`tar 成员数超过 ${limits.maxMembers} 上限。`);
	return out.slice(0, limits.maxListEntries);
}

export async function extractTar(file: string, destDir: string, limits = DEFAULT_LIMITS, sensitive: string[] = [], only?: string): Promise<{ files: number; bytes: number; skipped: string[] }> {
	await fsp.mkdir(destDir, { recursive: true, mode: 0o700 });
	let files = 0;
	let bytes = 0;
	const skipped: string[] = [];
	let total = 0;
	for await (const { header, dataOffset } of tarEntries(file, limits)) {
		if (only && header.name !== only && header.name !== `${only}/`) continue;
		total += header.isDir ? 0 : header.size;
		if (total > limits.maxTotalUncompressed) throw new Error(`解压总量超过 ${(limits.maxTotalUncompressed / 1024 / 1024) | 0} MiB 上限。`);
		// BRD-047 F27：单成员上限在解压前校验（与 extractZip 口径对齐——旧实现只查总量，
		// 单个成员可直落盘 512MB 绕过文档化 64MiB 成员限额）。
		if (!header.isDir && header.size > limits.maxMemberUncompressed) {
			throw new Error(`成员 ${header.name} 解压后超过 ${(limits.maxMemberUncompressed / 1024 / 1024) | 0} MiB 单成员上限。`);
		}
		const target = safeMemberPath(destDir, header.name);
		if (header.isDir) { await fsp.mkdir(target, { recursive: true }); continue; }
		const lower = header.name.toLowerCase();
		if (sensitive.some((pat) => pat !== "" && lower.includes(pat.toLowerCase()))) { skipped.push(header.name); continue; }
		await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
		if (header.size === 0) {
			await fsp.writeFile(target, "", { mode: 0o600 });
			files++;
			continue;
		}
		const fd = await fsp.open(file, "r");
		try {
			const source = fd.createReadStream({ start: dataOffset, end: dataOffset + header.size - 1, autoClose: false });
			await pipeline(source, fs.createWriteStream(target, { mode: 0o600 }));
			files++;
			bytes += header.size;
		} finally { await fd.close(); }
	}
	return { files, bytes, skipped };
}

/* ---------------- 7Z（复用 p7zip 二进制） ---------------- */

let cached7z: string | null | undefined;

async function resolve7z(): Promise<string | null> {
	if (cached7z !== undefined) return cached7z;
	for (const candidate of ["7zz", "7z", "7za", "7zr"]) {
		let cmd = candidate;
		try {
			cmd = resolveExecutable(candidate).cmd;
		} catch {
			continue;
		}
		try {
			await exec(cmd, [], { timeout: 5_000, windowsHide: true });
			cached7z = cmd;
			return cmd;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") { cached7z = cmd; return cmd; }
		}
	}
	cached7z = null;
	return null;
}

function require7z(): Promise<string> {
	return resolve7z().then((bin) => {
		if (!bin) throw new Error(`未找到 7z 命令行工具。${externalToolInstallHint("7z")}。`);
		return bin;
	});
}

export async function has7z(): Promise<boolean> {
	return (await resolve7z()) !== null;
}

interface SevenEntry { name: string; size: number; isDir: boolean }

async function listSeven(file: string, limits = DEFAULT_LIMITS): Promise<SevenEntry[]> {
	const bin = await require7z();
	const stat = await fsp.stat(file);
	if (!stat.isFile() || stat.size > limits.maxArchiveBytes) throw new Error("7z 文件超过大小上限或不是常规文件。");
	const { stdout } = await exec(bin, ["l", "-t7z", "-slt", "-ba", "-p", "--", file], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
	const entries: SevenEntry[] = [];
	let current: Partial<SevenEntry> = {};
	for (const line of stdout.split(/\r?\n/)) {
		const match = /^(Path|Size|Folder|Attributes)\s*=\s*(.*)$/.exec(line);
		if (!match) continue;
		const [, key, value] = match;
		// 捕获组 (key)(value) 非可选：匹配成功必为 string；undefined 为不可达防御分支（跳过该行）。
		if (key === undefined || value === undefined) continue;
		if (key === "Path") {
			if (current.name !== undefined) entries.push({ name: current.name, size: current.size ?? 0, isDir: Boolean(current.isDir) });
			current = { name: value.trim() };
		} else if (key === "Size") current.size = Number(value) || 0;
		else if (key === "Folder") current.isDir = value.trim() === "+";
		else if (key === "Attributes" && /\bD\b/.test(value)) current.isDir = true;
	}
	if (current.name !== undefined) entries.push({ name: current.name, size: current.size ?? 0, isDir: Boolean(current.isDir) });
	if (entries.length > limits.maxMembers) throw new Error(`压缩包成员数超过 ${limits.maxMembers} 上限。`);
	const sum = entries.reduce((acc, e) => acc + (e.isDir ? 0 : e.size), 0);
	if (sum > limits.maxTotalUncompressed) throw new Error(`解压总量超过 ${(limits.maxTotalUncompressed / 1024 / 1024) | 0} MiB 上限。`);
	return entries;
}

export async function list7z(file: string, limits = DEFAULT_LIMITS): Promise<Array<{ name: string; size: number; isDir: boolean }>> {
	return listSeven(file, limits);
}

async function readSevenEntry(file: string, entry: SevenEntry, maxBytes: number): Promise<Buffer> {
	const bin = await require7z();
	if (entry.isDir || entry.size > maxBytes) throw new Error("7z 成员是目录或超过单成员上限。");
	const { stdout } = await exec(bin, ["x", "-t7z", "-so", "-spd", "-mmt1", "-y", "-p", "--", file, entry.name],
		{ timeout: 20_000, maxBuffer: Math.max(1024, Math.min(maxBytes, entry.size + 1)), encoding: "buffer", windowsHide: true });
	if (stdout.length !== entry.size) throw new Error("7z 成员大小校验失败。");
	return stdout;
}

export async function read7zMember(file: string, member: string, limits = DEFAULT_LIMITS): Promise<Buffer> {
	const entries = await listSeven(file, limits);
	const matches = entries.filter((entry) => entry.name === member);
	if (matches.length !== 1) throw new Error(`压缩包中没有唯一匹配的成员：${member}`);
	const match = matches[0];
	// 不变量：上方唯一匹配校验（length !== 1 已抛）⇒ 恰一元素；缺元素为不可达防御分支，走同款错误。
	if (!match) throw new Error(`压缩包中没有唯一匹配的成员：${member}`);
	return readSevenEntry(file, match, limits.maxMemberUncompressed);
}

export async function extract7z(file: string, destDir: string, limits = DEFAULT_LIMITS, sensitive: string[] = []): Promise<{ files: number; bytes: number; skipped: string[] }> {
	const entries = await listSeven(file, limits);
	const targets = entries.map((entry) => safeMemberPath(destDir, entry.name));
	await fsp.mkdir(destDir, { mode: 0o700 });
	try {
		let bytes = 0;
		let files = 0;
		const skipped: string[] = [];
		for (const [index, entry] of entries.entries()) {
			if (entry.isDir) continue;
			if (sensitive.some((pattern) => pattern && entry.name.toLowerCase().includes(pattern.toLowerCase()))) { skipped.push(entry.name); continue; }
			const target = targets[index];
			// 不变量：targets 由 entries.map 生成，index 来自同一数组的 entries() ⇒ 必定义；
			// 缺失为不可达防御分支，抛错走既有 catch（清理 destDir 后重抛）路径。
			if (target === undefined) throw new Error(`压缩包成员目标缺失：${entry.name}`);
			const data = await readSevenEntry(file, entry, Math.min(limits.maxMemberUncompressed, limits.maxTotalUncompressed - bytes));
			await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
			await fsp.writeFile(target, data, { flag: "wx", mode: 0o600 });
			bytes += data.length;
			files++;
		}
		return { files, bytes, skipped };
	} catch (error) {
		await fsp.rm(destDir, { recursive: true, force: true });
		throw error;
	}
}

export async function pack7z(source: string, outFile: string): Promise<{ files: number }> {
	const bin = await require7z();
	await fsp.mkdir(path.dirname(outFile), { recursive: true, mode: 0o700 });
	await exec(bin, ["a", "-t7z", "-mmt1", "-mx3", "-snl", "--", outFile, path.basename(source)],
		{ cwd: path.dirname(source), timeout: 30_000, killSignal: "SIGKILL", windowsHide: true });
	return { files: 1 };
}

/** Save one named member into a newly created directory. */
export async function extract7zMember(file: string, member: string, destDir: string): Promise<{ outPath: string }> {
	const outPath = safeMemberPath(destDir, member);
	const contents = await read7zMember(file, member);
	await fsp.mkdir(destDir, { mode: 0o700 });
	try {
		await fsp.mkdir(path.dirname(outPath), { recursive: true, mode: 0o700 });
		await fsp.writeFile(outPath, contents, { flag: "wx", mode: 0o600 });
		return { outPath };
	} catch (error) {
		await fsp.rm(destDir, { recursive: true, force: true });
		throw error;
	}
}
