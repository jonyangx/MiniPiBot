/**
 * trash 原语单点模块（001-trash-mechanism / 002-reversible-deletion；API-001..010 已实现，
 * 行为级 TDD 证据见 .eases/001-trash-mechanism/flow-3-implement/testing/behavior-loops.md）
 *
 * 用例引用：UC-001（界内删除入桶）/ UC-004（保留期清扫）/ UC-005（容量护栏）/
 *          UC-006（容器注册）/ UC-007（列表）/ UC-008（恢复）/ UC-009（显式清除）
 * 用例文档：docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md
 *          docs/domains/002-reversible-deletion/usecases/002-retention-governance/usecase.md
 *          docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md
 * 规则文档：对应子域 rules.md（BR-001..BR-020）
 * 设计依据：.eases/001-trash-mechanism/flow-2-design/architecture/arch-design.md §4（API-001..010 权威契约）
 *          .eases/001-trash-mechanism/flow-2-design/detail/detail-design.md（类型与目录布局）
 * 接口对应：API-002 trashDelete / API-003 snapshotAsTrashEntry / API-004 listEntries /
 *          API-005 restoreEntry / API-006 purgeAll / API-007 sweepExpired /
 *          API-008 enforceTrashCapacity / API-009 trashStats / API-010 trashDoctorChecks
 *          （API-001 captureVerdict 落 tools/risk.ts——判定与分类同域单点，见该文件注释）
 *
 * 新增原因：trash 是跨 chat/ops/cli 三方复用的纯基础设施原语（R1 单点要求），
 * 仅依赖平台抽象层与配置类型，不依赖 chat 域，保证装配最小化与懒加载不变量。
 *
 * 目录布局（detail-design §2）：
 *   <stateDir>/tmp/trash/<entryId>/manifest.json   先写（意图）
 *   <stateDir>/tmp/trash/<entryId>/payload/        后落（载荷）
 *   <stateDir>/tmp/trash/trash-state.json          聚合状态（原子写 0600）
 *
 * 业务规则映射（已落实；逐条实现位置如下）：
 * - BR-001: capture 仅接受 captureVerdict="recoverable" 的目标（判定单点 tools/risk.ts）
 * - BR-002: protected 目标永不入桶（判定先行，本模块信任 verdict 不复判保护清单）
 * - BR-006: 符号链接捕本体不跟随（lstat；恢复还原链接形态）
 * - BR-009: 与 approval-undo 双窗并存（本模块是持久窗，10min 内存窗优先）
 * - BR-010: EXDEV 受限快照（20MB/200 文件上限；超限 trashDelete 抛错）
 * - BR-011: capture-or-fail：多目标任一抛错 → 已成功条目逆序搬回（A1 fail-closed）
 * - BR-012: 保留期默认 7 天（retentionDays=0 = 语义关闭，BR-005）
 * - BR-013: 容量超限按 capturedAt 升序驱逐
 * - BR-014: 根目录注册 STRUCTURAL_ROOTS（"trash" 键，tmp-cleanup.ts）
 * - BR-016: 恢复调用方限运营者档位（模块不做身份判定，由入口层把守）
 * - BR-017: restore 原位置存在即 conflict 拒绝，零覆盖
 * - BR-018: purgeAll dryRun 缺省 true（入口层负责确认与服务存活拒绝）
 * - BR-019: 配置由 loadConfig fail-closed 产出，模块只读消费（需重启）
 * - BR-020: trashStats/trashDoctorChecks 供 /status 与 doctor 披露（关闭态也须可披露）
 */
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { log } from "./logger.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { atomicReplace } from "./platform.ts";

/** 入桶裁决（与 tools/risk.ts captureVerdict 一致；detail-design §2 权威定义）。 */
export type CaptureVerdict = "recoverable" | "outside-root" | "protected" | "disabled";

/** 单个入桶条目的目标记录（detail-design §2.1 权威形状）。 */
export interface TrashTarget {
	/** 原绝对路径（capture 时解析，含符号链接本体路径） */
	originalPath: string;
	/** 目标形态：file | symlink | directory | content-snapshot（EXDEV 降级） */
	kind: "file" | "symlink" | "directory" | "content-snapshot";
	size: number;
	/** 文件 mode（0o777 位；恢复还原权限） */
	mode?: number;
	/** 载荷内相对路径（恢复时按此围栏，逐段反链接；origin=undo 批快照时必填） */
	relInside?: string;
	/** 快照工作区根（origin=undo 时 restore 校验用） */
	workspaceRoot?: string;
	/** 常规文件内容 sha256（EXDEV 回退校验 / content-snapshot 校验） */
	sha256?: string;
}

/** 入桶条目清单（先写意图后落载荷；恢复/列表/清扫的唯一元数据源）。 */
export interface TrashManifest {
	version: 1;
	entryId: string;
	capturedAt: number;
	subject: string;
	/** 来源（"approval" | "undo"）与命令摘要；绝不包含凭据形态内容 */
	origin: string;
	retentionDays: number;
	targets: TrashTarget[];
	bytes: number;
}

export interface RestoreOutcome {
	entryId: string;
	restored: Array<{ originalPath: string }>;
	conflicts: Array<{ originalPath: string; reason: string }>;
	missing?: Array<{ originalPath: string }>;
}

export interface TrashEntrySummary {
	entryId: string;
	capturedAt: number;
	origin: string;
	bytes: number;
	targets: number;
	expiresInDays: number;
	/** 原路径清单（展示用；/trash list 与 CLI list 同源渲染） */
	originalPaths: string[];
}

