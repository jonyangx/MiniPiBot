/**
 * BRD-016 R6.3–R6.5：会话/审批/任务（工作单）本机运维。
 * session list|clear——扫描 <stateDir>/sessions/；approval list|clear|revoke——config.json
 * approval.always + approval.rules（BRD-001/014 同一存储）；task list|status|cancel——
 * <stateDir>/tasks/ 工作单记录。破坏性操作全部 --yes 护栏；常驻服务运行中时 session clear
 * 拒绝（内存槽与磁盘清理会互相踩，BRD-016 D4 首期约定）。
 */
import fs from "node:fs";
import path from "node:path";
import { EXIT, confirmDestructive, type CliCommand, type CliContext } from "../framework.ts";
import { Out, renderRows } from "../output.ts";
import { isPidAlive, readPidEntry } from "../../ops/service.ts";
import { pruneSessions } from "../../ops/session-retention.ts";
import { readConfigJson } from "../../config/runtime-config.ts";
import { updateApprovalConfig } from "../../config/approval-config.ts";
import { sanitizeId } from "../../config/config.ts";
import { readSessionIndexByDirName, type SessionIndexData } from "../../chat/session-index.ts";

interface SessionDirInfo {
	key: string;
	bytes: number;
	lastActive: string;
	/** BRD-017 R2：index.json 派生统计（缺失 = 尚未生成索引）。 */
	index?: SessionIndexData;
}

function listSessionDirs(stateDir: string): SessionDirInfo[] {
	const root = path.join(stateDir, "sessions");
	let entries: string[] = [];
	try { entries = fs.readdirSync(root); } catch { return []; }
	const out: SessionDirInfo[] = [];
	for (const key of entries) {
		const dir = path.join(root, key);
		try {
			if (!fs.statSync(dir).isDirectory()) continue;
			let bytes = 0;
			let lastActive = 0;
			for (const f of fs.readdirSync(dir)) {
				const st = fs.statSync(path.join(dir, f));
				bytes += st.size;
				lastActive = Math.max(lastActive, st.mtimeMs);
			}
			out.push({
				key,
				bytes,
				lastActive: lastActive ? new Date(lastActive).toISOString() : "-",
				index: readSessionIndexByDirName(stateDir, key),
			});
		} catch { /* 半删除目录：跳过 */ }
	}
	return out;
}

function serviceAlive(ctx: CliContext): number | null {
	const entry = readPidEntry(ctx.config);
	return entry && isPidAlive(entry.pid) ? entry.pid : null;
}

/* ---------------- session ---------------- */

