/**
 * 命令契约与 /status 直答渲染群（自 commands.ts 切分）：
 * - CommandContext / BotCommand：宿主直答命令契约，commands.ts 转口 re-export；
 * - statusCommand 与其取数/格式化 helper（sessionTimes / lifetimeUsage / formatStatusModelLine 等）：
 *   只读聚合渲染、不依赖注册表本体——依赖单向（commands.ts → 本文件）。
 */

import fs from "node:fs";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { BotModel, TurnSession } from "../agent/session.ts";
import { isFailoverModel } from "../agent/session.ts";
import type { TrashStats } from "../infra/trash.ts";
import { ICON } from "./ui.ts";
import type { CodingAccess, DocsAccess, OrcaCommandAccess, WebAccess } from "./router-resource.ts";
import type { ThinkingLevelValue } from "../config/config.ts";
import type { ProgressSink } from "./progress.ts";
import type { MemoryAdmin } from "./memory-admin.ts";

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
	/** UC-010（001-trash-mechanism）：/status Trash 行（trashStats 聚合；serve 恒注入——关闭态恒显示，BR-020）。 */
	trashStatus?: () => Promise<string>;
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

const fmtInt = (n: number): string => n.toLocaleString("en-US");

function fmtDate(ms: number): string {
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Trash 行「最近恢复」短格式（MM-DD HH:mm；detail §8 口径）。 */
function fmtMonthDay(ms: number): string {
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * /status Trash 行文案单源（UC-010；BR-020 关闭态恒显示，不做条件隐藏）：
 * 开启态「启用（保留 N 天 · 当前 X 条 / Y MiB[ · 最近恢复 MM-DD HH:mm]）」；
 * 关闭态「未启用（删除为不可逆现状语义）」。
 */
export function formatTrashStatus(stats: TrashStats): string {
	if (!stats.enabled) return "未启用（删除为不可逆现状语义）";
	const mib = `${(stats.totalBytes / (1024 * 1024)).toFixed(1)} MiB`;
	const restore = stats.lastRestoreAt !== undefined ? ` · 最近恢复 ${fmtMonthDay(stats.lastRestoreAt)}` : "";
	return `启用（保留 ${stats.retentionDays} 天 · 当前 ${stats.entryCount} 条 / ${mib}${restore}）`;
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
export const statusCommand: BotCommand = {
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
		// UC-010：Trash 可恢复披露（trashStats API-009 聚合，serve 恒注入；关闭态恒显示——BR-020）。
		if (ctx.trashStatus) {
			lines.push(`Trash:      ${await ctx.trashStatus()}`);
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
