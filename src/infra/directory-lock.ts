import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { log } from "./logger.ts";
import { processIdentity } from "./platform.ts";

let ownIdentity: string | null | undefined;

function ownerAlive(pid: number, identity?: string): boolean {
	try { process.kill(pid, 0); }
	catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
	const current = identity ? processIdentity(pid) : null;
	return current === null || current === identity;
}

function reap(lock: string, legacyPidFile: boolean): boolean {
	try {
		const stat = fs.lstatSync(lock);
		if (!stat.isDirectory()) {
			if (!legacyPidFile || !stat.isFile()) return false;
			const legacy = fs.readFileSync(lock, "utf8").trim();
			if (!/^[1-9]\d*$/.test(legacy) || ownerAlive(Number(legacy))) return false;
			fs.unlinkSync(lock);
			return true;
		}
		const entries = fs.readdirSync(lock);
		if (entries.length) {
			const entry = entries[0];
			// 防御守卫：上方 entries.length 已判非空，此处不可达；失败回落与同函数其余 reap 失败路径一致（return false）。
			if (entry === undefined) return false;
			const pid = Number(/^owner-([1-9]\d*)-[a-f0-9-]+$/.exec(entry)?.[1]);
			if (entries.length !== 1 || !Number.isSafeInteger(pid)) return false;
			const owner = path.join(lock, entry);
			if (ownerAlive(pid, fs.readFileSync(owner, "utf8").trim())) return false;
			fs.unlinkSync(owner);
		}
		// A new owner publishes a nonempty directory. Removing only an empty directory preserves it.
		fs.rmdirSync(lock);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** Publish a fully initialized lock directory atomically. A live owner makes acquisition fail fast.
 * 暂存目录缺省建在 lock 同级（`${lock}-XXXX`）；传入 stageDir（如 `<stateDir>/tmp/lock-stage`）时
 * 改在 stageDir 下建——同文件系统 rename 原子性不变，但进程在 mkdtemp 与 rename 之间被
 * SIGKILL/断电时残留物落在 tmp/ 下，随 tmp-cleanup 过期回收，不再散落在 stateDir 根目录。 */
export function acquireDirectoryLock(lock: string, legacyPidFile = false, opts?: { stageDir?: string }): (() => void) | undefined {
	const stageBase = opts?.stageDir;
	if (stageBase) fs.mkdirSync(stageBase, { recursive: true, mode: 0o700 });
	const stage = fs.mkdtempSync(stageBase ? path.join(stageBase, "lock-") : `${lock}-`);
	const owner = `owner-${process.pid}-${randomUUID()}`;
	let held = false;
	try {
		if (ownIdentity === undefined) ownIdentity = processIdentity(process.pid);
		fs.writeFileSync(path.join(stage, owner), ownIdentity ?? "", { mode: 0o600 });
		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				fs.renameSync(stage, lock);
				held = true;
				return () => {
					try {
						fs.unlinkSync(path.join(lock, owner));
						fs.rmdirSync(lock);
					} catch (error) {
						if (!["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) {
							log.warn("[lock] 清理失败", error);
						}
					}
				};
			} catch (error) {
				if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
				if (!reap(lock, legacyPidFile)) return undefined;
			}
		}
		return undefined;
	} finally {
		if (!held) {
			try { fs.rmSync(stage, { recursive: true, force: true }); }
			catch (error) { log.warn("[lock] 暂存目录清理失败", error); }
		}
	}
}
