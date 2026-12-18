import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { readConfigObject, writeJsonAtomic } from "../config/config-files.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { containsPath } from "../infra/workspaces.ts";
import { log } from "../infra/logger.ts";

/**
 * BRD-012 自我修复闭环的宿主状态存储（issues / projects / governance / 事务单）。
 * 全部 0600 + 原子写（writeJsonAtomic）；schema fail-closed（坏结构即报错，不静默降级）。
 * 本模块不 import pi SDK——`minipibot self-repair boot-rollback` 需在零 SDK 负载下运行。
 */

export const SELF_REPAIR_DIR = "self-repair";

export function selfRepairPath(stateDir: string, ...parts: string[]): string {
	return path.join(stateDir, SELF_REPAIR_DIR, ...parts);
}

function writeStore(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	writeJsonAtomic(file, value);
	try { fs.chmodSync(file, 0o600); } catch { /* 平台不支持则忽略 */ }
}

/* ================= R1：缺陷 Issue 仓库 ================= */

export type IssueStatus = "open" | "fixing" | "pending-release" | "verified" | "dismissed" | "rolled-back";

export interface Issue {
	id: string;
	/** 标准化指纹（同指纹合并证据计数、去重推送、冷却治理）。 */
	fingerprint: string;
	title: string;
	symptom: string;
	rootCauseHypothesis?: string;
	/** 证据引用（诊断事件摘要行 / 日志采样行 / failure-queue 计数）。 */
	evidenceRefs: string[];
	/** 建议目标项目（默认 self；外部项目须显式指定）。 */
	suggestedProject: string;
	/** 影响模块猜测（如 src/chat/router.ts）。 */
	module?: string;
	severity: "low" | "medium" | "high";
	status: IssueStatus;
	createdAt: number;
	updatedAt: number;
	lastSeenAt: number;
	/** 同指纹证据合并计数。 */
	occurrences: number;
	/** 已进入修复流程次数（≤ maxPerFingerprint）。 */
	repairAttempts: number;
	/** 冷却截止（dismiss 或修复失败后；期内不再重复提议）。 */
	cooldownUntil?: number;
	lastRepairId?: string;
}

const ISSUES_CAP = 50;

export function fingerprintOf(title: string, module?: string): string {
	const normalized = title.toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
	return createHash("sha256").update(`${normalized}|${(module ?? "").toLowerCase()}`).digest("hex").slice(0, 16);
}

export class IssueStore {
	private readonly stateDir: string;
	private now: () => number;

	constructor(stateDir: string, now?: () => number) {
		this.stateDir = stateDir;
		this.now = now ?? Date.now;
	}

	private file(): string {
		return selfRepairPath(this.stateDir, "issues.json");
	}

	private load(): { issues: Issue[] } {
		const raw = readConfigObject(this.file());
		if (!raw) return { issues: [] };
		const issues = raw.issues;
		if (!Array.isArray(issues)) throw new Error(`issues.json 结构非法：issues 必须是数组`);
		for (const it of issues) {
			if (!it || typeof it !== "object" || typeof (it as Issue).id !== "string" || typeof (it as Issue).fingerprint !== "string") {
				throw new Error("issues.json 结构非法：issue 缺少 id/fingerprint");
			}
		}
		return { issues: issues as Issue[] };
	}

