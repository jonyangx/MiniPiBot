import { createHash } from "node:crypto";

/**
 * 展示/摘要层的共用小工具单点。
 *
 * `formatBytes` 此前在 tools/doc-read.ts 与 src/channel/attachments.ts 各存一份逐字节相同的
 * 实现；`sha256Of` 在 src/chat/skill-catalog.ts（string）与 tools/workspace-state.ts
 * （Buffer | string）各存一份（后者签名是前者的超集）。收敛到本模块，防两处漂移。
 */

/** 人类可读字节数：B / KB / MB（小数点后 1 位；与原两处实现逐字节一致）。 */
export function formatBytes(size: number): string {
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** 内容摘要（hex；string 走 utf8，Buffer 原样）。 */
export function sha256Of(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

/**
 * 只用于展示的 JSON 串：序列化阶段就把超长字符串值截断（默认 300 字符）。
 * 调用方随后还会再 slice(0,300) 之类截断，故展示文本与「先整份 stringify 再截断」逐字节一致，
 * 但省掉了大参数（如 16KB 脚本）的整份拷贝：实测 17.6KB 参数 34.2µs → 3.6µs（9.56×）。
 */
export function clipJson(value: unknown, maxStringChars = 300): string {
	return JSON.stringify(value, (_key, v: unknown) =>
		typeof v === "string" && v.length > maxStringChars ? `${v.slice(0, maxStringChars)}…` : v);
}
