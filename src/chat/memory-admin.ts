import fs from "node:fs";
import path from "node:path";
import type { MemoryResult, MemoryStore, MemoryTarget } from "@amaster.ai/pi-memory";
import { sanitizeId } from "../config/config.ts";
import { backupFileRotating } from "../infra/backup.ts";
import { log } from "../infra/logger.ts";
import { loadPiMemory } from "../infra/sdk.ts";

export type { MemoryTarget } from "@amaster.ai/pi-memory";
export interface MemoryEntryView { target: MemoryTarget; text: string }
export interface MemoryAdminResult { ok: boolean; message?: string; matches?: MemoryEntryView[] }
export interface MemoryListResult extends MemoryAdminResult { entries?: MemoryEntryView[] }
export interface MemoryStatus { summary: string; memoryEntries: number; userEntries: number }

const TARGETS = ["memory", "user"] as const;
const FILE_NAMES = { memory: "MEMORY.md", user: "USER.md" } as const;
const UNAVAILABLE = "长期记忆暂不可用。你仍可继续对话。";
const SENSITIVE = /\b(?:api[ _-]?key|client[ _-]?secret|secret|token|password|passwd|pwd|credential|authorization|cookie)\s*[:=]|(?:密码|密钥|令牌)\s*[:：=]|\b(?:bearer|basic)\s+[\w+/=-]+|BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk-[\w-]{8,}|AKIA[A-Z0-9]{16}|gh[pousr]_[\w-]{16,}|github_pat_[\w-]+|xox[baprs]-[\w-]{10,})\b/iu;

export class MemoryAdmin {
	private readonly store: MemoryStore;
	private readonly scopeDir: string;

	constructor(store: MemoryStore, scopeDir: string) {
		this.store = store;
		this.scopeDir = scopeDir;
	}

	static containsSecret(text: string): boolean { return SENSITIVE.test(text.normalize("NFKC")); }

	status(): MemoryStatus {
		const counts = TARGETS.map((target) => this.store.getEntries(target).length);
		// 不变量：TARGETS 恒为 [memory, user] 两目标 ⇒ counts 恰两元素；缺位为不可达防御分支（按 0 条计）。
		return { summary: `长期记忆（MEMORY）：${counts[0]} 条 / ${this.store.memoryCharLimit} 字符上限\n用户画像（USER）：${counts[1]} 条 / ${this.store.userCharLimit} 字符上限`, memoryEntries: counts[0] ?? 0, userEntries: counts[1] ?? 0 };
	}

	async statusSafe(): Promise<string> {
		const result = await this.list();
		return result.ok ? this.status().summary : UNAVAILABLE;
	}

	async list(): Promise<MemoryListResult> {
		try {
			const entries: MemoryEntryView[] = [];
			for (const target of TARGETS) {
				const result = await this.store.read(target);
				entries.push(...result.entries.map((text) => ({ target, text })));
			}
			return { ok: true, entries };
		} catch { return { ok: false, message: UNAVAILABLE }; }
	}

	async add(target: MemoryTarget, content: string): Promise<MemoryAdminResult> {
		const text = content.trim();
		const invalid = this.validate(target, text);
		if (invalid) return invalid;
		try {
			const result = await this.store.add(target, text);
			if (result.success) await this.refreshSnapshot();
			return memoryResult(result, "已保存长期记忆。");
		} catch { return { ok: false, message: UNAVAILABLE }; }
	}

	async replace(oldText: string, content: string, target?: MemoryTarget): Promise<MemoryAdminResult> {
		return this.change(oldText, content.trim(), target);
	}

	async forget(oldText: string, target?: MemoryTarget): Promise<MemoryAdminResult> {
		return this.change(oldText, undefined, target);
	}

	private async change(oldText: string, content?: string, target?: MemoryTarget): Promise<MemoryAdminResult> {
		const needle = oldText.trim();
		if (!needle) return { ok: false, message: "请指定要更正或删除的条目。" };
		const listed = await this.list();
		if (!listed.ok) return listed;
		const matches = listed.entries?.filter((entry) => (!target || entry.target === target) && entry.text.includes(needle)) ?? [];
		if (matches.length > 1) return { ok: false, matches, message: "匹配多条记忆。请使用唯一片段，或指定「画像」或「记忆」。" };
		const match = matches[0];
		if (!match) return { ok: false, message: "没有找到匹配条目。请用 /memory list 查看。" };
		const invalid = content === undefined ? undefined : this.validate(match.target, content);
		if (invalid) return invalid;
		try {
			this.backup(match.target);
			const outcome = content === undefined
				? await this.store.remove(match.target, match.text)
				: await this.store.replace(match.target, match.text, content);
			if (outcome.success) await this.refreshSnapshot();
			return content === undefined
				? memoryResult(outcome, "已删除长期记忆。原对话历史仍保留。")
				: memoryResult(outcome, "已更正长期记忆。");
		} catch { return { ok: false, message: UNAVAILABLE }; }
	}

	async clear(): Promise<MemoryAdminResult> {
		try {
			for (const name of fs.readdirSync(this.scopeDir)) {
				if (/^(?:MEMORY|USER)\.md(?:\.bak\.[A-Za-z0-9.-]+)?$/.test(name)) fs.rmSync(path.join(this.scopeDir, name), { force: true });
			}
			await this.store.loadFromDisk();
			return { ok: true, message: "已清除长期记忆及托管备份。原对话历史仍保留。" };
		} catch { return { ok: false, message: "长期记忆清除未全部完成。请查看状态后重试。" }; }
	}

	private validate(target: MemoryTarget, text: string): MemoryAdminResult | undefined {
		const max = target === "memory" ? this.store.memoryCharLimit : this.store.userCharLimit;
		if (!text) return { ok: false, message: "内容为空。" };
		if (MemoryAdmin.containsSecret(text)) return { ok: false, message: "内容疑似包含凭据，未保存。" };
		if (text.length > max) return { ok: false, message: `内容太长，请精简到 ${max} 字符以内。` };
		if (/[\r\n]|§/u.test(text)) return { ok: false, message: "请把要保存的事实整理成单行。" };
	}

	private backup(target: MemoryTarget): void {
		try { backupFileRotating(path.join(this.scopeDir, FILE_NAMES[target])); }
		catch { /* 额外备份失败时仍由提供方负责原子写入。 */ }
	}

	/** 写后刷新系统提示快照（R3「下一轮生效」）：与 memory_* 工具包装层同一语义。 */
	private async refreshSnapshot(): Promise<void> {
		try { await this.store.loadFromDisk(); }
		catch (error) { log.warn("[memory-admin] snapshot refresh failed:", error); }
	}
}

function memoryResult(result: MemoryResult, message: string): MemoryAdminResult {
	if (result.success) return { ok: true, message };
	if ("driftBackup" in result) return { ok: false, message: "记忆文件格式发生漂移。提供方已保留备份，请联系运营者检查。" };
	if (result.matches?.length) return { ok: false, message: "记忆有多个匹配项，请指定唯一片段。" };
	return { ok: false, message: `记忆操作未通过容量或内容检查${result.usage ? `（${result.usage}）` : ""}。` };
}

export async function createMemoryAdmin(stateDir: string, chatKey: string): Promise<MemoryAdmin> {
	const { MemoryStore } = await loadPiMemory(stateDir);
	const dir = memoryScopeDir(stateDir, chatKey);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const store = new MemoryStore({ dir });
	await store.loadFromDisk();
	return new MemoryAdmin(store, dir);
}

export function memoryScopeDir(stateDir: string, chatKey: string): string {
	return path.join(stateDir, "memories", sanitizeId(chatKey));
}
