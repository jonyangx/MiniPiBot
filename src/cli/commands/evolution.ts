/**
 * BRD-016 R6.6/R7：evolution 账本审计（list/forget）+ reflect 挂载点（BRD-012）。
 * reflect 的 status/list/show 是只读聚合（self-repair store 同源）；now/fix/rollback
 * 依赖审批通道与运行中服务编排（/reflect 是管理员单聊宿主直答命令）——CLI 侧给出
 * 明确指引而非半套实现（避免双轨编排逻辑漂移）。
 */
import fs from "node:fs";
import path from "node:path";
import { EXIT, confirmDestructive, type CliCommand, type CliContext } from "../framework.ts";
import { Out, renderRows } from "../output.ts";
import { listEvolution, forgetEvolution } from "../../chat/evolution.ts";
import { readTransaction, selfRepairPath } from "../../ops/self-repair-store.ts";

function formatEvents(events: Array<{ id: string; at: string; kind: string; summary: string; chatKey?: string }>): string {
	return events.map((e) => `${e.at}  ${e.id.slice(0, 8)}  ${e.kind.padEnd(24)} ${e.summary}${e.chatKey ? `  (${e.chatKey})` : ""}`).join("\n");
}

async function runEvolution(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, ...args] = ctx.args;
	try {
		if (!verb || verb === "list") {
			const limitIdx = args.indexOf("--limit");
			const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) || 20 : 20;
			const events = listEvolution(ctx.config, limit);
			return out.json(events, events.length ? `evolution.jsonl（最近 ${events.length} 条）:\n${formatEvents(events)}` : "（进化账本为空）");
		}
		if (verb === "forget") {
			const id = args.find((a) => !a.startsWith("--"));
			if (!id) throw new Error("用法: minipibot evolution forget <id>");
			if (!await confirmDestructive(ctx, `回滚账本条目 ${id}`)) return EXIT.usage;
			const removed = forgetEvolution(ctx.config, id);
			if (!removed) throw new Error(`账本中没有条目: ${id}（minipibot evolution list 查看 id 前 8 位）`);
			return out.json({ forgot: removed }, `已回滚账本条目 ${removed.id}（${removed.summary}）。`);
		}
		throw new Error(`未知 evolution 子命令: ${verb}（list | forget）`);
	} catch (err) {
		const message = (err as Error).message;
		return out.error(`evolution 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error);
	}
}

/* ---------------- reflect（BRD-012 挂载点） ---------------- */

function reflectIssueSummary(stateDir: string): Array<Record<string, unknown>> {
	const file = selfRepairPath(stateDir, "issues.json");
	try {
		const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { issues?: Array<Record<string, unknown>> };
		return Array.isArray(doc.issues) ? doc.issues : [];
	} catch { return []; }
}

function reflectGovernance(stateDir: string): Record<string, unknown> {
	const file = selfRepairPath(stateDir, "state.json");
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch { return {}; }
}

async function runReflect(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, ...args] = ctx.args;
	const stateDir = ctx.config.stateDir;
	try {
		if (!verb || verb === "status") {
			const tx = readTransaction(stateDir);
			const governance = reflectGovernance(stateDir);
			const issues = reflectIssueSummary(stateDir);
			return out.json({ transaction: tx ?? null, governance, issueCount: issues.length },
				[
					tx ? `在途自修事务：${tx.phase ?? "?"}（repairId ${tx.repairId ?? "?"}）` : "无活动自修事务。",
					`Issue 仓库：${issues.length} 条`,
					`治理：${JSON.stringify(governance)}`,
				].join("\n"));
		}
		if (verb === "list") {
			const issues = reflectIssueSummary(stateDir);
			const rows = issues.map((i) => [String(i.id ?? i.fingerprint ?? "?"), `${i.title ?? "?"}（${i.status ?? "?"}）`] as [string, string]);
			return out.json(issues, rows.length ? `自修 Issue 仓库:\n${renderRows(rows)}` : "（Issue 仓库为空——BRD-012 反思引擎自动建账）");
		}
		if (verb === "show") {
			const id = args.find((a) => !a.startsWith("--"));
			const issues = reflectIssueSummary(stateDir);
			const hit = id ? issues.find((i) => i.id === id || String(i.fingerprint ?? "").startsWith(id ?? "\u0000")) : issues[issues.length - 1];
			if (!hit) throw new Error(id ? `没有 Issue: ${id}` : "Issue 仓库为空");
			return out.json(hit, JSON.stringify(hit, null, 2));
		}
		if (["now", "fix", "rollback", "report", "dismiss", "resume", "cancel"].includes(verb ?? "")) {
			// 编排依赖审批通道与运行中服务（单飞/互斥/闸门都在服务侧）——CLI 指引而非半套双轨实现。
			return out.json({ guidance: verb }, [
				`reflect ${verb} 是服务侧编排动作（审批卡/互斥/看门狗都在常驻服务内），请经企微管理员单聊执行 /reflect ${verb}${verb === "fix" ? " <issueId>" : ""}。`,
				"人工回滚的零 SDK 通道：minipibot self-repair boot-rollback [repairId]。",
			].join("\n"));
		}
		throw new Error(`未知 reflect 子命令: ${verb}（status | list | show | now|fix|rollback→见指引）`);
	} catch (err) {
		const message = (err as Error).message;
		return out.error(`reflect 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error);
	}
}

export const commands: CliCommand[] = [
	{ name: "evolution", summary: "进化账本审计与回滚（BRD-012 同源 evolution.jsonl）", usage: "evolution [list [--limit N] | forget <id>]", run: runEvolution },
	{ name: "reflect", summary: "自修反思挂载点（status/list/show 只读；编排动作指引服务侧）", usage: "reflect [status | list | show <id>]", run: runReflect },
];

/** 供测试引用：账本文件位置单点。 */
export const evolutionFileFor = (stateDir: string): string => path.join(stateDir, "evolution.jsonl");
