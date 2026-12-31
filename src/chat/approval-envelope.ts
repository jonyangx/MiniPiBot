import fs from "node:fs";
import path from "node:path";
import { canonicalCommandParts, type CommandParts } from "../../tools/bash.ts";
import { assessRisk, parseCommandSegments, requiresIndividualApproval, type RiskAssessment } from "../../tools/risk.ts";
import { log } from "../infra/logger.ts";

/**
 * BRD-014 R4 / D4：意图级 / 计划级批准——任务信封（task envelope）。
 * BRD-043 R6：orca 派发计划信封（OrcaTaskEnvelope）——同一安全不变量的 orca 族扩展。
 *
 * 计划卡批准后在信封有效期（默认 30 分钟或任务结束取先到）内，命中
 * 「命令族 + 路径范围 + 工作区」的命令自动放行；信封外仍逐条审批。
 *
 * 安全不变量（§7）：
 * - 信封约束由宿主规范化匹配，不信任模型自述（expectedCommands 经宿主解析为
 *   命令族；paths 经 realpath 归一为前缀）；
 * - 敏感/硬拒在门禁链更早层已拒；删除类与网络外发类（调用方传入 risk）**永不**
 *   进入信封自动放行；
 * - 每次信封放行写审计日志并计数（R9 envelopeHits）；
 * - `/stop` 或 `/deny plan` 立即作废；`/status` 可见。
 *
 * BRD-050 R4 任务绑定生命周期（todos P1「审批减负」）：
 * - 绑定机制 = 会话级任务活跃探针（taskActive，late-bound——serve 装配序中 ApprovalEnvelopes
 *   早于 codingTracker，经闭包持引用注入），不绑死单个 taskId（工作单跨阶段 taskId 轮换
 *   不至于把信封杀在阶段边界）；
 * - 命中时任务活跃 → TTL 顺延 30min；绝对总寿命自注册起 ≤MAX_ENVELOPE_LIFETIME_MS（4h）硬封顶；
 * - 命中时任务不活跃 → 信封立即焚毁（终态自愈即焚，fail-closed——即使 end() 调用被异常
 *   路径跳过或计划批准迟到于任务结算，下一次命中尝试也会回收，绝不留悬空自动放行面）；
 * - 命中次数达 MAX_ENVELOPE_HITS（50）→ 信封失效回退逐条审批（防「一次批准」漂移为
 *   无界自动放行面）；D5 拍板：两项上限常量先行，不进 config.json；
 * - 终态即焚的确定性入口 = 委派 finally 的 envelopes.end(chatKey)（pi 包装与 bg 路径）；
 *   /stop 即刻撤销 = void/voidAll（serve-inbound 已接线）。
 */

export interface TaskPlan {
	goal: string;
	steps: string[];
	expectedCommands: string[];
	verificationCommands?: string[];
	paths: string[];
	/** BRD-043 R6：信封目标（bash 命令族信封缺省 / orca 派发族信封 / BRD-052 R7 ease 答复族信封）。executePlan 按此分支注册。 */
	envelopeKind?: "bash" | "orca" | "ease";
	/** BRD-052 R7：ease 答复信封绑定的会话 id（allowsEase 校验 --session-id 匹配；单会话钉面）。 */
	easeSessionId?: string;
}

export interface WorkspaceTaskPlan extends TaskPlan {
	workspaceRoot: string;
}

export interface TaskEnvelope {
	id: string;
	chatKey: string;
	goal: string;
	/** 命令族白名单：canonical「exec + 完整位置序列」串（flag 忽略——计划预期命令常带不同 flag；
	 * F37 BRD-046：候选命令的位置序列须以声明序列为前缀才命中——批准 `npm run build`
	 * 不再放行 `npm run <任意脚本>`，展示粒度与放行粒度一致）。 */
	families: string[];
	/** 路径前缀白名单（realpath 归一，绝对路径）。 */
	pathPrefixes: string[];
	workspaceRoot: string;
	verificationCommands?: readonly string[];
	createdAt: number;
	expires: number;
	hits: number;
	/** BRD-050 R4：是否已观测到绑定任务进入活跃态（区分「计划刚批准尚未启动/主会话使用」与「已启动任务结束后的残留」）。 */
	boundToTask?: boolean;
}

