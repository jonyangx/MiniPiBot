/**
 * /ease 宿主直答命令（BRD-052 排障面；2027-01-01 流面重构收窄）。
 * 事件推送已全自动：账号级事件流（watch-stream --card）覆盖全部在途任务，无需登记
 * 盯守——/ease watch/unwatch 登记面随消息差量轮询桥退役（旧登记表状态文件字段不再
 * 读取）。本模块只剩 status 排障渲染（桥态/能力档/流面/推送目标）＋help。
 * 仅单聊管理员（/tasks 同款门禁，serve-inbound stage-0 装配）；零模型零队列。
 * WeCom markdown 纪律（登录卡同源）：不用反引号/空行，命令用「」纯文本。
 */
import { ICON, channelTag } from "../chat/ui.ts";
import type { AppConfig } from "../config/config.ts";
import { readEaseNotifyChatid, type EaseBridgeHandle, type EaseBridgeState } from "./ease-bridge.ts";

export type EaseCommand =
	| { kind: "status" }
	| { kind: "help" };

export const EASE_USAGE = "/ease status 看桥态｜任务事件推送全自动（账号级事件流：受理/问题/进展/终态直达，无需登记）｜仅管理员单聊";

/** 非 /ease 文本回 undefined 放行（help 形态只在 /ease 前缀命中后返回，不截胡普通消息）。 */
export function parseEaseCommand(text: string): EaseCommand | undefined {
	const t = text.trim();
	if (!/^\/ease(\/|\s|$)/.test(t)) return undefined;
	const rest = t.replace(/^\/ease\b/, "").trim();
	if (!rest || rest === "status") return { kind: "status" };
	// watch/unwatch 已退役（流面全自动）——统一落 help 说明，不静默吞命令。
	return { kind: "help" };
}

export interface EaseCommandDeps {
	config: AppConfig;
	bridge: EaseBridgeHandle;
}

export async function handleEaseCommand(cmd: EaseCommand, deps: EaseCommandDeps): Promise<string> {
	if (cmd.kind === "help") return `${ICON.info} ${EASE_USAGE}`;
	await deps.bridge.readSync().catch(() => {});
	return renderEaseStatus(deps.bridge.snapshot(), readEaseNotifyChatid(deps.config));
}

/** 桥态只读渲染（活内存快照——稳态字段如 lastPollOkAt/stream.running 不落盘，读文件会拿到陈旧值）。 */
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
	const eventsMode = cap?.streamMode
		? `stream（agent-context schema v${cap.schemaVersion ?? "?"}${cap.checkedAt ? `，探针 ${fmtClock(Date.parse(cap.checkedAt))}）` : "）"}`
		: `legacy（${cap ? `schema v${cap.schemaVersion ?? "?"}` : "未探针"}——事件流未武装，探针每 10 tick 复查，CLI 升级即自动跟进）`;
	lines.push(`事件档：${eventsMode}`);
	const stream = diag?.stream;
	if (cap?.streamMode) {
		const parts = [
			`游标 ${state.cursor ?? "待首帧"}`,
			stream?.frames !== undefined ? `已推 ${stream.frames} 张事件卡` : "",
			stream?.lastFrameAt ? `最近事件 ${fmtClock(Date.parse(stream.lastFrameAt))}` : "",
			stream?.running ? "流订阅在途" : stream?.lastExit ? `最近退窗 ${stream.lastExit}` : "",
		].filter(Boolean);
		lines.push(`流面：${parts.join("｜")}`);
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
