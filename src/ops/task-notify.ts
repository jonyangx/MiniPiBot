/**
 * BRD-049 R2：任务终态离线推送双通道（会话回注之外的可选推送）。
 *
 * - 各任务域终态结算点（编码宿主验收 / shell_task 单终态写入 / workflow 运行终态 /
 *   后台作业退出）在「会话回注恒有」之外追加可选推送；宿主固定文案，不经模型。
 * - `task.notifyEnabled` 缺省 false。关闭时仅保留本地摘要，零推送。
 * - 推送目标：发起单聊（originChatKey 的 :u: 用户）→ task.notifyChatid → wecom.notifyChatid
 *   （仿 orca.bridgeNotifyChatid 回落先例）。
 * - 双通道去重：同一终态只推一次（进程内 key 去重，有界 FIFO；终态单写点先落定者胜
 *   + 本层幂等双保险，复用 BRD-029 onTerminal「同终态重放只计一次」模式）。
 * - 推送失败不阻塞终态结算、不重试轰炸（单次尝试 + warn 日志；去重键在尝试前标 seen——
 *   同一终态绝不再推第二次，失败可从 /tasks missed 查回）。
 * - 脱敏纪律：label/keyline 由调用方提供已脱敏摘要（终态徽章 + 目标标签 + 关键数值
 *   一行 + 续查指引）；本层不承载命令原文/脚本/完整输出/临时路径。
 */
import { log } from "../infra/logger.ts";
import type { AppConfig } from "../config/config.ts";
import { ICON } from "../chat/ui.ts";
import { TaskHistory } from "./task-history.ts";
import { redactText } from "../infra/redact.ts";

/** 进程内去重键上限（超限按插入序淘汰最旧；与 approval-stats 同款有界账本形态）。 */
const DEDUP_CAP = 512;

export type TaskNotifyDomain = "coding" | "shell" | "workflow" | "job";

export interface TaskNotifyEvent {
	failed?: boolean;
	domain: TaskNotifyDomain;
	/** 去重键（同一终态只推一次；通常 = 记录 id + 终态值）。 */
	key: string;
	/** 终态徽章 + 域标签（如「[OK] [local:pi] 编码任务完成」；调用方已按符号词典构造）。 */
	badge: string;
	/** 目标标签（任务名/title，已脱敏截断）。 */
	label: string;
	/** 关键数值一行（终态 + 关键数值 + 任务 id；不含命令原文/输出/临时路径）。 */
	keyline: string;
	/** 发起单聊（`:u:` 形态；推送目标优先取它，回落 notifyChatid）。 */
	originChatKey?: string;
}

export interface TaskNotifyDeps {
	config: Pick<AppConfig, "stateDir" | "task" | "wecom">;
	/** 推送通道（serve 注入 client.pushMarkdown；缺省记日志）。 */
	push?: (chatid: string, text: string) => Promise<void>;
	now?: () => number;
}

/**
 * R2 红线兜底：推送文案中的临时路径形态擦除（stateDir 前缀先归一，再按「含 tmp 路径段」
 * 形态整体替换）。调用方已按 028 R7 纪律提供摘要，本层是最后一道防线（构造样例测试
 * 落地——开发守卫规范：临时路径/命令原文类检查须以构造样例作真实错误复现）。
 */
export function scrubTaskText(text: string, stateDir?: string): string {
	let out = text;
	if (stateDir) {
		// 先归一 <stateDir>/tmp 前缀（再整体替换 stateDir——顺序不可反：stateDir 归一后
		// tmpRoot 前缀不再匹配）。
		const tmpRoot = `${stateDir.replace(/[\\/]+$/, "")}/tmp/`;
		out = out.split(tmpRoot).join("tmp/");
		out = out.split(stateDir).join("<stateDir>");
	}
	// 含 tmp 路径段的形态（POSIX / win32 分隔符统一，含相对 tmp/ 前缀）：段前须有空白/
	// 开头（防误伤 URL scheme 与普通单词），命中整段替换为「tmp/[路径]」——保守偏误：
	// 宁可多掩不可漏掩。
	return out.replace(/(?:^|[\s(（])(?:(?:[A-Za-z]:)?(?:[\\/][^\s,，。；;:：)）]+?)*[\\/]tmp|tmp)[\\/][^\s,，。；;:：)）]*/gi, " tmp/[路径]");
}

