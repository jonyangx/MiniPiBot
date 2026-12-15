import { spawn } from "node:child_process";
import { decodeConsoleOutput, hostShellEnv, killTree, platformId, spawnSpec } from "../src/infra/platform.ts";

/**
 * 统一受管命令启动器（BRD-028 R2 + BRD-032 R3）：直跑（run_whitelisted_command）与审批后执行共用
 * **同一份已校验 argv** 启动——按空白切分 argv 后经平台层直跑，绝不经自由 shell 解释
 * （无变量/通配/命令替换展开）。调用方必须先行通过 classifyCommand/classifyScript
 * 门禁（元字符/硬拒/敏感/穿越），本函数不做二次安全判定——它是纯启动原语。
 *
 * 跨平台语义：
 * - POSIX：argv 直跑，detached 进程组，超时/取消经 killTree SIGKILL，UTF-8 解码；
 * - Windows：经 spawnSpec 解析 .exe/.cmd/.bat（.cmd/.bat 走 cmd.exe /d /s /c + windowsVerbatimArguments，
 *   无自由 shell 拼接）、windowsHide 抑制控制台闪烁、decodeConsoleOutput 按活动代码页解码、killTree 树杀。
 */

export interface LaunchCommandOptions {
	cwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	maxBuffer?: number;
}

export interface LaunchCommandResult {
	/** 退出码：number = 正常结束；null = 被信号终止（SIGKILL）；undefined = 未知（未启动/启动原语异常）。 */
	exitCode: number | null | undefined;
	/** 是否真的启动并结束（false = 启动失败/中止，exitCode 未知）。 */
	launched: boolean;
	aborted: boolean;
	killed: boolean;
	stdout: string;
	stderr: string;
	output: string;
	/** 输出触及 maxBuffer 上限被截断（BRD-028 R3：输出完整性）。 */
	truncated: boolean;
	durationMs: number;
}

/** 校验过的单命令（无 shell 元字符）→ argv 直跑。 */
export async function launchValidatedCommand(command: string, opts: LaunchCommandOptions = {}): Promise<LaunchCommandResult> {
	const started = Date.now();
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const maxBuffer = opts.maxBuffer ?? 4 * 1024 * 1024;
	// 与 bash.ts 同口径切分：classifyCommand 已保证无引号/元字符，按空白切分即 argv。
	const [executable, ...args] = command.trim().split(/\s+/);
	if (!executable) {
		return {
			exitCode: undefined, launched: false, aborted: false, killed: false,
			stdout: "", stderr: "空命令", output: "空命令", truncated: false,
			durationMs: Date.now() - started,
		};
	}
	if (opts.signal?.aborted) {
		return {
			exitCode: undefined, launched: false, aborted: true, killed: false,
			stdout: "", stderr: "", output: "命令已取消", truncated: false,
			durationMs: Date.now() - started,
		};
	}

	let spec: { program: string; args: string[]; windowsVerbatimArguments: boolean };
	try {
		spec = spawnSpec(executable, args);
	} catch (err) {
		const message = (err as Error).message;
		return {
			exitCode: undefined, launched: false, aborted: false, killed: false,
			stdout: "", stderr: message, output: message, truncated: false,
			durationMs: Date.now() - started,
		};
	}

	return await new Promise<LaunchCommandResult>((resolve) => {
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let launched = false;
		let killed = false;
		let aborted = false;
		let spawnError: Error | undefined;
		let settled = false;

		const child = spawn(spec.program, spec.args, {
			cwd: opts.cwd,
			env: hostShellEnv(opts.cwd),
			detached: platformId() !== "win32",
			windowsHide: true,
			windowsVerbatimArguments: spec.windowsVerbatimArguments,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const terminate = (): void => {
			if (child.pid) killTree(child.pid);
			else {
				try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
			}
		};

		const onAbort = (): void => {
			aborted = true;
			killed = true;
			terminate();
		};

		const timer = setTimeout(() => {
			killed = true;
			terminate();
		}, timeoutMs);

		if (opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });

		const collect = (chunks: Buffer[]) => (chunk: Buffer): void => {
			if (totalBytes >= maxBuffer) {
				truncated = true;
				return;
			}
			const remaining = maxBuffer - totalBytes;
			if (chunk.length > remaining) {
				chunks.push(chunk.subarray(0, remaining));
				totalBytes = maxBuffer;
				truncated = true;
				killed = true;
				terminate();
				return;
			}
			chunks.push(chunk);
			totalBytes += chunk.length;
			if (totalBytes >= maxBuffer) truncated = true;
		};

		child.stdout?.on("data", collect(stdoutChunks));
		child.stderr?.on("data", collect(stderrChunks));
		child.once("spawn", () => { launched = true; });
		child.once("error", (err) => {
			spawnError = err;
			if (!launched) finish(null, null);
		});

		const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			const out = decodeConsoleOutput(Buffer.concat(stdoutChunks));
			const err = decodeConsoleOutput(Buffer.concat(stderrChunks));
			const wasKilled = killed || signal !== null;
			const wasAborted = aborted || Boolean(opts.signal?.aborted);
			const exitCode = !launched
				? undefined
				: typeof code === "number"
					? code
					: wasKilled ? null : undefined;
			const parts = exitCode === 0
				? [out, err]
				: [err, out, spawnError?.message];
			resolve({
				exitCode,
				launched,
				aborted: wasAborted,
				killed: wasKilled,
				stdout: out,
				stderr: err,
				output: parts.filter(Boolean).join("\n"),
				truncated,
				durationMs: Date.now() - started,
			});
		};

		child.once("close", (code, signal) => finish(code, signal));
	});
}