export interface TrashStats {
	enabled: boolean;
	retentionDays: number;
	entryCount: number;
	totalBytes: number;
	lastRestoreAt?: number;
}

export interface TrashCtx {
	stateDir: string;
	/** loadConfig 产出的 delete.trash 段（fail-closed 已验证；模块只读消费） */
	config: TrashConfig;
	/** serve 装配开启：审批快照存在 workspaceRoot 时自动纳入有效安全根（单测手动构造默认不扩展）。 */
	includeWorkspaceRoot?: boolean;
}

/**
 * delete.trash 配置四键（detail-design §2.1/§7 权威类型；loadConfig fail-closed 产出，
 * 本模块只读消费——BR-019 全四键需重启生效，不进 reloadHotConfig 热键）。
 */
export interface TrashConfig {
	/** 缺省 false（BR-005：off = 现状逐字节一致，trash 目录不创建） */
	enabled: boolean;
	/** 保留期天数，缺省 7；0 = 不启用 trash 语义（即使 enabled=true，BR-012） */
	retentionDays: number;
	/** 容量硬上界（MiB），缺省 0 = 关（BR-013） */
	maxTotalMiB: number;
	/** 追加安全根（绝对路径；union 只增不减，不可放开受保护目标——BR-015/BR-002） */
	roots?: string[];
}

// ====== 注册表内部原语（T003；上表面只暴露 API-004..010，本节为模块内私有实现）======

const DAY_MS = 86_400_000;

/** trash 结构化容器根（STRUCTURAL_ROOTS 注册键 "trash"，BRD-014；off 态不创建） */
function trashRootDir(stateDir: string): string {
	return path.join(stateDir, "tmp", "trash");
}

/** 条目标识：`t-<capturedAt base36>-<随机 8 hex>`（文件系统安全字符集；目录名即 ID）。 */
function genEntryId(capturedAt: number): string {
	return `t-${capturedAt.toString(36)}-${randomBytes(4).toString("hex")}`;
}

/** 聚合状态文件（detail §2.2：`<stateDir>/trash-state.json`，0600 原子写；可选文件缺失按空态）。 */
interface TrashState {
	lastRestoreAt?: number;
}

function trashStatePath(stateDir: string): string {
	return path.join(stateDir, "trash-state.json");
}

function readTrashState(stateDir: string): TrashState {
	try {
		const doc = JSON.parse(fs.readFileSync(trashStatePath(stateDir), "utf8")) as TrashState;
		return doc && typeof doc === "object" ? doc : {};
	} catch {
		return {};
	}
}

function writeTrashState(stateDir: string, state: TrashState): void {
	const result = writeJsonDurable(trashStatePath(stateDir), state);
	if (result.kind !== "committed") {
		log.warn(`[trash] trash-state.json 写入未证实提交（${result.kind}）：${result.kind === "failed" ? result.reason : result.reason}`);
	}
}

/**
 * manifest 校验单点（非有效条目谓词）：manifest.json 可解析 + version===1 + entryId 与
 * 目录名一致 + targets 非空数组 + capturedAt 数值 + payload/ 存在。任一不满足 → null
 * （list/sweep/purge 统一按「非有效条目」处理：跳过或垃圾清理 + 诊断）。
 */
function readValidManifest(entryDir: string, entryId: string): TrashManifest | null {
	try {
		const raw = fs.readFileSync(path.join(entryDir, "manifest.json"), "utf8");
		const doc = JSON.parse(raw) as TrashManifest;
		if (!doc || typeof doc !== "object") return null;
		if (doc.version !== 1 || doc.entryId !== entryId) return null;
		if (typeof doc.capturedAt !== "number" || !Number.isFinite(doc.capturedAt)) return null;
		if (!Array.isArray(doc.targets) || doc.targets.length === 0) return null;
		if (!doc.targets.every((t) => t && typeof t.originalPath === "string")) return null;
		if (!fs.existsSync(path.join(entryDir, "payload"))) return null;
		return doc;
	} catch {
		return null;
	}
}

/** 有效条目枚举（文件系统即账本；目录名 = entryId）。 */
interface ValidEntry {
	manifest: TrashManifest;
	dir: string;
}

function listValidEntries(ctx: TrashCtx): ValidEntry[] {
	const root = trashRootDir(ctx.stateDir);
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch {
		return []; // trash 根不存在 = 空桶（绝不创建，读路径零副作用）
	}
	const entries: ValidEntry[] = [];
	for (const name of names) {
		const dir = path.join(root, name);
		try {
			if (!fs.statSync(dir).isDirectory()) continue; // 散落非条目文件忽略
		} catch {
			continue;
		}
		const manifest = readValidManifest(dir, name);
		if (!manifest) {
			log.warn(`[trash] 非有效条目（已跳过，待 sweep 按垃圾清理）: ${name}`);
			continue;
		}
		entries.push({ manifest, dir });
	}
	return entries;
}

// —— API-002：单目标入桶（rename 为主；EXDEV → content-snapshot 受限快照）——

/** EXDEV 受限快照预算（BR-010；沿 approval-undo DEFAULT_* 先例）。 */
const EXDEV_MAX_BYTES = 20 * 1024 * 1024;
const EXDEV_MAX_FILES = 200;

/**
 * 入桶失败错误（trash.ts 内部类型；抛出 = 删除失败——调用方按 A1 fail-closed 收口，
 * 绝不回退物理删除，BR-011）。
 */
