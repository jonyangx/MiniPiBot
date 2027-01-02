/**
 * BRD-017 R2：会话元数据派生索引（index.json）。
 *
 * 定位：与 memory-history 同范式——JSONL 会话正本不动（pi SDK SessionManager 语义），
 * 派生一个小 JSON 索引承载跨重启的运营统计：轮数、累计计费 tokens/成本、最近模型、
 * 轮转血缘（chat.old 链）。写盘节流：宿主每轮只改内存 dirty，60s sweeper flush +
 * 关停兜底——避免每轮一次 SD 原子写（Pi SD 写放大保护）。
 *
 * 故障语义：fail-open 遥测——读损坏/缺失回退 undefined（调用方回退现状），写失败保留
 * dirty 下次 flush 重试，绝不影响对话主流程。原子写（tmp + atomicReplace）保证 CLI
 * 在服务运行中并发读到的永远是完整文件。
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeId } from "../config/config.ts";
import { atomicReplace } from "../infra/platform.ts";
import { log } from "../infra/logger.ts";
import { sameFingerprint, type HarnessFingerprint } from "./harness-fingerprint.ts";

export interface SessionUsage {
	/** 累计 tokens（input+output+cache 等模型口径总和） */
	tokens: number;
	/** 累计成本（USD，pi-ai usage.cost.total 口径） */
	cost: number;
}

/** 轮转血缘事件（chat.old 链；同一 chatKey 目录内按时间追加）。 */
export interface SessionLineageEvent {
	/** rotate = 超限轮转（重开时 chat.old 开新会话） */
	reason: string;
	at: number;
}

export interface SessionIndexData {
	version: 1;
	/** 累计完成轮数（onTurnUsage 采集点计数；error/abort 轮不计） */
	turns: number;
	tokens: number;
	costUsd: number;
	/** 最近一轮使用的模型 provider/id */
	model?: string;
	/** 首次记录时间（近似会话创建时间） */
	createdAt: number;
	/** 最近一轮完成时间 */
	lastActiveAt: number;
	/** 轮转血缘（时间序，上限 20 条防无界） */
	lineage?: SessionLineageEvent[];
	/** BRD-059 R7：最近一轮的 harness 四位一体指纹（模型+prompt+工具 Schema+业务规则；仅变更时更新） */
	harness?: HarnessFingerprint & { at: number };
}

const LINEAGE_CAP = 20;
const INDEX_VERSION = 1 as const;

/** index.json 路径（<stateDir>/sessions/<sanitizeId(chatKey)>/index.json）。 */
export function sessionIndexPath(stateDir: string, chatKey: string): string {
	return path.join(stateDir, "sessions", sanitizeId(chatKey), "index.json");
}

/** 按 sanitizeId 目录名直读（CLI session list 遍历目录用——目录名已是净化 id，不能再 sanitize 一次）。 */
export function readSessionIndexByDirName(stateDir: string, dirName: string): SessionIndexData | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "sessions", dirName, "index.json"), "utf8")) as Partial<SessionIndexData>;
		return normalizeIndexData(raw);
	} catch {
		return undefined;
	}
}

/** 形态校验 + 缺省补齐（version/turns/tokens 任一缺失即视为损坏，fail-open 返回 undefined）。 */
function normalizeIndexData(raw: Partial<SessionIndexData>): SessionIndexData | undefined {
	if (raw.version !== INDEX_VERSION || typeof raw.turns !== "number" || typeof raw.tokens !== "number") return undefined;
	return {
		version: INDEX_VERSION,
		turns: raw.turns,
		tokens: raw.tokens,
		costUsd: typeof raw.costUsd === "number" ? raw.costUsd : 0,
		model: typeof raw.model === "string" ? raw.model : undefined,
		createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
		lastActiveAt: typeof raw.lastActiveAt === "number" ? raw.lastActiveAt : 0,
		lineage: Array.isArray(raw.lineage) ? raw.lineage.slice(-LINEAGE_CAP) : undefined,
	};
}

/** 读取索引（/status/运维用）：缺失/损坏/形态非法返回 undefined——fail-open 不抛。 */
export function readSessionIndex(stateDir: string, chatKey: string): SessionIndexData | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(sessionIndexPath(stateDir, chatKey), "utf8")) as Partial<SessionIndexData>;
		return normalizeIndexData(raw);
	} catch {
		return undefined;
	}
}

