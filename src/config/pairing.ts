import { randomInt } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configJsonPath, readRuntimeSection, updateConfigJson } from "./runtime-config.ts";

/**
 * WeCom 新 bot 配对（管理员 bootstrap）。
 *
 * 新 bot 的 WeCom userid 是黑盒字符串，运营者无法预先填写 MINIPIBOT_ADMIN_USERIDS——
 * 配对流程把「后台命令执行权限」当作真实门禁：
 *
 * 1. 单聊用户向 bot 发送「配对」（或 /pair）→ 宿主生成 6 位配对码并回复配对指令
 *    （minipibot setup channel wecom pair <code>，10 分钟有效）；
 * 2. 用户在树莓派后台执行该指令 → 配对码命中即把发起配对的 userid 写入
 *    `<stateDir>/pairings.json` 的 admins 列表（与 MINIPIBOT_ADMIN_USERIDS 取并集，
 *    trustFor 动态读取，服务无需重启）；
 * 3. 该账号后续消息即按管理员信任档位处理（新会话生效；发送 /new 立即切换）。
 *
 * 状态文件 pairings.json（600）：{ pending: [{code, userid, expiresAt}], admins: [userid] }。
 * pending 上限 MAX_PENDING 防陌生人刷状态文件；同 userid 未过期请求复用同一配对码。
 */

/** 配对码字符集：大写字母 + 数字，剔除易混淆的 I/O/0/1（32 字符，6 位 ≈ 2^30）。 */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE_LENGTH = 6;
/** 配对指令有效期（默认 10 分钟）。 */
export const PAIRING_TTL_MS = 10 * 60 * 1000;
/** 未完成配对请求上限（超出丢最旧的）。 */
export const MAX_PENDING = 16;

export interface PendingPairing {
	code: string;
	userid: string;
	/** 过期时间（epoch ms）。 */
	expiresAt: number;
}

export interface Pairings {
	/** 进行中的配对请求（读取时过滤过期项）。 */
	pending: PendingPairing[];
	/** 已完成配对的管理员 userid（与 env 管理员取并集）。 */
	admins: string[];
}

export function pairingsPath(stateDir: string): string {
	return path.join(stateDir, "pairings.json");
}

/**
 * 配对快照缓存（按 config.json 文件身份 ino/size/mtimeNs 失效）：
 * trustFor 在每条消息、每个管理门禁上都会读配对——`server` 形态单条消息触发 1–10 次
 * 全量 config.json 读+解析（实测每次 19µs，Pi 上更慢且是 SD 读）。写盘走原子替换即换 ino，
 * 就地写则改 mtime/size，故「配对完成即时生效」语义逐字保留。
 * 缓存只存未过滤快照（pending 过期仍在读取时按 now 过滤），命中返回副本，调用方改不到缓存。
 */
interface PairingsSnapshot {
	admins: string[];
	pending: PendingPairing[];
}

let pairingsCache: { stateDir: string; key: string; snapshot: PairingsSnapshot } | undefined;

function configFileKey(stateDir: string): string | undefined {
	try {
		const st = fs.statSync(configJsonPath(stateDir), { bigint: true });
		return `${st.ino}:${st.size}:${st.mtimeNs}`;
	} catch {
		return undefined; // 文件缺失/stat 失败：不缓存，走原读取路径（解析失败仍按空处理）
	}
}

function pairingsSnapshot(stateDir: string): PairingsSnapshot {
	const key = configFileKey(stateDir);
	if (key !== undefined && pairingsCache?.stateDir === stateDir && pairingsCache.key === key) {
		return pairingsCache.snapshot;
	}
	const raw = readRuntimeSection(stateDir, "pairing", {}) as Partial<Pairings> | undefined | null;
	const snapshot: PairingsSnapshot = {
		admins: Array.isArray(raw?.admins) ? raw.admins.filter((u): u is string => typeof u === "string") : [],
		pending: Array.isArray(raw?.pending)
			? raw.pending.filter((p): p is PendingPairing => typeof p?.code === "string" && typeof p?.userid === "string" && Number.isFinite(p?.expiresAt))
			: [],
	};
	if (key !== undefined) pairingsCache = { stateDir, key, snapshot };
	return snapshot;
}

/**
 * 读取配对状态（BRD-006 R6：config.json pairing 段，旧 pairings.json 已迁移）：解析失败
 * / 缺失按空处理；过期 pending 在读取时过滤（不落盘）。
 */
export function readPairings(stateDir: string, now = Date.now()): Pairings {
	const snapshot = pairingsSnapshot(stateDir);
	return {
		admins: [...snapshot.admins],
		pending: snapshot.pending.filter((p) => p.expiresAt > now),
	};
}