export class CaptureError extends Error {
	/** 机器可读失败码：oversize（超受限快照预算）/ verify-failed / capture-failed 等。 */
	code: string;
	constructor(message: string, code = "capture-failed") {
		super(message);
		this.name = "CaptureError";
		this.code = code;
	}
}

/** trashDelete / snapshotAsTrashEntry 注入缝（TC-D002-0002「rename EXDEV 注入模拟」+ 时钟注入 D2）。 */
export interface TrashCaptureOptions {
	/** 注入时钟（capturedAt 权威；缺省 Date.now） */
	now?: () => number;
	/** 注入 rename（测试以 EXDEV code 模拟跨设备；缺省 fs.renameSync） */
	rename?: (from: string, to: string) => void;
	/** 注入文件哈希（校验失败模拟；缺省 sha256 流式读盘） */
	sha256File?: (p: string) => string;
}

function sha256FileSync(p: string): string {
	const hash = createHash("sha256");
	const fd = fs.openSync(p, "r");
	try {
		const buf = Buffer.alloc(64 * 1024);
		for (;;) {
			const n = fs.readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			hash.update(buf.subarray(0, n));
		}
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest("hex");
}

/** 回滚账目：payload 载荷 → 原位的处置方式（move-back = rename 搬回；restore-symlink = 重建原链接；discard = 源端仍在，仅弃副本）。 */
interface MovedTarget {
	payloadPath: string;
	originalPath: string;
	kind: "move-back" | "restore-symlink" | "discard";
	linkTarget?: string;
}

/** 尽力回滚：已搬目标逆序搬回/重建链接/弃置（失败仅诊断，绝不静默成功），随后整条移除条目目录。 */
function rollbackEntryDir(entryDir: string, moved: MovedTarget[]): void {
	for (const m of [...moved].reverse()) {
		try {
			if (m.kind === "move-back") fs.renameSync(m.payloadPath, m.originalPath);
			else if (m.kind === "restore-symlink" && m.linkTarget !== undefined) {
				if (fs.lstatSync(m.originalPath, { throwIfNoEntry: false }) === undefined) {
					fs.symlinkSync(m.linkTarget, m.originalPath);
				}
				fs.rmSync(m.payloadPath, { force: true });
			} else fs.rmSync(m.payloadPath, { force: true });
		} catch (err) {
			log.warn(`[trash] 回滚失败（目标可能残留在 payload）: ${m.originalPath} · ${(err as Error).message}`);
		}
	}
	try { fs.rmSync(entryDir, { recursive: true, force: true }); } catch (err) {
		log.warn(`[trash] 条目目录回滚失败: ${entryDir} · ${(err as Error).message}`);
	}
}

/** 单目标入桶到指定条目（trashDelete 与 snapshotAsTrashEntry 共用原语）。relInside 决定载荷落位（恢复围栏单源）。 */
function captureTargetIntoEntry(targetAbsPath: string, entryDir: string, relInside: string, opts: TrashCaptureOptions | undefined): { target: TrashTarget; moved: MovedTarget } {
	const rename = opts?.rename ?? ((a: string, b: string) => fs.renameSync(a, b));
	const hashFile = opts?.sha256File ?? sha256FileSync;
	const st = fs.lstatSync(targetAbsPath, { throwIfNoEntry: false });
	if (!st) throw new CaptureError(`目标不存在（无可捕获本体）: ${targetAbsPath}`, "capture-failed");
	// BR-006：lstat 不跟随捕本体
	if (st.isSymbolicLink()) {
		const linkTarget = fs.readlinkSync(targetAbsPath);
		const payloadPath = path.join(entryDir, "payload", `${relInside}.link`);
		fs.mkdirSync(path.dirname(payloadPath), { recursive: true, mode: 0o700 });
		fs.writeFileSync(payloadPath, linkTarget, { mode: 0o600 });
		fs.unlinkSync(targetAbsPath);
		return {
			target: { originalPath: targetAbsPath, kind: "symlink", size: st.size, mode: st.mode & 0o777, relInside: `${relInside}.link`, sha256: hashFile(payloadPath) },
			moved: { payloadPath, originalPath: targetAbsPath, kind: "restore-symlink", linkTarget },
		};
	}
	const payloadPath = path.join(entryDir, "payload", relInside);
	fs.mkdirSync(path.dirname(payloadPath), { recursive: true, mode: 0o700 });
	try {
		rename(targetAbsPath, payloadPath);
		// 目录条目 size = 树内文件字节合计（rename 后原位已空，须在搬移前测量）
		const size = st.isDirectory() ? measureTreeSync(payloadPath).bytes : st.size;
		return {
			target: {
				originalPath: targetAbsPath,
				kind: st.isDirectory() ? "directory" : "file",
				size,
				mode: st.mode & 0o777,
				relInside,
			},
			moved: { payloadPath, originalPath: targetAbsPath, kind: "move-back" },
		};
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
	}
	// EXDEV：受限快照（BR-010）——预算先行，超限 oversize（源端未动）
	if (st.isDirectory()) {
		const { files, bytes } = measureTreeSync(targetAbsPath);
		if (files > EXDEV_MAX_FILES || bytes > EXDEV_MAX_BYTES) {
			throw new CaptureError(`oversize: 快照超预算（files=${files}/${EXDEV_MAX_FILES}, bytes=${bytes}/${EXDEV_MAX_BYTES}）: ${targetAbsPath}`, "oversize");
		}
		copyTreeSync(targetAbsPath, payloadPath);
		const first = firstFileSync(targetAbsPath);
		const sha = first ? hashFile(first) : undefined;
		fs.rmSync(targetAbsPath, { recursive: true, force: true });
		return {
			target: { originalPath: targetAbsPath, kind: "content-snapshot", size: bytes, mode: st.mode & 0o777, relInside, sha256: sha },
			moved: { payloadPath, originalPath: targetAbsPath, kind: "discard" }, // 源端已删——失败按 move-back 语义由 caller 处理（见下）
		};
	}
	if (st.size > EXDEV_MAX_BYTES) {
		throw new CaptureError(`oversize: 快照超预算（bytes=${st.size}/${EXDEV_MAX_BYTES}）: ${targetAbsPath}`, "oversize");
	}
	fs.copyFileSync(targetAbsPath, payloadPath);
	const digest = hashFile(payloadPath);
	if (digest !== hashFile(targetAbsPath)) {
		throw new CaptureError(`快照校验失败（不执行源端移除）: ${targetAbsPath}`, "verify-failed");
	}
	fs.unlinkSync(targetAbsPath);
	return {
		target: { originalPath: targetAbsPath, kind: "content-snapshot", size: st.size, mode: st.mode & 0o777, relInside, sha256: digest },
		moved: { payloadPath, originalPath: targetAbsPath, kind: "discard" }, // 源端已 unlink——失败须 copy 回源端
	};
}

/** 目录树测量（文件数/字节合计；EXDEV 预算前置，超限先拒后拷）。 */
function measureTreeSync(root: string): { files: number; bytes: number } {
	let files = 0;
	let bytes = 0;
	const walk = (dir: string): void => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isSymbolicLink()) continue; // 树内 symlink 不复制不计（BR-006 同口径）
			if (e.isDirectory()) walk(p);
			else { files++; bytes += fs.statSync(p).size; }
		}
	};
	walk(root);
	return { files, bytes };
}

