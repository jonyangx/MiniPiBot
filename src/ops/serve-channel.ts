import { WeComBotClient } from "../channel/wecom.ts";
import type { AppConfig } from "../config/config.ts";

/** 统一致命收尾（serve.ts serveFatal；依赖注入避免 serve ↔ serve-channel 模块环）。 */
type ServeFatal = (err: unknown) => Promise<void>;

export interface WeComChannelDeps {
	config: AppConfig;
	/** /update 候选态回调期读取（confirm 提交后置空——onFatal 分流随之回退非候选形态）。 */
	getCandidateStateDir: () => string | undefined;
	/** 回调期读取：shutdown 在装配尾段定义后回填（onFatal 非候选分支优雅停机）。 */
	getRequestShutdown: () => ((signal: string, code?: number) => void) | undefined;
	/** 回调期读取：审批恢复推送在 approval.restoreOnBoot 接线后回填。 */
	getNotifyRecoveredApprovals: () => (() => Promise<void>) | undefined;
	serveFatal: ServeFatal;
}

export interface WeComChannel {
	client: WeComBotClient | null;
	/** 通道就绪 resolver（shutdown 关停即 resolve false；离线模式 undefined）。 */
	resolveChannelReady: ((ready: boolean) => void) | undefined;
	/** 限时等待 WebSocket 认证（超时返 false；离线模式 undefined）。 */
	waitForChannelReady: ((timeoutMs: number) => Promise<boolean>) | undefined;
	/** /update 候选启动验证 Promise（认证成功 resolve / 失败 reject；仅候选形态创建）。 */
	authentication: Promise<void> | undefined;
	/** 候选验证失败 resolver（候选形态构造期已被 Promise executor 同步置位）。 */
	authenticationFailed: ((error: Error) => void) | undefined;
}

/**
 * 装配企微通道：认证/就绪 Promise 脚手架 + WeComBotClient。
 * F17（BRD-048）自 serveMain 拆出的装配单元——依赖显式传参，无共享可变模块态；
 * 回调期才可得的晚绑定依赖（候选态 / shutdown / 恢复审批推送）以 getter 注入。
 */
export function buildWeComChannel(deps: WeComChannelDeps): WeComChannel {
	const { config, serveFatal } = deps;
	const { enabled, botId, secret } = config.wecom;
	// 更新候选启动验证需等通道认证就绪再 confirm 事务（认证失败/超时 → 回滚）；
	// 自修重启握手 / 回滚告警推送也复用通道认证状态（防未认证即写 boot-ready 或推送被静默丢弃）。
	let authenticated: (() => void) | undefined;
	let authenticationFailed: ((error: Error) => void) | undefined;
	let resolveChannelReady: ((ready: boolean) => void) | undefined;
	const channelReady = enabled ? new Promise<boolean>((resolve) => {
		resolveChannelReady = resolve;
	}) : undefined;
	const waitForChannelReady = channelReady ? (timeoutMs: number): Promise<boolean> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), timeoutMs);
			timer.unref?.();
		});
		return Promise.race([channelReady, timeout]).finally(() => {
			if (timer) clearTimeout(timer);
		});
	} : undefined;
	const authentication = enabled && deps.getCandidateStateDir() ? new Promise<void>((resolve, reject) => {
		authenticated = resolve;
		authenticationFailed = reject;
	}) : undefined;
	// Authentication can fail before the rest of startup reaches the readiness check.
	void authentication?.catch(() => {});
	const client = enabled ? new WeComBotClient({
		botId,
		secret,
		onAuthenticated: () => {
			resolveChannelReady?.(true);
			authenticated?.();
			void deps.getNotifyRecoveredApprovals()?.();
		},
		onFatal: () => {
			resolveChannelReady?.(false);
			const reason = "企业微信连接终止";
			if (deps.getCandidateStateDir()) {
				authenticationFailed?.(new Error(reason));
				void serveFatal(new Error(reason));
			} else {
				const requestShutdown = deps.getRequestShutdown();
				if (requestShutdown) requestShutdown(reason, 1);
				else void serveFatal(new Error(reason));
			}
		},
	}) : null;
	return { client, resolveChannelReady, waitForChannelReady, authentication, authenticationFailed };
}
