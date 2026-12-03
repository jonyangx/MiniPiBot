import path from "node:path";
import { readConfigObjectSafe, writeJsonAtomic } from "../config/config-files.ts";
import { readRuntimeSection, updateRuntimeSection } from "../config/runtime-config.ts";
import { spillResult } from "../infra/spillover.ts";
import { MAX_SCRIPT_CHARS, type ScriptRepair, type ShellScriptResult } from "../../tools/script-shell.ts";
import { commandScopeMatches } from "../../tools/bash.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";

export interface ApprovalMessage {
	chatKey: string;
	fromUserid: string;
	isGroup: boolean;
}

/**
 * 审批结局事件（R1，BRD-001）：四类结局（执行/拒绝/超时/被替换）发生时回调宿主，
 * 由宿主把摘要写入对应 chatKey 的会话上下文——治「模型认知停留在等待批准」的结构性漂移。
 */
export interface ApprovalOutcomeEvent {
	chatKey: string;
	kind: "executed" | "denied" | "expired" | "superseded";
	/** 待批内容形态（命令/脚本/挂载授权/任务工作单）。 */
	pendingKind: "command" | "script" | "mount" | "task";
	/** 待批内容摘要（命令文本或脚本首段，截断）。 */
	command: string;
	/** executed 时：执行回执摘要（截断）。 */
	result?: string;
}

export interface ApprovalGateOptions {
	stateDir: string;
	isAllowed: (meta: ApprovalMessage) => boolean;
	/** 执行已批准的命令并返回格式化回执（运行方注入：超时/截断/退出码语义由运行方定义）。
	 *  BRD-009 R3：可返回 ExecutedReply 双形态——用户直答与模型侧回执分离；纯 string 向后兼容。 */
	execute: (command: string) => Promise<string | ExecutedReply>;
	/** 执行已批准的 shell 脚本（run_shell_script 路径：宿主创建临时脚本文件并执行）；未注入时脚本审批回退 execute。 */
	executeScript?: (script: string) => Promise<ShellScriptResult | string>;
	repairScript?: ScriptRepair;
	/** R2：宿主直推审批卡到通道（绕过模型转述）；未注入时回退模型转述（卡片作为工具结果返回）。 */
	push?: (chatKey: string, text: string) => Promise<void> | void;
	/** R1：审批结局回调——宿主据此把结局摘要注入模型会话（approvalOutcomeNote 生成注入文本）。 */
	onOutcome?: (event: ApprovalOutcomeEvent) => void;
	/** BRD-009 R4：审批卡回执文案按唤醒开关如实描述（读点每次取值——热加载切换即时反映）；未注入按开（默认）。 */
	resumeNotify?: () => boolean;
	/** BRD-004 R3：挂载授权判定——request() 短路（静态/动态/持久授权已覆盖该目录时不出卡直接放行）。 */
	mountGranted?: (host: string) => boolean;
	/** BRD-004 R3：挂载授权生效回调（审批通过后宿主记录动态/持久授权）并返回确认文案。 */
	executeMount?: (mount: { command: string; mode: "ro" | "rw"; scope: "once" | "session" | "always" }) => Promise<string>;
	/** BRD-005 R1：任务工作单批准回调（宿主编排器启动整单执行）；command = 工作单 id。 */
	executeTask?: (taskId: string) => Promise<string>;
	now?: () => number;
	pendingTtlMs?: number;
	sessionTtlMs?: number;
	maxAlways?: number;
}

/** 待批内容形态（command/script/mount/task）。 */
type PendingKind = "command" | "script" | "mount" | "task";

interface PendingCommand {
	command: string;
	kind: PendingKind;
	/** mount：请求的权限模式。 */
	mode?: "ro" | "rw";
	/** 批准时记录的作用域（run 阶段传给 executeMount：once/session/always）。 */
	scope?: string;
	expires: number;
	/** 本次 pending 实际使用的 TTL（BRD-012：审阅卡可携带单次 TTL；超时文案与 sweep 不再猜实例默认）。 */
	ttlMs?: number;
	goal?: string;
	repairs?: number;
	test?: (result: ShellScriptResult) => Promise<string>;
}