function firstFileSync(root: string): string | undefined {
	const walk = (dir: string): string | undefined => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isSymbolicLink()) continue;
			if (e.isDirectory()) {
				const hit = walk(p);
				if (hit) return hit;
			} else return p;
		}
		return undefined;
	};
	return walk(root);
}

/** 目录树复制（EXDEV 回退；已过预算，逐文件落盘 0600）。 */
function copyTreeSync(src: string, dest: string): void {
	fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
	for (const e of fs.readdirSync(src, { withFileTypes: true })) {
		const from = path.join(src, e.name);
		const to = path.join(dest, e.name);
		if (e.isSymbolicLink()) continue;
		if (e.isDirectory()) copyTreeSync(from, to);
		else fs.copyFileSync(from, to);
	}
}

export function trashDelete(targetAbsPath: string, meta: { subject: string; origin: "approval" | "undo"; workspaceRoot?: string }, ctx: TrashCtx, opts?: TrashCaptureOptions): { entryId: string; bytes: number } {
	const nowMs = opts?.now?.() ?? Date.now();
	const entryId = genEntryId(nowMs);
	const entryDir = path.join(trashRootDir(ctx.stateDir), entryId);
	let moved: MovedTarget | undefined;
	try {
		// 惰性创建容器根（off 态零写盘的前置；mkdir 0700，detail §2.2）
		fs.mkdirSync(path.join(entryDir, "payload"), { recursive: true, mode: 0o700 });
		const { target, moved: m } = captureTargetIntoEntry(targetAbsPath, entryDir, path.basename(targetAbsPath), opts);
		moved = m;
		// EXDEV 目录快照：源端树已删——失败时载荷树搬回原位（move-back 语义修正）
		const effective: MovedTarget = target.kind === "content-snapshot" && fs.statSync(targetAbsPath, { throwIfNoEntry: false }) === undefined
			? { ...m, kind: "move-back" }
			: m;
		moved = effective;
		const manifest: TrashManifest = {
			version: 1,
			entryId,
			capturedAt: nowMs,
			subject: meta.subject,
			origin: meta.origin,
			retentionDays: ctx.config.retentionDays,
			targets: [{ ...target, workspaceRoot: meta.workspaceRoot ?? path.dirname(targetAbsPath) }],
			bytes: target.size,
		};
		const result = writeJsonDurable(path.join(entryDir, "manifest.json"), manifest);
		if (result.kind === "failed") throw new CaptureError(`manifest 写入失败: ${result.reason}`, "manifest-failed");
		if (result.kind === "uncertain") throw new CaptureError(`manifest 提交不可证实: ${result.reason}`, "manifest-uncertain");
		log.info(`[trash] capture ok: ${entryId} · ${target.size}B · ${meta.subject}`);
		return { entryId, bytes: target.size };
	} catch (err) {
		rollbackEntryDir(entryDir, moved ? [moved] : []);
		if (err instanceof CaptureError) throw err;
		throw new CaptureError(`入桶失败: ${(err as Error).message}`, "capture-failed");
	}
}

