import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { atomicReplace } from "../infra/platform.ts";
import path from "node:path";
import { log } from "../infra/logger.ts";
import { snapshotAsTrashEntry, type TrashCtx } from "../infra/trash.ts";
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
	directory?: boolean;
	mode?: number;
	preVersion?: string | null;
	postVersion?: string | null;
}

export interface UndoEntry {
	id: string;
	chatKey: string;
	seq: number;
	command: string;
	workspaceRoot: string;
	createdAt: number;
	inFlight?: boolean;
	/** 已被审批 trashCaptureIntercept 入桶（origin=approval），TTL 结算不再二次移交 trash 避免重复入桶与工作区短暂复活。 */
	alreadyTrashed?: boolean;
	files: UndoFileRecord[];
	/** 快照占用字节（总量预算用）。 */
	bytes: number;
}

export interface ApprovalUndoOptions {
	stateDir: string;
	/** BR-009 双窗（001-trash-mechanism T024）：注入后 undo 结算把已删文件备份移交 trash 持久条目；off/不注入 = 现状逐字节一致。 */
	trash?: TrashCtx;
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
	return `${safe}-${seq}-${randomUUID()}`;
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

// UC-008 恢复入口 × BR-009 undo 双窗（001-trash-mechanism / T024）：
// undo 窗口过期/清退后的持久后备：discard()（TTL sweep / enforceLimits / clear / undo TTL
// 分支 / complete 无变化收敛）统一经 handoffToTrash——「existed=true 且已删」的备份移交
// trash 持久条目（origin=undo）。注册表 API 面（snapshot/complete/undo/discard）不变。
// 用例文档：docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md
// 应用规则：BR-009（10min 内存窗 + 保留期持久窗并存）；BR-016/017（移交后恢复仍限运营者
// 且零覆盖）；BR-005（trash off 不注入 = 行为逐字节不变）。
export class ApprovalUndoStore {
	private readonly now: () => number;
	private readonly ttlMs: number;
	private readonly maxFilesPerEntry: number;
	private readonly maxBytesPerEntry: number;
	private readonly maxTotalBytes: number;
	private readonly maxEntries: number;
	private readonly stateDir: string;
	private readonly trash: TrashCtx | undefined;
	private readonly entries = new Map<string, UndoEntry>();

	constructor(opts: ApprovalUndoOptions) {
		this.stateDir = opts.stateDir;
		this.trash = opts.trash;
		this.now = opts.now ?? Date.now;
		this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
		this.maxFilesPerEntry = opts.maxFilesPerEntry ?? DEFAULT_MAX_FILES_PER_ENTRY;
		this.maxBytesPerEntry = opts.maxBytesPerEntry ?? DEFAULT_MAX_BYTES_PER_ENTRY;
		this.maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
		this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
	}

	private undoDir(): string { return path.join(this.stateDir, "tmp", "approval-undo"); }

	/** Capture the entire known footprint or leave the operation without an undo entry. */
	snapshot(chatKey: string, seq: number, command: string, workspaceRoot: string, affectedRelPaths: string[], opts?: { inFlight?: boolean }): string | undefined {
		if (!affectedRelPaths.length) return undefined;
		const id = undoEntryId(chatKey, seq);
		const dir = path.join(this.undoDir(), id);
		const files = new Map<string, UndoFileRecord>();
		let bytes = 0;
		const collect = (rel: string, depth: number): void => {
			const safe = resolveSafeWorkspacePath(workspaceRoot, rel);
			if (!safe) throw new Error("撤销范围超出工作区或经过链接");
			if (files.has(safe.relInside)) return;
			if (files.size >= this.maxFilesPerEntry || depth > 8) throw new Error("撤销范围超过文件数或目录深度上限");
			const st = fs.lstatSync(safe.abs, { throwIfNoEntry: false });
			const directory = st?.isDirectory();
			if (st && !directory && (!st.isFile() || st.nlink !== 1)) throw new Error("撤销范围包含链接或特殊文件");
			if (st?.isFile()) bytes += st.size;
			if (bytes > Math.min(this.maxBytesPerEntry, this.maxTotalBytes)) throw new Error("撤销范围超过容量上限");
			files.set(safe.relInside, {
				rel: safe.relInside, existed: !!st, backup: st?.isFile() ? `${files.size}.bin` : "",
				directory, mode: st && (st.mode & 0o777),
				preVersion: workspaceVersion(workspaceRoot, { rel: safe.relInside, directory }),
			});
			if (!directory) return;
			const children = fs.opendirSync(safe.abs);
			try {
				for (let child = children.readSync(); child; child = children.readSync()) {
					collect(path.join(safe.relInside, child.name), depth + 1);
				}
			} finally {
				children.closeSync();
			}
		};
		try {
			for (const rel of affectedRelPaths) collect(rel, 0);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			for (const file of files.values()) {
				if (!file.backup) continue;
				const safe = resolveSafeWorkspacePath(workspaceRoot, file.rel);
				if (!safe) throw new Error("撤销路径在快照期间发生变化");
				const backup = path.join(dir, file.backup);
				fs.copyFileSync(safe.abs, backup);
				fs.chmodSync(backup, 0o600);
				if (workspaceVersion(workspaceRoot, file) !== file.preVersion) throw new Error("目标在快照期间发生变化");
			}
		} catch (err) {
			try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 保留给 tmp 清理 */ }
			log.warn("[approval-undo] snapshot unavailable:", (err as Error).message);
			return undefined;
		}
		this.entries.set(id, { id, chatKey, seq, command, workspaceRoot, createdAt: this.now(), inFlight: opts?.inFlight, files: [...files.values()], bytes });
		this.enforceLimits();
		return this.entries.has(id) ? id : undefined;
	}