/** 可入 orca 信封的族（D6：worker-start/reply/gate-resolve 入选；deny/computer/send/reset 恒排除）。 */
const ORCA_ENVELOPE_FAMILIES = new Set(["worker-start", "reply", "gate-resolve"]);
/** orca 信封 TTL 上限对齐 bash 信封（30min）；长任务靠重新提交计划覆盖（D6 默认不做在途自动续期）。 */

/**
 * BRD-052 R7：可入 ease 答复信封的族——仅答复语义（问题卡答复/原会话补充需求）；
 * task create/pause/resume/cancel/retry、issue create、/login 等变更族结构性排除
 * （创建/控制/凭据动作永不因「连续答复」语境被批量放行）。
 */
const EASE_ENVELOPE_FAMILIES = new Set(["task answer", "session answer"]);

export interface ApprovalEnvelopesOptions {
	now?: () => number;
	/** 信封有效期 ms（默认 30 分钟）。 */
	ttlMs?: number;
	/**
	 * BRD-050 R4：任务活跃探针（late-bound；serve 注入 `() => tracker.listByChat(chatKey).length > 0`）。
	 * 语义 = 该 chat 会话当前有在途编码任务：
	 * - 命中时活跃 → TTL 顺延（总寿命封顶 MAX_ENVELOPE_LIFETIME_MS）；
	 * - 命中时不活跃 → 信封立即焚毁（终态自愈即焚，fail-closed）；
	 * - 未注入（终端/单测）→ 行为与现状一致（仅 TTL）。
	 * orca 信封不使用本探针（worker 域与编码注册表不同域，语义不同——仅命中上限护栏生效）。
	 */
	taskActive?: (chatKey: string) => boolean;
}

const DEFAULT_TTL_MS = 30 * 60_000;
const MAX_FAMILIES = 12;
const MAX_PREFIXES = 12;
const MAX_PATH_TOKENS = 16;

/** BRD-050 R4（D5 拍板：常量先行，不进 config.json）：单信封自动放行命中上限——
 *  第 51 次命中尝试时信封失效回退逐条审批（防「一次批准」漂移为无界自动放行面）。 */
export const MAX_ENVELOPE_HITS = 50;
/** BRD-050 R4：信封绝对总寿命硬封顶——活跃续期只顺延 TTL，自注册时刻起总寿命 ≤4h。 */
export const MAX_ENVELOPE_LIFETIME_MS = 4 * 60 * 60_000;
/** 焚毁/达上限说明在 /status describe 的展示窗口。 */
const BURN_NOTE_TTL_MS = 10 * 60_000;

export class ApprovalEnvelopes {
	private readonly now: () => number;
	private readonly ttlMs: number;
	private readonly taskActive: ((chatKey: string) => boolean) | undefined;
	private readonly envelopes = new Map<string, TaskEnvelope>();
	/** BRD-043 R6：chatKey → orca 派发信封（与 bash 信封并存——同一 chatKey 两类信封独立生效）。 */
	private readonly orcaEnvelopes = new Map<string, OrcaTaskEnvelope>();
	/** BRD-052 R7：chatKey → ease 答复信封（族 = task/session answer；绑定单一 sessionId）。 */
	private readonly easeEnvelopes = new Map<string, EaseAnswerEnvelope>();
	/** BRD-050 R4：焚毁/达上限说明（chatKey → 提示；describe 在窗口内展示一次）。 */
	private readonly burnNotes = new Map<string, { note: string; at: number }>();

	constructor(opts: ApprovalEnvelopesOptions = {}) {
		this.now = opts.now ?? Date.now;
		this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
		this.taskActive = opts.taskActive;
	}

