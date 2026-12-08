import type { AppConfig } from "../src/config/config.ts";
import { runCodingCommand, type CodingCommandOptions } from "./coding-exec.ts";
import type { CodingExecutionBackend } from "./coding-backend.ts";
import type { CodingBashGate } from "./pi-coding.ts";

/**
 * BRD-008 B（FR-3）：代码执行 execute_code（tools/execute-code.ts，02 §4.3）。
 *
 * - 同链同管：脚本经 runCodingCommand 完整门禁链（敏感/硬拒 → 只读免审 → reviewer →
 *   审批卡）+ 所选后端执行；轮级熔断按稳定 ID execute_code 计数（session.ts breaker 按名包装）；
 *   超时/取消 abort 贯通（runProcess abort 监听即时 SIGKILL 进程组，≤2s）。
 * - 结构化结果：可读摘要 + 固定字段（exit_code/status）——两后端同格式（格式由本模块固定，
 *   后端只提供 exitCode/输出）。长输出经受管管道 storeOutput（>100K 字符 → 授权产物 +
 *   tool_result_read 分页回读）。
 * - 无宿主工具回调面（Q-1 冻结默认）：脚本仅经 bash 语义执行，SDK 工具面不暴露给脚本进程。
 */

export const EXECUTE_CODE_MAX_SCRIPT_CHARS = 64 * 1024;
/** 输出收集上限（超出部分由门禁链 onData 截断语义丢弃；完整长输出走产物分页）。 */
const OUTPUT_CAP_CHARS = 400_000;

export interface ExecuteCodeDeps {
	config: Pick<AppConfig, "sensitivePatterns" | "shellHardDeny">;
	backend: CodingExecutionBackend;
	cwd?: string;
	bashGate?: CodingBashGate;
	/** 预算上限（min(jobs.timeoutMs, codingTimeoutMs)）。 */
	timeoutMs: number;
}

export interface ExecuteCodeInput {
	script: string;
	language?: "bash";
	timeoutMs?: number;
}

/**
 * 执行脚本并返回结构化文本（exit_code/status 固定头 + 输出正文）。
 * 抛错仅用于参数非法；执行失败（门禁拒绝/非零退出）以结构化文本返回，调用按工具结果处理。
 */
export async function executeCodeScript(deps: ExecuteCodeDeps, input: ExecuteCodeInput, signal?: AbortSignal): Promise<string> {
	const script = typeof input.script === "string" ? input.script : "";
	if (!script.trim()) throw new Error("脚本为空。");
	if (Buffer.byteLength(script, "utf8") > EXECUTE_CODE_MAX_SCRIPT_CHARS) throw new Error(`脚本超过 ${EXECUTE_CODE_MAX_SCRIPT_CHARS} 字节上限。`);
	if (input.language && input.language !== "bash") throw new Error("B 批仅支持 bash（python 等请落盘脚本文件后经 bash 运行）。");
	const timeoutMs = Math.min(
		typeof input.timeoutMs === "number" && input.timeoutMs > 0 ? input.timeoutMs : deps.timeoutMs,
		deps.timeoutMs,
	);
	let output = "";
	let truncated = false;
	const cwd = deps.cwd ?? process.cwd();
	const options: CodingCommandOptions = {
		cwd,
		timeoutMs,
		signal,
		sensitivePatterns: deps.config.sensitivePatterns,
		hardDeny: deps.config.shellHardDeny,
		review: deps.bashGate?.review,
		requestApproval: deps.bashGate?.requestApproval,
		backend: deps.backend,
		snapshot: {
			workspaceRoot: cwd, cwd, timeoutMs, backend: deps.backend.name ?? "local",
			backendTarget: deps.backend.approvalTarget, backendTargetLabel: deps.backend.approvalTargetLabel,
		},
		onData: (chunk) => {
			if (output.length >= OUTPUT_CAP_CHARS) {
				truncated = true;
				return;
			}
			const text = chunk.toString("utf8");
			output += text.length > OUTPUT_CAP_CHARS - output.length ? text.slice(0, OUTPUT_CAP_CHARS - output.length) : text;
			if (output.length >= OUTPUT_CAP_CHARS) truncated = true;
		},
	};
	const result = await runCodingCommand(script, options);
	const aborted = signal?.aborted ?? false;
	const status = aborted ? "cancelled" : "succeeded";
	const header = [
		`exit_code=${result.exitCode ?? "null"}`,
		`status=${status}`,
		`backend=${deps.backend.name ?? "local"}`,
		...(truncated ? [`output_truncated=true（完整输出超过内联上限，经产物分页读取）`] : []),
	].join(" ");
	const body = output.trim() ? `\n---\n${output}${truncated ? "\n…（输出已截断）" : ""}` : "\n（无输出）";
	return `${header}${body}`;
}