	/** Start the undo window once execution settles and capture the versions safe to replace. */
	complete(id: string, opts?: { alreadyTrashed?: boolean }): boolean {
		const entry = this.entries.get(id);
		if (!entry) return false;
		try {
			for (const file of entry.files) file.postVersion = workspaceVersion(entry.workspaceRoot, file);
			if (entry.files.every((file) => file.preVersion === file.postVersion)) {
				this.discard(id);
				return false;
			}
			entry.createdAt = this.now();
			entry.inFlight = false;
			if (opts?.alreadyTrashed) entry.alreadyTrashed = true;
			return true;
		} catch {
			this.discard(id);
			return false;
		}
	}

	/** /undo：恢复快照（已存在文件回写原内容；本次新建文件删除）。返回回执文案。 */
	undo(id: string): string {
		const entry = this.entries.get(id);
		if (!entry || entry.inFlight) return `${ICON.warn} 未找到可撤销记录（${id}）。撤销窗口为 10 分钟，且只覆盖工作区文件操作。`;
		if (this.now() - entry.createdAt > this.ttlMs) {
			this.discard(id);
			return `${ICON.warn} 撤销窗口已过（10 分钟），快照已清理。请用工作区 git 恢复（如 git checkout / git clean）。`;
		}
		const dir = path.join(this.undoDir(), id);
		let restored = 0;
		let deleted = 0;
		try {
			for (const file of entry.files) {
				if (file.postVersion !== undefined && workspaceVersion(entry.workspaceRoot, file) !== file.postVersion) {
					throw new Error(`文件在审批操作结束后已有改动：${file.rel}`);
				}
				if (file.backup) fs.accessSync(path.join(dir, file.backup), fs.constants.R_OK);
			}
			for (const file of entry.files.filter((record) => record.directory)) {
				const safe = resolveSafeWorkspacePath(entry.workspaceRoot, file.rel);
				if (!safe || !ensureSafeParentDir(entry.workspaceRoot, safe.abs)) throw new Error(`拒绝恢复不安全路径：${file.rel}`);
				if (!fs.existsSync(safe.abs)) fs.mkdirSync(safe.abs, { mode: file.mode });
			}
			for (const file of entry.files) {
				if (!file.backup) continue;
				const safe = resolveSafeWorkspacePath(entry.workspaceRoot, file.rel);
				if (!safe || !ensureSafeParentDir(entry.workspaceRoot, safe.abs)) throw new Error(`拒绝恢复不安全路径：${file.rel}`);
				const temporary = `${safe.abs}.${randomUUID()}.undo`;
				try {
					fs.copyFileSync(path.join(dir, file.backup), temporary, fs.constants.COPYFILE_EXCL);
					fs.chmodSync(temporary, file.mode ?? 0o600);
					atomicReplace(temporary, safe.abs);
				} finally {
					fs.rmSync(temporary, { force: true });
				}
				restored++;
			}
			deleted = this.deleteCreated(entry);
			fs.rmSync(dir, { recursive: true, force: true });
		} catch (err) {
			log.warn("[approval-undo] restore failed:", (err as Error).message);
			return `${ICON.error} 撤销失败：${readableError(err).slice(0, 160)}。请用工作区 git 手工核对。`;
		}
		this.entries.delete(id);
		return `${ICON.ok} 已撤销：恢复 ${restored} 个文件${deleted ? `、删除 ${deleted} 个本次新建文件` : ""}（工作区 ${entry.workspaceRoot}）。`;
	}

	/** 撤销 id 反查（/undo <序号> 用）：同 chatKey+seq 最近一条未过期 entry。 */
	findBySeq(chatKey: string, seq: number): UndoEntry | undefined {
		this.sweep();
		let best: UndoEntry | undefined;
		for (const entry of this.entries.values()) {
			if (entry.inFlight || entry.chatKey !== chatKey || entry.seq !== seq) continue;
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
			if (!entry.inFlight && now - entry.createdAt > this.ttlMs) this.discard(id);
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
			if (!safe) throw new Error(`拒绝删除不安全路径：${file.rel}`);
			const st = fs.lstatSync(safe.abs, { throwIfNoEntry: false });
			if (!st) continue;
			if (!st.isFile() || st.nlink !== 1) throw new Error(`撤销目标已发生变化：${file.rel}`);
			fs.unlinkSync(safe.abs);
			deleted++;
		}
		return deleted;
	}