	/** R4：焚毁说明落账（新信封注册时清旧说明）。 */
	private noteBurn(chatKey: string, note: string): void {
		this.burnNotes.set(chatKey, { note, at: this.now() });
	}

	/**
	 * 计划卡批准后注册信封。expectedCommands 由宿主解析为命令族（exec + 完整位置序列，
	 * F37 BRD-046——族键粒度与审批卡展示的命令粒度一致），paths realpath 归一为前缀；
	 * 解析不出任何族 → 返回 undefined（信封不注册，逐条审批）。
	 */
	register(chatKey: string, plan: TaskPlan, workspaceRoot: string): TaskEnvelope | undefined {
		const families = new Set<string>();
		for (const expected of plan.expectedCommands.slice(0, MAX_FAMILIES)) {
			if (requiresIndividualApproval(assessRisk(parseCommandSegments(expected)))) return undefined;
			const parts = canonicalCommandParts(expected);
			if (!parts.exec) continue;
			// F37：完整位置序列入族（npm run build → 「npm run build」）——候选须以声明序列为前缀。
			families.add([parts.exec, ...parts.positional].filter(Boolean).join(" "));
		}
		if (!families.size) return undefined;
		const prefixes: string[] = [];
		for (const p of plan.paths.slice(0, MAX_PREFIXES)) {
			const abs = path.isAbsolute(p) ? p : path.resolve(workspaceRoot, p);
			let real = abs;
			try { real = fs.realpathSync(abs); } catch { real = path.normalize(abs); }
			if (!prefixes.includes(real)) prefixes.push(real);
		}
		// R4：总寿命自注册时刻起封顶（防御性——注册 TTL 恒 ≤4h，续期路径才是真正的边界）。
		const createdAt = this.now();
		const envelope: TaskEnvelope = {
			id: `env-${createdAt.toString(36)}`,
			chatKey,
			goal: plan.goal.slice(0, 200),
			families: [...families],
			pathPrefixes: prefixes,
			workspaceRoot,
			verificationCommands: plan.verificationCommands?.slice(),
			createdAt,
			expires: createdAt + Math.min(this.ttlMs, MAX_ENVELOPE_LIFETIME_MS),
			hits: 0,
			boundToTask: this.taskActive?.(chatKey) === true,
		};
		this.envelopes.set(chatKey, envelope);
		this.burnNotes.delete(chatKey);
		log.info("[approval-envelope] registered", { chatKey, goal: envelope.goal, families: envelope.families, prefixes: envelope.pathPrefixes });
		return envelope;
	}