// —— API-003：undo 快照批量入桶（BR-009 双窗的持久窗侧）——
export function snapshotAsTrashEntry(paths: string[], meta: { subject: string; origin: "approval" | "undo"; workspaceRoot?: string }, ctx: TrashCtx, opts?: TrashCaptureOptions): string {
	const nowMs = opts?.now?.() ?? Date.now();
	const entryId = genEntryId(nowMs);
	const entryDir = path.join(trashRootDir(ctx.stateDir), entryId);
	const moved: MovedTarget[] = [];
	const targets: TrashTarget[] = [];
	try {
		fs.mkdirSync(path.join(entryDir, "payload"), { recursive: true, mode: 0o700 });
		let bytes = 0;
		const usedRel = new Set<string>();
		for (const p of paths) {
			// relInside 先行计算并作为载荷落位单源（manifest 与 payload 结构一致——恢复按 relInside 围栏；
			// 无 workspaceRoot 时多目标同名不同目录通过序号前缀防载荷覆盖）。
			const realRoot = meta.workspaceRoot ? safeRealRoot(meta.workspaceRoot) : undefined;
			let relInside = path.basename(p);
			if (realRoot) {
				const rel = path.relative(realRoot, path.resolve(p));
				if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) relInside = rel;
			}
			if (usedRel.has(relInside)) {
				let seq = 1;
				while (usedRel.has(`${seq}-${relInside}`)) seq += 1;
				relInside = `${seq}-${relInside}`;
			}
			usedRel.add(relInside);
			const { target, moved: m } = captureTargetIntoEntry(p, entryDir, relInside, opts);
			targets.push({ ...target, workspaceRoot: meta.workspaceRoot });
			moved.push(m);
			bytes += target.size;
		}
		const manifest: TrashManifest = {
			version: 1,
			entryId,
			capturedAt: nowMs,
			subject: meta.subject,
			origin: meta.origin,
			retentionDays: ctx.config.retentionDays,
			targets,
			bytes,
		};
		const result = writeJsonDurable(path.join(entryDir, "manifest.json"), manifest);
		if (result.kind === "failed") throw new CaptureError(`manifest 写入失败: ${result.reason}`, "manifest-failed");
		if (result.kind === "uncertain") throw new CaptureError(`manifest 提交不可证实: ${result.reason}`, "manifest-uncertain");
		log.info(`[trash] snapshot ok: ${entryId} · ${targets.length} targets · ${bytes}B · ${meta.subject}`);
		return entryId;
	} catch (err) {
		// BR-011 A1：已成功条目逆序搬回（move-back 语义；copy 语义载荷弃置——源端本就未动或须搬回）
		for (const m of [...moved].reverse()) {
			if (m.kind === "restore-symlink" && m.linkTarget !== undefined) {
				try {
					if (fs.lstatSync(m.originalPath, { throwIfNoEntry: false }) === undefined) {
						fs.symlinkSync(m.linkTarget, m.originalPath);
					}
					fs.rmSync(m.payloadPath, { force: true });
				} catch (rollErr) {
					log.warn(`[trash] 快照符号链接回滚失败: ${m.originalPath} · ${(rollErr as Error).message}`);
				}
			} else if (m.kind === "discard") {
				// 源端已被 unlink 的快照载荷按 move-back 处理（源端不在 = 载荷搬回原位）
				const srcGone = fs.statSync(m.originalPath, { throwIfNoEntry: false }) === undefined;
				try {
					if (srcGone) fs.renameSync(m.payloadPath, m.originalPath);
					else fs.rmSync(m.payloadPath, { force: true });
				} catch (rollErr) {
					log.warn(`[trash] 快照回滚失败: ${m.originalPath} · ${(rollErr as Error).message}`);
				}
			} else {
				try { fs.renameSync(m.payloadPath, m.originalPath); } catch (rollErr) {
					log.warn(`[trash] 快照回滚失败: ${m.originalPath} · ${(rollErr as Error).message}`);
				}
			}
		}
		try { fs.rmSync(entryDir, { recursive: true, force: true }); } catch (err) {
			log.warn(`[trash] 条目目录回滚失败: ${entryDir} · ${(err as Error).message}`);
		}
		if (err instanceof CaptureError) throw err;
		throw new CaptureError(`快照入桶失败: ${(err as Error).message}`, "capture-failed");
	}
}

function safeRealRoot(root: string): string | undefined {
	try { return fs.realpathSync(root); } catch { return undefined; }
}

// —— API-004：列表（capturedAt 降序，limit 缺省 20；损坏条目跳过计诊断）——
export async function listEntries(ctx: TrashCtx, opts?: { limit?: number }): Promise<TrashEntrySummary[]> {
	const limit = opts?.limit ?? 20;
	const now = Date.now();
	return listValidEntries(ctx)
		.sort((a, b) => b.manifest.capturedAt - a.manifest.capturedAt)
		.slice(0, Math.max(0, limit))
		.map(({ manifest }) => ({
			entryId: manifest.entryId,
			capturedAt: manifest.capturedAt,
			origin: manifest.origin,
			bytes: manifest.bytes,
			targets: manifest.targets.length,
			expiresInDays: Math.max(0, Math.floor((manifest.capturedAt + manifest.retentionDays * DAY_MS - now) / DAY_MS)),
			originalPaths: manifest.targets.map((t) => t.originalPath),
		}));
}

// —— API-005：恢复（目标存在 → conflict 拒并保全条目；层级缺失 → 重建；BR-017）——

/**
 * 恢复父链反链接围栏 + 层级重建（resolveSafeWorkspacePath 先例，approval-undo.ts:314 同款）：
 * 从原路径父目录向上找首个存在祖先——链上任一 symlink 即拒（fail-closed 抛错，条目保全）；
 * 缺失祖先由 mkdir recursive 重建（BR-016）。
 */
function ensureRestoreParent(originalPath: string): void {
	let cursor = path.dirname(originalPath);
	for (;;) {
		const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink()) throw new Error(`恢复路径祖先含符号链接，拒绝还原: ${cursor}`);
			break;
		}
		const up = path.dirname(cursor);
		if (up === cursor) break;
		cursor = up;
	}
	fs.mkdirSync(path.dirname(originalPath), { recursive: true, mode: 0o700 });
}

