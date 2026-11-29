import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const LIMIT = 128 * 1024;
const MAC_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
const LINUX_PATH = "/usr/bin:/bin:/usr/local/bin";

export interface SandboxRequest {
	root: string;
	timeoutMs: number;
	signal?: AbortSignal;
	onData?: (data: Buffer) => void;
	// External engines get a separate home and network access for their own provider.
	external?: { executable: string; args: string[]; home: string; input: string };
}

export function hasCodingSandbox(platform = process.platform): boolean {
	try {
		if (platform === "darwin") fs.accessSync("/usr/bin/sandbox-exec", fs.constants.X_OK);
		else if (platform === "linux") fs.accessSync("/usr/bin/bwrap", fs.constants.X_OK);
		else return false;
		return true;
	} catch { return false; }
}

function bashArgs(command: string): string[] {
	return ["/bin/bash", "--noprofile", "--norc", "-c", command];
}

function macInvocation(command: string, request: SandboxRequest): string[] {
	const external = request.external;
	const rules = [
		"(version 1)", "(deny default)", '(import "system.sb")', "(allow process-fork)",
		'(allow process-exec (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/local/bin") (subpath "/opt/homebrew/Cellar") (subpath (param "WORK")))',
		'(allow file-read* (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/local/bin") (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/opt") (literal "/dev/null"))',
		'(allow file-read* file-write* (subpath (param "WORK")) (literal "/dev/null"))',
		external ? "(allow network-outbound)" : "(deny network*)",
	];
	const args = ["/usr/bin/sandbox-exec", "-D", `WORK=${request.root}`];
	if (external) {
		args.push("-D", `ENGINE_HOME=${external.home}`, "-D", `ENGINE=${external.executable}`);
		rules.push('(allow file-read* (literal (param "ENGINE")))', '(allow process-exec (literal (param "ENGINE")))',
			'(allow file-read* file-write* (subpath (param "ENGINE_HOME")))');
	}
	return [...args, "-p", rules.join("\n"), ...(external ? [external.executable, ...external.args] : bashArgs(command))];
}

function linuxInvocation(command: string, request: SandboxRequest): string[] {
	const external = request.external;
	const args = ["/usr/bin/bwrap", "--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--cap-drop", "ALL"];
	if (!external) args.push("--unshare-net");
	for (const dir of ["/usr", "/bin", "/lib", "/lib64", "/etc/ld.so.cache", "/etc/ssl/certs", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"]) {
		if (fs.existsSync(dir)) args.push("--ro-bind", dir, dir);
	}
	args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", request.root, "/workspace", "--chdir", "/workspace");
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
	const [program, ...args] = linux ? linuxInvocation(command, request) : macInvocation(command, request);
	const home = external ? (linux ? "/engine-home" : external.home) : (linux ? "/workspace" : request.root);
	const env = { PATH: linux ? LINUX_PATH : MAC_PATH, HOME: home, TMPDIR: linux ? "/tmp" : request.root, LANG: "C.UTF-8", TERM: "dumb" };
	const child = spawn(program, args, { cwd: request.root, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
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