	/**
	 * 信封命中判定（门禁链在 reviewer 之前调用）：
	 * - chatKey 活信封存在且未过期；
	 * - cwd 必须等于信封工作区（换工作区不命中）；
	 * - **每一段**命令族命中（链式命令 &&/;//|| 只查首段会让第二段起绕过 reviewer
	 *   与审批卡——评审修复 2026-12）；位置参数中的路径形态 token 必须落在信封路径前缀内；
	 * - risk.category 为 delete/network → 永不命中（调用方传入 assessRisk 结果）。
	 * 命中返回信封（调用方审计/计数），否则 undefined。
	 */
	allows(chatKey: string, command: string, cwd: string, risk: RiskAssessment): TaskEnvelope | undefined {
		const envelope = this.envelopes.get(chatKey);
		if (!envelope) return undefined;
		// BRD-050 R4：任务绑定生命周期判定先于过期判定——任务活跃 = 信封随任务活着，
		// 静默 >TTL 的长任务不因「中途无命中撞过期早退」而丢信封（续期在命中结算时落定）；
		// 仅在已绑定活跃任务（boundToTask）后探针转为 false 才自愈焚毁，避免主会话刚批计划
		// 尚未启动编码/工作单时被误焚。
		const probe = this.taskActive?.(chatKey);
		if (probe === true) {
			envelope.boundToTask = true;
			// 绝对总寿命硬封顶（自注册起 ≤4h，与活跃与否无关）。
			if (this.now() >= envelope.createdAt + MAX_ENVELOPE_LIFETIME_MS) {
				this.envelopes.delete(chatKey);
				this.noteBurn(chatKey, `任务信封「${envelope.goal}」已达 4 小时总寿命上限，已失效；后续命令恢复逐条审批。`);
				log.warn("[approval-envelope] max lifetime reached — envelope burned", { chatKey, goal: envelope.goal, hits: envelope.hits });
				return undefined;
			}
		} else if (probe === false && envelope.boundToTask) {
			// 已绑定的在途编码任务已结束而 end() 未达（异常路径）→ 即焚（fail-closed 自愈）。
			this.envelopes.delete(chatKey);
			this.noteBurn(chatKey, `任务信封「${envelope.goal}」已随任务结束焚毁，自动放行终止。`);
			log.info("[approval-envelope] burned (task inactive)", { chatKey, goal: envelope.goal, hits: envelope.hits });
			return undefined;
		} else if (envelope.expires <= this.now()) {
			// 未注入探针或尚未绑定到运行中任务：按 TTL 判定。
			return undefined;
		}
		if (requiresIndividualApproval(risk) || risk.risk === "high") return undefined;
		if (path.resolve(cwd) !== path.resolve(envelope.workspaceRoot)) return undefined;
		const segments = parseCommandSegments(command);
		if (!segments.length) return undefined;
		const pathAllowed = (token: string): boolean => {
			if (!envelope.pathPrefixes.length) return false;
			if (token === "~" || token.startsWith("~/")) return false;
			const abs = path.isAbsolute(token) ? token : path.resolve(envelope.workspaceRoot, token);
			const real = safeReal(abs);
			return envelope.pathPrefixes.some((prefix) => real === prefix || real.startsWith(`${prefix}${path.sep}`));
		};
		for (const seg of segments) {
			if (!seg.exec || seg.hasSubshell) return undefined;
			if (seg.tokens.length > MAX_PATH_TOKENS) return undefined;
			// F37：候选段按同一规范化（canonicalCommandParts）取完整位置序列，命中 = 存在声明族
			// 使候选序列以声明序列为前缀（flag 不参与；声明族无位置参数时候选也不得携带——收紧不扩权）。
			if (!familyMatches(envelope.families, canonicalCommandParts(seg.raw))) return undefined;
			// 写重定向目标同样受路径前缀约束（/dev/null 放行）。
			for (const r of seg.redirects) {
				if (r.op === "<") continue;
				if (r.target.toLowerCase() === "/dev/null") continue;
				if (!pathAllowed(r.target)) return undefined;
			}
			// 检查 --flag=path 形式中的路径值。
			for (const flag of seg.flags) {
				const eq = flag.indexOf("=");
				if (eq > 0) {
					const val = flag.slice(eq + 1);
					if (isPathLike(val) && !pathAllowed(val)) return undefined;
				}
			}
			// 路径约束：位置参数中「路径形态」的 token（含 / \ .. ~ 等）必须落在前缀内。
			// F39：文件操作族的裸相对文件名按 workspaceRoot 解析后同样参与校验（cwd 恒等
			// workspaceRoot，解析与命令真实作用面一致）；放行面收紧、仅对白名单内程序生效。
			const enforceBareTokens = FILE_OPERAND_PROGRAMS.has(seg.exec);
			for (const [index, token] of seg.tokens.entries()) {
				if (!isPathLike(token)) {
					if (!enforceBareTokens || (index === 0 && FILE_OPERAND_SKIP_FIRST.has(seg.exec))) continue;
				}
				if (!pathAllowed(token)) return undefined;
			}
		}
		// BRD-050 R4：命中上限（达上限失效回退逐条审批）。
		if (envelope.hits >= MAX_ENVELOPE_HITS) {
			this.envelopes.delete(chatKey);
			this.noteBurn(chatKey, `任务信封「${envelope.goal}」已达 ${MAX_ENVELOPE_HITS} 次自动放行上限，已失效；后续命令恢复逐条审批。`);
			log.warn("[approval-envelope] hit cap reached — envelope burned", { chatKey, goal: envelope.goal, hits: envelope.hits });
			return undefined;
		}
		// BRD-050 R4：命中顺延（任务活跃；绝对总寿命封顶）——命中结算时点落定，先校验后顺延
		//（校验失败的探测命令不续命）。
		if (probe === true) {
			const renewed = Math.min(this.now() + this.ttlMs, envelope.createdAt + MAX_ENVELOPE_LIFETIME_MS);
			if (renewed > envelope.expires) envelope.expires = renewed;
		}
		envelope.hits++;
		log.info("[approval-envelope] auto-allow", { chatKey, command: command.slice(0, 120), segments: segments.length, hits: envelope.hits });
		return envelope;
	}

