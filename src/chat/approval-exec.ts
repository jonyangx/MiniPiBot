import fs from "node:fs";
import path from "node:path";
import { MAX_SCRIPT_CHARS, type ShellScriptResult } from "../../tools/script-shell.ts";
import { snapshotInvalidReason } from "../../tools/coding-backend.ts";
import { assessRisk, assessScriptRisk, captureVerdict, parseCommandSegments, parseLiteralDeletionTargets, requiresIndividualApproval } from "../../tools/risk.ts";
import { lineChangeStats } from "./line-diff.ts";
import { familyKey } from "./approval-stats.ts";
import { snapshotAsTrashEntry, type TrashCtx } from "../infra/trash.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";
import {
	MAX_SCRIPT_REPAIRS,
	UNDO_HINT,
	scriptApprovalCard,
	type ApprovalGateOptions,
	type ApprovalMessage,
	type ExecutedReply,
	type PendingCommand,
} from "./approval-cards.ts";

/** Infer exact targets only for supported literal forms of local file commands. */
export function snapshotForUndo(options: ApprovalGateOptions, pending: PendingCommand): string | undefined {
	const undo = options.undo;
	const snapshot = pending.snapshot;
	if (!undo || !snapshot || (snapshot.backend !== "local" && snapshot.backend !== "sandbox")) return undefined;
	const command = pending.command.trim();
	if (!/^[\w.\/ -]+$/.test(command)) return undefined;
	const [program, ...args] = command.split(/ +/);
	const flags = program === "rm" ? /^[rfviR]+$/ : program === "cp" ? /^[fpvn]+$/ : /^[fivn]+$/;
	const operands: string[] = [];
	let readFlags = true;
	for (const arg of args) {
		if (readFlags && arg === "--") { readFlags = false; continue; }
		if (readFlags && arg.startsWith("-")) {
			if (!flags.test(arg.slice(1))) return undefined;
		} else {
			operands.push(path.resolve(snapshot.cwd, arg));
		}
	}
	if (!operands.length) return undefined;
	try {
		let targets = operands;
		if (program === "cp" || program === "mv") {
			const destination = operands.at(-1)!;
			const sources = operands.slice(0, -1);
			const destinationIsDirectory = fs.lstatSync(destination, { throwIfNoEntry: false })?.isDirectory();
			if (!sources.length || sources.length > 1 && !destinationIsDirectory) return undefined;
			if (sources.some((source) => !fs.lstatSync(source, { throwIfNoEntry: false })?.isFile())) return undefined;
			const writes = sources.map((source) => destinationIsDirectory ? path.join(destination, path.basename(source)) : destination);
			targets = program === "mv" ? [...sources, ...writes] : writes;
			// A directory nested at a computed destination has shell-specific behavior.
			if (writes.some((target) => fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory())) return undefined;
		} else if (program !== "rm" && program !== "rmdir" && program !== "unlink") {
			return undefined;
		}
		const relative = targets.map((target) => path.relative(snapshot.workspaceRoot, target));
		return undo.snapshot(pending.chatKey, pending.seq, pending.command, snapshot.workspaceRoot, relative, { inFlight: true });
	} catch (err) {
		log.warn("[approval] undo snapshot failed:", (err as Error).message);
		return undefined;
	}
}


/**
 * [新增] 命令启动前的 trash capture-or-fail 拦截（UC-001；BR-011 fail-closed）。
 * 返回 undefined = 跳过入桶（off / 非本地后端 / 非字面删除形态 / 非全 recoverable）——
 * 调用方走现状物理路径（逐字节一致，BR-005/BR-007）。
 * 返回 ExecutedReply = 已拦截：captured（「删除已完成（可恢复）」）或 failure（「删除失败…目标保留原状」，
 * tool_error——物理删除绝不发生，BR-011）。
 * 判定与卡面标注同源（tools/risk.ts parseLiteralDeletionTargets + captureVerdict 单点；
 * 执行时重算，不信任卡面陈旧结论）。BR-009 双窗：调用方 undo 快照先行，本拦截在其后入桶；
 * captured 回执由调用方既有 undo 提示逻辑照旧追加 /undo 提示。
 */
