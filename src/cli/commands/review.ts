/**
 * BRD-059 R5：评审器校准的只读入口（`minipibot review audit`）。
 *
 * 只做「检查校验器本身」中**无需模型调用**的那一半：用真实历史回执（`tmp/reviews/*.md`，
 * BRD-026 落盘）统计契约合规性——缺证据等级、缺 file:line 指认、缺 Dropped 清单、首末结论不一致。
 * 另一半（拿已知正确结果跑漏报率）需要重放历史变更 + 模型调用，属人工触发，本命令不做。
 */
import { EXIT, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import { auditReviewReceipts } from "../../ops/review-audit.ts";

async function runReview(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, ...rest] = ctx.args;
	if (verb !== "audit") {
		return out.error("用法：review audit [--limit N] [--json]", EXIT.usage);
	}
	let limit = 50;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		const value = arg.startsWith("--limit=") ? arg.slice(8) : arg === "--limit" ? rest[i + 1] : undefined;
		if (value === undefined) continue;
		const parsed = Number(value);
		if (!Number.isSafeInteger(parsed) || parsed <= 0) return out.error("--limit 需为正整数", EXIT.usage);
		limit = parsed;
	}
	const report = auditReviewReceipts(ctx.config.stateDir, { limit });
	if (!report.total) return out.json(report, `暂无评审回执（${report.dir}）。评审回执在 /review 或 code_review 之后产生。`);
	const lines = [
		`评审回执体检（${report.dir}，共 ${report.total} 份，本次统计 ${report.receipts.length} 份）：`,
		`- 契约合规：${report.compliant}/${report.receipts.length}`,
	];
	const verdicts = report.receipts.reduce<Record<string, number>>((acc, receipt) => {
		const key = receipt.verdict ?? "缺失";
		acc[key] = (acc[key] ?? 0) + 1;
		return acc;
	}, {});
	lines.push(`- 结论分布：${Object.entries(verdicts).map(([k, v]) => `${k} ${v}`).join(" / ")}`);
	const withDefects = report.receipts.filter((receipt) => receipt.defects.length > 0);
	if (withDefects.length) {
		lines.push("- 缺陷明细（最多 5 份）：");
		for (const receipt of withDefects.slice(0, 5)) {
			lines.push(`  · ${receipt.file}：${receipt.defects.join("；")}`);
		}
		lines.push("建议：先修评审器（提示或判据），别动主 Agent——误报比真问题多时，加码只会更贵。");
	}
	return out.json(report, lines.join("\n"));
}

export const command: CliCommand = {
	name: "review",
	summary: "评审器校准（BRD-059 R5）：历史评审回执的契约合规体检（只读、零模型调用）",
	usage: "review audit [--limit N]",
	run: runReview,
};