	/* ---------------- BRD-043 R6：orca 派发计划信封 ---------------- */

	/** orca 派发信封（命中族 = orchestration 子命令；无路径/工作区约束——orca 命令不经 bash 工作区语义）。 */
	registerOrca(chatKey: string, plan: { goal: string; families: string[] }): OrcaTaskEnvelope | undefined {
		const families = [...new Set(plan.families.filter((f) => ORCA_ENVELOPE_FAMILIES.has(f)))].slice(0, MAX_FAMILIES);
		if (!families.length) return undefined;
		// R4：命中上限对 bash 信封同护栏（总寿命防御性封顶；orca 无活跃探针——worker 域不同）。
		const createdAt = this.now();
		const envelope: OrcaTaskEnvelope = {
			id: `orcaenv-${createdAt.toString(36)}`,
			chatKey,
			goal: plan.goal.slice(0, 200),
			families,
			createdAt,
			expires: createdAt + Math.min(this.ttlMs, MAX_ENVELOPE_LIFETIME_MS),
			hits: 0,
		};
		this.orcaEnvelopes.set(chatKey, envelope);
		this.burnNotes.delete(chatKey);
		log.info("[approval-envelope] orca registered", { chatKey, goal: envelope.goal, families: envelope.families });
		return envelope;
	}

	/**
	 * orca 信封命中（orca_exec 变更路径提交审批前查）：
	 * - 活信封存在且未过期；子命令在族内；
	 * - 高危族（terminal send/computer/file write/deny/reset/worker-stop/worker-abandon）恒不命中
	 *   （不在 ORCA_ENVELOPE_FAMILIES 内即天然不命中——双重结构保证）；
	 * - 每次 hits++ + 审计（envelopeHits 同口径）。
	 */
	allowsOrca(chatKey: string, subcommand: string): OrcaTaskEnvelope | undefined {
		const envelope = this.orcaEnvelopes.get(chatKey);
		if (!envelope || envelope.expires <= this.now()) return undefined;
		if (!ORCA_ENVELOPE_FAMILIES.has(subcommand)) return undefined;
		if (!envelope.families.includes(subcommand)) return undefined;
		// BRD-050 R4：命中上限同护栏（达上限失效回退逐条审批）。
		if (envelope.hits >= MAX_ENVELOPE_HITS) {
			this.orcaEnvelopes.delete(chatKey);
			this.noteBurn(chatKey, `Orca 派发信封「${envelope.goal}」已达 ${MAX_ENVELOPE_HITS} 次自动放行上限，已失效；后续 orca 变更恢复逐条审批。`);
			log.warn("[approval-envelope] orca hit cap reached — envelope burned", { chatKey, goal: envelope.goal, hits: envelope.hits });
			return undefined;
		}
		envelope.hits++;
		log.info("[approval-envelope] orca auto-allow", { chatKey, subcommand, hits: envelope.hits });
		return envelope;
	}

	/** orca 活信封（/status 展示与 e2e 断言用）。 */
	activeOrca(chatKey: string): OrcaTaskEnvelope | undefined {
		const envelope = this.orcaEnvelopes.get(chatKey);
		if (!envelope || envelope.expires <= this.now()) return undefined;
		return envelope;
	}