	/** 同指纹未冷却 → 合并计数；否则新建。返回 merged 便于调用方决定是否推送卡片。 */
	upsert(candidate: { fingerprint: string; title: string; symptom?: string; rootCauseHypothesis?: string; evidenceRefs?: string[]; suggestedProject?: string; module?: string; severity?: Issue["severity"] }): { issue: Issue; merged: boolean } {
		const { issues } = this.load();
		const ts = this.now();
		const symptom = (candidate.symptom ?? "").slice(0, 800);
		const existing = issues.find((it) => it.fingerprint === candidate.fingerprint);
		if (existing) {
			existing.lastSeenAt = ts;
			existing.occurrences += 1;
			existing.updatedAt = ts;
			if (symptom && symptom !== existing.symptom) existing.symptom = symptom;
			if (candidate.evidenceRefs?.length) {
				existing.evidenceRefs = [...existing.evidenceRefs, ...candidate.evidenceRefs].slice(-8);
			}
			writeStore(this.file(), { issues });
			return { issue: existing, merged: true };
		}
		const issue: Issue = {
			id: `iss-${createHash("sha256").update(`${ts}-${randomUUID()}-${candidate.title}`).digest("hex").slice(0, 6)}`,
			fingerprint: candidate.fingerprint,
			title: (candidate.title ?? "未命名问题").slice(0, 200),
			symptom,
			rootCauseHypothesis: candidate.rootCauseHypothesis?.slice(0, 600),
			evidenceRefs: (candidate.evidenceRefs ?? []).slice(-8),
			suggestedProject: candidate.suggestedProject ?? "self",
			module: candidate.module,
			severity: candidate.severity ?? "medium",
			status: "open",
			createdAt: ts,
			updatedAt: ts,
			lastSeenAt: ts,
			occurrences: 1,
			repairAttempts: 0,
		};
		issues.push(issue);
		// 容量上限：最旧的已终态优先淘汰，否则最旧者。
		while (issues.length > ISSUES_CAP) {
			const idx = issues.findIndex((it) => it.status === "verified" || it.status === "dismissed" || it.status === "rolled-back");
			issues.splice(idx === -1 ? 0 : idx, 1);
		}
		writeStore(this.file(), { issues });
		return { issue, merged: false };
	}

	get(id: string): Issue | undefined {
		return this.load().issues.find((it) => it.id === id || it.id === `iss-${id}`);
	}

	list(): Issue[] {
		return [...this.load().issues].sort((a, b) => b.updatedAt - a.updatedAt);
	}

	markStatus(id: string, status: IssueStatus, patch?: Partial<Issue>): Issue | undefined {
		const { issues } = this.load();
		const issue = issues.find((it) => it.id === id);
		if (!issue) return undefined;
		issue.status = status;
		issue.updatedAt = this.now();
		Object.assign(issue, patch ?? {});
		writeStore(this.file(), { issues });
		return issue;
	}

	/** dismiss：进入冷却期（默认 7 天，与 config.cooldownDays 对齐由调用方传毫秒）。 */
	dismiss(id: string, cooldownMs: number): string {
		const { issues } = this.load();
		const issue = issues.find((it) => it.id === id);
		if (!issue) return `未找到 Issue ${id}。`;
		issue.status = "dismissed";
		issue.updatedAt = this.now();
		issue.cooldownUntil = this.now() + cooldownMs;
		writeStore(this.file(), { issues });
		return `${issue.id} 已忽略；同指纹问题在冷却期内不再重复提议。`;
	}

	/** 指纹是否在冷却中。 */
	isCoolingDown(fingerprint: string): boolean {
		const issue = this.load().issues.find((it) => it.fingerprint === fingerprint);
		return !!issue?.cooldownUntil && issue.cooldownUntil > this.now();
	}
}

/* ================= R2：源代码项目注册表 ================= */

export interface ProjectConfig {
	/** kebab-case 唯一标识；保留名 self 不可注册。 */
	name: string;
	repoDir: string;
	branchBase?: string;
	buildCmd?: string;
	testCmd?: string;
	installCmd?: string;
	restartCmd?: string;
	verifyCmd?: string;
	/** 验收失败时优先执行（未配置则回退 fromCommit 恢复）。 */
	rollbackCmd?: string;
	/** 附加受保护路径（与内置敏感清单取 union）。 */
	protectedPaths?: string[];
	/** full = 完整安装重启闭环；patch-only = 只交付分支/补丁（R8）。 */
	applyMode: "full" | "patch-only";
	/** 修复子阶段委派引擎（R8.3；默认 pi，支持 claude / agy / codex）。 */
	repairEngine?: "pi" | "claude" | "agy" | "codex";
}

export interface ResolvedProject extends ProjectConfig {
	isSelf: boolean;
	/** 仅 self：source = Node 直跑源码；binary = MINIPIBOT_COMPILED_EXECUTABLE 编译二进制。 */
	deployMode?: "source" | "binary";
}

