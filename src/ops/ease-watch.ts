/**
 * /ease 宿主直答命令（BRD-052 盯守登记面＋排障面；2026-12-31 补齐）。
 * 背景：ease 桥 events 档虽在代码中完整实现，但此前 ① 能力探针钉在 0.9.x session 族
 * 契约、1.0.81（schema 3，EM-096 重映射）起永久失能，② 会话登记面（noteSession）全仓
 * 零调用方，③ 无任何宿主侧排障入口——三缺口叠加成「桥只盯登录态」的表象。本模块补
 * 后两件：watch/unwatch 登记入口 + status 排障渲染（桥态/能力档/跟踪表/推送目标）。
 * 仅单聊管理员（/tasks 同款门禁，serve-inbound stage-0 装配）；零模型零队列。
 * WeCom markdown 纪律（登录卡同源）：不用反引号/空行，命令用「」纯文本。
 */
import { ICON, channelTag } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { readEaseNotifyChatid, runEaseCli, type EaseBridgeHandle, type EaseBridgeState } from "./ease-bridge.ts";

export type EaseCommand =
	| { kind: "status" }
	| { kind: "watch"; target: string }
	| { kind: "unwatch"; target: string }
	| { kind: "help" };

export const EASE_USAGE = "/ease status 看桥态｜/ease watch 任务code或sessionId 登记盯守（终态即停）｜/ease unwatch 注销｜仅管理员单聊";

/** 非 /ease 文本回 undefined 放行（help 形态只在 /ease 前缀命中后返回，不截胡普通消息）。 */
export function parseEaseCommand(text: string): EaseCommand | undefined {
	const t = text.trim();
	if (!/^\/ease(\/|\s|$)/.test(t)) return undefined;
	const rest = t.replace(/^\/ease\b/, "").trim();
	if (!rest || rest === "status") return { kind: "status" };
	if (rest === "help" || rest === "--help") return { kind: "help" };
	const m = /^(watch|unwatch)\s+(.+)$/.exec(rest);
	if (!m) return { kind: "help" };
	const target = m[2]!.trim();
	if (!target || target.length > 128) return { kind: "help" };
	return { kind: m[1] === "watch" ? "watch" : "unwatch", target };
}

/** task list --json 行（2026-12-31 实测字段：id/sessionId/code/status/lastActivityAt）。 */
export interface EaseTaskRow {
	id?: string;
	code?: string;
	sessionId?: string;
	status?: string;
	lastActivityAt?: string;
}

export type EaseTargetResolution =
	| { ok: true; sessionId: string; code?: string; status?: string }
	| { ok: false; error: string };

/**
 * 目标解析（确定性，零模型）：**A: 短引用**（task-list 序号列形态＝「A:」＋任务 id 尾位，
 * omnisight CLI resolveShortRef 同语义——id endsWith 唯一命中）→ 精确命中 code/id/sessionId →
 * 唯一前缀（≥6 字符，用户常贴截断码）→ UUID 形态直通（不在清单也允许登记，拉不到消息即无
 * 推送）。多义/未命中明确报错不臆断（A:短引用归一纪律同源）。
 */
