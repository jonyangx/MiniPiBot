import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { writeJsonDurable } from "../config/durable-write.ts";
import { validateConfigJson } from "../config/runtime-config.ts";
import { restrictToOwner, safeOpenNoFollow, syncDirIfSupported } from "../infra/platform.ts";

const ROOT_FILES = new Set([
	"config.json", "pairings.json", "jobs.json", "jobs.yaml", "scheduled-workflows.json",
	"skill-versions.json", "skill-proposals.json", "projects.json", "watches.json", "task-history.json",
	"SOUL.md", "hooks.json", "workspaces.json", "sandbox.json", "commitments.json", "evolution.jsonl",
	"orca-bridge.json", "health.json", "task-performance.json", "task-reflection.json", "approval-stats.json",
]);
const ROOT_DIRS = new Set([
	"skills", "memories", "coding-experiences", "sessions",
	"corrections", "panel", "tasks", "coding-tasks", "shell-tasks",
]);
const CREDENTIALS = [".pi/auth.json", "models.json"];
const VAULT = "credentials.enc";
const ID = /^\d{13}-[a-f0-9]{12}$/;
const MAX_FILES = 10_000;
const MAX_MANIFEST = 4 * 1024 * 1024;
const MAX_CREDENTIALS = 4 * 1024 * 1024;

interface Entry {
	name: string;
	size: number;
	sha256: string;
}

interface Manifest {
	version: 1;
	id: string;
	files: Entry[];
}

function validName(name: string): boolean {
	if (!name || name.length > 1024 || /[\\:\0-\x1f]/.test(name)) return false;
	const parts = name.split("/");
	if (parts.length === 1) return ROOT_FILES.has(name) || name === VAULT;
	return ROOT_DIRS.has(parts[0]!) && parts.every(part => part && !part.startsWith(".") && !part.endsWith(".")
		&& part.trim() === part && !/^(?:auth|credentials|secrets)\.json$/i.test(part));
}

function existingFile(root: string, name: string): string {
	let current = root;
	for (const part of name.split("/")) {
		current = path.join(current, part);
		const stat = fs.lstatSync(current);
		if (stat.isSymbolicLink() || (current === path.join(root, name) ? !stat.isFile() : !stat.isDirectory())) {
			throw new Error("备份路径包含链接或非普通文件");
		}
	}
	return current;
}

function readSmall(root: string, name: string, limit: number): Buffer {
	const fd = safeOpenNoFollow(existingFile(root, name), fs.constants.O_RDONLY);
	try {
		if (fs.fstatSync(fd).size > limit) throw new Error("备份元数据或凭据超出容量上限");
		const data = fs.readFileSync(fd);
		if (data.length > limit) throw new Error("备份文件在读取期间发生变化");
		return data;
	} finally {
		fs.closeSync(fd);
	}
}

function writePrivate(file: string, data: Buffer): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, data, { flag: "wx", mode: 0o600, flush: true });
}

function transfer(root: string, name: string, target?: string): Entry {
	const fd = safeOpenNoFollow(existingFile(root, name), fs.constants.O_RDONLY);
	let output: number | undefined;
	try {
		const before = fs.fstatSync(fd);
		if (!before.isFile()) throw new Error("备份只支持普通文件");
		if (target) {
			const dest = path.join(target, name);
			fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
			output = fs.openSync(dest, "wx", 0o600);
		}
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let size = 0;
		for (;;) {
			const n = fs.readSync(fd, chunk);
			if (!n) break;
			size += n;
			hash.update(chunk.subarray(0, n));
			if (output !== undefined) {
				let offset = 0;
				while (offset < n) {
					const written = fs.writeSync(output, chunk, offset, n - offset);
					if (!written) throw new Error("备份文件写入未完成");
					offset += written;
				}
			}
		}
		const after = fs.fstatSync(fd);
		if (before.size !== size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
			throw new Error("备份期间文件发生变化，请停止服务后重试");
		}
		if (output !== undefined) fs.fsyncSync(output);
		return { name, size, sha256: hash.digest("hex") };
	} finally {
		if (output !== undefined) fs.closeSync(output);
		fs.closeSync(fd);
	}
}

function vaultKey(salt: Buffer): Buffer {
	const passphrase = process.env.MINIPIBOT_BACKUP_PASSPHRASE;
	if (!passphrase) throw new Error("请设置 MINIPIBOT_BACKUP_PASSPHRASE 以处理加密凭据");
	return scryptSync(passphrase, salt, 32);
}

function sealCredentials(root: string, stage: string): void {
	const items: Record<string, string> = {};
	for (const name of CREDENTIALS) {
		if (fs.existsSync(path.join(root, name))) items[name] = readSmall(root, name, MAX_CREDENTIALS).toString("base64");
	}
	if (!Object.keys(items).length) throw new Error("未找到可备份的模型凭据");
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", vaultKey(salt), iv);
	const encrypted = Buffer.concat([cipher.update(JSON.stringify(items)), cipher.final()]);
	writePrivate(path.join(stage, VAULT), Buffer.concat([salt, iv, cipher.getAuthTag(), encrypted]));
}