/** 审批历史（R6）：每 chatKey 最近一次结局，供 /approve//deny 落空时给带原因的解释文案。 */
interface OutcomeRecord {
	kind: ApprovalOutcomeEvent["kind"];
	command: string;
	at: number;
}

/** 待批准 TTL：企微对话节奏（读卡→决策→输入）下 60s 太紧（用户在 60~120s 回复时 pending 已被 60s sweeper 清掉，
 * 落入「当前没有待批准」无解释文案——2026-12 修复）；默认 5 分钟，fail-closed 方向不变（不批不执行）。 */
const DEFAULT_PENDING_TTL_MS = 300_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_ALWAYS = 100;
const MAX_COMMAND_DISPLAY = 400;
const MAX_SCRIPT_REPAIRS = 2;

function normalizeCommand(command: string): string {
	return command.trim().replace(/\s+/g, " ").slice(0, 2048);
}

/** 脚本保持换行/缩进（shell 语义），仅去首尾空白并截断到工具同款上限。 */
function normalizeScript(script: string): string {
	return script.trim().slice(0, MAX_SCRIPT_CHARS);
}

/** 审批历史容量上限（每 chatKey 一条，LRU 式覆盖最旧）。 */
const MAX_HISTORY = 256;

/** BRD-009 R3：审批执行回执双形态——用户直答与模型侧回执分离（溢出落盘时模型侧换桩）。 */
export interface ExecutedReply {
	/** 用户直答（/approve 的返回值；形态与历史一致：内联截 2 万字符）。 */
	reply: string;
	/** 模型侧回执（结局 note 用）；缺省 = reply（emit 截断链照旧）。 */
	modelResult?: string;
}

/**
 * BRD-009 R3：审批执行回执格式化（execute 的成功/失败共用）。
 * reply 保持历史形态不变（R3：用户侧已有 2 万内联，够读）；输出超溢出阈值
 * （MINIPIBOT_TOOL_RESULT_MAX_CHARS）时全文落盘 <stateDir>/tmp/spillover/，模型侧
 * 换紧凑桩（路径 + 首尾 400 字符预览 + cat 提示——chat 会话无 read 工具）；
 * 阈值内不落盘（无谓不写 SD），modelResult 留空走既有 emit 截断链。
 */
export function formatExecutedReply(opts: {
	command: string;
	/** 完整输出（未截断；空串 = 无输出）。 */
	output: string;
	ok: boolean;
	/** 失败原因（ok=false 时的状态行内容）。 */
	reason?: string;
	stateDir: string;
	/** 溢出阈值（MINIPIBOT_TOOL_RESULT_MAX_CHARS）。 */
	maxChars: number;
}): ExecutedReply {
	const statusLine = opts.ok
		? `${ICON.ok} 已执行：${opts.command}`
		: `${ICON.error} 命令执行失败（${opts.reason ?? "未知错误"}）：`;
	const reply = `${statusLine}\n\n${opts.output ? opts.output.slice(0, 20_000) : "（无输出）"}`;
	const spill = spillResult({
		stateDir: opts.stateDir,
		tool: "approval",
		output: opts.output,
		maxChars: opts.maxChars,
		previewChars: 400,
		hint: "可用白名单只读命令（cat / head / tail）按该路径分页查看全文",
	});
	return { reply, modelResult: spill ? `${statusLine}\n\n${spill.stub}` : undefined };
}

/** R2：卡片直推后的工具结果回执——模型知情但不再转述卡片内容，也不重复提交。 */
function approvalAck(command: string, kind: PendingKind, wakeup: boolean): string {
	const label = kind === "script" ? "脚本" : kind === "mount" ? "目录挂载授权" : kind === "task" ? "任务工作单" : "命令";
	const display = command.replaceAll("`", "'").slice(0, 120);
	const sync = wakeup
		? `处理结果（授权生效/执行回执/取消/超时）会以系统通知注入你的会话，并在通知到达时自动唤醒你一轮——届时请当轮直接给出执行结论（成功/失败/输出要点），不要等待用户催促，也不要先处理无关话题。`
		: `处理结果（授权生效/执行回执/取消/超时）会以系统通知注入你的会话（随下一条用户消息生效），届时请直接给出执行结论。`;
	return `${ICON.queue} 审批卡已直接发送给用户，等待处理：${label} \`${display}\`。` +
		`用户会回复 /approve（仅本次）、/approve session、/approve always 或 /deny；${sync}` +
		`在收到结果前请勿重复提交该请求，也不要在回复中重复完整审批卡内容；用户问到其他事可正常处理。`;
}

