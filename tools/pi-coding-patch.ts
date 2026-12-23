/**
 * 编码工具·patch 族切片：multi_patch 多文件变更集（BRD-025 R5：全目标预校验 + 顺序写 + journal）
 * 与 tool_result_read 受管结果分页读取，及其共享的工作区文件原语
 * （checkedPath/readFile/writeFile/shaSync/textResult）与受管管道接线类型（PiCodingInvocation）。
 * 自 tools/pi-coding.ts 切出（2026-12 >800 行重构）；依赖单向：pi-coding.ts → 本文件。
 */
import { readableError } from "../src/infra/error-message.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type PiSdk } from "../src/infra/sdk.ts";
import { containsPath } from "../src/infra/workspaces.ts";
import { safeOpenAsyncNoFollow } from "../src/infra/platform.ts";
import { applyPatchAllOrNothing, parseUnifiedDiff } from "./workspace-patch.ts";
import { WorkspaceStateManager, isSensitivePath } from "./workspace-state.ts";
import { ManagedInvocation, type Effect, type InvocationReceipt, type InvocationScope } from "../src/agent/tool-invocation.ts";
import type { ToolResultStore } from "../src/infra/tool-results.ts";
import type { CodingTaskBridge } from "../src/chat/coding-task-store.ts";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 统一 diff 上限（02 §4.1）。 */
export const MAX_PATCH_BYTES = 256 * 1024;
export type NativeTool = ReturnType<PiSdk["createCodingTools"]>[number];
/** 工具结果（SDK AgentToolResult 兼容形状：details 必填）。 */
export type ToolResult = { content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean };

export function textResult(text: string, isError = false, details?: unknown): ToolResult {
	return { content: [{ type: "text" as const, text }], details: details ?? undefined, ...(isError ? { isError: true } : {}) };
}

