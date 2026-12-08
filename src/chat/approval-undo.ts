import fs from "node:fs";
import path from "node:path";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

/**
 * BRD-014 R6.3 / D7：审批撤销快照。
 *
 * 可撤销范围刻意收窄（D7）：只覆盖**工作区内文件操作**——批准执行删除/覆盖写类命令前，
 * 把影响预览列出的已存在文件复制到 `<stateDir>/tmp/approval-undo/<id>/`（0600），
 * 执行后 10 分钟内 `/undo <编号>` 恢复；新建文件记录在案，撤销时删除。
 * 系统级操作（服务、包管理）不承诺撤销（卡片按 assessRisk.reversible 标注「不可逆」）。
 *
 * 有界（低资源约束）：单快照 ≤200 文件 / 20MB；总量 ≤50MB；TTL 10 分钟；
 * 位于 stateDir/tmp 下——纳入既有每日 tmp-cleanup，不新增常驻写盘点。
 */

export interface UndoFileRecord {
	/** 工作区内相对路径。 */
	rel: string;
	/** 备份文件名（快照目录内）。 */
	backup: string;
	/** 执行前文件是否已存在（false = 本次新建，撤销时删除）。 */
	existed: boolean;
}

export interface UndoEntry {
	id: string;
	chatKey: string;
	seq: number;
	command: string;
	workspaceRoot: string;
	createdAt: number;
	files: UndoFileRecord[];
	/** 快照占用字节（总量预算用）。 */
	bytes: number;
}

export interface ApprovalUndoOptions {
	stateDir: string;
	now?: () => number;
	ttlMs?: number;
	maxFilesPerEntry?: number;
	maxBytesPerEntry?: number;
	maxTotalBytes?: number;
	maxEntries?: number;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_FILES_PER_ENTRY = 200;
const DEFAULT_MAX_BYTES_PER_ENTRY = 20 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 24;

/** 快照 id（文件系统安全：sanitize 后的 chatKey + 序号）。 */
export function undoEntryId(chatKey: string, seq: number): string {
	const safe = chatKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60);
	return `${safe}-${seq}-${Date.now().toString(36)}`;
}

/**
 * 有界枚举目录下的常规文件（相对 root 的 POSIX 路径；封顶 cap、深度封顶 8）。
 * 供执行前后的「新建文件」差集扫描使用（recordCreated 接线，评审修复 2026-12）；
 * symlink 不跟随（防循环/越界）。
 */
