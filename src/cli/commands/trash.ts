// ====== 增量修改开始（001-trash-mechanism / T019 / CLI-001..003）======

/**
 * CLI trash 命令（UC-007/008/009）：终端侧 trash 管理——list（清单）/ restore（恢复）/
 * purge（显式清除）。三入口同源：与 /trash 宿主直答一样只消费 src/infra/trash.ts 的
 * listEntries/restoreEntry/purgeAll（注册表逻辑零复制）。
 * BR-020：关闭态「删除暂存未启用」披露（有条目仍列出——存量可恢复/清除防数据黑箱）。
 * BR-018：purge 默认演练；--yes 实删；非 TTY 无 --yes 拒（confirmDestructive 先例）；
 * 服务存活拒绝（运行中服务可能正在捕获新条目——跨进程互踩防线，memory clear 同款判定）。
 */
import { EXIT, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import { listEntries, purgeAll, restoreEntry, type TrashCtx } from "../../infra/trash.ts";
import { isPidAlive, readPidEntry } from "../../ops/service.ts";

const MIB = 1048576;

function trashCtxOf(ctx: CliContext): TrashCtx {
	return { stateDir: ctx.config.stateDir, config: ctx.config.delete.trash };
}

function trashEnabled(ctx: CliContext): boolean {
	const cfg = ctx.config.delete.trash;
	return cfg.enabled && cfg.retentionDays > 0;
}

/** BRD-018 / BRD-016 D4：purge 实删前检测常驻服务（运行中捕获与全量清除互踩）。 */
function refuseIfServiceAlive(ctx: CliContext): string | null {
	const entry = readPidEntry(ctx.config);
	return entry && isPidAlive(entry.pid)
		? `检测到常驻服务运行中 (pid ${entry.pid})——运行中服务可能正在捕获新条目，请先 minipibot stop 再实删（演练模式不受限）。`
		: null;
}

function fmtTrashBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / MIB).toFixed(1)} MiB`;
}

function fmtTrashTime(capturedAt: number): string {
	const d = new Date(capturedAt);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function runTrash(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [verb, ...args] = ctx.args;
	const trashCtx = trashCtxOf(ctx);
	const on = trashEnabled(ctx);

	if (!verb || verb === "list") {
		const limitArg = verb ? args[0] : undefined;
		const limit = limitArg !== undefined ? Number(limitArg) : 20;
		if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
			return out.error("用法: trash list [N]（N 为 1..200 的展示条数）", EXIT.usage);
		}
		const entries = await listEntries(trashCtx, { limit });
		if (!on && entries.length === 0) {
			// BR-020：关闭态 + 无存量 → 「未启用」提示 + 退出码 2（骨架规格）；有条目仍列出（防数据黑箱）
			return out.error("删除暂存未启用（delete.trash.enabled=false 或 retentionDays=0；合法稳态，无需处理）", EXIT.usage);
		}
		const totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
		const data = {
			enabled: trashCtx.config.enabled,
			retentionDays: trashCtx.config.retentionDays,
			trashDir: `${trashCtx.stateDir}/tmp/trash`,
			totalBytes,
			entries: entries.map((e) => ({
				entryId: e.entryId, capturedAt: e.capturedAt, origin: e.origin,
				bytes: e.bytes, expiresInDays: e.expiresInDays, originalPaths: e.originalPaths,
			})),
		};
		const lines = entries.length
			? entries.map((e) => `  ${e.entryId}  ${fmtTrashTime(e.capturedAt)}  ${fmtTrashBytes(e.bytes).padStart(10)}  剩${e.expiresInDays}天  ${e.originalPaths.join("、")}`)
			: ["  （桶为空）"];
		const header = on
			? `trash 暂存 ${entries.length} 条 · ${fmtTrashBytes(totalBytes)} · 保留 ${trashCtx.config.retentionDays} 天（<stateDir>/tmp/trash）`
			: `删除暂存未启用（delete.trash.enabled=false 或 retentionDays=0；合法稳态）${entries.length ? `——存量 ${entries.length} 条仍可恢复/清除：` : ""}`;
		return out.json(data, `${header}\n${lines.join("\n")}\n恢复：trash restore <entryId> · 清除：trash purge [--yes]`);
	}

	if (verb === "restore") {
		const entryId = args[0];
		if (!entryId) return out.error("用法: trash restore <entryId>（entryId 见 trash list）", EXIT.usage);
		try {
			const outcome = await restoreEntry(trashCtx, entryId);
			if (outcome.conflicts.length || outcome.missing?.length) {
				const details = [...outcome.conflicts.map((c) => `${c.originalPath}（${c.reason}）`), ...(outcome.missing ?? []).map((m) => `${m.originalPath}（载荷缺失）`)];
				return out.error(`恢复拒绝（零覆盖，条目保留可重试）：${details.join("；")}`, EXIT.error);
			}
			return out.json(
				{ entryId: outcome.entryId, restored: outcome.restored.map((r) => r.originalPath) },
				`已恢复 ${outcome.restored.length} 项：${outcome.restored.map((r) => r.originalPath).join("、")}`,
			);
		} catch (err) {
			return out.error(`恢复失败：${(err as Error).message}`, EXIT.error);
		}
	}

	if (verb === "purge") {
		const yes = ctx.flags.yes === true; // 全局 flag（parseGlobalFlags 消费）
		if (!yes) {
			// 默认演练：清单 + 字节，零磁盘变化（BR-018）
			const plan = await purgeAll(trashCtx, { dryRun: true });
			const total = plan.entries.reduce((sum, e) => sum + e.bytes, 0);
			return out.json(
				{ dryRun: true, count: plan.entries.length, bytes: plan.bytes, entries: plan.entries.map((e) => e.entryId) },
				`[dry-run] 将清除 ${plan.entries.length} 条 · ${fmtTrashBytes(total)}${plan.entries.length ? "（加 --yes 实删）" : "（桶为空）"}`,
			);
		}
		// --yes 实删：先拒服务存活（BR-018 跨进程互踩）
		const alive = refuseIfServiceAlive(ctx);
		if (alive) return out.error(alive, EXIT.usage);
		const result = await purgeAll(trashCtx, { dryRun: false });
		return out.json(
			{ dryRun: false, count: result.entries.length, bytes: result.bytes },
			`已清除 ${result.entries.length} 条 · ${fmtTrashBytes(result.bytes)}（trash-state 已复位）`,
		);
	}

	return out.error(`用法: trash <list [N] | restore <entryId> | purge [--yes]>（未知子命令: ${verb}）`, EXIT.usage);
}

export const command: CliCommand = {
	name: "trash",
	summary: "删除暂存条目查看/恢复/清除（trash 未启用时提示未启用）",
	usage: "trash <list [N] | restore <entryId> | purge [--yes]>",
	run: runTrash,
};

// ====== 增量修改结束 ======
