import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "../../config/config-files.ts";
import { log } from "../../infra/logger.ts";
import {
	readTransaction,
	selfRepairPath,
	type IssueStore,
	type RepairTransaction,
} from "../../ops/self-repair-store.ts";
import { MAX_REPAIRS_KEPT, type RepairRecord } from "./types.ts";

const MAX_DISK_RECORDS = MAX_REPAIRS_KEPT * 2;

export function createShortId(): string {
	return randomUUID().replaceAll("-", "").slice(0, 6);
}

export function readTransactionSafe(stateDir: string): RepairTransaction | undefined {
	try { return readTransaction(stateDir); } catch { return undefined; }
}

/**
 * 修复记录持久化与崩溃中断收尾（含磁盘有界裁剪）。
 */
export class RepairRecordStore {
	private readonly stateDir: string;
	private readonly now: () => number;

	constructor(stateDir: string, now?: () => number) {
		this.stateDir = stateDir;
		this.now = now ?? Date.now;
	}

	private fileOf(id: string): string {
		return selfRepairPath(this.stateDir, "repairs", `${id}.json`);
	}

	save(record: RepairRecord): void {
		record.updatedAt = this.now();
		try {
			fs.mkdirSync(path.dirname(this.fileOf(record.id)), { recursive: true, mode: 0o700 });
			writeJsonAtomic(this.fileOf(record.id), record);
			this.pruneDisk();
		} catch (err) {
			log.warn("[self-repair] 记录持久化失败:", (err as Error).message);
		}
	}

	load(id: string): RepairRecord | undefined {
		try {
			const raw = JSON.parse(fs.readFileSync(this.fileOf(id), "utf8")) as RepairRecord;
			if (raw && raw.id === id) return raw;
		} catch { /* 忽略 */ }
		return undefined;
	}

	list(limit = MAX_REPAIRS_KEPT): RepairRecord[] {
		const dir = selfRepairPath(this.stateDir, "repairs");
		let files: string[];
		try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
		const out: RepairRecord[] = [];
		for (const f of files) {
			try { out.push(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RepairRecord); } catch { /* 忽略 */ }
		}
		return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
	}

	/** 裁剪历史记录文件，防止 repairs/ 目录无限增长。 */
	private pruneDisk(): void {
		const dir = selfRepairPath(this.stateDir, "repairs");
		let files: string[];
		try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return; }
		if (files.length <= MAX_DISK_RECORDS) return;
		const items = files.map((f) => {
			const full = path.join(dir, f);
			try {
				const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as Partial<RepairRecord>;
				return { full, createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0 };
			} catch {
				return { full, createdAt: 0 };
			}
		}).sort((a, b) => b.createdAt - a.createdAt);
		for (const stale of items.slice(MAX_DISK_RECORDS)) {
			try { fs.rmSync(stale.full, { force: true }); } catch { /* 忽略 */ }
		}
	}

	/** 启动时收尾：重启前的在途修复标记失败（worktree 保留供人工检查）。 */
	recoverInterrupted(issues: IssueStore): void {
		for (const r of this.list(MAX_DISK_RECORDS)) {
			if (r.status === "analyzing" || r.status === "fixing" || r.status === "gating" || r.status === "pending-approval") {
				r.status = "failed";
				r.reason = "服务重启导致修复中断（worktree 与分支已保留）";
				this.save(r);
				if (r.issueId) issues.markStatus(r.issueId, "open");
			}
		}
	}

	toTx(record: RepairRecord): RepairTransaction {
		return {
			repairId: record.id,
			issueId: record.issueId,
			project: record.project,
			repoDir: record.repoDir,
			branch: record.branch,
			worktreeDir: record.worktreeDir,
			fromCommit: record.baseCommit,
			chatKey: record.chatKey,
			owner: record.owner,
			phase: "installing",
			targetTestFiles: record.targetTestFiles,
			patchOnly: record.patchOnly,
			startedAt: record.createdAt,
			updatedAt: record.updatedAt,
		};
	}
}