export const PROJECT_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** BRD R3.3：self 默认受保护路径（红线扫描基线）。 */
export const SELF_PROTECTED_DEFAULTS: readonly string[] = [
	"src/chat/approval.ts", "src/chat/approval-", "src/chat/assembly.ts", "src/chat/self-repair/",
	"src/ops/self-repair-", "src/gateway/", "src/config/pairing.ts", "src/ops/ops.ts",
	"tools/bash.ts", "tools/coding-exec.ts", "tools/coding-sandbox.ts", "tools/risk.ts",
	"package.json", "package-lock.json",
	"deploy/", "scripts/", ".env",
];

export function projectsFilePath(stateDir: string): string {
	return path.join(stateDir, "projects.json");
}

function validateProjectEntry(entry: unknown, index: number): ProjectConfig {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
		throw new Error(`projects.json[${index}] 必须是对象`);
	}
	const e = entry as Record<string, unknown>;
	for (const key of ["name", "repoDir"] as const) {
		if (typeof e[key] !== "string" || !(e[key] as string).trim()) {
			throw new Error(`projects.json[${index}].${key} 必须是非空字符串`);
		}
	}
	const name = e.name as string;
	if (name === "self") throw new Error("projects.json：保留名 self 不可注册");
	if (!PROJECT_NAME_RE.test(name)) throw new Error(`projects.json[${index}].name 非法（须 kebab-case）：${name}`);
	if (!path.isAbsolute(e.repoDir as string)) throw new Error(`projects.json[${index}].repoDir 必须是绝对路径`);
	for (const key of ["branchBase", "buildCmd", "testCmd", "installCmd", "restartCmd", "verifyCmd", "rollbackCmd"] as const) {
		if (e[key] !== undefined && typeof e[key] !== "string") throw new Error(`projects.json[${index}].${key} 必须是字符串`);
	}
	if (e.protectedPaths !== undefined && !Array.isArray(e.protectedPaths)) throw new Error(`projects.json[${index}].protectedPaths 必须是字符串数组`);
	if (e.applyMode !== undefined && e.applyMode !== "full" && e.applyMode !== "patch-only") {
		throw new Error(`projects.json[${index}].applyMode 非法：${String(e.applyMode)}`);
	}
	if (e.repairEngine !== undefined && e.repairEngine !== "pi" && e.repairEngine !== "claude" && e.repairEngine !== "agy" && e.repairEngine !== "codex") {
		throw new Error(`projects.json[${index}].repairEngine 非法：${String(e.repairEngine)}`);
	}
	return {
		name, repoDir: e.repoDir as string,
		branchBase: e.branchBase as string | undefined,
		buildCmd: e.buildCmd as string | undefined,
		testCmd: e.testCmd as string | undefined,
		installCmd: e.installCmd as string | undefined,
		restartCmd: e.restartCmd as string | undefined,
		verifyCmd: e.verifyCmd as string | undefined,
		rollbackCmd: e.rollbackCmd as string | undefined,
		protectedPaths: (e.protectedPaths as string[] | undefined)?.filter((p) => typeof p === "string" && p.trim()),
		applyMode: (e.applyMode as "full" | "patch-only") ?? "full",
		repairEngine: e.repairEngine as ProjectConfig["repairEngine"],
	};
}

/** fail-closed 读取项目注册表（文件缺失 = 空表；坏结构抛错）。 */
export function loadProjects(stateDir: string): ProjectConfig[] {
	const raw = readConfigObject(projectsFilePath(stateDir));
	if (!raw) return [];
	if (raw.projects === undefined) return [];
	if (!Array.isArray(raw.projects)) throw new Error("projects.json 结构非法：projects 必须是数组");
	return raw.projects.map((entry, i) => validateProjectEntry(entry, i));
}

export function saveProjects(stateDir: string, projects: ProjectConfig[]): void {
	writeStore(projectsFilePath(stateDir), { projects });
}