/**
 * [新增] 恢复条目至原路径（UC-008；BR-016/017）：
 * 1) 全量预检（原位置存在 → conflict 明细；payload 缺失 → missing）——任一命中零变更返回，
 *    条目保全可重试（零覆盖，BR-017）；
 * 2) 逐 target 按 kind 还原（file/directory rename（EXDEV 回退 copy）/symlink 按 payload 文本重建/
 *    content-snapshot copy+chmod+atomicReplace 保权限）；
 * 3) 单 target 中途失败 → 已恢复 target 逆序回收入 payload（失败仅诊断）→ 抛错（条目保留，
 *    绝不静默部分成功对外——半恢复防护，detail §3.5）；
 * 4) 全部成功 → 条目整条结算（rmTree）+ trash-state.lastRestoreAt。
 */
export async function restoreEntry(ctx: TrashCtx, entryId: string): Promise<RestoreOutcome> {
	const entryDir = path.join(trashRootDir(ctx.stateDir), entryId);
	const manifest = readValidManifest(entryDir, entryId);
	if (!manifest) throw new Error(`trash 条目不存在或已失效（无法恢复）: ${entryId}`);
	// 步骤1：全量预检（零变更快速返回——conflict 优先于 missing）
	const conflicts: RestoreOutcome["conflicts"] = [];
	const missing: RestoreOutcome["missing"] = [];
	for (const target of manifest.targets) {
		const st = fs.lstatSync(target.originalPath, { throwIfNoEntry: false });
		if (st) {
			conflicts.push({ originalPath: target.originalPath, reason: `恢复目标已存在（${st.isDirectory() ? "目录" : st.isSymbolicLink() ? "链接" : "文件"}），零覆盖拒绝（BR-017）` });
			continue;
		}
		const payloadPath = path.join(entryDir, "payload", target.relInside ?? path.basename(target.originalPath));
		if (!fs.existsSync(payloadPath)) missing.push({ originalPath: target.originalPath });
	}
	if (conflicts.length > 0 || missing.length > 0) {
		return { entryId, restored: [], conflicts, missing: missing.length > 0 ? missing : undefined };
	}
	// 步骤2..3：逐 target 还原 + 半恢复防护
	const restored: RestoreOutcome["restored"] = [];
	const rollbacks: Array<() => void> = [];
	try {
		for (const target of manifest.targets) {
			const payloadPath = path.join(entryDir, "payload", target.relInside ?? path.basename(target.originalPath));
			ensureRestoreParent(target.originalPath);
			if (target.kind === "symlink") {
				// 链接本体：payload 文本 = readlink 原文（capture 时记录）——按文本重建，绝不跟随
				const linkText = fs.readFileSync(payloadPath, "utf8");
				fs.symlinkSync(linkText, target.originalPath);
				rollbacks.push(() => { try { fs.unlinkSync(target.originalPath); } catch { /* 回收失败仅诊断 */ } });
			} else if (target.kind === "content-snapshot") {
				// EXDEV 快照：文件走 copy → chmod → 原子替换；目录走递归 cpSync（防 copyFileSync EISDIR）。
				const isDir = fs.lstatSync(payloadPath).isDirectory();
				if (isDir) {
					fs.cpSync(payloadPath, target.originalPath, { recursive: true, verbatimSymlinks: true });
					if (target.mode !== undefined) fs.chmodSync(target.originalPath, target.mode);
					rollbacks.push(() => { try { fs.rmSync(target.originalPath, { recursive: true, force: true }); } catch { /* 回收失败仅诊断 */ } });
				} else {
					const tmpPath = path.join(path.dirname(target.originalPath), `.${path.basename(target.originalPath)}.mpb-restore-${randomBytes(4).toString("hex")}`);
					fs.copyFileSync(payloadPath, tmpPath);
					if (target.mode !== undefined) fs.chmodSync(tmpPath, target.mode);
					atomicReplace(tmpPath, target.originalPath);
					rollbacks.push(() => { try { fs.rmSync(target.originalPath, { force: true }); } catch { /* 回收失败仅诊断 */ } });
				}
			} else {
				// file / directory：rename 直还（restore 期 EXDEV → 目录 cpSync / 文件 copyFileSync，payload 保留供重试回收）
				let copied = false;
				try {
					fs.renameSync(payloadPath, target.originalPath);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
					copied = true;
					if (target.kind === "directory" || fs.lstatSync(payloadPath).isDirectory()) {
						fs.cpSync(payloadPath, target.originalPath, { recursive: true, verbatimSymlinks: true });
					} else {
						fs.copyFileSync(payloadPath, target.originalPath);
					}
				}
				if (target.mode !== undefined) fs.chmodSync(target.originalPath, target.mode);
				rollbacks.push(() => {
					try {
						if (copied) fs.rmSync(target.originalPath, { recursive: true, force: true });
						else fs.renameSync(target.originalPath, payloadPath);
					} catch { /* 回收失败仅诊断 */ }
				});
			}
			restored.push({ originalPath: target.originalPath });
		}
	} catch (err) {
		for (const undo of rollbacks.reverse()) undo();
		log.warn(`[trash] 恢复中断，已恢复项逆序回收（条目保全可重试）: ${entryId} · ${(err as Error).message}`);
		throw err;
	}
	// 步骤4：结算（条目整条 rmTree）+ state 记录
	fs.rmSync(entryDir, { recursive: true, force: true });
	writeTrashState(ctx.stateDir, { ...readTrashState(ctx.stateDir), lastRestoreAt: Date.now() });
	log.info(`[trash] restore ok: ${entryId} · ${restored.length} targets · subject=${manifest.subject}`);
	return { entryId, restored, conflicts: [], missing: undefined };
}

