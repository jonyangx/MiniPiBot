import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { classifyScript } from "./script-shell.ts";

const LIMIT = 128 * 1024;
const MAC_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
const LINUX_PATH = "/usr/bin:/bin:/usr/local/bin";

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
	requestApproval?: (command: string, why?: string) => Promise<string | null>;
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
export async function runCodingCommand(command: string, opts: CodingCommandOptions): Promise<{ exitCode: number | null }> {
	const emit = (text: string): void => { opts.onData?.(Buffer.from(`${text}\n`)); };
	// ask 判决理由（Hermes 式 Why it was flagged）随审批卡；无 reviewer 时为 undefined。
	let askReason: string | undefined;
	// 1. 敏感/硬拒（命令文本尽力扫描；同 runShellScript 的纵深口径）
	const verdict = classifyScript(command, { sensitivePatterns: opts.sensitivePatterns, hardDeny: opts.hardDeny });
	if (verdict === "reject-harddeny") {
		emit("FORBIDDEN: 命令命中硬拒绝清单（系统级破坏命令），任何配置都不能放行。");
		return { exitCode: 1 };
	}
	if (verdict === "reject-sensitive") {
		emit("DENIED: 命令命中敏感目标（密钥/凭据文件），拒绝执行。");
		return { exitCode: 1 };
	}
	if (verdict === "reject") {
		emit("REJECTED: 命令为空或超过长度上限。");
		return { exitCode: 1 };
	}
	// 2. auto-reviewer（可用时）：deny 拒；ask 无审批钩子时 fail-closed 拒并提示
	if (opts.review) {
		const review = await opts.review(command);
		if (review.verdict === "deny") {
			emit(`DENY: 自动审查拒绝执行该命令${review.reason ? `（${review.reason}）` : ""}。可改用更安全的等价命令，或请用户手动确认。`);
			return { exitCode: 1 };
		}
		askReason = review.verdict === "ask" ? review.reason : undefined;
		if (review.verdict === "ask" && !opts.requestApproval) {
			emit("DENIED: 该命令有副作用需人工确认，但当前无审批通道（终端形态或审批模式关闭）。请改用只读命令，或让用户开启审批模式后重试。");
			return { exitCode: 1 };
		}
	}
	// 3. 审批卡（requestApproval 内部先查 session/always 放行——null 即已放行；文本=卡，本轮不执行）。
	//    顺序在 reviewer 之后：reviewer allow 低风险命令直接执行不出卡（降噪），ask/未配置才走卡。
	if (opts.requestApproval) {
		const card = await opts.requestApproval(command, askReason);
		if (card !== null) {
			emit(card);
			return { exitCode: 1 };
		}
	}
	// 4. 执行：bash -c 直跑宿主（超时 SIGKILL 进程组、输出截断、流式 onData）
	// Windows（开发机/git-bash）经 PATH 解析 bash；POSIX 平台为系统 bash。
	const bash = process.platform === "win32" ? "bash" : "/bin/bash";
	const result = await runProcess(bash, ["--noprofile", "--norc", "-c", command], {
		cwd: opts.cwd, timeoutMs: opts.timeoutMs, signal: opts.signal, onData: opts.onData,
		env: codingEnv(opts.cwd),
	});
	return { exitCode: result.code };
}

/** 外部引擎直跑（原沙箱 external 路径平移：独立 HOME + 凭据种子 + 超时 SIGKILL，无 bwrap）。 */
export async function runExternalEngine(opts: {
	executable: string;
	args: string[];
	home: string;
	root: string;
	input: string;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const env = codingEnv(opts.root);
	env.HOME = opts.home;
	return await runProcess(opts.executable, opts.args, {
		cwd: opts.root, timeoutMs: opts.timeoutMs, signal: opts.signal, stdin: opts.input, env,
	});
}

function codingEnv(home: string): NodeJS.ProcessEnv {
	// Windows（开发形态）继承宿主 env（PATH 上解析 git-bash）；POSIX 平台用固定白名单 PATH（不含 "."）。
	if (process.platform === "win32") {
		return { ...process.env, HOME: home, TMPDIR: home, LANG: "C.UTF-8", TERM: "dumb" };
	}
	const linux = process.platform === "linux";
	return { PATH: linux ? LINUX_PATH : MAC_PATH, HOME: home, TMPDIR: home, LANG: "C.UTF-8", TERM: "dumb" };
}

/** 进程管理内核（原沙箱层保留部分）：detached 进程组、超时 SIGKILL 必杀、输出捕获 + onData 流式、128KB 截断。 */
async function runProcess(program: string, args: string[], opts: {
	cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal;
	onData?: (data: Buffer) => void; stdin?: string;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const child = spawn(program, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
	return await new Promise((resolve, reject) => {
		let failure: Error | undefined;
		function terminateGroup(): void {
			if (!child.pid) return;
			try { process.kill(-child.pid, "SIGKILL"); } catch { /* The process group may have already exited. */ }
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
		const capture = (previous: Buffer, chunk: Buffer): Buffer => {
			const part = chunk.subarray(0, Math.max(0, LIMIT - previous.length));
			if (!part.length) return previous;
			opts.onData?.(part);
			return Buffer.concat([previous, part]);
		};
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
			else resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() });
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

