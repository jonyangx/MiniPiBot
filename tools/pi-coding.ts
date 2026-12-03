import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type PiSdk } from "../src/infra/sdk.ts";
import { containsPath, type WorkspaceLike } from "../src/infra/workspaces.ts";
import { safeOpenAsyncNoFollow } from "../src/infra/platform.ts";
import { resolveCodingBackend } from "./coding-backend.ts";
import { createSandboxCodingBackend, resolveCodingSandbox, type CodingExecutionBackendLike } from "./coding-sandbox.ts";
import { runCodingCommand } from "./coding-exec.ts";

/**
 * 编码执行后端选路（BRD-003 R6 + BRD-004 R2）：
 * docker 后端自带隔离边界（容器即围栏），不套 bwrap；local 后端在沙箱可用时收进
 * bwrap 挂载视图（门禁链照旧在前），否则维持宿主直跑。
 */
function resolveEffectiveBackend(config: import("../src/config/config.ts").AppConfig): CodingExecutionBackendLike {
	const resolved = resolveCodingBackend(config);
	if (resolved.name !== "local") return resolved;
	const sandbox = resolveCodingSandbox(config);
	return sandbox.active ? createSandboxCodingBackend(sandbox.authority, { net: sandbox.net }) : resolved;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
type NativeTool = ReturnType<PiSdk["createCodingTools"]>[number];

function checkedPath(root: string, name: string, allowMissing = false, readRoots: string[] = []): string {
	if (name.includes("\0") || name.startsWith("~")) throw new Error("请使用工作区内的路径。");
	const destination = path.resolve(root, name);
	// readRoots：额外语义根（只读放行 <stateDir>/skills 技能正文——loadSkills 子会话
	// 按绝对路径 read SKILL.md）；写路径绝不传 readRoots，工作区边界不变。
	const base = [root, ...readRoots].find((candidate) => containsPath(candidate, destination));
	if (!base) throw new Error("路径不在当前工作区内。");
	let current = base;
	for (const part of path.relative(base, destination).split(path.sep).filter(Boolean)) {
		current = path.join(current, part);
		const stats = fs.lstatSync(current, { throwIfNoEntry: false });
		if (!stats && allowMissing) break;
		if (!stats || (!stats.isDirectory() && (!stats.isFile() || stats.nlink !== 1))) {
			throw new Error("工作区路径必须指向普通文件或目录，且不能经过链接。");
		}
	}
	return destination;
}

async function readFile(root: string, name: string, readRoots: string[] = []): Promise<Buffer> {
	// BRD-013 R4：nofollow 打开收口平台单点（POSIX O_NOFOLLOW 不变；win32 lstat+realpath 拒链接/大小写变体）。
	const file = await safeOpenAsyncNoFollow(checkedPath(root, name, false, readRoots), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw new Error("只能读取工作区内最多 2 MiB 的普通文件。");
		return await file.readFile();
	} finally { await file.close(); }
}

async function writeFile(root: string, name: string, content: string): Promise<void> {
	if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error("写入内容超过 2 MiB。");
	const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NONBLOCK;
	const file = await safeOpenAsyncNoFollow(checkedPath(root, name, true), flags, 0o600);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1) throw new Error("只能写入工作区内没有硬链接的普通文件。");
		await file.writeFile(content);
		await file.truncate(Buffer.byteLength(content));
	} finally { await file.close(); }
}

function fileTools(sdk: PiSdk, root: string, readRoots: string[]): NativeTool[] {
	const read = (name: string) => readFile(root, name, readRoots);
	const write = (name: string, content: string) => writeFile(root, name, content);
	const access = (name: string) => fs.promises.access(checkedPath(root, name, false, readRoots), fs.constants.R_OK);
	return [
		sdk.createReadTool(root, { operations: { readFile: read, access } }),
		sdk.createWriteTool(root, { operations: {
			writeFile: write, mkdir: async (name) => { await fs.promises.mkdir(checkedPath(root, name, true), { recursive: true }); },
		} }),
		sdk.createEditTool(root, { operations: { readFile: read, writeFile: write, access } }),
		sdk.createLsTool(root),
		sdk.createFindTool(root, { operations: { exists: (name) => fs.existsSync(checkedPath(root, name)),
			glob: async (pattern, cwd, { ignore, limit }) => {
				if (path.isAbsolute(pattern) || pattern.includes("..")) throw new Error("查找模式必须在工作区内。");
				const matches: string[] = [];
				for await (const match of fs.promises.glob(pattern, { cwd: checkedPath(root, cwd), exclude: ignore })) {
					matches.push(match);
					if (matches.length >= limit) break;
				}
				return matches;
			},
		} }),
		sdk.createGrepTool(root, { operations: { isDirectory: async (name) => (await fs.promises.stat(checkedPath(root, name))).isDirectory() } }),
	];
}