// —— API-006：显式清除（dryRun 缺省 true 仅列清单；BR-018）——

/**
 * [新增] 显式清除全部条目（UC-009；BR-018）：
 * dryRun（缺省 true）= 仅返回有效条目清单与字节汇总，磁盘零变化；
 * dryRun=false = 有效条目 + 非有效垃圾同轮 rmTree + trash-state 复位
 * （确认与服务存活拒绝由调用方负责——CLI confirmDestructive + 控制通道探测惯例）。
 */
export async function purgeAll(ctx: TrashCtx, opts?: { dryRun?: boolean }): Promise<{ entries: TrashEntrySummary[]; bytes: number }> {
	const dryRun = opts?.dryRun !== false;
	const valid = listValidEntries(ctx);
	const now = Date.now();
	const entries: TrashEntrySummary[] = valid.map(({ manifest }) => ({
		entryId: manifest.entryId,
		capturedAt: manifest.capturedAt,
		origin: manifest.origin,
		bytes: manifest.bytes,
		targets: manifest.targets.length,
		expiresInDays: Math.max(0, Math.floor((manifest.capturedAt + manifest.retentionDays * DAY_MS - now) / DAY_MS)),
		originalPaths: manifest.targets.map((t) => t.originalPath),
	}));
	const bytes = valid.reduce((sum, v) => sum + v.manifest.bytes, 0);
	if (dryRun) {
		log.info(`[trash] purge dry-run: ${entries.length} entries · ${bytes}B`);
		return { entries, bytes };
	}
	const root = trashRootDir(ctx.stateDir);
	let names: string[] = [];
	try {
		names = fs.readdirSync(root);
	} catch {
		names = []; // 空桶
	}
	for (const name of names) {
		try {
			fs.rmSync(path.join(root, name), { recursive: true, force: true });
		} catch (err) {
			log.warn(`[trash] purge 清理失败（跳过，留待下轮收敛）: ${name} · ${(err as Error).message}`);
		}
	}
	writeTrashState(ctx.stateDir, {});
	log.info(`[trash] purge done: ${entries.length} entries · ${bytes}B · dryRun=false`);
	return { entries, bytes };
}

// —— API-007：保留期清扫（retentionDays=0 或 disabled 时 no-op；BR-012）——
export async function sweepExpired(ctx: TrashCtx, now?: number): Promise<{ removed: number; bytes: number }> {
	// BR-012/BR-005：disabled 或 retentionDays=0 = 语义关闭，no-op（条目原样）
	if (!ctx.config.enabled || !(ctx.config.retentionDays > 0)) return { removed: 0, bytes: 0 };
	const nowMs = now ?? Date.now();
	const cutoff = nowMs - ctx.config.retentionDays * DAY_MS;
	let removed = 0;
	let bytes = 0;
	try {
		const root = trashRootDir(ctx.stateDir);
		let names: string[];
		try { names = fs.readdirSync(root); } catch { return { removed, bytes }; }
		for (const name of names) {
			const dir = path.join(root, name);
			let expired = false;
			let entryBytes = 0;
			const manifest = readValidManifest(dir, name);
			if (manifest) {
				expired = manifest.capturedAt + manifest.retentionDays * DAY_MS <= nowMs; // capturedAt 权威（BR-012）
				entryBytes = manifest.bytes;
			} else {
				// 非有效条目：capturedAt 不可读 → 按目录 mtime 判届满，垃圾清理 + 诊断（detail §3.6）
				try {
					const m = fs.statSync(dir).mtimeMs;
					expired = m + ctx.config.retentionDays * DAY_MS <= nowMs;
				} catch { continue; }
			}
			if (!expired) continue;
			try {
				fs.rmSync(dir, { recursive: true, force: true });
				removed++;
				bytes += entryBytes;
			} catch (err) {
				log.warn(`[trash] 过期条目删除失败（留待下轮）: ${name} · ${(err as Error).message}`);
			}
		}
	} catch (err) {
		log.warn(`[trash] sweepExpired 失败（不外抛）: ${(err as Error).message}`);
	}
	return { removed, bytes };
}

// —— API-008：容量护栏（capturedAt 升序驱逐至限额内；BR-013）——
export async function enforceTrashCapacity(ctx: TrashCtx, maxBytes: number, opts?: { rmTree?: (p: string) => void }): Promise<{ removed: number; bytes: number }> {
	const rmTree = opts?.rmTree ?? ((p: string) => fs.rmSync(p, { recursive: true, force: true }));
	if (!(maxBytes > 0)) return { removed: 0, bytes: 0 }; // 护栏关（BR-013 默认 maxTotalMiB=0）
	let removed = 0;
	let bytes = 0;
	try {
		const entries = listValidEntries(ctx).sort((a, b) => a.manifest.capturedAt - b.manifest.capturedAt); // 升序：最旧优先
		let total = 0;
		const sizes = new Map<string, number>();
		for (const e of entries) {
			total += e.manifest.bytes;
			sizes.set(e.manifest.entryId, e.manifest.bytes);
		}
		for (const e of entries) {
			if (total <= maxBytes) break;
			try {
				rmTree(e.dir);
				const size = sizes.get(e.manifest.entryId) ?? 0;
				total -= size;
				removed++;
				bytes += size;
			} catch (err) {
				log.warn(`[trash] 容量驱逐失败（跳过续驱逐）: ${e.manifest.entryId} · ${(err as Error).message}`);
			}
		}
	} catch (err) {
		log.warn(`[trash] enforceTrashCapacity 失败（不外抛）: ${(err as Error).message}`);
	}
	return { removed, bytes };
}