/** 相对时间（落空文案用）：刚敿/N 分钟前/N 小时前/N 天前。 */
function relativeTime(deltaMs: number): string {
	const s = Math.max(0, Math.round(deltaMs / 1000));
	if (s < 60) return "刚敿";
	if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
	if (s < 86_400) return `${Math.round(s / 3600)} 小时前`;
	return `${Math.round(s / 86_400)} 天前`;
}

/**
 * R1：审批结局 → 注入模型会话的摘要文本（宿主 serve 接线 onOutcome → router.note）。
 * 明确告诉模型结局与行为约束（不重提、不声称等待批准），治「模型认知停留在等待批准」的漂移。
 * BRD-009 R4：executed/expired 分支带输出纪律（唤醒当轮直接给结论——治「回执注入轮先做别的事」）；
 * BRD-009 R3：回执含溢出落盘路径时附 cat 提示（chat 会话无 read 工具）。
 */
export function approvalOutcomeNote(event: ApprovalOutcomeEvent): string {
	const what = `你此前请求审批的${event.pendingKind === "script" ? "脚本" : event.pendingKind === "mount" ? "目录挂载授权" : event.pendingKind === "task" ? "任务工作单" : "命令"}（\`${event.command.replaceAll("`", "'").slice(0, 120)}\`）`;
	switch (event.kind) {
		case "executed": {
			const detail = (event.result ?? "（无输出）").replaceAll("`", "'");
			const spillHint = event.result?.includes("tmp/spillover/")
				? "回执含溢出落盘路径——可用白名单只读命令（cat / head / tail）按路径分页查看全文后再下结论。" : "";
			return `${what}已被用户批准并已执行。回执摘要：${detail.slice(0, 1400)}。` +
				`${spillHint}请基于该回执当轮直接给出执行结论（成功/失败/输出要点），不要先处理无关话题，也不要等待用户催促；不要重复提交或重新执行该请求，也不要声称仍在等待批准。`;
		}
		case "denied":
			return `${what}已被用户取消（/deny），未执行。除非用户明确要求，否则不要再次提交同一请求。`;
		case "expired":
			return `${what}已因超时自动取消（用户未在限期内回复 /approve），未执行。请本轮直接告知用户审批已超时取消；若仍需完成该任务，待用户确认后再重新发起。`;
		case "superseded":
			return `${what}已被你的新审批请求替换，旧请求未执行，无需再关注。`;
	}
}

/**
 * BRD-009 R2：结局分类唤醒策略——executed（command/script/mount）与 expired 触发续跑；
 * task（编排启动 ack，宿主编排器自推进，见 BRD-009 D7）/denied（用户自己取消，知情）/
 * superseded（新卡已替换，describePending 覆盖感知）仅被动 note。
 */
export function shouldResumeOnApproval(event: ApprovalOutcomeEvent): boolean {
	return event.kind === "expired" || (event.kind === "executed" && event.pendingKind !== "task");
}

