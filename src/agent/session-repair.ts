/**
 * 会话 JSONL transcript 持久化与自愈（自 src/agent/session.ts 切出，2026-12 >800 行重构）。
 * 职责：损坏 part 净化（sanitizeSessionTranscript）、聊天会话 JSONL 打开/轮转
 * （openChatSessionManager）、新会话落盘（persistNewChatSession）。
 * 依赖单向：session.ts → 本文件；本文件不回引 session.ts。
 */
import fs from "node:fs";
import path from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import { atomicReplace } from "../infra/platform.ts";
import { loadSdk } from "../infra/sdk.ts";

/**
 * 会话 JSONL 自愈（2026-12-21 实发缺陷）：content 数组中 {type:"text"} 缺 text 键的
 * 损坏 part（历史上工具结果 text:undefined 序列化丢键产生）会让 SDK 侧 token 估算器
 * 抛 undefined.length——该会话此后每一轮都在请求组装前崩掉（"本轮未得到有效回复"）。
 * SDK 恢复层只兜 content==null，不兜 part 缺字段；宿主在 continueRecent 前净化：
 * 缺 text 的 text part 补占位文本（原子替换）。只处理有损坏的文件，正常文件零开销。
 */
function sanitizeSessionTranscript(dir: string): void {
	try {
		const files = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort();
		for (const name of files) {
			const file = path.join(dir, name);
			let raw: string;
			try { raw = fs.readFileSync(file, "utf8"); } catch { continue; }
			if (!raw.includes('"type":"text"')) continue; // 快速路径：无 text part
			const lines = raw.split("\n");
			let mutated = false;
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i];
				if (!line || !line.includes('"type":"text"')) continue;
				let entry: Record<string, unknown>;
				try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
				const message = entry.message as Record<string, unknown> | undefined;
				const content = message?.content;
				if (!Array.isArray(content)) continue;
				let dirty = false;
				for (const part of content) {
					if (part && typeof part === "object" && (part as Record<string, unknown>).type === "text"
						&& typeof (part as Record<string, unknown>).text !== "string") {
						(part as Record<string, unknown>).text = "（内容缺失——历史损坏 part 已自愈）";
						dirty = true;
					}
				}
				if (dirty) {
					lines[i] = JSON.stringify(entry);
					mutated = true;
				}
			}
			if (mutated) {
				const tmp = `${file}.heal.tmp`;
				fs.writeFileSync(tmp, lines.join("\n"), "utf8");
				fs.renameSync(tmp, file);
				log.warn(`[session] 损坏 toolResult part 已自愈：${file}`);
			}
		}
	} catch (err) {
		log.warn("[session] transcript 自愈扫描失败（不阻塞会话恢复）:", (err as Error).message);
	}
}

/**
 * 每个会话一个私有目录的持久 JSONL（多轮对话跨 TTL/重启存续）。
 * 超过 sessionMaxBytes 轮转为 chat.old（仅保留一份），有界磁盘占用。
 * onRotate：BRD-017 R3 轮转血缘回调（宿主会话索引记 lineage）——仅在发生轮转时调用。
 */
export async function openChatSessionManager(
	config: AppConfig,
	chatKey: string,
	fresh = false,
	onRotate?: (chatKey: string) => void,
): Promise<SessionManager> {
	const { SessionManager } = await loadSdk(config.stateDir);
	const dir = path.join(config.stateDir, "sessions", sanitizeId(chatKey));
	fs.mkdirSync(dir, { recursive: true });
	if (fresh) return SessionManager.create(config.stateDir, dir);
	sanitizeSessionTranscript(dir);
	// SDK 使用时间戳/UUID 文件名，必须检查实际 getSessionFile()。
	const manager = SessionManager.continueRecent(config.stateDir, dir);
	const file = manager.getSessionFile();
	if (file && fs.existsSync(file) && fs.statSync(file).size > config.sessionMaxBytes) {
		// BRD-013 R4：轮转走平台原子替换单点（POSIX 单次 rename 覆盖旧档不变；win32 EPERM/EBUSY 有界重试）。
		atomicReplace(file, path.join(dir, "chat.old"));
		try { onRotate?.(chatKey); }
		catch (err) { log.warn("[session] rotate callback failed:", err); }
		log.info("[session] oversized transcript rotated");
		return SessionManager.create(config.stateDir, dir);
	}
	return manager;
}

export function persistNewChatSession(manager: SessionManager): void {
	const file = manager.getSessionFile();
	const header = manager.getHeader();
	if (!file || !header) throw new Error("Missing persistent session file or header");
	const tmp = `${file}.tmp`;
	try {
		// Pi normally waits for the first message. Save the empty session so TTL and restart resume it.
		const entries = [header, ...manager.getEntries()];
		fs.writeFileSync(tmp, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, { flag: "wx", mode: 0o600 });
		atomicReplace(tmp, file); // BRD-013 R4：平台原子替换单点（POSIX 单次 rename 逐字节不变）
		try { manager.setSessionFile(file); }
		catch (error) {
			fs.rmSync(file, { force: true });
			throw error;
		}
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}
