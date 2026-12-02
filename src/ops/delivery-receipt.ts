import { writeJsonDurable } from "../config/durable-write.ts";
import fs from "node:fs";
import path from "node:path";

/**
 * BRD-008 C（FR-6①）：投递回执共享件（02 §4.6①）。
 *
 * 复用 A `DeliveryState` 四态词汇（pending/sending/delivered/failed/unconfirmed/not_sent/not_applicable
 * + attempt），简化为无重试的单次投递记录——消费方：媒体投递、面板到期推送、主动消息、订阅投递。
 * 目标撤权复查在 `sending` 前置——撤权 → `not_sent` + reason（BR-002）。
 */

/** A workflow-runs.ts DeliveryState 词汇（共享语义，不重复定义）。 */
export type DeliveryState = "pending" | "sending" | "delivered" | "failed" | "unconfirmed" | "not_sent" | "not_applicable";

export interface DeliveryReceiptEntry {
	id: string;
	kind: string;
	targetRef: string;
	authorizationRef: string;
	state: DeliveryState;
	attempt: number;
	createdAt: number;
	settledAt?: number;
	reason?: string;
}

/** 账本读取（有界：最近 maxEntries 条）。 */
export function readDeliveryLedger(stateDir: string, ledgerFile: string): DeliveryReceiptEntry[] {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(stateDir, ledgerFile), "utf8")) as { entries?: DeliveryReceiptEntry[] };
		return Array.isArray(raw.entries) ? raw.entries : [];
	} catch {
		return [];
	}
}

/** 账本持久化（原子写；惰性淘汰超限旧条目）。 */
function saveLedger(stateDir: string, ledgerFile: string, entries: DeliveryReceiptEntry[], maxEntries: number): void {
	fs.mkdirSync(path.join(stateDir, path.dirname(ledgerFile)), { recursive: true, mode: 0o700 });
	const trimmed = entries.length > maxEntries ? entries.slice(-maxEntries) : entries;
	writeJsonDurable(path.join(stateDir, ledgerFile), { schemaVersion: 1, entries: trimmed });
}

/** 记录投递（pending → sending 单次机会）；返回 sendKey 供结算。 */
export function recordDelivery(stateDir: string, ledgerFile: string, entry: Omit<DeliveryReceiptEntry, "id" | "state" | "attempt" | "createdAt">, maxEntries = 50): string {
	const id = `dlv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
	const entries = readDeliveryLedger(stateDir, ledgerFile);
	entries.push({ ...entry, id, state: "sending", attempt: 1, createdAt: Date.now() });
	saveLedger(stateDir, ledgerFile, entries, maxEntries);
	return id;
}

/** 结算投递终态（CAS：仅 pending/sending 可转终态——先落定者胜）。 */
export function settleDelivery(stateDir: string, ledgerFile: string, sendKey: string, state: DeliveryState, reason?: string): void {
	const entries = readDeliveryLedger(stateDir, ledgerFile);
	const entry = entries.find((e) => e.id === sendKey);
	if (!entry) return;
	if (entry.state !== "pending" && entry.state !== "sending") return; // 终态 CAS：先落定者胜
	entry.state = state;
	entry.settledAt = Date.now();
	if (reason) entry.reason = reason.slice(0, 200);
	saveLedger(stateDir, ledgerFile, entries, 50);
}

/** 撤权复查（sending 前置——回调返回 false → not_sent + reason，0 发送）。 */
export function guardDelivery(stateDir: string, ledgerFile: string, entry: Omit<DeliveryReceiptEntry, "id" | "state" | "attempt" | "createdAt">, guard: () => boolean, maxEntries = 50): { allowed: boolean; sendKey: string } {
	if (!guard()) {
		const sendKey = recordDelivery(stateDir, ledgerFile, entry, maxEntries);
		settleDelivery(stateDir, ledgerFile, sendKey, "not_sent", "撤权复查不通过");
		return { allowed: false, sendKey };
	}
	return { allowed: true, sendKey: recordDelivery(stateDir, ledgerFile, entry, maxEntries) };
}
