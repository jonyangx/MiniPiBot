import { randomBytes } from "node:crypto";
import type { BotCommand, CommandContext } from "./commands.ts";
import { MemoryAdmin } from "./memory-admin.ts";
import { ICON } from "./ui.ts";

// 显式记忆指令：消息开头（允许常见礼貌前缀）的「记住/更正/忘掉」（锚定行首，避免误劫持普通句子中出现的“帮我记住状态/请忘掉那个方向”）。
const DIRECT = /^(?:(?:请|帮我?|麻烦|记得|先)\s*)?(记住|更正|忘掉)(?:\s+|[：:]\s*|(?=[\p{Script=Han}]))([^\r\n]+)$/u;
const SEARCH = /^(?:search|查历史)(?:\s+|[：:]\s*|$)/iu;
const HELP = "/memory status · list · search <关键词> · candidates · accept <编号> [修改内容] · reject <编号> · clear <entries|history|all>。\n直接说「记住 回答先给结论」「更正 先给结论 为 先列步骤」「忘掉 先列步骤」。可在内容前加「画像：」或「记忆：」。";
const UNAVAILABLE = `${ICON.warn} 长期记忆暂不可用，你仍可继续对话。`;

export function isMemoryCommand(text: string): boolean {
	const input = text.trim();
	return /^\/memory(?:\s|$)/i.test(input) || DIRECT.test(input) || /^查历史(?:\s|[：:])/u.test(input);
}

function literalDate(date: string): number | undefined {
	const timestamp = Date.parse(`${date}T00:00:00Z`);
	if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().startsWith(date)) return timestamp;
}

async function search(ctx: CommandContext, input: string): Promise<string> {
	if (!ctx.history) return "历史检索未启用。";
	const range: { after?: number; before?: number } = {};
	const terms: string[] = [];
	for (const word of input.split(/\s+/u)) {
		const option = /^(after|before):(.*)$/i.exec(word);
		if (!option) { terms.push(word); continue; }
		// 捕获组 (after|before) 非可选：匹配成功必为 string；?. 仅为类型面收窄（不可达分支，undefined 同样判为 before）。
		const key = option[1]?.toLowerCase() === "after" ? "after" : "before";
		// 捕获组 (.*) 必参与（可匹配空串）⇒ 必为 string；?? "" 仅为类型面收窄（不可达分支）。
		const date = literalDate(option[2] ?? "");
		if (date === undefined || range[key] !== undefined) return "日期范围无效。请使用 after:YYYY-MM-DD 和 before:YYYY-MM-DD（UTC）。";
		range[key] = key === "after" ? date : date + 86_399_999;
	}
	const query = terms.join(" ").trim();
	return query ? ctx.history.search(ctx.key, query, range) : "请输入 /memory search <关键词> [after:YYYY-MM-DD] [before:YYYY-MM-DD]。";
}

async function change(ctx: CommandContext, action: string, content: string): Promise<string> {
	const admin = ctx.memoryAdmin?.();
	if (!admin) return UNAVAILABLE;
	const named = /^(记忆|画像)[：:]\s*(.*)$/u.exec(content);
	const target = named?.[1] === "画像" ? "user" : named ? "memory" : undefined;
	const text = named?.[2] ?? content;
	if (action === "记住") return (await admin.add(target ?? "memory", text)).message ?? UNAVAILABLE;
	const parts = text.split(/\s+为\s+|\s*=>\s*/u);
	if (action === "更正" && parts.length !== 2) return "用法：更正 <旧条目唯一片段> 为 <新内容>。";
	// 不变量：replace 仅在 action === "更正" 时可达（记住已提前返回、忘掉走 forget 分支），上方已校验
	// parts.length === 2 ⇒ 两段必在；?? "" 仅为类型面收窄（不可达分支，忘掉路径不消费 parts）。
	const result = action === "忘掉"
		? await admin.forget(text, target)
		: await admin.replace(parts[0] ?? "", parts[1] ?? "", target);
	if (result.ok) ctx.candidates?.invalidateChat(ctx.key);
	const examples = result.matches?.slice(0, 8).map(({ target, text }) =>
		`- [${target === "user" ? "画像" : "记忆"}] ${displayEntry(text, 100)}`);
	return [result.message ?? UNAVAILABLE, ...(examples ?? [])].join("\n");
}

