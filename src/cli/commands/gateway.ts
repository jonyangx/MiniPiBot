/**
 * BRD-016 R7：gateway 命令挂载（BRD-015）。
 * status —— 配置视图（gatewaySummary）；mcp-stdio —— 本机 stdio↔loopback MCP 转发薄壳
 * （动态加载，绝不触 Pi SDK/ModelRuntime；dist/minipibot 入口已最早分派直跑薄壳，
 * 源码形态经本分支兜底）。
 */
import { EXIT, type CliCommand } from "../framework.ts";
import { Out } from "../output.ts";
import { gatewaySummary } from "../../gateway/describe.ts";

export const command: CliCommand = {
	name: "gateway",
	summary: "对外服务网关：status（监听/名单/接入示例）· mcp-stdio（stdio↔loopback 转发薄壳）",
	usage: "gateway [status | mcp-stdio [--port <端口>] [--token <env 名>]]",
	run: async (ctx) => {
		const out = new Out(ctx.io, ctx.flags);
		const [sub, ...rest] = ctx.args;
		if (sub === "mcp-stdio") {
			// 懒加载（R1.2/R5.4）：动态 import 薄壳，纯协议转发零 Pi 依赖。
			const { runMcpStdioBridge } = await import("../../gateway/mcp-stdio.ts");
			return runMcpStdioBridge(rest);
		}
		if (sub && sub !== "status") {
			return out.error(`未知 gateway 子命令: ${sub}（支持 status、mcp-stdio）`, EXIT.usage);
		}
		const summary = gatewaySummary(ctx.config);
		if (ctx.flags.json) return out.json({ summary }, summary);
		ctx.io.stdout.write(`${summary}\n`);
		return EXIT.ok;
	},
};
