import { readableError } from "../infra/error-message.ts";
import fs from "node:fs";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { BotModel, TurnSession } from "../agent/session.ts";
import { isFailoverModel } from "../agent/session.ts";
import { channelTag, ICON } from "./ui.ts";
import type { CodingAccess, DocsAccess, OrcaCommandAccess, WebAccess } from "./router.ts";
import { THINKING_LEVELS, type AppConfig, type ThinkingLevelValue } from "../config/config.ts";
import { createPendingPairing, pairedAdmins } from "../config/pairing.ts";
import type { SkillReflection } from "./skill-reflection.ts";
import { solidifyInstalledSkill } from "./skill-reflection.ts";
import type { ProgressSink } from "./progress.ts";
import type { MemoryAdmin } from "./memory-admin.ts";
import { installSkill } from "./skill-install.ts";
import { REVIEW_USAGE } from "./code-review.ts";
import { appendOrcaLockHint } from "./coding-agent.ts";
import { createMemoryCommand } from "./memory-command.ts";
import { type CorrectionLearning } from "./correction-learning.ts";
import { type CommitmentTracker } from "./commitments.ts";
import { forgetEvolution, listEvolution } from "./evolution.ts";
import { soulPath } from "./soul.ts";
import type { SkillEvolution } from "./skill-evolution.ts";
import type { ApprovalGate } from "./approval.ts";
import { formatApprovalCommand } from "./approval-cards.ts";

/**
 * 命令注册表：宿主直答的斜杠命令（不经 LLM、单独成轮）。
 *
 * ChatRouter 只保留生命周期（串行/排队/屏障/TTL），命令的匹配与执行在此扩展——
 * 新增命令 = 实现 BotCommand 并注入 RouterOptions.commands，不再改 router 本体。
 *
 * 不进注册表的命令（各归其位，勿混）：
 * - `/update`、`/restart`：ops.ts 的 stage-0 门禁（连 SDK 会话都不建、不受轮超时约束），
 *   在 router.handle 之前由宿主拦截；
 * - `/exit`、`/quit`：终端 REPL 本地命令（src/cli/terminal-chat.ts TerminalChat）。
 */

/** 命令执行上下文：router 提供会话与状态访问，命令实现保持无内部状态、可独立单测。 */
export interface CommandContext {
	key: string;
	signal?: AbortSignal;
	/** BRD-035：轮次进度 sink（企微流式气泡 / 终端打印；命令长任务如 /code 引擎流式汇报）。 */
	onProgress?: ProgressSink;
	/** 本轮的会话（命令直答不经 LLM，但 /model 切换要改会话模型）。 */
	session: TurnSession;
	startNewSession?: () => Promise<boolean>;
	coding?: CodingAccess;
	web?: WebAccess;
	docs?: DocsAccess;
	/** BRD-039 R3：`/orca` 只读宿主命令访问（admin/operator 单聊注入）。 */
	orca?: OrcaCommandAccess;
	/** 会话形态：群聊共享会话，/model 切换影响全群——命令须自行门禁。 */
	isGroup: boolean;
	/** 共享模型目录（进程级 ModelRuntime；命令不另建 SDK runtime）。 */
	runtime?: Pick<ModelRuntime, "getModels" | "getModel">;
	/** minipibot 自己配置的模型列表；注入后 /models 只列配置、/model 只允许列表内切换。 */
	configuredModels?: () => Array<{ provider: string; id: string }>;
	/** per-key 已选模型（TTL 重建后 router 据此在重开的会话上恢复）。 */
	getSelectedModel(): BotModel | undefined;
	setSelectedModel(model: BotModel): void;
	/** 会话当前模型（未切换过时来自 session 本身）。 */
	currentModel(): BotModel | undefined;
	/** 会话切换模型（含能力探测与 persist:false）。 */
	switchModel(model: BotModel): Promise<void>;
	/** 发送者 userid（配对 / 门禁等按发送者判定时用）。 */
	fromUserid?: string;
	/** 会话当前思考档位（未选择时来自会话 / 配置默认）。 */
	currentThinking?(): string;
	/** 会话切换思考档位（SDK 按模型能力钳制）；返回实际生效档位。 */
	switchThinking?(level: ThinkingLevelValue): string;
	/** per-key 已选思考档位（TTL 重建后 router 据此恢复）。 */
	getSelectedThinking?(): ThinkingLevelValue | undefined;
	setSelectedThinking?(level: ThinkingLevelValue): void;
	/** 会话信任档位（admin/operator/all-users/none；供命令门禁判定「为什么我没有工具」）。 */
	trust?: string;
	/** 进程级会话统计（活跃会话数 / 排队消息总数）；注入后 /status 显示对应行。 */
	stats?: () => { sessions: number; pending: number };
	/** BRD-017 R2：持久会话索引的进程内累计（跨轮转/重启）；未注入或未记录返回 undefined。 */
	sessionUsage?: () => { tokens: number; cost: number } | undefined;
	/** 通道连接状态文案；注入后 /status 显示 Connected Platforms。 */
	platformStatus?: () => string;
	/** 应用版本文案（git 短哈希等）；注入后 /status 显示 Version 行。 */
	appVersion?: () => string;
	/** 编码沙箱形态文案（BRD-004 R6）；注入后 /status 显示 Sandbox 行（降级原因可见）。 */
	sandboxStatus?: () => string;
	/** BRD-013 R8：平台行文案（os/arch/服务后端/沙箱能力摘要）；注入后 /status 显示 Platform 行。 */
	platformLine?: () => string;
	/** 任务工作单状态文案（BRD-005 R6）；注入后 /status 显示 Tasks 行。 */
	tasks?: () => string;
	/** BRD-039 R4：Orca 编排桥状态行（仅启用时返回文案）。 */
	orcaStatus?: () => string | undefined;
	/** BRD-040 R8：在途 `/code` 任务摘要行（按 chatKey 隔离，仅在途非空时返回）。 */
	codingStatus?: (chatKey: string) => string | undefined;
	/** BRD-012 R7：自修流水线状态（/status Self-Repair 行）。 */
	selfRepairStatus?: () => string;
	/** BRD-015：Gateway 行（各协议监听地址与暴露数）；未注入则该行省略。 */
	gatewayStatus?: () => string;
	/** BRD-014：审批形态行（待批数量/任务信封/放行规则摘要）；未注入或全空时不显示。 */
	approvals?: (key: string) => string | undefined;
	/** BRD-011：本会话私有记忆的管理入口（单聊/终端才有；群聊与 trust=none 不注入）。 */
	memoryAdmin?: () => MemoryAdmin | undefined;
	memoryRouterStatus?: () => string;
	/** BRD-011 R4：历史检索访问（router 注入；未启用时 undefined）。 */
	history?: { search(chatKey: string, keyword: string, range?: { after?: number; before?: number }): Promise<string>; status(): string; clear(chatKey: string): Promise<string>; clearAll(): Promise<string> } | undefined;
	/** BRD-011 R5：记忆候选审阅；invalidateChat 供记忆改删/清除时作废待确认候选（防已删内容被确认写入）。 */
	candidates?: { list(chatKey: string): string; accept(chatKey: string, idOrIndex: string, editedText?: string): Promise<string>; reject(chatKey: string, idOrIndex: string): string; invalidateChat(chatKey: string): number } | undefined;
	/** BRD-011 R6：清除本范围派生历史（墓碑 + 派生索引；正本 JSONL 由 SDK 生命周期管理）。 */
	clearHistory?: () => Promise<string>;
	/** BRD-008 B（FR-8）：执行后端三元组（可用/生效/降级原因）；注入后 /status 显示 Backend 行。 */
	backendStatus?: () => Promise<string>;
	/**
	 * /status Model 行：failover 虚拟模型（BRD-020）包裹的主/回退模型展示名。
	 * BotRuntime 注册点解析一次注入（未注册故障转移时不注入——直接显示会话物理模型）。
	 */
	statusModels?: () => { primary: string; fallback: string } | undefined;
}

