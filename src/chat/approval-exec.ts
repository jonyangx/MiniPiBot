import fs from "node:fs";
import path from "node:path";
import { MAX_SCRIPT_CHARS, type ShellScriptResult } from "../../tools/script-shell.ts";
import { snapshotInvalidReason, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { assessRisk, parseCommandSegments, requiresIndividualApproval } from "../../tools/risk.ts";
import { familyKey } from "./approval-stats.ts";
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
	if (!undo || !snapshot || snapshot.backend !== "local") return undefined;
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
				try {
					raw = await options.executeCoding(command, pending.snapshot, pending.waiter?.signal, pending.chatKey);
				} finally {
					// A command can change files before returning an error or being interrupted.
					if (undoId && !options.undo?.complete(undoId)) undoId = undefined;
				}
			}
		} else {
			raw = await options.execute(command);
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
		enqueueRevised: (revised: string, nextRepairs: number) => string | undefined;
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
		await hooks.sweep();
		if (!options.isAllowed(meta)) {
			return `${diagnostic}\n暂时无法提交修订脚本，请先处理待批事项或确认当前权限。`;
		}
		const pendingNote = hooks.enqueueRevised(revised, attempts + 1) ?? "";
		return `${diagnostic}\n\n${scriptApprovalCard(revised, true)}${pendingNote ? `\n\n${pendingNote}` : ""}`;
	} catch (error) {
		log.warn("[approval] 脚本诊断失败:", error);
		return `${failure.text}\n\n${ICON.warn} 自动诊断暂不可用，请根据错误信息确认执行环境。`;
	}
}