/** 终态离线推送服务（进程级单例注入各域终态结算点；fail-open——任何异常不外抛）。 */
export class TaskNotify {
	readonly history: TaskHistory;
	private readonly deps: TaskNotifyDeps;
	private readonly seen = new Set<string>();
	private readonly order: string[] = [];

	constructor(deps: TaskNotifyDeps) {
		this.deps = deps;
		this.history = new TaskHistory(deps.config.stateDir, text => this.clean(text));
	}

	private clean(text: string): string {
		return scrubTaskText(redactText(text), this.deps.config.stateDir);
	}

	/** 推送开关仅控制投递，关闭时仍可主动查阅结果。 */
	async notify(evt: TaskNotifyEvent): Promise<void> {
		try {
			const enabled = this.deps.config.task.notifyEnabled;
			if (enabled && this.seen.has(evt.key)) return;
			const dest = this.resolveTarget(evt);
			const id = evt.key.split(":")[1] ?? evt.key;
			this.history.record(evt.originChatKey, {
				id, domain: evt.domain, label: evt.label, result: evt.keyline, failed: evt.failed ?? false,
			}, !enabled ? "disabled" : dest && this.deps.push ? "sending" : "not_sent");
			if (!enabled) return;
			this.markSeen(evt.key);
			if (!dest || !this.deps.push) {
				log.info("[task-notify] 无推送目标或通道，跳过（终态已结算）", { domain: evt.domain, key: evt.key.slice(0, 48) });
				return;
			}
			const text = `${this.clean(evt.badge)} ${this.clean(evt.label)}\n${this.clean(evt.keyline)}\n续查：/tasks show ${id}`;
			try {
				await this.deps.push(dest, text);
				this.history.settle(evt.originChatKey, id, "delivered");
			} catch (err) {
				this.history.settle(evt.originChatKey, id, "failed");
				log.warn("[task-notify] 终态推送失败（不阻塞结算）:", (err as Error).message);
			}
		} catch (err) {
			log.warn("[task-notify] notify 异常（fail-open）:", (err as Error).message);
		}
	}

	private resolveTarget(evt: TaskNotifyEvent): string | undefined {
		// 发起单聊优先（记录任务归属的原会话，离线知情不丢人）；缺省回落配置目标。
		const origin = evt.originChatKey?.includes(":u:") ? evt.originChatKey.slice(evt.originChatKey.indexOf(":u:") + 3) : undefined;
		return origin || this.deps.config.task.notifyChatid || this.deps.config.wecom.notifyChatid || undefined;
	}

	private markSeen(key: string): void {
		if (this.seen.has(key)) return;
		this.seen.add(key);
		this.order.push(key);
		if (this.order.length > DEDUP_CAP) {
			const oldest = this.order.shift();
			if (oldest !== undefined) this.seen.delete(oldest);
		}
	}

	/** 测试观测：是否已去重过该键。 */
	hasSeen(key: string): boolean {
		return this.seen.has(key);
	}
}

/** 终态徽章渲染（域 + 终态 → 符号词典图标 + 标签；宿主固定文案，不经模型）。 */
export function terminalBadge(domain: TaskNotifyDomain, ok: boolean): string {
	switch (domain) {
		case "coding": return ok ? `${ICON.ok} [local:pi] 编码任务完成` : `${ICON.error} [local:pi] 编码任务未达验收`;
		case "shell": return ok ? `${ICON.ok} [shell] 运维任务完成` : `${ICON.error} [shell] 运维任务未达成`;
		case "workflow": return ok ? `${ICON.ok} [workflow] 定时工作流完成` : `${ICON.error} [workflow] 定时工作流执行失败`;
		case "job": return ok ? `${ICON.ok} [job] 后台作业完成` : `${ICON.error} [job] 后台作业异常退出`;
	}
}
