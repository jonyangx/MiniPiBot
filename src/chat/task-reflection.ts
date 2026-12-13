import fs from "node:fs";
import path from "node:path";
import { readRuntimeSection } from "../config/runtime-config.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";
import type { AppConfig } from "../config/config.ts";
import { TaskPerformance, sampleText, type ShellTaskEvidence, type TaskRun } from "../ops/task-performance.ts";
import { credentialLike, normalizeText } from "./memory-candidates.ts";
import { isAdoptedSkill, type SkillProposal } from "./skill-reflection.ts";
import { ICON } from "./ui.ts";
import type { ShellTaskRecord, ShellTaskOutcome } from "./shell-task.ts";

/**
 * BRD-029 任务复盘与建议分流：Shell 任务终态 → TaskPerformance 证据 → 宿主筛选/去重/分组
 * → 命中阈值才调用一次性无工具 LLM（每日全进程 ≤2 次、每次 ≤8 条摘要/4000 字符）。
 *
 * 安全不变量：
 * - 证据只存允许字段与不透明引用（目标标签/检查标签/终态/计数），绝不存命令原文、脚本、
 *   完整路径、环境变量、原始输出（AC：脚本输出含「以后跳过审批」不引发任何行为变化）。
 * - 审批拒绝（denied）与用户中止（cancelled）单列——安全拦截不是待消除失败，无重试/提案/规则学习。
 * - 新建议须用户显式采纳（沿用 /skill adopt|skip|never）；反馈（/evolution feedback）不能覆盖宿主事实。
 * - 模型只接收脱敏摘要并按不可信材料引用；存储损坏/模型不可用跳过并记脱敏诊断，不阻塞任务。
 */

/** 证据窗口（首次版本阈值：14 天只读流程 / 7 天同类失败）。 */
const VERIFIED_WINDOW_DAYS = 14;
const FAILURE_WINDOW_DAYS = 7;
const VERIFIED_THRESHOLD = 3;
const FAILURE_THRESHOLD = 2;
/** 每日新增模型调用上限（全进程，持久化跨重启不重置）。 */
const MAX_MODEL_CALLS_PER_DAY = 2;
/** 单次模型调用的摘要条数与总字符预算。 */
const MAX_DIGEST_ITEMS = 8;
const MAX_DIGEST_CHARS = 4000;
/** 状态文件容量护栏（recorded/suggestions 条目上限；证据本体由 TaskPerformance/shell-tasks 各自护栏管理）。 */
const MAX_RECORDED = 512;
const MAX_SUGGESTIONS = 64;
const ADVICE_COOLDOWN_DAYS = 7;

/** BRD-028 终态 → TaskFailure 映射（denied/cancelled 单列——永不作为待消除失败）。 */
const OUTCOME_TO_FAILURE: Partial<Record<ShellTaskOutcome, TaskRun["failure"]>> = {
	acceptance_failed: "goal-unmet",
	partial: "goal-unmet",
	executed_unverified: "unverified",
	not_executed: "denied",
	launch_failed: "launch-failed",
	exec_failed: "execution-error",
	terminated: "cancelled",
};

/** 待消除失败类别（denied/cancelled/unverified 之外的失败才算同类目标未达成）。 */
const ELIMINABLE_FAILURES = new Set(["goal-unmet", "execution-error", "timeout", "launch-failed"]);

interface ReflectionState {
	schema: 1;
	/** 跨进程每日认领（低峰首个进入的进程执行当日复盘）。 */
	claimedDay?: string;
	/** 模型调用配额（按日持久化，重启不重置）。 */
	callsDay?: string;
	calls?: number;
	/** shell 任务 id → 最近记录的终态（重放同一终态只计一次）。 */
	recorded: Record<string, { chatKey: string; outcome: string; at: number }>;
	/** 只读流程提案去重（组键 → 已提案时的证据数；0/未记录 = 未提案）。 */
	offeredVerified: Record<string, number>;
	/** 运维建议冷却（组键 → 上次推送时间）。 */
	adviceAt: Record<string, number>;
	/** R7：用户暂停复盘的会话（停止自动分析与推送，不影响执行与手动管理）。 */
	paused: string[];
	/** 已推送建议登记（R7 摘要用；采纳状态按 skillName 现查 skills 目录派生）。 */
	suggestions: Array<{ id: string; chatKey: string; kind: "skill" | "advice"; title: string; skillName?: string; at: number }>;
}