export function listWorkspaceFilesUnder(root: string, relDir: string, cap = 200): string[] {
	const results: string[] = [];
	const walk = (rel: string, depth: number): void => {
		if (results.length >= cap || depth > 8) return;
		let entries: fs.Dirent[] = [];
		try { entries = fs.readdirSync(path.resolve(root, rel || "."), { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			if (results.length >= cap) return;
			if (e.isSymbolicLink()) continue;
			const childRel = rel ? `${rel}/${e.name}` : e.name;
			if (e.isFile()) { results.push(childRel); continue; }
			if (e.isDirectory()) walk(childRel, depth + 1);
		}
	};
	walk(relDir, 0);
	return results;
}

export class ApprovalUndoStore {
	private readonly now: () => number;
	private readonly ttlMs: number;
	private readonly maxFilesPerEntry: number;
	private readonly maxBytesPerEntry: number;
	private readonly maxTotalBytes: number;
	private readonly maxEntries: number;
	private readonly stateDir: string;
	private readonly entries = new Map<string, UndoEntry>();

	constructor(opts: ApprovalUndoOptions) {
		this.stateDir = opts.stateDir;
		this.now = opts.now ?? Date.now;
		this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
		this.maxFilesPerEntry = opts.maxFilesPerEntry ?? DEFAULT_MAX_FILES_PER_ENTRY;
		this.maxBytesPerEntry = opts.maxBytesPerEntry ?? DEFAULT_MAX_BYTES_PER_ENTRY;
		this.maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
		this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
	}

	private undoDir(): string { return path.join(this.stateDir, "tmp", "approval-undo"); }

	/** 执行前快照（只复制已存在的文件；返回 entry id，失败返回 undefined——快照失败不阻塞执行）。 */
	snapshot(chatKey: string, seq: number, command: string, workspaceRoot: string, affectedRelPaths: string[]): string | undefined {
		if (!affectedRelPaths.length) return undefined;
		const id = undoEntryId(chatKey, seq);
		const dir = path.join(this.undoDir(), id);
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		} catch (err) {
			log.warn("[approval-undo] mkdir failed:", (err as Error).message);
			return undefined;
		}
		// 展开目录目标为工作区内常规文件清单（rm -rf subdir 可恢复子文件）。
		const expanded: string[] = [];
		const seen = new Set<string>();
		const pushRel = (r: string): void => { if (!seen.has(r)) { seen.add(r); expanded.push(r); } };
		for (const rel of affectedRelPaths) {
			const safe = resolveSafeWorkspacePath(workspaceRoot, rel);
			if (!safe) continue;
			let st: fs.Stats | undefined;
			try { st = fs.lstatSync(safe.abs); } catch { /* 不存在 */ }
			if (st?.isDirectory()) {
				for (const child of listWorkspaceFilesUnder(workspaceRoot, safe.relInside, this.maxFilesPerEntry)) pushRel(child);
			} else {
				pushRel(safe.relInside);
			}
		}
		const files: UndoFileRecord[] = [];
		let bytes = 0;
		for (const rel of expanded) {
			if (files.length >= this.maxFilesPerEntry || bytes >= this.maxBytesPerEntry) break;
			const safe = resolveSafeWorkspacePath(workspaceRoot, rel);
			if (!safe) continue;
			let st: fs.Stats | undefined;
			try { st = fs.lstatSync(safe.abs); } catch { /* 不存在 = 本次新建：记录 created，撤销时删除 */ }
			if (st && !st.isFile()) continue;
			if (!st) {
				files.push({ rel: safe.relInside, backup: "", existed: false });
				continue;
			}
			const backup = `${files.filter((f) => f.existed).length}.bin`;
			try {
				fs.copyFileSync(safe.abs, path.join(dir, backup));
				files.push({ rel: safe.relInside, backup, existed: true });
				bytes += st.size;
			} catch (err) {
				log.warn("[approval-undo] copy failed:", safe.relInside, (err as Error).message);
			}
		}
		if (!files.length) {
			// 没有已存在的文件可快照——仍记录 entry（撤销 = 删除本次新建文件）
			try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
			const entry: UndoEntry = { id, chatKey, seq, command, workspaceRoot, createdAt: this.now(), files: [], bytes: 0 };
			this.entries.set(id, entry);
			this.enforceLimits();
			return id;
		}
		const entry: UndoEntry = { id, chatKey, seq, command, workspaceRoot, createdAt: this.now(), files, bytes };
		this.entries.set(id, entry);
		this.enforceLimits();
		return id;
	}

	/** /undo：恢复快照（已存在文件回写原内容；本次新建文件删除）。返回回执文案。 */
	undo(id: string): string {
		const entry = this.entries.get(id);
		if (!entry) return `${ICON.warn} 未找到可撤销记录（${id}）。撤销窗口为 10 分钟，且只覆盖工作区文件操作。`;
		if (this.now() - entry.createdAt > this.ttlMs) {
			this.discard(id);
			return `${ICON.warn} 撤销窗口已过（10 分钟），快照已清理。请用工作区 git 恢复（如 git checkout / git clean）。`;
		}
		const dir = path.join(this.undoDir(), id);
		let restored = 0;
		let deleted = 0;
		try {
			for (const file of entry.files) {
				if (!file.existed) continue; // 本次新建：deleteCreated 处理，无备份可回写
				const safe = resolveSafeWorkspacePath(entry.workspaceRoot, file.rel);
				if (!safe) throw new Error(`拒绝恢复越界或符号链接路径：${file.rel}`);
				if (!ensureSafeParentDir(entry.workspaceRoot, safe.abs)) throw new Error(`拒绝创建不安全父目录：${file.rel}`);
				fs.copyFileSync(path.join(dir, file.backup), safe.abs);
				restored++;
			}
			deleted = this.deleteCreated(entry);
			fs.rmSync(dir, { recursive: true, force: true });
		} catch (err) {
			log.warn("[approval-undo] restore failed:", (err as Error).message);
			return `${ICON.error} 撤销失败：${(err as Error).message.slice(0, 160)}。请用工作区 git 手工核对。`;
		}
		this.entries.delete(id);
		return `${ICON.ok} 已撤销：恢复 ${restored} 个文件${deleted ? `、删除 ${deleted} 个本次新建文件` : ""}（工作区 ${entry.workspaceRoot}）。`;
	}

	/** 撤销 id 反查（/undo <序号> 用）：同 chatKey+seq 最近一条未过期 entry。 */
	findBySeq(chatKey: string, seq: number): UndoEntry | undefined {
		this.sweep();
		let best: UndoEntry | undefined;
		for (const entry of this.entries.values()) {
			if (entry.chatKey !== chatKey || entry.seq !== seq) continue;
			if (!best || entry.createdAt > best.createdAt) best = entry;
		}
		return best;
	}

	/** 记录「本次新建」文件（快照时不存在的受影响路径 + 执行后补记的新建文件）：撤销时删除。 */
	recordCreated(id: string, createdRelPaths: string[]): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		const capacity = Math.max(0, this.maxFilesPerEntry - entry.files.length);
		for (const rel of createdRelPaths.slice(0, capacity)) {
			entry.files.push({ rel, backup: "", existed: false });
		}
	}

	/** TTL 清理（60s sweeper 调用）。 */
	sweep(): void {
		const now = this.now();
		for (const [id, entry] of this.entries) {
			if (now - entry.createdAt > this.ttlMs) this.discard(id);
		}
	}

	/** 会话清空联动：丢弃全部快照。 */
	clear(): void {
		for (const id of [...this.entries.keys()]) this.discard(id);
	}

	private deleteCreated(entry: UndoEntry): number {
		let deleted = 0;
		for (const file of entry.files) {
			if (file.existed || !file.rel) continue;
			const safe = resolveSafeWorkspacePath(entry.workspaceRoot, file.rel);
			if (!safe) continue;
			try {
				const st = fs.lstatSync(safe.abs);
				if (st.isSymbolicLink() || !st.isFile()) continue;
				fs.rmSync(safe.abs, { force: true });
				deleted++;
			} catch { /* 文件不存在或删除失败忽略 */ }
		}
		return deleted;
	}

	private discard(id: string): void {
		const entry = this.entries.get(id);
		this.entries.delete(id);
		if (!entry) return;
		try { fs.rmSync(path.join(this.undoDir(), id), { recursive: true, force: true }); } catch { /* 忽略 */ }
	}

	private enforceLimits(): void {
		let totalBytes = 0;
		for (const entry of this.entries.values()) totalBytes += entry.bytes;
		while (this.entries.size > this.maxEntries || totalBytes > this.maxTotalBytes) {
			const oldest = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
			if (!oldest) break;
			totalBytes -= oldest.bytes;
			this.discard(oldest.id);
		}
	}
}

