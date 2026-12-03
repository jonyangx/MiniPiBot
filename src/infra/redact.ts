/**
 * BRD-016 R8：输出脱敏单一来源——凭据/token 掩码，`--json` 与文本展示统一经此。
 * 键名判定（secret/apiKey/token/password/credential/appSecret）→ 值掩码（保尾 2 字符）；
 * 自由文本经 diagnostics.redactText 同口径正则兜底（sk-…、Bearer …等）。
 */

const SENSITIVE_KEY_RE = /(secret|apikey|api_key|token|password|passwd|credential|privatekey)/i;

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
			if (SENSITIVE_KEY_RE.test(k) && typeof v === "string" && v) out[k] = maskSecretValue(v);
			else if (SENSITIVE_KEY_RE.test(k) && v && typeof v === "object") out[k] = "••••••••";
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
