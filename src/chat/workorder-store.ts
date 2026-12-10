import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../config/config-files.ts";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import type { WorkOrderRecord } from "./task-workorder.ts";

/* ---------------- 持久化（<stateDir>/tasks/） ---------------- */

export const MAX_ORDERS_PER_KEY = 10;

export function tasksDir(config: AppConfig): string {
	return path.join(config.stateDir, "tasks");
}

export function orderFile(config: AppConfig, id: string): string {
	return path.join(tasksDir(config), `${id}.json`);
}

export function readOrderFile(file: string): WorkOrderRecord | undefined {
	try {
		const doc = JSON.parse(fs.readFileSync(file, "utf8")) as WorkOrderRecord;
		if (!doc || typeof doc.id !== "string" || !Array.isArray(doc.phases) || typeof doc.chatKey !== "string") return undefined;
		if (typeof doc.owner !== "string") doc.owner = "";
		return doc;
	} catch { return undefined; }
}

/** 列出某 chatKey 的工作单（新→旧）。 */
export function listWorkOrders(config: AppConfig, chatKey: string): WorkOrderRecord[] {
	const prefix = `${sanitizeId(chatKey)}-`;
	let names: string[] = [];
	try { names = fs.readdirSync(tasksDir(config)); } catch { return []; }
	return names
		.filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
		.map((name) => readOrderFile(path.join(tasksDir(config), name)))
		.filter((order): order is WorkOrderRecord => order !== undefined)
		// createdAt 同毫秒时 readdir 顺序不确定：按 id 序号降序 tie-break，最新单恒在首位。
		.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
}

/** 审批卡依赖进程内执行上下文。重启后结束所有未批准的工作单。 */
export function cancelUnapprovedWorkOrders(config: AppConfig): void {
	const root = tasksDir(config);
	let names: string[];
	try { names = fs.readdirSync(root); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("[workorder] 恢复扫描失败:", error);
		return;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = path.join(root, name);
		const order = readOrderFile(file);
		if (order?.status !== "pending-approval" || name !== `${order.id}.json`
			|| !order.id.startsWith(`${sanitizeId(order.chatKey)}-`)) continue;
		const now = Date.now();
		try {
			writeJsonAtomic(file, { ...order, status: "cancelled", reason: "服务重启，未批准的工作单已取消。", endedAt: now, updatedAt: now });
		} catch (error) { log.warn("[workorder] 恢复结算失败:", error); }
	}
}
