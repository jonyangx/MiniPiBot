import fs from "node:fs";
import path from "node:path";
import { writeJsonDurable } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";
import { scopeRefOf } from "../infra/redact.ts";
import type { TaskNotifyDomain } from "./task-notify.ts";
import type { WorkflowRun } from "./workflow-runs.ts";

export type Delivery = "disabled" | "sending" | "delivered" | "failed" | "unconfirmed" | "not_sent";
export interface TaskSummary {
	id: string;
	domain: TaskNotifyDomain | "orca";
	label: string;
	result: string;
	failed: boolean;
	at?: number;
}
interface Entry extends TaskSummary {
	owner: string;
	at: number;
	delivery: Delivery;
}

const MAX_ROWS = 256;
const PAGE_SIZE = 10;
const deliveryLabels: Record<Delivery, string> = {
	disabled: "未启用终态推送", sending: "发送中", delivered: "已送达",
	failed: "推送失败", unconfirmed: "送达未知", not_sent: "无推送通道",
};

/** 只保存脱敏摘要。重启后的发送中记录保留未知状态，查询和恢复均不触发任务或推送。 */
export class TaskHistory {
	private readonly file: string;
	private readonly rows: Entry[] = [];
	private readonly clean: (text: string) => string;
	constructor(stateDir: string, clean: (text: string) => string) {
		this.clean = clean;
		this.file = path.join(stateDir, "task-history.json");
		let interrupted = false;
		try {
			const doc = JSON.parse(fs.readFileSync(this.file, "utf8"));
			if (doc.schema !== 1 || !Array.isArray(doc.rows)) return;
			for (const row of doc.rows.slice(-MAX_ROWS)) {
				if (typeof row?.owner !== "string" || typeof row.id !== "string" || typeof row.domain !== "string" ||
					typeof row.label !== "string" || typeof row.result !== "string" ||
					!Number.isFinite(row.at) || !Object.hasOwn(deliveryLabels, row.delivery)) continue;
				if (row.delivery === "sending") {
					row.delivery = "unconfirmed";
					interrupted = true;
				}
				if (row.domain === "job" && row.result === "执行中") {
					row.result = "进程中断，结果未知，请先核对现场";
					row.failed = true;
					interrupted = true;
				}
				this.rows.push(row);
			}
			if (interrupted) this.save();
		} catch { /* 首次启动或损坏，后续终态重新积累 */ }
	}

	private owner(chatKey: string): string {
		return scopeRefOf("task-history", [chatKey]);
	}

	private save(): void {
		try {
			const result = writeJsonDurable(this.file, { schema: 1, rows: this.rows });
			if (result.kind !== "committed") log.warn("[task-history] 摘要仅在内存中可查", result.kind);
		} catch { log.warn("[task-history] 摘要持久化失败"); }
	}

	record(chatKey: string | undefined, summary: TaskSummary, delivery: Delivery = "disabled", historical = false): void {
		if (!chatKey?.includes(":u:")) return;
		const owner = this.owner(chatKey);
		const current = this.rows.findIndex(row => row.owner === owner && row.id === summary.id);
		if (historical && current >= 0) return;
		if (historical && this.rows.length >= MAX_ROWS && (summary.at ?? 0) <= this.rows[0]!.at) return;
		if (current >= 0) this.rows.splice(current, 1);
		const clip = (text: string, max: number) => this.clean(text).replace(/\s+/g, " ").slice(0, max);
		this.rows.push({
			owner, id: summary.id, domain: summary.domain, at: summary.at ?? Date.now(), failed: summary.failed,
			label: clip(summary.label, 80), result: clip(summary.result, 180), delivery,
		});
		if (historical && this.rows.length > 1 && this.rows.at(-2)!.at > this.rows.at(-1)!.at) {
			this.rows.sort((a, b) => a.at - b.at);
		}
		if (this.rows.length > MAX_ROWS) this.rows.shift();
		if (!historical) this.save();
	}

	settle(chatKey: string | undefined, id: string, delivery: Delivery): void {
		if (!chatKey) return;
		const owner = this.owner(chatKey);
		const row = this.rows.find(r => r.id === id && r.owner === owner);
		if (!row || row.delivery !== "sending") return;
		row.delivery = delivery;
		this.save();
	}

	render(chatKey: string, mode: "recent" | "failed" | "missed" | "show", arg?: string, runs: WorkflowRun[] = []): string {
		const owner = this.owner(chatKey);
		const byId = new Map(this.rows.filter(r => r.owner === owner).map(r => [r.id, r]));
		for (const run of runs) {
			if (chatKey !== `${run.botId}:u:${run.owner}` || !run.finishedAt) continue;
			const row = byId.get(run.id);
			const delivery = run.delivery.state;
			if (!row) {
				byId.set(run.id, { owner, id: run.id, domain: "workflow", label: `任务 ${run.jobId}`,
					result: run.execution === "unknown" ? "执行结果未知，请先核对现场" : run.execution,
					at: run.finishedAt, failed: run.execution !== "succeeded",
					delivery: Object.hasOwn(deliveryLabels, delivery) ? delivery as Delivery : "disabled" });
			} else if (delivery === "failed" || delivery === "unconfirmed" || delivery === "not_sent") {
				byId.set(row.id, { ...row, delivery });
			}
		}
		const render = (row: Entry) => `${new Date(row.at).toLocaleString("zh-CN")} · ${row.domain} · ${row.id}
${row.label} · ${row.result} · ${deliveryLabels[row.delivery]}`;
		if (mode === "show") {
			const row = arg && byId.get(arg);
			return row ? render(row) : "未找到该任务。";
		}
		const visible = [...byId.values()].filter(row => {
			if (row.result === "执行中") return false;
			if (mode === "failed") return row.failed;
			if (mode === "missed") return ["failed", "unconfirmed", "not_sent"].includes(row.delivery);
			return true;
		});
		visible.sort((a, b) => b.at - a.at);
		const page = Number(arg ?? 1);
		const start = (page - 1) * PAGE_SIZE;
		const selected = visible.slice(start, start + PAGE_SIZE);
		if (!selected.length) return "本页没有匹配的任务记录。";
		const next = start + PAGE_SIZE < visible.length ? ` · 下一页 /tasks ${mode} ${page + 1}` : "";
		return selected.map(render).join("\n\n") + `\n详情 /tasks show <任务ID>${next}`;
	}
}
