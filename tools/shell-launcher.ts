import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hostShellEnv } from "../src/infra/platform.ts";

const execFileP = promisify(execFile);

/**
 * 统一受管命令启动器（BRD-028 R2）：直跑（run_whitelisted_command）与审批后执行共用
 * **同一份已校验 argv** 启动——按空白切分 argv 后 execFile 直跑，绝不经 shell 解释
 * （无变量/通配/命令替换展开）。调用方必须先行通过 classifyCommand/classifyScript
 * 门禁（元字符/硬拒/敏感/穿越），本函数不做二次安全判定——它是纯启动原语。
 *
 * 与 tools/bash.ts 旧内联执行语义逐字节一致：cwd/env/timeout/SIGKILL/maxBuffer/encoding
 * 全部同参；结果统一携带结构化退出码（BRD-028 R3：缺失退出码保留 null/undefined）。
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
	// 与 bash.ts 同口径切分：classifyCommand 已保证无引号/元字符，按空白切分即 argv。
	const [executable, ...args] = command.trim().split(/\s+/);
	try {
		const { stdout, stderr } = await execFileP(executable, args, {
			cwd: opts.cwd,
			env: hostShellEnv(opts.cwd),
			timeout: timeoutMs,
			killSignal: "SIGKILL",
			signal: opts.signal ?? undefined,
			maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
			encoding: "utf8",
		});
		const out = stdout ?? "";
		const err = stderr ?? "";
		return {
			exitCode: 0, launched: true, aborted: false, killed: false,
			stdout: out, stderr: err, output: [out, err].filter(Boolean).join("\n"),
			truncated: out.length + err.length >= (opts.maxBuffer ?? 4 * 1024 * 1024),
			durationMs: Date.now() - started,
		};
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string; killed?: boolean; code?: string | number; message?: string };
		const out = e.stdout ?? "";
		const err = e.stderr ?? "";
		const aborted = Boolean(opts.signal?.aborted);
		const killed = Boolean(e.killed);
		return {
			// SIGKILL 击杀（超时）→ 信号终止 null；node execFile 非 shell 下 code 为 number；
			// spawn 失败（ENOENT 等，code 为字符串）→ 未启动，exitCode 未知。
			exitCode: typeof e.code === "number" ? e.code : killed ? null : undefined,
			launched: typeof e.code === "number" || killed,
			aborted, killed,
			stdout: out, stderr: err,
			output: [err, out, e.message].filter(Boolean).join("\n"),
			truncated: out.length + err.length >= (opts.maxBuffer ?? 4 * 1024 * 1024),
			durationMs: Date.now() - started,
		};
	}
}
