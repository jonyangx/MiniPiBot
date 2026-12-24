import { log } from "../src/infra/logger.ts";
import { readRuntimeSection } from "../src/config/runtime-config.ts";
import { containsPath } from "../src/infra/workspaces.ts";
import { codingEnv, runProcess } from "./coding-exec.ts";
import type { CodingExecutionBackend, CodingExecutionRunOptions } from "./coding-backend.ts";

/**
 * BRD-008 C（FR-4/C6）：远端执行后端——ssh 同 CodingExecutionBackend 接缝（02 §4.4）。
 *
 * 门禁链在前（与既有执行后端正交性一致）：命令经 runCodingCommand 全链后进 backend.run——
 * 远端不改变任何批准语义。命令执行形态 = `ssh <host> "cd <authorizedDir> && <command>"`
 * （argv 组装不经本地 shell 解释；远端 shell 元字符按编码命令语义放行——门禁在前）。
 * 文件路由经 RemoteWorkspaceTransport（readFile/writeFile/list/stat——pi-coding.ts 注入点）；
 * BRD-047 F23/F24：目录与命令统一 shlex 单引号转义，transport 路径 containsPath(authorizedDir)
 * 强制收口（越界拒绝）后再转义拼接——绝对逃逸路径与 `"`/`$` 元字符不再可达远端 shell。
 * 取消传播 = abort → 终止本地 ssh 客户端进程组（runProcess 内核）+ 远端命令 timeout 包装兜底。
 * 凭据零明文：identityFileEnv 只存 env 名引用（私钥文件由 ssh 进程自行读取）。
 * BR-005：连接失败/断连 → 该后端明确失败，local/wsl 0 次回退。
 */

export interface RemoteConfig {
	host: string;
	port: number;
	user: string;
	identityFileEnv: string;
	authorizedDir: string;
	connectTimeoutMs: number;
	idleTtlMs: number;
}

export function readRemoteConfig(stateDir: string): RemoteConfig {
	const section = readRuntimeSection<Record<string, unknown>>(stateDir, "remote", {});
	const num = (key: string, fallback: number, min: number, max: number): number => {
		const v = typeof section[key] === "number" ? (section[key] as number) : undefined;
		return v !== undefined && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
	};
	return {
		host: typeof section.host === "string" ? section.host : "",
		port: num("port", 22, 1, 65535),
		user: typeof section.user === "string" ? section.user : "",
		identityFileEnv: typeof section.identityFileEnv === "string" ? section.identityFileEnv : "",
		authorizedDir: typeof section.authorizedDir === "string" && section.authorizedDir.startsWith("/") ? section.authorizedDir : "",
		connectTimeoutMs: num("connectTimeoutMs", 10_000, 3000, 30_000),
		idleTtlMs: num("idleTtlMs", 900_000, 60_000, 3_600_000),
	};
}

export function remoteReadiness(config: RemoteConfig): { ready: boolean; reason?: string } {
	if (!config.host || !config.user || !config.authorizedDir) return { ready: false, reason: "remote_disabled：远端主机未配置（remote.host/user/authorizedDir 为空）——零连接" };
	if (config.identityFileEnv && !process.env[config.identityFileEnv]) return { ready: false, reason: `凭据缺失（${config.identityFileEnv} 未设置）` };
	return { ready: true };
}

