import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { log } from "./logger.ts";

/**
 * BRD-008 §4.3/§5.1：受管结果的授权产物存储。
 *
 * - `<stateDir>/tmp/tool-results/` 下不透明 ID + 0600 文件 + 私有索引（每产物一份 .json）。
 * - `artifactId` 为宿主签名令牌（id + 到期 + HMAC），返回给模型/用户的是令牌而非路径；
 *   内部文件名由宿主计算，跨主体零路径泄漏。
 * - 64 MiB 总额（含预留）、默认 3 天 TTL；申请额度、写入、原子发布按实际尺寸处理，
 *   失败释放预留并删临时文件。
 * - 安全分页：UTF-8 字节，每页最多 8192 字节且在码点边界结束；cursor 由宿主签名，
 *   绑定产物、偏移与到期；页末返回 nextCursor 或 null。
 * - 过期产物在读取/写入时惰性淘汰；孤儿文件按启动/周期清理。
 */

export const PAGE_BYTES = 8192;
export const DEFAULT_QUOTA_BYTES = 64 * 1024 * 1024;
export const DEFAULT_TTL_MS = 3 * 24 * 60 * 60 * 1000;

export interface ArtifactMeta {
	id: string;
	callId: string;
	/** 授权范围引用（ownerScope 摘要；回读时比对）。 */
	scopeRef: string;
	createdAt: number;
	expiresAt: number;
	bytes: number;
	sha256: string;
	/** 总额不足时的部分保存标记（产物被截断）。 */
	truncated?: boolean;
}

export interface StoreResult {
	ok: boolean;
	artifact?: ArtifactMeta;
	/** 签名令牌（模型/用户可见）。 */
	artifactId?: string;
	reason?: "quota" | "io";
}

export interface PageResult {
	ok: boolean;
	reason?: "unauthorized" | "not_found" | "expired" | "invalid_cursor" | "io";
	page?: string;
	nextCursor?: string | null;
	artifact?: Pick<ArtifactMeta, "id" | "bytes" | "sha256" | "createdAt" | "expiresAt" | "truncated">;
}

interface CursorPayload {
	id: string;
	off: number;
	exp: number;
}

function base64url(input: Buffer | string): string {
	return Buffer.from(input).toString("base64url");
}

function snapToCodePointStart(buf: Buffer, end: number): number {
	let p = Math.min(end, buf.length);
	// 不变量：p 恒在 [0, buf.length] 内，buf[p] 不可能 undefined；?? 0 与原位运算对 undefined 的 JS 求值（undefined→NaN→0）逐位一致。
	while (p > 0 && ((buf[p] ?? 0) & 0xc0) === 0x80) p--;
	return p;
}

export interface ToolResultStoreOptions {
	stateDir: string;
	quotaBytes?: number;
	ttlMs?: number;
	now?: () => number;
	/** HMAC 密钥（base64/hex 字符串或 Buffer）；缺省从/向 <stateDir> 持久化随机密钥。 */
	secret?: string;
}

export class ToolResultStore {
	private readonly dir: string;
	private readonly quotaBytes: number;
	private readonly ttlMs: number;
	private readonly now: () => number;
	private readonly secret: Buffer;

	constructor(options: ToolResultStoreOptions) {
		this.dir = path.join(options.stateDir, "tmp", "tool-results");
		this.quotaBytes = options.quotaBytes ?? DEFAULT_QUOTA_BYTES;
		this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
		this.now = options.now ?? Date.now;
		this.secret = this.loadSecret(options.secret);
	}

	private loadSecret(explicit?: string): Buffer {
		if (explicit) return Buffer.from(explicit, "utf8");
		const keyFile = path.join(this.dir, ".secret");
		try {
			const existing = fs.readFileSync(keyFile, "utf8").trim();
			if (existing) return Buffer.from(existing, "hex");
		} catch {
			/* 首次使用 */
		}
		const secret = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
		try {
			fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(keyFile, `${secret}\n`, { mode: 0o600, flag: "wx" });
		} catch (err) {
			log.warn("[tool-results] secret persist failed (key will rotate per process):", (err as Error).message);
		}
		return Buffer.from(secret, "hex");
	}

	private sign(payload: string): string {
		return createHmac("sha256", this.secret).update(payload).digest("base64url");
	}