	/** /stop 同时作废 orca 信封（void(chatKey) 联动调用）。 */
	voidOrca(chatKey: string): boolean {
		const had = this.orcaEnvelopes.delete(chatKey);
		if (had) log.info("[approval-envelope] orca voided", { chatKey });
		return had;
	}

	/* ---------------- BRD-052 R7：ease 答复计划信封 ---------------- */

	/**
	 * ease 答复信封注册（propose_ease_answer 批准后）：族固定在答复语义
	 * （task answer/session answer），绑定单一 sessionId（问题卡所属会话钉面——
	 * 窗口内命中族且 --session-id 匹配的 ease_exec 变更免逐条出卡）。
	 */
	registerEase(chatKey: string, plan: { goal: string; sessionId: string }): EaseAnswerEnvelope | undefined {
		const sessionId = plan.sessionId.trim();
		if (!sessionId || sessionId.length > 128) return undefined;
		const createdAt = this.now();
		const envelope: EaseAnswerEnvelope = {
			id: `easeenv-${createdAt.toString(36)}`,
			chatKey,
			goal: plan.goal.slice(0, 200),
			sessionId,
			families: [...EASE_ENVELOPE_FAMILIES],
			createdAt,
			expires: createdAt + Math.min(this.ttlMs, MAX_ENVELOPE_LIFETIME_MS),
			hits: 0,
		};
		this.easeEnvelopes.set(chatKey, envelope);
		this.burnNotes.delete(chatKey);
		log.info("[approval-envelope] ease registered", { chatKey, goal: envelope.goal, sessionId: sessionId.slice(0, 12) });
		return envelope;
	}

	/**
	 * ease 信封命中（ease_exec 变更路径提交审批前查）：活信封 + 族在答复集合 + sessionId
	 * 匹配（模型不可借信封答复 A 会话之名操作 B 会话）。命中上限护栏与 orca 信封同款。
	 */
	allowsEase(chatKey: string, family: string, sessionId: string | undefined): EaseAnswerEnvelope | undefined {
		const envelope = this.easeEnvelopes.get(chatKey);
		if (!envelope || envelope.expires <= this.now()) return undefined;
		if (!EASE_ENVELOPE_FAMILIES.has(family)) return undefined;
		if (!sessionId || envelope.sessionId !== sessionId) return undefined;
		if (envelope.hits >= MAX_ENVELOPE_HITS) {
			this.easeEnvelopes.delete(chatKey);
			this.noteBurn(chatKey, `Ease 答复信封「${envelope.goal}」已达 ${MAX_ENVELOPE_HITS} 次自动放行上限，已失效；后续答复恢复逐条审批。`);
			log.warn("[approval-envelope] ease hit cap reached — envelope burned", { chatKey, goal: envelope.goal, hits: envelope.hits });
			return undefined;
		}
		envelope.hits++;
		log.info("[approval-envelope] ease auto-allow", { chatKey, family, sessionId: sessionId.slice(0, 12), hits: envelope.hits });
		return envelope;
	}

	/** ease 活信封（/status 展示用）。 */
	activeEase(chatKey: string): EaseAnswerEnvelope | undefined {
		const envelope = this.easeEnvelopes.get(chatKey);
		if (!envelope || envelope.expires <= this.now()) return undefined;
		return envelope;
	}

	/** /stop 同时作废 ease 信封（void(chatKey) 联动调用）。 */
	voidEase(chatKey: string): boolean {
		const had = this.easeEnvelopes.delete(chatKey);
		if (had) log.info("[approval-envelope] ease voided", { chatKey });
		return had;
	}