/** 管理员并集单点（env ∪ 配对）：管理门禁需要整表时用（/trash、/todo、/tasks、/ease、/clear…）。 */
export function adminUserids(config: { stateDir: string; adminUserids: string[] }): string[] {
	return [...new Set([...config.adminUserids, ...pairedAdmins(config.stateDir)])];
}

/**
 * 单用户判定（同一并集规则的检查形态）：trustFor 与 authorize/deliveryGuard 这类每消息/每工具
 * 一次的判断只关心「是否在里面」，不必构造整表（旧写法每次分配 Set+数组）。
 */
export function isAdminUserid(config: { stateDir: string; adminUserids: string[] }, userid: string): boolean {
	return config.adminUserids.includes(userid) || isPairedAdmin(config.stateDir, userid);
}

/** 已配对判定（走快照缓存，不复制 admins 数组——每消息/每工具执行都要问一次）。 */
export function isPairedAdmin(stateDir: string, userid: string): boolean {
	return pairingsSnapshot(stateDir).admins.includes(userid);
}

function parsePairings(value: unknown, now: number): Pairings {
	const raw = value as Partial<Pairings> | undefined | null;
	const admins = Array.isArray(raw?.admins) ? raw.admins.filter((u): u is string => typeof u === "string") : [];
	const pending = Array.isArray(raw?.pending)
		? raw.pending.filter((p): p is PendingPairing =>
			typeof p?.code === "string" && typeof p?.userid === "string"
			&& Number.isFinite(p?.expiresAt) && p.expiresAt > now)
		: [];
	return { pending, admins };
}

function updatePairings<T>(stateDir: string, now: number, update: (data: Pairings, save: () => void) => T): T {
	const result = updateConfigJson(stateDir, (doc, save) => {
		const current = doc.pairing;
		const data = parsePairings(current, now);
		return update(data, () => {
			const section = current && typeof current === "object" && !Array.isArray(current) ? current : {};
			doc.pairing = { ...section, ...data };
			save();
		});
	});
	// 写后作废快照缓存（文件身份校验已能失效，这里再做一次确定性兜底：粗粒度 mtime 的 FS 上
	// 同秒同尺寸就地写不会改变身份键）。
	if (pairingsCache?.stateDir === stateDir) pairingsCache = undefined;
	return result;
}

/** 已配对管理员 userid（trustFor 取并集用；每次读取文件，配对完成即时生效）。 */
export function pairedAdmins(stateDir: string): string[] {
	return readPairings(stateDir).admins;
}

/** 为指定 userid 生成/复用配对请求；返回配对码与过期时间。 */
export function createPendingPairing(
	stateDir: string,
	userid: string,
	opts?: { ttlMs?: number; now?: number },
): { code: string; expiresAt: number } {
	const now = opts?.now ?? Date.now();
	const ttlMs = opts?.ttlMs ?? PAIRING_TTL_MS;
	return updatePairings(stateDir, now, (data, save) => {
		const existing = data.pending.find((p) => p.userid === userid);
		if (existing) return { code: existing.code, expiresAt: existing.expiresAt };
		const code = generatePairingCode();
		data.pending.push({ code, userid, expiresAt: now + ttlMs });
		while (data.pending.length > MAX_PENDING) data.pending.shift();
		save();
		return { code, expiresAt: now + ttlMs };
	});
}

/**
 * 用配对码完成配对：命中未过期 pending → 绑定发起该配对请求的 userid 为管理员。
 * 返回 { userid }；码无效/过期返回 null（setup channel wecom pair 据此报错）。
 */
export function completePairing(stateDir: string, code: string, opts?: { now?: number }): { userid: string } | null {
	const now = opts?.now ?? Date.now();
	const normalized = code.trim().toUpperCase();
	return updatePairings(stateDir, now, (data, save) => {
		const hit = data.pending.find((p) => p.code === normalized);
		if (!hit) return null;
		data.pending = data.pending.filter((p) => p !== hit);
		if (!data.admins.includes(hit.userid)) data.admins.push(hit.userid);
		save();
		return { userid: hit.userid };
	});
}

/** 从 config.json pairing.admins 移除已配对管理员（返回 true=已移除，false=不存在）。 */
export function removePairedAdmin(stateDir: string, userid: string): boolean {
	return updatePairings(stateDir, Date.now(), (data, save) => {
		if (!data.admins.includes(userid)) return false;
		data.admins = data.admins.filter((a) => a !== userid);
		save();
		return true;
	});
}

function generatePairingCode(): string {
	let code = "";
	for (let i = 0; i < PAIRING_CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
	return code;
}
