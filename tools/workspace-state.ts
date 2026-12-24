import { readableError } from "../src/infra/error-message.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeId, type AppConfig } from "../src/config/config.ts";
import { writeJsonDurable } from "../src/config/durable-write.ts";
import { log } from "../src/infra/logger.ts";

/**
 * BRD-008 B（FR-1）：受管写入版本检查 + 文件检查点（tools/workspace-state.ts，02 §4.1）。
 *
 * - 读跟踪：read/edit/write/patch 命中的文件记录 baseSha256（会话内存，per 委派实例）。
 * - 受管写入前置门 beforeManagedWrite：基准失配（外部修改）→ 拒绝覆盖并要求重新 read；
 *   无跟踪 base（本会话首次写）→ 放行；同文件并发受管写由 CAS 语义承接（先写者改变内容，
 *   后写者在版本检查处失配被拒）。
 * - 检查点：写入前对受影响文件快照（capture），顺序固定 beforeManagedWrite → capture → 实际写；
 *   capture 失败即拒绝本次写入（fail-closed，不出现「已写无快照」）。
 * - 回退 rollback：仅恢复本会话（或持久化任务记录，BRD-025 R4）受管写入过的文件；
 *   写入后 sha 与检查点记录的 postSha 不符（回退窗口后被修改——含后续受管写入）→
 *   保留用户版本并逐文件列明。
 * - 存储：`<stateDir>/tmp/checkpoints/<sanitizeId(workspaceRoot)>/<seq>/`（manifest.json 0600
 *   原子写 + files/）；每工作区保留最近 maxFiles 份或 maxTotalBytes 总量（先到先淘汰 FIFO），
 *   写入时惰性淘汰；目录在 `<stateDir>/tmp` 下自然受 3 天 tmp-cleanup 约束。
 * - enabled=false：受管写入仍允许但无回退能力（调用方在回执与 /status 明示）。
 */

export interface CheckpointManifest {
	schemaVersion: 1;
	seq: number;
	at: number;
	workspaceRoot: string;
	files: Array<{ path: string; sha256: string; bytes: number; file: string }>;
}

export interface WorkspaceStateOptions {
	config: Pick<AppConfig, "stateDir" | "checkpointEnabled" | "checkpointMaxFiles" | "checkpointMaxTotalBytes" | "sensitivePatterns">;
	now?: () => number;
	/** 测试注入：检查点目录（缺省 `<stateDir>/tmp/checkpoints`）。 */
	rootDir?: string;
}

/** 敏感目标判定（AC-1 拓宽：写族与 read 对命中子串的路径一律拒绝——只紧不松）。 */
export function isSensitivePath(inputPath: string, patterns: readonly string[]): boolean {
	if (!patterns.length) return false;
	const lowered = inputPath.toLowerCase();
	return patterns.some((pattern) => pattern && lowered.includes(pattern.toLowerCase()));
}