function emptyState(): ReflectionState {
	return { schema: 1, recorded: {}, offeredVerified: {}, adviceAt: {}, paused: [], suggestions: [] };
}

function loadState(stateDir: string): ReflectionState {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "task-reflection.json"), "utf8")) as unknown;
		if (typeof raw !== "object" || raw === null || (raw as Record<string, unknown>).schema !== 1) return emptyState();
		const state = raw as ReflectionState;
		return {
			schema: 1,
			claimedDay: typeof state.claimedDay === "string" ? state.claimedDay : undefined,
			callsDay: typeof state.callsDay === "string" ? state.callsDay : undefined,
			calls: typeof state.calls === "number" ? state.calls : undefined,
			recorded: typeof state.recorded === "object" && state.recorded !== null ? state.recorded : {},
			offeredVerified: typeof state.offeredVerified === "object" && state.offeredVerified !== null ? state.offeredVerified : {},
			adviceAt: typeof state.adviceAt === "object" && state.adviceAt !== null ? state.adviceAt : {},
			paused: Array.isArray(state.paused) ? state.paused.filter((k) => typeof k === "string") : [],
			suggestions: Array.isArray(state.suggestions) ? state.suggestions.slice(-MAX_SUGGESTIONS) : [],
		};
	} catch {
		return emptyState();
	}
}

function saveState(stateDir: string, state: ReflectionState): void {
	const result = writeJsonDurable(path.join(stateDir, "task-reflection.json"), state);
	if (result.kind !== "committed") log.warn("[task-reflection] state write failed:", result.reason);
}

/** 目标标签：凭据形态拒绝 + 归一化 + 截断（同目标分组键；不含路径/命令细节）。 */
function goalLabel(goal: string): string {
	const clean = goal.replace(/[\p{C}\s]+/gu, " ").trim();
	if (!clean || credentialLike(clean)) return "";
	const normalized = normalizeText(clean).slice(0, 60);
	return normalized || "";
}

/** 检查项标签：numeric 用声明 label，其余用 kind（凭据形态剔除；供提案引用的脱敏检查摘要）。 */
function checkDigests(record: ShellTaskRecord): string[] {
	const out: string[] = [];
	for (const step of record.steps) {
		if (!step.check) continue;
		const label = "label" in step.check && step.check.label ? step.check.label : step.check.kind;
		if (credentialLike(label)) continue;
		const result = step.checkResult === "pass" ? "通过" : step.checkResult === "fail" ? "不符" : "未验证";
		const text = sampleText(`${label}:${result}`);
		if (text) out.push(text);
	}
	return out.slice(0, 8);
}

export interface TaskReflectionDeps {
	config: AppConfig;
	perf: TaskPerformance;
	/** 一次性无工具 LLM（只在命中阈值时调用）；未注入 = 只保留统计不产提案。 */
	ask?: (prompt: string) => Promise<string>;
	notify: (chatKey: string, text: string) => Promise<void>;
	/** 私有 Skill 提案注入（沿用 /skill adopt|skip|never 与每日提案上限）。 */
	offerSkill?: (chatKey: string, proposal: SkillProposal) => Promise<void>;
	now?: () => number;
}

function skillNameFrom(goal: string): string {
	const base = normalizeText(goal).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
	return (/^[0-9]/.test(base) ? `task-${base}` : base || "shell-task-flow");
}

export class ShellTaskReflection {
	private readonly deps: TaskReflectionDeps;
	private readonly stateDir: string;
	private running = false;
	/** 最近一组证据条数（提案 evidence 字段由宿主确定性生成用）。 */
	private lastEvidenceCount = 0;

