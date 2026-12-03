import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { log } from "./logger.ts";
import { containsPathFs } from "./platform.ts";

/** BRD-013 R4：包含判断升格为大小写感知的单点（platform.containsPathFs）。
 * 语义保持「包含即含相等」（原实现 relative === "" → true）——workspace===home 拒绝、
 * 自修项目注册表 HOME/stateDir 互斥、挂载重叠过滤都依赖相等被算作包含。 */
export function containsPath(root: string, file: string): boolean {
	return containsPathFs(root, file, { inclusive: true });
}

/** 全部已配置工作区 root（realpath 解析后；BRD-004 沙箱挂载嵌套校验用）。 */
export function workspaceRoots(stateDir: string): string[] {
	const roots: string[] = [];
	for (const location of Object.values(aliases(stateDir))) {
		try { roots.push(fs.realpathSync(location)); } catch { /* 消失的工作区不参与校验 */ }
	}
	return roots;
}

function aliases(stateDir: string): Record<string, string> {
	const file = path.join(stateDir, "workspaces.json");
	let data: unknown;
	try { data = JSON.parse(fs.readFileSync(file, "utf8")); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	const entries = data && typeof data === "object" && "workspaces" in data ? data.workspaces : undefined;
	if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("workspaces.json 须包含 workspaces 对象");
	for (const [alias, location] of Object.entries(entries)) {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(alias) || alias === "scratch" || typeof location !== "string" || !path.isAbsolute(location)) {
			throw new Error("工作区别名必须唯一，路径必须为绝对路径，scratch 为保留别名");
		}
	}
	return entries as Record<string, string>;
}

export class CodingWorkspace {
	private readonly config: AppConfig;
	private readonly key: string;
	private selected?: { alias: string; root: string };

	constructor(config: AppConfig, key: string) {
		this.config = config;
		this.key = key;
	}

	select(alias: string): string {
		if (alias === "scratch") {
			this.selected = undefined;
			return "已切换到 scratch 工作区。";
		}
		const listed = aliases(this.config.stateDir);
		if (!Object.hasOwn(listed, alias)) throw new Error("工作区未配置。请用 /work 查看可用别名。");
		const root = fs.realpathSync(listed[alias]);
		const state = fs.realpathSync(this.config.stateDir);
		const home = fs.realpathSync(os.homedir());
		if (!fs.statSync(root).isDirectory() || containsPath(root, home) || containsPath(root, state) || containsPath(state, root)) {
			throw new Error("请选择独立项目目录，工作区不能覆盖主目录或 MiniPiBot 状态目录。");
		}
		for (const [other, location] of Object.entries(listed)) {
			if (other === alias || !fs.existsSync(location)) continue;
			const otherRoot = fs.realpathSync(location);
			if (otherRoot !== root && (containsPath(otherRoot, root) || containsPath(root, otherRoot))) {
				throw new Error("已配置的项目工作区不能互相嵌套。");
			}
		}
		this.selected = { alias, root };
		return `已切换到工作区 ${alias}。`;
	}

	status(): string {
		return `当前工作区 ${this.selected?.alias ?? "scratch"}\n可用工作区 ${["scratch", ...Object.keys(aliases(this.config.stateDir))].join("、")}`;
	}

	root(): string {
		if (this.selected) {
			if (fs.realpathSync(this.selected.root) !== this.selected.root) throw new Error("工作区路径已变化，请重新选择。");
			return this.selected.root;
		}
		const state = fs.realpathSync(this.config.stateDir);
		const scratch = path.join(state, "tmp", "coding", sanitizeId(this.key));
		for (const relative of ["tmp", "tmp/coding", path.relative(state, scratch)]) {
			const dir = path.join(state, relative);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			if (fs.realpathSync(dir) !== dir) throw new Error("临时工作区不允许使用符号链接。");
		}
		return scratch;
	}

	async run<T>(action: (root: string) => Promise<T>): Promise<T> {
		return withWorkspaceRootLock(this.config.stateDir, this.root(), action);
	}
}

/** 结构化工作区接口（BRD-012：自修 worktree 适配 CodingWorkspace 的最小形态）。 */
export interface WorkspaceLike {
	root(): string;
	run<T>(action: (root: string) => Promise<T>): Promise<T>;
}

/**
 * per-root 跨进程互斥锁（CodingWorkspace.run 的单点实现）：
 * <stateDir>/coding-locks/<sha256(root)> wx 文件锁；EEXIST → 「工作区已有任务运行」。
 * 自修 worktree 工作区复用同一把锁，防聊天编码与修复并发进同一棵树。
 */
export async function withWorkspaceRootLock<T>(stateDir: string, root: string, action: (root: string) => Promise<T>): Promise<T> {
	const lockDir = path.join(stateDir, "coding-locks");
	fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
	const lock = path.join(lockDir, createHash("sha256").update(root).digest("hex"));
	try { fs.writeFileSync(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 }); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("工作区已有任务运行，请稍后重试。");
		throw error;
	}
	try { return await action(root); }
	finally {
		try { fs.rmSync(lock, { force: true }); }
		catch (error) { log.warn("[coding] workspace lock cleanup failed", error); }
	}
}

/** 自修专用工作区：固定 root（git worktree 目录），锁语义与 CodingWorkspace 一致。 */
export function worktreeWorkspace(root: string, stateDir: string): WorkspaceLike {
	return {
		root: () => root,
		run: <T>(action: (r: string) => Promise<T>) => withWorkspaceRootLock(stateDir, root, action),
	};
}
