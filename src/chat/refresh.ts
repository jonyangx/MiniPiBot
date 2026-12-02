/**
 * 全局记忆文件（SOUL.md + corrections/*.md）与 skills 目录的定时变更检测（serve 60s sweeper 调用）。
 * 变更 → 宿主 retire 全部空闲会话（下一条消息重建，extraPrompt 重新读盘拿到新 SOUL/纠错规则/技能段）。
 * per-scope 的 MEMORY/USER.md 变更走 ChatResource.pollExternalMemory（memory scope 自检）。
 */
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";

/** 全局记忆文件清单（SOUL 单文件 + corrections 目录下全部 .md）。 */
function globalMemoryFiles(config: AppConfig): string[] {
	const files = [path.join(config.stateDir, "SOUL.md")];
	try {
		const dir = path.join(config.stateDir, "corrections");
		for (const entry of fs.readdirSync(dir)) {
			if (entry.endsWith(".md")) files.push(path.join(dir, entry));
		}
	} catch { /* 目录不存在：仅 SOUL */ }
	return files;
}

/**
 * 当前快照（file → mtimeMs+size）；文件不存在记 "-"。
 * BRD-006 R3：快照含 skills 目录树（只 stat SKILL.md，不读正文）——
 * `/skill install`、`/skill adopt`、手工放文件后 60s 内空闲会话自动重建（装完即用，免 /new）。
 */
export function snapshotFiles(config: AppConfig): Map<string, string> {
	const stamp = new Map<string, string>();
	for (const file of [...globalMemoryFiles(config), ...skillFiles(config)]) {
		try {
			const stat = fs.statSync(file);
			stamp.set(file, `${stat.mtimeMs}:${stat.size}`);
		} catch {
			stamp.set(file, "-");
		}
	}
	return stamp;
}

/** skills 目录下的 SKILL.md 清单（每个 skill 一个；只 stat 不读正文，SD 友好）。 */
function skillFiles(config: AppConfig): string[] {
	const files: string[] = [];
	try {
		const dir = path.join(config.stateDir, "skills");
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (entry.isDirectory()) files.push(path.join(dir, entry.name, "SKILL.md"));
		}
	} catch { /* 目录不存在：无技能 */ }
	return files;
}

/** 变更检测（有状态）：首次调用建立基线返回 false；后续与基线比对，变更时更新基线并返回 true。 */
export function createGlobalMemoryWatch(config: AppConfig): () => boolean {
	let baseline: Map<string, string> | null = null;
	return () => {
		const now = snapshotFiles(config);
		if (baseline === null) {
			baseline = now;
			return false;
		}
		let changed = false;
		if (now.size !== baseline.size) changed = true;
		for (const [file, sig] of now) {
			if (baseline.get(file) !== sig) { changed = true; break; }
		}
		if (changed) baseline = now;
		return changed;
	};
}