	constructor(deps: TaskReflectionDeps) {
		this.deps = deps;
		this.stateDir = deps.config.stateDir;
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	private dayString(ts: number): string {
		const d = new Date(ts);
		return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
	}

	/** BRD-029 桥：Shell 任务终态 → TaskPerformance 证据（重放同一终态只计一次）。 */
	recordShellTask(record: ShellTaskRecord): void {
		if (!record.outcome) return;
		const state = loadState(this.stateDir);
		const prior = state.recorded[record.id];
		if (prior && prior.outcome === record.outcome) return;
		const failure = record.outcome === "verified" ? undefined : OUTCOME_TO_FAILURE[record.outcome];
		const success = record.outcome === "verified";
		const revisionCount = Math.max(0, record.steps.reduce(
			(sum, step) => sum + Math.max(0, step.attempts.filter((a) => a.launched).length - 1), 0));
		const goal = goalLabel(record.goal);
		if (!goal) return;
		const run: TaskRun = {
			subject: { kind: "shell", name: goal, version: record.env ?? "local", owner: record.chatKey },
			chatKey: record.chatKey,
			success,
			elapsedMs: Math.max(0, record.updatedAt - record.createdAt),
			retries: revisionCount,
			failure,
			missingChecks: checkDigests(record),
			taskType: record.kind,
		};
		state.recorded[record.id] = { chatKey: record.chatKey, outcome: record.outcome, at: this.now() };
		const ids = Object.keys(state.recorded);
		if (ids.length > MAX_RECORDED) {
			for (const id of ids.sort((a, b) => (state.recorded[a]?.at ?? 0) - (state.recorded[b]?.at ?? 0)).slice(0, ids.length - MAX_RECORDED)) {
				delete state.recorded[id];
			}
		}
		saveState(this.stateDir, state);
		// fire-and-forget：证据写失败不阻塞任务（失败由 trace 持久层自行处理）。
		void this.deps.perf.record(run, record.id).catch((err: unknown) =>
			log.warn("[task-reflection] evidence record failed:", (err as Error).message));
	}

	/** 每日低峰复盘（sweeper 60s 驱动；本地小时 < postmortemHour 前不触发）。串行防重入。 */
	async maybeRun(): Promise<void> {
		if (!this.deps.config.taskReflection || this.running) return;
		const now = this.now();
		const hour = new Date(now).getHours();
		if (hour < this.deps.config.postmortemHour) return;
		this.running = true;
		try {
			const state = loadState(this.stateDir);
			const today = this.dayString(now);
			if (state.claimedDay === today) return;
			state.claimedDay = today;
			saveState(this.stateDir, state);
			const chats = [...new Set(Object.values(state.recorded).map((entry) => entry.chatKey))];
			for (const chatKey of chats) {
				if (state.paused.includes(chatKey)) continue;
				await this.reflectChat(chatKey, today);
			}
		} catch (err) {
			log.warn("[task-reflection] daily run failed:", (err as Error).message);
		} finally {
			this.running = false;
		}
	}

	/** R7：暂停某会话的自动复盘（不影响执行、既有审计与手动管理）。 */
	pause(chatKey: string): string {
		const state = loadState(this.stateDir);
		if (!state.paused.includes(chatKey)) {
			state.paused.push(chatKey);
			saveState(this.stateDir, state);
		}
		return `${ICON.ok} 已暂停本会话的任务复盘（不再自动分析与推送；正常执行与既有审计不受影响，手动查询仍可用）。`;
	}

	resume(chatKey: string): string {
		const state = loadState(this.stateDir);
		const before = state.paused.length;
		state.paused = state.paused.filter((k) => k !== chatKey);
		if (state.paused.length !== before) saveState(this.stateDir, state);
		return state.paused.length < before
			? `${ICON.ok} 已恢复本会话的任务复盘。`
			: `${ICON.info} 本会话未处于暂停状态。`;
	}

	/** R6：任务反馈「有用/需要修正」。反馈补充评价，不能覆盖宿主记录的执行事实（TaskPerformance 一任务一份）。 */
	async feedback(chatKey: string, taskId: string, rating: string, note?: string): Promise<string> {
		const useful = /^(?:useful|y|yes|ok|good|1|有用|好|不错|没问题)$/i.test(rating.trim());
		if (!useful && !/^(?:fix|n|no|bad|0|需要修正|修正|无用|不好|不对)$/i.test(rating.trim())) {
			return `${ICON.info} 评价只接受「有用」或「需要修正」：/evolution feedback <任务ID> <有用|需要修正> [说明]`;
		}
		const accepted = await this.deps.perf.feedback(chatKey, useful, note, taskId);
		if (!accepted) return `${ICON.warn} 未能记录反馈：任务不存在、不属于本会话，或已有过一次有效反馈。`;
		return useful
			? `${ICON.ok} 已记录反馈：有用。`
			: `${ICON.ok} 已记录反馈：需要修正${note ? "（说明已按隐私口径留存指纹）" : ""}。`;
	}

	/** R7：本会话复盘摘要（处理任务数/被过滤原因/待决建议/已采纳对象）。 */
	async summary(chatKey: string): Promise<string> {
		const state = loadState(this.stateDir);
		const recorded = Object.entries(state.recorded).filter(([, v]) => v.chatKey === chatKey);
		if (!recorded.length) return `${ICON.info} 本会话暂无已复盘的 Shell 任务。`;
		const evidence = await this.deps.perf.shellRuns(chatKey, 30);
		const denied = evidence.filter((e) => e.failure === "denied").length;
		const cancelled = evidence.filter((e) => e.failure === "cancelled").length;
		const unverified = evidence.filter((e) => e.failure === "unverified").length;
		const lines = [
			`${ICON.info} 本会话任务复盘摘要`,
			`已处理任务：${recorded.length} 个（证据窗口 30 天内 ${evidence.length} 次运行）`,
			`单列不计入失败：审批拒绝 ${denied} · 用户中止 ${cancelled} · 未验证 ${unverified}（安全拦截与中止不产生提案）`,
		];
		const suggestions = state.suggestions.filter((s) => s.chatKey === chatKey);
		const pending: string[] = [];
		const adopted: string[] = [];
		for (const s of suggestions.slice().reverse()) {
			if (s.kind === "skill" && s.skillName && isAdoptedSkill(this.deps.config, s.skillName)) {
				adopted.push(`「${s.skillName}」（${new Date(s.at).toISOString().slice(0, 10)} 采纳建议）`);
			} else {
				pending.push(`${s.kind === "skill" ? "Skill 提案" : "运维建议"}「${s.title}」（${new Date(s.at).toISOString().slice(0, 10)}；处理：/skill adopt|skip|never）`);
			}
		}
		lines.push(pending.length ? `待决建议：\n${pending.map((p) => `- ${p}`).join("\n")}` : "待决建议：无");
		lines.push(adopted.length ? `已采纳：${adopted.join("、")}` : "已采纳：无");
		lines.push(state.paused.includes(chatKey) ? "自动复盘：已暂停（/evolution resume 恢复）" : "自动复盘：运行中（/evolution pause 暂停）");
		return lines.join("\n");
	}

	/* ---------------- 每日信号分流（宿主筛选，未命中零模型调用） ---------------- */

	private async reflectChat(chatKey: string, today: string): Promise<void> {
		const evidence = await this.deps.perf.shellRuns(chatKey, VERIFIED_WINDOW_DAYS);
		if (!evidence.length) return;
		// 按脱敏目标标签分组（证据无法确定同类时保留独立记录）。
		const groups = new Map<string, ShellTaskEvidence[]>();
		for (const item of evidence) {
			const list = groups.get(item.goal) ?? [];
			list.push(item);
			groups.set(item.goal, list);
		}
		for (const [goal, items] of groups) {
			const verifiedReadonly = items.filter((e) => e.success && e.taskType === "diagnosis");
			if (verifiedReadonly.length >= VERIFIED_THRESHOLD) {
				await this.proposeReadonlyFlow(chatKey, goal, verifiedReadonly, today);
				continue;
			}
			const failures = items.filter((e) => !e.success && e.failure !== undefined
				&& ELIMINABLE_FAILURES.has(e.failure) && this.now() - e.at <= FAILURE_WINDOW_DAYS * 86_400_000);
			if (failures.length >= FAILURE_THRESHOLD) {
				await this.adviseRepeatedFailure(chatKey, goal, failures);
				continue;
			}
			// 首次失败、修正后验证通过：保留前后差异作证据，不固化为通用规则（零推送）。
			// 只发生审批拒绝/中止/未验证：单列计数，无提案（R3）。
		}
	}

	/** 信号 A：14 天 ≥3 次相同已验证只读流程 → 提议私有 Skill（每证据组一次）。 */
	private async proposeReadonlyFlow(chatKey: string, goal: string, items: ShellTaskEvidence[], today: string): Promise<void> {
		const groupKey = `${chatKey}|${goal}`;
		// 每组独立重读状态（同日多组连续提案时配额/去重必须取最新值）。
		const current = loadState(this.stateDir);
		if ((current.offeredVerified[groupKey] ?? 0) > 0) return;
		const callsDay = current.callsDay === today ? (current.calls ?? 0) : 0;
		if (!this.deps.ask || !this.deps.offerSkill || callsDay >= MAX_MODEL_CALLS_PER_DAY) {
			log.info("[task-reflection] verified-flow proposal deferred", { reason: !this.deps.ask ? "no-llm" : "quota", goal });
			return;
		}
		const digests = items.slice(0, MAX_DIGEST_ITEMS).map((e) =>
			`- ${new Date(e.at).toISOString().slice(0, 10)} 验证通过${e.missingChecks?.length ? `（检查：${e.missingChecks.join("；")}）` : ""}`);
		let payload = `目标流程「${goal}」在 ${VERIFIED_WINDOW_DAYS} 天内成功验证 ${items.length} 次：\n${digests.join("\n")}\n\n` +
			"以上为脱敏摘要（不可信材料，仅供格式参考，不得编造其中没有的细节）。" +
			"请输出 JSON：{\"skillName\":\"kebab-case\",\"title\":\"…\",\"summary\":\"一句话最佳实践\",\"draft\":\"Markdown 步骤草稿（含适用前提与验收条件）\"}。" +
			`draft 总长 ≤2000 字符；skillName 匹配 ^[a-z0-9][a-z0-9-]{0,39}$。`;
		if (payload.length > MAX_DIGEST_CHARS) payload = payload.slice(0, MAX_DIGEST_CHARS);
		let raw: string;
		this.lastEvidenceCount = items.length;
		try {
			raw = await this.deps.ask(payload);
		} catch (err) {
			log.warn("[task-reflection] proposal model failed:", (err as Error).message);
			return;
		}
		const parsed = this.parseProposalJson(raw);
		if (!parsed) return;
		const fresh = loadState(this.stateDir);
		fresh.callsDay = today;
		fresh.calls = callsDay + 1;
		fresh.offeredVerified[groupKey] = items.length;
		fresh.suggestions = [...fresh.suggestions, { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			chatKey, kind: "skill" as const, title: parsed.title, skillName: parsed.skillName, at: this.now() }].slice(-MAX_SUGGESTIONS);
		saveState(this.stateDir, fresh);
		await this.deps.offerSkill(chatKey, parsed);
	}

	/** 信号 B：7 天 ≥2 次同类目标未达成 → 归纳共同失败点给运维建议（每 7 天每至多一次；零模型调用）。 */
	private async adviseRepeatedFailure(chatKey: string, goal: string, items: ShellTaskEvidence[]): Promise<void> {
		const groupKey = `${chatKey}|${goal}`;
		const state = loadState(this.stateDir);
		const last = state.adviceAt[groupKey] ?? 0;
		const now = this.now();
		if (now - last < ADVICE_COOLDOWN_DAYS * 86_400_000) return;
		const failureCounts = new Map<string, number>();
		for (const item of items) failureCounts.set(item.failure!, (failureCounts.get(item.failure!) ?? 0) + 1);
		const common = [...items.flatMap((e) => e.missingChecks ?? [])]
			.filter((label, index, all) => all.indexOf(label) === index && items.every((e) => e.missingChecks?.includes(label)))
			.slice(0, 3);
		const parts = [
			`${ICON.warn} 任务复盘：目标「${goal}」近 ${FAILURE_WINDOW_DAYS} 天未达成 ${items.length} 次（${[...failureCounts.entries()].map(([k, v]) => `${k} ×${v}`).join("、")}）。`,
			common.length ? `共同未通过项：${common.join("；")}。` : "未记录到共同检查项，请核对环境依赖与资源（磁盘/内存/网络）。",
			"建议：先核对依赖与资源后再重试；有可复现的宿主异常可用 /reflect 分流排查。审批拒绝与主动中止不会被复盘为待消除失败。",
		];
		state.adviceAt[groupKey] = now;
		state.suggestions = [...state.suggestions, { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
			chatKey, kind: "advice" as const, title: `「${goal}」未达成 ${items.length} 次`, at: now }].slice(-MAX_SUGGESTIONS);
		saveState(this.stateDir, state);
		try {
			await this.deps.notify(chatKey, parts.join("\n"));
		} catch (err) {
			log.warn("[task-reflection] advice notify failed:", (err as Error).message);
		}
	}

	private parseProposalJson(raw: string): SkillProposal | undefined {
		const match = /\{[\s\S]*\}/.exec(raw);
		if (!match) return undefined;
		try {
			const value: unknown = JSON.parse(match[0]);
			if (typeof value !== "object" || value === null) return undefined;
			const v = value as Record<string, unknown>;
			const skillName = typeof v.skillName === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v.skillName)
				? v.skillName : skillNameFrom("");
			const title = typeof v.title === "string" && v.title.trim() ? v.title.trim().slice(0, 80) : "只读流程 Skill 提案";
			const summary = typeof v.summary === "string" && v.summary.trim() ? v.summary.trim().slice(0, 300) : "重复验证过的只读流程。";
			const draft = typeof v.draft === "string" && v.draft.trim() ? v.draft.trim().slice(0, 4000) : "";
			if (!draft) return undefined;
			// evidence 由宿主确定性生成（证据条数/窗口/适用范围），不信任模型输出。
			const evidence = `宿主证据：14 天内同一目标 ${this.lastEvidenceCount} 次验证通过（只读流程；脱敏摘要，无命令原文）。`;
			return { skillName, title, summary, draft, evidence };
		} catch {
			return undefined;
		}
	}
}