/** 路径校验（复用 workspaces.ts 规则）：realpath、不覆盖 HOME、git 仓库、不与 stateDir 重叠。 */
export function validateProjectRepo(repoDir: string, stateDir: string, homeDir = os.homedir()): string {
	let real: string;
	try { real = fs.realpathSync(repoDir); } catch {
		throw new Error(`项目目录不存在或不可解析：${repoDir}`);
	}
	const st = fs.statSync(real);
	if (!st.isDirectory()) throw new Error(`项目路径不是目录：${real}`);
	let homeReal: string;
	try { homeReal = fs.realpathSync(homeDir); } catch { homeReal = path.resolve(homeDir); }
	if (containsPath(real, homeReal)) {
		throw new Error(`项目路径不允许覆盖用户主目录：${real}`);
	}
	if (!fs.existsSync(path.join(real, ".git"))) {
		throw new Error(`项目路径不是 git 仓库（缺 .git）：${real}`);
	}
	let stateReal: string;
	try { stateReal = fs.realpathSync(stateDir); } catch { stateReal = path.resolve(stateDir); }
	if (containsPath(real, stateReal) || containsPath(stateReal, real)) {
		throw new Error(`项目路径不允许与状态目录重叠：${real}`);
	}
	return real;
}

/** 解析目标项目：self 内置（deployMode 按运行态自动识别），外部项目走注册表校验。 */
export function resolveProject(config: AppConfig, name?: string): ResolvedProject {
	const target = (name ?? "self").trim();
	if (target === "self") {
		const repoDir = config.repoDir;
		if (!fs.existsSync(path.join(repoDir, ".git"))) {
			throw new Error(`self 源码仓库不可用：${repoDir} 不是 git 仓库。请配置 MINIPIBOT_REPO_DIR 指向 MiniPiBot 源码目录。`);
		}
		return {
			name: "self",
			repoDir,
			applyMode: config.selfRepair.selfApplyMode ?? "patch-only",
			isSelf: true,
			deployMode: process.env.MINIPIBOT_COMPILED_EXECUTABLE ? "binary" : "source",
		};
	}
	const project = loadProjects(config.stateDir).find((p) => p.name === target);
	if (!project) {
		const known = ["self", ...loadProjects(config.stateDir).map((p) => p.name)].join(", ");
		throw new Error(`未注册的源代码项目：${target}（可用：${known}）。可用 minipibot setup project add 注册。`);
	}
	project.repoDir = validateProjectRepo(project.repoDir, config.stateDir);
	return { ...project, isSelf: false };
}

/* ================= R7：治理状态（熔断/配额/冻结） ================= */

export interface FingerprintAttempt {
	count: number;
	updatedAt: number;
}

export interface GovernanceState {
	/** 连续 2 次回滚后冻结；/reflect resume 解冻。 */
	paused: boolean;
	pauseReason?: string;
	consecutiveRollbacks: number;
	/** 每日发布配额计数 { day: YYYY-MM-DD, count }。 */
	dailyCount: { day: string; count: number };
	/** 指纹 → 已进入修复次数与最近尝试时间（兼容旧盘 number 条目）。 */
	fingerprintAttempts: Record<string, FingerprintAttempt>;
	/** 最近一次发布时间（人工回滚提示用）。 */
	lastPublishedAt?: number;
	lastRepairId?: string;
}

function normalizeFingerprintAttempts(raw: unknown): Record<string, FingerprintAttempt> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, FingerprintAttempt> = {};
	for (const [fp, v] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
			out[fp] = { count: v, updatedAt: 0 };
		} else if (v && typeof v === "object" && !Array.isArray(v)) {
			const rec = v as { count?: unknown; updatedAt?: unknown };
			const count = typeof rec.count === "number" && Number.isFinite(rec.count) && rec.count >= 0 ? rec.count : 0;
			const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) && rec.updatedAt >= 0 ? rec.updatedAt : 0;
			out[fp] = { count, updatedAt };
		}
	}
	return out;
}

export class GovernanceStore {
	private readonly stateDir: string;
	private now: () => number;

	constructor(stateDir: string, now?: () => number) {
		this.stateDir = stateDir;
		this.now = now ?? Date.now;
	}

	private file(): string {
		return selfRepairPath(this.stateDir, "state.json");
	}

