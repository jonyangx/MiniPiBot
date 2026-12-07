import fs from "node:fs";
import path from "node:path";
import { readConfigObjectSafe, writeJsonAtomic } from "../config/config-files.ts";
import { readRuntimeSection, updateRuntimeSection } from "../config/runtime-config.ts";
import { commandScopeMatches } from "../../tools/bash.ts";
import type { ExecutionSnapshot } from "../../tools/coding-backend.ts";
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
	kind: "command" | "script" | "mount";
	mode?: "ro" | "rw";
	expires: number;
	createdAt: number;
	ttlMs?: number;
	goal?: string;
	extensions: number;
	reminded?: boolean;
	risk?: PendingCommand["risk"];
	impact?: string;
	snapshot?: ExecutionSnapshot;
}

interface PendingStoreDoc {
	version: 1;
	savedAt: number;
	counters: Record<string, number>;
	pendings: PersistedPending[];
}

interface SessionGrant {
	expires: number;
	kind: PendingKind;
	workspaceRoot: string;
}

function isPersistedKind(kind: PendingKind): kind is "command" | "script" | "mount" {
	return kind === "command" || kind === "script" || kind === "mount";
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
	private always: string[] | undefined;

	constructor(opts: { stateDir: string; now: () => number; maxAlways?: number; sessionTtlMs?: number }) {
		this.stateDir = opts.stateDir;
		this.now = opts.now;
		this.maxAlways = opts.maxAlways ?? DEFAULT_MAX_ALWAYS;
		this.sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
	}

	private pendingStorePath(): string {
		return path.join(this.stateDir, "approvals-pending.json");
	}

	/** 永久放行存 config.json approval.always（首次加载即按 maxAlways 截断并返回同一数组）。 */
	loadAlways(): string[] {
		if (this.always) return this.always;
		const doc = readRuntimeSection<{ always?: unknown }>(this.stateDir, "approval", {});
		const commands = Array.isArray(doc.always) ? doc.always.filter((c): c is string => typeof c === "string") : [];
		this.always = commands.slice(0, this.maxAlways);
		return this.always;
	}

	saveAlways(): void {
		updateRuntimeSection(this.stateDir, "approval", (current) => {
			const base = (current && typeof current === "object" && !Array.isArray(current)
				? { ...(current as Record<string, unknown>) } : {});
			base.always = this.always ?? [];
			return base;
		});
	}

	addAlways(command: string): void {
		const list = this.loadAlways();
		if (list.includes(command)) return;
		list.push(command);
		while (list.length > this.maxAlways) list.shift();
		this.saveAlways();
	}

	clearAlways(): number {
		const count = this.loadAlways().length;
		this.always = [];
		this.saveAlways();
		return count;
	}

	grantSession(chatKey: string, command: string, kind: PendingKind, workspaceRoot = ""): void {
		const map = this.sessionOk.get(chatKey) ?? new Map<string, SessionGrant>();
		map.set(`${workspaceRoot}\0${command}`, { expires: this.now() + this.sessionTtlMs, kind, workspaceRoot });
		this.sessionOk.set(chatKey, map);
	}

	/** 作用域匹配（R4）：命令走规范化匹配，脚本精确匹配；编码命令按 workspaceRoot 隔离。 */
	scopeGranted(chatKey: string, kind: PendingKind, normalized: string, workspaceRoot = ""): boolean {
		if (kind === "task" || kind === "plan" || kind === "managed") return false;
		const always = this.loadAlways();
		if (always.includes(normalized)) return true;
		if (kind === "command" && always.some((entry) => !entry.includes("\n") && commandScopeMatches(entry, normalized))) return true;
		for (const [key, grant] of this.sessionOk.get(chatKey) ?? []) {
			if (grant.expires <= this.now() || grant.kind !== kind) continue;
			if (grant.workspaceRoot !== workspaceRoot) continue;
			const entry = key.slice(grant.workspaceRoot.length + 1);
			if (kind === "script" ? entry === normalized : commandScopeMatches(entry, normalized)) return true;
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
				denied: "已被你取消（/deny），未执行",
				expired: "已超时自动取消，未执行",
				superseded: "已被更新的审批请求替换，未执行",
			} as const)[record.kind];
			return `${ICON.warn} 该审批 ID（${id.slice(0, 8)}…）${reason}（${relativeTime(this.now() - record.at)}）。`;
		}
		return `${ICON.warn} 该审批 ID 无效或已不在保留范围内；请按当前审批卡上的 ID 操作（或让 bot 重新发起请求）。`;
	}

	persistPendings(seqCounters: Map<string, number>, pending: Map<string, Map<number, PendingCommand>>): void {
		const doc: PendingStoreDoc = { version: 1, savedAt: this.now(), counters: {}, pendings: [] };
		for (const [chatKey, seq] of seqCounters) doc.counters[chatKey] = seq;
		for (const list of pending.values()) {
			for (const p of list.values()) {
				if (!isPersistedKind(p.kind) || p.waiter) continue;
				if (doc.pendings.length >= MAX_PERSISTED) break;
				doc.pendings.push({
					chatKey: p.chatKey, seq: p.seq, command: p.command, kind: p.kind,
					mode: p.mode, expires: p.expires, createdAt: p.createdAt, ttlMs: p.ttlMs,
					goal: p.goal, extensions: p.extensions, reminded: p.reminded,
					risk: p.risk, impact: p.impact, snapshot: p.snapshot,
				});
			}
		}
		try {
			writeJsonAtomic(this.pendingStorePath(), doc);
		} catch (err) {
			log.warn("[approval] pending persist failed:", (err as Error).message);
		}
	}

	restorePendings(
		seqCounters: Map<string, number>,
		insertPending: (p: PendingCommand) => void,
	): { restored: { chatKey: string; seq: number; command: string }[]; voided: { chatKey: string; command: string; kind: string }[] } {
		const restored: { chatKey: string; seq: number; command: string }[] = [];
		const voided: { chatKey: string; command: string; kind: string }[] = [];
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
			for (const p of doc.pendings.slice(0, MAX_PERSISTED)) {
				if (!isPersistedKind(p.kind)) continue;
				if (p.expires <= this.now()) continue;
				const pending: PendingCommand = {
					chatKey: p.chatKey, seq: p.seq, command: p.command, kind: p.kind,
					mode: p.mode, expires: p.expires, createdAt: p.createdAt, ttlMs: p.ttlMs,
					goal: p.goal, extensions: p.extensions, reminded: p.reminded,
					risk: isPendingRisk(p.risk), impact: p.impact, snapshot: p.snapshot,
				};
				insertPending(pending);
				restored.push({ chatKey: p.chatKey, seq: p.seq, command: p.command });
			}
		}
		return { restored, voided };
	}

	clear(): void {
		this.history.clear();
		this.settledIds.clear();
		try { fs.rmSync(this.pendingStorePath(), { force: true }); } catch { /* 忽略 */ }
	}
}