function approvalCard(command: string, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string): string {
	const display = command.replaceAll("`", "'").slice(0, MAX_COMMAND_DISPLAY);
	const reason = why ?? "白名单未命中（命令审批模式已开启）";
	const header = supersededNote ? `${supersededNote}\n\n` : "";
	return `${header}${ICON.warn} MiniPiBot 想执行以下命令，需要你的确认：\n\n💻 ${display}\n\n${ICON.warn} 标记原因：${reason}\n\n`
		+ `1️⃣ ✅ 仅本次执行：/approve\n`
		+ `2️⃣ 🔁 本会话放行该命令：/approve session\n`
		+ `3️⃣ ♾️ 永久放行：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}

/**
 * BRD-004 R3 挂载授权卡：目标目录 + 权限模式 + 标记原因 + 三级作用域。
 * always 持久化 sandbox-grants.json（与命令 approvals.json 分离）；敏感遮蔽不因授权失效。
 */
function mountApprovalCard(host: string, mode: "ro" | "rw", why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string): string {
	const reason = why ?? "编码沙箱外目录访问需显式授权：沙箱内可见文件系统由挂载表决定，目录内敏感文件始终遮蔽（授权不豁免遮蔽）";
	const header = `${ICON.warn} MiniPiBot 请求为编码沙箱挂载外部目录，需要你的确认：\n\n📁 ${host}（沙箱内 ${mode === "rw" ? "读写" : "只读"}）\n\n${ICON.warn} 标记原因：${reason}`;
	return `${supersededNote ? `${supersededNote}\n\n` : ""}${header}\n\n`
		+ `1️⃣ ✅ 仅本次：/approve\n`
		+ `2️⃣ 🔁 本会话放行该目录：/approve session\n`
		+ `3️⃣ ♾️ 永久授权（sandbox-grants.json）：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会挂载。`;
}

/** 脚本审批卡：bash 围栏展示脚本主体（截断）+ Hermes 式风险理由；审批后由宿主创建脚本文件执行。 */
const MAX_SCRIPT_DISPLAY = 600;
const SCRIPT_WHY = "shell 脚本是任意执行面——可创建子进程、修改文件，不经命令级白名单审查；本次批准仅对这一份脚本一次性生效。";
function scriptApprovalCard(script: string, isRepair = false, why?: string, ttlMs = DEFAULT_PENDING_TTL_MS, supersededNote?: string): string {
	const fence = (() => { const longestRun = (script.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2); return "`".repeat(longestRun + 1); })();
	const body = script.length > MAX_SCRIPT_DISPLAY ? script.slice(0, MAX_SCRIPT_DISPLAY) + `\n…（脚本过长，仅显示前 ${MAX_SCRIPT_DISPLAY} 字符；批准后按完整脚本执行）` : script;
	const reason = why ?? SCRIPT_WHY;
	const header = `${isRepair ? `${ICON.warn} 请审核修订后的脚本：` : `${ICON.warn} MiniPiBot 想执行以下脚本，需要你的确认：`}${supersededNote ? `\n\n${supersededNote}` : ""}`;
	return `${header}\n\n${fence}bash\n${body}\n${fence}\n\n${ICON.warn} 标记原因：${reason}\n\n`
		+ `1️⃣ ✅ 仅本次执行：/approve\n`
		+ `2️⃣ 🔁 本会话放行该脚本：/approve session\n`
		+ `3️⃣ ♾️ 永久放行：/approve always\n`
		+ `0️⃣ 🚫 取消：/deny\n\n`
		+ `⏱ ${Math.round(ttlMs / 1000)} 秒内未回复将自动取消，不会执行。`;
}
/* BRD-005：工作单一次性语义判定（scope 限制/作用域排除用）。 */
function kindOfPendingIsTask(pending: PendingCommand): boolean {
	return pending.kind === "task";
}

/**
 * Hermes 式三级命令审批（管理员单聊，BRD-001 重构）：
 * 白名单外命令不执行，转为本轮审批卡；下一轮 /approve（一次）/ session（会话内同命令免批）/
 * always（持久化 approvals.json）后才运行，/deny 或超时（默认 300s，fail-closed）取消。
 * 敏感目标与硬拒清单在 bash 分类层先行拒绝，永远不可经审批放行。
 *
 * BRD-001 补齐的四块：R2 审批卡由宿主经 push 直推通道（绕过模型转述，覆盖时附替换说明）；
 * R1 四类结局经 onOutcome 回调宿主注入模型会话（approvalOutcomeNote）；
 * R3 describePending 供宿主每轮注入 pending 感知；R6 审批历史使落空文案永有解释。
 */
