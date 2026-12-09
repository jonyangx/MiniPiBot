/**
 * Gateway 配置摘要渲染（BRD-015 R6）——`minipibot gateway status` 与 `minipibot setup gateway`
 * 共用：各协议监听地址与端口、暴露 skill 列表、认证形态、客户端接入示例
 * （Claude Desktop / Cursor 的 MCP 配置片段与 A2A card URL）。
 * 纯配置视图（不探测网络/不读运行态）；token 只显示「已配置/未配置」，绝不回显原文。
 */
import type { AppConfig } from "../config/config.ts";
import { isLoopback } from "./middleware.ts";

const loopbackTag = (bind: string): string => (isLoopback(bind) ? "loopback" : "非 loopback");

/** 展示用 host 格式化：通配地址映射为本机 loopback，无括号 IPv6 自动补方括号。 */
function displayHost(bind: string): string {
	if (bind === "0.0.0.0") return "127.0.0.1";
	if (bind === "::" || bind === "[::]") return "[::1]";
	return bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
}

export function gatewaySummary(config: AppConfig): string {
	const lines: string[] = [];
	const authOf = (token: string): string => (token ? "Bearer token 已配置" : "无认证（仅 loopback 绑定安全）");
	const a2aOn = config.a2aServerPort > 0;
	const mcpOn = config.mcpServerPort > 0;
	if (!a2aOn && !mcpOn) {
		lines.push("Gateway 未启用（A2A / MCP 端口均为 0）。");
		lines.push("开启示例：minipibot setup a2a --port 41241 --skills <name>（写 config.json）；或设置 MINIPIBOT_A2A_SERVER_PORT=41241 / MINIPIBOT_MCP_SERVER_PORT=41242。");
		lines.push("跨协议共享并发：1（MINIPIBOT_GATEWAY_MAX_CONCURRENCY）；限流：60/min（MINIPIBOT_GATEWAY_RATE_LIMIT）。");
		return lines.join("\n");
	}
	lines.push(`跨协议共享并发：${config.gatewayMaxConcurrency}（MINIPIBOT_GATEWAY_MAX_CONCURRENCY） · 限流 ${config.gatewayRateLimit}/min（MINIPIBOT_GATEWAY_RATE_LIMIT）`);
	if (config.gatewaySkills.length) lines.push(`全局默认暴露名单（gatewaySkills）：${config.gatewaySkills.join(", ")}`);
	if (a2aOn) {
		const cardBase = config.a2aPublicUrl || `http://${displayHost(config.a2aServerBind)}:${config.a2aServerPort}`;
		lines.push("");
		lines.push(`[a2a] ${config.a2aServerBind}:${config.a2aServerPort}（${loopbackTag(config.a2aServerBind)}） · ${authOf(config.a2aServerToken || config.gatewayToken)}`);
		lines.push(`  暴露 skills（MINIPIBOT_A2A_SKILLS）：${config.a2aSkills.join(", ") || "（空——所有调用拒绝）"}`);
		if (config.a2aPublicUrl) lines.push(`  对外地址（a2aPublicUrl）：${config.a2aPublicUrl}`);
		lines.push(`  Agent card：${cardBase}/.well-known/agent-card.json`);
		lines.push("  调用格式：POST / message/send，消息文本 `skill <name> <指令>`（script 类无参）。");
	}
	if (mcpOn) {
		const mcpToken = config.mcpServerToken || config.gatewayToken;
		lines.push("");
		lines.push(`[mcp] ${config.mcpServerBind}:${config.mcpServerPort}（${loopbackTag(config.mcpServerBind)}） · ${authOf(mcpToken)}`);
		lines.push(`  暴露 skills（MINIPIBOT_MCP_SKILLS）：${config.mcpSkills.join(", ") || "（空——所有调用拒绝）"} · 工具名 skill_<name>`);
		if (config.mcpExposePrompts) lines.push("  Prompts 投影：开（prompt 类 skill 的 SKILL.md 正文作为只读模板）");
		lines.push("  Streamable HTTP 接入（Cursor / Claude Desktop，远程形态）：");
		lines.push("  {");
		lines.push('    "mcpServers": {');
		lines.push('      "minipibot": {');
		lines.push(`        "url": "http://127.0.0.1:${config.mcpServerPort}/mcp",`);
		if (mcpToken) {
			lines.push('        "headers": { "Authorization": "Bearer <MINIPIBOT_GATEWAY_TOKEN 或协议独立 token>" }');
		}
		lines.push("      }");
		lines.push("    }");
		lines.push("  }");
		lines.push("  本机 stdio 接入（不占额外内存——纯转发薄壳）：");
		lines.push('  { "mcpServers": { "minipibot": { "command": "minipibot", "args": ["gateway", "mcp-stdio"] } } }');
	}
	if (config.gatewayAllowedOrigins.length) lines.push(`允许的跨域 Origin（MINIPIBOT_MCP_ALLOWED_ORIGINS）：${config.gatewayAllowedOrigins.join(", ")}`);
	return lines.join("\n");
}
