import { readableError } from "../infra/error-message.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { readJsonFile, writeJsonDurable } from "../config/durable-write.ts";
import { currentRuntime, piRuntimeDir } from "../infra/sdk.ts";
import { log } from "../infra/logger.ts";
import { atomicReplace, killTree, platformId, processIdentity, type PlatformId } from "../infra/platform.ts";
import { activateRuntimePointer, stageRuntimePointer, withRuntimeLock } from "./pi-runtime.ts";
import { runUpdateWorker, type UpdateProcess } from "./update-worker.ts";

const exec = promisify(execFile);
const phases = ["installing", "awaiting_boot", "rollback_pending", "committed", "rolled_back"] as const;
type Phase = typeof phases[number];

export const OPS_SCRIPTS_POSIX = ["start.sh", "stop.sh", "restart.sh", "boot-guard.sh"] as const;
export const OPS_SCRIPTS_WIN32 = ["start.ps1", "start.bat", "stop.bat", "restart.bat", "boot-guard.mjs"] as const;
export const OPS_SCRIPTS = [...OPS_SCRIPTS_POSIX, ...OPS_SCRIPTS_WIN32] as const;
type OpsScript = typeof OPS_SCRIPTS[number];

export function opsScriptsForPlatform(platform: PlatformId = platformId()): readonly OpsScript[] {
	return platform === "win32" ? OPS_SCRIPTS_WIN32 : OPS_SCRIPTS_POSIX;
}

export interface UpdateTransaction {
	id: string;
	phase: Phase;
	owner: UpdateProcess;
	candidate?: UpdateProcess;
	worker?: UpdateProcess;
	repoDir: string;
	base: string;
	revision: string;
	resetStarted?: boolean;
	modulesExisted?: boolean;
	executable?: string;
	executableBackedUp?: boolean;
	executableBefore?: string;
	scripts?: Partial<Record<OpsScript, boolean>>;
	runtimeBefore: string | null;
	runtimeMayHaveChanged?: boolean;
	appStamp?: string;
	devDependencies?: boolean;
}

type Git = (args: string[]) => Promise<{ stdout: string }>;
const journalPath = (stateDir: string) => path.join(stateDir, "update-transaction.json");
const self = (): UpdateProcess => ({ pid: process.pid, identity: processIdentity(process.pid) });
const validProcess = (record: UpdateProcess | undefined): boolean =>
	record !== undefined && Number.isSafeInteger(record.pid) && record.pid > 1;

export const updateRepoStage = (tx: UpdateTransaction): string => path.join(tx.repoDir, `.minipibot-update-repo-${tx.id}`);
export const updateBinStage = (tx: UpdateTransaction): string =>
	path.join(path.dirname(tx.executable!), `.minipibot-update-bin-${tx.id}`);

export function readUpdateTransaction(stateDir: string): UpdateTransaction | null {
	const tx = readJsonFile<UpdateTransaction | null>(journalPath(stateDir), null);
	if (!tx) return null;
	if (!/^[a-f0-9-]{36}$/.test(tx.id) || !phases.includes(tx.phase) || !path.isAbsolute(tx.repoDir) ||
		(tx.executable && !path.isAbsolute(tx.executable)) ||
		!validProcess(tx.owner) || !tx.base || !tx.revision ||
		(tx.candidate && !validProcess(tx.candidate)) || (tx.worker && !validProcess(tx.worker))) {
		throw new Error("应用更新事务单无效，无法恢复");
	}
	return tx;
}

export function writeUpdateTransaction(stateDir: string, tx: UpdateTransaction): void {
	const result = writeJsonDurable(journalPath(stateDir), tx);
	if (result.kind === "committed") return;
	throw new Error(`无法保存应用更新事务：${result.reason}`);
}

export function newUpdateTransaction(
	stateDir: string, repoDir: string, base: string, revision: string, executable?: string,
): UpdateTransaction {
	const tx: UpdateTransaction = {
		id: randomUUID(), phase: "installing", owner: self(), repoDir: path.resolve(repoDir), base, revision,
		executable: executable ? path.resolve(executable) : undefined,
		runtimeBefore: currentRuntime(stateDir) ?? null,
	};
	writeUpdateTransaction(stateDir, tx);
	return tx;
}

function sameProcess(record: UpdateProcess, now: UpdateProcess): boolean {
	return record.pid === now.pid && (!record.identity || !now.identity || record.identity === now.identity);
}

function isAlive(record: UpdateProcess): boolean {
	try { process.kill(record.pid, 0); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; }
	if (platformId() === "linux") {
		try {
			const stat = fs.readFileSync(`/proc/${record.pid}/stat`, "utf8");
			if (stat.slice(stat.lastIndexOf(")") + 1).trimStart().startsWith("Z ")) return false;
		} catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; }
	}
	return sameProcess(record, { pid: record.pid, identity: processIdentity(record.pid) });
}

export type UpdateBootStatus = { id: string; status: "awaiting_boot" | "committed" | "rolled_back" };

