/**
 * BRD-018 F2：tmp/ 临时目录本机运维——status（占用披露）/ clean（手动触发清扫）。
 *
 * status：总量 + 顶层分解 + 最老条目年龄 + 容量护栏余量（collectTmpUsage，只读不动盘）。
 * clean：与每日 sweeper 完全同一条清扫语义（cleanTempDir + enforceCapacity）——
 * 在途数据靠 mtime 新鲜保护，幂等互容，无需 D4 服务存活拒绝；
 * 默认 dry-run 只报「将删什么」，--yes 才执行；--days 覆盖保留天数（1..3650，
 * 0 会删掉在途附件/检查点，刻意不接受）。
 */
import { EXIT, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import { cleanTempDir, collectTmpUsage, enforceCapacity, sweepRootScatter } from "../../ops/tmp-cleanup.ts";

const MIB = 1048576;

function fmtMib(bytes: number): string {
	return `${(bytes / MIB).toFixed(1)} MiB`;
}

function fmtAge(ms: number, now: number): string {
	if (!ms) return "无条目";
	const days = (now - ms) / 86400_000;
	return days >= 1 ? `${days.toFixed(1)} 天` : `${(days * 24).toFixed(1)} 小时`;
}

async function runTmp(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, ...args] = ctx.args;
	const tmpDir = ctx.config.tmpDir;
	const tmp = ctx.config.tmpCleanup;

	if (!verb || verb === "status") {
		const usage = collectTmpUsage(tmpDir);
		const now = Date.now();
		const data = {
			tmpDir,
			totalBytes: usage.totalBytes,
			totalMib: Number((usage.totalBytes / MIB).toFixed(1)),
			leafCount: usage.leafCount,
			oldestAgeDays: usage.oldestMs ? Number(((now - usage.oldestMs) / 86400_000).toFixed(1)) : null,
			top: usage.top,
			config: { ...tmp },
			overBytes: tmp.maxTotalMiB > 0 ? Math.max(0, usage.totalBytes - tmp.maxTotalMiB * MIB) : null,
		};
		const lines = [
			`tmp/ 占用 ${fmtMib(usage.totalBytes)} · ${usage.leafCount} 个文件 · 最老条目 ${fmtAge(usage.oldestMs, now)}`,
			`清扫配置：enabled=${tmp.enabled} · days=${tmp.olderThanDays} · hour=${tmp.hour} · maxTotalMiB=${tmp.maxTotalMiB}（每日 ${String(tmp.hour).padStart(2, "0")}:00 后随 sweeper 执行）`,
		];
		if (tmp.maxTotalMiB > 0) {
			lines.push(`容量护栏 ${tmp.maxTotalMiB} MiB：已用 ${Math.round((usage.totalBytes / (tmp.maxTotalMiB * MIB)) * 100)}%，余量 ${fmtMib(Math.max(0, tmp.maxTotalMiB * MIB - usage.totalBytes))}`);
		} else {
			lines.push("容量护栏未启用（tmp.maxTotalMiB=0；3 天窗口内总量无上限，可 config set tmp.maxTotalMiB <MiB> 开启）");
		}
		if (usage.top.length) {
			const rows = usage.top.map((e) => [e.name, fmtMib(e.bytes)] as [string, string]);
			const width = Math.max(...rows.map(([n]) => n.length));
			lines.push("顶层分解：", ...rows.map(([n, b]) => `  ${n.padEnd(width)}  ${b}`));
		}
		lines.push("（在途附件/编码工作区/检查点靠 mtime 新鲜保护；清扫绝不整树删除结构化容器）");
		return out.json(data, lines.join("\n"));
	}

	if (verb === "clean") {
		const daysArg = args.find((_, i) => args[i - 1] === "--days");
		const days = daysArg !== undefined ? Number(daysArg) : tmp.olderThanDays;
		if (!Number.isInteger(days) || days < 1 || days > 3650) {
			return out.error("用法: --days 必须是 1..3650 的整数（默认取 tmp.days；0/负数会删掉在途附件与检查点，不接受）", EXIT.usage);
		}
		const yes = ctx.flags.yes === true; // 全局 flag（parseGlobalFlags 消费，不在 args 里）
		const cutoff = Date.now() - days * 86400_000;
		const age = await cleanTempDir(tmpDir, cutoff, { dryRun: !yes });
		const maxBytes = tmp.maxTotalMiB * MIB;
		const cap = maxBytes > 0 ? await enforceCapacity(tmpDir, maxBytes, { dryRun: !yes }) : { removed: 0, bytes: 0, overBytes: 0 };
		const data = {
			dryRun: !yes,
			days,
			structuralRootsPreserved: true,
			age: { removed: age.removed, bytes: age.bytes },
			capacity: cap.removed || cap.overBytes > 0 ? { removed: cap.removed, bytes: cap.bytes, overBytes: cap.overBytes } : null,
		};
		const parts = [`按保留期 ${days} 天：将清理 ${age.removed} 条 ~${fmtMib(age.bytes)}`];
		if (cap.removed) parts.push(`容量护栏（上限 ${tmp.maxTotalMiB} MiB，超限 ${fmtMib(cap.overBytes)}）将驱逐 ${cap.removed} 条 ~${fmtMib(cap.bytes)}`);
		const summary = `${yes ? "已清理" : "[dry-run]"}——${parts.join("；")}${yes ? "" : "（加 --yes 执行）"}`;
		return out.json(data, summary);
	}

	if (verb === "sweep-root") {
		// 散落临时产物收敛（存量 + 崩溃残留）：默认 dry-run 打印清单，--yes 才移动到 tmp/root-swept/
		//（不删除，之后随 tmp-cleanup 常规保留期过期回收）。已知模式 + 24h mtime 门槛，状态/配置/凭据不可能命中。
		const yes = ctx.flags.yes === true;
		const result = await sweepRootScatter(ctx.config.stateDir, tmpDir, { dryRun: !yes });
		const now = Date.now();
		const rows = result.scanned.map((e) => [e.path, e.kind, fmtAge(e.mtimeMs, now)] as [string, string, string]);
		const data = {
			dryRun: !yes,
			count: result.scanned.length,
			moved: result.moved,
			failed: result.failed,
			sweepDir: result.sweepDir ?? null,
			entries: result.scanned,
		};
		const lines: string[] = [];
		if (!rows.length) {
			lines.push(yes ? "没有发现可收敛的散落临时产物。" : "[dry-run] 没有发现散落临时产物（无需清理）。");
		} else {
			lines.push(`${yes ? "已收敛" : "[dry-run] 将收敛"} ${rows.length} 条散落临时产物（移动到 tmp/root-swept/，不删除）：`);
			const w1 = Math.max(...rows.map(([p]) => p.length));
			const w2 = Math.max(...rows.map(([, k]) => k.length));
			for (const [p, k, age] of rows) lines.push(`  ${p.padEnd(w1)}  ${k.padEnd(w2)}  ${age}`);
			if (!yes) lines.push("（加 --yes 执行移动）");
			if (result.failed) lines.push(`（${result.failed} 条移动失败，保留原处）`);
		}
		return out.json(data, lines.join("\n"));
	}

	return out.error(`用法: tmp <status | clean [--days N] [--yes] | sweep-root [--yes]>（未知子命令: ${verb}）`, EXIT.usage);
}

export const commands: CliCommand[] = [
	{ name: "tmp", summary: "tmp/ 临时目录占用查看与手动清理（BRD-018 F2；clean 与每日 sweeper 同语义、幂等互容）", usage: "tmp <status | clean [--days N] [--yes] | sweep-root [--yes]>", run: runTmp },
];
