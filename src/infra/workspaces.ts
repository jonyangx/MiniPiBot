import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { sanitizeId, type AppConfig } from "../config/config.ts";
import { log } from "./logger.ts";
import { containsPathFs, isPosix } from "./platform.ts";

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
		const target = listed[alias];
		// 防御守卫：hasOwn 已保证键存在，此处不可达；错误形态与上方未配置路径一致。
		if (target === undefined) throw new Error("工作区未配置。请用 /work 查看可用别名。");
		const root = fs.realpathSync(target);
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
 *
 * 同异步链重入（2026-12 自锁修复）：锁持有状态经 AsyncLocalStorage 沿「同一异步执行链」传播——
 * router 整轮锁（prompt 内 resource.coding.workspace.run(run)）之下，pi_code_agent / /doc
 * / 外部引擎 / delegate 子任务再取同一 root 不再 wx（wx 必撞自己持有的文件 → EEXIST 自锁，
 * 锁文件 pid 恒为宿主自身即此症状）。重入彼此经 tail FIFO 串行（并行 delegate 子任务不在
 * 同一工作区交叠）；释放由 depth 归零的那一帧负责——正常嵌套是最外层，fire-and-forget
 * 重入（delegate startSlot 不被 await）是最后完成的重入帧，锁文件不会提前消失。
 * 并发独立链（另一 chatKey 的编码轮、另一进程）看不到持有状态，照旧 wx 抢锁 fail-fast——
 * 跨链/跨进程互斥不变量零回退。
 */
interface RootLockHandle {
	lockPath: string;
	/** 持有帧数：外层 1 + 每个在途重入帧 1；归零即删锁文件并关闭句柄。 */
	depth: number;
	/** 同链重入 FIFO：重入动作逐个串到 tail 上，不在同工作区交叠。 */
	tail: Promise<void>;
	/** 已关闭（锁文件已删）：迟到的陈旧上下文回调再取锁走 wx 正常竞争，不复活句柄。 */
	closed: boolean;
}

const rootLockScope = new AsyncLocalStorage<Map<string, RootLockHandle>>();

function closeRootLock(handle: RootLockHandle): void {
	handle.closed = true;
	try { fs.rmSync(handle.lockPath, { force: true }); }
	catch (error) { log.warn("[coding] workspace lock cleanup failed", error); }
}

/** 进程是否仍存活（POSIX kill(pid,0)；Windows 退化为文件存在判断，避免误清在途锁）。 */
function processAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	if (!isPosix()) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** 读取锁文件记录的持有者 PID；无法解析返回 undefined。 */
function readLockPid(lockPath: string): number | undefined {
	try {
		const raw = fs.readFileSync(lockPath, "utf8").trim();
		const pid = Number(raw);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

export async function withWorkspaceRootLock<T>(stateDir: string, root: string, action: (root: string) => Promise<T>): Promise<T> {
	const lockDir = path.join(stateDir, "coding-locks");
	fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
	const lockPath = path.join(lockDir, createHash("sha256").update(root).digest("hex"));
	const held = rootLockScope.getStore()?.get(lockPath);
	if (held && !held.closed) {
		// 同链重入：不再 wx，动作串到 tail 队尾（与在途重入互斥）。
		const queued = held.tail.then(() => action(root));
		held.tail = queued.then(() => undefined, () => undefined);
		held.depth += 1;
		try { return await queued; }
		finally {
			held.depth -= 1;
			if (held.depth === 0) closeRootLock(held);
		}
	}
	// 陈旧锁恢复：持有者进程已不存在（上次异常退出/强杀未清理）→ 清掉陈旧锁并重试一次，
	// 避免工作区被旧 PID 永久锁死（「处理消息时出错」循环）。仅当锁内 PID 明确不存活才清——
	// 本进程自持锁（前面已走重入分支）或他进程在途锁照旧 EEXIST fail-fast。
	let acquired = false;
	for (let attempt = 0; attempt < 2 && !acquired; attempt++) {
		try {
			fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
			acquired = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const owner = readLockPid(lockPath);
			if (owner === undefined || !processAlive(owner)) {
				log.warn("[coding] removing stale workspace lock", { lockPath, owner });
				try { fs.rmSync(lockPath, { force: true }); } catch { /* 竞争清锁失败：下一轮重试 */ }
				continue;
			}
			throw new Error("工作区已有任务运行，请稍后重试。");
		}
	}
	if (!acquired) throw new Error("工作区已有任务运行，请稍后重试。");
	const handle: RootLockHandle = { lockPath, depth: 1, tail: Promise.resolve(), closed: false };
	const store = rootLockScope.getStore();
	store?.set(lockPath, handle);
	try {
		return await rootLockScope.run(store ?? new Map([[lockPath, handle]]), () => action(root));
	}
	finally {
		handle.depth -= 1;
		if (handle.depth === 0) closeRootLock(handle);
	}
}

/** 自修专用工作区：固定 root（git worktree 目录），锁语义与 CodingWorkspace 一致。 */
export function worktreeWorkspace(root: string, stateDir: string): WorkspaceLike {
	return {
		root: () => root,
		run: <T>(action: (r: string) => Promise<T>) => withWorkspaceRootLock(stateDir, root, action),
	};
}

/**
 * 工作区根列表（容错空数组）：此前 src/chat/assembly.ts 与 assembly-privileged.ts 各存一份
 * 逐字相同的 try/catch 包装。放在 workspaces 模块，避免两 assembly 互 import 形成环。
 */
export function safeWorkspaceRoots(stateDir: string): string[] {
	try {
		return workspaceRoots(stateDir);
	} catch {
		return [];
	}
}
