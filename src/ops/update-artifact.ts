import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { log } from "../infra/logger.ts";
import { platformArchKey } from "../infra/platform.ts";

/**
 * BRD-013 R7.4：/update 预构建产物拉取。
 *
 * 设备端 bun 编译是 /update 最重的一步（下载 bun 依赖 + 编译数分钟）；产物源可用时
 * 直接拉取与目标 commit 匹配的预构建二进制，不可用时调用方回退现有编译路径——本模块
 * **绝不 throw**：任一步失败（网络/非 2xx/缺失/不匹配/异常）都返回 `{ fallback: 原因 }`，
 * 由 ops.ts 记 warn 并走原编译流程（现有能力零回退）。
 *
 * 产物布局（发布矩阵 R7.2 同名）：`<base>/<platformKey>/{minipibot|minipibot.exe, minipibot.sha256, REV}`
 * - platformKey 经 src/infra/platform.ts 取得（平台抽象层唯一来源）；
 * - minipibot.sha256：产物 SHA-256 的 hex（sha256sum 输出取首个空白分隔字段，大小写归一）；
 * - REV：纯文本 commit sha，trim 后与 expectedRev 全等。
 */

/**
 * F12（BRD-046）：产物拉取超时。挂起不是失败——无超时即 /update 事务永久阻塞；30s
 * 与同库其它网络点（hooks.ts / orca-bridge.ts 的 AbortSignal.timeout）同量级。超时经
 * AbortError 进既有 catch → fallback（本模块绝不 throw 的模块契约不变）。
 */
export const PREBUILT_FETCH_TIMEOUT_MS = 30_000;

/** 二进制下载缝（测试注入点）；ok=false 表示非 2xx。timeoutMs 由 fetchPrebuiltArtifact 传入（F12）。 */
export type PrebuiltFetch = (url: string, timeoutMs?: number) => Promise<{ ok: boolean; body: Buffer }>;

export type PrebuiltArtifactResult = { candidate: string } | { fallback: string };

const HASH_FILE = "minipibot.sha256";
const REV_FILE = "REV";

/** 默认下载：全局 fetch 读为 Buffer（res.ok 即 2xx）；带超时 AbortSignal（F12）。 */
const defaultFetch: PrebuiltFetch = async (url, timeoutMs = PREBUILT_FETCH_TIMEOUT_MS) => {
	const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
	const body = Buffer.from(await res.arrayBuffer());
	return { ok: res.ok, body };
};

/** 二进制文件名：win32 产物带 .exe 后缀（与 scripts/build-bin.mjs / ops.ts candidate 命名一致）。 */
function binNameFor(platformKey: string): string {
	return platformKey.startsWith("win32-") ? "minipibot.exe" : "minipibot";
}

/** sha256sum 输出形如 "<hex>  <文件名>"，取首个空白分隔字段。 */
function firstToken(text: string): string {
	return text.trim().split(/\s+/)[0] ?? "";
}

function isSha256Hex(s: string): boolean {
	return /^[0-9a-f]{64}$/.test(s);
}

/** hex 归一（trim + 小写）后恒定时间比对——长度不等直接不等，等长才进 timingSafeEqual。 */
function hexEquals(a: string, b: string): boolean {
	const na = a.trim().toLowerCase();
	const nb = b.trim().toLowerCase();
	if (na.length !== nb.length || na.length === 0) return false;
	return timingSafeEqual(Buffer.from(na), Buffer.from(nb));
}

function fallback(reason: string): PrebuiltArtifactResult {
	log.warn("[update-artifact] 预构建产物不可用", { reason });
	return { fallback: reason };
}

export async function fetchPrebuiltArtifact(opts: {
	baseUrl: string;
	stageDir: string;
	expectedRev: string;
	fetch?: PrebuiltFetch;
	/** F12：单次拉取超时 ms（缺省 PREBUILT_FETCH_TIMEOUT_MS；测试注入短窗）。 */
	fetchTimeoutMs?: number;
}): Promise<PrebuiltArtifactResult> {
	const doFetch = opts.fetch ?? defaultFetch;
	const timeoutMs = opts.fetchTimeoutMs;
	try {
		const base = opts.baseUrl.trim().replace(/\/+$/, "");
		const expectedRev = opts.expectedRev.trim();
		if (!base) return fallback("产物源地址为空（MINIPIBOT_UPDATE_ARTIFACT_URL）");
		if (!expectedRev) return fallback("期望 revision 为空");

		const key = platformArchKey();
		const binName = binNameFor(key);
		const urlFor = (name: string) => `${base}/${key}/${name}`;

		// 1) 二进制本体
		const bin = await doFetch(urlFor(binName), timeoutMs);
		if (!bin.ok) return fallback(`产物源不可用（${binName} 非 2xx）`);
		if (bin.body.length === 0) return fallback("产物二进制为空");

		// 2) SHA-256 校验（先验清单格式，再对下载体现算恒定时间比对）
		const hashRes = await doFetch(urlFor(HASH_FILE), timeoutMs);
		if (!hashRes.ok) return fallback(`产物源不可用（${HASH_FILE} 非 2xx）`);
		const expectedHash = firstToken(hashRes.body.toString("utf8"));
		if (!isSha256Hex(expectedHash.trim().toLowerCase())) return fallback("SHA-256 清单无效（非 64 位 hex）");
		const actualHash = createHash("sha256").update(bin.body).digest("hex");
		if (!hexEquals(expectedHash, actualHash)) return fallback("SHA-256 校验不匹配（产物损坏或不完整）");

		// 3) REV 与本次更新目标 commit 全等——防止产物源滞后于 origin/<ref> 拉到旧版本
		const revRes = await doFetch(urlFor(REV_FILE), timeoutMs);
		if (!revRes.ok) return fallback(`产物源不可用（${REV_FILE} 非 2xx）`);
		const rev = revRes.body.toString("utf8").trim();
		if (!rev || rev !== expectedRev) {
			return fallback(`REV 不匹配（期望 ${expectedRev.slice(0, 12)}，产物源 ${rev ? rev.slice(0, 12) : "缺失"}）`);
		}

		// 全部通过才落盘：0700 保证更新产物在多用户机器上不被其他用户篡改/预读
		fs.mkdirSync(opts.stageDir, { recursive: true, mode: 0o700 });
		const candidate = path.join(opts.stageDir, binName);
		fs.writeFileSync(candidate, bin.body, { mode: 0o700 });
		fs.chmodSync(candidate, 0o700);
		log.info("[update-artifact] 已拉取预构建产物", { key, rev: expectedRev.slice(0, 12), bytes: bin.body.length });
		return { candidate };
	} catch (err) {
		return fallback(`拉取异常：${err instanceof Error ? err.message : String(err)}`);
	}
}