	snapshot(): GovernanceState {
		const raw = readConfigObject(this.file());
		if (!raw) return { paused: false, consecutiveRollbacks: 0, dailyCount: { day: "", count: 0 }, fingerprintAttempts: {} };
		return {
			paused: raw.paused === true,
			pauseReason: typeof raw.pauseReason === "string" ? raw.pauseReason : undefined,
			consecutiveRollbacks: typeof raw.consecutiveRollbacks === "number" ? raw.consecutiveRollbacks : 0,
			dailyCount: raw.dailyCount && typeof raw.dailyCount === "object"
				? raw.dailyCount as GovernanceState["dailyCount"]
				: { day: "", count: 0 },
			fingerprintAttempts: normalizeFingerprintAttempts(raw.fingerprintAttempts),
			lastPublishedAt: typeof raw.lastPublishedAt === "number" ? raw.lastPublishedAt : undefined,
			lastRepairId: typeof raw.lastRepairId === "string" ? raw.lastRepairId : undefined,
		};
	}

	private mutate(fn: (state: GovernanceState) => void): GovernanceState {
		const state = this.snapshot();
		fn(state);
		writeStore(this.file(), state);
		return state;
	}

	private today(): string {
		const d = new Date(this.now());
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
	}

	private effectiveAttempts(entry: FingerprintAttempt | undefined, cooldownMs?: number): number {
		if (!entry || entry.count <= 0) return 0;
		if (entry.updatedAt > 0 && cooldownMs && cooldownMs > 0 && (this.now() - entry.updatedAt >= cooldownMs)) {
			return 0;
		}
		return entry.count;
	}

	/** 能否进入修复流程：冻结 / 每日配额 / 指纹冷却与次数上限。 */
	canStartRepair(fingerprint: string, opts: { dailyQuota: number; maxPerFingerprint: number; cooldownMs?: number }): { ok: boolean; reason?: string } {
		const state = this.snapshot();
		if (state.paused) return { ok: false, reason: `自修流水线已冻结（${state.pauseReason ?? "连续回滚"}）；请管理员执行 /reflect resume 解冻。` };
		const day = this.today();
		const count = state.dailyCount.day === day ? state.dailyCount.count : 0;
		if (count >= opts.dailyQuota) return { ok: false, reason: `已达每日自修发布上限（${count}/${opts.dailyQuota}），明日再试。` };
		const attempts = this.effectiveAttempts(state.fingerprintAttempts[fingerprint], opts.cooldownMs);
		if (attempts >= opts.maxPerFingerprint) {
			return { ok: false, reason: `该问题指纹已进入修复 ${attempts} 次（上限 ${opts.maxPerFingerprint}），已冷却；请人工排查。` };
		}
		return { ok: true };
	}

	/** 记录进入修复流程（只计指纹尝试次数，不消耗每日发布配额）。 */
	recordRepairStarted(fingerprint: string, repairId: string, cooldownMs?: number): void {
		this.mutate((state) => {
			const base = this.effectiveAttempts(state.fingerprintAttempts[fingerprint], cooldownMs);
			state.fingerprintAttempts[fingerprint] = { count: base + 1, updatedAt: this.now() };
			state.lastRepairId = repairId;
		});
	}

	/** 记录完成一次自修发布（计入每日发布配额）。 */
	recordRepairPublished(repairId?: string): void {
		this.mutate((state) => {
			const day = this.today();
			if (state.dailyCount.day !== day) state.dailyCount = { day, count: 0 };
			state.dailyCount.count += 1;
			if (repairId) state.lastRepairId = repairId;
		});
	}

	recordRollback(reason: string): { frozen: boolean } {
		const state = this.mutate((s) => {
			s.consecutiveRollbacks += 1;
			if (s.consecutiveRollbacks >= 2) {
				s.paused = true;
				s.pauseReason = `连续 ${s.consecutiveRollbacks} 次自动回滚（最近原因：${reason.slice(0, 120)}）`;
			}
		});
		return { frozen: state.paused };
	}

	recordVerified(): void {
		this.mutate((s) => { s.consecutiveRollbacks = 0; s.lastPublishedAt = this.now(); });
	}