	private discard(id: string): void {
		const entry = this.entries.get(id);
		this.entries.delete(id);
		if (!entry) return;
		this.handoffToTrash(entry, id);
		try { fs.rmSync(path.join(this.undoDir(), id), { recursive: true, force: true }); } catch { /* 忽略 */ }
	}

	/**
	 * BR-009 双窗移交（T024）：undo 结算时把「existed=true 且已删」（原位不在，含被
	 * symlink 顶替的形态——lstat 判定不跟随）的备份移交 trash 持久条目。
	 * 回植→入桶两步：备份先按原路径回植（临存），再由 snapshotAsTrashEntry 原语
	 * rename 接管——manifest 元数据（originalPath/mode/relInside 围栏）单源复用，
	 * 恢复链路（/trash restore · 零覆盖 · 运营者限定）与常规捕获完全同权。
	 * 失败静默保留现状语义（回植残留清理；undo 目录由 tmp 清理按 3 天过期兜底），
	 * 绝不因 trash 故障影响既有 undo 行为（BR-005：off 不注入 = 本方法首行即返回）。
	 */
	private handoffToTrash(entry: UndoEntry, id: string): void {
		const trash = this.trash;
		if (!trash || !trash.config.enabled || !(trash.config.retentionDays > 0)) return;
		if (entry.inFlight || entry.alreadyTrashed) return; // 在途或已由审批直接入桶不重复移交
		const staging: string[] = [];
		try {
			for (const file of entry.files) {
				if (!file.existed || !file.backup || file.directory) continue;
				const safe = resolveSafeWorkspacePath(entry.workspaceRoot, file.rel);
				if (!safe) continue;
				if (fs.lstatSync(safe.abs, { throwIfNoEntry: false })) continue; // 原位仍在（未删除）→ 非移交对象
				fs.mkdirSync(path.dirname(safe.abs), { recursive: true, mode: 0o700 });
				fs.copyFileSync(path.join(this.undoDir(), id, file.backup), safe.abs);
				if (file.mode !== undefined) fs.chmodSync(safe.abs, file.mode);
				staging.push(safe.abs);
			}
			if (!staging.length) return;
			snapshotAsTrashEntry(staging, { subject: entry.chatKey, origin: "undo", workspaceRoot: entry.workspaceRoot }, trash);
			log.info(`[approval-undo] undo 载荷移交 trash：${id} · ${staging.length} 文件（BR-009 持久窗）`);
		} catch (err) {
			log.warn(`[approval-undo] trash 移交失败（保留现状：undo 目录随 tmp 清理过期）: ${id} · ${(err as Error).message}`);
			// 回植残留清理（snapshotAsTrashEntry 自身失败已回滚其 move-back，此处兜底清零）
			for (const p of staging) {
				try { fs.rmSync(p, { force: true }); } catch { /* 静默 */ }
			}
		}
	}

	private enforceLimits(): void {
		let totalBytes = 0;
		for (const entry of this.entries.values()) totalBytes += entry.bytes;
		while (this.entries.size > this.maxEntries || totalBytes > this.maxTotalBytes) {
			const oldest = [...this.entries.values()].sort((a, b) => Number(!!a.inFlight) - Number(!!b.inFlight) || a.createdAt - b.createdAt)[0];
			if (!oldest) break;
			totalBytes -= oldest.bytes;
			this.discard(oldest.id);
		}
	}
}

function workspaceVersion(root: string, file: Pick<UndoFileRecord, "rel" | "directory">): string | null {
	const safe = resolveSafeWorkspacePath(root, file.rel);
	if (!safe) throw new Error(`不安全的撤销路径：${file.rel}`);
	const stat = fs.lstatSync(safe.abs, { throwIfNoEntry: false, bigint: true });
	if (!stat) return null;
	if (file.directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) {
		throw new Error(`撤销目标类型已改变：${file.rel}`);
	}
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** 校验路径严格位于 workspaceRoot 内且沿途无任何符号链接（防 symlink 覆盖/删除工作区外文件）。 */
function resolveSafeWorkspacePath(workspaceRoot: string, rel: string): { abs: string; relInside: string } | undefined {
	let realRoot: string;
	try { realRoot = fs.realpathSync(workspaceRoot); } catch { return undefined; }
	const abs = path.resolve(realRoot, rel);
	const relInside = path.relative(realRoot, abs);
	if (!relInside || (relInside === ".." || relInside.startsWith(`..${path.sep}`)) || path.isAbsolute(relInside)) return undefined;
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
	if ((relParent === ".." || relParent.startsWith(`..${path.sep}`)) || path.isAbsolute(relParent)) return false;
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
