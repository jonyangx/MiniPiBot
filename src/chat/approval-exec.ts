import fs from "node:fs";
import path from "node:path";
import { MAX_SCRIPT_CHARS, type ShellScriptResult } from "../../tools/script-shell.ts";
import { snapshotInvalidReason, type ExecutionSnapshot } from "../../tools/coding-backend.ts";
import { assessRisk, collectAffectedPaths, parseCommandSegments } from "../../tools/risk.ts";
import { familyKey } from "./approval-stats.ts";
import { listWorkspaceFilesUnder } from "./approval-undo.ts";
import { log } from "../infra/logger.ts";
import { ICON } from "./ui.ts";
import {
	MAX_SCRIPT_REPAIRS,
	UNDO_HINT,
	scriptApprovalCard,
	type ApprovalGateOptions,
	type ApprovalMessage,
	type CreatedScan,
	type ExecutedReply,
	type PendingCommand,
} from "./approval-cards.ts";

/** mv/cp 命令的目标扫描上下文（快照时计算）；目标为已存在文件时纳入 preExisting 与备份清单，避免 /undo 误删。 */
export function createdScanFor(segments: ReturnType<typeof parseCommandSegments>, workspaceRoot: string): CreatedScan | undefined {
	const seg = segments[0];
	if (!seg?.exec || (seg.exec !== "cp" && seg.exec !== "mv")) return undefined;
	const targets = seg.tokens.filter((t) => t && !t.startsWith("-"));
	const dest = targets[targets.length - 1];
	if (!dest) return undefined;
	const destAbs = path.resolve(workspaceRoot, dest);
	const rel = path.relative(workspaceRoot, destAbs);
	if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
	const relPosix = rel.split(path.sep).join("/");
	let preExisting: string[] = [];
	let destIsExistingFile = false;
	try {
		const st = fs.lstatSync(destAbs);
		if (st.isDirectory()) {
			preExisting = listWorkspaceFilesUnder(workspaceRoot, relPosix);
		} else if (st.isFile()) {
			// 已存在文件覆盖写：绝不记入 created（否则 /undo 会删掉原文件），改为一并纳入快照备份。
			preExisting = [relPosix];
			destIsExistingFile = true;
		}
	} catch { /* 目标不存在 → 执行后其下全部为新建 */ }
	return { destRel: relPosix, preExisting, destIsExistingFile };
}

/** R6.3：删除/覆盖写类编码命令执行前快照（失败不阻塞执行）。 */
export function snapshotForUndo(options: ApprovalGateOptions, chatKey: string, pending: PendingCommand): { undoId?: string; createdScan?: CreatedScan } | undefined {
	const undo = options.undo;
	const snapshot = pending.snapshot;
	if (!undo || !snapshot) return undefined;
	const segments = parseCommandSegments(pending.command);
	const risk = assessRisk(segments);
	if (risk.category !== "delete" && risk.category !== "write") return undefined;
	const createdScan = createdScanFor(segments, snapshot.workspaceRoot);
	let affected: string[];
	try {
		affected = collectAffectedPaths(pending.command, snapshot.cwd);
	} catch (err) {
		log.warn("[approval] undo affected scan failed:", (err as Error).message);
		return undefined;
	}
	if (createdScan?.destIsExistingFile && createdScan.destRel && !affected.includes(createdScan.destRel)) {
		affected = [...affected, createdScan.destRel];
	}
	if (!affected.length) return undefined;
	try {
		const undoId = undo.snapshot(chatKey, pending.seq, pending.command, snapshot.workspaceRoot, affected);
		if (!undoId) return undefined;
		return { undoId, createdScan };
	} catch (err) {
		log.warn("[approval] undo snapshot failed:", (err as Error).message);
		return undefined;
	}
}

