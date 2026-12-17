import path from "node:path";
import { readConfigObjectSafe, writeJsonAtomic } from "../config/config-files.ts";
import { MAX_SCRIPT_CHARS, type ScriptRepair, type ShellScriptResult } from "../../tools/script-shell.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

export interface ApprovalMessage {
	chatKey: string;
	fromUserid: string;
	isGroup: boolean;
}

/** /approve 系列的宿主直答回执；continueWith 非空时 serve 将其作为 [系统] 消息回流模型会话并自动续轮。 */
export interface ApprovalReply {
	reply: string;
	/** 审批事件（放行执行结果 / 用户拒绝）注入模型会话的文本；管理性直答（list/clear/落空/超时）不带。 */
	continueWith?: string;
}

export interface ApprovalGateOptions {
	stateDir: string;
	isAllowed: (meta: ApprovalMessage) => boolean;
	/** 执行已批准的命令并返回格式化回执（运行方注入：超时/截断/退出码语义由运行方定义）。 */
	execute: (command: string) => Promise<string>;
	/** 执行已批准的 shell 脚本（run_shell_script 路径：宿主创建临时脚本文件并执行）；未注入时脚本审批回退 execute。 */
	executeScript?: (script: string) => Promise<ShellScriptResult | string>;
	repairScript?: ScriptRepair;
	now?: () => number;
	pendingTtlMs?: number;
	sessionTtlMs?: number;
	maxAlways?: number;
}

interface PendingCommand {
	command: string;
	kind: "command" | "script";
	expires: number;
	goal?: string;
	repairs?: number;
}

/** 待批准 TTL：企微对话节奏（读卡→决策→输入）下 60s 太紧（用户在 60~120s 回复时 pending 已被 60s sweeper 清掉，
 * 落入「当前没有待批准」无解释文案——2026-12 修复）；默认 5 分钟，fail-closed 方向不变（不批不执行）。 */
const DEFAULT_PENDING_TTL_MS = 300_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ALWAYS = 100;
const MAX_COMMAND_DISPLAY = 400;
const MAX_SCRIPT_REPAIRS = 2;

/** 回流消息里待执行命令/脚本的展示截断（与审批卡同款口径）。 */
function pendingDisplay(pending: { command: string; kind: "command" | "script" }): string {
	return pending.command.slice(0, pending.kind === "script" ? MAX_SCRIPT_DISPLAY : MAX_COMMAND_DISPLAY);
}

function scopeLabel(scope: string): string {
	if (scope === "session") return "会话作用域";
	if (scope === "always") return "永久作用域";
	return "仅本次";
}

function normalizeCommand(command: string): string {
	return command.trim().replace(/\s+/g, " ").slice(0, 2048);
}

/** 脚本保持换行/缩进（shell 语义），仅去首尾空白并截断到工具同款上限。 */
function normalizeScript(script: string): string {
	return script.trim().slice(0, MAX_SCRIPT_CHARS);
}