function trashCaptureIntercept(options: ApprovalGateOptions, pending: PendingCommand, cwd: string): ExecutedReply | undefined {
	const trash: TrashCtx | undefined = options.trash;
	if (!trash || !trash.config.enabled || !(trash.config.retentionDays > 0)) return undefined;
	const baseRoots = trash.config.roots ?? [];
	const wsRoot = pending.snapshot?.workspaceRoot;
	const roots = trash.includeWorkspaceRoot && wsRoot && !baseRoots.includes(wsRoot) ? [...baseRoots, wsRoot] : baseRoots;
	if (!roots.length) return undefined;
	if (pending.kind !== "command") return undefined;
	if (pending.snapshot && pending.snapshot.backend !== "local" && pending.snapshot.backend !== "sandbox") return undefined;
	const targets = parseLiteralDeletionTargets(pending.command, cwd);
	if (!targets?.length) return undefined;
	let verdicts: string[];
	try {
		verdicts = targets.map((t) => captureVerdict(t, { roots, enabled: true, retentionDays: trash.config.retentionDays, stateDir: trash.stateDir }));
	} catch (err) {
		log.warn("[trash] verdict recompute failed, skip capture:", (err as Error).message);
		return undefined;
	}
	if (!verdicts.every((v) => v === "recoverable")) return undefined;
	try {
		const entryId = snapshotAsTrashEntry(targets, { subject: pending.chatKey, origin: "approval", workspaceRoot: pending.snapshot?.workspaceRoot }, trash);
		const days = trash.config.retentionDays;
		return {
			reply: `${ICON.ok} 删除已完成（可恢复）：trash 保留 ${days} 天（ID ${entryId}）。`,
			modelResult: `已将 ${targets.length} 个目标移入 trash（entryId=${entryId}，保留 ${days} 天）；删除已生效，物理删除命令未运行。`,
			exitCode: 0,
		};
	} catch (err) {
		const reason = (err as Error).message || String(err);
		log.warn("[trash] approval capture failed, abort deletion (BR-011):", reason);
		return {
			reply: `${ICON.warn} 删除失败：trash 暂存写入未成功，目标保留原状（${reason}）。`,
			modelResult: `trash capture-or-fail 中止（BR-011）：物理删除未执行，目标保留原状。原因：${reason}`,
			exitCode: 1,
			terminal: "tool_error",
		};
	}
}


/** R7：编码命令批准/拒绝后记录族统计并检查建议阈值（拒多段/子 shell/非 /dev/null 重定向/高风险/删除/网络）。 */
export function maybeSuggestRule(options: ApprovalGateOptions, chatKey: string, pending: PendingCommand, approved: boolean): string | undefined {
	const rules = options.rules;
	const telemetry = options.telemetry;
	const root = pending.snapshot?.workspaceRoot;
	if (!rules || !telemetry || !root || pending.kind !== "command") return undefined;
	const segments = parseCommandSegments(pending.command);
	if (segments.length !== 1) return undefined;
	const seg = segments[0]!;
	if (!seg.exec || seg.hasSubshell) return undefined;
	if (seg.redirects.some((r) => r.target !== "/dev/null")) return undefined;
	const risk = assessRisk(segments);
	if (risk.risk === "high" || requiresIndividualApproval(risk)) return undefined;
	const family = familyKey(seg.exec, seg.subcommand, seg.flags);
	telemetry.recordFamilyDecision(family, root, approved);
	const counts = telemetry.familyCounts(family, root, 7 * 86_400_000);
	const suggestion = rules.maybeSuggest(chatKey, family, root, counts.approvals, counts.denies);
	if (!suggestion) return undefined;
	log.info("[approval] rule suggestion", { chatKey, family, approvals: counts.approvals });
	return `\n\n${ICON.note} 规则建议：你已批准 \`${family}\` ${counts.approvals} 次（7 天内零拒绝）——是否在该工作区内自动放行该命令族？回复 /approve rule 确认，/deny 忽略（7 天内不再建议）。`;
}