function displayEntry(text: string, max: number): string {
	return MemoryAdmin.containsSecret(text) ? "[敏感内容已隐藏]" : text.replace(/\s+/gu, " ").slice(0, max);
}

async function list(ctx: CommandContext): Promise<string> {
	const result = await ctx.memoryAdmin?.()?.list();
	if (!result?.ok) return result?.message ?? UNAVAILABLE;
	const entries = result.entries ?? [];
	if (!entries.length) return "长期记忆为空。直接说「记住 …」即可保存。";
	return entries.map(({ target, text }, index) => `${index + 1}. [${target === "user" ? "画像" : "记忆"}] ${displayEntry(text, 2200)}`).join("\n");
}

type ClearTarget = "entries" | "history" | "all";
const CLEAR_TARGETS = { entries: "长期记忆及托管备份，保留对话历史", history: "本单聊的会话历史及索引，保留长期记忆", all: "本单聊的长期记忆、托管备份及会话历史" };

export function createMemoryCommand(): BotCommand {
	const pending = new Map<string, { target: ClearTarget; code: string; expires: number }>();
	async function clear(ctx: CommandContext, arg: string): Promise<string> {
		const request = /^clear (entries|history|all)$/i.exec(arg);
		if (request) {
			// 捕获组 (entries|history|all) 非可选：匹配成功必为 string；?. 仅为类型面收窄（不可达分支）。
			const target = request[1]?.toLowerCase() as ClearTarget;
			const code = randomBytes(4).toString("hex");
			pending.delete(ctx.key);
			pending.set(ctx.key, { target, code, expires: Date.now() + 120_000 });
			if (pending.size > 64) {
				const oldest = pending.keys().next().value;
				if (oldest) pending.delete(oldest);
			}
			return `将清除${CLEAR_TARGETS[target]}。请在 2 分钟内回复 /memory confirm ${code}。`;
		}
		const operation = pending.get(ctx.key);
		if (!operation || operation.expires <= Date.now() || arg !== `confirm ${operation.code}`) return "没有匹配的清除确认。请重新发起 /memory clear。";
		pending.delete(ctx.key);
		ctx.candidates?.invalidateChat(ctx.key);
		const replies: string[] = [];
		if (operation.target !== "history") {
			const result = await ctx.memoryAdmin?.()?.clear();
			replies.push(result?.message ?? UNAVAILABLE);
		}
		if (operation.target !== "entries") replies.push(await ctx.clearHistory?.() ?? "此会话无法清除历史。");
		return replies.join("\n");
	}
	return {
		matches: isMemoryCommand,
		barrier: true,
		async execute(ctx, text) {
			if (ctx.isGroup) return `${ICON.deny} 私有记忆和历史仅在单聊中可用。`;
			const input = text.trim();
			const direct = DIRECT.exec(input);
			// 捕获组 (记住|更正|忘掉) 与正文组均非可选：匹配成功必为 string；?? "" 仅为类型面收窄（不可达分支）。
			if (direct) return change(ctx, direct[1] ?? "", direct[2] ?? "");
			const arg = input.replace(/^\/memory\s*/i, "");
			if (SEARCH.test(arg)) return search(ctx, arg.replace(SEARCH, "").trim());
			const [command = "", id] = arg.split(/\s+/u, 2);
			switch (command.toLowerCase()) {
				case "": case "status": return [await ctx.memoryAdmin?.()?.statusSafe() ?? UNAVAILABLE, ctx.memoryRouterStatus?.(), ctx.history?.status() ?? "历史检索未启用。"].filter(Boolean).join("\n");
				case "list": return list(ctx);
				case "candidates": return ctx.candidates?.list(ctx.key) ?? "记忆候选未启用。";
				case "accept": return id && ctx.candidates ? ctx.candidates.accept(ctx.key, id, /^\S+\s+\S+\s+(.+)$/u.exec(arg)?.[1]) : HELP;
				case "reject": return id && ctx.candidates ? ctx.candidates.reject(ctx.key, id) : HELP;
				case "clear": case "confirm": return clear(ctx, arg);
				default: return HELP;
			}
		},
	};
}