function sha256Of(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

export interface RollbackOutcome {
	restored: Array<{ path: string; checkpointId: string }>;
	keptUserVersion: Array<{ path: string; reason: string }>;
	/** 检查点之后新建的文件（回退不删除——展示层列出，保留用户现场）。 */
	createdAfter: Array<{ path: string; note: string }>;
	checkpointId?: string;
}

/**
 * BRD-025 R4 持久化回退依据：本会话内存不足（续跑/重启后的新会话）时，
 * 由任务记录提供「检查点 → 写后 sha」与受管写入资格；两个来源并集生效，
 * 都缺失的检查点按「恢复受限」逐文件明示（不伪称可回退）。
 */
export interface PersistedRollbackView {
	/** checkpointId\0relPath → 该次写入后的内容 sha。 */
	postSha: (checkpointId: string, relPath: string) => string | undefined;
	/** 该路径受过管写入（回退资格）。 */
	isManagedPath: (relPath: string) => boolean;
	/** 本任务全部受管写入路径（「检查点之后新建」展示用）。 */
	managedPaths: () => string[];
}

export class WorkspaceStateManager {
	private readonly options: WorkspaceStateOptions;
	/** 会话内已跟踪 base：root\0relPath → sha256（read 或上一次受管写入）。 */
	private readonly bases = new Map<string, string>();
	/** 本会话受管写入过的路径（回退资格唯一依据）。 */
	private readonly managedWrites = new Set<string>();
	/** checkpointId\0relPath → 写入后 sha（回退窗口判定）。 */
	private readonly postWriteShas = new Map<string, string>();
	private readonly now: () => number;

	constructor(options: WorkspaceStateOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
	}

	get enabled(): boolean {
		return this.options.config.checkpointEnabled;
	}

	private key(root: string, relPath: string): string {
		return `${root}\u0000${relPath}`;
	}

	/** 检查点存储目录（per workspace root）。 */
	private workspaceDir(root: string): string {
		return path.join(this.options.rootDir ?? path.join(this.options.config.stateDir, "tmp", "checkpoints"), sanitizeId(root));
	}

	trackRead(root: string, relPath: string, sha: string): void {
		this.bases.set(this.key(root, relPath), sha);
	}

	/** 受管写入成功后登记（base 前移 + 回退资格 + 检查点窗口绑定）。 */
	recordWrite(root: string, relPath: string, postSha: string, checkpointId?: string): void {
		this.bases.set(this.key(root, relPath), postSha);
		this.managedWrites.add(this.key(root, relPath));
		if (checkpointId) this.postWriteShas.set(`${checkpointId}\u0000${relPath}`, postSha);
	}

	/** 受管写入前置门：null=放行；返回 reason=拒绝（基准失配）。 */
	beforeManagedWrite(root: string, relPath: string, currentSha: string | null): { ok: true } | { ok: false; reason: string } {
		const base = this.bases.get(this.key(root, relPath));
		if (base === undefined) return { ok: true }; // 本会话首次写（新文件或未读过）→ 放行并建检查点
		if (currentSha === null || currentSha !== base) {
			return { ok: false, reason: `文件在本会话读取/上次写入后已被外部修改（基准失配）。请先重新 read 再写入；用户文件未被触碰。` };
		}
		return { ok: true };
	}

	/** 当前文件内容 sha（不存在/不可读 → null）。 */
	currentSha(root: string, relPath: string): string | null {
		try {
			return sha256Of(fs.readFileSync(path.join(root, relPath)));
		} catch {
			return null;
		}
	}

	/** 写入前快照：manifest.json（原子写，最后落盘 = 完整性标记）+ files/。失败返回 error（调用方拒写）。 */
	capture(root: string, relPaths: string[]): { checkpointId: string } | { error: string } {
		if (!this.enabled) return { checkpointId: "disabled" }; // 关闭时受管写入仍允许（无回退能力，调用方明示）
		const dir = this.workspaceDir(root);
		try {
			const seq = this.nextSeq(dir);
			const checkpointDir = path.join(dir, String(seq));
			const filesDir = path.join(checkpointDir, "files");
			fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
			const manifest: CheckpointManifest = { schemaVersion: 1, seq, at: this.now(), workspaceRoot: root, files: [] };
			for (const [index, relPath] of relPaths.entries()) {
				const absolute = path.join(root, relPath);
				let content: Buffer;
				try {
					content = fs.readFileSync(absolute);
				} catch {
					continue; // 新文件：无快照体（回退时该文件视为「检查点时不存在」，不恢复）
				}
				const file = `${index}_${path.basename(relPath).replace(/[^A-Za-z0-9._-]/g, "_")}`;
				fs.writeFileSync(path.join(filesDir, file), content, { mode: 0o600 });
				manifest.files.push({ path: relPath, sha256: sha256Of(content), bytes: content.byteLength, file });
			}
			// manifest 最后原子写（存在 = 检查点完整）。
			const write = writeJsonDurable(path.join(checkpointDir, "manifest.json"), manifest);
			if (write.kind !== "committed") {
				fs.rmSync(checkpointDir, { recursive: true, force: true });
				return { error: `检查点清单持久化失败（${write.kind}）` };
			}
			this.prune(dir);
			return { checkpointId: String(seq) };
		} catch (err) {
			return { error: readableError(err) };
		}
	}

	/** 下一个序号（已有最大 seq + 1；目录不可读视为空）。 */
	private nextSeq(dir: string): number {
		try {
			const seqs = fs.readdirSync(dir)
				.map((name) => Number(name))
				.filter((n) => Number.isSafeInteger(n) && n > 0);
			return seqs.length ? Math.max(...seqs) + 1 : 1;
		} catch {
			return 1;
		}
	}

	/** 配额淘汰：maxFiles 份数 + maxTotalBytes 总量，先到先淘汰（FIFO，最旧 seq 先删）。 */
	private prune(dir: string): void {
		let entries: Array<{ seq: number; dir: string; bytes: number }>;
		try {
			entries = fs.readdirSync(dir)
				.map((name) => Number(name))
				.filter((n) => Number.isSafeInteger(n) && n > 0)
				.sort((a, b) => a - b)
				.map((seq) => ({ seq, dir: path.join(dir, String(seq)), bytes: this.manifestBytes(path.join(dir, String(seq))) }));
		} catch {
			return;
		}
		const maxFiles = this.options.config.checkpointMaxFiles;
		const maxTotal = this.options.config.checkpointMaxTotalBytes;
		let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
		for (const entry of entries) {
			const overFiles = entries.length > maxFiles;
			const overBytes = total > maxTotal;
			if (!overFiles && !overBytes) break;
			try {
				fs.rmSync(entry.dir, { recursive: true, force: true });
			} catch (err) {
				log.warn("[workspace-state] 检查点淘汰失败:", (err as Error).message);
				break;
			}
			entries = entries.filter((e) => e.seq !== entry.seq);
			total -= entry.bytes;
			// 在途 postSha 一并失效（对应检查点已淘汰）。
			for (const key of [...this.postWriteShas.keys()]) {
				if (key.startsWith(`${entry.seq}\u0000`)) this.postWriteShas.delete(key);
			}
		}
	}

	private manifestBytes(checkpointDir: string): number {
		try {
			const manifest = JSON.parse(fs.readFileSync(path.join(checkpointDir, "manifest.json"), "utf8")) as CheckpointManifest;
			return manifest.files.reduce((sum, file) => sum + file.bytes, 0);
		} catch {
			return 0;
		}
	}

	/** 最近检查点（或指定 seq）；manifest 缺失/损坏的跳过。 */
	listCheckpoints(root: string): Array<{ checkpointId: string; at: number; files: number }> {
		const dir = this.workspaceDir(root);
		try {
			return fs.readdirSync(dir)
				.map((name) => Number(name))
				.filter((n) => Number.isSafeInteger(n) && n > 0)
				.sort((a, b) => b - a)
				.flatMap((seq) => {
					try {
						const manifest = JSON.parse(fs.readFileSync(path.join(dir, String(seq), "manifest.json"), "utf8")) as CheckpointManifest;
						return [{ checkpointId: String(seq), at: manifest.at, files: manifest.files.length }];
					} catch {
						return [];
					}
				});
		} catch {
			return [];
		}
	}

	/** 检查点实体是否可回退（manifest + files/ 在位；被 tmp-cleanup 清理 → 恢复受限）。 */
	checkpointAvailable(root: string, checkpointId: string): boolean {
		try {
			const manifest = JSON.parse(fs.readFileSync(path.join(this.workspaceDir(root), String(Number(checkpointId)), "manifest.json"), "utf8")) as CheckpointManifest;
			return manifest.schemaVersion === 1 && Array.isArray(manifest.files);
		} catch {
			return false;
		}
	}

	private loadManifest(root: string, checkpointId?: string): { manifest: CheckpointManifest; checkpointId: string } | { error: string } {
		const dir = this.workspaceDir(root);
		const target = checkpointId ?? this.listCheckpoints(root)[0]?.checkpointId;
		if (!target) return { error: "没有可用的检查点。" };
		try {
			const manifest = JSON.parse(fs.readFileSync(path.join(dir, String(Number(target)), "manifest.json"), "utf8")) as CheckpointManifest;
			return { manifest, checkpointId: String(manifest.seq) };
		} catch {
			return { error: `检查点 ${target} 不存在或已过清理期（仅存变更记录，无法回退）。` };
		}
	}

	/** 回退判定（内存 postSha 与持久化记录并集；仅 manifest 内有预映像的文件可恢复）。 */
	private rollbackPlan(
		root: string,
		manifest: CheckpointManifest,
		persisted?: PersistedRollbackView,
	): { restore: Array<{ path: string; postSha: string }>; kept: Array<{ path: string; reason: string }>; created: string[] } {
		const restore: Array<{ path: string; postSha: string }> = [];
		const kept: Array<{ path: string; reason: string }> = [];
		const manifestPaths = new Set(manifest.files.map((entry) => entry.path));
		for (const entry of manifest.files) {
			const inMemoryManaged = this.managedWrites.has(this.key(root, entry.path));
			if (!inMemoryManaged && !(persisted?.isManagedPath(entry.path) ?? false)) {
				kept.push({ path: entry.path, reason: "本会话/任务记录均未受管写入过（不在回退资格内）" });
				continue;
			}
			const current = this.currentSha(root, entry.path);
			const postSha = this.postWriteShas.get(`${manifest.seq}\u0000${entry.path}`) ?? persisted?.postSha(String(manifest.seq), entry.path);
			if (current !== null && postSha !== undefined && current === postSha) {
				restore.push({ path: entry.path, postSha });
			} else {
				kept.push({
					path: entry.path,
					reason: postSha === undefined
						? "写入后状态记录缺失（内存与持久化记录均不足，恢复受限）"
						: current === null ? "文件已被外部删除（保留现状）" : "回退窗口后被修改（保留用户版本）",
				});
			}
		}
		// 检查点之后新建/变更的文件（无预映像，回退不删除）：内存写族 ∪ 持久化记录路径。
		const created = new Set<string>();
		for (const [key] of this.postWriteShas) {
			const [, relPath] = key.split("\u0000");
			// 不变量：键恒为 `${checkpointId}\u0000${relPath}`（见本类 set 处）⇒ split 必产生第 2 段；
			// 缺段为不可达防御分支（跳过，不进 created）。
			if (relPath === undefined || manifestPaths.has(relPath)) continue;
			created.add(relPath);
		}
		if (persisted) {
			for (const relPath of persisted.managedPaths()) {
				if (!manifestPaths.has(relPath)) created.add(relPath);
			}
		}
		return { restore, kept, created: [...created] };
	}

	/**
	 * 回退预览（R4）：不写盘，逐文件给出「将恢复 / 保留用户版本 / 新建不删」分类；
	 * 持久化记录缺失的检查点明示恢复受限。
	 */
	previewRollback(root: string, checkpointId?: string, persisted?: PersistedRollbackView): RollbackOutcome {
		if (!this.enabled) return { restored: [], keptUserVersion: [{ path: "*", reason: "检查点已关闭（checkpoints.enabled=false）：无回退能力" }], createdAfter: [] };
		const loaded = this.loadManifest(root, checkpointId);
		if ("error" in loaded) return { restored: [], keptUserVersion: [{ path: "*", reason: loaded.error }], createdAfter: [] };
		const plan = this.rollbackPlan(root, loaded.manifest, persisted);
		return {
			restored: plan.restore.map((entry) => ({ path: entry.path, checkpointId: loaded.checkpointId })),
			keptUserVersion: plan.kept,
			createdAfter: plan.created.map((relPath) => ({ path: relPath, note: "检查点时不存在（任务期间新建）——回退不自动删除" })),
			checkpointId: loaded.checkpointId,
		};
	}

	/**
	 * 回退：仅恢复受管写入过的文件（内存会话状态 ∪ 持久化任务记录）；逐文件判定
	 * 「当前 sha == 检查点写入后 sha」→ 恢复为检查点版本；不符（窗口后被外部修改）
	 * → 保留用户版本并逐文件列明。回退本身也是受管写入（调用方先对恢复目标 capture）。
	 */
	rollback(root: string, checkpointId?: string, persisted?: PersistedRollbackView): Promise<RollbackOutcome> {
		return Promise.resolve(this.rollbackSync(root, checkpointId, persisted));
	}

	private rollbackSync(root: string, checkpointId?: string, persisted?: PersistedRollbackView): RollbackOutcome {
		const dir = this.workspaceDir(root);
		const loaded = this.loadManifest(root, checkpointId);
		if ("error" in loaded) return { restored: [], keptUserVersion: [{ path: "*", reason: loaded.error }], createdAfter: [] };
		const { manifest } = loaded;
		const plan = this.rollbackPlan(root, manifest, persisted);
		const restored: RollbackOutcome["restored"] = [];
		const keptUserVersion: RollbackOutcome["keptUserVersion"] = plan.kept;
		const createdAfter: RollbackOutcome["createdAfter"] = plan.created.map((relPath) => ({ path: relPath, note: "检查点时不存在（任务期间新建）——回退不自动删除" }));
		for (const target of plan.restore) {
			const entry = manifest.files.find((file) => file.path === target.path)!;
			try {
				const content = fs.readFileSync(path.join(dir, String(manifest.seq), "files", entry.file));
				fs.writeFileSync(path.join(root, entry.path), content, { mode: 0o600 });
				// 回退后 base 与窗口绑定：恢复为检查点版本（其内容 sha = entry.sha256）。
				this.bases.set(this.key(root, entry.path), entry.sha256);
				this.postWriteShas.set(`${manifest.seq}\u0000${entry.path}`, entry.sha256);
				restored.push({ path: entry.path, checkpointId: String(manifest.seq) });
			} catch (err) {
				keptUserVersion.push({ path: entry.path, reason: `恢复写入失败：${readableError(err)}` });
			}
		}
		return { restored, keptUserVersion, createdAfter, checkpointId: String(manifest.seq) };
	}
}
