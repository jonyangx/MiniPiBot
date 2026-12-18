/**
 * Gateway 可复用 HTTP 监听宿主工厂（BRD-015 R1）——每个已启用协议实例化一个独立端口监听器。
 * 统一管控：/healthz 探针、限流（429）、Origin 校验（403）、恒定时间 Bearer 认证（401）、
 * body 字节上限（413）、单请求超时（abort 透传）、请求 ID 与结构化审计、优雅关停
 * （server.close() + closeAllConnections 兜底——keep-alive 不悬挂）。
 * 安全治理全部前置在本层，协议适配器（A2A/MCP）只收已过门禁的请求——绝不依赖 SDK 默认无认证行为。
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import { callerAllowsProtocol, type GatewayCaller } from "./callers.ts";
import { callerIdOf, FixedWindowRateLimiter, isLoopback, matchCaller, originAllowed, timingSafeBearerMatch } from "./middleware.ts";
import { log } from "../infra/logger.ts";

export const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024;

/** 校验 loopback 监听时的 Host 头（防 DNS Rebinding 同源 GET 绕过 Origin 检查）。 */
function hostAllowedForLoopback(hostHeader: string | undefined): boolean {
	if (!hostHeader) return true;
	const trimmed = hostHeader.trim().toLowerCase();
	if (!trimmed) return true;
	let hostname = trimmed;
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		if (end < 0) return false;
		hostname = trimmed.slice(0, end + 1);
	} else {
		const colon = trimmed.indexOf(":");
		hostname = colon >= 0 ? trimmed.slice(0, colon) : trimmed;
	}
	return isLoopback(hostname);
}

export interface GatewayRequestContext {
	req: IncomingMessage;
	res: ServerResponse;
	/** 去查询串的路径名 */
	pathname: string;
	requestId: string;
	/** token 摘要前 8 位或 anonymous（审计用，不含原文）；caller 命中时为 caller:<name> */
	callerId: string;
	/** 命中的 named caller（BRD-015 R7.1；公共 token / 匿名请求 = undefined） */
	caller?: GatewayCaller;
	/** 请求体（已过 256KiB 上限） */
	body: Buffer;
	/** 单请求超时 + 客户端断连 合并 abort 信号 */
	signal: AbortSignal;
	/** 协议适配器可回填能力名（审计 capability 字段） */
	capability?: string;
}

export interface GatewayAuditEntry {
	requestId: string;
	protocol: string;
	method: string;
	capability: string;
	callerId: string;
	status: number;
	durationMs: number;
}

export interface GatewayListenerOptions {
	protocol: string;
	bind: string;
	port: number;
	/** /healthz 的 version 字段（应用版本） */
	version: string;
	/** Bearer token（空 = loopback 匿名；非 loopback 无 token 在 gateway.start 已 fail-closed 拒绝） */
	token: string;
	/** named caller 凭据（BRD-015 R7.1）：命中即认证并携带命名身份与 skill 子集；未命中走公共 token 兜底链 */
	callers?: readonly GatewayCaller[];
	/** 允许的跨域 Origin（携带 Origin 且不在列表 → 403） */
	allowedOrigins: string[];
	rateLimitPerMin: number;
	requestTimeoutMs: number;
	bodyLimitBytes?: number;
	/** 免认证只读路由（仅限公开元数据：A2A agent card；/healthz 由本层处理） */
	isPublicRoute?: (method: string, pathname: string) => boolean;
	handle: (ctx: GatewayRequestContext) => Promise<void>;
	audit?: (entry: GatewayAuditEntry) => void;
}

export interface GatewayListener {
	start(): Promise<{ port: number }>;
	close(): Promise<void>;
}

const rpcJson = (status: number, res: ServerResponse, payload: unknown): void => {
	if (res.destroyed || res.writableEnded || res.headersSent) return;
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(payload));
};