	/**
	 * 活信封（/status 展示与 approvedChecksFor 消费）——探针感知与 allows 同口径：
	 * 任务活跃期内视为生效（真实边界 = 绝对总寿命 4h），不因静默期 TTL 过点误报失效。
	 */
	active(chatKey: string): TaskEnvelope | undefined {
		const envelope = this.envelopes.get(chatKey);
		if (!envelope) return undefined;
		const probe = this.taskActive?.(chatKey);
		if (probe === true) {
			envelope.boundToTask = true;
			return this.now() < envelope.createdAt + MAX_ENVELOPE_LIFETIME_MS ? envelope : undefined;
		}
		if (probe === false && envelope.boundToTask) return undefined;
		return envelope.expires > this.now() ? envelope : undefined;
	}

	/** R4：有效失效时刻（探针活跃 = min(now+TTL, createdAt+4h)；否则 expires）——describe 展示用。 */
	private effectiveExpiry(chatKey: string, envelope: TaskEnvelope): number {
		return this.taskActive?.(chatKey)
			? Math.min(this.now() + this.ttlMs, envelope.createdAt + MAX_ENVELOPE_LIFETIME_MS)
			: envelope.expires;
	}

	/** 任务结束（委派完成/失败）即失效。 */
	end(chatKey: string): void { this.envelopes.delete(chatKey); }

	/** /stop 或 /deny plan：立即作废（BRD-043 R6 起同时作废 orca 信封；BRD-052 R7 起含 ease 答复信封）。 */
	void(chatKey: string): boolean {
		const had = this.envelopes.delete(chatKey);
		if (had) log.info("[approval-envelope] voided", { chatKey });
		const hadOrca = this.voidOrca(chatKey);
		const hadEase = this.voidEase(chatKey);
		return had || hadOrca || hadEase;
	}

	voidAll(): void {
		this.envelopes.clear();
		this.orcaEnvelopes.clear();
		this.easeEnvelopes.clear();
	}

	/** /status 行。 */
	describe(chatKey: string): string | undefined {
		const parts: string[] = [];
		const envelope = this.active(chatKey);
		if (envelope) {
			const remaining = Math.max(0, Math.round((this.effectiveExpiry(chatKey, envelope) - this.now()) / 1000));
			parts.push(`任务信封「${envelope.goal}」生效中（族：${envelope.families.join("、")}；命中 ${envelope.hits} 次；${remaining} 秒后失效）`);
		}
		const orca = this.activeOrca(chatKey);
		if (orca) {
			const remaining = Math.max(0, Math.round((orca.expires - this.now()) / 1000));
			parts.push(`Orca 派发信封「${orca.goal}」生效中（族：${orca.families.join("、")}；命中 ${orca.hits} 次；${remaining} 秒后失效）`);
		}
		const ease = this.activeEase(chatKey);
		if (ease) {
			const remaining = Math.max(0, Math.round((ease.expires - this.now()) / 1000));
			parts.push(`Ease 答复信封「${ease.goal}」生效中（会话 ${ease.sessionId.slice(0, 12)}；命中 ${ease.hits} 次；${remaining} 秒后失效）`);
		}
		// BRD-050 R4：焚毁/达上限说明展示窗口（10min 内可见一次；过窗惰性清理）。
		const burn = this.burnNotes.get(chatKey);
		if (burn) {
			if (this.now() - burn.at < BURN_NOTE_TTL_MS) parts.push(burn.note);
			else this.burnNotes.delete(chatKey);
		}
		return parts.length ? parts.join("\n") : undefined;
	}
}

/** BRD-043 R6：orca 派发计划信封（族 = orchestration 子命令白名单；TTL 对齐 bash 信封 30min）。 */
export interface OrcaTaskEnvelope {
	id: string;
	chatKey: string;
	goal: string;
	/** orchestration 子命令白名单（仅 worker-start/reply/gate-resolve 可入）。 */
	families: string[];
	createdAt: number;
	expires: number;
	hits: number;
	// 注：orca 信封无活跃任务探针（worker 域与编码注册表不同域，BRD-050 R4），故无 boundToTask 字段。
}