	signMetadata(purpose: string, subject: string, payload: string): string {
		return this.sign(JSON.stringify(["metadata", purpose, subject, payload]));
	}

	verifyMetadata(purpose: string, subject: string, payload: string, signature: string): boolean {
		const expected = Buffer.from(this.signMetadata(purpose, subject, payload));
		const actual = Buffer.from(signature);
		return expected.length === actual.length && timingSafeEqual(expected, actual);
	}

	/** 签名 artifactId：id + 到期 + HMAC。 */
	artifactToken(id: string, expiresAt: number): string {
		const payload = `${id}.${expiresAt}`;
		return `${base64url(payload)}.${this.sign(payload)}`;
	}

	private parseToken(token: string): { id: string } | undefined {
		const dot = token.lastIndexOf(".");
		if (dot <= 0) return undefined;
		let payload: string;
		try {
			payload = Buffer.from(token.slice(0, dot), "base64url").toString("utf8");
		} catch {
			return undefined;
		}
		const expected = this.sign(payload);
		const given = token.slice(dot + 1);
		const a = Buffer.from(expected);
		const b = Buffer.from(given);
		if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
		const id = payload.split(".")[0];
		return id ? { id } : undefined;
	}

	private metaPath(id: string): string {
		return path.join(this.dir, `${id}.json`);
	}

	private dataPath(id: string): string {
		return path.join(this.dir, `${id}.bin`);
	}

	private metaOf(id: string): ArtifactMeta | undefined {
		try {
			const meta = JSON.parse(fs.readFileSync(this.metaPath(id), "utf8")) as ArtifactMeta;
			if (meta?.id !== id) return undefined;
			return meta;
		} catch {
			return undefined;
		}
	}

	private remove(id: string): void {
		try { fs.rmSync(this.dataPath(id), { force: true }); } catch (err) {
			log.debug("[tool-results] remove data failed:", (err as Error).message);
		}
		try { fs.rmSync(this.metaPath(id), { force: true }); } catch (err) {
			log.debug("[tool-results] remove meta failed:", (err as Error).message);
		}
	}

	/** 现存产物总字节（惰性淘汰过期）。 */
	private sweepExpired(): number {
		let total = 0;
		let entries: string[];
		try {
			entries = fs.readdirSync(this.dir);
		} catch {
			return 0;
		}
		for (const entry of entries) {
			if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
			const id = entry.slice(0, -".json".length);
			const meta = this.metaOf(id);
			if (!meta) {
				// 孤儿索引（无数据或损坏）：清理
				try { fs.rmSync(path.join(this.dir, entry), { force: true }); } catch (err) {
					log.debug("[tool-results] orphan index cleanup failed:", (err as Error).message);
				}
				continue;
			}
			if (meta.expiresAt <= this.now() || !fs.existsSync(this.dataPath(id))) {
				this.remove(id);
				continue;
			}
			total += meta.bytes;
		}
		return total;
	}

	/** 保存产物（授权范围摘要进入 meta；返回签名 artifactId）。 */
	store(opts: { callId: string; scopeRef: string; content: Uint8Array }): StoreResult {
		try {
			const used = this.sweepExpired();
			const remaining = this.quotaBytes - used;
			if (remaining <= 0) return { ok: false, reason: "quota" };
			const keep = opts.content.length <= remaining
				? opts.content
				: opts.content.subarray(0, remaining);
			const truncated = keep.length < opts.content.length;
			const id = randomUUID();
			fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			const data = Buffer.from(keep);
			const tmp = path.join(this.dir, `.${id}.tmp`);
			let fd: number;
			try {
				fd = fs.openSync(tmp, "wx", 0o600);
			} catch {
				return { ok: false, reason: "io" };
			}
			try {
				let written = 0;
				while (written < data.length) {
					const n = fs.writeSync(fd, data, written, data.length - written);
					if (n <= 0) throw new Error(`writeSync ${n}`);
					written += n;
				}
				fs.fsyncSync(fd);
			} catch (err) {
				log.warn("[tool-results] temp write failed:", (err as Error).message);
				try { fs.rmSync(tmp, { force: true }); } catch (cleanupErr) {
					log.debug("[tool-results] temp cleanup failed:", (cleanupErr as Error).message);
				}
				return { ok: false, reason: "io" };
			} finally {
				fs.closeSync(fd);
			}
			const sha256 = createHash("sha256").update(data).digest("hex");
			const meta: ArtifactMeta = {
				id,
				callId: opts.callId,
				scopeRef: opts.scopeRef,
				createdAt: this.now(),
				expiresAt: this.now() + this.ttlMs,
				bytes: data.length,
				sha256,
				...(truncated ? { truncated: true } : {}),
			};
			// 先写数据后写索引：索引是发布点。
			try {
				fs.renameSync(tmp, this.dataPath(id));
				fs.writeFileSync(this.metaPath(id), JSON.stringify(meta), { mode: 0o600, flag: "wx" });
			} catch (err) {
				log.warn("[tool-results] publish failed:", (err as Error).message);
				this.remove(id);
				return { ok: false, reason: "io" };
			}
			return { ok: true, artifact: meta, artifactId: this.artifactToken(id, meta.expiresAt) };
		} catch (err) {
			log.warn("[tool-results] store failed:", (err as Error).message);
			return { ok: false, reason: "io" };
		}
	}

