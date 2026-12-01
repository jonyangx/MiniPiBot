import { createDecipheriv } from "node:crypto";

export const WECOM_ATTACHMENT_MAX_PADDING = 32;

/** Stream the same AES-CBC format as @wecom/aibot-node-sdk decryptFile. */
export function createWeComAttachmentDecipher(aesKey: string) {
	const key = Buffer.from(aesKey, "base64");
	if (key.length !== 32) throw new Error("附件解密密钥无效。");
	const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
	decipher.setAutoPadding(false);
	let tail = Buffer.alloc(0);

	return {
		update(chunk: Uint8Array): Buffer {
			const plain = decipher.update(chunk);
			if (!plain.length) return plain;
			const output = Buffer.concat([tail, plain]);
			const tailStart = Math.max(0, output.length - WECOM_ATTACHMENT_MAX_PADDING);
			// Copy the short tail so it cannot keep an entire transport chunk alive.
			tail = Buffer.from(output.subarray(tailStart));
			return output.subarray(0, tailStart);
		},
		finish(): Buffer {
			let final: Buffer;
			try {
				final = decipher.final();
			} catch (cause) {
				throw new Error("附件解密失败。", { cause });
			}
			const last = Buffer.concat([tail, final]);
			const padding = last[last.length - 1];
			if (!padding || padding > WECOM_ATTACHMENT_MAX_PADDING || padding > last.length
				|| !last.subarray(-padding).every((byte) => byte === padding)) {
				throw new Error("附件解密填充无效。");
			}
			return last.subarray(0, -padding);
		},
	};
}