function openCredentials(root: string, target?: string): void {
	const data = readSmall(root, VAULT, MAX_CREDENTIALS * 3);
	const decipher = createDecipheriv("aes-256-gcm", vaultKey(data.subarray(0, 16)), data.subarray(16, 28));
	decipher.setAuthTag(data.subarray(28, 44));
	const items = JSON.parse(Buffer.concat([decipher.update(data.subarray(44)), decipher.final()]).toString("utf8")) as Record<string, string>;
	for (const name of CREDENTIALS) {
		if (typeof items[name] === "string" && target) writePrivate(path.join(target, name), Buffer.from(items[name], "base64"));
	}
}

function publish(dir: string, build: (stage: string) => void): void {
	const parent = path.dirname(dir);
	if (fs.existsSync(dir)) throw new Error("目标已存在，请指定新目录");
	const stage = fs.mkdtempSync(path.join(parent, ".mpb-backup-"));
	try {
		restrictToOwner(stage, { dir: true });
		build(stage);
		syncDirIfSupported(stage);
		if (fs.existsSync(dir)) throw new Error("目标已存在，请指定新目录");
		fs.renameSync(stage, dir);
		syncDirIfSupported(parent);
	} catch (error) {
		fs.rmSync(stage, { recursive: true, force: true });
		throw error;
	}
}

function summary(manifest: Manifest) {
	return { id: manifest.id, files: manifest.files.length, bytes: manifest.files.reduce((n, file) => n + file.size, 0),
		encrypted: manifest.files.some(file => file.name === VAULT) };
}

export function createBackup(stateDir: string, directory: string, options: { sessions?: boolean; credentials?: boolean } = {}) {
	const root = fs.realpathSync(stateDir);
	const target = path.resolve(directory);
	const insideData = (dest: string) => dest === root || ROOT_DIRS.has(path.relative(root, dest).split(path.sep)[0]!);
	if (insideData(target)) throw new Error("备份目录请放在数据目录之外或使用默认 backups 目录");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const dest = fs.realpathSync(directory);
	if (insideData(dest)) {
		throw new Error("备份目录请放在数据目录之外或使用默认 backups 目录");
	}
	const id = Date.now() + "-" + randomBytes(6).toString("hex");
	const manifest: Manifest = { version: 1, id, files: [] };
	publish(path.join(dest, id), stage => {
		const add = (name: string) => {
			if (manifest.files.length >= MAX_FILES) throw new Error("备份文件数量超限");
			manifest.files.push(transfer(root, name, stage));
		};
		const walk = (name: string) => {
			if (name.includes("/") && !validName(name)) return;
			const file = path.join(root, name);
			const stat = fs.lstatSync(file, { throwIfNoEntry: false });
			if (!stat) return;
			if (stat.isSymbolicLink()) throw new Error("备份路径包含符号链接");
			if (stat.isDirectory()) {
				for (const child of fs.readdirSync(file)) walk(name + "/" + child);
			} else if (validName(name)) add(name);
		};
		for (const name of ROOT_FILES) if (fs.existsSync(path.join(root, name))) add(name);
		for (const name of ROOT_DIRS) if (name !== "sessions" || options.sessions) walk(name);
		if (options.credentials) {
			sealCredentials(root, stage);
			manifest.files.push(transfer(stage, VAULT));
		}
		if (!manifest.files.length) throw new Error("没有可备份的数据");
		if (validateConfigJson(stage).length) throw new Error("备份中的 config.json 校验失败");
		const file = path.join(stage, "manifest.json");
		if (writeJsonDurable(file, manifest).kind !== "committed" || fs.statSync(file).size > MAX_MANIFEST) {
			throw new Error("备份清单写入失败或超限");
		}
	});
	return summary(manifest);
}

function loadManifest(directory: string, id: string): Manifest {
	if (!ID.test(id)) throw new Error("备份编号无效");
	const root = path.join(fs.realpathSync(directory), id);
	if (!fs.lstatSync(root).isDirectory()) throw new Error("备份目录无效");
	const doc = JSON.parse(readSmall(root, "manifest.json", MAX_MANIFEST).toString("utf8")) as Manifest;
	if (doc?.version !== 1 || doc.id !== id || !Array.isArray(doc.files) || !doc.files.length || doc.files.length > MAX_FILES) {
		throw new Error("备份清单版本或格式无效");
	}
	const seen = new Set<string>();
	for (const entry of doc.files) {
		if (!entry || typeof entry.name !== "string" || !validName(entry.name) || seen.has(entry.name.toLowerCase())
			|| !Number.isSafeInteger(entry.size) || entry.size < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
			throw new Error("备份清单条目无效");
		}
		seen.add(entry.name.toLowerCase());
	}
	return doc;
}

export function listBackups(directory: string) {
	if (!fs.existsSync(directory)) return [];
	return fs.readdirSync(directory).filter(id => ID.test(id)).sort().reverse().map(id => {
		try { return summary(loadManifest(directory, id)); }
		catch { return { id, invalid: true }; }
	});
}

export function restoreBackup(directory: string, id: string, target?: string) {
	const manifest = loadManifest(directory, id);
	const root = path.join(fs.realpathSync(directory), id);
	const verify = (stage?: string) => {
		for (const expected of manifest.files) {
			const actual = transfer(root, expected.name, expected.name === VAULT ? undefined : stage);
			if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) throw new Error("备份内容校验失败");
		}
		if (summary(manifest).encrypted) openCredentials(root, stage);
		if (manifest.files.some(file => file.name === "config.json") && validateConfigJson(stage ?? root).length) {
			throw new Error("备份配置版本不兼容");
		}
	};
	if (target) publish(path.resolve(target), verify);
	else verify();
	return summary(manifest);
}