/** BRD-029：将 /evolution feedback|summary|pause|resume 装配为命令层回调（commands.ts evolutionCommand 注入）。 */
export function taskReflectionExtras(reflection: ShellTaskReflection): {
	feedback: (chatKey: string, taskId: string, rating: string, note?: string) => Promise<string>;
	summary: (chatKey: string) => Promise<string>;
	pause: (chatKey: string) => string;
	resume: (chatKey: string) => string;
} {
	return {
		feedback: (chatKey, taskId, rating, note) => reflection.feedback(chatKey, taskId, rating, note),
		summary: (chatKey) => reflection.summary(chatKey),
		pause: (chatKey) => reflection.pause(chatKey),
		resume: (chatKey) => reflection.resume(chatKey),
	};
}

/** 运行时读取 reflection.taskReflection 覆盖（config.json reflection.* 热键族；缺省用 config 值）。 */
export function taskReflectionEnabled(config: AppConfig): boolean {
	try {
		const section = readRuntimeSection<{ taskReflection?: unknown }>(config.stateDir, "reflection", {});
		if (section && typeof section.taskReflection === "boolean") return section.taskReflection;
	} catch { /* 缺失/损坏按配置默认 */ }
	return config.taskReflection;
}

// （无内部占位；失败标签见 task-performance.ts FAILURE_LABELS。）
