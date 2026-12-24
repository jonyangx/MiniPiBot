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
 */

export interface TaskPlan {
	goal: string;
	steps: string[];
	expectedCommands: string[];
	verificationCommands?: string[];
	paths: string[];
	/** BRD-043 R6：信封目标（bash 命令族信封缺省 / orca 派发族信封）。executePlan 按此分支注册。 */
	envelopeKind?: "bash" | "orca";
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
}

/** 可入 orca 信封的族（D6：worker-start/reply/gate-resolve 入选；deny/computer/send/reset 恒排除）。 */
const ORCA_ENVELOPE_FAMILIES = new Set(["worker-start", "reply", "gate-resolve"]);
/** orca 信封 TTL 上限对齐 bash 信封（30min）；长任务靠重新提交计划覆盖（D6 默认不做在途自动续期）。 */

export interface ApprovalEnvelopesOptions {
	now?: () => number;
	/** 信封有效期 ms（默认 30 分钟）。 */
	ttlMs?: number;
}

const DEFAULT_TTL_MS = 30 * 60_000;
const MAX_FAMILIES = 12;
const MAX_PREFIXES = 12;
const MAX_PATH_TOKENS = 16;

export class ApprovalEnvelopes {
	private readonly now: () => number;
	private readonly ttlMs: number;
	private readonly envelopes = new Map<string, TaskEnvelope>();
	/** BRD-043 R6：chatKey → orca 派发信封（与 bash 信封并存——同一 chatKey 两类信封独立生效）。 */
	private readonly orcaEnvelopes = new Map<string, OrcaTaskEnvelope>();

	constructor(opts: ApprovalEnvelopesOptions = {}) {
		this.now = opts.now ?? Date.now;
		this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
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
		const envelope: TaskEnvelope = {
			id: `env-${this.now().toString(36)}`,
			chatKey,
			goal: plan.goal.slice(0, 200),
			families: [...families],
			pathPrefixes: prefixes,
			workspaceRoot,
			verificationCommands: plan.verificationCommands?.slice(),
			createdAt: this.now(),
			expires: this.now() + this.ttlMs,
			hits: 0,
		};
		this.envelopes.set(chatKey, envelope);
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
		if (!envelope || envelope.expires <= this.now()) return undefined;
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
		envelope.hits++;
		log.info("[approval-envelope] auto-allow", { chatKey, command: command.slice(0, 120), segments: segments.length, hits: envelope.hits });
		return envelope;
	}

	/* ---------------- BRD-043 R6：orca 派发计划信封 ---------------- */

	/** orca 派发信封（命中族 = orchestration 子命令；无路径/工作区约束——orca 命令不经 bash 工作区语义）。 */
	registerOrca(chatKey: string, plan: { goal: string; families: string[] }): OrcaTaskEnvelope | undefined {
		const families = [...new Set(plan.families.filter((f) => ORCA_ENVELOPE_FAMILIES.has(f)))].slice(0, MAX_FAMILIES);
		if (!families.length) return undefined;
		const envelope: OrcaTaskEnvelope = {
			id: `orcaenv-${this.now().toString(36)}`,
			chatKey,
			goal: plan.goal.slice(0, 200),
			families,
			createdAt: this.now(),
			expires: this.now() + this.ttlMs,
			hits: 0,
		};
		this.orcaEnvelopes.set(chatKey, envelope);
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

	/** 活信封（/status 展示）。 */
	active(chatKey: string): TaskEnvelope | undefined {
		const envelope = this.envelopes.get(chatKey);
		if (!envelope || envelope.expires <= this.now()) return undefined;
		return envelope;
	}

	/** 任务结束（委派完成/失败）即失效。 */
	end(chatKey: string): void { this.envelopes.delete(chatKey); }

	/** /stop 或 /deny plan：立即作废（BRD-043 R6 起同时作废 orca 信封）。 */
	void(chatKey: string): boolean {
		const had = this.envelopes.delete(chatKey);
		if (had) log.info("[approval-envelope] voided", { chatKey });
		this.voidOrca(chatKey);
		return had;
	}

	voidAll(): void { this.envelopes.clear(); this.orcaEnvelopes.clear(); }

	/** /status 行。 */
	describe(chatKey: string): string | undefined {
		const parts: string[] = [];
		const envelope = this.active(chatKey);
		if (envelope) {
			const remaining = Math.max(0, Math.round((envelope.expires - this.now()) / 1000));
			parts.push(`任务信封「${envelope.goal}」生效中（族：${envelope.families.join("、")}；命中 ${envelope.hits} 次；${remaining} 秒后失效）`);
		}
		const orca = this.activeOrca(chatKey);
		if (orca) {
			const remaining = Math.max(0, Math.round((orca.expires - this.now()) / 1000));
			parts.push(`Orca 派发信封「${orca.goal}」生效中（族：${orca.families.join("、")}；命中 ${orca.hits} 次；${remaining} 秒后失效）`);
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
