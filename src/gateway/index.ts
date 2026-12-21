/**
 * Gateway 统一工厂（BRD-015 R1）——按配置启动各已启用协议的独立端口监听实例。
 * serve.ts 唯一接线点：createGateway(deps).start() → GatewayHandle（endpoints/statusLine/close）。
 * 启动时 fail-fast：非 loopback 绑定且无 token 拒启（fail-closed）；端口冲突（同端口 +
 * 重叠绑定地址）拒绝；启动中途任一监听器失败回滚关闭已启动的其他监听器。
 */
import { createA2aAdapter } from "./protocols/a2a.ts";
import { createMcpAdapter } from "./protocols/mcp.ts";
import type { GatewayProtocolAdapter } from "./protocols/types.ts";
import type { GatewayCaller } from "./callers.ts";
import { createGatewayListener, type GatewayAuditEntry, type GatewayListener } from "./server.ts";
import { isLoopback } from "./middleware.ts";
import { log } from "../infra/logger.ts";
import type { CapabilityCatalog } from "./catalog.ts";
import type { GatewayConcurrency } from "./concurrency.ts";

export interface GatewayProtocolConfig {
	port: number;
	bind: string;
	token: string;
	skills: string[];
	allowedOrigins: string[];
	/** 该协议的独立 token 环境变量名（fail-closed 报错指名） */
	tokenEnv: string;
	/** 可选对外公网/反代 URL（A2A agent card url 覆盖） */
	publicUrl?: string;
}

export interface GatewayDeps {
	version: string;
	a2a: GatewayProtocolConfig;
	mcp: GatewayProtocolConfig & { exposePrompts: boolean };
	catalog: CapabilityCatalog;
	concurrency: GatewayConcurrency;
	/** 全协议每分钟请求上限（固定窗口，各监听器独立计数） */
	rateLimitPerMin: number;
	/** 单请求处理预算（abort 透传给适配器，超时回 504） */
	requestTimeoutMs: number;
	/** 结构化审计接收器（缺省写标准结构化日志，绝不含 token 原文或参数）。 */
	audit?: (entry: GatewayAuditEntry) => void;
	/** named caller 凭据（BRD-015 R7.1；serve 装配经 parseGatewayCallers 解析后传入，跨协议共享） */
	callers?: readonly GatewayCaller[];
}

export interface GatewayEndpoint {
	protocol: string;
	bind: string;
	port: number;
	skills: number;
}

export interface GatewayHandle {
	endpoints: GatewayEndpoint[];
	/** /status Gateway 行：未启用 → undefined；开启逐协议列出监听地址与暴露数 */
	statusLine(): string;
	close(): Promise<void>;
}

/** 绑定地址归一与重叠判定：localhost↔127.0.0.1、[::1]↔::1 视为等价；任一通配即冲突。 */
export function bindsOverlap(a: string, b: string): boolean {
	const norm = (h: string): string => {
		const s = h.trim().toLowerCase();
		if (s === "localhost") return "127.0.0.1";
		if (s === "[::1]") return "::1";
		if (s === "[::]") return "::";
		return s;
	};
	const na = norm(a);
	const nb = norm(b);
	const wild = (h: string) => h === "" || h === "0.0.0.0" || h === "::";
	return na === nb || wild(na) || wild(nb);
}

export function createGateway(deps: GatewayDeps): { start(): Promise<GatewayHandle> } {
	const enabled: Array<{ protocol: string; cfg: GatewayProtocolConfig & { exposePrompts?: boolean }; adapter: GatewayProtocolAdapter }> = [];
	if (deps.a2a.port > 0) {
		enabled.push({
			protocol: "a2a", cfg: deps.a2a,
			adapter: createA2aAdapter({ skills: deps.a2a.skills, catalog: deps.catalog, concurrency: deps.concurrency, version: deps.version, bind: deps.a2a.bind, port: deps.a2a.port, publicUrl: deps.a2a.publicUrl }),
		});
	}
	// MCP 适配器仅在端口启用时创建（SDK 在适配器 handle 内懒加载——未启用零加载）。
	if (deps.mcp.port > 0) {
		enabled.push({
			protocol: "mcp", cfg: deps.mcp,
			adapter: createMcpAdapter({ skills: deps.mcp.skills, catalog: deps.catalog, concurrency: deps.concurrency, version: deps.version, exposePrompts: deps.mcp.exposePrompts }),
		});
	}

	const start = async (): Promise<GatewayHandle> => {
		// fail-closed：非 loopback 绑定必须配 token（任意协议暴露面不能裸奔）。
		for (const { protocol, cfg } of enabled) {
			if (!isLoopback(cfg.bind) && !cfg.token) {
				throw new Error(`Gateway ${protocol} server 绑定 ${cfg.bind}（非 loopback）必须配置 ${cfg.tokenEnv}（或公共 MINIPIBOT_GATEWAY_TOKEN，Bearer 认证）`);
			}
		}
		// 端口冲突 fail-fast：同端口 + 绑定重叠 → 拒绝启动。
		for (let i = 0; i < enabled.length; i++) {
			for (let j = i + 1; j < enabled.length; j++) {
				const a = enabled[i]!, b = enabled[j]!;
				if (a.cfg.port === b.cfg.port && bindsOverlap(a.cfg.bind, b.cfg.bind)) {
					throw new Error(`Gateway 端口冲突：${a.protocol} 与 ${b.protocol} 均监听 ${b.cfg.bind}:${b.cfg.port}——请为各协议分配独立端口`);
				}
			}
		}
		const auditSink = deps.audit ?? ((entry: GatewayAuditEntry) => {
			log.info("[gateway] audit", entry);
		});
		const listeners: Array<{ protocol: string; cfg: (typeof enabled)[number]["cfg"]; listener: GatewayListener; port: number }> = [];
		try {
			for (const { protocol, cfg, adapter } of enabled) {
				const listener = createGatewayListener({
					protocol,
					bind: cfg.bind,
					port: cfg.port,
					version: deps.version,
					token: cfg.token,
					callers: deps.callers,
					allowedOrigins: cfg.allowedOrigins,
					rateLimitPerMin: deps.rateLimitPerMin,
					requestTimeoutMs: deps.requestTimeoutMs,
					isPublicRoute: (method, pathname) => adapter.isPublicRoute(method, pathname),
					handle: (ctx) => adapter.handle(ctx),
					audit: auditSink,
				});
				const { port } = await listener.start();
				listeners.push({ protocol, cfg, listener, port });
			}
		} catch (error) {
			// 启动中途失败：回滚关闭已启动的其他监听器（不留半开端口）。
			await Promise.allSettled(listeners.map(({ listener }) => listener.close()));
			throw error;
		}
		const endpoints: GatewayEndpoint[] = listeners.map(({ protocol, cfg, port }) => ({ protocol, bind: cfg.bind, port, skills: cfg.skills.length }));
		return {
			endpoints,
			statusLine: () => {
				if (!endpoints.length) return "未启用";
				return endpoints.map((e) => `${e.protocol}(${e.bind}:${e.port}, ${e.skills} skills)`).join(", ");
			},
			close: async () => {
				await Promise.allSettled(listeners.map(({ listener }) => listener.close()));
			},
		};
	};
	return { start };
}
