import path from "node:path";
import { readConfigObjectSafe, writeJsonAtomic } from "../config/config-files.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

/**
 * BRD-014 R9：审批可观测与疲劳防护。
 *
 * - 指标按天聚合存 `<stateDir>/approval-stats.json`（0600，有界 30 天）：出卡数、
 *   决策耗时样本、批准/拒绝/超时比例、reviewer 判决与用户决策一致率、免审命中数；
 * - 盲批检测：连续 5 次推卡后 3 秒内批准，或 1 分钟内批准 ≥10 张 → 提示审批节奏过快
 *   （每 6 小时最多提示一次）；建议改用计划级批准（R4）或规则（R7）；
 * - 出卡限流：同一 chatKey 每分钟出卡上限（默认 6）——超限后 gate 改发汇总卡（R3）；
 * - R7 依赖：规范化命令族的批准/拒绝时间戳（按 family+workspace 聚合，供规则建议）；
 * - BRD-042 R4：同款脚本（sha256）复批计数——kind=script 批准终态恰计一次，记录即落盘；
 *   装配层卡尾升格建议（solidify / propose_plan）经 countScriptApprovals 文件级查询。
 */

export interface ApprovalDayRecord {
	/** 本地日期 YYYY-MM-DD。 */
	date: string;
	cardsIssued: number;
	approved: number;
	denied: number;
	expired: number;
	/** 决策耗时样本 ms（封顶 100 条/天）。 */
	decisionMs: number[];
	reviewerMatch: number;
	reviewerMismatch: number;
	readOnlyHits: number;
	ruleHits: number;
	envelopeHits: number;
}

export interface FamilyRecord {
	/** family+workspace 复合键。 */
	key: string;
	approvals: number[];
	denies: number[];
}

export interface ApprovalRuleUsage {
	hits: number;
	lastHit: number;
}

interface StatsDoc {
	version: 1;
	days: Record<string, ApprovalDayRecord>;
	families: Record<string, FamilyRecord>;
	ruleUsage?: Record<string, ApprovalRuleUsage>;
	/** BRD-042 R4：脚本内容 sha256 → 历史批准次数（同款复批统计，卡尾升格建议数据源）。 */
	scriptApprovals?: Record<string, number>;
}

export interface ApprovalStatsOptions {
	stateDir: string;
	now?: () => number;
	/** 天数保留上限。 */
	maxDays?: number;
	/** 出卡限流（张/分钟/chatKey）。 */
	cardRatePerMin?: number;
	/** flush 阈值（累计记录数）。 */
	flushEvery?: number;
}

const DEFAULT_MAX_DAYS = 30;
const DEFAULT_CARD_RATE = 6;
const BLIND_CONSECUTIVE_FAST = 5;
const BLIND_FAST_MS = 3000;
const BLIND_BURST_COUNT = 10;
const BLIND_BURST_MS = 60_000;
const BLIND_WARN_COOLDOWN_MS = 6 * 60 * 60_000;
const MAX_DECISION_SAMPLES = 100;
const MAX_FAMILIES = 200;
const MAX_FAMILY_TIMESTAMPS = 20;
const MAX_SCRIPT_APPROVAL_HASHES = 64;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** 命令族键（R7）：程序 + 子命令 + flag 集（不含位置参数——`npm run <script>` 同族）。 */
export function familyKey(exec: string, subcommand: string | undefined, flags: string[]): string {
	return [exec, subcommand ?? "", ...flags].filter(Boolean).join(" ");
}

