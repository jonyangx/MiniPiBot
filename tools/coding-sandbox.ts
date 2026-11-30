import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const LIMIT = 128 * 1024;
const MAC_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
const LINUX_PATH = "/usr/bin:/bin:/usr/local/bin";

export interface SandboxMount {
	host: string;
	/** 沙箱内绝对路径（如 /obsidian、/scratch）。 */
	sandboxPath: string;
	readOnly?: boolean;
}

export interface SandboxRequest {
	root: string;
	timeoutMs: number;
	signal?: AbortSignal;
	onData?: (data: Buffer) => void;
	/** 附加挂载（obsidian 知识库只读 / shared 临时区可写），在 workspace bind 之后追加。 */
	mounts?: SandboxMount[];
	// External engines get a separate home and network access for their own provider.
	external?: { executable: string; args: string[]; home: string; input: string };
}

/**
 * macOS 说明：sandbox-exec 在新版 macOS（Darwin 24+ 实测）对文件创建返回 EPERM
 * （file-write* (subpath) 不再命中 open(O_CREAT)），已被 Apple 弃用且不可用。
 * 因此 macOS 上编码 bash/外部引擎走降级直跑（cwd=工作区、独立 HOME、超时 SIGKILL），
 * Linux 保持 bubblewrap 完整隔离（unshare-net + 只读系统挂载）。
 */
export function hasCodingSandbox(platform = process.platform): boolean {
	try {
		if (platform === "darwin") return true;
		if (platform === "linux") fs.accessSync("/usr/bin/bwrap", fs.constants.X_OK);
		else return false;
		return true;
	} catch { return false; }
}

function bashArgs(command: string): string[] {
	return ["/bin/bash", "--noprofile", "--norc", "-c", command];
}

/**
 * 确认过的附加挂载形态（2026-12 用户拍板）：
 * - /obsidian ← `<stateDir>/obsidian` 知识库，**只读**（agent 写需求走宿主命令/工具，沙箱不污染知识库）；
 * - /scratch ← `<stateDir>/tmp/shared` 共享临时区，**可写**（宿主投递下载/中转文件，沙箱内可读写）；
 * - /tmp 保持 tmpfs 不变；下载一律走宿主通道（沙箱 unshare-net 无法联网）。
 */
export function sandboxMounts(config: import("../src/config/config.ts").AppConfig): SandboxMount[] {
	const obsidian = path.join(config.stateDir, "obsidian");
	const scratch = path.join(config.stateDir, "tmp", "shared");
	fs.mkdirSync(obsidian, { recursive: true, mode: 0o700 });
	fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
	return [
		{ host: obsidian, sandboxPath: "/obsidian", readOnly: true },
		{ host: scratch, sandboxPath: "/scratch" },
	];
}

export function linuxInvocation(command: string, request: SandboxRequest): string[] {
	const external = request.external;
	const args = ["/usr/bin/bwrap", "--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL"];
	if (!external) args.push("--unshare-net");
	for (const dir of ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/ssl/certs", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"]) {
		if (fs.existsSync(dir)) args.push("--ro-bind", dir, dir);
	}
	args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", request.root, "/workspace", "--chdir", "/workspace");
	for (const mount of request.mounts ?? []) {
		if (!mount.sandboxPath.startsWith("/") || mount.sandboxPath.includes("..")) {
			throw new Error(`沙箱挂载点不合法：${mount.sandboxPath}`);
		}
		// 不存在即抛（调用方经 sandboxMounts() 保证已建）；realpath 防符号链接逃逸。
		const hostPath = fs.realpathSync(mount.host);
		args.push(mount.readOnly ? "--ro-bind" : "--bind", hostPath, mount.sandboxPath);
	}
	if (external) args.push("--bind", external.home, "/engine-home", "--ro-bind", external.executable, "/engine");
	return [...args, "--", ...(external ? ["/engine", ...external.args] : bashArgs(command))];
}

export interface SandboxResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

export async function runInCodingSandbox(command: string, request: SandboxRequest): Promise<SandboxResult> {
	if (!hasCodingSandbox()) throw new Error("编码执行环境不可用。Linux 需要 bubblewrap，macOS 需要 sandbox-exec。");
	request.signal?.throwIfAborted();
	const linux = process.platform === "linux";
	const external = request.external;
	// bubblewrap 按绑定路径匹配：/var 符号链接会让词法 WORK 永不命中，因此 root 传 realpath。
	const root = fs.realpathSync(request.root);
	const useBwrap = linux;
	const home = external ? (linux ? "/engine-home" : fs.realpathSync(external.home)) : (linux ? "/workspace" : root);
	const env = { PATH: linux ? LINUX_PATH : MAC_PATH, HOME: home, TMPDIR: linux ? "/tmp" : root, LANG: "C.UTF-8", TERM: "dumb" };
	let program: string;
	let args: string[];
	if (useBwrap) {
		[program, ...args] = linuxInvocation(command, request);
	} else {
		// macOS 降级直跑：无 seatbelt（见 hasCodingSandbox），隔离依赖 cwd/独立 HOME/超时。
		[program, ...args] = external ? [external.executable, ...external.args] : bashArgs(command);
	}
	const child = spawn(program, args, { cwd: root, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
	return new Promise((resolve, reject) => {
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
		const timeout = setTimeout(() => stop(new Error("编码命令超时。")), request.timeoutMs);
		const abort = () => stop(new Error("编码命令已取消。"));
		request.signal?.addEventListener("abort", abort, { once: true });
		if (request.signal?.aborted) abort();
		let stdout: Buffer = Buffer.alloc(0);
		let stderr: Buffer = Buffer.alloc(0);
		const capture = (previous: Buffer, chunk: Buffer): Buffer => {
			const part = chunk.subarray(0, Math.max(0, LIMIT - previous.length));
			if (!part.length) return previous;
			request.onData?.(part);
			return Buffer.concat([previous, part]);
		};
		child.stdout.on("data", (chunk: Buffer) => { stdout = capture(stdout, chunk); });
		child.stderr.on("data", (chunk: Buffer) => { stderr = capture(stderr, chunk); });
		child.stdin.on("error", () => {});
		child.stdin.end(external?.input);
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
			request.signal?.removeEventListener("abort", abort);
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