export type RemoteRunner = (argv: string[], opts: { timeoutMs: number; signal?: AbortSignal; onData?: (data: Buffer) => void; stdin?: string }) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** ssh argv 组装（不经本地 shell 解释；authorizedDir realpath 包含检查在调用方）。 */
export function sshArgv(config: RemoteConfig, remoteCommand: string): string[] {
	const argv = ["-p", String(config.port), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new"];
	if (config.identityFileEnv && process.env[config.identityFileEnv]) {
		argv.push("-i", process.env[config.identityFileEnv]!);
	}
	argv.push(`${config.user}@${config.host}`, remoteCommand);
	return argv;
}

/** POSIX shlex 单引号转义（远端 login shell / bash -c 载荷共用；' → '\''）。 */
function shquote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * 远端命令包装：timeout <n> bash -c 'cd <authorizedDir> && <command>'（远端 shell 超时兜底）。
 * BRD-047 F23：authorizedDir 与 command 统一 shlex 单引号转义——目录含空格/单引号不再断引号
 * （旧实现只转义 command，目录名元字符可逃逸单引号上下文注入额外命令）。
 */
export function remoteCommand(config: RemoteConfig, command: string, timeoutSeconds: number): string {
	return `timeout ${Math.ceil(timeoutSeconds / 1000)} bash -c ${shquote(`cd ${shquote(config.authorizedDir)} && ${command}`)}`;
}

export function createSshRemoteBackend(opts: {
	config: RemoteConfig;
	/** 测试注入（缺省 runProcess 真 ssh 子进程——detached 进程组 + SIGKILL）。 */
	runner?: RemoteRunner;
	now?: () => number;
}): CodingExecutionBackend & { name: "ssh" } & {
	transport(): RemoteWorkspaceTransport;
	sweep(now?: number): Promise<void>;
} {
	const now = opts.now ?? Date.now;
	const runner: RemoteRunner = opts.runner ?? ((argv, runOpts) => runProcess("ssh", argv, {
		cwd: "/", timeoutMs: runOpts.timeoutMs, signal: runOpts.signal, onData: runOpts.onData, stdin: runOpts.stdin,
		env: codingEnv(opts.config.authorizedDir),
	}));
	let lastUsed = now();

	return {
		name: "ssh",
		async run(command: string, runOpts: CodingExecutionRunOptions): Promise<{ exitCode: number | null }> {
			lastUsed = now();
			const timeout = runOpts.timeoutMs;
			const remote = remoteCommand(opts.config, command, timeout);
			const argv = sshArgv(opts.config, remote);
			log.debug("[remote-ssh] exec", { host: opts.config.host, command: command.slice(0, 120) });
			const result = await runner(argv, {
				timeoutMs: timeout + 5000, // 本地 ssh 客户端多等 5s（远端 timeout 先杀）
				signal: runOpts.signal,
				onData: runOpts.onData,
			});
			return { exitCode: result.code };
		},
		transport(): RemoteWorkspaceTransport {
			// BRD-047 F24：路径收口——相对路径解析到授权目录；绝对/.. 穿越越出授权目录即拒绝
			// （旧实现 startsWith("/") 直接采信任意绝对路径，可读写远端任意文件）。
			const resolveRemotePath = (remotePath: string): string => {
				const resolved = remotePath.startsWith("/") ? remotePath : `${opts.config.authorizedDir}/${remotePath}`;
				if (!containsPath(opts.config.authorizedDir, resolved)) {
					throw new Error(`远端路径越出授权目录，已拒绝：${remotePath.slice(0, 200)}`);
				}
				return resolved;
			};
			const readFile = async (remotePath: string): Promise<Buffer> => {
				const resolved = shquote(resolveRemotePath(remotePath));
				const result = await runner(sshArgv(opts.config, `cat ${resolved}`), { timeoutMs: 15_000 });
				if (result.code !== 0) throw new Error(`远端读取失败（${resolved}）：${result.stderr.slice(0, 200)}`);
				return Buffer.from(result.stdout, "utf8");
			};
			return {
				exec: async (command, execOpts) => {
					const remote = remoteCommand(opts.config, command, execOpts.timeoutMs);
					const result = await runner(sshArgv(opts.config, remote), { timeoutMs: execOpts.timeoutMs + 5000, signal: execOpts.signal });
					return { code: result.code, stdout: result.stdout, stderr: result.stderr };
				},
				readFile,
				writeFile: async (remotePath, content) => {
					const resolved = shquote(resolveRemotePath(remotePath));
					const result = await runner(sshArgv(opts.config, `tee ${resolved} > /dev/null`), { timeoutMs: 15_000, stdin: content.toString("utf8") });
					if (result.code !== 0) throw new Error(`远端写入失败（${resolved}）：${result.stderr.slice(0, 200)}`);
				},
				list: async (remotePath) => {
					const resolved = shquote(resolveRemotePath(remotePath));
					const result = await runner(sshArgv(opts.config, `find ${resolved} -maxdepth 1 -type f -o -type d | head -100`), { timeoutMs: 15_000 });
					return result.stdout.split("\n").filter(Boolean).map((line) => {
						const name = path.posix.basename(line);
						return { name, type: "file" as const, size: 0 };
					});
				},
				stat: async (remotePath) => {
					const resolved = shquote(resolveRemotePath(remotePath));
					const result = await runner(sshArgv(opts.config, `stat --format='%s %Y' ${resolved} 2>/dev/null || echo ""`), { timeoutMs: 10_000 });
					const match = result.stdout.trim().match(/^(\d+) (\d+)$/);
					return match ? { size: Number(match[1]), mtime: Number(match[2]) * 1000 } : undefined;
				},
			};
		},
		async sweep(sweepNow?: number): Promise<void> {
			// ssh 连接池闲置回收（ControlMaster 按平台能力；本实现按进程粒度——超 TTL 后下次连接新建）。
			if (sweepNow !== undefined && sweepNow - lastUsed > opts.config.idleTtlMs) {
				log.debug("[remote-ssh] idle connection recycled", { host: opts.config.host });
				lastUsed = sweepNow;
			}
		},
	};
}

export interface RemoteWorkspaceTransport {
	exec(command: string, opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<{ code: number | null; stdout: string; stderr: string }>;
	readFile(remotePath: string): Promise<Buffer>;
	writeFile(remotePath: string, content: Buffer): Promise<void>;
	list(remotePath: string): Promise<Array<{ name: string; type: "file" | "dir"; size: number }>>;
	stat(remotePath: string): Promise<{ size: number; mtime: number } | undefined>;
}

import path from "node:path";
