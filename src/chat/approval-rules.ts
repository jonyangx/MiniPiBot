import { updateApprovalConfig } from "../config/approval-config.ts";
import { canonicalCommandParts } from "../../tools/bash.ts";
import { parseCommandSegments, assessRisk, isDeletionClass, isNetworkExfilClass } from "../../tools/risk.ts";
import { readRuntimeSection } from "../config/runtime-config.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";
import { ApprovalStats } from "./approval-stats.ts";

/**
 * BRD-014 R7 / D5：从决策中学习——受约束的模式作用域（规则）。
 *
 * 安全约束（不变量）：
 * - 规则只能由**用户明示确认**产生（`/approve rule` 确认推送的建议；建议只在同族
 *   7 天内批准 ≥3 次且 0 次拒绝时出现）；删除类与网络外发类命令**不产生规则建议**、
 *   已有规则也**不匹配**它们（调用方先过 risk 排除）；
 * - 规则不可覆盖敏感/硬拒（门禁链顺序保证——敏感/硬拒在信封/规则检查之前已拒绝）；
 * - 规则限定「命令模式 + 工作区」（D4 受约束三元组的子集：pattern + workspaceRoot），
 *   换工作区仍出卡；flag 集参与族匹配（fail-closed 收窄）；
 * - 规则存 config.json `approval.rules` 运行段，`/approvals rules` 列表、
 *   `/approvals revoke <id>` 逐条撤销；变化写进化账本（可回滚）。
 */

export interface ApprovalRule {
	id: string;
	/** 命令族：canonical「程序 + 子命令 + flag 集」串（位置参数不参与匹配——`npm run <script>` 语义）。 */
	pattern: string;
	/** 限定工作区 root（realpath；换工作区不命中）。 */
	workspaceRoot: string;
	createdAt: number;
	hits: number;
	lastHit: number;
}

export interface RuleSuggestion {
	chatKey: string;
	family: string;
	pattern: string;
	workspaceRoot: string;
	/** 触发时的批准次数（文案用）。 */
	approvals: number;
	at: number;
}

export interface ApprovalRulesOptions {
	stateDir: string;
	stats?: ApprovalStats;
	now?: () => number;
	/** 建议阈值：窗口内批准次数（默认 3）。 */
	suggestMinApprovals?: number;
	/** 建议统计窗口（默认 7 天）。 */
	suggestWindowMs?: number;
	/** 规则上限。 */
	maxRules?: number;
	/** 进化账本回调（approval-rule-added / approval-rule-revoked）。 */
	onLedger?: (kind: "approval-rule-added" | "approval-rule-revoked", detail: string) => void;
}

const DEFAULT_SUGGEST_MIN = 3;
const DEFAULT_SUGGEST_WINDOW_MS = 7 * 86_400_000;
const DEFAULT_MAX_RULES = 32;
/** 建议被忽略后的冷却（期内不再为同族推送）。 */
const SUGGEST_COOLDOWN_MS = 7 * 86_400_000;
/** 30 天未命中提示复核。 */
const RULE_STALE_MS = 30 * 86_400_000;

export class ApprovalRules {
	private readonly now: () => number;
	private readonly stateDir: string;
	private readonly suggestMin: number;
	private readonly suggestWindowMs: number;
	private readonly maxRules: number;
	private readonly onLedger?: ApprovalRulesOptions["onLedger"];
	private readonly stats: ApprovalStats;
	/** 每 chatKey 待确认的建议（内存态；重启丢建议不丢规则）。 */
	private suggestions = new Map<string, RuleSuggestion>();
	/** 建议冷却（family@workspace → 上次建议/忽略时间）。 */
	private cooldowns = new Map<string, number>();

	constructor(opts: ApprovalRulesOptions) {
		this.stateDir = opts.stateDir;
		this.now = opts.now ?? Date.now;
		this.suggestMin = opts.suggestMinApprovals ?? DEFAULT_SUGGEST_MIN;
		this.suggestWindowMs = opts.suggestWindowMs ?? DEFAULT_SUGGEST_WINDOW_MS;
		this.maxRules = opts.maxRules ?? DEFAULT_MAX_RULES;
		this.onLedger = opts.onLedger;
		this.stats = opts.stats ?? new ApprovalStats({ stateDir: opts.stateDir, now: this.now });
	}

	private readRules(section: unknown): ApprovalRule[] {
		const raw = section && typeof section === "object" && "rules" in section ? section.rules : undefined;
		return Array.isArray(raw) ? raw.filter(isRuleShape).slice(0, this.maxRules) : [];
	}

