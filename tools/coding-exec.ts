import fs from "node:fs";
import type { WaitOutcome } from "../src/chat/approval-cards.ts";
import path from "node:path";
import { spawn } from "node:child_process";
import { redactText } from "../src/infra/diagnostics.ts";
import { log } from "../src/infra/logger.ts";
import { codingEnv, decodeConsoleOutput, killTree, platformId, spawnSpec } from "../src/infra/platform.ts";
import { classifyScript } from "./script-shell.ts";
import { findDisallowedReadOnlyPath, hasTildePath, matchesReadOnly } from "./bash.ts";
import { assessRisk, MAX_APPROVAL_COMMAND_CHARS, parseCommandSegments, requiresIndividualApproval } from "./risk.ts";
import { localCodingBackend, type CodingExecutionBackend, type ExecutionSnapshot } from "./coding-backend.ts";

// BRD-013 R1：编码环境构造迁入平台抽象层（codingEnv 唯一实现在 src/infra/platform.ts）；
// 此处保留 re-export 兼容既有消费方（coding-backend / brd006 测试）。
export { codingEnv } from "../src/infra/platform.ts";

const LIMIT = 128 * 1024;

/**
 * F14（BRD-047）：输出捕获原语单点化（runProcess 原地逻辑原样提出）——超限截断的
 * Buffer 累积：只保留前 limit 字节，超出部分丢弃。argv 直跑点（orca-bridge 等）复用
 * 同一截断逻辑，不再各自无界累积（口径一致，不另造截断）。
 */
export function cappedCapture(previous: Buffer, chunk: Buffer, limit: number, onData?: (part: Buffer) => void): Buffer {
	const part = chunk.subarray(0, Math.max(0, limit - previous.length));
	if (!part.length) return previous;
	onData?.(part);
	return Buffer.concat([previous, part]);
}

/** BRD-014 R2 同步等待结局（ApprovalGate.requestAndWait 的返回；此处只消费 approved/denied 分支语义）。 */

/** BRD-023 加性结构化终态：审批拒绝/中止/超时与真实 exit 1 的区分（检查级终态映射依据；既有字段不变）。 */
export type CommandTerminal =
	| "executed"           // 后端已执行（exitCode 有效）
	| "denied_user"        // 用户 /deny 拒绝或审批等待超时未批——后端执行 0
	| "denied_reviewer"    // auto-reviewer deny
	| "denied_no_channel"  // ask 无审批通道 fail-closed 拒
	| "denied_pending"     // 异步审批卡已出、等待用户决策——后端执行 0
	| "rejected_security"  // 硬拒/敏感/空命令（classifyScript 先行拒绝）
	| "cancelled"          // /stop 或信号中止
	| "timed_out" | "tool_error";

export interface CodingCommandResult {
	exitCode: number | null;
	/** 缺省 undefined = 旧调用方语义（正常执行路径；异常仍向上抛，行为不变）。 */
	terminal?: CommandTerminal;
	/** 拒绝/中止/超时的可读原因（固定文案，不含动态敏感内容）。 */
	reason?: string;
}

