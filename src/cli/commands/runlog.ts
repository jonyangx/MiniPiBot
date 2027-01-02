/**
 * BRD-059 R1：运行事件日志的只读入口（`minipibot runlog ...`）。
 *
 * 定位：编码类 run 的**归因与回放**入口，不是会话 transcript 浏览器（那是 /status + session_search）。
 * 编码子会话按装配不变量保持 inMemory，因此「钉住第 N 步、只改一个变量再跑」只能靠宿主侧事件
 * 时间线（`<stateDir>/runs/<runId>/events.jsonl`，轮转 3×20MiB）。
 *
 * P1 提供三条只读子命令：
 * - `list [--limit N]`：最近 runs（事件数/字节/首末时刻/末条类型）。
 * - `show <runId> [--from N]`：时间线（序号/时刻/类型/状态/摘要）。
 * - `replay <runId> [--from N]`：**重放预演**——重建「从第 N 步起」的宿主侧上下文骨架（run 目标、
 *   该步之前的事件摘要）并打印，供人工判断「换一个变量重跑是否值得」。真正的重跑是 P2
 *   （需只读子会话 + 确认为写操作模拟），本阶段明确拒绝隐式执行，避免把回放变成第二个执行面。
 */
import { EXIT, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import { listRuns, readRun, RUN_LOG_FILES, MAX_RUN_LOG_FILE_BYTES } from "../../ops/run-log.ts";

function fmtBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function positiveInt(raw: string | undefined, fallback: number): number | undefined {
	if (raw === undefined) return fallback;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 命令级选项解析（CliFlags 只承载全局项）：`--key value` / `--key=value`，其余原样保留。 */
function takeOption(args: string[], key: string): { value?: string; rest: string[] } {
	const rest: string[] = [];
	let value: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === `--${key}`) { value = args[i + 1]; i++; continue; }
		if (arg.startsWith(`--${key}=`)) { value = arg.slice(key.length + 3); continue; }
		rest.push(arg);
	}
	return { value, rest };
}

async function runRunlog(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const stateDir = ctx.config.stateDir;
	const [verb, ...rest0] = ctx.args;
	const args = rest0.filter((a) => !a.startsWith("--"));
	const limitOpt = takeOption(rest0, "limit").value;
	const fromOpt = takeOption(rest0, "from").value;

	if (!verb || verb === "list" || verb === "ls") {
		const limit = positiveInt(limitOpt, 20);
		if (limit === undefined) throw new Error("用法：runlog list [--limit N]（N 为正整数）");
		const rows = listRuns(stateDir, limit);
		if (!rows.length) return out.json({ runs: [] }, "暂无 run 事件日志（编码委派发生后才会产生）。");
		const lines = [`run 事件日志（轮转上限 ${RUN_LOG_FILES} 份 × ${fmtBytes(MAX_RUN_LOG_FILE_BYTES)}）：`];
		for (const row of rows) {
			lines.push(`- ${row.runId}｜${row.events} 条｜${fmtBytes(row.bytes)}｜${row.startedAt ?? "?"} → ${row.lastAt ?? "?"}｜末条 ${row.lastType ?? "?"}`);
		}
		return out.json({ runs: rows }, lines.join("\n"));
	}

	if (verb === "show" || verb === "replay") {
		const runId = args[0];
		if (!runId) throw new Error(`用法：runlog ${verb} <runId> [--from N]`);
		const from = positiveInt(fromOpt, 0);
		if (from === undefined) throw new Error("--from 需为正整数（从该 seq 之后开始）。");
		const page = readRun(stateDir, runId, from > 0 ? { fromSeq: from } : {});
		if (!page.events.length) return out.json({ runId, events: [] }, `run ${runId} 无事件（${from > 0 ? `seq > ${from} 之后为空` : "日志不存在或已轮转丢弃"}）。`);
		const header = [
			`run ${runId}｜${page.events.length} 条事件｜${fmtBytes(page.bytes)}${page.rotated ? "｜⚠ 更早事件已按轮转上限删除（时间线不完整）" : ""}`,
		];
		const body = page.events.map((e) => {
			const bits = [`#${String(e.seq).padStart(3, " ")}`, e.at.slice(11, 19), e.type];
			if (e.state) bits.push(`[${e.state}]`);
			if (e.detail) bits.push(e.detail);
			if (e.payloadRef) bits.push(`ref=${e.payloadRef}`);
			if (typeof e.tokens === "number" || typeof e.costUsd === "number") bits.push(`(${e.tokens ?? 0} tok / $${(e.costUsd ?? 0).toFixed(4)})`);
			if (typeof e.latencyMs === "number") bits.push(`${e.latencyMs}ms`);
			return bits.join(" ");
		});
		if (verb === "show") return out.json({ runId, events: page.events }, [...header, ...body].join("\n"));
		// replay：只打印预演骨架，绝不隐式执行（重跑是 P2，需显式确认且只读）
		const start = page.events.find((e) => e.type === "run_start");
		const preview = [
			...header,
			`重放预演（从 seq ${from > 0 ? from + 1 : 1} 起；本阶段只重建骨架，不执行任何动作）：`,
			`- 原始目标：${start?.detail ?? "（该 run 的 run_start 已被轮转删除）"}`,
			`- 环境指纹：引擎 pi${start?.payloadRef ? `，任务 ${start.payloadRef}` : ""}`,
			`- 该步之前的既有事件：${from} 条（如需完整时间线改跑 run show）`,
			`- 待重放的后续事件：${page.events.length} 条`,
			"- 重跑（P2，需 --confirm 且仅只读工具）尚未实现；当前请据此判断换哪**一个**变量最值得验证。",
		];
		return out.json({ runId, replay: { from, rotated: page.rotated } }, preview.join("\n"));
	}

	return out.error("用法：runlog <list [--limit N] | show <runId> [--from N] | replay <runId> [--from N]>", EXIT.usage);
}

export const command: CliCommand = {
	name: "runlog",
	summary: "编码类 run 的事件时间线与重放预演（BRD-059 R1，只读）",
	usage: "runlog <list [--limit N] | show <runId> [--from N] | replay <runId> [--from N]>",
	run: runRunlog,
};