// —— API-009：聚合状态（/status 与 doctor 披露消费；只读；BR-020）——
export async function trashStats(ctx: TrashCtx): Promise<TrashStats> {
	const enabled = ctx.config.enabled && ctx.config.retentionDays > 0; // BR-012：retentionDays=0 语义关闭
	const entries = await listEntries(ctx, { limit: 100_000 });
	const lastRestoreAt = readTrashState(ctx.stateDir).lastRestoreAt;
	return {
		enabled,
		retentionDays: ctx.config.retentionDays,
		entryCount: entries.length,
		totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0),
		// 无恢复记录时省略键（undefined 键不过 deepStrictEqual——调用方 `!== undefined` 判定不受影响）
		...(lastRestoreAt !== undefined ? { lastRestoreAt } : {}),
	};
}

// —— API-010：doctor 体检组（可写性/EXDEV 预检/护栏状态；off 明示未启用；BR-010/020）——

/** doctor 探针注入（测试用；缺省真实 fs.statSync().dev）。 */
export interface TrashDoctorProbe {
	devOf?: (p: string) => number | undefined;
}

type TrashDoctorCheck = {
	id: string;
	label: string;
	status: "ok" | "warn" | "error" | "info";
	detail: string;
	suggestion?: string;
};

export async function trashDoctorChecks(config: TrashCtx, ctx?: TrashDoctorProbe): Promise<TrashDoctorCheck[]> {
	if (!config.config.enabled || !(config.config.retentionDays > 0)) {
		// BR-020：off 明示（合法稳态不误报；info 零打扰，orcaDoctorChecks 先例）
		return [{
			id: "trash", label: "Trash", status: "info",
			detail: "删除暂存未启用（delete.trash.enabled=false 或 retentionDays=0；删除为不可逆现状语义，合法稳态）",
		}];
	}
	const checks: TrashDoctorCheck[] = [];
	const root = trashRootDir(config.stateDir);
	// trash-dir 可写性（probe mkdir+rm；探测目录即建即清，不留持久痕迹）
	const probeDir = path.join(root, ".doctor-probe");
	try {
		fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
		fs.rmSync(probeDir, { recursive: true, force: true });
		checks.push({ id: "trash-dir", label: "Trash", status: "ok", detail: `trash 根可写（probe 通过：${root}）` });
	} catch (err) {
		checks.push({
			id: "trash-dir", label: "Trash", status: "error",
			detail: `trash 根不可写：${(err as Error).message}`,
			suggestion: "检查 <stateDir>/tmp 的挂载与权限（不可写时 trash 捕获失败——删除按 fail-closed 保留原状，不会退化为物理删除）",
		});
	}
	// trash-exdev 同卷性预检（BR-010）：stateDir 与 tmp 跨卷时捕获自动走复制回退
	const devOf = ctx?.devOf ?? ((p: string): number | undefined => {
		try { return fs.statSync(p).dev; } catch { return undefined; }
	});
	const devState = devOf(config.stateDir);
	const devTmp = devOf(path.join(config.stateDir, "tmp"));
	if (devState === undefined || devTmp === undefined) {
		checks.push({
			id: "trash-exdev", label: "Trash", status: "warn",
			detail: "同卷性探测失败（stat 不可得）——捕获按复制回退语义兜底",
			suggestion: "检查 <stateDir>/tmp 存在性",
		});
	} else if (devState === devTmp) {
		checks.push({ id: "trash-exdev", label: "Trash", status: "ok", detail: `同卷（rename 直达；dev ${devState}）——EXDEV 预检通过（BR-010）` });
	} else {
		log.warn(`[trash] EXDEV 预检：stateDir 与 tmp 跨卷（dev ${devState} vs ${devTmp}）——捕获走复制回退`);
		checks.push({
			id: "trash-exdev", label: "Trash", status: "warn",
			detail: `跨卷（EXDEV；stateDir dev ${devState} ≠ tmp dev ${devTmp}）——捕获自动走复制回退（单条目预算降级 20MB/200 文件，可用性不受影响）`,
			suggestion: "如需同卷直移，将状态目录与 tmp 置于同一文件系统",
		});
	}
	// trash-capacity：保留期/护栏参数展示（BR-019）+ 占用与余量（BR-013 护栏状态）
	const maxBytes = config.config.maxTotalMiB > 0 ? config.config.maxTotalMiB * 1024 * 1024 : 0;
	const entries = await listEntries(config, { limit: 100_000 });
	const used = entries.reduce((sum, e) => sum + e.bytes, 0);
	const mib = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	if (!(maxBytes > 0)) {
		checks.push({
			id: "trash-capacity", label: "Trash", status: "ok",
			detail: `保留 ${config.config.retentionDays} 天 · 容量护栏未设上限（当前 ${entries.length} 条 / 占用 ${mib(used)}）`,
		});
	} else {
		const over = used > maxBytes;
		checks.push({
			id: "trash-capacity", label: "Trash", status: over ? "warn" : "ok",
			detail: `保留 ${config.config.retentionDays} 天 · 容量护栏 ${config.config.maxTotalMiB} MiB（当前占用 ${mib(used)}，余量 ${mib(Math.max(0, maxBytes - used))}）`,
			...(over ? { suggestion: "护栏已超限：随 tmp 清理按 capturedAt 升序自动驱逐至限额内（BR-013）" } : {}),
		});
	}
	return checks;
}