export class ApprovalGate {
	private readonly options: ApprovalGateOptions;
	private readonly pending = new Map<string, PendingCommand>();
	/** 每 chatKey 最近一次审批结局（R6）：executed/denied/expired/superseded，供落空文案解释。 */
	private readonly history = new Map<string, OutcomeRecord>();
	private readonly sessionOk = new Map<string, Map<string, { expires: number; kind: PendingKind }>>();
	private readonly active = new Set<Promise<string>>();
	private always: string[] | undefined;

	constructor(options: ApprovalGateOptions) { this.options = options; }

	private now(): number { return this.options.now?.() ?? Date.now(); }

	private alwaysPath(): string { return path.join(this.options.stateDir, "approvals.json"); }

	/** BRD-006 R6：永久放行存 config.json approval.always（旧 approvals.json 已迁移）；启动迁移后此文件不再读。 */
	private loadAlways(): string[] {
		if (this.always) return this.always;
		const doc = readRuntimeSection<{ always?: unknown }>(this.options.stateDir, "approval", {});
		const commands = Array.isArray(doc.always) ? doc.always.filter((c): c is string => typeof c === "string") : [];
		this.always = commands.slice(0, this.options.maxAlways ?? DEFAULT_MAX_ALWAYS);
		return commands;
	}

	/** BRD-006 R6：写回 config.json 运行段（重读全文件 → 只改 approval.always → 原子写回，运营者键不丢）。 */
	private saveAlways(): void {
		updateRuntimeSection(this.options.stateDir, "approval", (current) => {
			const base = (current && typeof current === "object" && !Array.isArray(current)
				? { ...(current as Record<string, unknown>) } : {});
			base.always = this.always ?? [];
			return base;
		});
	}

	private track(work: Promise<string>): Promise<string> {
		this.active.add(work);
		void work.then(() => this.active.delete(work), () => this.active.delete(work));
		return work;
	}

	/** 记录结局（R6 落空文案用）+ 回调宿主（R1 会话回注用）；回调异常不影响审批流。 */
	private emit(chatKey: string, kind: ApprovalOutcomeEvent["kind"], pending: PendingCommand, result?: string): void {
		this.history.delete(chatKey);
		this.history.set(chatKey, { kind, command: pending.command, at: this.now() });
		while (this.history.size > MAX_HISTORY) this.history.delete(this.history.keys().next().value!);
		try {
			this.options.onOutcome?.({
				chatKey, kind, pendingKind: pending.kind,
				command: pending.command.slice(0, 160), result: result?.slice(0, 1500),
			});
		} catch (err) {
			log.warn("[approval] outcome callback failed:", (err as Error).message);
		}
	}

	private async safePush(chatKey: string, text: string): Promise<void> {
		try { await this.options.push?.(chatKey, text); }
		catch (err) { log.warn("[approval] push card failed:", (err as Error).message); }
	}

	/** 作用域匹配（R4）：命令走规范化匹配（同意图微变体不重复出卡），脚本仍精确匹配。 */
	private scopeGranted(chatKey: string, kind: PendingKind, normalized: string): boolean {
		// BRD-005：工作单不可作用域化（一次性计划批准，无 session/always 语义）。
		if (kind === "task") return false;
		const always = this.loadAlways();
		if (always.includes(normalized)) return true;
		// approvals.json 无 kind 字段：多行条目是脚本（只精确匹配），单行条目是命令（可规范化匹配）。
		if (kind === "command" && always.some((entry) => !entry.includes("\n") && commandScopeMatches(entry, normalized))) return true;
		for (const [entry, grant] of this.sessionOk.get(chatKey) ?? []) {
			if (grant.expires <= this.now() || grant.kind !== kind) continue;
			if (kind === "script" ? entry === normalized : commandScopeMatches(entry, normalized)) return true;
		}
		return false;
	}

