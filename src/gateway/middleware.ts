/**
 * Gateway 统一安全中间件（BRD-015 R2）。
 *   - 恒定时间 Bearer 校验（sha256 摘要后 timingSafeEqual——消除长度与字符时序泄漏，
 *     修复旧 a2a-server.ts 的普通字符串 !== 比较）；
 *   - callerId 派生（token 摘要前 8 位或 anonymous——审计日志严禁记录 token 原文）；
 *   - Origin / DNS Rebinding 防护（未携带 Origin 放行；携带则必须在允许列表）；
 *   - 固定窗口限流（默认 60/min，超限 HTTP 429）。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { GatewayCaller } from "./callers.ts";

/** Bearer 头恒定时间校验：双摘要后比较（长度恒为 32 字节，无长度泄漏）。 */
export function timingSafeBearerMatch(header: string | undefined, token: string): boolean {
	const expected = `Bearer ${token}`;
	const a = createHash("sha256").update(header ?? "").digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

/**
 * 多 caller 认证（BRD-015 R7.1）：按配置顺序逐个取 `tokenEnv` 指向的环境变量做恒定时间
 * Bearer 比较——env 未设/空串的 caller 跳过（不产生误命中）；命中返回该 caller（命名身份）。
 * 与公共 token 校验同款摘要比较，绝不记录 token 原文。
 */
export function matchCaller(header: string | undefined, callers: readonly GatewayCaller[]): GatewayCaller | undefined {
	if (!header) return undefined;
	for (const caller of callers) {
		const token = process.env[caller.tokenEnv];
		if (!token) continue;
		if (timingSafeBearerMatch(header, token)) return caller;
	}
	return undefined;
}

/** callerId：Bearer 头摘要前 8 位（不可反推）；未携带 = anonymous。 */
export function callerIdOf(header: string | undefined): string {
	if (!header) return "anonymous";
	return createHash("sha256").update(header).digest("hex").slice(0, 8);
}

/** loopback 地址判定（与历史口径一致）。 */
export const isLoopback = (host: string): boolean =>
	host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";

/** Origin / DNS Rebinding 防护：未携带 Origin（非浏览器客户端）放行；携带则必须在允许列表。 */
export function originAllowed(origin: string | undefined, allowlist: string[]): boolean {
	if (!origin) return true;
	return allowlist.includes(origin);
}

/** 固定窗口限流器（每 min 次数；进程内，按监听器各计一份）。 */
export class FixedWindowRateLimiter {
	private windowStart = 0;
	private count = 0;
	private readonly perMin: number;
	private readonly now: () => number;

	constructor(perMin: number, now: () => number = Date.now) {
		if (!Number.isSafeInteger(perMin) || perMin < 1) throw new Error(`Gateway 限流必须为正整数：${perMin}`);
		this.perMin = perMin;
		this.now = now;
	}

	allow(): boolean {
		const win = Math.floor(this.now() / 60_000);
		if (win !== this.windowStart) {
			this.windowStart = win;
			this.count = 0;
		}
		if (this.count >= this.perMin) return false;
		this.count++;
		return true;
	}
}