export function resolveEaseTarget(rows: EaseTaskRow[], target: string): EaseTargetResolution {
	const t = target.trim().toLowerCase().replace("：", ":"); // F6：全角冒号归一
	// [A: 短引用] 尾位引用（endsWith）——前缀路径覆盖不了（任务 id 尾位≠首位）。唯一命中放行；
	// 多义列出候选；未命中落统一报错（尾位缺位专属指引）。
	if (t.startsWith("a:")) {
		const tail = t.slice(2).trim(); // F6：尾位去空格（「A: 4f9a05」形）
		if (!tail) return { ok: false, error: "A: 短引用缺尾位——task list 序号列形如 A:4f9a05（任务 id 尾位）。" };
		const tailHits = rows.filter((r) => typeof r.id === "string" && r.id.toLowerCase().endsWith(tail));
		if (tailHits.length === 1) {
			const r = tailHits[0]!;
			if (typeof r.sessionId === "string" && r.sessionId) return { ok: true, sessionId: r.sessionId, code: r.code, status: r.status };
			// F6：唯一命中但行无会话——专属文案（原静默 fall-through 落「未找到」误导：任务明明命中）。
			return { ok: false, error: `任务 ${r.code ?? r.id} 命中但无关联会话——该任务暂无可盯守的会话。` };
		}
		if (tailHits.length > 1) {
			const codes = tailHits.slice(0, 5).map((r) => r.code ?? r.id ?? "?").join("、");
			return { ok: false, error: `A: 尾位「${tail}」命中 ${tailHits.length} 个任务（${codes}…）——请贴更长尾位或完整 code。` };
		}
	}
	const hit = (r: EaseTaskRow): string | undefined => {
		for (const v of [r.code, r.id, r.sessionId]) {
			if (typeof v === "string" && v.toLowerCase() === t) return v;
		}
		return undefined;
	};
	for (const r of rows) {
		if (hit(r)) {
			if (typeof r.sessionId === "string" && r.sessionId) {
				return { ok: true, sessionId: r.sessionId, code: r.code, status: r.status };
			}
		}
	}
	if (t.length >= 6) {
		const prefixHits = rows.filter((r) => [r.code, r.id].some((v) => typeof v === "string" && v.toLowerCase().startsWith(t)));
		if (prefixHits.length === 1) {
			const r = prefixHits[0]!;
			if (typeof r.sessionId === "string" && r.sessionId) return { ok: true, sessionId: r.sessionId, code: r.code, status: r.status };
		}
		if (prefixHits.length > 1) {
			const codes = prefixHits.slice(0, 5).map((r) => r.code ?? r.id ?? "?").join("、");
			return { ok: false, error: `前缀命中 ${prefixHits.length} 个任务（${codes}…）——请贴更长前缀或完整 code。` };
		}
	}
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)) {
		return { ok: true, sessionId: t };
	}
	return { ok: false, error: `未在任务清单中找到「${target.trim()}」——watch 吃任务 code（T-…）、任务 id、A:短引用（task list 序号列）或 sessionId，先在聊天里查「task list」核对。` };
}

/** task list --json 查询（真实 CLI；测试经 EaseCommandDeps.listTasks 注入）。 */
export async function listEaseTasks(config: AppConfig): Promise<{ ok: true; rows: EaseTaskRow[] } | { ok: false; error: string }> {
	const res = await runEaseCli({ bin: config.ease.bin, stateDir: config.stateDir }, ["task", "list", "--json"]);
	if (res.error) return { ok: false, error: res.error };
	if (!res.ok) return { ok: false, error: (res.stderr || res.stdout).trim().slice(0, 200) || `exit ${res.exitCode}` };
	try {
		const doc: unknown = JSON.parse(res.stdout);
		const rows = Array.isArray(doc)
			? doc
			: Array.isArray((doc as { tasks?: unknown }).tasks) ? (doc as { tasks: EaseTaskRow[] }).tasks : undefined;
		if (!rows) return { ok: false, error: "task list 输出形态异常（非数组）" };
		return { ok: true, rows: rows.filter((r): r is EaseTaskRow => !!r && typeof r === "object") };
	} catch {
		return { ok: false, error: `输出不是 JSON: ${res.stdout.slice(0, 120)}` };
	}
}

export interface EaseCommandDeps {
	config: AppConfig;
	bridge: EaseBridgeHandle;
	/** task list 查询（测试注入）；缺省走真实 ease-cli。 */
	listTasks?: () => Promise<{ ok: true; rows: EaseTaskRow[] } | { ok: false; error: string }>;
}

