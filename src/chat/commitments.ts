import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { writeJsonAtomic } from "../config/config-files.ts";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

const MAX_PENDING = 64;
const MAX_TEXT_CHARS = 200;

export interface Commitment {
	id: string;
	chatKey: string;
	text: string;
	dueAt: string; // ISO
	createdAt: string;
	status: "pending" | "done" | "missed";
}

export interface CommitmentTrackerOptions {
	config: AppConfig;
	ask: (prompt: string) => Promise<string>;
	notify: (chatKey: string, text: string) => Promise<void>;
	now?: () => number;
}

function storePath(config: AppConfig): string {
	return path.join(config.stateDir, "commitments.json");
}

function readAll(config: AppConfig): Commitment[] {
	try { return (JSON.parse(fs.readFileSync(storePath(config), "utf8")) as Commitment[]).filter((c) => c && c.id && c.text); }
	catch { return []; }
}

function saveAll(config: AppConfig, items: Commitment[]): void {
	fs.mkdirSync(path.dirname(storePath(config)), { recursive: true, mode: 0o700 });
	writeJsonAtomic(storePath(config), items);
}

/**
 * 承诺跟踪（P1 主动性核心，2026-12）：对话里的「托付 + 时间」（"明天提醒我 X"）→
 * 每轮 agent_settled 后用一次性 LLM 从最近一次问答提取（短上下文、haiku 便宜）→
 * commitments.json（pending）→ serve 的 60s sweeper 到期主动推送 → done；
 * 过期超 24h 标记 missed（不轰炸旧承诺）。
 * 边界：单聊 only（群聊承诺语义混乱且推送打扰面大）；用户 /commitments 可查/撤销。
 */
export class CommitmentTracker {
	private readonly extracting = new Set<string>();

	private readonly opts: CommitmentTrackerOptions;
	constructor(opts: CommitmentTrackerOptions) { this.opts = opts; }

	private now(): number { return this.opts.now?.() ?? Date.now(); }

	enabled(): boolean { return this.opts.config.commitmentTracking; }

	/** 订阅会话：agent_settled 后从最近一问一答提取托付（单聊 only）。返回退订函数。 */
	attach(session: Pick<AgentSession, "subscribe" | "messages">, chatKey: string): () => void {
		if (!this.enabled() || !chatKey.includes(":u:")) return () => {};
		return session.subscribe((event) => {
			if (event.type !== "agent_settled" || event.aborted) return;
			const lastUser = CommitmentTracker.lastUserText(session.messages);
			const lastAssistant = CommitmentTracker.lastAssistantText(session.messages);
			this.observe(chatKey, lastUser, lastAssistant);
		});
	}

	/** 每轮订阅：提取最近一问一答中的新承诺（失败静默——不影响对话主流程）。 */
	observe(chatKey: string, lastUser: string, lastAssistant: string): void {
		if (!this.enabled() || !chatKey.includes(":u:") || !lastUser.trim() || this.extracting.has(chatKey)) return;
		this.extracting.add(chatKey);
		void this.extract(chatKey, lastUser, lastAssistant)
			.finally(() => this.extracting.delete(chatKey))
			.catch((err: unknown) => log.warn("[commitment] 提取失败:", (err as Error).message));
	}