/** R6.3 补记：执行后扫描 mv/cp 目标，新建文件进 undo 条目（撤销时删除；失败不阻塞）。 */
export function recordCreatedAfterExec(options: ApprovalGateOptions, undoId: string, scan: CreatedScan, workspaceRoot: string): void {
	try {
		const pre = new Set(scan.preExisting);
		const created: string[] = [];
		let st: fs.Stats | undefined;
		try { st = fs.lstatSync(path.resolve(workspaceRoot, scan.destRel)); } catch { /* 目标仍不存在 */ }
		if (st?.isFile()) created.push(scan.destRel);
		else if (st?.isDirectory()) created.push(...listWorkspaceFilesUnder(workspaceRoot, scan.destRel));
		const fresh = created.filter((p) => !pre.has(p)).slice(0, 200);
		if (fresh.length) options.undo?.recordCreated(undoId, fresh);
	} catch (err) {
		log.warn("[approval] undo created scan failed:", (err as Error).message);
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
	if (risk.risk === "high" || risk.category === "delete" || risk.category === "network") return undefined;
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
): Promise<{ reply: string; modelResult?: string }> {
	const { command, kind } = pending;
	let modelResult: string | undefined;
	let undoId: string | undefined;
	let reply: string;

	if (kind === "managed") {
		if (!pending.executeManaged) throw new Error("受管操作未启用执行闭包。");
		reply = await pending.executeManaged((pending.scope as "once" | "session" | "always") ?? "once");
	} else if (kind === "task") {
		if (!options.executeTask) throw new Error("任务工作单未启用（需审批模式 + 通道形态）。");
		reply = await options.executeTask(command);
	} else if (kind === "plan") {
		if (!options.executePlan || !pending.plan) throw new Error("任务计划不可用。");
		reply = await options.executePlan({ chatKey: meta.chatKey, ...pending.plan });
	} else if (kind === "mount") {
		if (!options.executeMount) throw new Error("当前未启用编码沙箱，目录挂载授权不可用。");
		reply = await options.executeMount({ command, mode: pending.mode ?? "ro", scope: (pending.scope as "once" | "session" | "always") ?? "once" });
	} else if (kind !== "script" || !options.executeScript) {
		let raw: string | ExecutedReply;
		if (kind === "command" && pending.snapshot && options.executeCoding) {
			const currentRoot = options.resolveWorkspaceRoot?.(pending.chatKey);
			const snapshotErr = snapshotInvalidReason(pending.snapshot, currentRoot);
			if (snapshotErr) {
				raw = `${ICON.warn} 审批已通过，但执行上下文已失效，未执行：${snapshotErr}。请让 bot 重新发起该命令（将在当前工作区重新请求审批）。`;
			} else {
				const undoSnap = snapshotForUndo(options, meta.chatKey, pending);
				undoId = undoSnap?.undoId;
				raw = await options.executeCoding(command, pending.snapshot);
				if (undoSnap?.undoId && undoSnap.createdScan) {
					recordCreatedAfterExec(options, undoSnap.undoId, undoSnap.createdScan, pending.snapshot.workspaceRoot);
				}
			}
		} else {
			raw = await options.execute(command);
		}
		const executedReply = typeof raw === "string" ? { reply: raw } : raw;
		reply = executedReply.reply;
		modelResult = executedReply.modelResult;
	} else {
		const result = await options.executeScript(command);
		if (pending.test) {
			if (typeof result === "string") reply = `${ICON.warn} 脚本试跑执行器未返回可验证状态。`;
			else reply = await pending.test(result);
		} else if (typeof result !== "string" && result.status === "ok") {
			modelResult = result.text;
			reply = `${ICON.ok} 脚本已执行完成，输出已回传——结论随后发你。`;
		} else {
			reply = typeof result === "string" ? result
				: result.status !== "failed" && result.status !== "timeout" ? result.text
				: await repairAfterFailure(meta, pending, result);
		}
	}

	if (undoId) reply = `${reply}${UNDO_HINT.replace("<编号>", `#${pending.seq}`)}`;
	return { reply, modelResult };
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