export interface CodingCommandOptions {
	/** 工作区（命令 cwd）。 */
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
	onData?: (data: Buffer) => void;
	/** 敏感目标子串（命中即拒，任何配置不可越过）。 */
	sensitivePatterns?: string[];
	/** 硬拒清单（命中即拒，任何配置不可越过）。 */
	hardDeny?: string[];
	/** auto-reviewer：allow=本次放行 / deny=拒并给理由 / ask=转人工审批（无审批钩子时 fail-closed 拒）。 */
	review?: (command: string) => Promise<{ verdict: "allow" | "deny" | "ask"; reason: string }>;
	/** 审批钩子：返回审批卡文本（等待用户 /approve，本轮不执行）或 null（已放行直接执行）；why = 审查理由（Hermes 式 Why it was flagged）。 */
	requestApproval?: (command: string, why?: string, snapshot?: ExecutionSnapshot) => Promise<string | null>;
	/**
	 * BRD-014 R2：同步等待审批（in-turn wait——子会话原地挂起，批准后 gate 按快照执行并回传真实输出）。
	 * fallback 携带异步回执；approved 携带已执行结果；granted 由调用方按已获授权执行。
	 */
	requestApprovalAndWait?: (command: string, why?: string, snapshot?: ExecutionSnapshot, signal?: AbortSignal) => Promise<WaitOutcome>;
	/**
	 * BRD-014 R4/R7：信封/规则自动放行（门禁链中 reviewer 之前；删除类/网络外发类由本层再排除一次）。
	 * 返回 undefined = 未命中；命中 = 免审免卡直接执行（写审计日志）。
	 */
	autoAllow?: (command: string, cwd: string) => { allowed: boolean; source: "envelope" | "rule" | "verify-config" } | undefined;
	/**
	 * BRD-014 R1：请求审批时携带的执行上下文快照（工作区/后端/超时预算）——批准后由 gate
	 * 按 executeCoding 快照执行；本层在同步等待 approved 时也据此保持语义一致。
	 */
	snapshot?: ExecutionSnapshot;
	/**
	 * BRD-006 R1：只读免审清单开关（默认开）。只读命令（与 chat 侧同一份 matchesReadOnly）
	 * 直接放行，不付 reviewer 调用、不出卡——但敏感/硬拒/重定向判定仍先行。
	 */
	readOnlyBypass?: boolean;
	/**
	 * R6 执行后端（门禁链判定通过后接管执行段）：local（默认，bash -c 直跑宿主）/
	 * wsl / ssh。后端不改变任何批准语义；不可用时明确报错、不静默回退 local。
	 */
	backend?: CodingExecutionBackend;
}

/**
 * BRD-006 R1：只读判定（与 chat 侧单源）。
 * 编码命令是 shell 串，因此只接受「单条命令、无重定向/管道/命令链接」的形态才走免审——
 * 写重定向与管道会把只读动词变成副作用面（`cat a > b`、`ls | xargs rm`），
 * 这类一律回落到 reviewer/审批链。
 */