export function readPendingUpdateBoot(stateDir: string): UpdateBootStatus | undefined {
	const tx = readUpdateTransaction(stateDir);
	if (!tx || tx.phase === "installing") return undefined;
	return { id: tx.id, status: tx.phase === "rollback_pending" ? "awaiting_boot" : tx.phase };
}

export function hasPendingUpdate(stateDir: string): boolean {
	const phase = readUpdateTransaction(stateDir)?.phase;
	return phase === "installing" || phase === "awaiting_boot" || phase === "rollback_pending";
}

export function appInstallStamp(repoDir: string, executable?: string): string | undefined {
	const modules = fileStamp(path.join(repoDir, "node_modules", ".package-lock.json"));
	if (modules === undefined) return undefined;
	if (!executable) return modules;
	const binary = fileStamp(executable);
	return binary === undefined ? undefined : `${modules}|${binary}`;
}

export function fileStamp(file: string): string | undefined {
	try {
		const stat = fs.statSync(file, { bigint: true });
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
	} catch { return undefined; }
}

function cleanup(tx: UpdateTransaction): void {
	for (const dir of [updateRepoStage(tx), ...(tx.executable ? [updateBinStage(tx)] : [])]) {
		try { fs.rmSync(dir, { recursive: true, force: true }); }
		catch (error) { log.warn("[update] 无法清理应用更新备份", dir, error); }
	}
}

export function finishUpdateTransaction(stateDir: string, tx: UpdateTransaction, phase: "committed" | "rolled_back"): void {
	writeUpdateTransaction(stateDir, { ...tx, phase });
	cleanup(tx);
}

/** Commands that can mutate the installation run only after the worker is recorded. */
export async function runUpdateCommand(
	stateDir: string, tx: UpdateTransaction, command: string, args: string[], timeout: number, cwd?: string,
): Promise<{ stdout: string; stderr: string }> {
	try {
		return await runUpdateWorker(command, args, timeout, cwd, (worker) => {
			tx.worker = worker;
			writeUpdateTransaction(stateDir, tx);
		});
	} finally { tx.worker = undefined; }
}

async function stopInterruptedWorker(worker?: UpdateProcess): Promise<void> {
	if (!worker || !isAlive(worker)) return;
	if (worker.identity && processIdentity(worker.pid) === worker.identity) killTree(worker.pid);
	for (let attempt = 0; attempt < 20; attempt++) {
		await wait(50);
		if (!isAlive(worker)) return;
	}
	throw new Error(`更新子进程仍在退出（PID ${worker.pid}），稍后重试恢复`);
}

/** Copies the baseline onto the same filesystem before replacement. Keep the backup reusable on retry. */
function restoreUpdateFile(backup: string, dest: string, temp: string): void {
	fs.rmSync(temp, { force: true });
	fs.cpSync(backup, temp, { verbatimSymlinks: true });
	atomicReplace(temp, dest);
}

export function restoreRuntimePointer(stateDir: string, runtimeBefore: string | null): void {
	const root = piRuntimeDir(stateDir);
	const current = path.join(root, "current");
	const entry = fs.lstatSync(current, { throwIfNoEntry: false });
	if (entry && !entry.isSymbolicLink()) throw new Error("Pi 运行时指针不是链接");
	if (!runtimeBefore) {
		if (entry) fs.rmSync(current, { force: true, recursive: true });
		return;
	}
	if (currentRuntime(stateDir) === runtimeBefore) return;
	const release = fs.realpathSync(runtimeBefore);
	if (path.dirname(release) !== fs.realpathSync(path.join(root, "releases"))) {
		throw new Error("更新前的 Pi 运行时不在版本目录中");
	}
	const pointer = path.join(root, `.rollback-${randomUUID()}`);
	try {
		stageRuntimePointer(fs.realpathSync(root), release, pointer);
		activateRuntimePointer(root, pointer);
	} finally { fs.rmSync(pointer, { force: true }); }
}

