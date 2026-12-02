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
