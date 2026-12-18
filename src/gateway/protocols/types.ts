/**
 * Gateway 协议适配器接口（BRD-015 R1）。
 * 每个协议（A2A / MCP / 未来 Webhook 等）实现一个适配器：声明认证豁免路由、
 * 处理已过宿主门禁（限流/Origin/Bearer/256KiB body）的请求、可选回填审计能力名。
 * 宿主（server.ts）不认识具体协议——新增协议 = 新增一个适配器文件 + gateway 配置插槽。
 */
import type { GatewayRequestContext } from "../server.ts";

export type { GatewayRequestContext };

export interface GatewayProtocolAdapter {
	/** 协议名（/healthz 载荷、审计、/status 展示） */
	readonly name: string;
	/** 免认证只读路由（公开元数据，如 A2A agent card 双路径；/healthz 由宿主统一处理） */
	isPublicRoute(method: string, pathname: string): boolean;
	/** 处理请求：写响应由适配器负责（A2A 直写 JSON；MCP 经官方 SDK transport 直写 req/res） */
	handle(ctx: GatewayRequestContext): Promise<void>;
}