/** 校验路径严格位于 workspaceRoot 内且沿途无任何符号链接（防 symlink 覆盖/删除工作区外文件）。 */
function resolveSafeWorkspacePath(workspaceRoot: string, rel: string): { abs: string; relInside: string } | undefined {
	let realRoot: string;
	try { realRoot = fs.realpathSync(workspaceRoot); } catch { return undefined; }
	const abs = path.resolve(realRoot, rel);
	const relInside = path.relative(realRoot, abs);
	if (!relInside || relInside.startsWith("..") || path.isAbsolute(relInside)) return undefined;
	let cursor = realRoot;
	for (const part of relInside.split(path.sep)) {
		cursor = path.join(cursor, part);
		try {
			if (fs.lstatSync(cursor).isSymbolicLink()) return undefined;
		} catch {
			// 尚不存在的后缀路径允许（待创建/待恢复），已验证存在的祖先均非 symlink。
			break;
		}
	}
	return { abs, relInside };
}

/** 逐层安全创建父目录（不跟随任何 symlink）。 */
function ensureSafeParentDir(workspaceRoot: string, absFile: string): boolean {
	let realRoot: string;
	try { realRoot = fs.realpathSync(workspaceRoot); } catch { return false; }
	const relParent = path.relative(realRoot, path.dirname(absFile));
	if (relParent.startsWith("..") || path.isAbsolute(relParent)) return false;
	if (!relParent) return true;
	let cursor = realRoot;
	for (const part of relParent.split(path.sep)) {
		cursor = path.join(cursor, part);
		try {
			const st = fs.lstatSync(cursor);
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} catch {
			fs.mkdirSync(cursor);
		}
	}
	return true;
}
