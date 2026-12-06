/**
 * BRD-016 R2.3/R8：doctor 命令——渲染抽离（原 printChecks 写死在 cli.ts）；
 * --json 输出结构化载荷（监控/CI 接入）。退出码：存在 error 项 → 3（R1.4）。
 * BRD-008 B（OBSP-2）：--tool-audit <callId> 审计对账（AC-1～3/5/6/7 验收入口）；
 * --tools 输出工具目录状态矩阵（AC-1：ID/名称/组/来源/状态/缺失依赖）。
 */
import { EXIT, type CliCommand } from "../framework.ts";
import { Out } from "../output.ts";
import { doctorExitCode, runDoctor, runToolAuditQuery, type DoctorCheck } from "../../ops/doctor.ts";
import type { AppConfig } from "../../config/config.ts";

export function renderChecks(checks: DoctorCheck[]): string {
	const lines: string[] = [];
	for (const c of checks) {
		lines.push(`[${c.status.toUpperCase().padEnd(5)}] ${c.label} — ${c.detail}`);
		if (c.fixedNote) lines.push(`        ↳ 已修复: ${c.fixedNote}`);
		if (c.suggestion) lines.push(`        ↳ 建议: ${c.suggestion}`);
	}
	const n = (s: string) => checks.filter((c) => c.status === s).length;
	lines.push(
		`诊断完成: ${n("ok")} ok / ${n("warn")} warn / ${n("error")} error / ${n("info")} info`
			+ (n("error") > 0 ? "（存在 error，请先处理）" : ""),
	);
	return lines.join("\n");
}

/** BRD-008 B（OBSP-2）：doctor --tool-audit <callId>——ToolAuditStore 脱敏查询（读取 0 执行）。 */
export function renderToolAuditQuery(config: AppConfig, callId: string): { lines: string[]; exit: number } {
	const result = runToolAuditQuery(config, callId);
	const header = `minipibot doctor --tool-audit ${callId}（state: ${config.stateDir}）`;
	if (!result.found) {
		return { lines: [header, result.lines[0] ?? "保留范围内无记录。"], exit: EXIT.error };
	}
	const lines = [
		header,
		`审计事件 ${result.events} 条（终态唯一；固定字段投影，无原始参数）${result.corrupt ? "【注意：存储存在损坏诊断】" : ""}:`,
		...result.lines.map((line) => `  ${line}`),
	];
	return { lines, exit: EXIT.ok };
}

export const command: CliCommand = {
	name: "doctor",
	summary: "体检：环境/配置/服务/磁盘/日志/平台逐项诊断并给建议",
	usage: "[--fix] [--tools] [--tool-audit <callId>] [--json]",
	run: async (ctx) => {
		const out = new Out(ctx.io, ctx.flags);
		const fix = ctx.args.includes("--fix");
		// BRD-008 B（OBSP-2）：--tool-audit <callId> 审计对账（先于常规诊断；轻命令零 SDK 负载）。
		const auditIndex = ctx.args.indexOf("--tool-audit");
		if (auditIndex >= 0) {
			const callId = ctx.args[auditIndex + 1];
			if (!callId || callId.startsWith("--")) {
				ctx.io.stdout.write(`用法：minipibot doctor --tool-audit <callId>\n`);
				return EXIT.usage;
			}
			const { lines, exit } = renderToolAuditQuery(ctx.config, callId);
			if (ctx.flags.json) {
				const result = runToolAuditQuery(ctx.config, callId);
				ctx.io.stdout.write(`${JSON.stringify({ ok: result.found, callId, ...result }, null, 2)}\n`);
				return exit;
			}
			for (const line of lines) ctx.io.stdout.write(`${line}\n`);
			return exit;
		}
		const tools = ctx.args.includes("--tools");
		const checks = await runDoctor(ctx.config, { fix, ...(tools ? { tools: true } : {}) });
		const exit = doctorExitCode(checks);
		if (ctx.flags.json) {
			// ok = 无 error 项；exit 遵循 R1.4（error → 3）。载荷恒为有效 JSON（R8.3）。
			const ok = checks.every((c) => c.status !== "error");
			ctx.io.stdout.write(`${JSON.stringify({ ok, checks, exit }, null, 2)}\n`);
			return exit;
		}
		ctx.io.stdout.write(`minipibot doctor${fix ? " --fix" : ""}${tools ? " --tools" : ""}（state: ${ctx.config.stateDir}）\n`);
		ctx.io.stdout.write(`${renderChecks(checks)}\n`);
		return exit;
	},
};