	/**
	 * bash 白名单未命中 / 模型请求挂载授权 / 宿主提交任务工作单时调用：返回卡文本（本轮不执行），
	 * 或 null 表示已在会话/永久/挂载表作用域放行、可直接执行。
	 * R2：配置 push 时卡片由宿主直推通道（覆盖时附替换说明），工具结果改为简短回执，
	 * 避免模型转述失真；未配置 push 时回退旧路径（卡片作为工具结果由模型转述）。
	 * BRD-005：opts.card 为宿主自定义卡片主体（工作单卡等）——生命周期（TTL/直推/覆盖/结局）不变。
	 */
	async request(meta: ApprovalMessage, command: string, opts?: { kind?: PendingKind; goal?: string; why?: string; mode?: "ro" | "rw"; card?: string; ttlMs?: number }): Promise<string | null> {
		if (!this.options.isAllowed(meta)) return `${ICON.deny} 仅管理员可使用命令审批。`;
		const kind = opts?.kind ?? "command";
		const normalized = kind === "script" ? normalizeScript(command) : normalizeCommand(command);
		if (!normalized) return null;
		// BRD-004 R3：挂载请求先查宿主授权表（静态 sandbox.json + 动态/持久授权）——已覆盖即放行不出卡。
		if (kind === "mount") {
			if (this.options.mountGranted?.(normalized)) return null;
		} else if (this.scopeGranted(meta.chatKey, kind, normalized)) return null;
		await this.sweep();
		// 覆盖语义（2026-12 修复）：模型总在最新意图上请求批准——新请求直接替换旧 pending。
		// 旧行为（新请求被「已有待批准」拒）导致用户 /approve 批到旧命令、或旧超时清后落空
		//「没有待批准」，且模型不知道 pending 里是什么而反复重提。
		const superseded = this.pending.get(meta.chatKey);
		let supersededNote: string | undefined;
		if (superseded) {
			log.info("[approval] superseded pending", { chatKey: meta.chatKey, old: superseded.command.slice(0, 120), kind: superseded.kind });
			this.pending.delete(meta.chatKey);
			this.emit(meta.chatKey, "superseded", superseded);
			supersededNote = `${ICON.note} 注意：此审批卡已替换你之前的待批请求（${superseded.kind === "script" ? "脚本" : superseded.kind === "mount" ? "目录挂载授权" : "命令"}：\`${superseded.command.replaceAll("`", "'").slice(0, 120)}\`），旧请求不会执行。`;
		}
		// BRD-012 R4：发布审阅卡可携带单次 TTL（默认仍取 gate 实例 pendingTtlMs）。
		const ttlMs = opts?.ttlMs ?? this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS;
		const expires = this.now() + ttlMs;
		this.pending.set(meta.chatKey, { command: normalized, kind, mode: opts?.mode, expires, goal: opts?.goal, ttlMs });
		const ttl = ttlMs;
		const card = opts?.card
			// 宿主自定义卡片（工作单）：覆盖说明 + 卡片主体 + 统一 TTL 尾注（生命周期文案单点）。
			? `${supersededNote ? `${supersededNote}\n\n` : ""}${opts.card}\n\n⏱ ${Math.round(ttl / 1000)} 秒内未回复将自动取消，不会执行。`
			: kind === "script"
				? scriptApprovalCard(normalized, false, opts?.why, ttl, supersededNote)
				: kind === "mount"
					? mountApprovalCard(normalized, opts?.mode ?? "ro", opts?.why, ttl, supersededNote)
					: approvalCard(normalized, opts?.why, ttl, supersededNote);
		if (this.options.push) {
			await this.safePush(meta.chatKey, card);
			return approvalAck(normalized, kind, this.options.resumeNotify?.() ?? true);
		}
		return card;
	}

	/** A version trial always requires fresh approval of its exact script. */
	async requestScriptTrial(meta: ApprovalMessage, script: string, test: (result: ShellScriptResult) => Promise<string>): Promise<string> {
		if (!this.options.isAllowed(meta) || !this.options.executeScript) return `${ICON.deny} 当前会话无法审批脚本试跑。`;
		if (!script.trim() || script.length > MAX_SCRIPT_CHARS) return `${ICON.warn} 试跑脚本为空或超过长度上限。`;
		await this.sweep();
		if (this.pending.has(meta.chatKey)) return `${ICON.queue} 当前已有待审批事项。`;
		const expires = this.now() + (this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS);
		this.pending.set(meta.chatKey, { command: script.trim(), kind: "script", expires, test });
		return scriptApprovalCard(script.trim(), true);
	}