export function createGatewayListener(opts: GatewayListenerOptions): GatewayListener {
	const bodyLimit = opts.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES;
	const limiter = new FixedWindowRateLimiter(opts.rateLimitPerMin);
	const server = http.createServer((req, res) => {
		const started = Date.now();
		const requestId = randomUUID();
		const pathname = (req.url ?? "/").split("?")[0] ?? "/";
		const authHeader = req.headers.authorization;
		// 适配器经 ctx.capability 回填能力名（审计用）；门禁层即拒绝时回落路径名。
		let ctxRef: GatewayRequestContext | undefined;
		// named caller（BRD-015 R7.1）：认证序在下方执行；审计 finish 事件按命中态取 callerId。
		let matchedCaller: GatewayCaller | undefined;
		const requestCallerId = (): string => (matchedCaller ? `caller:${matchedCaller.name}` : callerIdOf(authHeader));

		// 审计：finish 事件取最终 status 与适配器回填的 capability。
		res.on("finish", () => {
			opts.audit?.({
				requestId,
				protocol: opts.protocol,
				method: req.method ?? "?",
				capability: pathname === "/healthz" ? "/healthz" : (ctxRef?.capability ?? pathname),
				callerId: requestCallerId(),
				status: res.statusCode,
				durationMs: Date.now() - started,
			});
		});

		// 内置健康探针：免认证、免限流、固定最小载荷（不泄露技能/模型/运行态细节）。
		if (req.method === "GET" && pathname === "/healthz") {
			rpcJson(200, res, { status: "ok", protocol: opts.protocol, version: opts.version });
			return;
		}
		// DNS Rebinding 防护：loopback 监听拒绝非 loopback Host 头（拦截同源 GET 绕过 Origin）。
		if (isLoopback(opts.bind) && !hostAllowedForLoopback(req.headers.host)) {
			rpcJson(403, res, { error: { code: -32001, message: "host not allowed" } });
			return;
		}
		// Origin / DNS Rebinding 防护：恶意网页向 loopback 监听发起跨域请求 → 403。
		if (!originAllowed(req.headers.origin, opts.allowedOrigins)) {
			rpcJson(403, res, { error: { code: -32001, message: "origin not allowed" } });
			return;
		}
		// 认证序（BRD-015 R7.1）：named caller 先匹配——命中即认证并携带命名身份，该 caller 无本协议
		// 权限 → 403（区别于 401 的「未认证」）；未命中走公共 token 兜底链（存量部署零改动）。
		// 公开只读路由豁免公共 token；认证先于主限流，防未认证请求耗尽全局配额。
		const isPublic = opts.isPublicRoute?.(req.method ?? "", pathname) ?? false;
		matchedCaller = opts.callers?.length ? matchCaller(authHeader, opts.callers) : undefined;
		if (matchedCaller && !callerAllowsProtocol(matchedCaller, opts.protocol)) {
			rpcJson(403, res, { error: { code: -32001, message: `forbidden：caller ${matchedCaller.name} 无 ${opts.protocol} 协议访问权限` } });
			return;
		}
		if (!matchedCaller && opts.token && !isPublic && !timingSafeBearerMatch(authHeader, opts.token)) {
			res.setHeader("www-authenticate", "Bearer");
			rpcJson(401, res, { error: { code: -32001, message: "unauthorized：缺少或错误的 Bearer token" } });
			return;
		}
		// 限流：固定窗口计数，超限 429 立即拒绝。
		if (!limiter.allow()) {
			rpcJson(429, res, { error: { code: -32000, message: `rate limited：超过每分钟 ${opts.rateLimitPerMin} 次请求上限` } });
			return;
		}

		// 请求体上限与超时共用收尾路径。响应已开始时关闭连接，由适配器清理流。
		const abort = new AbortController();
		const chunks: Buffer[] = [];
		let size = 0;
		const fail = (status: number, code: number, message: string): void => {
			if (res.destroyed || res.writableEnded) return;
			if (res.headersSent) {
				res.destroy();
				return;
			}
			if (!req.readableEnded) {
				req.pause();
				res.setHeader("connection", "close");
			}
			rpcJson(status, res, { error: { code, message } });
		};
		const timer = setTimeout(() => {
			fail(504, -32000, `gateway timeout：请求处理超过 ${opts.requestTimeoutMs}ms 预算`);
			abort.abort();
		}, opts.requestTimeoutMs);
		timer.unref?.();
		const clearTimer = (): void => { clearTimeout(timer); };
		res.on("finish", clearTimer);
		req.on("data", (chunk: Buffer) => {
			if (abort.signal.aborted) return;
			size += chunk.length;
			if (size > bodyLimit) {
				fail(413, -32602, `请求体超过上限 ${bodyLimit} 字节`);
				abort.abort();
				clearTimer();
				return;
			}
			chunks.push(chunk);
		});
		req.on("error", () => {
			abort.abort();
			clearTimer();
			res.destroy();
		});
		// 客户端断连检测必须挂在 res（连接级）而非 req——Node ≥16 的 req 'close' 在 body 读完
		// 即触发（执行还在进行），会在正常处理中途误杀（abort）请求。
		res.on("close", () => {
			clearTimer();
			if (!res.writableFinished) abort.abort();
		});
		req.on("end", () => {
			if (abort.signal.aborted || res.destroyed || res.writableEnded) return;
			const ctx: GatewayRequestContext = {
				req, res, pathname, requestId,
				callerId: requestCallerId(),
				caller: matchedCaller,
				body: Buffer.concat(chunks),
				signal: abort.signal,
			};
			ctxRef = ctx;
				void Promise.resolve().then(() => opts.handle(ctx)).catch((error: unknown) => {
				if (!abort.signal.aborted) {
					const msg = String((error as { message?: unknown })?.message ?? error).slice(0, 200);
					fail(500, -32603, `internal: ${msg}`);
					abort.abort();
				}
			});
		});
	});
	server.headersTimeout = 10_000;
	server.keepAliveTimeout = 15_000;

	return {
		start: () => new Promise((resolve, reject) => {
			const onStartError = (err: Error) => reject(err);
			server.once("error", onStartError);
			server.listen(opts.port, opts.bind, () => {
				server.off("error", onStartError);
				server.on("error", (err) => {
					log.error("[gateway] listener runtime error:", err.message);
				});
				const port = (server.address() as { port: number } | null)?.port ?? opts.port;
				resolve({ port });
			});
		}),
		close: () => new Promise((done) => {
			server.close(() => done());
			// keep-alive 长连接关停兜底：销毁现存连接，close() 不被悬挂（BRD-015 §6 优雅关停）。
			server.closeAllConnections?.();
		}),
	};
}