	private async extract(chatKey: string, lastUser: string, lastAssistant: string): Promise<void> {
		const raw = await this.opts.ask([
			"提取用户「托付给 bot 的、带时间点的待办」：提醒、到期检查、之后汇报类（如『明天早上提醒我』『周五看看 X』『今晚跑完告诉我』）。",
			"只提取用户明确托付给 bot 的事项，不包括 bot 主动建议或普通问答。相对时间换算为绝对时间。",
			`当前时间：${new Date(this.now()).toISOString()}`,
			"严格只输出 JSON：{\"commitments\":[{\"text\":\"...\",\"dueAt\":\"ISO8601\"}]}；没有则 {\"commitments\":[]}。",
			`用户说：${lastUser.slice(0, MAX_TEXT_CHARS * 2)}`,
			`我回复：${lastAssistant.slice(0, MAX_TEXT_CHARS * 2)}`,
		].join("\n"));
		const start = raw.indexOf("{");
		const end = raw.lastIndexOf("}");
		if (start < 0 || end <= start) return;
		const doc = JSON.parse(raw.slice(start, end + 1)) as { commitments?: Array<{ text?: unknown; dueAt?: unknown }> };
		const items = Array.isArray(doc.commitments) ? doc.commitments : [];
		const added: Commitment[] = [];
		for (const item of items) {
			const text = typeof item?.text === "string" ? item.text.trim().slice(0, MAX_TEXT_CHARS) : "";
			const dueAt = typeof item?.dueAt === "string" ? new Date(item.dueAt).getTime() : NaN;
			if (!text || !Number.isFinite(dueAt) || dueAt <= this.now()) continue;
			added.push({ id: randomUUID().slice(0, 8), chatKey, text, dueAt: new Date(dueAt).toISOString(), createdAt: new Date().toISOString(), status: "pending" });
		}
		if (!added.length) return;
		const existing = readAll(this.opts.config);
		const others = existing.filter((c) => !(c.status === "pending" && c.chatKey === chatKey));
		const mine = existing.filter((c) => c.status === "pending" && c.chatKey === chatKey);
		const pending = mine.length + added.length > MAX_PENDING ? mine.slice(added.length) : mine;  // 满则淘汰最旧
		saveAll(this.opts.config, [...others, ...pending, ...added]);
		log.info("[commitment] recorded", { chatKey, count: added.length });
	}

	/** 60s sweeper 调用：到期推送（done）；过期 >24h 标 missed。返回是否触发推送（测试用）。 */
	async sweep(): Promise<boolean> {
		if (!this.enabled()) return false;
		const nowMs = this.now();
		const all = readAll(this.opts.config);
		let pushed = false;
		let changed = false;
		for (const item of all) {
			if (item.status !== "pending") continue;
			const dueMs = Date.parse(item.dueAt);
			if (Number.isFinite(dueMs) && dueMs <= nowMs) {
				if (nowMs - dueMs > 24 * 60 * 60 * 1000) { item.status = "missed"; changed = true; continue; }
				await this.opts.notify(item.chatKey, `${ICON.note} 到期提醒：${item.text}（托付于 ${item.createdAt.slice(0, 10)}）`).catch((err: unknown) =>
					log.warn("[commitment] 提醒推送失败:", (err as Error).message));
				item.status = "done";
				pushed = true;
				changed = true;
			}
		}
		if (changed) saveAll(this.opts.config, all);
		return pushed;
	}

	/** /commitments 列表（本会话的 pending + 最近完成）。 */
	list(chatKey: string): string {
		const items = readAll(this.opts.config).filter((c) => c.chatKey === chatKey);
		const pending = items.filter((c) => c.status === "pending");
		if (!pending.length) return `${ICON.info} 没有待兑现的托付。直接说「明天提醒我 X」我会记下并到期提醒。`;
		const lines = pending.map((c, i) => `${i + 1}. ${c.text}（${c.dueAt.replace("T", " ").slice(0, 16)}）`);
		return [`${ICON.info} 待兑现的托付（${pending.length} 条）：`, ...lines, "撤销：/commitments cancel <序号>"].join("\n");
	}

	/** /commitments cancel <序号>。 */
	cancel(chatKey: string, index: number): string {
		const all = readAll(this.opts.config);
		const pending = all.filter((c) => c.chatKey === chatKey && c.status === "pending");
		if (index < 1 || index > pending.length) return `${ICON.warn} 序号超出范围（1..${pending.length}）。`;
		const target = pending[index - 1]!;
		const updated = all.map((c) => c.id === target.id ? { ...c, status: "missed" as const } : c);
		saveAll(this.opts.config, updated);
		return `${ICON.ok} 已取消托付：${target.text}`;
	}

	/** 会话最近一条 assistant 文本（observe 的输入；附件/命令轮无文本则跳过）。 */
	static lastAssistantText(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role !== "assistant") continue;
			const content = message.content;
			const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((p): p is { type: string; text: string } => typeof p === "object" && p !== null && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string").map((p) => p.text).join("\n") : "";
			if (text.trim()) return text.trim();
		}
		return "";
	}

	/** 最近一条用户文本。 */
	static lastUserText(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message?.role !== "user") continue;
			const content = message.content;
			const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((p): p is { type: string; text: string } => typeof p === "object" && p !== null && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string").map((p) => p.text).join("\n") : "";
			if (text.trim()) return text.trim();
		}
		return "";
	}
}
