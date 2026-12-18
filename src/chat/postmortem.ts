import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { claimDailyRun } from "../config/config-files.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

const MAX_QUEUE = 100;
const MAX_SAMPLE_CHARS = 200;

export interface FailureSample {
	at: string;
	chatKey: string;
	request: string;
	reason: "timeout" | "empty" | "error";
}

export interface PostmortemOptions {
	config: AppConfig;
	ask: (prompt: string) => Promise<string>;
	notify: (chatKey: string, text: string) => Promise<void>;
	now?: () => number;
}

function queuePath(config: AppConfig): string { return path.join(config.stateDir, "failure-queue.jsonl"); }
function statePath(config: AppConfig): string { return path.join(config.stateDir, "postmortem-state.json"); }

function readSamples(config: AppConfig): FailureSample[] {
	try { return fs.readFileSync(queuePath(config), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as FailureSample).filter((s) => s && s.chatKey && s.request); }
	catch { return []; }
}

/**
 * 失败复盘（P1，2026-12）：与 skill 反思互补——反思抓「重复做的事」，复盘抓「做错的事」。
 * - 采集：超时/空回复/异常轮（router prompt 回传点记录，request 截断脱敏）；
 * - 复盘：每日低峰（MINIPIBOT_POSTMORTEM_HOUR，默认 4）对失败 ≥2 次的会话批量反思，
 *   提取至多 2 条可执行改进规则 → 推送给用户 → 用户 /correct <规则> 采纳（不自动学习——
 *   进化宪法：进化必须经用户明示同意）；
 * - 约束：样本队列有界（100 条）、每天一次、单 chat 一次 LLM 调用。
 */
export function recordFailure(config: AppConfig, chatKey: string, request: string, reason: FailureSample["reason"]): void {
	try {
		const file = queuePath(config);
		fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		const samples = readSamples(config);
		samples.push({ at: new Date().toISOString(), chatKey, request: request.trim().slice(0, MAX_SAMPLE_CHARS), reason });
		while (samples.length > MAX_QUEUE) samples.shift();
		fs.writeFileSync(file, samples.map((s) => JSON.stringify(s)).join("\n") + "\n", { mode: 0o600 });
	} catch (err) { log.warn("[postmortem] 失败样本记录失败:", (err as Error).message); }
}

export class Postmortem {
	private running = false;
	private readonly opts: PostmortemOptions;
	constructor(opts: PostmortemOptions) { this.opts = opts; }

	private now(): number { return this.opts.now?.() ?? Date.now(); }

	private lastRunDay(): string {
		try { return (JSON.parse(fs.readFileSync(statePath(this.opts.config), "utf8")) as { day?: string }).day ?? ""; }
		catch { return ""; }
	}

	private markRunDay(day: string): void {
		try {
			fs.mkdirSync(path.dirname(statePath(this.opts.config)), { recursive: true, mode: 0o700 });
			fs.writeFileSync(statePath(this.opts.config), JSON.stringify({ day }), { mode: 0o600 });
		} catch { /* 标记失败最多导致重复复盘一次，无害 */ }
	}

	/** 60s sweeper 调用：到点（每天一次）且队列非空才工作。返回是否执行了复盘。 */
	async maybeRun(): Promise<boolean> {
		if (this.running) return false;
		const now = new Date(this.now());
		const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		if (this.lastRunDay() === day) return false;
		if (now.getHours() < this.opts.config.postmortemHour) return false;
		const samples = readSamples(this.opts.config);
		if (!samples.length) return false;
		// 跨进程每日认领（wx 独占 token）：serve 与 minipibot chat 的 sweeper 可能共用同一
		// stateDir 并存，防止同日双跑重复复盘推送；认领写不了（权限等）退回状态文件语义。
		try {
			if (!claimDailyRun(this.opts.config.stateDir, "postmortem-run", day)) {
				this.markRunDay(day);
				return false;
			}
		} catch { /* 标记失败最多导致重复复盘一次，无害 */ }
		this.running = true;
		try {
			// 按会话分组：失败 ≥2 的才复盘（单次失败多为偶发噪声）
			const byChat = new Map<string, FailureSample[]>();
			for (const sample of samples) {
				const list = byChat.get(sample.chatKey) ?? [];
				list.push(sample);
				byChat.set(sample.chatKey, list);
			}
			let reported = false;
			for (const [chatKey, list] of byChat) {
				if (list.length < 2) continue;
				const rules = await this.reflect(list);
				if (rules.length) {
					await this.opts.notify(chatKey, [
						`${ICON.warn} 复盘：这个会话最近有 ${list.length} 次失败（超时/无回复），我提取了改进建议：`,
						...rules.map((r, i) => `${i + 1}. ${r}`),
						"",
						`回复 /correct <规则原文> 可让我永久记住；忽略则仅本次参考。`,
					].join("\n")).catch(() => {});
					reported = true;
				}
			}
			this.markRunDay(day);
			// 复盘过的样本清空（未达阈值的保留？统一清空避免堆积——阈值外的本来就少且旧）
			try { fs.rmSync(queuePath(this.opts.config), { force: true }); } catch { /* 忽略 */ }
			return reported;
		} finally { this.running = false; }
	}

	/** 一次性 LLM 复盘：从失败样本提取至多 2 条改进规则（不改代码，只改行为/流程）。 */
	private async reflect(samples: FailureSample[]): Promise<string[]> {
		try {
			const raw = await this.opts.ask([
				"你是失败复盘分析器。以下是同一个会话里 bot 的失败案例（超时/无回复/异常）。分析共因，提出至多 2 条可执行的自我改进规则。",
				"规则针对 bot 的行为/流程（如『遇到 X 先 Y』『缩短回答』），不是修改代码的建议；每条一句话。",
				"严格只输出 JSON：{\"rules\":[\"...\"]}；无有效改进输出 {\"rules\":[]}。",
				"失败样本：",
				...samples.slice(-10).map((s) => `> [${s.reason}] ${s.at.slice(0, 16)} 请求：「${s.request}」`),
			].join("\n"));
			const start = raw.indexOf("{");
			const end = raw.lastIndexOf("}");
			if (start < 0 || end <= start) return [];
			const doc = JSON.parse(raw.slice(start, end + 1)) as { rules?: unknown };
			return Array.isArray(doc.rules)
				? doc.rules.filter((r): r is string => typeof r === "string" && r.trim().length > 2 && r.length <= 200).slice(0, 2)
				: [];
		} catch (err) {
			log.warn("[postmortem] 反思失败:", (err as Error).message);
			return [];
		}
	}
}