/** 执行单条已批准的 pending，返回用户直答与模型侧回执。 */
export async function executePending(
	options: ApprovalGateOptions,
	meta: ApprovalMessage,
	pending: PendingCommand,
	repairAfterFailure: (meta: ApprovalMessage, pending: PendingCommand, failure: ShellScriptResult) => Promise<string>,
): Promise<ExecutedReply> {
	const { command, kind } = pending;
	let modelResult: string | undefined;
	let exitCode: number | null | undefined;
	let terminal: ExecutedReply["terminal"];
	let undoId: string | undefined;
	let reply: string;

	if (kind === "managed") {
		if (!pending.executeManaged) throw new Error("受管操作未启用执行闭包。");
		const result = await pending.executeManaged((pending.scope as "once" | "session" | "always") ?? "once");
		return typeof result === "string" ? { reply: result } : result;
	} else if (kind === "task") {
		if (!options.executeTask) throw new Error("任务工作单未启用（需审批模式 + 通道形态）。");
		reply = await options.executeTask(command);
	} else if (kind === "repair") {
		const runner = options.executeRepair ?? options.executeTask;
		if (!runner) throw new Error("自修发布执行器未启用（需审批模式 + 通道形态）。");
		reply = await runner(command);
	} else if (kind === "plan") {
		if (!options.executePlan || !pending.plan) throw new Error("任务计划不可用。");
		reply = await options.executePlan({ chatKey: meta.chatKey, ...pending.plan });
	} else if (kind === "mount") {
		if (!options.executeMount) throw new Error("当前未启用编码沙箱，目录挂载授权不可用。");
		reply = await options.executeMount({ command, chatKey: pending.chatKey, workspaceRoot: pending.mountWorkspaceRoot, mode: pending.mode ?? "ro", scope: (pending.scope as "once" | "session" | "always") ?? "once" });
	} else if (kind !== "script" || !options.executeScript) {
		let raw: string | ExecutedReply;
		if (kind === "command" && pending.snapshot && options.executeCoding) {
			const currentRoot = options.resolveWorkspaceRoot?.(pending.chatKey);
			const snapshotErr = snapshotInvalidReason(pending.snapshot, currentRoot);
			if (snapshotErr) {
				raw = { exitCode: 1, terminal: "tool_error", reply: `${ICON.warn} 审批已通过，但执行上下文已失效，未执行：${snapshotErr}。请让 bot 重新发起该命令（将在当前工作区重新请求审批）。` };
			} else {
				undoId = snapshotForUndo(options, pending);
				// [修改] 命令启动前接入 trash capture-or-fail（BR-011 fail-closed；undo 快照后、启动前——
				// BR-009 双窗中 undo 窗口优先，trash 窗口为持久后备）。全字面 recoverable →
				// snapshotAsTrashEntry 入桶并跳过物理执行；off / 复杂形态 / 非全 recoverable →
				// undefined 走现状物理路径（逐字节一致，BR-005/BR-007）。capture 失败返回
				// 「删除失败…目标保留原状」tool_error 回执，绝不退化物理删除（BR-011）。
				// 失败路径经下方 finally：删除未发生 → undo complete 判定无变化 → 自动 discard（无 undo 提示）。
				// 用例文档：docs/domains/002-reversible-deletion/usecases/001-trash-capture/usecase.md
				const trashReply = trashCaptureIntercept(options, pending, pending.snapshot.cwd);
				try {
					raw = trashReply ?? await options.executeCoding(command, pending.snapshot, pending.waiter?.signal, pending.chatKey);
				} finally {
					// A command can change files before returning an error or being interrupted.
					if (undoId && !options.undo?.complete(undoId, { alreadyTrashed: Boolean(trashReply && trashReply.exitCode === 0) })) undoId = undefined;
				}
			}
		} else {
			// [修改] options.execute 路径同口径 capture-or-fail（无快照上下文）：cwd 取
			// resolveWorkspaceRoot(chatKey) ?? stateDir 作为界内性判定基准，口径与上方
			// executeCoding 分支一致（BR-001 界内边界；BR-011 失败即删除失败；BR-002 保护先行）。
			const trashReply = trashCaptureIntercept(options, pending, options.resolveWorkspaceRoot?.(pending.chatKey) ?? options.stateDir);
			raw = trashReply ?? await options.execute(command);
		}
		const executedReply = typeof raw === "string" ? { reply: raw } : raw;
		reply = executedReply.reply;
		modelResult = executedReply.modelResult;
		exitCode = executedReply.exitCode;
		terminal = executedReply.terminal;
	} else {
		if (pending.validateTrial && (!(await pending.validateTrial()) || !options.isAllowed(meta))) {
			return { reply: `${ICON.warn} 待试跑版本或审批权限已变化，脚本未启动。`, exitCode: 1, terminal: "rejected_security" };
		}
		const result = await options.executeScript(command);
		if (typeof result !== "string") {
			exitCode = result.exitCode;
			if (result.status === "timeout") terminal = "timed_out";
			else if (result.status === "cancelled") terminal = "cancelled";
			else if (result.status === "rejected") terminal = "rejected_security";
			else if (result.status === "failed" && exitCode === undefined) terminal = "tool_error";
		}
		if (pending.test) {
			if (typeof result === "string") {
				terminal = "tool_error";
				reply = `${ICON.warn} 脚本试跑执行器未返回可验证状态。`;
			}
			else reply = await pending.test(result);
		} else if (typeof result !== "string" && result.status === "ok") {
			// BRD-028 R3：脚本分支同样传递结构化退出码（原实现丢失 → 上层无法关联验收）。
			modelResult = result.text;
			exitCode = result.exitCode ?? 0;
			reply = `${ICON.ok} 脚本已执行完成，输出已回传——结论随后发你。`;
		} else {
			// 终态映射（BRD-028 结果判定）：timeout/cancelled/rejected 是异常终止；
			// failed 已真实执行并退出（exitCode 有效，terminal 缺省）。
			reply = typeof result === "string" ? result
				: result.status !== "failed" && result.status !== "timeout" ? result.text
				: await repairAfterFailure(meta, pending, result);
		}
	}

	if (undoId) reply = `${reply}${UNDO_HINT.replace("<编号>", `#${pending.seq}`)}`;
	return { reply, modelResult, exitCode, terminal };
}