/** BRD-052 R7：ease 答复计划信封（族 = task answer/session answer；钉单一 sessionId）。 */
export interface EaseAnswerEnvelope {
	id: string;
	chatKey: string;
	goal: string;
	/** 信封绑定的会话 id（allowsEase 校验候选命令 --session-id 严格相等）。 */
	sessionId: string;
	/** 答复族白名单（EASE_ENVELOPE_FAMILIES 快照）。 */
	families: string[];
	createdAt: number;
	expires: number;
	hits: number;
}

/**
 * F37（BRD-046）族命中判定：同 exec 且候选位置序列以声明位置序列为**前缀**——
 * `npm run build` 声明族只命中以「npm run build」开头的候选（后续位置参数与 flag 差异
 * 不阻断：脚本参数追加/纯信息 flag 是计划语境的常态）；声明族无位置参数（如 `ls`）时
 * 候选也不得携带位置参数（方向恒收紧，不扩权）。
 */
function familyMatches(families: string[], candidate: CommandParts): boolean {
	const candSeq = [candidate.exec, ...candidate.positional].filter(Boolean);
	return families.some((family) => {
		const [exec = "", ...declared] = family.split(" ");
		if (candidate.exec !== exec) return false;
		if (declared.length === 0) return candSeq.length === 1;
		if (candSeq.length - 1 < declared.length) return false;
		return declared.every((token, i) => candSeq[i + 1] === token);
	});
}

/**
 * F39（BRD-047）：文件操作族白名单（宿主确定性程序名精确匹配，非语义猜测）——族内
 * 命令的裸相对文件名位置参数按 workspaceRoot 解析后参与路径前缀校验（此前 isPathLike
 * 一律跳过，计划自身声明 `kubectl apply -f secrets.yaml`（paths=["manifests"]）时工作
 * 区根部的裸名操作数绕过前缀校验自动放行）。收录口径：
 * - tools/risk.ts WRITE_PROGRAMS 可入信封子集（rm/dd 等 delete 类与 rsync 等 network
 *   类经 requiresIndividualApproval 永不自动放行，无需收录）；
 * - 归档/压缩族（位置参数即文件操作数）；
 * - kubectl（apply -f <file> 文件消费族——评审 F39 实证场景）。
 * 非文件操作族（npm/git/……）不检查裸名——`npm run build` 的 build 等位置参数不误伤。
 */
const FILE_OPERAND_PROGRAMS = new Set([
	"mv", "cp", "ln", "install", "mkfifo", "mknod", "chmod", "chown", "chgrp",
	"tar", "unzip", "zip", "gzip", "gunzip", "bzip2", "xz",
	"kubectl",
]);
/** 首个位置参数非路径操作数的程序：chmod/chown/chgrp 的 mode/owner 规格、install 的
 * mode 值（-m 644 的 644 落在位置参数槽）、kubectl 的子命令。 */
const FILE_OPERAND_SKIP_FIRST = new Set(["chmod", "chown", "chgrp", "install", "kubectl"]);

/** 路径形态 token（信封路径约束用）：含 / \ 或 .. / ~ 且非纯 flag。 */
function isPathLike(token: string): boolean {
	if (!token || token.startsWith("-")) return false;
	return token === ".." || token === "~" || token.startsWith("~/") || token.includes("/") || token.includes("\\") || token.startsWith("./") || token.startsWith("../") || /^[a-zA-Z]:\\/.test(token);
}

/** 向上回溯最近存在祖先的 realpath，防止不存在的新建文件路径经中间 symlink 逃逸。 */
function safeReal(abs: string): string {
	try { return fs.realpathSync(abs); } catch { /* 路径尚不存在，解析最近存在祖先 */ }
	const trailing: string[] = [];
	let cursor = path.resolve(abs);
	for (let i = 0; i < 64; i++) {
		const parent = path.dirname(cursor);
		if (parent === cursor) break;
		trailing.unshift(path.basename(cursor));
		cursor = parent;
		try {
			return path.join(fs.realpathSync(cursor), ...trailing);
		} catch { /* 继续向上 */ }
	}
	return path.normalize(abs);
}
