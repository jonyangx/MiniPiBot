import { createHmac as hmacOf } from "node:crypto";

/** crypto 引用（scopeRefOf 用，避免顶部与模式表 import 混乱）。 */
const cryptoModule = { createHmac: hmacOf };

/**
 * BRD-008 §4.3：统一脱敏（redact）。
 *
 * 审计、回执、业务日志与产物在交付前统一经过本层：
 * - 注册秘密值精确替换（合成凭据断言用）；
 * - 常见凭据形态语义擦除（API key、Bearer token、URL 密钥参数等）。
 * 命中次数供测试断言（原值在日志/审计/回执中命中数为 0）。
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

/** 授权范围引用摘要（scopeRef）：HMAC 别名（同 stateDir 私钥稳定；不同主体/Bot 必不同）。 */
export function scopeRefOf(stateDir: string, parts: Array<string | undefined>): string {
	const { createHmac } = cryptoModule;
	const key = `minipibot-scope:${stateDir}`;
	return createHmac("sha256", key).update(parts.map((p) => p ?? "-").join("|")).digest("hex").slice(0, 32);
}