	private load(): ApprovalRule[] {
		return this.readRules(readRuntimeSection<unknown>(this.stateDir, "approval", {}));
	}

	private updateRules(update: (rules: ApprovalRule[]) => ApprovalRule[]): void {
		updateApprovalConfig(this.stateDir, (current) => {
			current.rules = update(this.readRules(current));
		});
	}

	private withUsage(rule: ApprovalRule): ApprovalRule {
		const usage = this.stats.ruleUsage(rule.id);
		return usage ? { ...rule, ...usage } : rule;
	}

	list(): ApprovalRule[] { return this.load().map((rule) => this.withUsage(rule)); }

	/**
	 * 规则命中判定（信封/规则免审层调用；命中即记录 hit 并审计）。
	 * 族匹配：程序名 + 子命令（第一位置参数）+ flag 集全等——位置参数不参与
	 * （`npm run <script>` 语义：script 名变化不换族）；flag 集必须全等（fail-closed 收窄）。
	 * **全段匹配**：链式命令（&&/;//||）的每一段都必须命中某条规则——整条命令按空白
	 * 规范化会让第二段成为首段位置参数、绕过族判定（评审修复 2026-12）。
	 * 返回命中的规则；未命中 undefined。调用方必须先用 risk 排除删除类/网络外发类
	 * （本方法不再重复判定——删除类命令即使匹配规则也由调用方拒绝）。
	 */
	match(chatKey: string, command: string, cwd: string): ApprovalRule | undefined {
		const rules = this.load();
		const segments = parseCommandSegments(command).filter((seg) => seg.exec);
		if (!rules.length || !segments.length) return undefined;
		// 安全不变量：含子 shell、命令替换或非 /dev/null 写重定向的命令一律不命中自动放行规则。
		const risk = assessRisk(segments);
		if (isDeletionClass(risk) || isNetworkExfilClass(risk) || risk.risk === "high") return undefined;
		const matched = new Set<ApprovalRule>();
		for (const seg of segments) {
			if (seg.hasSubshell) return undefined;
			if (seg.redirects.some((r) => r.op !== "<" && r.target.toLowerCase() !== "/dev/null")) return undefined;
			const candidate = canonicalCommandParts(seg.raw);
			const hit = rules.find((rule) => {
				if (rule.workspaceRoot !== cwd) return false;
				const pattern = canonicalCommandParts(rule.pattern);
				if (pattern.exec !== candidate.exec) return false;
				if ((pattern.positional[0] ?? "") !== (candidate.positional[0] ?? "")) return false;
				const pf = new Set(pattern.flags);
				const cf = new Set(candidate.flags);
				return pf.size === cf.size && [...pf].every((f) => cf.has(f));
			});
			if (!hit) return undefined;
			matched.add(hit);
		}
		for (const rule of matched) this.stats.recordRuleHit(rule.id, this.withUsage(rule));
		const first = this.withUsage([...matched][0]!);
		log.info("[approval-rules] auto-allow by rule", { chatKey, id: first.id, pattern: first.pattern, segments: segments.length });
		return first;
	}

	/** 建议阈值检查（决策记录后调用）：达标且无既有规则/冷却 → 返回建议（gate 推卡）。 */
	maybeSuggest(chatKey: string, family: string, workspaceRoot: string, approvalsInWindow: number, deniesInWindow: number): RuleSuggestion | undefined {
		if (deniesInWindow > 0 || approvalsInWindow < this.suggestMin) return undefined;
		// 删除类、网络外发类、高风险、多段或含子 shell 的族绝不产生规则建议。
		const segs = parseCommandSegments(family);
		if (segs.length !== 1 || segs[0]!.hasSubshell) return undefined;
		const risk = assessRisk(segs);
		if (isDeletionClass(risk) || isNetworkExfilClass(risk) || risk.risk === "high") return undefined;
		// 已有同族规则不再建议
		const rules = this.load();
		if (rules.some((r) => r.pattern === family && r.workspaceRoot === workspaceRoot)) return undefined;
		const cooldownKey = `${family} @ ${workspaceRoot}`;
		if ((this.cooldowns.get(cooldownKey) ?? 0) > this.now() - SUGGEST_COOLDOWN_MS) return undefined;
		if (this.suggestions.has(chatKey)) return undefined;
		const suggestion: RuleSuggestion = { chatKey, family, pattern: family, workspaceRoot, approvals: approvalsInWindow, at: this.now() };
		this.suggestions.set(chatKey, suggestion);
		return suggestion;
	}

