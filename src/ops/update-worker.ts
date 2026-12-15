import { spawn } from "node:child_process";
import { killTree, platformId, processIdentity, spawnSpec } from "../infra/platform.ts";

export interface UpdateProcess {
	pid: number;
	identity: string | null;
}

// The command cannot start until its owner has persisted the worker PID. If the
// owner dies, the pipe closes and the worker cancels its isolated process tree.
const WORKER = `
import { spawn, spawnSync } from "node:child_process";

function stop() {
	if (platform === "win32") {
		if (child?.pid) {
			spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10000 });
		}
		try { child?.kill("SIGKILL"); } catch {}
		process.exit(1);
	} else {
		try { process.kill(-process.pid, "SIGKILL"); } catch {}
	}
	process.exitCode = 1;
}

const [platform, verbatimFlag, command, ...args] = process.argv.slice(1);
const windowsVerbatimArguments = verbatimFlag === "1";
let child;
process.stdin.on("end", stop).on("error", stop);
process.stdin.once("data", () => {
	child = spawn(command, args, { windowsHide: true, windowsVerbatimArguments, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.pipe(process.stdout, { end: false });
	child.stderr.pipe(process.stderr, { end: false });
	child.on("error", (error) => console.error(error.message));
	child.on("close", (code) => {
		process.exitCode = code ?? 1;
		process.stdin.off("end", stop).off("error", stop).pause();
	});
});
`;

export function runUpdateWorker(
	command: string,
	args: string[],
	timeout: number,
	cwd: string | undefined,
	record: (process: UpdateProcess) => void,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		let spec: { program: string; args: string[]; windowsVerbatimArguments: boolean };
		try {
			spec = spawnSpec(command, args);
		} catch (error) {
			reject(error);
			return;
		}
		const child = spawn(
			process.execPath,
			["--input-type=module", "--eval", WORKER, "--", platformId(), spec.windowsVerbatimArguments ? "1" : "0", spec.program, ...spec.args],
			{ cwd, detached: platformId() !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
		);
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let failure: Error | undefined;
		const fail = (error: Error) => {
			if (failure) return;
			failure = error;
			child.stdin.destroy();
			if (child.pid && child.exitCode === null && child.signalCode === null) killTree(child.pid);
		};
		const capture = (chunks: Buffer[]) => {
			let size = 0;
			return (chunk: Buffer) => {
				if (failure) return;
				size += chunk.length;
				if (size > 4 * 1024 * 1024) fail(new Error(`${command} 输出超过 4 MiB`));
				else chunks.push(chunk);
			};
		};
		child.stdout.on("data", capture(stdout));
		child.stderr.on("data", capture(stderr));
		child.stdin.on("error", fail);
		child.once("error", fail);
		const timer = setTimeout(() => fail(new Error(`${command} 超时（${timeout} 毫秒）`)), timeout);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			child.stdin.destroy();
			const output = { stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
			if (!failure && code === 0) resolve(output);
			else reject(Object.assign(failure ?? new Error(`${command} 执行失败（${code ?? signal}）`), output));
		});
		child.once("spawn", () => {
			try {
				const pid = child.pid!;
				record({ pid, identity: processIdentity(pid) });
				child.stdin.write("1");
			} catch (error) { fail(error as Error); }
		});
	});
}
