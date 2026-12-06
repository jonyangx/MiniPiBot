import fs from "node:fs";
import path from "node:path";
import { canonicalCommandParts } from "../../tools/bash.ts";
import { parseCommandSegments, type RiskAssessment } from "../../tools/risk.ts";
import { log } from "../infra/logger.ts";

/**
 * BRD-014 R4 / D4：意图级 / 计划级批准——任务信封（task envelope）。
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
	paths: string[];
}

export interface TaskEnvelope {
	id: string;
	chatKey: string;
	goal: string;
	/** 命令族白名单：canonical「exec + 子命令」串（flag 忽略——计划预期命令常带不同 flag）。 */
	families: string[];
	/** 路径前缀白名单（realpath 归一，绝对路径）。 */
	pathPrefixes: string[];
	workspaceRoot: string;
	createdAt: number;
	expires: number;
	hits: number;
}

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

	constructor(opts: ApprovalEnvelopesOptions = {}) {
		this.now = opts.now ?? Date.now;
		this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
	}

	/**
	 * 计划卡批准后注册信封。expectedCommands 由宿主解析为命令族（exec + 子命令），
	 * paths realpath 归一为前缀；解析不出任何族 → 返回 undefined（信封不注册，逐条审批）。
	 */
	register(chatKey: string, plan: TaskPlan, workspaceRoot: string): TaskEnvelope | undefined {
		const families = new Set<string>();
		for (const expected of plan.expectedCommands.slice(0, MAX_FAMILIES)) {
			const parts = canonicalCommandParts(expected);
			if (!parts.exec) continue;
			// 子命令取第一位置参数（npm run / git commit）；无子命令只有 exec
			families.add([parts.exec, parts.positional[0] ?? ""].filter(Boolean).join(" "));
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
		if (risk.category === "delete" || risk.category === "network") return undefined;
		if (path.resolve(cwd) !== path.resolve(envelope.workspaceRoot)) return undefined;
		const segments = parseCommandSegments(command);
		if (!segments.length) return undefined;
		for (const seg of segments) {
			if (!seg.exec) return undefined;
			const family = [seg.exec, seg.subcommand ?? ""].filter(Boolean).join(" ");
			if (!envelope.families.includes(family)) return undefined;
			// 路径约束：位置参数中「路径形态」的 token（含 / 或 \ 或以 ./ ../ 开头）必须落在前缀内
			for (const token of seg.tokens.slice(0, MAX_PATH_TOKENS)) {
				if (!isPathLike(token)) continue;
				if (!envelope.pathPrefixes.length) return undefined; // 信封未声明路径 → 路径形态命令不放行
				const abs = path.isAbsolute(token) ? token : path.resolve(envelope.workspaceRoot, token);
				const real = safeReal(abs);
				if (!envelope.pathPrefixes.some((prefix) => real === prefix || real.startsWith(`${prefix}${path.sep}`))) return undefined;
			}
		}
		envelope.hits++;
		log.info("[approval-envelope] auto-allow", { chatKey, command: command.slice(0, 120), segments: segments.length, hits: envelope.hits });
		return envelope;
	}

	/** 活信封（/status 展示）。 */
	active(chatKey: string): TaskEnvelope | undefined {
		const envelope = this.envelopes.get(chatKey);
		if (!envelope || envelope.expires <= this.now()) return undefined;
		return envelope;
	}

	/** 任务结束（委派完成/失败）即失效。 */
	end(chatKey: string): void { this.envelopes.delete(chatKey); }

	/** /stop 或 /deny plan：立即作废。 */
	void(chatKey: string): boolean {
		const had = this.envelopes.delete(chatKey);
		if (had) log.info("[approval-envelope] voided", { chatKey });
		return had;
	}

	voidAll(): void { this.envelopes.clear(); }

	/** /status 行。 */
	describe(chatKey: string): string | undefined {
		const envelope = this.active(chatKey);
		if (!envelope) return undefined;
		const remaining = Math.max(0, Math.round((envelope.expires - this.now()) / 1000));
		return `任务信封「${envelope.goal}」生效中（族：${envelope.families.join("、")}；命中 ${envelope.hits} 次；${remaining} 秒后失效）`;
	}
}

/** 路径形态 token（信封路径约束用）：含 / \ 或以 . 开头且非纯 flag。 */
function isPathLike(token: string): boolean {
	if (!token || token.startsWith("-")) return false;
	return token.includes("/") || token.includes("\\") || token.startsWith("./") || token.startsWith("../") || /^[a-zA-Z]:\\/.test(token);
}

function safeReal(abs: string): string {
	try { return fs.realpathSync(abs); } catch { return path.normalize(abs); }
}
