import { readableError } from "../infra/error-message.ts";
import { readRuntimeSection } from "../config/runtime-config.ts";

/**
 * BRD-008 C（FR-6/C8-C10）：平台扩展装配单点（02 §4.6）。
 * 反应/跨代理消息/Discord/Chronos——全部经受管管道；未签收能力缺省不声明（BR-001 硬约束）。
 */

export interface PlatformConfig {
	wecomReactionSupported: boolean;
	discordEnabled: boolean;
	discordEndpoint: string;
	discordTokenEnv: string;
	discordAllowActions: string[];
	messageAgentTimeoutMs: number;
}

export function readPlatformConfig(stateDir: string): PlatformConfig {
	const section = readRuntimeSection<Record<string, unknown>>(stateDir, "platform", {});
	const num = (key: string, fallback: number, min: number, max: number): number => {
		const v = section[key];
		return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
	};
	return {
		wecomReactionSupported: section.reactionSupported === true,
		discordEnabled: section.discordEnabled === true,
		discordEndpoint: typeof section.discordEndpoint === "string" && /^https?:\/\//.test(section.discordEndpoint) ? section.discordEndpoint : "",
		discordTokenEnv: typeof section.discordTokenEnv === "string" ? section.discordTokenEnv : "",
		discordAllowActions: Array.isArray(section.discordAllowActions) ? (section.discordAllowActions as string[]) : [],
		messageAgentTimeoutMs: num("messageAgentTimeoutMs", 60_000, 5_000, 600_000),
	};
}

export interface ScheduleConfig {
	provider: "local" | "chronos";
	chronosEndpoint: string;
	chronosTokenEnv: string;
	chronosPollIntervalMs: number;
}

export function readScheduleConfig(stateDir: string): ScheduleConfig {
	const section = readRuntimeSection<Record<string, unknown>>(stateDir, "schedule", {});
	return {
		provider: section.provider === "chronos" ? "chronos" : "local",
		chronosEndpoint: typeof section.chronosEndpoint === "string" && /^https?:\/\//.test(section.chronosEndpoint) ? section.chronosEndpoint : "",
		chronosTokenEnv: typeof section.chronosTokenEnv === "string" ? section.chronosTokenEnv : "",
		chronosPollIntervalMs: typeof section.chronosPollIntervalMs === "number" && Number.isInteger(section.chronosPollIntervalMs) && section.chronosPollIntervalMs > 0 ? section.chronosPollIntervalMs : 60_000,
	};
}

/** Chronos 远端调度提供方接口（fake 实现受控触发；真实端点待环境签收——BR-005 不回退 local）。 */
export interface CronProvider {
	register(schedule: { workflowId: string; cron: string; timezone?: string }): Promise<{ remoteId: string }>;
	cancel(remoteId: string): Promise<void>;
	/** 轮询/回调触发（fake 注入时钟；真实 endpoint 定期 poll）。 */
	poll(): Promise<Array<{ remoteId: string; workflowId: string; triggeredAt: number }>>;
}