export async function restoreUpdateTransaction(stateDir: string, tx: UpdateTransaction, git?: Git): Promise<void> {
	tx = { ...tx, phase: "rollback_pending" };
	writeUpdateTransaction(stateDir, tx);
	await stopInterruptedWorker(tx.worker);
	tx.worker = undefined;
	const runGit = git ?? ((args: string[]) => {
		const argv = ["-C", tx.repoDir, ...args];
		return args[0] === "reset" ? runUpdateCommand(stateDir, tx, "git", argv, 120_000) :
			exec("git", argv, { timeout: 120_000, killSignal: "SIGKILL" });
	});
	const failures: string[] = [];
	const attempt = (name: string, action: () => void): void => {
		try { action(); }
		catch (error) { failures.push(`${name}：${readableError(error)}`); }
	};
	if (tx.runtimeMayHaveChanged) attempt("Pi 运行时", () => restoreRuntimePointer(stateDir, tx.runtimeBefore));
	if (tx.executable && tx.executableBackedUp) {
		const bin = tx.executable;
		const stage = updateBinStage(tx);
		if (!tx.executableBefore || fileStamp(bin) !== tx.executableBefore) {
			attempt("MiniPiBot 二进制", () => restoreUpdateFile(path.join(stage, "previous"), bin, path.join(stage, "restore-bin")));
		}
		for (const script of OPS_SCRIPTS) {
			const existed = tx.scripts?.[script];
			if (existed === undefined) continue;
			attempt(script, () => {
				const dest = path.join(path.dirname(bin), script);
				if (existed) restoreUpdateFile(path.join(stage, "scripts", script), dest, path.join(stage, `restore-${script}`));
				else fs.rmSync(dest, { force: true });
			});
		}
	}
	if (tx.resetStarted) {
		try {
			const { stdout } = await runGit(["rev-parse", "HEAD"]);
			const head = stdout.trim();
			if (head === tx.revision) await runGit(["reset", "--keep", tx.base]);
			else if (head !== tx.base) throw new Error(`HEAD 已被其他进程更改为 ${head}`);
		} catch (error) { failures.push(`Git：${readableError(error)}`); }
	}
	if (tx.modulesExisted !== undefined) {
		attempt("应用依赖", () => {
			const modules = path.join(tx.repoDir, "node_modules");
			const previous = path.join(updateRepoStage(tx), "node_modules");
			if (fs.existsSync(previous)) {
				fs.rmSync(modules, { recursive: true, force: true });
				atomicReplace(previous, modules);
			} else if (!tx.modulesExisted) fs.rmSync(modules, { recursive: true, force: true });
		});
	}
	if (failures.length) throw new Error(failures.join("\n"));
	finishUpdateTransaction(stateDir, tx, "rolled_back");
}

export async function recoverInterruptedUpdate(stateDir: string): Promise<boolean> {
	const tx = readUpdateTransaction(stateDir);
	if (!tx) return false;
	// 安装中的写者仍存活：事务归它所有，不动。
	if (tx.phase === "installing" && isAlive(tx.owner)) return false;
	// awaiting_boot 归启动中的 candidate 所有：candidate 存活 = 正在启动验证（不动）；
	// 尚未登记 candidate = 重启器可能正要拉起它（不动）。candidate 已死亡且无人接管
	// （监督重启器随之消亡：重启/OOM/被杀）→ 此处回滚，/update 与 pi install 不再被
	// 「上一次应用更新尚未结束」永久卡死（有服务启动时 beginPendingUpdateBoot 同语义兜底）。
	if (tx.phase === "awaiting_boot" && (!tx.candidate || isAlive(tx.candidate))) return false;
	if (tx.phase !== "installing" && tx.phase !== "rollback_pending" && tx.phase !== "awaiting_boot") { cleanup(tx); return false; }
	return withRuntimeLock(stateDir, async () => {
		const current = readUpdateTransaction(stateDir);
		if (current?.id !== tx.id ||
			(current.phase === "installing" && isAlive(current.owner)) ||
			(current.phase === "awaiting_boot" && (!current.candidate || isAlive(current.candidate)))) return false;
		await restoreUpdateTransaction(stateDir, current);
		return true;
	});
}

export type PendingUpdateBoot = "none" | "candidate" | "busy" | "rolled-back";

export async function beginPendingUpdateBoot(stateDir: string): Promise<PendingUpdateBoot> {
	const phase = readUpdateTransaction(stateDir)?.phase;
	if (phase === "installing" || phase === "rollback_pending") return "busy";
	if (phase !== "awaiting_boot") return "none";
	return withRuntimeLock(stateDir, async () => {
		const tx = readUpdateTransaction(stateDir);
		if (tx?.phase === "installing" || tx?.phase === "rollback_pending") return "busy";
		if (tx?.phase !== "awaiting_boot") return "none";
		const candidate = self();
		if (tx.candidate) {
			if (sameProcess(tx.candidate, candidate)) return "candidate";
			if (isAlive(tx.candidate)) return "busy";
			await restoreUpdateTransaction(stateDir, tx);
			return "rolled-back";
		}
		writeUpdateTransaction(stateDir, { ...tx, candidate });
		return "candidate";
	});
}

export async function confirmPendingUpdateBoot(stateDir: string): Promise<boolean> {
	if (readUpdateTransaction(stateDir)?.phase !== "awaiting_boot") return false;
	return withRuntimeLock(stateDir, async () => {
		const tx = readUpdateTransaction(stateDir);
		if (tx?.phase !== "awaiting_boot" || !tx.candidate || !sameProcess(tx.candidate, self())) return false;
		finishUpdateTransaction(stateDir, tx, "committed");
		return true;
	});
}

export async function rollbackPendingUpdateBoot(
	stateDir: string, options: { onlyCurrentCandidate?: boolean; updateId?: string } = {},
): Promise<boolean> {
	const phase = readUpdateTransaction(stateDir)?.phase;
	if (phase !== "awaiting_boot" && phase !== "rollback_pending") return false;
	return withRuntimeLock(stateDir, async () => {
		const tx = readUpdateTransaction(stateDir);
		if ((tx?.phase !== "awaiting_boot" && tx?.phase !== "rollback_pending") ||
			(options.updateId && tx.id !== options.updateId)) return false;
		if (options.onlyCurrentCandidate && (!tx.candidate || !sameProcess(tx.candidate, self()))) return false;
		await restoreUpdateTransaction(stateDir, tx);
		return true;
	});
}