	resume(): string {
		const state = this.snapshot();
		if (!state.paused) return "自修流水线未处于冻结状态。";
		this.mutate((s) => {
			s.paused = false;
			s.pauseReason = undefined;
			s.consecutiveRollbacks = 0;
			s.fingerprintAttempts = {};
		});
		return "自修流水线已解冻。";
	}
}

/* ================= R5/R6：持久化自修事务单 ================= */

export type RepairPhase =
	| "analyzing" | "fixing" | "gating" | "pending-approval" | "installing"
	| "restarting" | "verifying" | "verified" | "rolling-back" | "rolled-back" | "rollback-failed"
	| "failed" | "delivered" | "cancelled";

export interface RepairTransaction {
	repairId: string;
	issueId?: string;
	project: string;
	deployMode?: "source" | "binary";
	repoDir: string;
	branch: string;
	worktreeDir: string;
	fromCommit: string;
	toCommit?: string;
	/** 备份产物（node_modules / 旧二进制），回滚用；boot-guard.sh 按 grep 解析，字段保持扁平。 */
	installPrepared?: boolean;
	backupNodeModules?: string;
	nodeModulesBaseline?: { dev: number; ino: number };
	nodeModulesWasAbsent?: boolean;
	backupBinary?: string;
	binaryPath?: string;
	runtimeBefore?: string | null;
	externalMayHaveChanged?: boolean;
	rollbackCommand?: string;
	chatKey: string;
	owner: string;
	phase: RepairPhase;
	/** restarting/verifying 阶段的就绪与验收截止。 */
	verifyDeadline?: number;
	verifyBudgetMs?: number;
	/** 定向回归测试文件（重启后验收跑）。 */
	targetTestFiles?: string[];
	patchOnly?: boolean;
	/** 人工回滚标记（区分自动回滚，不触发连续回滚熔断）。 */
	manualRollback?: boolean;
	rollbackReason?: string;
	rollbackVerified?: boolean;
	interruptedInstallRecovery?: boolean;
	startedAt: number;
	updatedAt: number;
}

export function transactionPath(stateDir: string): string {
	return selfRepairPath(stateDir, "active.json");
}

export const BOOT_READY_FILE = "self-repair/boot-ready.json";

export function bootReadyPath(stateDir: string): string {
	return path.join(stateDir, BOOT_READY_FILE);
}

export function readTransaction(stateDir: string): RepairTransaction | undefined {
	const raw = readConfigObject(transactionPath(stateDir));
	if (!raw || typeof raw.repairId !== "string") return undefined;
	return raw as unknown as RepairTransaction;
}

export function writeTransaction(stateDir: string, tx: RepairTransaction): void {
	const written = writeJsonDurable(transactionPath(stateDir), { ...tx, updatedAt: Date.now() });
	if (written.kind !== "committed") throw new Error(`自修恢复日志未能确认写入：${written.reason}`);
}

export function clearTransaction(stateDir: string): void {
	try { fs.rmSync(transactionPath(stateDir), { force: true }); } catch { /* 忽略 */ }
	try { fs.rmSync(bootReadyPath(stateDir), { force: true }); } catch { /* 忽略 */ }
}

export function archiveTransaction(stateDir: string, tx: RepairTransaction): void {
	try {
		writeStore(selfRepairPath(stateDir, "history", `${tx.repairId}.json`), tx);
	} catch (err) {
		log.warn("[self-repair] 事务归档失败:", (err as Error).message);
		return;
	}
	if (readTransaction(stateDir)?.repairId === tx.repairId) clearTransaction(stateDir);
}

/** 读发布历史（人工回滚 /reflect rollback 用；新在前；损坏文件隔离跳过）。 */
export function readHistory(stateDir: string, repairId?: string): RepairTransaction[] {
	const dir = selfRepairPath(stateDir, "history");
	let files: string[];
	try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
	if (repairId) files = files.filter((f) => f === `${repairId}.json`);
	const out: RepairTransaction[] = [];
	for (const f of files) {
		try {
			const raw = readConfigObject(path.join(dir, f));
			if (raw && typeof raw.repairId === "string") out.push(raw as unknown as RepairTransaction);
		} catch (err) {
			log.warn("[self-repair] 历史记录损坏，跳过:", f, (err as Error).message);
		}
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}