/**
 * 会话元数据索引宿主。serve/终端 chat 进程级单例：
 * - recordUsage/recordLineage：每轮/每次轮转调用，内存合并 + 标 dirty（零同步 IO）；
 * - flush：sweeper 60s / 关停兜底调用，把 dirty 条目原子写盘；失败保留 dirty 重试。
 */
export class SessionIndexStore {
	#entries = new Map<string, SessionIndexData>();
	#dirty = new Set<string>();
	#stateDir: string;
	#now: () => number;

	constructor(opts: { stateDir: string; now?: () => number }) {
		this.#stateDir = opts.stateDir;
		this.#now = opts.now ?? (() => Date.now());
	}

	/** 记一轮完成（usage 采集点：router prompt settle 后调用；error 抛出轮不调用）。 */
	recordUsage(chatKey: string, usage: SessionUsage, model?: string, harness?: HarnessFingerprint): void {
		try {
			const entry = this.#entry(chatKey);
			entry.turns += 1;
			entry.tokens += Math.max(0, usage.tokens);
			entry.costUsd += Math.max(0, usage.cost);
			if (model) entry.model = model;
			// 指纹只记版本面：同指纹不重写（避免每轮都标 dirty 白白写盘）。
			if (harness && !sameFingerprint(entry.harness, harness)) entry.harness = { ...harness, at: this.#now() };
			entry.lastActiveAt = this.#now();
			this.#dirty.add(chatKey);
		} catch (err) {
			log.warn("[session-index] recordUsage failed:", err);
		}
	}

	/** 记一次轮转血缘（openChatSessionManager 轮转回调；同 chatKey 时间序追加）。 */
	recordLineage(chatKey: string, reason: string): void {
		try {
			const entry = this.#entry(chatKey);
			entry.lineage = [...(entry.lineage ?? []), { reason, at: this.#now() }].slice(-LINEAGE_CAP);
			this.#dirty.add(chatKey);
		} catch (err) {
			log.warn("[session-index] recordLineage failed:", err);
		}
	}

	/** 进程内累计（/status 用；内存未命中回退读盘 index.json，未记录过返回 undefined）。 */
	peek(chatKey: string): SessionUsage | undefined {
		const entry = this.#entries.get(chatKey) ?? readSessionIndex(this.#stateDir, chatKey);
		return entry ? { tokens: entry.tokens, cost: entry.costUsd } : undefined;
	}

	/** /clear 联动：sessions/ 已被清盘，内存与 dirty 必须一并作废（防下次 flush 复活已删数据）。 */
	clear(): void {
		this.#entries.clear();
		this.#dirty.clear();
	}

	/** 落盘 dirty 条目；全部成功返回写入数，部分失败保留对应 dirty（下次 flush 重试）。 */
	async flush(): Promise<number> {
		let written = 0;
		for (const chatKey of [...this.#dirty]) {
			const entry = this.#entries.get(chatKey);
			if (!entry) {
				this.#dirty.delete(chatKey);
				continue;
			}
			let tmp: string | undefined;
			try {
				const file = sessionIndexPath(this.#stateDir, chatKey);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
				fs.writeFileSync(tmp, `${JSON.stringify(entry, null, "\t")}\n`, { flag: "wx", mode: 0o600 });
				atomicReplace(tmp, file);
				tmp = undefined;
				this.#dirty.delete(chatKey);
				written += 1;
			} catch (err) {
				if (tmp) { try { fs.rmSync(tmp, { force: true }); } catch { /* 尽力清理 */ } }
				// 保留 dirty 下次重试；单条失败不阻断其余 dirty 条目（fail-open 遥测）。
				log.warn("[session-index] flush failed:", { chatKey: sanitizeId(chatKey), message: (err as Error).message });
				continue;
			}
		}
		return written;
	}

	/** 待落盘条目数（测试/诊断用）。 */
	pending(): number {
		return this.#dirty.size;
	}

	#entry(chatKey: string): SessionIndexData {
		let entry = this.#entries.get(chatKey);
		if (entry) return entry;
		entry = readSessionIndex(this.#stateDir, chatKey) ?? {
			version: INDEX_VERSION, turns: 0, tokens: 0, costUsd: 0,
			createdAt: this.#now(), lastActiveAt: this.#now(),
		};
		this.#entries.set(chatKey, entry);
		return entry;
	}
}
