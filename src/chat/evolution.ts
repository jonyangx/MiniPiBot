import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";

/** 账本上限（1MB）：超出即重写保留后半（进化史按近因保留，jsonl 逐行）。 */
const MAX_LEDGER_BYTES = 1024 * 1024;

/** BRD-012 R7：self-repair-* 为自修闭环留痕（verified/自动回滚/人工回滚）。
 * BRD-030 R8：skill-staged/enabled/rolled-back/archived 关联提案、对象版本与版本切换
 * （账本记录消失 ≠ 对象已撤销——/skill rollback 是版本切换，/evolution forget 只删记录）。 */
export type EvolutionKind =
	| "correction" | "correction-forgotten" | "skill-adopted" | "skill-installed" | "skill-rejected"
	| "skill-staged" | "skill-enabled" | "skill-rolled-back" | "skill-archived"
	| "self-repair-verified" | "self-repair-rolled-back" | "self-repair-manual-rollback"
	| "approval-rule-added" | "approval-rule-revoked";

export interface EvolutionEvent {
	id: string;
	at: string;
	kind: EvolutionKind;
	summary: string;
	chatKey?: string;
}

function ledgerPath(config: Pick<AppConfig, "stateDir">): string {
	return path.join(config.stateDir, "evolution.jsonl");
}

/** 记录一次进化事件，返回事件 id（供 /evolution forget 回滚）。
 * BRD-030：按 Pick<AppConfig,"stateDir"> 结构化取参——无完整 config 的域层实例（SkillEvolution）也可记账。 */
export function logEvolution(config: Pick<AppConfig, "stateDir">, kind: EvolutionKind, summary: string, chatKey?: string): string {
	const file = ledgerPath(config);
	const event: EvolutionEvent = {
		id: createHash("sha256").update(`${Date.now()}-${randomUUID()}-${summary}`).digest("hex").slice(0, 8),
		at: new Date().toISOString(),
		kind, summary, chatKey,
	};
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
		rotateLedger(file);
	} catch (err) {
		log.warn("[evolution] 账本写入失败:", (err as Error).message);
	}
	return event.id;
}

function rotateLedger(file: string): void {
	try {
		const stat = fs.statSync(file);
		if (stat.size <= MAX_LEDGER_BYTES) return;
		const lines = fs.readFileSync(file, "utf8").trim().split("\n");
		fs.writeFileSync(file, `${lines.slice(-Math.floor(lines.length / 2)).join("\n")}\n`, { mode: 0o600 });
	} catch { /* 轮转失败不影响主流程 */ }
}

/** 最近的进化事件（默认 20 条，倒序=最新在前）。 */
export function listEvolution(config: AppConfig, limit = 20): EvolutionEvent[] {
	try {
		const lines = fs.readFileSync(ledgerPath(config), "utf8").trim().split("\n").filter(Boolean);
		const events: EvolutionEvent[] = [];
		for (const line of lines) {
			try { events.push(JSON.parse(line) as EvolutionEvent); } catch { /* 坏行跳过 */ }
		}
		return events.slice(-limit).reverse();
	} catch {
		return [];
	}
}

/** 撤销一条进化记录（账本层面；作用对象自身的遗忘由各机制处理，如 /correct forget）。 */
export function forgetEvolution(config: AppConfig, id: string): EvolutionEvent | null {
	const file = ledgerPath(config);
	try {
		const lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
		let removed: EvolutionEvent | null = null;
		const kept: string[] = [];
		for (const line of lines) {
			try {
				const event = JSON.parse(line) as EvolutionEvent;
				if (event.id === id) { removed = event; continue; }
			} catch { /* 坏行保留原样 */ }
			kept.push(line);
		}
		if (!removed) return null;
		fs.writeFileSync(file, kept.length ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
		return removed;
	} catch {
		return null;
	}
}
