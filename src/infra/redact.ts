import { createHmac as hmacOf } from "node:crypto";

/** crypto 引用（scopeRefOf 用，避免顶部与模式表 import 混乱）。 */
const cryptoModule = { createHmac: hmacOf };

/**
 * 输出脱敏单一来源（双职责合并）：
 * - BRD-016 R8：键名判定掩码（`--json` 与错误/诊断输出统一经 `Out` 应用）——
 *   maskSecretValue / maskObject / maskSecretsInText；
 * - BRD-008 §4.3：审计、回执、业务日志与产物在交付前统一经过的语义脱敏——
 *   redact / redactText（注册秘密值精确替换 + 常见凭据形态擦除，命中次数供测试断言）
 *   与 scopeRefOf（HMAC 别名摘要）。
 */

/* ---------------- BRD-016 R8：键名掩码 ---------------- */

const SENSITIVE_KEY_RE = /(secret|apikey|api_key|token|password|passwd|credential|privatekey)/i;

/** 正则字面量转义（拼模式串前的单点实现；此前 diagnostics 与 coding-agent 各存一份同码副本）。 */
export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 值掩码：短值全掩码，长值保尾 2 字符。 */
export function maskSecretValue(value: string): string {
	if (value.length <= 4) return "••••";
	return `••••••••${value.slice(-2)}`;
}

/** 递归掩码对象/数组；字符串按敏感键掩码、其余原样。 */
export function maskObject<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => maskObject(item)) as unknown as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			const sensitive = SENSITIVE_KEY_RE.test(k); // 同一键只判一次（旧实现两个分支各测一次）
			if (sensitive && typeof v === "string" && v) out[k] = maskSecretValue(v);
			else if (sensitive && v && typeof v === "object") out[k] = "••••••••";
			else out[k] = maskObject(v);
		}
		return out as unknown as T;
	}
	return value;
}

/** 自由文本兜底：环境变量赋值形态与常见密钥前缀掩码（浅正则，不追求穷尽——键名掩码是主防线）。 */
export function maskSecretsInText(text: string): string {
	return text
		.replace(/\b([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|API_KEY|PASSWORD|CREDENTIAL)[A-Z0-9_]*)\s*=\s*\S+/gi, (_m, name: string) => `${name}=••••••••`)
		.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "sk-••••••••")
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1••••••••");
}

/* ---------------- BRD-008 §4.3：语义脱敏与 scopeRef ---------------- */

/**
 * 语义脱敏模式表。字符串 replacement 走原生 replace（快路径）：实测改成回调逐命中计数
 * 反而更慢（rest 参数每次命中都分配数组），计数零消费者，故保留两次扫描的写法。
 */
const SEMANTIC_PATTERNS: Array<{ name: string; re: RegExp; replacement: string }> = [
	{ name: "api-key-sk", re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED:key]" },
	{ name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "Bearer [REDACTED]" },
	{ name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED:token]" },
	{ name: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED:aws]" },
	{ name: "url-password", re: /:\/\/[^/\s:]+:[^@\s/]+@/g, replacement: "://[REDACTED]@" },
	{ name: "query-secret", re: /([?&](?:token|key|secret|password|api_key|apikey|access_token)=)[^&\s]+/gi, replacement: "$1[REDACTED]" },
];

export interface RedactOptions {
	/** 调用方注册的秘密值（原值精确替换）。 */
	secrets?: string[];
}

export interface RedactResult {
	text: string;
	/** 替换次数（供测试断言）。 */
	replacements: number;
}

/**
 * 注：曾试过「单条组合正则预筛」（命中任一标记才跑 6 条模式），实测**更慢**——
 * 交替式正则在 13.8 万字符上是 559µs，比 6 条带字面量前缀的简单正则（345µs）还贵；
 * 小文本（~1KB）两者持平。V8 对字面量前缀已有快速预扫描，故保留现状。
 */

/** 脱敏文本：注册值优先，再套常见凭据形态。 */
export function redact(text: string, opts?: RedactOptions): RedactResult {
	let output = text;
	let replacements = 0;
	const register = (from: string, to: string): void => {
		if (!from) return;
		const parts = output.split(from);
		if (parts.length > 1) {
			replacements += parts.length - 1;
			output = parts.join(to);
		}
	};
	for (const secret of opts?.secrets ?? []) {
		register(secret, "[REDACTED:secret]");
	}
	for (const { re, replacement } of SEMANTIC_PATTERNS) {
		const matches = output.match(re);
		if (matches?.length) {
			replacements += matches.length;
			output = output.replace(re, replacement);
		}
	}
	return { text: output, replacements };
}

/** 便捷：只取脱敏后的文本。 */
export function redactText(text: string, opts?: RedactOptions): string {
	return redact(text, opts).text;
}

/**
 * scopeRef 记忆化：纯函数（同 stateDir + 同 parts ⇒ 同摘要），每次 ~7.7µs 的 HMAC 在工具结果
 * 存储/编码作用域上反复计算同一键；命中 ~0.15µs。键含 stateDir 前缀，跨状态目录不会串味。
 */
const SCOPE_REF_CACHE = new Map<string, string>();
const SCOPE_REF_CACHE_MAX = 256;

/** 授权范围引用摘要（scopeRef）：HMAC 别名（同 stateDir 私钥稳定；不同主体/Bot 必不同）。 */
export function scopeRefOf(stateDir: string, parts: Array<string | undefined>): string {
	const joined = parts.map((p) => p ?? "-").join("|");
	const cacheKey = `${stateDir}\u0000${joined}`;
	const hit = SCOPE_REF_CACHE.get(cacheKey);
	if (hit !== undefined) return hit;
	const { createHmac } = cryptoModule;
	const key = `minipibot-scope:${stateDir}`;
	const digest = createHmac("sha256", key).update(joined).digest("hex").slice(0, 32);
	if (SCOPE_REF_CACHE.size >= SCOPE_REF_CACHE_MAX) SCOPE_REF_CACHE.clear();
	SCOPE_REF_CACHE.set(cacheKey, digest);
	return digest;
}