/** 编码 bash 门禁（admin 单聊 + 审批模式时由 assembly 注入；终端 operator 无——用户在场自己负责）。 */
export interface CodingBashGate {
	review?: (command: string) => Promise<{ verdict: "allow" | "deny" | "ask"; reason: string }>;
	requestApproval?: (command: string, why?: string) => Promise<string | null>;
	/** BRD-014 R2：同步等待审批（子会话原地挂起；挂起上限超出返回 fallback 回退异步）。 */
	requestApprovalAndWait?: (command: string, why?: string, snapshot?: import("./coding-backend.ts").ExecutionSnapshot, signal?: AbortSignal) => Promise<
		{ status: "approved"; output: string } | { status: "denied" } | { status: "expired" } | { status: "aborted" } | { status: "fallback"; receipt: string | null }>;
	/** BRD-014 R4/R7：信封/规则自动放行（reviewer 之前；删除类/网络外发类由实现排除）。 */
	autoAllow?: (command: string, cwd: string) => { allowed: boolean; source: "envelope" | "rule" } | undefined;
}

function definitions(sdk: PiSdk, root: string, config: import("../src/config/config.ts").AppConfig, timeoutMs: number, bashGate?: CodingBashGate): NativeTool[] {
	// 技能目录只读放行（与 coding-agent 的 loadSkills: true 配套：SDK 技能段指示模型
	// 用 read 按绝对路径读 SKILL.md；write/edit/ls/find/grep/bash 仍限工作区）。
	const readRoots = [path.join(config.stateDir, "skills")];
	const tools = fileTools(sdk, root, readRoots);
	// 2026-12 去沙箱（用户拍板）：编码 bash 不再 bwrap 隔离，改门禁链（同聊天信任模型）——
	// 敏感/硬拒文本扫描 → 信封/规则自动放行（BRD-014）→ auto-reviewer（allow 一次放行/deny 带理由/ask 转审批卡）；
	// 编码命令是 shell 串（管道/重定向合法），不适用白名单 bash 的元字符拒绝。
	tools.push(sdk.createBashTool(root, {
		exposeSessionEnvironment: false,
		operations: { async exec(command, _cwd, { signal, timeout, onData }) {
			const effectiveTimeout = timeout && timeout > 0 ? Math.min(timeout * 1000, timeoutMs) : timeoutMs;
			// BRD-014 R1：执行上下文快照（请求时记录；批准后 gate 按快照执行——工作区/后端/编码超时预算）。
			const snapshot = {
				workspaceRoot: root, cwd: root,
				backend: config.codingBackend, timeoutMs: effectiveTimeout,
			};
			const result = await runCodingCommand(command, {
				cwd: root, signal, onData,
				timeoutMs: effectiveTimeout,
				sensitivePatterns: config.sensitivePatterns,
				hardDeny: config.shellHardDeny,
				review: bashGate?.review,
				requestApproval: bashGate?.requestApproval
					? (cmd, why) => bashGate!.requestApproval!(cmd, why)
					: undefined,
				requestApprovalAndWait: bashGate?.requestApprovalAndWait
					? (cmd, why, snap, sig) => bashGate!.requestApprovalAndWait!(cmd, why, snap ?? snapshot, sig)
					: undefined,
				autoAllow: bashGate?.autoAllow,
				snapshot,
				// R6：门禁链之后的执行段（local 直跑宿主 / docker 工作区持久容器 / wsl）；进程级单例。
				backend: resolveEffectiveBackend(config),
			});
			return { exitCode: result.exitCode };
		} },
	}));
	return tools;
}

export function createPiCodingTools(sdk: PiSdk, workspace: WorkspaceLike, config: import("../src/config/config.ts").AppConfig, timeoutMs: number, bashGate?: CodingBashGate): ToolDefinition[] {
	return definitions(sdk, process.cwd(), config, timeoutMs, bashGate).map(({ name, label, description, parameters }, index) => ({
		name, label, description: `${description} Paths are relative to the selected MiniPiBot workspace.`, parameters,
		promptGuidelines: name === "bash" ? ["Bash 执行异常时，结合退出码与输出定位原因，确认已产生的副作用，修正命令或脚本后验证重跑结果。需要审批时等待用户确认。"] : undefined,
		executionMode: "sequential",
		async execute(id, input, signal, onUpdate) {
			const root = workspace.root();
			const tool = definitions(sdk, root, config, timeoutMs, bashGate)[index];
			if (!tool) throw new Error("编码执行环境不可用。");
			if (name === "bash") return tool.execute(id, input, signal, onUpdate);
			const params = input && typeof input === "object" ? input : {};
			const requested = "path" in params ? params.path : ".";
			if (typeof requested !== "string") throw new Error("工作区路径必须是文本。");
			// 仅 read 放行 skills 目录（只读）；其余工具维持工作区边界。
			const checked = checkedPath(root, requested, name === "write", name === "read" ? [path.join(config.stateDir, "skills")] : []);
			return tool.execute(id, { ...params, path: checked }, signal, onUpdate);
		},
	}));
}