	/** 处理 /approve、/approve session|always、/deny、/approvals list|clear；其余返回 null 走正常路由。 */
	async handleText(meta: ApprovalMessage, text: string): Promise<string | null> {
		const input = text.trim();
		if (!input.startsWith("/")) return null;
		if (!this.options.isAllowed(meta)) return null;
		const match = /^\/approve(?<scope> session| always)?$|^\/deny$|^\/approvals(?:\s+(?<sub>list|clear))?$/i.exec(input);
		if (!match) return null;
		if (input.toLowerCase().startsWith("/approvals")) return this.handleApprovalsList((match.groups?.sub ?? "list").toLowerCase());
		const pending = this.pending.get(meta.chatKey);
		if (input.toLowerCase() === "/deny") {
			if (!pending) return this.missReply(meta.chatKey);
			this.pending.delete(meta.chatKey);
			this.emit(meta.chatKey, "denied", pending);
			return `${ICON.ok} 已取消该请求，未执行。`;
		}
		if (!pending) {
			// R6：落空文案永有解释（超时/已被处理/本就没有），取消 10 分钟窗口限制。
			return this.missReply(meta.chatKey);
		}
		if (this.now() >= pending.expires) {
			this.pending.delete(meta.chatKey);
			this.emit(meta.chatKey, "expired", pending);
			return `${ICON.warn} 批准已超时（${Math.round((pending.ttlMs ?? this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) / 1000)} 秒），命令未执行。请重新发起命令后再批准。`;
		}
		this.pending.delete(meta.chatKey);
		if (pending.test) return this.track(this.run(meta, pending));
		const scope = (match.groups?.scope ?? "").trim().toLowerCase();
		// BRD-005：工作单是一次性计划批准——session/always 作用域无意义，解释后保留 pending（用户仍可 /approve）。
		if (kindOfPendingIsTask(pending) && scope) {
			this.pending.set(meta.chatKey, pending);
			return `${ICON.info} 任务工作单是一次性计划批准：请直接回复 /approve（批准整单并开始执行）或 /deny（取消）。`;
		}
		if (scope === "session") {
			const map = this.sessionOk.get(meta.chatKey) ?? new Map<string, { expires: number; kind: PendingKind }>();
			map.set(pending.command, { expires: this.now() + (this.options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS), kind: pending.kind });
			this.sessionOk.set(meta.chatKey, map);
		} else if (scope === "always" && pending.kind !== "mount" && pending.kind !== "task") {
			// 挂载授权 always → sandbox-grants.json；工作单不可作用域化（上方已拦截，此为纵深）。
			// 挂载授权的 always 作用域不走 approvals.json（executeMount scope=always → sandbox-grants.json）。
			const list = this.loadAlways();
			if (!list.includes(pending.command)) {
				list.push(pending.command);
				while (list.length > (this.options.maxAlways ?? DEFAULT_MAX_ALWAYS)) list.shift();
				this.saveAlways();
			}
		}
		// 作用域随 pending 传给 run（挂载授权按作用域决定动态 TTL/持久化）。
		pending.scope = scope || "once";
		return this.track(this.run(meta, pending));
	}