export function checkedPath(root: string, name: string, allowMissing = false, readRoots: string[] = []): string {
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

export async function readFile(root: string, name: string, readRoots: string[] = []): Promise<Buffer> {
	// BRD-013 R4：nofollow 打开收口平台单点（POSIX O_NOFOLLOW 不变；win32 lstat+realpath 拒链接/大小写变体）。
	const file = await safeOpenAsyncNoFollow(checkedPath(root, name, false, readRoots), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw new Error("只能读取工作区内最多 2 MiB 的普通文件。");
		return await file.readFile();
	} finally { await file.close(); }
}

export async function writeFile(root: string, name: string, content: string): Promise<void> {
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

export function shaSync(data: Buffer | string): string {
	// 会话内版本比对摘要（读跟踪/检查点窗口判定；非安全边界）。
	return createHash("sha256").update(data).digest("hex");
}

/** 编码子会话受管管道接线（D8：写族/读族包 invoke、bash 维持原链；OBSP-4 不双扣熔断）。 */
export interface PiCodingInvocation {
	invocation: ManagedInvocation;
	scope: InvocationScope;
	/** 授权产物回读（scopeRef 与 invocation scope 一致）。 */
	results?: ToolResultStore;
	onReceipt?: (receipt: InvocationReceipt) => void;
}

/** multi_patch 所需依赖（pi-coding.ts ExtendedDeps 的结构子集，由 assembleExtended 传入）。 */
interface MultiPatchDeps {
	config: import("../src/config/config.ts").AppConfig;
	state: WorkspaceStateManager;
	/** BRD-025 任务持久化桥（journal 进度记录 + 回退持久化依据；undefined = 无记录会话）。 */
	taskBridge?: CodingTaskBridge;
	/** 受管调用包装。 */
	runManaged: (input: { toolName: string; effect: Effect; verb: string; args: Record<string, unknown>; target?: string; signal?: AbortSignal; actual: () => Promise<ToolResult> }) => Promise<ToolResult>;
}

/** multi_patch 多文件变更集（BRD-025 R5）。withRoot：assembleExtended 闭包（per-call workspace root 注入）。 */
export function createMultiPatchTool(deps: MultiPatchDeps, withRoot: (actual: (root: string) => Promise<ToolResult>) => Promise<ToolResult>): NativeTool {
	const { config, state } = deps;
	const multiPatch: NativeTool = {
		name: "multi_patch",
		label: "Apply multi-file changeset (all-or-nothing)",
		description: "Apply unified diffs to multiple workspace files as one all-or-nothing changeset. Pre-validates EVERY target (path, sensitive check, patch parse, base version) before writing anything; a single mismatch or invalid target applies nothing. Per-file recovery state is journaled to the coding task record, so an interrupted changeset can be resolved file-by-file on resume. Prefer this over several single-file patches when a change spans files.",
		parameters: {
			type: "object",
			properties: {
				description: { type: "string", description: "Short label of the changeset (<=200 chars)" },
				changes: {
					type: "array",
					maxItems: 20,
					items: {
						type: "object",
						properties: {
							path: { type: "string", description: "Workspace-relative file path" },
							diff: { type: "string", description: "Unified diff for that file (<=256KiB)" },
						},
						required: ["path", "diff"],
						additionalProperties: false,
					},
				},
			},
			required: ["changes"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { description?: unknown; changes?: unknown };
			const rawChanges = Array.isArray(input.changes) ? input.changes : [];
			const description = typeof input.description === "string" && input.description.trim() ? input.description.trim() : "多文件变更集";
			return await deps.runManaged({
				toolName: "multi_patch", effect: "write", verb: "changeset",
				args: { description: description.slice(0, 200), count: rawChanges.length }, signal,
				actual: () => withRoot(async (root) => {
					if (!rawChanges.length) return textResult("参数无效：changes 不能为空。", true);
					if (rawChanges.length > 20) return textResult("变更集最多 20 个文件。", true);
					type Prepared = { requested: string; rel: string; content: string; preSha: string | null; postSha: string };
					const prepared: Prepared[] = [];
					const seen = new Set<string>();
					let totalBytes = 0;
					// R5：全部目标先校验（路径/敏感/解析/基准版本），任一失败零写入。
					for (const raw of rawChanges) {
						const item = (raw ?? {}) as { path?: unknown; diff?: unknown };
						const requested = typeof item.path === "string" ? item.path : "";
						const diff = typeof item.diff === "string" ? item.diff : "";
						if (!requested || !diff.trim()) return textResult("参数无效：每个变更需要 path 与 diff。", true);
						totalBytes += Buffer.byteLength(diff, "utf8");
						if (totalBytes > 2 * MAX_PATCH_BYTES) return textResult("变更集 diff 总量超过 512KiB 上限。", true);
						const rel = path.relative(root, checkedPath(root, requested, false));
						if (seen.has(rel)) return textResult(`变更集包含重复目标：${rel}（同一文件只允许一个 diff）。`, true);
						seen.add(rel);
						if (isSensitivePath(requested, config.sensitivePatterns) || isSensitivePath(rel, config.sensitivePatterns)) {
							return textResult(`sensitive_target：${rel} 命中敏感清单，整个变更集拒绝（0 执行）。`, true);
						}
						const parsed = parseUnifiedDiff(diff);
						if ("error" in parsed) return textResult(`${rel} 补丁解析失败：${parsed.error}（整个变更集未应用）。`, true);
						const currentSha = state.currentSha(root, rel);
						const gate = state.beforeManagedWrite(root, rel, currentSha);
						if (!gate.ok) return textResult(`${rel}：${gate.reason}（整个变更集未应用；先重新 read 该文件再重试。）`, true);
						let content: string;
						try {
							content = (await readFile(root, requested)).toString("utf8");
						} catch (err) {
							return textResult(`${rel} 读取目标失败：${readableError(err)}（整个变更集未应用）。`, true);
						}
						const applied = applyPatchAllOrNothing(content, parsed);
						if (!applied.ok) {
							const m = applied.firstMismatch;
							return textResult(`${rel} 补丁未应用（零部分应用）：hunk ${m.hunkIndex + 1} 在目标第 ${m.line} 行失配（整个变更集未应用）。`, true);
						}
						prepared.push({ requested, rel, content: applied.content, preSha: currentSha, postSha: shaSync(applied.content) });
					}
					const captured = state.capture(root, prepared.map((entry) => entry.rel));
					if ("error" in captured) return textResult(`检查点创建失败，整个变更集已拒绝（不出现部分写入无快照）：${captured.error}`, true);
					const journal = deps.taskBridge?.journal;
					// R5：恢复状态先持久化（pending），写中/写后逐文件确认；持久化不可用 = fail-closed 拒绝变更集。
					if (!journal) return textResult("任务记录不可用：多文件变更集需要持久化恢复依据，已拒绝。请改用单文件 write/patch。", true);
					const stepIndex = journal.beginStep({
						kind: "changeset", description,
						checkpointId: state.enabled ? captured.checkpointId : undefined,
						files: prepared.map((entry) => ({ path: entry.rel, preSha256: entry.preSha, postSha256: entry.postSha })),
					});
					if (stepIndex === undefined) return textResult("任务记录持久化失败：多文件变更集已拒绝（恢复无法保证）；可用单文件 write/patch 继续。", true);
					const written: string[] = [];
					const failed: Array<{ path: string; error: string }> = [];
					for (const entry of prepared) {
						try {
							await writeFile(root, entry.requested, entry.content);
							state.recordWrite(root, entry.rel, entry.postSha, state.enabled ? captured.checkpointId : undefined);
							journal.markFileWritten(stepIndex, entry.rel, entry.postSha);
							written.push(entry.rel);
						} catch (err) {
							// 中断/失败文件保持 pending：恢复面按 sha 三态判定（已写推断/未写/冲突）。
							failed.push({ path: entry.rel, error: readableError(err) });
							break;
						}
					}
					journal.endStep(stepIndex, `变更集 ${description}：已写 ${written.length}/${prepared.length}`);
					const lines = [`变更集「${description}」：已写 ${written.length}/${prepared.length}${state.enabled ? `（检查点 ${captured.checkpointId}）` : "（检查点关闭）"}`];
					if (written.length) lines.push(`已写：\n${written.map((rel) => `- ${rel}`).join("\n")}`);
					if (failed.length) {
						lines.push(`失败（未写，整个变更集在此中断）：\n${failed.map((entry) => `- ${entry.path}：${entry.error}`).join("\n")}`);
						lines.push("恢复：/code status 查看任务恢复面；pending 文件按内容 sha 三态判定（已写推断/未写/冲突）。");
					}
					return textResult(lines.join("\n\n"), failed.length > 0);
				}),
			});
		},
	};
	return multiPatch;
}

/** tool_result_read 受管结果分页读取（只读原主体可见；reading never re-executes）。 */
export function createToolResultReadTool(coding: PiCodingInvocation | undefined, resultScope: string): NativeTool {
	const toolResultRead: NativeTool = {
		name: "tool_result_read",
		label: "Read stored tool result",
		description: "Read pages of an authorized stored tool result (8KiB pages, signed cursors). Only the original subject/bot/entry can read; reading never re-executes.",
		parameters: {
			type: "object",
			properties: {
				artifactId: { type: "string" },
				cursor: { type: "string" },
			},
			required: ["artifactId"],
			additionalProperties: false,
		},
		async execute(_id, rawInput) {
			const input = (rawInput ?? {}) as { artifactId?: unknown; cursor?: unknown };
			const store = coding?.results;
			if (!store) return textResult("产物存储未接线（当前会话无受管管道）。", true);
			const artifactId = typeof input.artifactId === "string" ? input.artifactId : "";
			if (!artifactId) return textResult("参数无效：需要 artifactId。", true);
			const page = store.readPage(artifactId, { scopeRef: resultScope, cursor: typeof input.cursor === "string" ? input.cursor : null });
			if (!page.ok) {
				const reason = page.reason === "unauthorized" ? "该产物不属于当前主体（越权读取返回零数据）" : page.reason === "expired" ? "产物已过期" : page.reason === "not_found" ? "产物不存在或已清理" : page.reason === "invalid_cursor" ? "引用或游标无效" : "读取失败";
				return textResult(`读取失败：${reason}`, true);
			}
			const next = page.nextCursor ? `\n…（下一页 cursor=${page.nextCursor}）` : "\n（已到末页）";
			return textResult(`${page.page}${next}`);
		},
	};
	return toolResultRead;
}
