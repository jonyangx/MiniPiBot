/**
 * BRD-034 R3：问题卡渲染单点（ask_user 卡片式问题）。
 *
 - 与审批卡同族：编号选项 + TTL 尾注 + 答复语法提示的文本卡（企微 markdown / 终端内联共用）。
 - 「0 取消」由宿主渲染统一追加，不由引擎自举（R1 约定）；问题 ID 用 store 单调 UUID，
   与审批 seq 编号空间无关（D9——卡片措辞明确区分「问题」与「审批」，降低误答）。
 - 渲染产物在推送前经 redact 单源脱敏（调用方负责——本模块保持纯函数无依赖）。
 */
import { channelTag, ICON } from "./ui.ts";

export interface ClarifyCardInfo {
	id: string;
	question: string;
	choices: string[];
	/** 受限背景（任务标题/阶段/文档指针），可空。 */
	context?: string;
	/** 发起提问的引擎标识（缺省 "claude"）。 */
	engine?: "claude" | "pi";
	expiresAt: number;
}

/** 问题 ID 短形态（前 8 位；答复路由支持前缀匹配）。 */
export function clarifyShortId(id: string): string {
	return id.slice(0, 8);
}

/** 剩余等待时间的分钟级描述（≥1 分钟；不足 1 分钟按 1 分钟呈现）。 */
function remainLabel(expiresAt: number, now: number): string {
	const ms = Math.max(0, expiresAt - now);
	const minutes = Math.max(1, Math.round(ms / 60_000));
	return `${minutes} 分钟`;
}

/** 渲染问题卡（markdown 文本；与审批卡同族形态）。 */
export function renderClarifyCard(info: ClarifyCardInfo, now = Date.now()): string {
	const lines: string[] = [];
	lines.push(`${ICON.question} ${channelTag(info.engine ?? "claude")} 编码任务问题 · ${clarifyShortId(info.id)}`);
	if (info.context?.trim()) lines.push(`背景：${info.context.trim()}`);
	lines.push("");
	lines.push(info.question.trim());
	lines.push("");
	info.choices.forEach((choice, index) => lines.push(`${index + 1}. ${choice}`));
	lines.push(`0. 取消（按未确认处理，不臆测继续）`);
	lines.push("");
	lines.push(`${ICON.timer} ${remainLabel(info.expiresAt, now)}内回复序号即可；多个问题并存时请回复 /clarify ${clarifyShortId(info.id)} <序号>；自由答复：/clarify ${clarifyShortId(info.id)} 其他：<内容>`);
	return lines.join("\n");
}

/** 问题列表（/clarify 无参直答）。 */
export function renderClarifyList(items: ClarifyCardInfo[], now = Date.now()): string {
	if (!items.length) return `${ICON.info} 当前没有挂起的问题。`;
	const lines = items.map((item) => {
		const head = item.question.trim().split("\n")[0] ?? "";
		return `- ${clarifyShortId(item.id)}（${remainLabel(item.expiresAt, now)}内有效）${item.context?.trim() ? ` · ${item.context.trim().slice(0, 40)}` : ""}\n  ${head.slice(0, 80)}`;
	});
	return [`${ICON.question} 挂起的问题（回复 /clarify <问题ID> <序号> 答复）`, ...lines].join("\n");
}