export function isReadOnlyCommand(command: string, opts?: { cwd?: string; readRoots?: readonly string[] }): boolean {
	const text = command.trim();
	if (!text) return false;
	// 任何 shell 控制符（重定向/管道/链接/子 shell）都不算只读。
	if (/[><|;&`$()\\\n]/.test(text)) return false;
	if (!matchesReadOnly(text)) return false;
	if (opts?.cwd) {
		if (hasTildePath(text)) return false;
		const roots = [opts.cwd, ...(opts.readRoots ?? [])];
		if (findDisallowedReadOnlyPath(text, roots, opts.cwd)) return false;
	}
	return true;
}

/** 审计：只读免审留痕（可复盘谁在何时少付了一次 reviewer 调用）。 */
function logReadOnly(command: string): void {
	log.info("[coding-exec] readonly bypass", { command: command.slice(0, 120) });
}

/**
 * 2026-12 调整（用户拍板：去掉 bwrap 沙箱）：编码 bash 不再用 bubblewrap 隔离，
 * 执行后端改为门禁链（与聊天执行面统一信任模型）：
 *   敏感/硬拒文本扫描（classifyScript，命令文本语义同脚本尽力扫描）
 *   → auto-reviewer（allow 一次放行 / deny 带理由 / ask 转人工）
 *   → 审批卡（/approve 三级作用域放行后执行）
 * 放行的命令以 bash -c 直跑宿主（cwd=工作区、独立 HOME 不再需要、超时 SIGKILL、输出截断）。
 *
 * 设计边界（与 claude_code 工具对齐并声明）：
 * - 编码命令是 shell 串（管道/重定向合法），不适用白名单 bash 的元字符拒绝；
 *   危险面由「敏感/硬拒 + reviewer + 审批」三层人机共同把关。
 * - 终端 operator 形态（无审批交互）：仅敏感/硬拒扫描，直跑——用户在场自己负责。
 * - 外部引擎与子 claude 的内部 Bash 不经本门禁（既有已知边界，workdir 约束）。
 */
export async function runCodingCommand(command: string, opts: CodingCommandOptions): Promise<CodingCommandResult> {
	const emit = (text: string): void => { opts.onData?.(Buffer.from(`${text}\n`)); };
	// ask 判决理由（Hermes 式 Why it was flagged）随审批卡；无 reviewer 时为 undefined。
	let askReason: string | undefined;
	if (opts.signal?.aborted) return { exitCode: 1, terminal: "cancelled", reason: "编码命令已取消（/stop）。" };
	// 1. 敏感/硬拒（命令文本尽力扫描；同 runShellScript 的纵深口径）——永远先于任何智能判定。
	const verdict = classifyScript(command, { sensitivePatterns: opts.sensitivePatterns, hardDeny: opts.hardDeny });
	if (verdict === "reject-harddeny") {
		emit("FORBIDDEN: 命令命中硬拒绝清单（系统级破坏命令），任何配置都不能放行。");
		return { exitCode: 1, terminal: "rejected_security", reason: "命令命中硬拒绝清单（系统级破坏命令），拒绝执行；任何审批配置都不可放行。" };
	}
	if (verdict === "reject-sensitive") {
		emit("DENIED: 命令命中敏感目标（密钥/凭据文件），拒绝执行。");
		return { exitCode: 1, terminal: "rejected_security", reason: "命令命中敏感目标（密钥/凭据文件），拒绝执行；审批不可放行。" };
	}
	if (verdict === "reject") {
		emit("REJECTED: 命令为空或超过长度上限。");
		return { exitCode: 1, terminal: "rejected_security", reason: "命令为空或超过长度上限。" };
	}
	// BRD-006 R1：只读免审（与 chat 侧同一份 matchesReadOnly 清单）——
	// 敏感/硬拒/穿越已在上方判完，这里只放行无副作用诊断命令，不付 reviewer 调用也不出卡。
	// 含重定向/管道的命令不进入只读分支（写副作用不在只读语义内）。
	if (opts.readOnlyBypass !== false && isReadOnlyCommand(command, { cwd: opts.cwd })) {
		logReadOnly(command);
		const backend = opts.backend ?? localCodingBackend();
		return { ...(await backend.run(command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, onData: opts.onData })), terminal: "executed" };
	}
	// 1.5 BRD-014 R4/R7：信封/规则自动放行（用户明示来源：计划信封 / 确认过的规则）。
	//     删除类与网络外发类在此再排除一次（纵深——实现层有同样判定）；
	//     敏感/硬拒已在步骤 1 拒绝，永不到达这里。
	if (opts.autoAllow && command.length <= MAX_APPROVAL_COMMAND_CHARS) {
		const segments = parseCommandSegments(command);
		const risk = assessRisk(segments);
		if (!requiresIndividualApproval(risk)) {
			const auto = opts.autoAllow(command, opts.cwd);
			if (auto?.allowed) {
				log.info(`[coding-exec] auto-allow (${auto.source})`, { command: redactText(command, opts.sensitivePatterns).slice(0, 120), cwd: opts.cwd });
				const backend = opts.backend ?? localCodingBackend();
				return { ...(await backend.run(command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, onData: opts.onData })), terminal: "executed" };
			}
		}
	}
	// 2. auto-reviewer（可用时）：deny 拒；ask 无审批钩子时 fail-closed 拒并提示
	if (opts.review) {
		const review = await opts.review(command);
		if (review.verdict === "deny") {
			emit(`DENY: 自动审查拒绝执行该命令${review.reason ? `（${review.reason}）` : ""}。可改用更安全的等价命令，或请用户手动确认。`);
			return { exitCode: 1, terminal: "denied_reviewer", reason: `自动审查拒绝执行该命令${review.reason ? `（${review.reason}）` : ""}。` };
		}
		askReason = review.verdict === "ask" ? review.reason : undefined;
		if (review.verdict === "ask" && !opts.requestApproval && !opts.requestApprovalAndWait) {
			emit("DENIED: 该命令有副作用需人工确认，但当前无审批通道（终端形态或审批模式关闭）。请改用只读命令，或让用户开启审批模式后重试。");
			return { exitCode: 1, terminal: "denied_no_channel", reason: "该命令有副作用需人工确认，但当前无审批通道，已 fail-closed 拒绝。" };
		}
	}
	// 3. 审批：BRD-014 R2 同步等待优先（子会话原地挂起；批准后 gate 按快照执行并回传真实输出，
	//    模型在同一推理链继续；fallback = 挂起上限已满，回退异步卡文本）。null = 作用域已放行，
	//    落到步骤 4 在本会话内执行（视图与请求时一致）。
	if (opts.signal?.aborted) return { exitCode: 1, terminal: "cancelled", reason: "编码命令已取消（/stop）。" };
	let backend = opts.backend ?? localCodingBackend();
	let snapshot = opts.snapshot;
	if (backend.bindApprovalTarget && (opts.requestApprovalAndWait || opts.requestApproval)) {
		backend = await backend.bindApprovalTarget(opts.cwd, opts.signal);
		snapshot = {
			...(snapshot ?? { workspaceRoot: opts.cwd, cwd: opts.cwd, timeoutMs: opts.timeoutMs }),
			backend: backend.name ?? "wsl",
			backendTarget: backend.approvalTarget,
			backendTargetLabel: backend.approvalTargetLabel,
		};
		if (opts.signal?.aborted) return { exitCode: 1, terminal: "cancelled", reason: "编码命令已取消（/stop）。" };
	}
	if (opts.requestApprovalAndWait) {
		const outcome = await opts.requestApprovalAndWait(command, askReason, snapshot, opts.signal);
		switch (outcome.status) {
			case "approved":
				if (outcome.output) emit(outcome.output);
				return { exitCode: outcome.exitCode, terminal: outcome.terminal ?? "executed", reason: outcome.terminal ? outcome.output : undefined };
			case "granted":
				break;
			case "denied":
				emit(`DENIED: 用户取消了该命令的审批（/deny），未执行。可改用更安全的等价方案，或向用户说明后换方案。`);
				return { exitCode: 1, terminal: "denied_user", reason: `用户拒绝了该命令的审批（/deny），未执行。${outcome.reason ?? ""}` };
			case "expired":
				emit(`DENIED: 审批等待超时自动取消，未执行。请告知用户该步骤未获批准，改用只读方案或等用户确认后重试。`);
				return { exitCode: 1, terminal: "denied_user", reason: "审批等待超时自动取消，未执行（该命令未获批准）。" };
			case "aborted":
				emit(`STOPPED: 审批等待被中止（/stop），未执行。`);
				return { exitCode: 1, terminal: "cancelled", reason: "审批等待被中止（/stop），未执行。" };
			case "fallback": {
				if (outcome.receipt !== null) {
					emit(outcome.receipt);
					return { exitCode: 1, terminal: "denied_pending", reason: "审批卡已发出，等待用户显式批准；该命令本轮未执行。" };
				}
				break; // null = 作用域已放行
			}
		}
	} else if (opts.requestApproval) {
		const card = await opts.requestApproval(command, askReason, snapshot);
		if (card !== null) {
			emit(card);
			return { exitCode: 1, terminal: "denied_pending", reason: "审批卡已发出，等待用户显式批准；该命令本轮未执行。" };
		}
	}
	// 4. 执行：门禁判定已完成，后端只接管执行段（local = bash -c 直跑宿主：超时 SIGKILL 进程组、
	// 输出截断、流式 onData；wsl = Windows 发行版内执行；ssh = 远端主机执行）。
	if (opts.signal?.aborted) return { exitCode: 1, terminal: "cancelled", reason: "编码命令已取消（/stop）。" };
	return { ...(await backend.run(command, { cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, onData: opts.onData })), terminal: "executed" };
}

/** 外部引擎直跑（独立 HOME 凭据种子 + 超时 SIGKILL）；传入 sandbox 时收进 bwrap 挂载视图（BRD-004 R5）。 */
export async function runExternalEngine(opts: {
	executable: string;
	args: string[];
	home: string;
	root: string;
	input: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** BRD-004 R5：沙箱参数（Linux + bwrap 可用时由调用方传入）——引擎及其内部 Bash 同样只见基础层+workspace+授权目录。 */
	sandbox?: { mounts: import("./coding-sandbox.ts").SandboxMountRule[]; maskPatterns: string[]; net: boolean };
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
	if (opts.sandbox && platformId() === "linux") {
		// 沙箱模式：引擎二进制 ro-bind 为 /engine，凭据种子 HOME bind 为 /engine-home，网络策略与 bash 同轨。
		const { bwrapInvocation } = await import("./coding-sandbox.ts");
		const invocation = bwrapInvocation({
			root: fs.realpathSync(opts.root),
			mounts: opts.sandbox.mounts,
			maskPatterns: opts.sandbox.maskPatterns,
			net: opts.sandbox.net,
			external: { executable: opts.executable, args: opts.args, home: opts.home, input: opts.input },
		});
		return await runProcess(invocation.program, invocation.args, {
			cwd: fs.realpathSync(opts.root), env: invocation.env, timeoutMs: opts.timeoutMs, signal: opts.signal, stdin: opts.input,
		});
	}
	const env = codingEnv(opts.root);
	env.HOME = opts.home;
	// BRD-013 R5.5：Windows 引擎（claude/agy）多为 .cmd 包装——经平台层解析为 cmd.exe 安全引号行。
	const spec = engineSpawnSpec(opts.executable, opts.args);
	return await runProcess(spec.program, spec.args, {
		cwd: opts.root, timeoutMs: opts.timeoutMs, signal: opts.signal, stdin: opts.input, env,
		windowsVerbatimArguments: spec.windowsVerbatimArguments,
	});
}

/**
 * 引擎 spawn 规格（BRD-013 R5.5，纯函数便于测试）：POSIX 原样；win32 按 PATHEXT 解析——
 * .cmd/.bat 包装经 `cmd.exe /d /s /c`（参数逐个引号转义，windowsVerbatimArguments 直传），
 * .exe/无扩展名解析后原样 argv 直跑。解析失败（PATH 上找不到）抛错——fail-closed 不静默。
 */
export function engineSpawnSpec(executable: string, args: string[], opts?: { platform?: import("../src/infra/platform.ts").PlatformId }): {
	program: string; args: string[]; windowsVerbatimArguments: boolean;
} {
	return spawnSpec(executable, args, { platform: opts?.platform });
}

/** 编码命令环境（BRD-013 R1 迁入 src/infra/platform.ts——POSIX 白名单 PATH 逐字节不变；win32 最小白名单不再继承宿主密钥）。 */

/** 进程管理内核（原沙箱层保留部分）：detached 进程组、超时 SIGKILL 必杀、输出捕获 + onData 流式、128KB 截断。 */
export async function runProcess(program: string, args: string[], opts: {
	cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal;
	onData?: (data: Buffer) => void; stdin?: string;
	/** BRD-013 R5.5：cmd.exe /s /c 已构造好的引号行不再二次转义（win32 .cmd/.bat 引擎）。 */
	windowsVerbatimArguments?: boolean;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const child = spawn(program, args, {
		cwd: opts.cwd, env: opts.env, detached: platformId() !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
		windowsVerbatimArguments: opts.windowsVerbatimArguments,
	});
	return await new Promise((resolve, reject) => {
		let failure: Error | undefined;
		function terminateGroup(): void {
			if (!child.pid) return;
			// BRD-013 R1：平台抽象层统一进程树终止（POSIX 进程组 SIGKILL；win32 taskkill /T /F）。
			killTree(child.pid);
		}
		const stop = (error: Error) => {
			failure ??= error;
			terminateGroup();
			child.stdout.destroy();
			child.stderr.destroy();
		};
		const timeout = setTimeout(() => stop(new Error("编码命令超时。")), opts.timeoutMs);
		const abort = () => stop(new Error("编码命令已取消。"));
		opts.signal?.addEventListener("abort", abort, { once: true });
		if (opts.signal?.aborted) abort();
		let stdout: Buffer = Buffer.alloc(0);
		let stderr: Buffer = Buffer.alloc(0);
		const capture = (previous: Buffer, chunk: Buffer): Buffer => cappedCapture(previous, chunk, LIMIT, opts.onData);
		child.stdout.on("data", (chunk: Buffer) => { stdout = capture(stdout, chunk); });
		child.stderr.on("data", (chunk: Buffer) => { stderr = capture(stderr, chunk); });
		child.stdin.on("error", () => {});
		child.stdin.end(opts.stdin);
		child.once("error", (error) => { failure ??= error; });
		// Children may inherit output pipes, even after escaping the process group.
		let drain: NodeJS.Timeout | undefined;
		child.once("exit", () => {
			terminateGroup();
			drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 200);
		});
		child.once("close", (code) => {
			clearTimeout(drain);
			clearTimeout(timeout);
			opts.signal?.removeEventListener("abort", abort);
			if (failure) reject(failure);
			// BRD-013 R3.6：Windows 原生命令输出按活动代码页解码（chcp 936→gbk 等）；POSIX 恒 utf8。
			else resolve({ code, stdout: decodeConsoleOutput(stdout), stderr: decodeConsoleOutput(stderr) });
		});
	});
}

export function resolveEngineExecutable(value: string): string {
	if (!path.isAbsolute(value)) throw new Error("编码 CLI 必须配置为绝对路径。");
	const executable = fs.realpathSync(value);
	if (!fs.statSync(executable).isFile()) throw new Error("编码 CLI 不是可执行文件。");
	fs.accessSync(executable, fs.constants.X_OK);
	return executable;
}

