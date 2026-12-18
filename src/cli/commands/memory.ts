/**
 * BRD-016 R6.2：memory 本机运维——status/list/search/clear/reindex [--scope <chatKey>]。
 * 复用 BRD-011 memory-admin.ts（每 scope 私有 MemoryStore）与 memory-history.ts（JSONL
 * 正本 + SQLite FTS5 派生索引）。clear 为破坏性操作（--yes 护栏）；reindex 仅重建派生
 * 索引（JSONL 正本永不触碰）。
 */
import fs from "node:fs";
import path from "node:path";
import { EXIT, confirmDestructive, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import { isPidAlive, readPidEntry } from "../../ops/service.ts";
import { createMemoryAdmin, memoryScopeDir } from "../../chat/memory-admin.ts";

/** memories/ 下全部 scope（sanitizeId 目录名；单聊即 bot+用户私有）。 */
function scopeDirs(stateDir: string): string[] {
	try {
		return fs.readdirSync(path.join(stateDir, "memories")).filter((d) => fs.statSync(path.join(stateDir, "memories", d)).isDirectory());
	} catch { return []; }
}

/** CLI 侧条目统计：MEMORY.md/USER.md 单行一条（store 语义），空行跳过。 */
function countEntries(scopeDir: string, file: string): number {
	try {
		return fs.readFileSync(path.join(scopeDir, file), "utf8").split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).length;
	} catch { return 0; }
}

/** BRD-011 R7 / BRD-016 D4：破坏性写前检测常驻服务是否存活——存活则拒绝并提示（运行中内存快照与磁盘清理会互相踩）。 */
function refuseIfServiceAlive(ctx: CliContext): string | null {
	const entry = readPidEntry(ctx.config);
	return entry && isPidAlive(entry.pid)
		? `检测到常驻服务运行中 (pid ${entry.pid})——运行中的记忆快照在内存，请在企微执行 /clear 或先 minipibot stop 再清理。`
		: null;
}

async function runMemory(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const args = ctx.args;
	const [verb] = args;
	const flagOf = (name: string): string | undefined => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const scope = flagOf("--scope");
	const config = ctx.config;
	try {
		if (!verb || verb === "status") {
			const rows = scopeDirs(config.stateDir).map((dir) => {
				const scopeDir = path.join(config.stateDir, "memories", dir);
				return { scope: dir, memory: countEntries(scopeDir, "MEMORY.md"), user: countEntries(scopeDir, "USER.md") };
			});
			let historyStatus = "";
			if (config.memoryHistory) {
				const { MemoryHistory } = await import("../../chat/memory-history.ts");
				historyStatus = new MemoryHistory(config.stateDir).status();
			}
			return out.json({ scopes: rows, history: historyStatus },
				rows.length
					? `memories/（<scope>/MEMORY.md + USER.md，按 chatKey 私有）:\n${rows.map((r) => `  ${r.scope.padEnd(28)}memory ${r.memory} 条 · user ${r.user} 条`).join("\n")}${historyStatus ? `\n\n${historyStatus}` : ""}`
					: `（memories/ 无 scope——单聊使用后按需创建）${historyStatus ? `\n\n${historyStatus}` : ""}`);
		}
		if (verb === "list" || verb === "search") {
			const chatKey = scope;
			if (!chatKey) throw new Error(`用法: minipibot memory ${verb} --scope <chatKey>${verb === "search" ? " <关键词>" : ""}`);
			if (verb === "list") {
				const admin = await createMemoryAdmin(config.stateDir, chatKey);
				const listed = await admin.list();
				if (!listed.ok) throw new Error(listed.message ?? "记忆不可用");
				const entries = (listed.entries ?? []).map((e) => ({ target: e.target, text: e.text }));
				return out.json(entries, entries.length ? entries.map((e) => `[${e.target}] ${e.text}`).join("\n") : `（${chatKey} 无记忆条目）`);
			}
			const keyword = args.filter((a) => !a.startsWith("-") && a !== verb && a !== scope).join(" ").trim();
			if (!keyword) throw new Error("用法: minipibot memory search <关键词> [--scope <chatKey>]");
			if (!config.memoryHistory) throw new Error("历史检索未启用（MINIPIBOT_MEMORY_HISTORY=1）——派生索引检索不可用；当前条目请用 memory list");
			const { MemoryHistory } = await import("../../chat/memory-history.ts");
			const hits = await new MemoryHistory(config.stateDir).search(chatKey, keyword);
			return out.json({ keyword, result: hits }, hits);
		}
		if (verb === "clear") {
			if (!scope) throw new Error("用法: minipibot memory clear --scope <chatKey> [--yes]（清长期记忆；对话历史用 session clear）");
			const alive = refuseIfServiceAlive(ctx);
			if (alive) return out.error(`refusal: ${alive}`, EXIT.usage);
			if (!await confirmDestructive(ctx, `清除 scope ${scope} 的长期记忆（MEMORY.md/USER.md）`)) return EXIT.usage;
			const admin = await createMemoryAdmin(config.stateDir, scope);
			const result = await admin.clear();
			if (!result.ok) throw new Error(result.message ?? "清除失败");
			return out.json({ cleared: scope }, result.message ?? "已清除。");
		}
		if (verb === "reindex") {
			if (!config.memoryHistory) throw new Error("历史检索未启用（MINIPIBOT_MEMORY_HISTORY=1）——无派生索引可重建");
			const alive = refuseIfServiceAlive(ctx);
			if (alive) return out.error(`refusal: ${alive}`, EXIT.usage);
			// MemoryHistory.rebuild()：发布空校验索引，各 scope 检索时从 JSONL 正本逐批补建（正本永不触碰）。
			const { MemoryHistory } = await import("../../chat/memory-history.ts");
			const note = await new MemoryHistory(config.stateDir).rebuild();
			return out.json({ reindex: note }, note);
		}
		throw new Error(`未知 memory 子命令: ${verb}（status | list | search | clear | reindex）`);
	} catch (err) {
		const message = (err as Error).message;
		return out.error(`memory 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error);
	}
}

export const command: CliCommand = {
	name: "memory",
	summary: "长期记忆运维：status/list/search/clear/reindex（BRD-011 同源）",
	usage: "memory <status | list --scope <chatKey> | search <关键词> [--scope <chatKey>] | clear --scope <chatKey> | reindex>",
	run: runMemory,
};

/** 供测试引用：scope 目录推导单点。 */
export const scopeDirFor = (stateDir: string, chatKey: string): string => memoryScopeDir(stateDir, chatKey);