export async function handleEaseCommand(cmd: EaseCommand, deps: EaseCommandDeps, chatKey: string): Promise<string> {
	const list = deps.listTasks ?? (() => listEaseTasks(deps.config));
	if (cmd.kind === "help") return `${ICON.info} ${EASE_USAGE}`;
	if (cmd.kind === "status") {
		await deps.bridge.readSync().catch(() => {});
		return renderEaseStatus(deps.bridge.snapshot(), readEaseNotifyChatid(deps.config));
	}
	if (cmd.kind === "watch") {
		const listed = await list();
		if (!listed.ok) return `${ICON.error} 任务清单查询失败：${clip(listed.error, 180)}——登录态与服务可用性见「/ease status」。`;
		const resolved = resolveEaseTarget(listed.rows, cmd.target);
		if (!resolved.ok) return `${ICON.error} ${clip(resolved.error, 240)}`;
		deps.bridge.noteSession(resolved.sessionId, chatKey, resolved.code);
		const cap = deps.bridge.snapshot().capability;
		const notify = readEaseNotifyChatid(deps.config);
		const lines = [
			`${ICON.ok} **${channelTag("ease")} 盯守已登记**（${resolved.code ?? "会话"} → 会话 ${resolved.sessionId.slice(0, 8)}${resolved.status ? `，当前 ${resolved.status}` : ""}）`,
			`终态即停：问题/阶段/终态卡自动推送${notify ? "至企微" : `（${ICON.warn} 推送目标未配置 ease.bridgeNotifyChatid / WECOM_NOTIFY_CHATID——事件卡无法送达，先补配置再重启）`}`,
		];
		if (!cap?.cursorMode) {
			lines.push(`${ICON.warn} 桥事件档未武装（eventsMode legacy——能力探针每 10 tick 复查，CLI 契约可用即自动升级，无需重新登记）。`);
		}
		return lines.join("\n");
	}
	// unwatch：解析失败也允许按原样注销（用户可能直接贴 sessionId）。
	const sessionId = await (async (): Promise<string> => {
		const listed = await list().catch(() => undefined);
		if (listed?.ok) {
			const resolved = resolveEaseTarget(listed.rows, cmd.target);
			if (resolved.ok) return resolved.sessionId;
		}
		return cmd.target.trim();
	})();
	// [会话 id→任务 id] 注销回执带任务号（快照先取 label 再移除——移除后不可回查）。
	const label = deps.bridge.snapshot().sessions?.find((s) => s.sessionId === sessionId)?.label;
	const ident = label ? `任务 ${label} · 会话 ${sessionId.slice(0, 8)}` : `会话 ${sessionId.slice(0, 8)}`;
	const removed = deps.bridge.removeSession(sessionId);
	return removed
		? `${ICON.stop} **${channelTag("ease")} 盯守已注销**（${ident}）`
		: `${ICON.warn} 未找到该会话的盯守登记（${ident}）——「/ease status」核对跟踪表。`;
}

/** 桥态只读渲染（活内存快照——稳态字段如 lastPollOkAt 不落盘，读文件会拿到陈旧值）。 */
export function renderEaseStatus(state: EaseBridgeState, notifyChatid: string | undefined): string {
	const diag = state.diag;
	const cap = state.capability;
	const lines: string[] = [`${ICON.status} **${channelTag("ease")} 桥状态**（数据截至 ${fmtClock(Date.now())}）`];
	if (diag?.health === "running") {
		lines.push(`运行中：ease ${diag.easeState ?? "未知"}${diag.lastPollOkAt ? `，轮询正常（${fmtClock(Date.parse(diag.lastPollOkAt))}）` : ""}`);
	} else {
		const reason = diag?.quietReason === "cli-missing"
			? "ease-cli 缺失/死链（修复：设 ease.bin 或 PATH）"
			: diag?.quietReason === "runtime-unavailable" ? "服务端不可达（静默待恢复）" : "未知静默原因";
		lines.push(`${ICON.warn} 静默：${reason}${diag?.lastPollOkAt ? `，最后成功轮询 ${fmtClock(Date.parse(diag.lastPollOkAt))}` : ""}`);
	}
	const eventsMode = cap?.cursorMode
		? `cursor（${cap.messagesCommand ?? "task"} 面，agent-context schema v${cap.schemaVersion ?? "?"}${cap.checkedAt ? `，探针 ${fmtClock(Date.parse(cap.checkedAt))}` : ""}）`
		: `legacy（${cap ? `schema v${cap.schemaVersion ?? "?"}` : "未探针"}——事件通道关闭）`;
	lines.push(`事件档：${eventsMode}`);
	const tracked = state.sessions ?? [];
	if (tracked.length === 0) {
		lines.push("盯守表：空——「/ease watch 任务code」登记后自动推问题/阶段/终态卡。");
	} else {
		for (const s of tracked) {
			const cursor = state.cursors?.[s.sessionId];
			lines.push(`盯守：${s.label ? `任务 ${s.label} · ` : ""}会话 ${s.sessionId.slice(0, 8)}${s.auto ? "（自动）" : ""}（游标 ${cursor ?? "待基线"}，登记于 ${fmtClock(Date.parse(s.registeredAt))}）`);
		}
	}
	if (diag?.lastPushError) {
		lines.push(`${ICON.warn} 最近推送失败（${fmtClock(Date.parse(diag.lastPushErrorAt ?? ""))}）：${clip(diag.lastPushError, 120)}`);
	}
	lines.push(notifyChatid
		? "推送目标：已配置（ease.bridgeNotifyChatid / WECOM_NOTIFY_CHATID）"
		: `${ICON.warn} 推送目标未配置（ease.bridgeNotifyChatid / WECOM_NOTIFY_CHATID）——提醒卡与事件卡均无法送达`);
	return lines.join("\n");
}

function fmtClock(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "未知";
	const d = new Date(ms);
	const p = (n: number): string => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
