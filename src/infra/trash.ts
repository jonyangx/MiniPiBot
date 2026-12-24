// ====== 增量开发注释 [新增文件]（001-trash-mechanism / 002-reversible-deletion）======
/**
 * [新增] TODO: trash 原语单点模块 - 增量开发（Flow 3 实现本文件全部函数体）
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
 * 业务规则映射（实现时逐条落实）：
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
import { randomBytes } from "node:crypto";
import { log } from "./logger.ts";
import { writeJsonDurable } from "../config/durable-write.ts";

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
export function trashDelete(_targetAbsPath: string, _meta: { subject: string; origin: "approval" | "undo" }, _ctx: TrashCtx): { entryId: string; bytes: number } {
	// TODO: 步骤1 - mkdir trash 根（0700，BR-014 注册键见 tmp-cleanup.ts）；
	// 步骤2 - lstat 不跟随捕本体（BR-006）；rename 同卷零拷贝，EXDEV 走受限快照
	//（20MB/200 文件上限，超限抛 CaptureError，BR-010）；
	// 步骤3 - 先内容后 manifest.json 原子写 0600；
	// 步骤4 - 抛错即失败，绝不回退物理删除（调用方按 A1 收口，BR-011）。
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
}

// —— API-003：undo 快照批量入桶（BR-009 双窗的持久窗侧）——
export function snapshotAsTrashEntry(_paths: string[], _meta: { subject: string; origin: "approval" | "undo" }, _ctx: TrashCtx): string {
	// TODO: 多目标 targets[]；任一失败 → 已成功条目逆序搬回（rollbackCaptured，BR-011）。
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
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
export async function restoreEntry(_ctx: TrashCtx, _entryId: string): Promise<RestoreOutcome> {
	// TODO: 步骤1 - 读 manifest；步骤2 - 逐 target 按 relInside 围栏逐段反链接
	//（resolveSafeWorkspacePath 先例）；步骤3 - 原位置 lstat 存在 → conflict；
	// 步骤4 - 还原内容/权限/链接形态；步骤5 - 结算 manifest（幂等）。
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
}

// —— API-006：显式清除（dryRun 缺省 true 仅列清单；BR-018）——
export async function purgeAll(_ctx: TrashCtx, _opts: { dryRun?: boolean }): Promise<{ entries: TrashEntrySummary[]; bytes: number }> {
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
}

// —— API-007：保留期清扫（retentionDays=0 或 disabled 时 no-op；BR-012）——
export async function sweepExpired(_ctx: TrashCtx, _now?: number): Promise<{ removed: number; bytes: number }> {
	// TODO: 整条删除；清单损坏按垃圾清理 + 诊断计数。失败仅 log.warn 不外抛。
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
}

// —— API-008：容量护栏（capturedAt 升序驱逐至限额内；BR-013）——
export async function enforceTrashCapacity(_ctx: TrashCtx, _maxBytes: number): Promise<{ removed: number; bytes: number }> {
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
}

// —— API-009：聚合状态（/status 与 doctor 披露消费；只读；BR-020）——
export async function trashStats(_ctx: TrashCtx): Promise<TrashStats> {
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
}

// —— API-010：doctor 体检组（可写性/EXDEV 预检/护栏状态；off 明示未启用；BR-010/020）——
export async function trashDoctorChecks(_config: unknown, _ctx?: unknown): Promise<Array<{ id: string; label: string; status: string; detail: string }>> {
	// TODO: EXDEV 预检 = 试写探针跨 trash 根与 tmpDir 比对设备号；off → info 单行披露。
	throw new Error("待实现 - 增量开发（001-trash-mechanism Flow 3）");
}

// ====== 增量开发注释结束 ======
