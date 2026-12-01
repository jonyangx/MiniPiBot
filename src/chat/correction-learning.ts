import { backupFileRotating } from "../infra/backup.ts";
import fs from "node:fs";
import path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createOneShotAsk, type BotModel } from "../agent/session.ts";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { logEvolution } from "./evolution.ts";
import { ICON } from "./ui.ts";
import { log } from "../infra/logger.ts";

const MAX_RULE_CHARS = 200;
const MAX_RULES_PER_CHAT = 64;
const MAX_RECENT_TURNS = 8;
/** 注入上限：纠错规则应精炼（每条一行）。 */
const MAX_PROMPT_CHARS = 4 * 1024;

export interface CorrectionLearningOptions {
	config: AppConfig;
	/** 一次性 LLM 调用（真实现 reflectionAsk 同款；测试注入 fake）。 */
	ask: (prompt: string) => Promise<string>;
	/** 学习成功后的告知回调（透明性：每次进化必须可见）。 */
	notify: (chatKey: string, text: string) => Promise<void>;
	now?: () => number;
}

/** 最近对话（user + assistant 交替，文本化，最近的在前）。 */
function recentDialogue(messages: AgentSession["messages"]): string[] {
	const turns: string[] = [];
	for (let i = messages.length - 1; i >= 0 && turns.length < MAX_RECENT_TURNS; i--) {
		const message = messages[i];
		if (message?.role !== "user" && message?.role !== "assistant") continue;
		const content = message.content;
		const text = (typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")).trim();
		if (text) turns.push(`${message.role === "user" ? "用户" : "我"}：${text.slice(0, MAX_RULE_CHARS * 2)}`);
	}
	return turns.reverse();
}

function rulesFile(config: AppConfig, chatKey: string): string {
	return path.join(config.stateDir, "corrections", `${sanitizeId(chatKey)}.md`);
}

function readRules(config: AppConfig, chatKey: string): string[] {
	try {
		return fs.readFileSync(rulesFile(config, chatKey), "utf8").split("\n").map((l) => l.replace(/^[-*] /, "").trim()).filter(Boolean);
	} catch { return []; }
}

function writeRules(config: AppConfig, chatKey: string, rules: string[]): void {
	const file = rulesFile(config, chatKey);
	// 2026-12 记忆备份：agent 修改 corrections 前先轮换备份（最多 5 份，直接操作原文件）。
	backupFileRotating(file);
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	fs.writeFileSync(file, rules.map((r) => `- ${r}`).join("\n") + "\n", { mode: 0o600 });
}

/** 规则归一化（去空白/标点、小写）用于去重比对。 */
function normalizeRule(rule: string): string {
	return rule.replaceAll(/[\s，。！？、,.!?;；:："'"（）()]/g, "").toLowerCase();
}

/**
 * 纠错学习（自我进化核心闭环，2026-12）：
 * - 自动：每 N 轮对话（MINIPIBOT_CORRECTION_TURNS，默认 5）用一次性 LLM 从最近对话提取
 *   「用户对 bot 行为的纠正/偏好」→ 规则一行一条 → `<stateDir>/corrections/<chatKey>.md`；
 * - 显式：/correct <规则>（用户直接教）；
 * - 注入：该会话后续所有会话的系统提示（correctionsPrompt，TTL 重建恢复——持久进化）；
 * - 透明：每次学习 notify 用户 + 进化账本（evolution.jsonl）留痕，/correct forget 可回滚；
 * - 边界：单聊 only（与 memory 同 scope，群聊不学习不注入——防伪造纠正）；规则只是提示层，
 *   不可触碰工具/审批/配置（进化宪法：改「怎么说」不改「能做什么危险事」）。
 */
export class CorrectionLearning {
	private readonly counters = new Map<string, number>();
	private readonly learning = new Set<string>();

	private readonly opts: CorrectionLearningOptions;
	constructor(opts: CorrectionLearningOptions) { this.opts = opts; }

	enabled(): boolean { return this.opts.config.correctionLearning; }

	/** 订阅会话轮次：agent_settled 计数，每 cadence 轮提取一次。返回退订函数。 */
	attach(session: Pick<AgentSession, "subscribe" | "messages">, chatKey: string): () => void {
		if (!this.enabled() || !chatKey.includes(":u:")) return () => {};
		return session.subscribe((event) => {
			if (event.type !== "agent_settled" || event.aborted) return;
			const turns = (this.counters.get(chatKey) ?? 0) + 1;
			this.counters.set(chatKey, turns);
			if (turns % this.opts.config.correctionTurns !== 0) return;
			void this.extract(chatKey, recentDialogue(session.messages)).catch((err: unknown) =>
				log.warn("[correction] 提取失败:", (err as Error).message));
		});
	}

	/** 从对话自动提取纠正（LLM 判定；无纠正返回空）。 */
	async extract(chatKey: string, dialogue: string[]): Promise<string[]> {
		if (!this.enabled() || this.learning.has(chatKey) || dialogue.length < 2) return [];
		this.learning.add(chatKey);
		try {
			const raw = await this.opts.ask([
				"你是行为纠正提取器。分析最近对话，提取「用户对 bot 行为的明确纠正或偏好指令」——用户表达『应该/不要/以后/不对/我说的是/记住』类期望的规则。",
				"每条规则一句话、可直接执行、写成 bot 的行为准则；只提取对 bot 行为的期望，用户的提问内容不是规则。",
				"严格只输出 JSON：{\"rules\":[\"...\"]}；没有纠正输出 {\"rules\":[]}。",
				`当前时间：${new Date().toLocaleString("sv-SE")}`,
				"对话：",
				...dialogue.map((line) => `> ${line}`),
			].join("\n"));
			const start = raw.indexOf("{");
			const end = raw.lastIndexOf("}");
			if (start < 0 || end <= start) return [];
			const doc = JSON.parse(raw.slice(start, end + 1)) as { rules?: unknown };
			const rules = Array.isArray(doc.rules)
				? doc.rules.filter((r): r is string => typeof r === "string" && r.trim().length > 2 && r.length <= MAX_RULE_CHARS)
				: [];
			for (const rule of rules) await this.learn(chatKey, rule, true);
			return rules;
		} finally { this.learning.delete(chatKey); }
	}

	/** 学一条规则（去重；evolution 留痕；notify 可关——显式 /correct 时调用方直接回显）。 */
	async learn(chatKey: string, rule: string, notifyUser = true): Promise<string> {
		const text = rule.trim().slice(0, MAX_RULE_CHARS);
		if (!text) return `${ICON.warn} 规则为空。`;
		if (!chatKey.includes(":u:")) return `${ICON.deny} 纠错学习仅在单聊生效（规则按会话隔离）。`;
		const rules = readRules(this.opts.config, chatKey);
		const normalized = normalizeRule(text);
		if (rules.some((r) => normalizeRule(r) === normalized)) return `${ICON.info} 这条我已经记住了：${text}`;
		const kept = rules.length >= MAX_RULES_PER_CHAT ? rules.slice(1) : rules;  // 满则淘汰最旧
		writeRules(this.opts.config, chatKey, [...kept, text]);
		const id = logEvolution(this.opts.config, "correction", text, chatKey);
		if (notifyUser) {
			await this.opts.notify(chatKey, `${ICON.ok} 我记住了（${id}）：${text}\n之后所有新会话生效；/correct forget 可撤销。`).catch(() => {});
		}
		return `${ICON.ok} 已记住（${id}）：${text}`;
	}

	/** /correct 列表（带序号）。 */
	list(chatKey: string): string {
		const rules = readRules(this.opts.config, chatKey);
		if (!rules.length) return `${ICON.info} 还没有学到纠正规则。用法：/correct <规则>，或直接说「以后……」我会自动学习。`;
		return [`${ICON.info} 已学到的纠正（${rules.length} 条，新会话生效）：`, ...rules.map((r, i) => `${i + 1}. ${r}`), "撤销：/correct forget <序号>"].join("\n");
	}

	/** /correct forget <序号>（1 起）。 */
	forget(chatKey: string, index: number): string {
		const rules = readRules(this.opts.config, chatKey);
		if (index < 1 || index > rules.length) return `${ICON.warn} 序号超出范围（1..${rules.length}）。`;
		const removed = rules.splice(index - 1, 1)[0]!;
		writeRules(this.opts.config, chatKey, rules);
		logEvolution(this.opts.config, "correction-forgotten", removed, chatKey);
		return `${ICON.ok} 已忘记：${removed}`;
	}
}

/** 该会话的纠错规则注入段（无规则/群聊返回空）。 */
export function correctionsPrompt(config: AppConfig, chatKey: string): string {
	if (!chatKey.includes(":u:")) return "";
	const rules = readRules(config, chatKey);
	if (!rules.length) return "";
	return `用户纠正过的行为准则（必须遵守）：\n${rules.map((r) => `- ${r}`).join("\n")}`.slice(0, MAX_PROMPT_CHARS);
}

/** 真实现的 ask（供 serve/终端 wiring，测试直接注入 fake）。 */
export function correctionAsk(
	config: AppConfig,
	runtime: { modelRuntime: import("@earendil-works/pi-coding-agent").ModelRuntime; model: BotModel },
): (prompt: string) => Promise<string> {
	const ask = createOneShotAsk(config, runtime);
	return (prompt) => ask(["你是行为纠正提取器。只输出要求的 JSON，不要任何其他文本。", prompt].join("\n"));
}