	/** 按签名 token 分页读取；scopeRef 不匹配（他人/他 Bot）返回 unauthorized 零数据。 */
	readPage(artifactToken: string, opts: { scopeRef: string; cursor?: string | null }): PageResult {
		const parsed = this.parseToken(artifactToken);
		if (!parsed) return { ok: false, reason: "invalid_cursor" };
		const meta = this.metaOf(parsed.id);
		if (!meta) return { ok: false, reason: "not_found" };
		if (meta.scopeRef !== opts.scopeRef) return { ok: false, reason: "unauthorized" };
		if (meta.expiresAt <= this.now()) {
			this.remove(meta.id);
			return { ok: false, reason: "expired" };
		}
		let offset = 0;
		if (opts.cursor) {
			const decoded = this.parseCursor(opts.cursor, meta);
			if (!decoded) return { ok: false, reason: "invalid_cursor" };
			offset = decoded;
		}
		let data: Buffer;
		try {
			data = fs.readFileSync(this.dataPath(meta.id));
		} catch {
			return { ok: false, reason: "io" };
		}
		if (offset > data.length) return { ok: false, reason: "invalid_cursor" };
		const end = Math.min(offset + PAGE_BYTES, data.length);
		const pageEnd = snapToCodePointStart(data, end);
		const page = data.subarray(offset, pageEnd).toString("utf8");
		const next = pageEnd < data.length ? this.signCursor({ id: meta.id, off: pageEnd, exp: meta.expiresAt }) : null;
		return {
			ok: true,
			page,
			nextCursor: next,
			artifact: { id: meta.id, bytes: meta.bytes, sha256: meta.sha256, createdAt: meta.createdAt, expiresAt: meta.expiresAt, truncated: meta.truncated },
		};
	}

	private signCursor(payload: CursorPayload): string {
		const body = base64url(JSON.stringify(payload));
		return `${body}.${this.sign(`cursor.${body}`)}`;
	}

	private parseCursor(cursor: string, meta: ArtifactMeta): number | undefined {
		const dot = cursor.lastIndexOf(".");
		if (dot <= 0) return undefined;
		const body = cursor.slice(0, dot);
		const a = Buffer.from(this.sign(`cursor.${body}`));
		const b = Buffer.from(cursor.slice(dot + 1));
		if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
		try {
			const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as CursorPayload;
			if (payload.id !== meta.id || payload.exp !== meta.expiresAt) return undefined;
			if (!Number.isSafeInteger(payload.off) || payload.off < 0) return undefined;
			return payload.off;
		} catch {
			return undefined;
		}
	}

	/** 删除指定产物（取消/清理时）。 */
	purge(artifactToken: string, scopeRef: string): boolean {
		const parsed = this.parseToken(artifactToken);
		if (!parsed) return false;
		const meta = this.metaOf(parsed.id);
		if (!meta || meta.scopeRef !== scopeRef) return false;
		this.remove(meta.id);
		return true;
	}

	/** 索引存在性（status 查询只读）。 */
	exists(artifactToken: string): ArtifactMeta | undefined {
		const parsed = this.parseToken(artifactToken);
		return parsed ? this.metaOf(parsed.id) : undefined;
	}
}