function localDate(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class ApprovalStats {
	private readonly now: () => number;
	private readonly stateDir: string;
	private readonly maxDays: number;
	private readonly cardRatePerMin: number;
	private readonly flushEvery: number;
	private doc: StatsDoc = { version: 1, days: {}, families: {} };
	private loaded = false;
	private dirty = 0;
	/** 出卡时间戳（chatKey → times，限流检测）。 */
	private cardTimes = new Map<string, number[]>();
	/** 批准时间戳（chatKey → times，盲批爆发检测）。 */
	private approveTimes = new Map<string, number[]>();
	/** 推卡后快速批准的连续计数（chatKey → 连续次数）。 */
	private fastApproveStreak = new Map<string, number>();
	private lastBlindWarn = new Map<string, number>();

	constructor(opts: ApprovalStatsOptions) {
		this.stateDir = opts.stateDir;
		this.now = opts.now ?? Date.now;
		this.maxDays = opts.maxDays ?? DEFAULT_MAX_DAYS;
		this.cardRatePerMin = opts.cardRatePerMin ?? DEFAULT_CARD_RATE;
		this.flushEvery = opts.flushEvery ?? 8;
	}

	private path(): string { return path.join(this.stateDir, "approval-stats.json"); }

	private load(): void {
		if (this.loaded) return;
		this.loaded = true;
		const raw = readConfigObjectSafe(this.path());
		const days = (raw.days && typeof raw.days === "object" && !Array.isArray(raw.days) ? raw.days : {}) as Record<string, ApprovalDayRecord>;
		const families = (raw.families && typeof raw.families === "object" && !Array.isArray(raw.families) ? raw.families : {}) as Record<string, FamilyRecord>;
		const ruleUsage = Object.fromEntries(Object.entries(raw.ruleUsage ?? {}).filter(([, v]) =>
			v && typeof v === "object" && Number.isSafeInteger(v.hits) && Number.isFinite(v.lastHit),
		).slice(-64));
		const rawScriptApprovals = raw.scriptApprovals;
		const scriptApprovals = Object.fromEntries(Object.entries(
			rawScriptApprovals && typeof rawScriptApprovals === "object" && !Array.isArray(rawScriptApprovals) ? rawScriptApprovals : {},
		).filter(([, v]) => typeof v === "number" && Number.isSafeInteger(v) && v > 0).slice(-MAX_SCRIPT_APPROVAL_HASHES));
		this.doc = { version: 1, days, families, ruleUsage, scriptApprovals };
	}

	private flush(): void {
		this.dirty++;
		if (this.dirty < this.flushEvery) return;
		this.dirty = 0;
		this.persist();
	}

	/** 落盘（sweep/close 时强制调用；写失败只记日志——指标不阻塞审批流）。 */
	persist(): void {
		this.dirty = 0;
		try {
			writeJsonAtomic(this.path(), this.doc);
		} catch (err) {
			log.warn("[approval-stats] persist failed:", (err as Error).message);
		}
	}

	private today(): ApprovalDayRecord {
		this.load();
		const date = localDate(this.now());
		const existing = this.doc.days[date];
		if (existing) return existing;
		const rec: ApprovalDayRecord = {
			date, cardsIssued: 0, approved: 0, denied: 0, expired: 0,
			decisionMs: [], reviewerMatch: 0, reviewerMismatch: 0,
			readOnlyHits: 0, ruleHits: 0, envelopeHits: 0,
		};
		this.doc.days[date] = rec;
		// 过期天裁剪
		const keys = Object.keys(this.doc.days).sort();
		while (keys.length > this.maxDays) {
			const drop = keys.shift()!;
			delete this.doc.days[drop];
		}
		return rec;
	}

	recordCardIssued(): void { this.today().cardsIssued++; this.flush(); }
	recordDecision(kind: "approved" | "denied" | "expired", durationMs: number): void {
		const rec = this.today();
		rec[kind === "approved" ? "approved" : kind === "denied" ? "denied" : "expired"]++;
		if (Number.isFinite(durationMs) && durationMs >= 0 && rec.decisionMs.length < MAX_DECISION_SAMPLES) rec.decisionMs.push(Math.round(durationMs));
		this.flush();
	}
	recordReviewerAgreement(match: boolean): void {
		if (match) this.today().reviewerMatch++; else this.today().reviewerMismatch++;
		this.flush();
	}
	recordBypass(source: "readOnly" | "rule" | "envelope"): void {
		this.today()[source === "readOnly" ? "readOnlyHits" : source === "rule" ? "ruleHits" : "envelopeHits"]++;
		this.flush();
	}

	ruleUsage(id: string): ApprovalRuleUsage | undefined {
		this.load();
		return this.doc.ruleUsage && Object.hasOwn(this.doc.ruleUsage, id) ? this.doc.ruleUsage[id] : undefined;
	}

	recordRuleHit(id: string, previous: ApprovalRuleUsage): ApprovalRuleUsage {
		this.load();
		const usage = this.doc.ruleUsage ??= {};
		const next = { hits: previous.hits + 1, lastHit: this.now() };
		delete usage[id];
		Object.defineProperty(usage, id, { value: next, configurable: true, enumerable: true, writable: true });
		const keys = Object.keys(usage);
		for (const oldest of keys.slice(0, Math.max(0, keys.length - 64))) delete usage[oldest];
		this.flush();
		return next;
	}

	/* ---------------- 出卡时间线：限流 + 盲批 ---------------- */

	nextCardDelay(chatKey: string): number {
		const now = this.now();
		const times = (this.cardTimes.get(chatKey) ?? []).filter((time) => now - time < 60_000);
		return times.length < this.cardRatePerMin ? 0 : Math.max(0, times[times.length - this.cardRatePerMin]! + 60_000 - now);
	}

	/** 记一次出卡；返回 true = 该 chatKey 已超每分钟限流（gate 应改发汇总卡）。 */
	noteCardPushed(chatKey: string): boolean {
		const now = this.now();
		const times = (this.cardTimes.get(chatKey) ?? []).filter((t) => now - t < 60_000);
		times.push(now);
		this.cardTimes.set(chatKey, times);
		return times.length > this.cardRatePerMin;
	}

	/** 记一次批准决策（latencyMs = 推卡→决策）。返回 true = 触发盲批提示（本 chatKey 冷却期内只提示一次）。 */
	noteApprove(chatKey: string, latencyMs: number): boolean {
		const now = this.now();
		const streak = (this.fastApproveStreak.get(chatKey) ?? 0);
		const fast = latencyMs >= 0 && latencyMs < BLIND_FAST_MS;
		this.fastApproveStreak.set(chatKey, fast ? streak + 1 : 0);
		// 1 分钟批准 ≥10 张（独立记录批准时间线，不复用推卡时间线 cardTimes）。
		const times = (this.approveTimes.get(chatKey) ?? []).filter((t) => now - t < BLIND_BURST_MS);
		times.push(now);
		this.approveTimes.set(chatKey, times);
		const burst = times.length >= BLIND_BURST_COUNT;
		const trigger = (fast && streak + 1 >= BLIND_CONSECUTIVE_FAST) || burst;
		if (!trigger) return false;
		const last = this.lastBlindWarn.get(chatKey) ?? 0;
		if (now - last < BLIND_WARN_COOLDOWN_MS) return false;
		this.lastBlindWarn.set(chatKey, now);
		this.fastApproveStreak.set(chatKey, 0);
		return true;
	}

	/* ---------------- BRD-042 R4：同款脚本复批计数（卡尾升格建议数据源） ---------------- */

	/** 记一次 kind=script 批准终态（sha = scriptApprovalHash(pending.command)，approval-cards 单源）。
	 *  埋点 = ApprovalGate.finishExecution（已批准 pending 的唯一结算点）——每 pending 恰一次；
	 *  记录即持久化：查询侧 countScriptApprovals 直读文件（装配层无实例句柄），两侧无 flush 窗口错配。 */
	recordScriptApproval(sha: string): void {
		if (!SHA256_RE.test(sha)) return;
		this.load();
		const counts = this.doc.scriptApprovals ??= {};
		const next = (counts[sha] ?? 0) + 1;
		// 刷新插入序 recency（超限淘汰用）——与 recordRuleHit 同款 delete+defineProperty 手法。
		delete counts[sha];
		Object.defineProperty(counts, sha, { value: next, configurable: true, enumerable: true, writable: true });
		const keys = Object.keys(counts);
		for (const oldest of keys.slice(0, Math.max(0, keys.length - MAX_SCRIPT_APPROVAL_HASHES))) delete counts[oldest];
		this.persist();
	}

	/** 进程内查询（sha 的历史批准次数；0 = 未知/未批准）。 */
	scriptApprovalCount(sha: string): number {
		this.load();
		const value = this.doc.scriptApprovals?.[sha];
		return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
	}

	/* ---------------- R7 命令族统计（规则建议的数据源） ---------------- */

	recordFamilyDecision(family: string, workspaceRoot: string, approved: boolean): void {
		this.load();
		const key = `${family} @ ${workspaceRoot}`;
		let rec = this.doc.families[key];
		if (!rec) {
			rec = { key, approvals: [], denies: [] };
			this.doc.families[key] = rec;
			while (Object.keys(this.doc.families).length > MAX_FAMILIES) {
				const oldest = Object.values(this.doc.families).sort((a, b) =>
					Math.max(lastOf(a.approvals), lastOf(a.denies)) - Math.max(lastOf(b.approvals), lastOf(b.denies)),
				)[0];
				if (!oldest) break;
				delete this.doc.families[oldest.key];
			}
		}
		const bucket = approved ? rec.approvals : rec.denies;
		bucket.push(this.now());
		while (bucket.length > MAX_FAMILY_TIMESTAMPS) bucket.shift();
		this.flush();
	}

	/** family 在窗口期内的批准/拒绝次数。 */
	familyCounts(family: string, workspaceRoot: string, windowMs: number): { approvals: number; denies: number } {
		this.load();
		const rec = this.doc.families[`${family} @ ${workspaceRoot}`];
		if (!rec) return { approvals: 0, denies: 0 };
		const cutoff = this.now() - windowMs;
		return {
			approvals: rec.approvals.filter((t) => t >= cutoff).length,
			denies: rec.denies.filter((t) => t >= cutoff).length,
		};
	}

	/* ---------------- 展示（/approvals stats） ---------------- */

	statsPath(): string { return this.path(); }

	summary(days = 7): string {
		this.load();
		const now = this.now();
		const cutoff = now - days * 86_400_000;
		const recent = Object.values(this.doc.days).filter((d) => new Date(`${d.date}T00:00:00`).getTime() >= cutoff - 86_400_000);
		if (!recent.length) return `${ICON.info} 最近 ${days} 天没有审批记录。`;
		let cards = 0, approved = 0, denied = 0, expired = 0, match = 0, mismatch = 0, ro = 0, rule = 0, env = 0;
		const durations: number[] = [];
		for (const d of recent) {
			cards += d.cardsIssued; approved += d.approved; denied += d.denied; expired += d.expired;
			match += d.reviewerMatch; mismatch += d.reviewerMismatch;
			ro += d.readOnlyHits; rule += d.ruleHits; env += d.envelopeHits;
			durations.push(...d.decisionMs);
		}
		durations.sort((a, b) => a - b);
		const p50 = durations.length ? `${durations[Math.floor(durations.length / 2)]}ms` : "-";
		const p90 = durations.length ? `${durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.9))]}ms` : "-";
		const decide = approved + denied + expired;
		const rate = decide ? `${Math.round((approved / decide) * 100)}%` : "-";
		const agree = match + mismatch ? `${Math.round((match / (match + mismatch)) * 100)}%` : "-";
		return [
			`${ICON.status} 审批统计（最近 ${days} 天）`,
			`- 出卡 ${cards} 张；批准 ${approved} / 拒绝 ${denied} / 超时 ${expired}（批准率 ${rate}）`,
			`- 决策耗时 p50 ${p50} / p90 ${p90}`,
			`- reviewer 与用户决策一致率 ${agree}（一致 ${match} / 不一致 ${mismatch}）`,
			`- 免审命中：只读 ${ro} · 规则 ${rule} · 计划信封 ${env}`,
		].join("\n");
	}

	/** 关停时落盘。 */
	close(): void { if (this.dirty) this.persist(); }
}

function lastOf(arr: number[]): number { return arr.length ? arr[arr.length - 1]! : 0; }

/** BRD-042 R4：文件级查询同款脚本（sha256）历史批准次数——装配层卡尾建议用（无 ApprovalStats
 *  实例句柄的接缝）。记录侧 recordScriptApproval 即时落盘，故无 flush 窗口错配；
 *  文件缺失/损坏/字段非法/哈希形态不对 → 0（fail-open：提示层不阻塞审批流）。 */
export function countScriptApprovals(stateDir: string, sha: string): number {
	if (!SHA256_RE.test(sha)) return 0;
	const raw = readConfigObjectSafe(path.join(stateDir, "approval-stats.json"));
	const counts = raw.scriptApprovals;
	if (!counts || typeof counts !== "object" || Array.isArray(counts)) return 0;
	const value = (counts as Record<string, unknown>)[sha];
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}