	pendingSuggestion(chatKey: string): RuleSuggestion | undefined { return this.suggestions.get(chatKey); }

	/** /approve rule：确认当前建议 → 规则生效（返回确认文案）。 */
	confirmSuggestion(chatKey: string): string {
		const suggestion = this.suggestions.get(chatKey);
		if (!suggestion) return `${ICON.info} 当前没有待确认的规则建议。规则建议在同族命令 7 天内被批准 ≥${this.suggestMin} 次且零拒绝时出现。`;
		if (this.load().length >= this.maxRules) return `${ICON.warn} 规则数已达上限（${this.maxRules}），请先用 /approvals revoke <id> 清理。`;
		const rule: ApprovalRule = {
			id: `rule-${this.now().toString(36)}-${Math.floor(Math.random() * 1296).toString(36)}`,
			pattern: suggestion.pattern,
			workspaceRoot: suggestion.workspaceRoot,
			createdAt: this.now(),
			hits: 0,
			lastHit: this.now(),
		};
		this.updateRules((rules) => {
			if (rules.length >= this.maxRules) throw new Error("规则数已达上限，请先清理旧规则。");
			return [...rules, rule];
		});
		this.suggestions.delete(chatKey);
		this.cooldowns.set(`${rule.pattern} @ ${rule.workspaceRoot}`, this.now());
		this.onLedger?.("approval-rule-added", `${rule.pattern} @ ${rule.workspaceRoot}`);
		log.info("[approval-rules] rule added", { chatKey, id: rule.id, pattern: rule.pattern });
		return `${ICON.ok} 规则已生效：\`${rule.pattern}\` 在工作区 ${rule.workspaceRoot} 内自动放行（flag 集一致才命中；删除类/网络外发类永不自动放行）。\n可用 /approvals revoke ${rule.id} 撤销。`;
	}

	/** /deny 落在建议上（无 pending 时）：忽略建议并进入冷却。 */
	dismissSuggestion(chatKey: string): boolean {
		const suggestion = this.suggestions.get(chatKey);
		if (!suggestion) return false;
		this.suggestions.delete(chatKey);
		this.cooldowns.set(`${suggestion.pattern} @ ${suggestion.workspaceRoot}`, this.now());
		return true;
	}

	/** /approvals revoke <id>：逐条撤销。 */
	revoke(id: string): string {
		const rules = this.load();
		const index = rules.findIndex((r) => r.id === id);
		if (index < 0) return `${ICON.warn} 未找到规则 ${id}。用 /approvals rules 查看现有规则。`;
		const rule = this.withUsage(rules[index]!);
		this.updateRules((current) => current.filter((entry) => entry.id !== id));
		this.onLedger?.("approval-rule-revoked", `${rule.pattern} @ ${rule.workspaceRoot}`);
		log.info("[approval-rules] rule revoked", { id });
		return `${ICON.ok} 已撤销规则：\`${rule.pattern}\` @ ${rule.workspaceRoot}（历史命中 ${rule.hits} 次）。`;
	}

	/** /approvals rules：列表（含命中次数、最近命中、30 天未命中复核提示）。 */
	renderRules(): string {
		const rules = this.list();
		if (!rules.length) return `${ICON.info} 尚无放行规则。同族命令多次批准后会推送规则建议，回复 /approve rule 确认。`;
		const now = this.now();
		return [
			`${ICON.note} 放行规则 ${rules.length} 条（pattern @ 工作区 · 命中 · 最近命中）：`,
			...rules.map((r) => {
				const stale = r.hits > 0 && now - r.lastHit > RULE_STALE_MS ? ` · ${ICON.warn} 30 天未命中，建议复核` : "";
				const rel = r.lastHit ? formatAge(now - r.lastHit) : "从未命中";
				return `- \`${r.pattern}\` @ ${r.workspaceRoot} · 命中 ${r.hits} · ${rel}${stale} · 撤销：/approvals revoke ${r.id}`;
			}),
		].join("\n");
	}

	clearAll(): void {
		this.suggestions.clear();
	}
}

function isRuleShape(value: unknown): value is ApprovalRule {
	if (!value || typeof value !== "object") return false;
	const r = value as Partial<ApprovalRule>;
	return typeof r.id === "string" && typeof r.pattern === "string" && typeof r.workspaceRoot === "string"
		&& typeof r.createdAt === "number" && typeof r.hits === "number" && typeof r.lastHit === "number";
}

function formatAge(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s} 秒前`;
	if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
	if (s < 86_400) return `${Math.round(s / 3600)} 小时前`;
	return `${Math.round(s / 86_400)} 天前`;
}