export interface BotCommand {
	/** 是否命中本命令（对 trim 后文本判定；调用方按注册顺序取第一个命中）。 */
	matches(text: string): boolean;
	/** true = 排序屏障：忙时排队不与普通消息合并成批，单独成轮直答。 */
	barrier: boolean;
	/** 命中后的宿主直答；返回文本作为本轮回复。 */
	execute(ctx: CommandContext, text: string): Promise<string>;
}

const CONFIG_HINT = "（配置：<stateDir>/models.json 或 minipibot setup）";
const GROUP_DENY = `${ICON.deny} 群聊不支持模型命令；请在与 bot 的单聊中使用 /models、/model。`;

function markCurrent(models: readonly { provider: string; id: string }[], current?: BotModel): string {
	return models
		.map((m) => `${m.provider}/${m.id}${current?.provider === m.provider && current.id === m.id ? " （当前）" : ""}`)
		.join("\n");
}

const fmtInt = (n: number): string => n.toLocaleString("en-US");

function fmtDate(ms: number): string {
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * /status Created/Last Activity 的数据源：会话管理器内存态（JSONL 续接/加载后即权威），
 * 不依赖转录文件存在（fresh 会话尚无文件时旧实现恒「未知」）：
 * - Created = session header.timestamp——会话创建时间，跨重启/轮转恒有；
 * - Last Activity = 活动分支最后一条 user/assistant 消息时间；尚无消息回退 header 时间
 *   （对齐 SDK buildSessionInfo 的 modified 回退链：lastActivity ?? headerTime ?? mtime）。
 */
function sessionTimes(sm: {
	getHeader?: () => { timestamp?: string } | null;
	getBranch?: () => Array<{ timestamp?: string; message?: { role?: unknown } }>;
}): { created: number | undefined; lastActivity: number | undefined } {
	const parse = (v: string | undefined): number | undefined => {
		if (!v) return undefined;
		const t = Date.parse(v);
		return Number.isNaN(t) ? undefined : t;
	};
	const created = parse(sm.getHeader?.()?.timestamp);
	let lastActivity = created;
	for (const entry of sm.getBranch?.() ?? []) {
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") continue;
		const t = parse(entry.timestamp);
		if (t !== undefined) lastActivity = t; // 分支按根→叶顺序，最后一条即最新
	}
	return { created, lastActivity };
}

interface UsageLike { totalTokens?: number; cost?: { total?: number } }

/** 生命周期累计：assistant 消息 usage 求和（totalTokens / cost.total）。 */
export function lifetimeUsage(session: TurnSession): { tokens: number; cost: number } {
	let tokens = 0;
	let cost = 0;
	for (const m of session.messages as Array<{ role?: string; usage?: UsageLike }>) {
		if (m.role !== "assistant") continue;
		tokens += m.usage?.totalTokens ?? 0;
		cost += m.usage?.cost?.total ?? 0;
	}
	return { tokens, cost };
}

/**
 * /status Model 行文案（单点，2026-12 整改）：
 * - 会话模型是 failover 虚拟模型（BRD-020 注册产物）→ 显示其包裹的主模型名，
 *   宿主注入解析结果时追加 ", fallback <回退模型名>"；
 * - 物理模型（含 /model 显式切换——显式切换即绕过转移）→ 直接显示该模型；
 * - 无法解析（虚拟模型但宿主未注入/无会话模型）→ unknown——绝不输出 minipibot/failover 占位字面量。
 */
export function formatStatusModelLine(
	model: BotModel | undefined,
	failover?: { primary: string; fallback: string },
): string {
	if (!isFailoverModel(model)) return model ? `${model.provider}/${model.id}` : "unknown";
	return failover ? `${failover.primary}, fallback ${failover.fallback}` : "unknown";
}

/**
 * /status：会话基本信息直答（对齐 pi CLI status 形态）。
 * 只读聚合，不变更任何状态——单聊群聊均可用（群聊显示的是共享会话的信息）。
 */
const statusCommand: BotCommand = {
	matches: (text) => /^\/status(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx) => {
		const session = ctx.session;
		let sessionId = "未知";
		let created = "未知";
		let lastActivity = "未知";
		try {
			const sm = session.sessionManager;
			sessionId = sm.getSessionId() || sessionId;
			// 会话创建/活动时间取自会话数据（header.timestamp + 分支消息时间），
			// 不依赖转录文件存在（fresh 会话尚无文件时也能给出真实时间）。
			const times = sessionTimes(sm);
			if (times.created !== undefined) created = fmtDate(times.created);
			if (times.lastActivity !== undefined) lastActivity = fmtDate(times.lastActivity);
			// 兜底：会话数据不可得（历史/异常形态）时退回转录文件 stat（旧行为）。
			if (times.created === undefined || times.lastActivity === undefined) {
				const file = sm.getSessionFile?.();
				if (file && fs.existsSync(file)) {
					const st = fs.statSync(file);
					if (times.created === undefined) created = fmtDate(st.birthtimeMs);
					if (times.lastActivity === undefined) lastActivity = fmtDate(st.mtimeMs);
				}
			}
		} catch {
			/* 会话元数据不可用时字段保持未知，不影响其余行 */
		}
		const model = ctx.getSelectedModel() ?? ctx.currentModel();
		const lines = [
			`${ICON.status} Session ID:  ${sessionId}`,
			`Created:     ${created}`,
			`Last Activity: ${lastActivity}`,
			`Model:       ${formatStatusModelLine(model, ctx.statusModels?.())}`,
		];
		const version = ctx.appVersion?.();
		if (version) lines.push(`Version:     ${version}`);
		const usage = session.getContextUsage?.();
		lines.push(usage && usage.tokens !== null && usage.tokens !== undefined
			? `Context:     ${fmtInt(usage.tokens)} / ${fmtInt(usage.contextWindow)} (${Math.round(usage.percent ?? 0)}%)`
			: "Context:     未知（本会话尚无 LLM 往返）");
		// BRD-017 R2：Lifetime 取「持久索引 ∪ transcript 求和」的最大者——索引跨轮转/重启连续
		// （transcript 求和在轮转后归零），transcript 求和覆盖索引 flush 前 60s 窗口内的最新轮。
		const lifetime = lifetimeUsage(session);
		const persisted = ctx.sessionUsage?.();
		const lifetimeTokens = Math.max(persisted?.tokens ?? 0, lifetime.tokens);
		const lifetimeCost = Math.max(persisted?.cost ?? 0, lifetime.cost);
		if (lifetimeTokens > 0) {
			lines.push(`Lifetime tokens billed: ${fmtInt(lifetimeTokens)}${lifetimeCost > 0 ? `（约 $${lifetimeCost.toFixed(2)}）` : ""}`);
		}
		const stats = ctx.stats?.();
		if (stats) lines.push(`会话: ${fmtInt(stats.sessions)} 个活跃 / ${fmtInt(stats.pending)} 条排队`);
		if (ctx.platformStatus) {
			lines.push("Connected Platforms:", `  ${ctx.platformStatus()}`);
		}
		if (ctx.platformLine) {
			lines.push(`Platform:    ${ctx.platformLine()}`);
		}
		if (ctx.sandboxStatus) {
			lines.push(`Sandbox:     ${ctx.sandboxStatus()}`);
		}
		if (ctx.tasks) {
			lines.push(`Tasks:       ${ctx.tasks()}`);
		}
		if (ctx.orca && ctx.orcaStatus) {
			const orcaLine = ctx.orcaStatus();
			if (orcaLine) lines.push(`Orca:        ${orcaLine}`);
		}
		if (ctx.coding && ctx.codingStatus) {
			const codingLine = ctx.codingStatus(ctx.key);
			if (codingLine) lines.push(`Coding:      ${codingLine}`);
		}
		if (ctx.selfRepairStatus) {
			lines.push(`Self-Repair: ${ctx.selfRepairStatus()}`);
		}
		// BRD-015：Gateway 对外服务网关（各协议监听地址与暴露数；未启用显示未启用）。
		if (ctx.gatewayStatus) {
			lines.push(`Gateway:     ${ctx.gatewayStatus()}`);
		}
		// BRD-014 R4/R7/R9：审批形态（待批/信封/规则——Smart Approve 可见性）。
		if (ctx.approvals) {
			const line = ctx.approvals(ctx.key);
			if (line) lines.push(`Approvals:   ${line}`);
		}
		// BRD-008 B（FR-8）：执行后端三元组（可用/生效/降级原因）。
		if (ctx.backendStatus) {
			try {
				lines.push(`Backend:     ${await ctx.backendStatus()}`);
			} catch {
				lines.push("Backend:     未知（探测失败）");
			}
		}
		return lines.join("\n");
	},
};

const newSessionCommand: BotCommand = {
	matches: (text) => text.trim() === "/new",
	barrier: true,
	execute: async (ctx) => {
		if (ctx.isGroup) return `${ICON.deny} 请在单聊中使用 /new。`;
		if (!await ctx.startNewSession?.()) return `${ICON.warn} 当前无法新建会话，请稍后重试。`;
		return "新会话已开始。";
	},
};

const codingDenied = `${ICON.deny} 编码工具仅在管理员单聊和本机终端中可用。`;

const workCommand: BotCommand = {
	matches: (text) => /^\/work(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		const alias = text.trim().slice("/work".length).trim();
		try { return alias ? ctx.coding.workspace.select(alias) : ctx.coding.workspace.status(); }
		catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

// BRD-025 R2：/code 子命令（status/diff/checkpoints/resume/cancel/rollback）。
// 与自由任务文本的兼容边界：子命令词后必须紧跟词边界；参数非任务 id 形态时
// 回落自由任务解析（如「/code diff 两个模块的性能差异」仍是 pi 编码任务）。
// 注意：body 已剥 "/code" 前缀（execute 内 slice），正则只匹配子命令词。
const CODE_SUBCOMMAND = /^(status|diff|checkpoints|resume|cancel|rollback)\b(?:\s+([\s\S]*))?$/i;
const CODE_SUB_USAGE = [
	"任务子命令：",
	"  /code status [任务id] — 查看最近（或指定）编码任务的恢复面",
	"  /code diff [任务id] — 逐文件变更对账（已确认/冲突/缺失/已还原）",
	"  /code checkpoints [任务id] — 检查点列表与回退可用性",
	"  /code rollback [任务id] <检查点> [--yes] — 回退预览；--yes 执行",
	"  /code resume [任务id] [--confirm] — 从已确认边界续跑（--confirm 确认漂移/未知副作用）",
	"  /code cancel <任务id> — 结束任务（不再续跑）",
].join("\n");

const codeCommand: BotCommand = {
	matches: (text) => /^\/code(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		const engines = ctx.coding.availableEngines?.() ?? ["pi", "claude", "agy"];
		const body = text.trim().slice("/code".length).trim();
		if (!body) return [
			`用法：/code [--bg] <任务>（${channelTag("pi")}）或 /code --engine <${engines.join("|")}> [--spec] [--bg] <任务>（claude 引擎 ${channelTag("claude")} 可加 --spec 进入规格流 ${channelTag("claude", "spec")}；--bg 后台异步执行秒回任务卡）`,
			CODE_SUB_USAGE,
			`需要后台异步 / 隔离分支 / 多任务并行？请用 /orca（${channelTag("orca")}，或直接说「用 orca 后台开发」）。`,
		].join("\n");
		const sub = CODE_SUBCOMMAND.exec(body);
		if (sub) {
			const [, verb, rawArg = ""] = sub;
			const arg = rawArg.replace(/--(?:confirm|yes)\b/gi, "").trim();
			const flags = { confirm: /--confirm\b/i.test(rawArg), yes: /--yes\b/i.test(rawArg) };
			if (!ctx.coding.taskCommand) return `${ICON.warn} 任务持久化入口未启用（编码面被关闭）。`;
			// 任务 id 形态校验：非 id 形态参数一律回落自由任务流（兼容「/code resume 重构 xx」
			// 「/code diff 两个模块的性能差异」这类任务文本；空参数/纯数字检查点号按子命令处理）。
			const first = arg.split(/\s+/)[0] ?? "";
			const idLike = arg === "" || /^(ct-[0-9a-z]+-[0-9a-f]+|[0-9]+)$/i.test(first);
			if (idLike) {
				try {
					return await ctx.coding.taskCommand(verb.toLowerCase(), arg, flags);
				} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
			}
			// 非 id 形态：落入下方自由任务解析（engine=pi 默认）。
		}
		// BRD-034/040：仅从前缀位置剥离 --spec / --bg（避免误删任务正文中的 --bg 字样）。
		let specFlag = false;
		let bgFlag = false;
		let rest = body;
		while (true) {
			const flag = /^--(spec|bg)(?=\s|$)\s*/i.exec(rest);
			if (!flag) break;
			if (flag[1]!.toLowerCase() === "spec") specFlag = true;
			else bgFlag = true;
			rest = rest.slice(flag[0].length);
		}
		const explicit = /^--engine(?:\s|=|$)/.test(rest);
		let engine = "pi";
		let task = rest;
		if (explicit) {
			const match = /^--engine(?:\s+|=)(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
			engine = match?.[1]?.toLowerCase() ?? "";
			let afterEngine = match?.[2]?.trim() ?? "";
			while (true) {
				const flag = /^--(spec|bg)(?=\s|$)\s*/i.exec(afterEngine);
				if (!flag) break;
				if (flag[1]!.toLowerCase() === "spec") specFlag = true;
				else bgFlag = true;
				afterEngine = afterEngine.slice(flag[0].length);
			}
			task = afterEngine.trim();
		}
		if (!engines.includes(engine)) return `可用引擎为 ${engines.join("、")}。`;
		if (!task) return "请在引擎名称后写明编码任务。";
		const spec = specFlag && engine === "claude";
		if (specFlag && engine !== "claude") {
			return `${ICON.warn} --spec 规格流仅 claude 引擎支持（当前引擎 ${engine}）。`;
		}
		if (spec && !ctx.coding.clarifyAvailable?.()) {
			return `${ICON.warn} --spec 需要交互确认通道（问题卡同步等待用户答复），当前会话不可用（需企微单聊推送通道或终端）。`;
		}
		if (bgFlag && ctx.coding.runBackground) {
			try {
				return await ctx.coding.runBackground(engine, task, { spec });
			} catch (error) {
				return `${ICON.warn} ${appendOrcaLockHint(readableError(error), Boolean(ctx.orca?.bridgeEnabled))}`;
			}
		}
		try {
			// BRD-035：onProgress 贯通（claude 引擎 assistant 文本/工具名 → WeCom 流式气泡 / 终端）。
			if (engine !== "pi") {
				const tag = spec ? channelTag("claude", "spec") : channelTag(engine);
				const out = await ctx.coding.executeExternal(engine, task, { signal: ctx.signal, spec, onProgress: ctx.onProgress });
				return out.includes(tag) ? out : `${ICON.agent} ${tag}\n\n${out}`;
			}
			// BRD-003 R2 方案 A：宿主直委派 pi_code_agent 子会话（不经主会话 LLM）。
			return ctx.coding.runPi ? await ctx.coding.runPi(task, { signal: ctx.signal, onProgress: ctx.onProgress }) : "Pi 编码会话未启用。";
		} catch (error) {
			return `${ICON.warn} ${appendOrcaLockHint(readableError(error), Boolean(ctx.orca?.bridgeEnabled))}`;
		}
	},
};
const orcaDenied = `${ICON.deny} Orca 编排命令仅在管理员单聊和本机终端中可用。`;

/**
 * BRD-039 R3：`/orca` 轻量只读命令（宿主直答，不经 LLM）。
 * 全部 orca skill 变更编排能力仍完整保留（自然语言 + `orca_exec` 审批卡）。
 */
const orcaCommand: BotCommand = {
	matches: (text) => /^\/orca(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.orca || ctx.isGroup) return orcaDenied;
		const body = text.trim().slice("/orca".length).trim();
		if (!body || /^(?:help|-h|--help)$/i.test(body)) return ctx.orca.help();
		if (/^status$/i.test(body)) return ctx.orca.status();
		const tasksMatch = /^tasks(?:\s+([\s\S]*))?$/i.exec(body);
		if (tasksMatch) return await ctx.orca.tasks(tasksMatch[1] ?? "");
		return `${ICON.warn} 未知子命令 /orca ${body.split(/\s+/)[0]}\n${ctx.orca.help()}`;
	},
};

const reviewCommand: BotCommand = {
	matches: (text) => /^\/review(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		if (!ctx.coding.review) return `${ICON.warn} 评审入口未启用（编码面被关闭）。`;
		const target = text.trim().slice("/review".length).trim();
		if (target === "--help" || target === "-h") return REVIEW_USAGE;
		try {
			return await ctx.coding.review(target, { signal: ctx.signal });
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

/**
 * /experience：编码经验管理（BRD-027 宿主直答，不经 LLM）。
 * 无参 = 候选与已接受条目分别呈现；accept <序号> [修改内容] 接受（可修正）；reject 拒绝；
 * forget 删除已接受条目。项目×主体隔离（root = 当前工作区，主体 = chatKey）。
 */
const EXPERIENCE_USAGE = "用法：/experience [list] · /experience accept <序号> [修改内容] · /experience reject <序号> · /experience forget <序号>";
const experienceCommand: BotCommand = {
	matches: (text) => /^\/experience(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.coding || ctx.isGroup) return codingDenied;
		const access = ctx.coding.experience;
		if (!access) return `${ICON.info} 编码经验入口未启用（需编码面开启且 codingExperience.enabled=1）。`;
		const arg = text.trim().slice("/experience".length).trim();
		const accept = /^accept\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(arg);
		if (accept) return access.accept(ctx.key, accept[1]!, accept[2]?.trim() || undefined);
		const reject = /^reject\s+(\S+)$/i.exec(arg);
		if (reject) return access.reject(ctx.key, reject[1]!);
		const forget = /^(?:forget|delete)\s+(\S+)$/i.exec(arg);
		if (forget) return access.forget(ctx.key, forget[1]!);
		if (arg && arg !== "list" && arg !== "-h" && arg !== "--help") return EXPERIENCE_USAGE;
		if (arg === "-h" || arg === "--help") return EXPERIENCE_USAGE;
		return access.overview(ctx.key);
	},
};

const FETCH_COMMAND = /^(?:\/fetch|\/skill:fetch-url)(?:\s|$)/;
const PAGE_REQUEST = /^(?:请(?:帮我)?\s*)?(?<verb>打开|访问|读取|阅读|总结|摘要|概括)\s*[:：]?\s*(?<url>https?:\/\/\S+?)(?:\s*[，,]\s*(?:阅读(?:正文|文字)?\s*[，,、]\s*)?(?:并\s*)?(?<summary>总结(?:一下)?|摘要|概括))?[。！]?$/i;

const fetchCommand: BotCommand = {
	matches: (text) => FETCH_COMMAND.test(text.trim()) || PAGE_REQUEST.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.web || ctx.isGroup) return `${ICON.deny} 网页读取仅在管理员单聊和本机终端中可用。`;
		const input = text.trim();
		const page = PAGE_REQUEST.exec(input)?.groups;
		const args = input.replace(FETCH_COMMAND, "").trim();
		const option = /^--summary(?:\s+|$)/;
		const summarize = page ? Boolean(page.summary || /^(总结|摘要|概括)$/.test(page.verb)) : option.test(args);
		const url = page?.url ?? args.replace(option, "").trim();
		if (!/^https?:\/\/\S+$/i.test(url)) return "用法：/fetch <URL> 或 /fetch --summary <URL>";
		try {
			const content = await ctx.web.read(url);
			return summarize ? await ctx.web.summarize(content) : content;
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

const DOC_COMMAND = /^\/doc(?:\s|$)/;
const PACK_COMMAND = /^\/pack(?:\s|$)/;

const docCommand: BotCommand = {
	matches: (text) => DOC_COMMAND.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.docs || ctx.isGroup) return `${ICON.deny} 文档与压缩包读取仅在管理员单聊和本机终端中可用。`;
		const arg = text.trim().replace(DOC_COMMAND, "").trim();
		const member = /(?:^|\s)--member\s+(\S+)$/i.exec(arg)?.[1];
		const target = (member ? arg.replace(/(?:^|\s)--member\s+\S+$/i, "") : arg).trim();
		if (!target) return `${ICON.info} 用法：/doc <文件|压缩包> [--member 成员名]（支持 txt/md、docx、xlsx、pdf；zip/7z/tar/gz 列表与成员预览）`;
		try {
			return await ctx.docs.read(target, member);
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

const packCommand: BotCommand = {
	matches: (text) => PACK_COMMAND.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (!ctx.docs || ctx.isGroup) return `${ICON.deny} 压缩打包仅在管理员单聊和本机终端中可用。`;
		const rest = text.trim().replace(PACK_COMMAND, "").trim();
		const [source, output] = rest.split(/\s+/).filter(Boolean);
		if (!source) return `${ICON.info} 用法：/pack <文件|目录> [输出.zip|输出.gz|输出.7z]`;
		try {
			return await ctx.docs.pack(source, output);
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	},
};

/**
 * /thinking：查看 / 切换思考档位（off/minimal/low/medium/high/xhigh/max），即时生效。
 * 与 /model 同构：选择按 chatKey 记忆（TTL 重建 / /new 后 router 在新会话上恢复），
 * 进程重启回到配置默认（MINIPIBOT_THINKING_LEVEL）。群聊共享会话，切换影响全群——拒绝。
 */
const thinkingCommand: BotCommand = {
	matches: (text) => /^\/thinking(?:\s|$)/.test(text.trim()),
	barrier: true,
	execute: async (ctx, text) => {
		if (ctx.isGroup) return `${ICON.deny} 群聊不支持思考档位命令；请在与 bot 的单聊中使用 /thinking。`;
		const arg = text.trim().slice("/thinking".length).trim().toLowerCase();
		const selected = ctx.getSelectedThinking?.();
		if (!arg) {
			const current = selected ?? ctx.currentThinking?.() ?? "未知";
			return `${ICON.deepThinking} 当前思考档位：${current}\n可选：${THINKING_LEVELS.join(" / ")}\n用法：/thinking <档位>（off = 关闭；即时生效，会话重建后保持）`;
		}
		const level = arg as ThinkingLevelValue;
		if (!THINKING_LEVELS.includes(level)) {
			return `${ICON.info} 未知档位：${arg}。可选：${THINKING_LEVELS.join(" / ")}`;
		}
		if (!ctx.switchThinking) return `${ICON.warn} 当前会话不支持调整思考档位。`;
		try {
			const effective = ctx.switchThinking(level);
			ctx.setSelectedThinking?.(level);
			return effective === level
				? `${ICON.ok} 已设置思考档位：${level}（即时生效）`
				: `${ICON.ok} 已设置思考档位：${level}，受模型能力限制实际生效：${effective}`;
		} catch (err) {
			return `${ICON.error} 思考档位设置失败：${readableError(err)}`;
		}
	},
};

/**
 * WeCom 新 bot 配对指令（管理员 bootstrap）。仅注入 wecom 服务形态（serve.ts），终端不需要。
 * 单聊用户发「配对」/「/pair」→ 生成 6 位配对码并回复后台执行指令；
 * 后台执行 minipibot setup channel wecom pair <code> 后该 userid 成为管理员（与 env 并集）。
 */
export function pairingCommand(config: AppConfig): BotCommand {
	return {
		matches: (text) => /^(?:\/pair|配对)$/.test(text.trim()),
		barrier: true,
		execute: async (ctx) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持配对；请在与 bot 的单聊中发送「配对」。`;
			const userid = ctx.fromUserid;
			if (!userid) return `${ICON.warn} 无法识别发送者，请稍后重试。`;
			// 已是管理员（env ∪ 已配对）直接告知，不生成新码。
			if (config.adminUserids.includes(userid) || pairedAdmins(config.stateDir).includes(userid)) {
				return `${ICON.ok} 你已是管理员，无需配对。`;
			}
			const { code, expiresAt } = createPendingPairing(config.stateDir, userid);
			const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
			return [
				`${ICON.status} 配对请求已受理。请在树莓派后台执行以下指令完成配对：`,
				"",
				`minipibot setup channel wecom pair ${code}`,
				"",
				`指令 ${minutes} 分钟内有效。完成后本账号（userid：${userid}）将成为管理员；下一条消息自动启用管理员工具（发送 /new 可立即切换）。`,
			].join("\n");
		},
	};
}

/**
 * BRD-042 R1：solidify 预览的 env 声明行——披露声明键与每键当前服务 env 配置状态（process.env
 * 查询）；缺失键给「运营者将值写入 <stateDir>/.env 后重启生效」指引；无声明键返回空串（零新增文案）。
 */
function solidifyEnvPreviewLine(envKeys?: string[]): string {
	if (!envKeys?.length) return "";
	const parts = envKeys.map((key) =>
		process.env[key] !== undefined
			? `${key}（已配置）`
			: `${key}（未配置——运营者将值写入 <stateDir>/.env 后重启生效）`);
	return `声明所需 env：${parts.join("、")}`;
}

/**
 * /skill：skill 反思提案的处理（adopt/skip/never/list/install）+ skill 演化子命令（skill-evolution）。
 * 提案由 SkillReflection 主动推送给用户；adopt 批准草稿并启动后台构建；
 * 注入 evolution 时其子命令优先处理（返回 null 才回落 reflection 流程）。
 */
export function skillCommand(reflection: SkillReflection, config?: AppConfig, evolution?: SkillEvolution, approval?: ApprovalGate): BotCommand {
	return {
		matches: (text) => /^\/skill(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			const input = text.trim().slice("/skill".length).trim();
			if (evolution) {
				if (ctx.isGroup) return GROUP_DENY;
				const result = await evolution.handle({ chatKey: ctx.key, fromUserid: ctx.fromUserid ?? "",
					isGroup: ctx.isGroup, canPublish: ctx.trust === "admin" || ctx.trust === "operator" }, input, approval);
				if (result !== null) return result;
			}
			const arg = input.toLowerCase();
			if (arg === "adopt") return reflection.adopt(ctx.key);
			if (arg === "skip") return reflection.skip(ctx.key);
			if (arg === "never") return reflection.never(ctx.key);
			if (arg === "list") return `${ICON.info} 已加载 skills：${reflection.listSkills().join("、") || "（无）"}`;
			if (/^solidify(?:\s|$)/.test(arg)) {
				if (ctx.isGroup) return `${ICON.deny} 群聊不支持固化 skill；请在单聊使用。`;
				if (ctx.trust !== "admin" && ctx.trust !== "operator") {
					return `${ICON.deny} 固化 skill 是全局操作（登记执行哈希、影响后续所有会话），仅管理员可用。发送「配对」可申请管理员。`;
				}
				if (!config) return `${ICON.warn} 当前形态未接入固化器。`;
				const [, name, ...args] = arg.split(/\s+/);
				const refresh = args.includes("--refresh");
				const hashes = args.filter((item) => item !== "--refresh");
				if (!name || hashes.length > 1 || (hashes[0] && !/^[a-f0-9]{64}$/.test(hashes[0]))) {
					return `${ICON.info} 用法：/skill solidify <name> [<SHA-256>] [--refresh]`;
				}
				try {
					const outcome = solidifyInstalledSkill(config, name, { refresh, expectedHash: hashes[0], authorizedBy: ctx.key });
					if (outcome.status === "missing") return `${ICON.warn} 未找到 skill「${name}」的 SKILL.md。`;
					if (outcome.status === "no-script") return `${ICON.info} skill「${name}」没有可固化的固定脚本。`;
					if (outcome.status === "preview") {
						// BRD-042 R1：声明键 + 每键配置状态随预览披露（无声明键 → 零新增文案）。
						const envLine = solidifyEnvPreviewLine(outcome.envKeys);
						return [
							`固定脚本「${name}」（入口：${outcome.entry?.relative ?? "script"}）\n${formatApprovalCommand(outcome.script!)}`,
							...(envLine ? [envLine] : []),
							"授权后，管理员会话可按来源路径和脚本哈希复用此脚本。脚本可能读写文件、启动进程或访问网络。",
							`确认授权 /skill solidify ${name} ${outcome.scriptHash}`,
							`替换旧授权 /skill solidify ${name} ${outcome.scriptHash} --refresh`,
						].join("\n\n");
					}
					if (outcome.status === "drift") return `${ICON.warn} 脚本内容或已有授权发生变化。请重新预览 /skill solidify ${name}，核对后确认授权。`;
					if (outcome.status === "already") return `${ICON.ok} skill「${name}」的固定脚本已授权且哈希一致。`;
					return `${ICON.ok} 已授权 skill「${name}」的固定脚本，SHA-256 ${outcome.scriptHash}。`;
				} catch (error) {
					return `${ICON.warn} 固定脚本授权失败：${readableError(error)}`;
				}
			}
			if (arg.startsWith("install")) {
				if (ctx.isGroup) return `${ICON.deny} 群聊不支持安装 skill；请在单聊使用。`;
				if (ctx.trust !== "admin" && ctx.trust !== "operator") {
					return `${ICON.deny} 安装 skill 是全局操作（写入 skills/ 目录、影响后续所有会话），仅管理员可用。发送「配对」可申请管理员。`;
				}
				if (!config) return `${ICON.warn} 当前形态未接入安装器。`;
				const source = text.trim().slice("/skill".length).trim().slice("install".length).trim();
				return await installSkill(config, source);
			}
			return reflection.showPending(ctx.key);
		},
	};
}

/**
 * /correct：纠错学习（自我进化）。
 * 无参=列出已学规则；带文本=学习一条；forget <序号>=撤销。单聊 only（规则按会话隔离）。
 */
export function correctionCommand(corrections: CorrectionLearning): BotCommand {
	return {
		matches: (text) => /^\/correct(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持纠错学习；请在单聊使用。`;
			const arg = text.trim().slice("/correct".length).trim();
			const forget = /^forget\s+(\d+)$/i.exec(arg);
			if (forget) return corrections.forget(ctx.key, Number(forget[1]));
			if (!arg) return corrections.list(ctx.key);
			return await corrections.learn(ctx.key, arg);
		},
	};
}

/**
 * /evolution：进化账本（自我进化的可解释性与回滚）。admin/operator only——账本含全局摘要。
 * BRD-029 注入 extras 后增加任务复盘子命令：feedback <任务ID> <有用|需要修正> [说明]（R6，
 * 只补充评价不覆盖宿主事实）、summary（R7 本会话复盘摘要）、pause/resume（暂停自动复盘）。
 */
export interface EvolutionExtras {
	feedback: (chatKey: string, taskId: string, rating: string, note?: string) => Promise<string>;
	summary: (chatKey: string) => Promise<string>;
	pause: (chatKey: string) => string;
	resume: (chatKey: string) => string;
}

export function evolutionCommand(config: AppConfig, extras?: EvolutionExtras): BotCommand {
	return {
		matches: (text) => /^\/evolution(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持查询进化账本。`;
			if (ctx.trust !== "admin" && ctx.trust !== "operator") {
				return `${ICON.deny} 进化账本是全局记录，仅管理员可查。发送「配对」可申请管理员。`;
			}
			const arg = text.trim().slice("/evolution".length).trim();
			const feedback = /^feedback\s+(\S+)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(arg);
			if (feedback) {
				if (!extras) return `${ICON.info} 本入口未接入任务反馈。`;
				return await extras.feedback(ctx.key, feedback[1]!, feedback[2]!, feedback[3]?.trim() || undefined);
			}
			if (arg === "summary") {
				if (!extras) return `${ICON.info} 本入口未接入任务复盘摘要。`;
				return await extras.summary(ctx.key);
			}
			if (arg === "pause") return extras ? extras.pause(ctx.key) : `${ICON.info} 本入口未接入任务复盘。`;
			if (arg === "resume") return extras ? extras.resume(ctx.key) : `${ICON.info} 本入口未接入任务复盘。`;
			const forget = /^forget\s+([0-9a-f]{8})$/i.exec(arg);
			if (forget) {
				const removed = forgetEvolution(config, forget[1]!.toLowerCase());
				return removed ? `${ICON.ok} 已移除账本记录 ${removed.id}（${removed.kind}）：${removed.summary}` : `${ICON.warn} 没有这个账本 id：${forget[1]}`;
			}
			if (arg === "soul") {
				try {
					const soul = (await import("node:fs")).readFileSync(soulPath(config), "utf8");
					return `${ICON.info} 当前 SOUL.md：

${soul.slice(0, 4000)}`;
				} catch { return `${ICON.warn} SOUL.md 尚不存在。`; }
			}
			const events = listEvolution(config, 20);
			const usage = extras
				? "子命令：/evolution feedback <任务ID> <有用|需要修正> [说明] · /evolution summary · /evolution pause|resume · /evolution forget <id>"
				: "撤销：/evolution forget <id>（账本层）；/correct forget <序号>（规则层）";
			if (!events.length) return `${ICON.info} 进化账本还是空的。我会从这些途径学习：/correct 教我规则、对话中自动提取纠正、skill 采纳、/skill install。\n${usage}`;
			return [`${ICON.info} 最近的进化（${events.length} 条，新→旧）：`, ...events.map((e) => `[${e.id}] ${e.kind}：${e.summary.slice(0, 80)}（${e.at.slice(0, 10)}）`), "", usage].join("\n");
		},
	};
}

/**
 * /commitments：托付清单（主动提醒）。无参=列出；cancel <序号>=撤销。单聊 only。
 */
export function commitmentCommand(commitments: CommitmentTracker): BotCommand {
	return {
		matches: (text) => /^\/commitments?(?:\s|$)/.test(text.trim()),
		barrier: true,
		execute: async (ctx, text) => {
			if (ctx.isGroup) return `${ICON.deny} 群聊不支持托付跟踪；请在单聊使用。`;
			const arg = text.trim().replace(/^\/commitments?/, "").trim();
			const cancel = /^cancel\s+(\d+)$/i.exec(arg);
			if (cancel) return commitments.cancel(ctx.key, Number(cancel[1]));
			return commitments.list(ctx.key);
		},
	};
}

/** 默认命令注册表。 */

export function defaultCommands(): BotCommand[] {
	return [greetingCommand, ...modelCommands(), thinkingCommand, statusCommand, newSessionCommand, createMemoryCommand(), workCommand, codeCommand, orcaCommand, reviewCommand, experienceCommand, fetchCommand, docCommand, packCommand];
}

/* ---------------- 问候直答（不调模型，2026-12-07 用户需求） ---------------- */

/** 纯问候词表（整句命中才直答；"hello world"、"你好，帮我…" 不在列——照常进模型）。 */
const GREETING_WORDS = new Set([
	"hi", "hello", "hey", "yo",
	"你好", "您好", "你好呀", "您好呀", "哈喽", "哈罗",
	"在吗", "在么", "在不在", "大家好",
]);

/** 剥除尾部标点/语气符号（"你好！！！"、"hi!"、"在吗？" 均视为纯问候）。 */
function stripGreetingTrailing(text: string): string {
	return text.replace(/[\s!！?？。，．,~～.]+$/u, "").trim();
}

/** 问候直答：单聊/群聊一致；barrier 保证忙时单独成轮立即回，不与排队消息合并。 */
const greetingCommand: BotCommand = {
	matches: (text) => {
		const stripped = stripGreetingTrailing(text.trim());
		return stripped.length > 0 && GREETING_WORDS.has(stripped.toLowerCase());
	},
	barrier: true,
	execute: async () => `${ICON.hello} 在。有活直接说!`,
};

/** /models、/model：查看/切换 minipibot 自己配置的模型。 */
export function modelCommands(): BotCommand[] {
	return [
		{
			matches: (text) => /^\/models(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx) => {
				if (ctx.isGroup) return GROUP_DENY;
				const runtime = ctx.runtime;
				if (!runtime) return `${ICON.warn} 模型命令未启用。`;
				const current = ctx.getSelectedModel() ?? ctx.currentModel();
				if (ctx.configuredModels) {
					const configured = ctx.configuredModels();
					return `${ICON.model} 已配置模型：\n${markCurrent(configured, current) || "（无）"}\n切换：/model <provider>/<model-id>${CONFIG_HINT}`;
				}
				const models = runtime.getModels();
				return `${ICON.model} 模型目录：\n${markCurrent(models, current) || "（无模型）"}\n切换：/model <provider>/<model-id>`;
			},
		},
		{
			matches: (text) => /^\/model(?:\s|$)/.test(text.trim()),
			barrier: true,
			execute: async (ctx, text) => {
				if (ctx.isGroup) return GROUP_DENY;
				const runtime = ctx.runtime;
				if (!runtime) return `${ICON.warn} 模型命令未启用。`;
				const input = text.trim();
				const current = ctx.getSelectedModel() ?? ctx.currentModel();
				if (input === "/model") {
					return `${ICON.model} 当前模型：${current ? `${current.provider}/${current.id}` : "未选择"}\n用法：/model <provider>/<model-id>；/models 查看配置列表。`;
				}
				const match = /^\/model\s+([^/\s]+)\/(\S+)$/.exec(input);
				if (!match) return `${ICON.info} 用法：/models 或 /model <provider>/<model-id>`;
				const [, provider, modelId] = match;
				// 只允许切换 minipibot 自己配置的模型；目录里其他模型一律拒绝。
				const configured = ctx.configuredModels?.();
				if (configured && !configured.some((m) => m.provider === provider && m.id === modelId)) {
					return `${ICON.warn} 模型 ${provider}/${modelId} 不在 minipibot 配置列表中；可用：\n${configured.map((m) => `${m.provider}/${m.id}`).join("\n") || "（无）"}\n${CONFIG_HINT}`;
				}
				const model = runtime.getModel(provider, modelId);
				if (!model) return `${ICON.warn} 模型不存在：${provider}/${modelId}；用 /models 查看配置列表。`;
				try {
					await ctx.switchModel(model);
					ctx.setSelectedModel(model);
					return `${ICON.ok} 已切换模型：${model.provider}/${model.id}`;
				} catch (err) {
					return `${ICON.error} 模型切换失败：${readableError(err)}`;
				}
			},
		},
	];
}