async function runSession(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, ...args] = ctx.args;
	try {
		if (!verb || verb === "list") {
			const dirs = listSessionDirs(ctx.config.stateDir);
			const rows = dirs.map((d) => {
				const index = d.index;
				const stat = index
					? `${index.turns} 轮 · ${fmtTokens(index.tokens)} tok${index.costUsd > 0 ? ` · $${index.costUsd.toFixed(2)}` : ""}${index.model ? ` · ${index.model}` : ""}${index.lineage?.length ? ` · ${index.lineage.length} 次轮转` : ""}`
					: "无索引";
				return [d.key, `${(d.bytes / 1024).toFixed(1)} KiB · 最近活跃 ${d.lastActive} · ${stat}`] as [string, string];
			});
			return out.json(dirs, rows.length ? `sessions/（JSONL 持久会话，目录名 = sanitizeId(chatKey)）:\n${renderRows(rows)}` : "（无会话目录）");
		}
		if (verb === "prune") {
			// BRD-017 R1：默认 dry-run 只列候选；--yes 才真删。运行中服务拒绝（D4，同 session clear）。
			const daysArg = args.find((a, i) => args[i - 1] === "--days");
			const days = daysArg !== undefined ? Number(daysArg) : ctx.config.sessionRetentionDays;
			if (!Number.isSafeInteger(days) || days < 0 || days > 3650) {
				throw new Error("用法: --days 必须是 0..3650 的整数（0 = 无候选）");
			}
			const yes = ctx.flags.yes; // 全局 flag（parseGlobalFlags 消费，不在 args 里）
			const alive = serviceAlive(ctx);
			if (alive && yes) {
				return out.error(`refusal: 常驻服务运行中 (pid ${alive})——在途会话目录不可删；请先 minipibot stop，或在企微用 /clear。`, EXIT.usage);
			}
			const result = pruneSessions({ stateDir: ctx.config.stateDir, retentionDays: days, dryRun: !yes });
			const rows = result.candidates.map((c) => [c.dir, `${(c.bytes / 1024).toFixed(1)} KiB · 最近活跃 ${new Date(c.lastActiveMs).toISOString()}`] as [string, string]);
			const summary = `保留期 ${days} 天：扫描 ${result.scanned} 个会话目录${result.skipped ? `，跳过 ${result.skipped} 个非常规目录` : ""}，候选 ${result.candidates.length} 个${result.errors.length ? `，${result.errors.length} 个失败` : ""}`;
			if (!yes) {
				return out.json({ ...result, dryRun: true }, `${summary}（dry-run，加 --yes 执行删除）:\n${rows.length ? renderRows(rows) : "  （无过期会话）"}`);
			}
			return out.json(result, `${summary}；已删除 ${result.pruned} 个、释放 ${(result.freedBytes / 1024).toFixed(1)} KiB。${rows.length ? `\n${renderRows(rows)}` : ""}`);
		}
		if (verb === "clear") {
			const all = args.includes("--all");
			const scope = args.find((a, i) => args[i - 1] === "--scope");
			if (!all && !scope) throw new Error("用法: minipibot session clear --scope <chatKey> | --all [--yes]");
			const alive = serviceAlive(ctx);
			if (alive) {
				// BRD-016 D4 首期约定：运行中拒绝——router 内存槽还持有会话，磁盘删除会与下一轮写回互相踩。
				return out.error(`refusal: 常驻服务运行中 (pid ${alive})——请在企微执行 /clear，或先 minipibot stop 后再清理磁盘会话。`, EXIT.usage);
			}
			const label = all ? "清空全部会话 JSONL" : `清空会话 ${scope}`;
			if (!await confirmDestructive(ctx, label)) return EXIT.usage;
			const root = path.join(ctx.config.stateDir, "sessions");
			if (all) {
				fs.rmSync(root, { recursive: true, force: true });
				return out.json({ cleared: "all" }, `已清空 ${root}（运行中的服务下次启动开全新会话；/model //thinking 选择记忆一并失效）。`);
			}
			const dir = resolveSessionDir(root, scope!);
			if (!dir) throw new Error(`没有 ${scope} 对应的会话目录（minipibot session list 查看目录名）`);
			fs.rmSync(dir, { recursive: true, force: true });
			return out.json({ cleared: scope }, `已清空会话 ${scope}（${dir}）。`);
		}
		throw new Error(`未知 session 子命令: ${verb}（list | prune [--days N] [--yes] | clear）`);
	} catch (err) {
		const message = (err as Error).message;
		return out.error(`session 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error);
	}
}

const fmtTokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** 优先按真实 sanitizeId(chatKey) 定位；兼容用户直接传入 `session list` 显示的净化目录名（仅限单段安全目录名）。 */
function resolveSessionDir(root: string, scope: string): string | null {
	const byKey = path.join(root, sanitizeId(scope));
	if (fs.existsSync(byKey)) return byKey;
	if (scope && !scope.includes("/") && !scope.includes("\\") && scope !== "." && scope !== "..") {
		const direct = path.join(root, scope);
		if (fs.existsSync(direct)) return direct;
	}
	return null;
}

/* ---------------- approval（BRD-001/014 持久层：config.json approval.always + approval.rules） ---------------- */

function approvalLists(section: unknown): { always: string[]; rules: Array<Record<string, unknown>> } {
	const always = section && typeof section === "object" && "always" in section ? section.always : undefined;
	const rules = section && typeof section === "object" && "rules" in section ? section.rules : undefined;
	return {
		always: Array.isArray(always) ? always.filter((value): value is string => typeof value === "string") : [],
		rules: Array.isArray(rules) ? rules.filter((value): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)) : [],
	};
}

async function runApproval(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, ...args] = ctx.args;
	try {
		if (!verb || verb === "list") {
			const { always, rules } = approvalLists(readConfigJson(ctx.config.stateDir).approval);
			return out.json({ always, rules },
				`永久放行（approval.always，作用域=会话内同命令）:\n${always.length ? renderRows(always.map((c, i) => [String(i + 1), c])) : "  （无）"}\n\n规则（approval.rules，BRD-014 R7）:\n${rules.length ? rules.map((r, i) => `  ${i + 1}. ${JSON.stringify(r)}`).join("\n") : "  （无）"}`);
		}
		if (verb === "revoke") {
			const target = args.find((a) => !a.startsWith("--"));
			if (!target) throw new Error("用法: minipibot approval revoke <always 序号 | rule id>");
			const { removed, message } = updateApprovalConfig(ctx.config.stateDir, (section) => {
				const { always, rules } = approvalLists(section);
				const index = Number(target);
				if (Number.isInteger(index) && index >= 1 && index <= always.length) {
					const [removed] = always.splice(index - 1, 1);
					section.always = always;
					return { removed, message: `已移除永久放行 #${index}: ${removed}。` };
				}
				const ruleIndex = rules.findIndex((rule) => rule.id === target);
				if (ruleIndex < 0) throw new Error(`没有匹配的审批项: ${target}（minipibot approval list 查看序号/规则 id）`);
				const [removed] = rules.splice(ruleIndex, 1);
				section.rules = rules;
				return { removed, message: `已撤销规则 ${target}。` };
			});
			return out.json({ revoked: removed }, message);
		}
		if (verb === "clear") {
			if (!await confirmDestructive(ctx, "清空全部永久放行与规则")) return EXIT.usage;
			updateApprovalConfig(ctx.config.stateDir, (section) => { section.always = []; section.rules = []; });
			return out.json({ cleared: true }, "已清空 approval.always 与 approval.rules（待批队列在内存/服务侧，不受影响）。");
		}
		throw new Error(`未知 approval 子命令: ${verb}（list | clear | revoke）`);
	} catch (err) {
		const message = (err as Error).message;
		return out.error(`approval 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error);
	}
}

/* ---------------- task（BRD-005 工作单） ---------------- */

interface TaskRecordFile { file: string; id?: string; chatKey?: string; skill?: string; status?: string; createdAt?: number; phases?: Array<{ title?: string; status?: string }> }

function listTaskRecords(stateDir: string): TaskRecordFile[] {
	const root = path.join(stateDir, "tasks");
	let entries: string[] = [];
	try { entries = fs.readdirSync(root); } catch { return []; }
	const out: TaskRecordFile[] = [];
	for (const file of entries.filter((f) => f.endsWith(".json"))) {
		try {
			const rec = JSON.parse(fs.readFileSync(path.join(root, file), "utf8")) as Record<string, unknown>;
			out.push({
				file,
				id: typeof rec.id === "string" ? rec.id : file.replace(/\.json$/, ""),
				chatKey: typeof rec.chatKey === "string" ? rec.chatKey : undefined,
				skill: typeof rec.skill === "string" ? rec.skill : undefined,
				status: typeof rec.status === "string" ? rec.status : undefined,
				createdAt: typeof rec.createdAt === "number" ? rec.createdAt : undefined,
				phases: Array.isArray(rec.phases) ? (rec.phases as Array<Record<string, unknown>>).map((p) => ({ title: typeof p.title === "string" ? p.title : undefined, status: typeof p.status === "string" ? p.status : undefined })) : undefined,
			});
		} catch { /* 损坏记录：保留文件名提示 */ out.push({ file }); }
	}
	return out;
}

async function runTask(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, target] = ctx.args;
	const root = path.join(ctx.config.stateDir, "tasks");
	try {
		if (!verb || verb === "list") {
			const records = listTaskRecords(ctx.config.stateDir);
			const rows = records.map((r) => [r.id ?? r.file, `${r.status ?? "?"} · ${r.skill ?? "?"} · ${r.chatKey ?? "?"}`] as [string, string]);
			return out.json(records, rows.length ? `tasks/（BRD-005 工作单，每 chatKey 保留 10 份）:\n${renderRows(rows)}` : "（无工作单记录）");
		}
		if (verb === "status") {
			const records = listTaskRecords(ctx.config.stateDir);
			const hit = target ? records.find((r) => (r.id ?? r.file) === target || r.file === `${target}.json`) : records[records.length - 1];
			if (!hit) throw new Error(target ? `没有工作单: ${target}` : "无工作单记录");
			return out.json(hit, JSON.stringify(hit, null, 2));
		}
		if (verb === "cancel") {
			if (!target) throw new Error("用法: minipibot task cancel <id>");
			const records = listTaskRecords(ctx.config.stateDir);
			const hit = records.find((r) => (r.id ?? r.file) === target || r.file === `${target}.json`);
			if (!hit) throw new Error(`没有工作单: ${target}`);
			const alive = serviceAlive(ctx);
			if (alive) throw new Error(`常驻服务运行中 (pid ${alive})——在途工作单请经企微 /task cancel 或 /stop 中止；CLI cancel 仅处理离线记录`);
			if (!await confirmDestructive(ctx, `离线取消工作单 ${target}`)) return EXIT.usage;
			const file = path.join(root, hit.file);
			const rec = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
			rec.status = "cancelled";
			fs.writeFileSync(file, `${JSON.stringify(rec, null, "	")}\n`, { mode: 0o600 });
			return out.json({ cancelled: target }, `已标记 ${target} 为 cancelled（离线记录；服务启动后不再恢复执行）。`);
		}
		throw new Error(`未知 task 子命令: ${verb}（list | status [id] | cancel <id>）`);
	} catch (err) {
		const message = (err as Error).message;
		return out.error(`task 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error);
	}
}

export const commands: CliCommand[] = [
	{ name: "session", summary: "会话目录查看、保留期清理与删除（运行中服务拒绝 clear/清理——D4）", usage: "session <list | prune [--days N] [--yes] | clear --scope <chatKey> | --all [--yes]>", run: runSession },
	{ name: "approval", summary: "持久审批管理（approval.always + approval.rules）", usage: "approval <list | revoke <序号|rule-id> | clear [--yes]>", run: runApproval },
	{ name: "task", summary: "工作单查看与离线取消（BRD-005）", usage: "task <list | status [id] | cancel <id>>", run: runTask },
];