/** 失败脚本自动诊断与修订入队。 */
export async function runScriptRepair(
	options: ApprovalGateOptions,
	meta: ApprovalMessage,
	pending: PendingCommand,
	failure: ShellScriptResult,
	hooks: {
		sweep: () => Promise<void>;
		enqueueRevised: (revised: string, nextRepairs: number, assessed: { risk: PendingCommand["risk"]; impact?: string }) => string | undefined;
	},
): Promise<string> {
	const repair = options.repairScript;
	if (!repair) return failure.text;
	const attempts = pending.repairs ?? 0;
	if (attempts >= MAX_SCRIPT_REPAIRS) return `${failure.text}\n\n已达到本次脚本修订上限，请根据错误确认仍需处理的问题。`;
	try {
		const { diagnosis, script } = await repair(pending.command, failure, pending.goal);
		const diagnostic = `${failure.text}\n\n${ICON.info} 诊断：${diagnosis}`;
		const revised = script?.trim();
		if (!revised || revised === pending.command || revised.length > MAX_SCRIPT_CHARS) return diagnostic;
		const local = !pending.snapshot || pending.snapshot.backend === "local" || pending.snapshot.backend === "sandbox";
		const { risk: fullRisk, impact } = await assessScriptRisk(revised, pending.snapshot?.cwd ?? options.stateDir, undefined, { preview: local });
		const assessed = { risk: { risk: fullRisk.risk, reversible: fullRisk.reversible } as PendingCommand["risk"], impact };
		const stats = lineChangeStats(pending.command, revised);
		const changed = stats.removed + stats.added;
		const total = stats.unchanged + changed;
		const diffNote = changed > 0
			? (changed > 20 || (total > 0 && changed / total > 0.5)
				? `${ICON.note} 修订规模：新增 ${stats.added} 行 / 删除 ${stats.removed} 行，请审阅下方完整脚本。`
				: `${ICON.note} 修订增量（+${stats.added} 行 / -${stats.removed} 行）：\n${stats.ops.join("\n")}`)
			: undefined;
		await hooks.sweep();
		if (!options.isAllowed(meta)) {
			return `${diagnostic}\n暂时无法提交修订脚本，请先处理待批事项或确认当前权限。`;
		}
		const pendingNote = hooks.enqueueRevised(revised, attempts + 1, assessed) ?? "";
		return `${diagnostic}\n\n${scriptApprovalCard(revised, true, undefined, options.pendingTtlMs, diffNote, undefined, assessed.risk, assessed.impact)}${pendingNote ? `\n\n${pendingNote}` : ""}`;
	} catch (error) {
		log.warn("[approval] 脚本诊断失败:", error);
		return `${failure.text}\n\n${ICON.warn} 自动诊断暂不可用，请根据错误信息确认执行环境。`;
	}
}