function approvalCard(command: string, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS): string {
	const display = command.replaceAll("`", "'").slice(0, MAX_COMMAND_DISPLAY);
	const reason = why ?? "白名单未命中（命令审批模式已开启）";
	return `${ICON.warn} MiniPiBot 想执行以下命令，需要你的确认：\n\n💻 ${display}\n\n${ICON.warn} 标记原因：${reason}\n\n`
		+ `1️⃣ ✅ 仅本次执行：/approve\n`
		+ `2️⃣ 🔁 本会话放行该命令：/approve session\n`
		+ `3️⃣ ♾️ 永久放行：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}

/** 脚本审批卡：bash 围栏展示脚本主体（截断）+ Hermes 式风险理由；审批后由宿主创建脚本文件执行。 */
const MAX_SCRIPT_DISPLAY = 600;
const SCRIPT_WHY = "shell 脚本是任意执行面——可创建子进程、修改文件，不经命令级白名单审查；本次批准仅对这一份脚本一次性生效。";
function scriptApprovalCard(script: string, isRepair = false, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS): string {
	const fence = (() => { const longestRun = (script.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2); return "`".repeat(longestRun + 1); })();
	const body = script.length > MAX_SCRIPT_DISPLAY ? script.slice(0, MAX_SCRIPT_DISPLAY) + `\n…（脚本过长，仅显示前 ${MAX_SCRIPT_DISPLAY} 字符；批准后按完整脚本执行）` : script;
	const reason = why ?? SCRIPT_WHY;
	const header = isRepair ? `${ICON.warn} 请审核修订后的脚本：` : `${ICON.warn} MiniPiBot 想执行以下脚本，需要你的确认：`;
	return `${header}\n\n${fence}bash\n${body}\n${fence}\n\n${ICON.warn} 标记原因：${reason}\n\n`
		+ `1️⃣ ✅ 仅本次执行：/approve\n`
		+ `2️⃣ 🔁 本会话放行该脚本：/approve session\n`
		+ `3️⃣ ♾️ 永久放行：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}

/**
 * Hermes 式三级命令审批（管理员单聊）：
 * 白名单外命令不执行，转为本轮审批卡；下一轮 /approve（一次）/ session（会话内同命令免批）/
 * always（持久化 approvals.json）后才运行，/deny 或超时（默认 60s，fail-closed）取消。
 * 敏感目标与硬拒清单在 bash 分类层先行拒绝，永远不可经审批放行。
 */
export class ApprovalGate {
	private readonly options: ApprovalGateOptions;
	private readonly pending = new Map<string, PendingCommand>();
	/** 最近一次被 sweep 超时清除的 pending 时间（chatKey → 清除时刻），供 /approve 落空时给解释性文案。 */
	private readonly lastExpired = new Map<string, number>();
	private readonly sessionOk = new Map<string, Map<string, number>>();
	private readonly active = new Set<Promise<string>>();
	private always: string[] | undefined;

	constructor(options: ApprovalGateOptions) { this.options = options; }

	private now(): number { return this.options.now?.() ?? Date.now(); }

	private alwaysPath(): string { return path.join(this.options.stateDir, "approvals.json"); }

	private loadAlways(): string[] {
		if (this.always) return this.always;
		let commands: string[] = [];
		try {
			const doc = readConfigObjectSafe(this.alwaysPath()) as { commands?: unknown };
			if (Array.isArray(doc.commands)) {
				commands = doc.commands.filter((item): item is string => typeof item === "string")
					.slice(0, this.options.maxAlways ?? DEFAULT_MAX_ALWAYS);
			}
		} catch { /* 缺失或损坏按空处理 */ }
		this.always = commands;
		return commands;
	}

	private saveAlways(): void {
		writeJsonAtomic(this.alwaysPath(), { commands: this.always ?? [] });
	}

	private track(work: Promise<string>): Promise<string> {
		this.active.add(work);
		void work.then(() => this.active.delete(work), () => this.active.delete(work));
		return work;
	}

	/**
	 * bash 白名单未命中时调用：返回审批卡文本（本轮不执行），或 null 表示
	 * 该命令已在会话/永久作用域放行、可直接执行。
	 */
	async request(meta: ApprovalMessage, command: string, opts?: { kind?: "command" | "script"; goal?: string; why?: string }): Promise<string | null> {
		if (!this.options.isAllowed(meta)) return `${ICON.deny} 仅管理员可使用命令审批。`;
		const kind = opts?.kind ?? "command";
		const normalized = kind === "script" ? normalizeScript(command) : normalizeCommand(command);
		if (!normalized) return null;
		if (this.loadAlways().includes(normalized)) return null;
		const sessionExpiry = this.sessionOk.get(meta.chatKey)?.get(normalized);
		if (sessionExpiry !== undefined && sessionExpiry > this.now()) return null;
		await this.sweep();
		// 覆盖语义（2026-12 修复）：模型总在最新意图上请求批准——新请求直接替换旧 pending。
		// 旧行为（新请求被「已有待批准」拒）导致用户 /approve 批到旧命令、或旧超时清后落空
		//「没有待批准」，且模型不知道 pending 里是什么而反复重提。
		const superseded = this.pending.get(meta.chatKey);
		if (superseded) {
			log.info("[approval] superseded pending", { chatKey: meta.chatKey, old: superseded.command.slice(0, 120), kind: superseded.kind });
			this.pending.delete(meta.chatKey);
		}
		const expires = this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS);
		this.pending.set(meta.chatKey, { command: normalized, kind, expires, goal: opts?.goal });
		const ttl = this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
		return kind === "script" ? scriptApprovalCard(normalized, false, opts?.why, ttl) : approvalCard(normalized, opts?.why, ttl);
	}

	/** 处理 /approve、/approve session|always、/deny、/approvals list|clear；其余返回 null 走正常路由。
	 * 2026-12 修复（审批断链）：放行执行结果此前只作为直答回复发给用户——模型不知道已批准、拿不到
	 * 输出，多步任务在每次审批处断链（用户须手动「继续」且模型仍看不到结果）。现放行/拒绝以
	 * continueWith 回流，serve 将其注入模型会话续轮；管理性直答（list/clear/落空/超时）不触发续轮。 */
	async handleText(meta: ApprovalMessage, text: string): Promise<ApprovalReply | null> {
		const input = text.trim();
		if (!input.startsWith("/")) return null;
		if (!this.options.isAllowed(meta)) return null;
		const match = /^\/approve(?<scope> session| always)?$|^\/deny$|^\/approvals(?:\s+(?<sub>list|clear))?$/i.exec(input);
		if (!match) return null;
		if (input.toLowerCase().startsWith("/approvals")) {
			return { reply: this.handleApprovalsList((match.groups?.sub ?? "list").toLowerCase()) };
		}
		const pending = this.pending.get(meta.chatKey);
		if (input.toLowerCase() === "/deny") {
			if (!pending) return { reply: `${ICON.info} 当前没有待批准的命令。` };
			this.pending.delete(meta.chatKey);
			const label = pending.kind === "script" ? "脚本" : "命令";
			return {
				reply: `${ICON.ok} 已取消该命令，未执行。`,
				continueWith: `[系统] 用户拒绝了该${label}的执行（未运行）：\n${pendingDisplay(pending)}`,
			};
		}
		if (!pending) {
			// sweep（60s sweeper）已清过期 pending：用户晚于 TTL 回复时给解释性文案（2026-12 修复）。
			const expiredAt = this.lastExpired.get(meta.chatKey);
			if (expiredAt !== undefined && this.now() - expiredAt < 10 * 60_000) {
				return { reply: `${ICON.warn} 该审批已超时自动取消（${Math.round((this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) / 1000)} 秒内未批准），命令未执行。请重新发起命令后再批准。` };
			}
			return { reply: `${ICON.info} 当前没有待批准的命令。` };
		}
		if (this.now() >= pending.expires) {
			this.pending.delete(meta.chatKey);
			return { reply: `${ICON.warn} 批准已超时（${Math.round((this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) / 1000)} 秒），命令未执行。请重新发起命令后再批准。` };
		}
		this.pending.delete(meta.chatKey);
		const scope = (match.groups?.scope ?? "").trim().toLowerCase();
		if (scope === "session") {
			const map = this.sessionOk.get(meta.chatKey) ?? new Map<string, number>();
			map.set(pending.command, this.now() + (this.options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS));
			this.sessionOk.set(meta.chatKey, map);
		} else if (scope === "always") {
			const list = this.loadAlways();
			if (!list.includes(pending.command)) {
				list.push(pending.command);
				while (list.length > (this.options.maxAlways ?? DEFAULT_MAX_ALWAYS)) list.shift();
				this.saveAlways();
			}
		}
		// 审批结果回流（2026-12 修复）：执行回执发用户的同时，以 [系统] 消息携带命令与完整输出
		// 回流模型会话——serve 据此自动续轮，模型据此继续原任务（含失败/诊断/修订卡文本）。
		const executed = await this.track(this.run(meta, pending));
		return {
			reply: executed,
			continueWith: `[系统] 用户已批准执行（${scopeLabel(scope)}）：\n${pendingDisplay(pending)}\n\n执行结果：\n${executed}`,
		};
	}

	private handleApprovalsList(sub: string): string {
		if (sub === "clear") {
			const count = this.loadAlways().length;
			this.always = [];
			this.saveAlways();
			return `${ICON.ok} 已清空永久放行列表（原 ${count} 条）。`;
		}
		const list = this.loadAlways();
		if (!list.length) return `${ICON.info} 永久放行列表为空。`;
		// 条目可能是命令或脚本（脚本可能很长），列表展示截断。
		const render = (entry: string): string =>
			entry.length > 120 ? `${entry.slice(0, 120)}…` : entry;
		return `${ICON.note} 永久放行 ${list.length} 条：\n${list.map((entry) => `- ${render(entry)}`).join("\n")}`;
	}

	private async run(meta: ApprovalMessage, pending: PendingCommand): Promise<string> {
		const { command, kind } = pending;
		try {
			if (kind !== "script" || !this.options.executeScript) return await this.options.execute(command);
			const result = await this.options.executeScript(command);
			if (typeof result === "string") return result;
			if (result.status !== "failed" && result.status !== "timeout") return result.text;
			return await this.repairAfterFailure(meta, pending, result);
		} catch (error) {
			return `${ICON.error} ${kind === "script" ? "脚本" : "命令"}执行失败：${(error as Error).message.slice(0, 240)}`;
		}
	}

	private async repairAfterFailure(meta: ApprovalMessage, pending: PendingCommand, failure: ShellScriptResult): Promise<string> {
		const repair = this.options.repairScript;
		if (!repair) return failure.text;
		const attempts = pending.repairs ?? 0;
		if (attempts >= MAX_SCRIPT_REPAIRS) return `${failure.text}\n\n已达到本次脚本修订上限，请根据错误确认仍需处理的问题。`;
		try {
			const { diagnosis, script } = await repair(pending.command, failure, pending.goal);
			const diagnostic = `${failure.text}\n\n${ICON.info} 诊断：${diagnosis}`;
			const revised = script?.trim();
			if (!revised || revised === pending.command || revised.length > MAX_SCRIPT_CHARS) return diagnostic;
			await this.sweep();
			if (!this.options.isAllowed(meta) || this.pending.has(meta.chatKey)) {
				return `${diagnostic}\n暂时无法提交修订脚本，请先处理待批事项或确认当前权限。`;
			}
			const expires = this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS);
			this.pending.set(meta.chatKey, { ...pending, command: revised, expires, repairs: attempts + 1 });
			return `${diagnostic}\n\n${scriptApprovalCard(revised, true)}`;
		} catch (error) {
			log.warn("[approval] 脚本诊断失败:", error);
			return `${failure.text}\n\n${ICON.warn} 自动诊断暂不可用，请根据错误信息确认执行环境。`;
		}
	}

	async sweep(): Promise<void> {
		for (const [chatKey, pending] of this.pending) {
			if (pending.expires <= this.now()) {
				this.pending.delete(chatKey);
				this.lastExpired.set(chatKey, this.now());
			}
		}
		for (const [chatKey, map] of this.sessionOk) {
			for (const [command, expires] of map) {
				if (expires <= this.now()) map.delete(command);
			}
			if (!map.size) this.sessionOk.delete(chatKey);
		}
	}

	async close(): Promise<void> {
		await Promise.allSettled(this.active);
		this.pending.clear();
	}

	/** /clear 联动：丢弃全部 pending（会话清空后模型上下文已失，残留审批卡必落空）。 */
	clear(): void {
		const dropped = this.pending.size;
		this.pending.clear();
		this.lastExpired.clear();
		if (dropped) log.info("[approval] cleared with sessions", { dropped });
	}
}
