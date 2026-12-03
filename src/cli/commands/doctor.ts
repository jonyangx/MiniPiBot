/**
 * BRD-016 R2.3/R8：doctor 命令——渲染抽离（原 printChecks 写死在 cli.ts）；
 * --json 输出结构化载荷（监控/CI 接入）。退出码：存在 error 项 → 3（R1.4）。
 */
import { EXIT, type CliCommand } from "../framework.ts";
import { Out } from "../output.ts";
import { doctorExitCode, runDoctor, type DoctorCheck } from "../../ops/doctor.ts";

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

export const command: CliCommand = {
	name: "doctor",
	summary: "体检：环境/配置/服务/磁盘/日志/平台逐项诊断并给建议",
	usage: "[--fix] [--json]",
	run: async (ctx) => {
		const out = new Out(ctx.io, ctx.flags);
		const fix = ctx.args.includes("--fix");
		const checks = await runDoctor(ctx.config, { fix });
		const exit = doctorExitCode(checks);
		if (ctx.flags.json) {
			// ok = 无 error 项；exit 遵循 R1.4（error → 3）。载荷恒为有效 JSON（R8.3）。
			const ok = checks.every((c) => c.status !== "error");
			ctx.io.stdout.write(`${JSON.stringify({ ok, checks, exit }, null, 2)}\n`);
			return exit;
		}
		ctx.io.stdout.write(`minipibot doctor${fix ? " --fix" : ""}（state: ${ctx.config.stateDir}）\n`);
		ctx.io.stdout.write(`${renderChecks(checks)}\n`);
		return exit;
	},
};
