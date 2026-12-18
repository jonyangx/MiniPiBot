import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { log } from "../infra/logger.ts";
import { atomicReplace, syncDirIfSupported, type PlatformId } from "../infra/platform.ts";

/**
 * BRD-008 §5.1：持久原子写的提交契约（writeJsonDurable）。
 *
 * 与 writeJsonAtomic（仅 rename）的区别：同目录 0600 暂存文件**完整写入并 fsync**，
 * rename 后再 fsync 父目录。显式返回三态：
 * - committed：暂存 fsync + rename + 目录 fsync 全部成功——可安全作为授权/认领依据。
 * - failed   ：rename 前能确认未更改目标（暂存写/fsync 失败）——原目标未被触碰。
 * - uncertain：rename 已发生但目录 fsync 失败/无法确认——读取方按「未证实提交」处理。
 *
 * 在不支持目录 fsync 的平台上目录同步步骤失败 → uncertain（调用方必须把 uncertain
 * 视为「不具备提交契约」，禁止派发需要持久授权/认领的新副作用），并在诊断中标注。
 */

export type DurableWriteResult =
	| { kind: "committed"; dirSyncDegraded?: boolean }
	| { kind: "failed"; reason: string }
	| { kind: "uncertain"; reason: string };

export interface DurableWriteOptions {
	platform?: PlatformId;
	fsyncDir?: (dir: string) => void;
}

/** 崩溃/半写后可能残留的暂存文件清理（尽力而为，不影响结果判定）。 */
export function cleanupTempFiles(dir: string): void {
	try {
		for (const entry of fs.readdirSync(dir)) {
			if (!entry.includes(".tmp")) continue;
			try { fs.rmSync(path.join(dir, entry), { force: true }); } catch { /* 尽力清理 */ }
		}
	} catch { /* 目录不可读忽略 */ }
}

/**
 * 持久写 JSON：完整写入 + fsync + rename + 目录 fsync。
 * 写入失败保留原文件（failed）；rename 后目录同步失败为 uncertain（提交不可证实）。
 */
export function writeJsonDurable(file: string, value: unknown, opts?: DurableWriteOptions): DurableWriteResult {
	const dir = path.dirname(file);
	try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (err) {
		return { kind: "failed", reason: `mkdir: ${(err as Error).message}` };
	}
	const temporary = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`);
	try {
		let fd: number;
		try {
			fd = fs.openSync(temporary, "wx", 0o600);
		} catch (err) {
			return { kind: "failed", reason: `temp open: ${(err as Error).message}` };
		}
		try {
			const data = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
			let written = 0;
			while (written < data.length) {
				const n = fs.writeSync(fd, data, written, data.length - written);
				if (n <= 0) throw new Error(`writeSync returned ${n}`);
				written += n;
			}
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	} catch (err) {
		// rename 前，目标未被触碰：确定失败。
		try { fs.rmSync(temporary, { force: true }); } catch { /* 尽力清理 */ }
		return { kind: "failed", reason: `temp write/fsync: ${(err as Error).message}` };
	}
	try {
		atomicReplace(temporary, file, { platform: opts?.platform });
	} catch (err) {
		try { fs.rmSync(temporary, { force: true }); } catch { /* 尽力清理 */ }
		return { kind: "failed", reason: `rename: ${(err as Error).message}` };
	}
	try {
		const dirSync = syncDirIfSupported(dir, { platform: opts?.platform, fsyncDir: opts?.fsyncDir });
		return dirSync.supported ? { kind: "committed" } : { kind: "committed", dirSyncDegraded: true };
	} catch (err) {
		const message = (err as Error).message;
		log.warn("[durable-write] directory sync unavailable — persistence contract degraded:", message);
		return { kind: "uncertain", reason: `dir fsync: ${message}` };
	}
}

/** 读 JSON 文件；缺失返回 fallback；解析失败抛错（fail-closed）。 */
export function readJsonFile<T>(file: string, fallback: T): T {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
		throw err;
	}
	if (!raw.trim()) return fallback;
	return JSON.parse(raw) as T;
}
