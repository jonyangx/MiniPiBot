import fs from "node:fs";
import path from "node:path";
import { readConfigObjectSafe } from "../config/config-files.ts";
import { writeJsonDurable } from "../config/durable-write.ts";
import { updateApprovalConfig } from "../config/approval-config.ts";
import { readRuntimeSection } from "../config/runtime-config.ts";
import { commandScopeMatches } from "../../tools/bash.ts";
import { sameExecutionSnapshot, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";
import {
	DEFAULT_MAX_ALWAYS,
	DEFAULT_SESSION_TTL_MS,
	MAX_HISTORY,
	MAX_PERSISTED,
	MAX_SETTLED_IDS,
	relativeTime,
	type ApprovalOutcomeEvent,
	type OutcomeRecord,
	type PendingCommand,
	type PendingKind,
} from "./approval-cards.ts";

interface PersistedPending {
	chatKey: string;
	seq: number;
	command: string;
	kind: PendingKind;
	recoverable?: boolean;
	approvalId?: string;
	mode?: "ro" | "rw";
	mountWorkspaceRoot?: string;
	expires: number;
	createdAt: number;
	ttlMs?: number;
	goal?: string;
	extensions: number;
	reminded?: boolean;
	pushedAt?: number;
	risk?: PendingCommand["risk"];
	impact?: string;
	snapshot?: ExecutionSnapshot;
}

interface PendingStoreDoc {
	version: 1;
	savedAt: number;
	counters: Record<string, number>;
	pendings: PersistedPending[];
	claimed?: Array<{ chatKey: string; seq: number; approvalId?: string }>;
	settled?: Array<{ chatKey: string; seq: number; approvalId?: string; kind: "executed" | "approved_only" | "approved_failed"; exitCode?: number | null; terminal?: ApprovalOutcomeEvent["terminal"] }>;
}

interface SessionGrant {
	expires: number;
	kind: PendingKind;
	snapshot?: ExecutionSnapshot;
	command: string;
}

function isPersistedKind(kind: PendingKind): kind is "command" | "script" | "mount" {
	return kind === "command" || kind === "script" || kind === "mount";
}

export function isRecoverableApproval(pending: PendingCommand): boolean {
	return isPersistedKind(pending.kind) && !pending.test && !pending.authorizationOnly;
}

function sameApprovedCommand(approved: string, command: string): boolean {
	if (approved === command) return true;
	const shellSyntax = /['"`$()<>|;&\\\n\r]/;
	return !shellSyntax.test(approved) && !shellSyntax.test(command) && commandScopeMatches(approved, command);
}

function isPendingRisk(value: unknown): PendingCommand["risk"] {
	if (!value || typeof value !== "object") return undefined;
	const r = value as { risk?: unknown; reversible?: unknown };
	if ((r.risk === "low" || r.risk === "medium" || r.risk === "high") && typeof r.reversible === "boolean") {
		return { risk: r.risk, reversible: r.reversible };
	}
	return undefined;
}

/**
 * 审批持久化与作用域记忆存储：
 * - approval.always（config.json 运行段）
 * - sessionOk（带工作区绑定，避免编码会话跨工作区误放行）
 * - approvals-pending.json（重启恢复）
 * - history / settledIds 有界 LRU 历史
 */
export class ApprovalStore {
	private readonly stateDir: string;
	private readonly now: () => number;
	private readonly maxAlways: number;
	private readonly sessionTtlMs: number;
	private readonly history = new Map<string, OutcomeRecord>();
	private readonly sessionOk = new Map<string, Map<string, SessionGrant>>();
	private readonly settledIds = new Map<string, { kind: ApprovalOutcomeEvent["kind"]; at: number }>();
	private recoveredClaims: NonNullable<PendingStoreDoc["claimed"]> = [];
	private executionHistory: NonNullable<PendingStoreDoc["settled"]> = [];

	constructor(opts: { stateDir: string; now: () => number; maxAlways?: number; sessionTtlMs?: number }) {
		this.stateDir = opts.stateDir;
		this.now = opts.now;
		this.maxAlways = opts.maxAlways ?? DEFAULT_MAX_ALWAYS;
		this.sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
	}

	private pendingStorePath(): string {
		return path.join(this.stateDir, "approvals-pending.json");
	}

	/** 每次现读永久放行配置，CLI 撤销后立即生效。 */
	loadAlways(): string[] {
		const doc = readRuntimeSection<{ always?: unknown }>(this.stateDir, "approval", {});
		const commands = Array.isArray(doc.always) ? doc.always.filter((c): c is string => typeof c === "string") : [];
		return commands.slice(0, this.maxAlways);
	}

	addAlways(command: string): void {
		updateApprovalConfig(this.stateDir, (section) => {
			const commands = Array.isArray(section.always) ? section.always.filter((value): value is string => typeof value === "string") : [];
			section.always = [...commands.filter((entry) => entry !== command), command].slice(-this.maxAlways);
		});
	}

	clearAlways(): number {
		return updateApprovalConfig(this.stateDir, (section) => {
			const count = Array.isArray(section.always) ? section.always.length : 0;
			section.always = [];
			return count;
		});
	}

	grantSession(chatKey: string, command: string, kind: PendingKind, snapshot?: ExecutionSnapshot): void {
		const map = this.sessionOk.get(chatKey) ?? new Map<string, SessionGrant>();
		const key = JSON.stringify([kind, snapshot?.workspaceRoot, snapshot?.cwd, snapshot?.backend, snapshot?.backendTarget, snapshot?.timeoutMs, command]);
		map.set(key, { expires: this.now() + this.sessionTtlMs, kind, snapshot, command });
		this.sessionOk.set(chatKey, map);
	}

	/** 作用域匹配（R4）：命令走规范化匹配，脚本精确匹配；编码命令按 workspaceRoot 隔离。 */
	scopeGranted(chatKey: string, kind: PendingKind, normalized: string, snapshot?: ExecutionSnapshot): boolean {
		if (kind === "task" || kind === "repair" || kind === "plan" || kind === "managed") return false;
		const always = this.loadAlways();
		if (always.includes(normalized)) return true;
		if (kind === "command" && always.some((entry) => !entry.includes("\n") && sameApprovedCommand(entry, normalized))) return true;
		for (const grant of this.sessionOk.get(chatKey)?.values() ?? []) {
			if (grant.expires <= this.now() || grant.kind !== kind) continue;
			if (!sameExecutionSnapshot(grant.snapshot, snapshot)) continue;
			if (kind === "script" ? grant.command === normalized : sameApprovedCommand(grant.command, normalized)) return true;
		}
		return false;
	}

	sweepSession(): void {
		for (const [chatKey, map] of this.sessionOk) {
			for (const [key, grant] of map) {
				if (grant.expires <= this.now()) map.delete(key);
			}
			if (!map.size) this.sessionOk.delete(chatKey);
		}
	}

	recordHistory(chatKey: string, kind: ApprovalOutcomeEvent["kind"], command: string): void {
		this.history.delete(chatKey);
		this.history.set(chatKey, { kind, command, at: this.now() });
		while (this.history.size > MAX_HISTORY) this.history.delete(this.history.keys().next().value!);
	}

	getHistory(chatKey: string): OutcomeRecord | undefined {
		return this.history.get(chatKey);
	}

	rememberSettledId(chatKey: string, approvalId: string | undefined, kind: ApprovalOutcomeEvent["kind"]): void {
		if (!approvalId) return;
		this.settledIds.set(`${chatKey}:${approvalId.toLowerCase()}`, { kind, at: this.now() });
		while (this.settledIds.size > MAX_SETTLED_IDS) {
			this.settledIds.delete(this.settledIds.keys().next().value!);
		}
	}

	settledIdReply(chatKey: string, id: string): string {
		const record = this.settledIds.get(`${chatKey}:${id}`);
		if (record) {
			const reason = ({
				executed: "已被批准并执行完成",
				approved_only: "已获批准，实际执行仍待发起",
				approved_failed: "已获批准，执行未成功结算",
				unknown: "已获批准，重启后执行结果待核对",
				denied: "已被你取消（/deny），未执行",
				expired: "已超时自动取消，未执行",
				superseded: "已被更新的审批请求替换，未执行",
			} as const)[record.kind];
			return `${ICON.warn} 该审批 ID（${id.slice(0, 8)}…）${reason}（${relativeTime(this.now() - record.at)}）。`;
		}
		return `${ICON.warn} 该审批 ID 无效或已不在保留范围内；请按当前审批卡上的 ID 操作（或让 bot 重新发起请求）。`;
	}

	recordExecution(pending: PendingCommand, event: NonNullable<PendingStoreDoc["settled"]>[number]["kind"], execution: { exitCode?: number | null; terminal?: ApprovalOutcomeEvent["terminal"] }): void {
		const { chatKey, seq, approvalId } = pending;
		this.executionHistory.push({ chatKey, seq, approvalId, kind: event, ...execution });
		if (this.executionHistory.length > MAX_SETTLED_IDS) this.executionHistory.shift();
	}

	persistPendings(seqCounters: Map<string, number>, pending: Map<string, Map<number, PendingCommand>>, claimed: ReadonlySet<PendingCommand>): boolean {
		const doc: PendingStoreDoc = {
			version: 1, savedAt: this.now(), counters: {}, pendings: [],
			claimed: [...this.recoveredClaims, ...[...claimed].map(({ chatKey, seq, approvalId }) => ({ chatKey, seq, approvalId }))],
			settled: this.executionHistory,
		};
		for (const [chatKey, seq] of seqCounters) doc.counters[chatKey] = seq;
		for (const list of pending.values()) {
			for (const p of list.values()) {
				if (doc.pendings.length >= MAX_PERSISTED) break;
				const recoverable = isRecoverableApproval(p);
				doc.pendings.push({
					chatKey: p.chatKey, seq: p.seq, command: recoverable ? p.command : p.command.slice(0, 160), kind: p.kind,
					recoverable, approvalId: p.approvalId, mode: p.mode, mountWorkspaceRoot: p.mountWorkspaceRoot, expires: p.expires, createdAt: p.createdAt, ttlMs: p.ttlMs,
					goal: p.goal, extensions: p.extensions, reminded: p.reminded, pushedAt: p.pushedAt,
					risk: p.risk, impact: p.impact, snapshot: p.snapshot,
				});
			}
		}
		const result = writeJsonDurable(this.pendingStorePath(), doc);
		if (result.kind === "committed") return true;
		log.warn("[approval] pending persist failed:", result.reason);
		return false;
	}

	restorePendings(
		seqCounters: Map<string, number>,
		insertPending: (p: PendingCommand) => void,
	): { restored: { chatKey: string; seq: number; command: string; snapshot?: ExecutionSnapshot }[]; voided: { chatKey: string; command: string; kind: string }[]; unknown: { chatKey: string; seq: number }[] } {
		const restored: { chatKey: string; seq: number; command: string; snapshot?: ExecutionSnapshot }[] = [];
		const voided: { chatKey: string; command: string; kind: string }[] = [];
		const unknown: { chatKey: string; seq: number }[] = [];
		let doc: PendingStoreDoc | undefined;
		try {
			if (fs.existsSync(this.pendingStorePath())) {
				const raw = readConfigObjectSafe(this.pendingStorePath()) as unknown as PendingStoreDoc;
				if (raw?.version === 1 && Array.isArray(raw.pendings)) doc = raw;
			}
		} catch (err) {
			log.warn("[approval] pending restore failed:", (err as Error).message);
		}
		if (doc) {
			for (const [chatKey, seq] of Object.entries(doc.counters ?? {})) seqCounters.set(chatKey, seq);
			this.executionHistory = (Array.isArray(doc.settled) ? doc.settled : []).slice(-MAX_SETTLED_IDS).filter((item) =>
				item && typeof item.chatKey === "string" && Number.isSafeInteger(item.seq)
				&& (item.kind === "executed" || item.kind === "approved_only" || item.kind === "approved_failed"));
			for (const item of this.executionHistory) {
				this.recordHistory(item.chatKey, item.kind, `#${item.seq}`);
				if (typeof item.approvalId === "string") this.rememberSettledId(item.chatKey, item.approvalId, item.kind);
			}
			const claimed = new Set<string>();
			for (const item of Array.isArray(doc.claimed) ? doc.claimed : []) {
				if (!item || typeof item.chatKey !== "string" || !Number.isSafeInteger(item.seq)) continue;
				claimed.add(JSON.stringify([item.chatKey, item.seq]));
				this.recoveredClaims.push({
					chatKey: item.chatKey, seq: item.seq,
					approvalId: typeof item.approvalId === "string" ? item.approvalId : undefined,
				});
				if (this.recoveredClaims.length > MAX_SETTLED_IDS) this.recoveredClaims.shift();
				unknown.push({ chatKey: item.chatKey, seq: item.seq });
				this.recordHistory(item.chatKey, "unknown", `#${item.seq}`);
				if (typeof item.approvalId === "string") this.rememberSettledId(item.chatKey, item.approvalId, "unknown");
			}
			for (const p of doc.pendings.slice(0, MAX_PERSISTED)) {
				if (!p || typeof p.chatKey !== "string" || typeof p.command !== "string"
					|| !Number.isSafeInteger(p.seq) || !Number.isFinite(p.expires) || p.expires <= this.now()) continue;
				if (claimed.has(JSON.stringify([p.chatKey, p.seq]))) continue;
				if (!isPersistedKind(p.kind) || p.recoverable === false || p.kind === "command" && p.recoverable !== true) {
					voided.push({ chatKey: p.chatKey, kind: p.kind, command: p.command });
					continue;
				}
				const pending: PendingCommand = {
					chatKey: p.chatKey, seq: p.seq, command: p.command, kind: p.kind,
					mode: p.mode, mountWorkspaceRoot: p.mountWorkspaceRoot, expires: p.expires, createdAt: p.createdAt, ttlMs: p.ttlMs,
					goal: p.goal, extensions: p.extensions, reminded: p.reminded, pushedAt: p.pushedAt,
					risk: isPendingRisk(p.risk), impact: p.impact, snapshot: p.snapshot, approvalId: p.approvalId,
				};
				insertPending(pending);
				restored.push({ chatKey: p.chatKey, seq: p.seq, command: p.command, ...(p.snapshot && { snapshot: p.snapshot }) });
			}
		}
		return { restored, voided, unknown };
	}

	clearHistory(): void {
		this.history.clear();
		this.settledIds.clear();
		this.recoveredClaims = [];
		this.executionHistory = [];
	}
}