	/** R6：/approve//deny 落空时给带原因的文案（依据最近一次审批结局），永不出现裸「没有待批准」。 */
	private missReply(chatKey: string): string {
		const record = this.history.get(chatKey);
		if (!record) {
			return `${ICON.info} 当前没有待批准的命令。bot 发出审批卡后，回复 /approve（或 /approve session|always、/deny）即可处理。`;
		}
		const display = record.command.replaceAll("`", "'").slice(0, 160);
		const ttl = Math.round((this.options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS) / 1000);
		const reason = ({
			executed: "已被你批准并执行完成，无需再次批准",
			denied: "已被你取消（/deny），未执行",
			expired: `已超时自动取消（${ttl} 秒内未批准），未执行；请让 bot 重新发起后再批准`,
			superseded: "已被更新的审批请求替换（旧请求未执行）",
		} as const)[record.kind];
		return `${ICON.warn} 当前没有待批准的命令。该会话最近一次审批请求（\`${display}\`）${reason}（${relativeTime(this.now() - record.at)}）。`;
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
		// BRD-009 R3：模型侧回执（execute 双形态时与用户直答分离）。
		let modelResult: string | undefined;
		try {
			let reply: string;
			if (kind === "task") {
				// BRD-005 R1：工作单批准——宿主编排器启动整单（异步编排，回执立即返回）。
				if (!this.options.executeTask) throw new Error("任务工作单未启用（需审批模式 + 通道形态）。");
				reply = await this.options.executeTask(command);
			} else if (kind === "mount") {
				// BRD-004 R3：挂载授权无执行段——宿主记录授权（once/session TTL、always 持久化）并返回确认。
				if (!this.options.executeMount) throw new Error("当前未启用编码沙箱，目录挂载授权不可用。");
				reply = await this.options.executeMount({ command, mode: pending.mode ?? "ro", scope: (pending.scope as "once" | "session" | "always") ?? "once" });
			} else if (kind !== "script" || !this.options.executeScript) {
				const raw = await this.options.execute(command);
				const executedReply = typeof raw === "string" ? { reply: raw } : raw;
				reply = executedReply.reply;
				modelResult = executedReply.modelResult;
			} else {
				const result = await this.options.executeScript(command);
				if (pending.test) {
					if (typeof result === "string") reply = `${ICON.warn} 脚本试跑执行器未返回可验证状态。`;
					else reply = await pending.test(result);
				} else {
					reply = typeof result === "string" ? result
						: result.status !== "failed" && result.status !== "timeout" ? result.text
						: await this.repairAfterFailure(meta, pending, result);
					// 脚本输出在 runShellScript 源头已截 2 万字符（< 默认溢出阈值）——不落盘，modelResult 留空。
				}
			}
			// R1：结局回注——无论成败，让模型知道审批已处理完，不再重提/声称等待批准。
			this.emit(meta.chatKey, "executed", pending, modelResult ?? reply);
			return reply;
		} catch (error) {
			const reply = `${ICON.error} ${kind === "script" ? "脚本" : kind === "task" ? "任务工作单" : "命令"}执行失败：${(error as Error).message.slice(0, 240)}`;
			this.emit(meta.chatKey, "executed", pending, reply);
			return reply;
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
				// R3：无法提交修订时附 pending 摘要——模型不再「盲」（不知道 pending 是什么）。
				const pendingNote = this.pending.has(meta.chatKey) ? `\n${this.describePending(meta.chatKey) ?? ""}` : "";
				return `${diagnostic}\n暂时无法提交修订脚本，请先处理待批事项或确认当前权限。${pendingNote}`;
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
				this.emit(chatKey, "expired", pending);
			}
		}
		for (const [chatKey, map] of this.sessionOk) {
			for (const [command, grant] of map) {
				if (grant.expires <= this.now()) map.delete(command);
			}
			if (!map.size) this.sessionOk.delete(chatKey);
		}
	}

	/** R3：pending 感知——宿主在每轮 LLM 输入前注入；无 pending 返回 undefined。 */
	describePending(chatKey: string): string | undefined {
		const pending = this.pending.get(chatKey);
		if (!pending) return undefined;
		const remaining = Math.max(0, Math.round((pending.expires - this.now()) / 1000));
		const display = pending.command.replaceAll("`", "'").slice(0, 120);
		return `${ICON.queue} 当前有一条待批审批等待用户处理：${pending.kind === "script" ? "脚本" : pending.kind === "mount" ? "目录挂载授权" : pending.kind === "task" ? "任务工作单" : "命令"} \`${display}\`，约 ${remaining} 秒后自动取消。` +
			`若用户本轮消息与此相关，请勿重复提交同一请求，可提醒用户回复 /approve；与此无关则正常回答用户的问题。`;
	}

	async close(): Promise<void> {
		await Promise.allSettled(this.active);
		this.pending.clear();
	}

	/** /clear 联动：丢弃全部 pending 与历史（会话清空后模型上下文已失，残留审批卡必落空）。 */
	clear(): void {
		const dropped = this.pending.size;
		this.pending.clear();
		this.history.clear();
		if (dropped) log.info("[approval] cleared with sessions", { dropped });
	}
}