export function createFakeCronProvider(): CronProvider {
	const registry = new Map<string, { workflowId: string; cron: string }>();
	return {
		async register(schedule) {
			const remoteId = `chronos_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
			registry.set(remoteId, { workflowId: schedule.workflowId, cron: schedule.cron });
			return { remoteId };
		},
		async cancel(remoteId) {
			registry.delete(remoteId);
		},
		async poll() {
			// fake：所有注册项到点触发（受控时钟由测试注入——生产 poll 走 chronos endpoint）。
			return [...registry.entries()].map(([remoteId, entry]) => ({
				remoteId,
				workflowId: entry.workflowId,
				triggeredAt: Date.now(),
			}));
		},
	};
}

/** Discord 适配器 seam（fake 实现——真实账户逐项签收待环境）。 */
export interface DiscordAdapter {
	readonly kind: string;
	fetchMessages(channelId: string, limit: number): Promise<Array<{ id: string; content: string; author: string }>>;
	searchMembers(query: string): Promise<Array<{ id: string; username: string }>>;
	createThread(channelId: string, name: string): Promise<{ threadId: string }>;
	executeAction(action: string, params: Record<string, unknown>): Promise<string>;
}

export function createFakeDiscordAdapter(): DiscordAdapter {
	return {
		kind: "fake",
		async fetchMessages(channelId, limit) {
			return Array.from({ length: Math.min(limit, 3) }, (_, i) => ({ id: `msg-${i}`, content: `fake message ${i} in ${channelId}`, author: "fake-user" }));
		},
		async searchMembers(query) {
			return [{ id: "member-1", username: `fake-${query}` }];
		},
		async createThread(channelId, name) {
			return { threadId: `thread-${channelId}-${name.slice(0, 12)}` };
		},
		async executeAction(action, params) {
			return `fake-discord:${action}(${JSON.stringify(params).slice(0, 60)})`;
		},
	};
}

/** 通道反应 seam（fake transport 实现——reactionSupported=true 后真实通道逐家签收）。 */
export interface ChannelReaction {
	react(messageId: string, emoji: string): Promise<void>;
}

export function createFakeChannelReaction(): ChannelReaction {
	const reactions: Array<{ messageId: string; emoji: string }> = [];
	return {
		async react(messageId, emoji) {
			reactions.push({ messageId, emoji });
		},
	};
}


/* ---------------- BUG-TAF-1 修复：message_agent 跨代理消息动作族（FR-6③/AC-6，02 §4.3③） ---------------- */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ManagedInvocation, type InvocationScope } from "../agent/tool-invocation.ts";

/** 跨代理消息注册表条目（内存态——不跨重启）。 */
export interface MessageAgentEntry {
	sendKey: string;
	target: string;
	skill: string;
	status: "sent" | "waiting" | "completed" | "failed" | "cancelled";
	result?: string;
	createdAt: number;
	endedAt?: number;
	reasonCode?: string;
}

export type A2aSendFunction = (target: string, message: string, signal?: AbortSignal) => Promise<string>;

/** 注册表（进程级内存态——终态唯一 CAS；wait 有界超时；cancel 终止等待）。 */
export class MessageAgentRegistry {
	private static readonly MAX_ENTRIES = 256;
	private readonly entries = new Map<string, MessageAgentEntry>();
	private readonly resolvers = new Map<string, Set<() => void>>();

	private notifyWaiters(sendKey: string): void {
		const set = this.resolvers.get(sendKey);
		if (!set) return;
		this.resolvers.delete(sendKey);
		for (const wake of set) wake();
	}

	send(target: string, skill: string, result: string): string {
		const sendKey = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		while (this.entries.size >= MessageAgentRegistry.MAX_ENTRIES) {
			const oldest = this.entries.keys().next().value;
			if (!oldest) break;
			this.entries.delete(oldest);
			this.notifyWaiters(oldest);
		}
		this.entries.set(sendKey, { sendKey, target, skill, status: "sent", result, createdAt: Date.now() });
		return sendKey;
	}

	/** a2aSend 同步完成（blocking:true）→ 标记 completed。 */
	complete(sendKey: string): void {
		const entry = this.entries.get(sendKey);
		if (entry && (entry.status === "sent" || entry.status === "waiting")) {
			entry.status = "completed";
			entry.endedAt = Date.now();
			this.notifyWaiters(sendKey);
		}
	}

	get(sendKey: string): MessageAgentEntry | undefined {
		return this.entries.get(sendKey);
	}

	/** 有界等待：完成/超时/取消——先落定者胜（终态唯一 CAS；事件驱动零定时器泄漏）。 */
	async wait(sendKey: string, timeoutMs: number, signal?: AbortSignal): Promise<MessageAgentEntry> {
		const entry = this.entries.get(sendKey);
		if (!entry) throw new Error(`消息 ${sendKey} 不存在。`);
		if (entry.status === "completed" || entry.status === "failed" || entry.status === "cancelled") return entry;
		if (signal?.aborted) return entry;
		entry.status = "waiting";
		return await new Promise<MessageAgentEntry>((resolve) => {
			let done = false;
			const finish = (): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				const set = this.resolvers.get(sendKey);
				if (set) {
					set.delete(finish);
					if (set.size === 0) this.resolvers.delete(sendKey);
				}
				resolve(this.entries.get(sendKey) ?? entry);
			};
			const onAbort = (): void => { finish(); };
			const timer = setTimeout(() => {
				const e = this.entries.get(sendKey);
				if (e && (e.status === "waiting" || e.status === "sent")) {
					e.status = "failed";
					e.reasonCode = "wait_timeout";
					e.endedAt = Date.now();
				}
				finish();
			}, timeoutMs);
			let set = this.resolvers.get(sendKey);
			if (!set) {
				set = new Set();
				this.resolvers.set(sendKey, set);
			}
			set.add(finish);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** 终止等待（终态唯一：仅 waiting/sent 可转 cancelled——先落定者胜）。 */
	cancel(sendKey: string): MessageAgentEntry | undefined {
		const entry = this.entries.get(sendKey);
		if (!entry) return undefined;
		if (entry.status === "waiting" || entry.status === "sent") {
			entry.status = "cancelled";
			entry.reasonCode = "cancelled";
			entry.endedAt = Date.now();
			this.notifyWaiters(sendKey);
		}
		return entry;
	}
}

/** message_agent 工具（op 联合 send|wait|cancel|status；privileged 注入能力门——a2aAgents 配置）。 */
export function createMessageAgentTool(opts: {
	stateDir: string;
	scope: InvocationScope;
	invocation: ManagedInvocation;
	a2aAgents: Array<{ name: string; baseUrl: string; token?: string }>;
	registry: MessageAgentRegistry;
	a2aSend: A2aSendFunction;
	timeoutMs?: number;
}): ToolDefinition {
	const timeoutMs = opts.timeoutMs ?? 60_000;
	async function managed(input: {
		verb: string; effect: "read" | "write"; args: Record<string, unknown>; target?: string;
		signal?: AbortSignal; needsApproval?: boolean; actual: () => Promise<string>;
	}): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean }> {
		const receipt = await opts.invocation.invoke(
			{ toolId: "minipibot/message_agent", verb: input.verb, effectiveArgs: input.args, target: input.target, backend: "a2a:message_agent", effect: input.effect },
			opts.scope,
			{ needsApproval: input.needsApproval ?? false, signal: input.signal, execute: async () => {
				try { return { text: await input.actual() }; }
				catch (err) { return { text: "", error: readableError(err) }; }
			} },
		);
		if (receipt.status === "succeeded") {
			return { content: [{ type: "text", text: receipt.summary || "完成。" }], details: { callId: receipt.callId } };
		}
		return { content: [{ type: "text", text: `${receipt.reasonCode ?? receipt.status}：${receipt.summary}` }], details: { callId: receipt.callId }, isError: true };
	}
	return {
		name: "message_agent",
		label: "Cross-agent message",
		description: "Send messages to configured A2A agents (send/wait/cancel/status). Targets must be in the operator-configured agent list. Wait is bounded; cancel stops with unique terminal state.",
		promptGuidelines: ["跨代理消息：目标须在运营者配置的 A2A agent 白名单内；wait 有界（超时可续查）；cancel 终态唯一。"],
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "send | wait | cancel | status" },
				target: { type: "string", description: "A2A agent 名" },
				message: { type: "string", description: "send: 消息文本（含 skill 标注）" },
				sendKey: { type: "string", description: "wait/cancel/status: 消息 ID" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const op = typeof input.op === "string" ? input.op : "";
			const target = typeof input.target === "string" ? input.target : "";
			const message = typeof input.message === "string" ? input.message : "";
			const sendKey = typeof input.sendKey === "string" ? input.sendKey : "";
			return await managed({
				verb: op || "unknown", effect: op === "send" ? "write" : "read",
				args: { op, ...(target ? { target } : {}), ...(message ? { messageBytes: Buffer.byteLength(message) } : {}), ...(sendKey ? { sendKey } : {}) },
				target: target || undefined, signal, needsApproval: op === "send",
				actual: async () => {
					switch (op) {
						case "send": {
							if (!target || !message) return "参数无效：send 需要 target 与 message。";
							if (!opts.a2aAgents.some((a) => a.name === target)) {
								throw new Error(`REJECTED: agent「${target}」不在 A2A 白名单（可用：${opts.a2aAgents.map((a) => a.name).join("、") || "无"}）——名单边界不突破。`);
							}
							// A2A 传输复用（a2a_call 同管道 blocking:true）；消息 payload 标注 skill。
							const result = await opts.a2aSend(target, message, signal);
							const key = opts.registry.send(target, "a2a", result);
							// blocking:true → a2aSend 同步完成 → 标记 completed（wait 可立即查终态）。
							opts.registry.complete(key);
							return `已发送到 ${target}（sendKey=${key}）。用 wait/status 查询；cancel 终止。\n结果：${result.slice(0, 500)}`;
						}
						case "wait": {
							if (!sendKey) return "参数无效：wait 需要 sendKey。";
							const entry = await opts.registry.wait(sendKey, timeoutMs, signal);
							return entry.status === "completed"
								? `消息 ${sendKey} 已完成：${(entry.result ?? "").slice(0, 500)}`
								: entry.status === "cancelled"
									? `消息 ${sendKey} 已取消。`
									: `消息 ${sendKey} 等待超时（${Math.round(timeoutMs / 1000)}s）——用 status 续查或 cancel 终止。`;
						}
						case "cancel": {
							if (!sendKey) return "参数无效：cancel 需要 sendKey。";
							const entry = opts.registry.cancel(sendKey);
							return entry ? `消息 ${sendKey} 已取消（终态 ${entry.status}）。` : `消息 ${sendKey} 不存在。`;
						}
						case "status": {
							if (!sendKey) return "参数无效：status 需要 sendKey。";
							const entry = opts.registry.get(sendKey);
							if (!entry) return `消息 ${sendKey} 不存在。`;
							return `消息 ${sendKey}：${entry.status}${entry.reasonCode ? `（${entry.reasonCode}）` : ""}${entry.result ? `\n结果：${entry.result.slice(0, 500)}` : ""}`;
						}
						default:
							return "参数无效：op 需要 send | wait | cancel | status。";
					}
				},
			});
		},
	};
}
