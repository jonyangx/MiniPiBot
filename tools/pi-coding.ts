import { readableError } from "../src/infra/error-message.ts";
import { createHash } from "node:crypto";
import type { WaitOutcome } from "../src/chat/approval-cards.ts";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type PiSdk } from "../src/infra/sdk.ts";
import { containsPath, type WorkspaceLike } from "../src/infra/workspaces.ts";
import { safeOpenAsyncNoFollow } from "../src/infra/platform.ts";
import { resolveCodingBackend, resolveEffectiveCodingBackend, type ExecutionSnapshot } from "./coding-backend.ts";
import { runCodingCommand, type CommandTerminal } from "./coding-exec.ts";
import { applyPatchAllOrNothing, parseUnifiedDiff } from "./workspace-patch.ts";
import { WorkspaceStateManager, isSensitivePath } from "./workspace-state.ts";
import { codingJobs, type JobRegistry } from "./job-process.ts";
import { formatApprovalCommand } from "../src/chat/approval-cards.ts";
import { executeCodeScript } from "./execute-code.ts";
import { ManagedInvocation, type Effect, type InvocationReceipt, type InvocationScope } from "../src/agent/tool-invocation.ts";
import { scopeRefOf } from "../src/infra/redact.ts";
import type { ToolResultStore } from "../src/infra/tool-results.ts";
import { createProjectTools } from "./project-inspection.ts";
import type { CodingTaskBridge } from "../src/chat/coding-task-store.ts";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 统一 diff 上限（02 §4.1）。 */
const MAX_PATCH_BYTES = 256 * 1024;
const MAX_SCRIPT_BYTES = 64 * 1024;
type NativeTool = ReturnType<PiSdk["createCodingTools"]>[number];
/** 工具结果（SDK AgentToolResult 兼容形状：details 必填）。 */
type ToolResult = { content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean };

class CodingCommandRejected extends Error {
	readonly terminal: CommandTerminal;

	constructor(terminal: CommandTerminal, message: string) {
		super(message);
		this.terminal = terminal;
	}
}

function textResult(text: string, isError = false, details?: unknown): ToolResult {
	return { content: [{ type: "text" as const, text }], details: details ?? undefined, ...(isError ? { isError: true } : {}) };
}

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

function shaSync(data: Buffer | string): string {
	// 会话内版本比对摘要（读跟踪/检查点窗口判定；非安全边界）。
	return createHash("sha256").update(data).digest("hex");
}

const READ_TOOLS = new Set(["read", "ls", "find", "grep"]);

/** 编码子会话受管管道接线（D8：写族/读族包 invoke、bash 维持原链；OBSP-4 不双扣熔断）。 */
export interface PiCodingInvocation {
	invocation: ManagedInvocation;
	scope: InvocationScope;
	/** 授权产物回读（scopeRef 与 invocation scope 一致）。 */
	results?: ToolResultStore;
	onReceipt?: (receipt: InvocationReceipt) => void;
}

/** 编码 bash 门禁（admin 单聊 + 审批模式时由 assembly 注入；终端 operator 无——用户在场自己负责）。 */
export interface CodingBashGate {
	review?: (command: string) => Promise<{ verdict: "allow" | "deny" | "ask"; reason: string }>;
	requestApproval?: (command: string, why?: string, snapshot?: ExecutionSnapshot) => Promise<string | null>;
	/** BRD-014 R2：同步等待审批（子会话原地挂起；挂起上限超出返回 fallback 回退异步）。 */
	requestApprovalAndWait?: (command: string, why?: string, snapshot?: ExecutionSnapshot, signal?: AbortSignal) => Promise<WaitOutcome>;
	/** BRD-014 R4/R7：信封/规则自动放行（reviewer 之前；删除类/网络外发类由实现排除）。 */
	autoAllow?: (command: string, cwd: string) => { allowed: boolean; source: "envelope" | "rule" | "verify-config" } | undefined;
}

interface ExtendedDeps {
	config: import("../src/config/config.ts").AppConfig;
	timeoutMs: number;
	bashGate?: CodingBashGate;
	state: WorkspaceStateManager;
	registry: JobRegistry;
	backendFor: (root: string) => ReturnType<typeof resolveEffectiveCodingBackend>;
	authorize?: () => boolean;
	chatKey?: string;
	coding?: PiCodingInvocation;
	/** BRD-025 任务持久化桥（journal 进度记录 + 回退持久化依据；undefined = 无记录会话）。 */
	taskBridge?: CodingTaskBridge;
	/** 当前 workspace root（外层 execute 每次调用注入——per-call root 语义）。 */
	rootBox: { value: string };
	/** 受管调用包装。 */
	runManaged: (input: { toolName: string; effect: Effect; verb: string; args: Record<string, unknown>; target?: string; signal?: AbortSignal; actual: () => Promise<ToolResult> }) => Promise<ToolResult>;
}

/** B 增补自定义工具（patch/multi_patch/checkpoint_manage/checkpoint_rollback/process_manage/execute_code/tool_result_read）。 */
function assembleExtended(deps: ExtendedDeps): NativeTool[] {
	const { config, state, registry, coding } = deps;
	const resultScope = scopeRefOf(config.stateDir, [coding?.scope.botId, coding?.scope.subject, coding?.scope.entry, coding?.scope.chatKey, coding?.scope.taskId]);
	const inv = coding?.invocation;
	const scope = coding?.scope;
	const withRoot = async (actual: (root: string) => Promise<ToolResult>): Promise<ToolResult> => {
		if (!deps.rootBox.value) throw new Error("编码执行环境不可用。");
		return await actual(deps.rootBox.value);
	};
	const patch: NativeTool = {
		name: "patch",
		label: "Apply unified diff patch",
		description: "Apply a unified diff patch to a workspace file. All hunks must match exactly; any mismatch applies nothing and reports the first mismatch (hunk index + line). A checkpoint is captured before writing; externally modified files are refused (re-read first).",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Workspace-relative file path" },
				diff: { type: "string", description: "Unified diff for that single file (<=256KiB)" },
			},
			required: ["path", "diff"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { path?: unknown; diff?: unknown };
			const requested = typeof input.path === "string" ? input.path : "";
			const diff = typeof input.diff === "string" ? input.diff : "";
			return await deps.runManaged({
				toolName: "patch", effect: "write", verb: "patch",
				args: { path: requested, diffBytes: Buffer.byteLength(diff, "utf8") }, target: requested, signal,
				actual: () => withRoot(async (root) => {
					if (!requested || !diff.trim()) return textResult("参数无效：需要 path 与 diff。", true);
					if (Buffer.byteLength(diff, "utf8") > MAX_PATCH_BYTES) return textResult(`diff 超过 ${MAX_PATCH_BYTES} 字节上限。`, true);
					const destination = checkedPath(root, requested, false);
					const rel = path.relative(root, destination);
					if (isSensitivePath(requested, config.sensitivePatterns) || isSensitivePath(rel, config.sensitivePatterns)) {
						return textResult("sensitive_target：目标路径命中敏感清单，拒绝（0 执行）。", true);
					}
					const current = state.currentSha(root, rel);
					const gate = state.beforeManagedWrite(root, rel, current);
					if (!gate.ok) return textResult(`拒绝应用补丁：${gate.reason}`, true);
					const parsed = parseUnifiedDiff(diff);
					if ("error" in parsed) return textResult(`补丁解析失败：${parsed.error}`, true);
					let content: string;
					try {
						content = (await readFile(root, requested)).toString("utf8");
					} catch (err) {
						return textResult(`读取目标失败：${readableError(err)}`, true);
					}
					const applied = applyPatchAllOrNothing(content, parsed);
					if (!applied.ok) {
						const m = applied.firstMismatch;
						return textResult(`补丁未应用（零部分应用）：hunk ${m.hunkIndex + 1} 在目标第 ${m.line} 行失配。\n期望：${m.expected.slice(0, 200)}\n实际：${m.actual.slice(0, 200)}`, true);
					}
					const captured = state.capture(root, [rel]);
					if ("error" in captured) return textResult(`检查点创建失败，本次补丁已拒绝（不出现已写无快照）：${captured.error}`, true);
					// BRD-025 R1：写前进度登记（pending 持久化）→ 写 → 写后确认；持久化失败单写继续（快照已 fail-closed）。
					const postSha = shaSync(applied.content);
					const journal = deps.taskBridge?.journal;
					const stepIndex = journal?.beginStep({ kind: "write", description: `patch ${rel}`, checkpointId: state.enabled ? captured.checkpointId : undefined, files: [{ path: rel, preSha256: current, postSha256: postSha }] });
					await writeFile(root, requested, applied.content);
					state.recordWrite(root, rel, postSha, state.enabled ? captured.checkpointId : undefined);
					if (stepIndex !== undefined) {
						journal!.markFileWritten(stepIndex, rel, postSha);
						journal!.endStep(stepIndex);
					}
					return textResult(`补丁已应用（${applied.appliedHunks} 个 hunk）→ ${rel}${state.enabled ? `（检查点 ${captured.checkpointId}）` : "（检查点关闭：无回退能力）"}${stepIndex === undefined && journal ? "\n⚠️ 任务记录持久化失败：本次写入恢复能力受限。" : ""}`);
				}),
			});
		},
	};
	const rollback: NativeTool = {
		name: "checkpoint_rollback",
		label: "Roll back to checkpoint",
		description: "Roll back files managed-written in this session (or persisted in the coding task record) to a checkpoint version. Files modified externally after the checkpoint keep the user version and are listed. Defaults to the most recent checkpoint.",
		parameters: {
			type: "object",
			properties: {
				checkpointId: { type: "string", description: "Optional checkpoint id (default: latest)" },
			},
			required: [],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { checkpointId?: unknown };
			const checkpointId = typeof input.checkpointId === "string" ? input.checkpointId : undefined;
			return await deps.runManaged({
				toolName: "checkpoint_rollback", effect: "write", verb: "rollback",
				args: { checkpointId: checkpointId ?? null }, signal,
				actual: () => withRoot(async (root) => {
					if (!state.enabled) return textResult("检查点已关闭（checkpoints.enabled=false）：无法回退。", true);
					const persisted = deps.taskBridge;
					const outcome = await state.rollback(root, checkpointId, persisted ? {
						postSha: persisted.postShaOf,
						isManagedPath: persisted.isManagedPath,
						managedPaths: () => [...new Set((persisted.record()?.changes ?? []).map((change) => change.path))],
					} : undefined);
					const lines = [
						outcome.restored.length
							? `已恢复 ${outcome.restored.length} 个文件到检查点 ${outcome.checkpointId}：\n${outcome.restored.map((entry) => `- ${entry.path}`).join("\n")}`
							: `没有文件被恢复（检查点 ${outcome.checkpointId ?? "?"}）。`,
						...(outcome.keptUserVersion.length
							? [`保留用户版本（未恢复）：\n${outcome.keptUserVersion.map((entry) => `- ${entry.path}（${entry.reason}）`).join("\n")}`]
							: []),
						...(outcome.createdAfter.length
							? [`检查点之后新建（回退不删除）：\n${outcome.createdAfter.map((entry) => `- ${entry.path}（${entry.note}）`).join("\n")}`]
							: []),
					];
					return textResult(lines.join("\n\n"));
				}),
			});
		},
	};
	const checkpointManage: NativeTool = {
		name: "checkpoint_manage",
		label: "List / preview / roll back coding task checkpoints",
		description: "Manage coding-task checkpoints: list (with rollback availability), preview per-file rollback outcome (managed changes to restore, user versions kept, files created after the checkpoint), or roll back. Uses the persisted coding task record when session memory is unavailable.",
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "list | preview | rollback" },
				checkpointId: { type: "string", description: "Optional checkpoint id (default: latest)" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { op?: unknown; checkpointId?: unknown };
			const op = typeof input.op === "string" ? input.op : "";
			const checkpointId = typeof input.checkpointId === "string" ? input.checkpointId : undefined;
			const effect: Effect = op === "rollback" ? "write" : "read";
			return await deps.runManaged({
				toolName: "checkpoint_manage", effect, verb: op || "unknown",
				args: { op, ...(checkpointId ? { checkpointId } : {}) }, signal,
				actual: () => withRoot(async (root) => {
					if (!state.enabled) return textResult("检查点已关闭（checkpoints.enabled=false）：无回退能力，仅记录变更。", true);
					const persisted = deps.taskBridge;
					const view = persisted ? {
						postSha: persisted.postShaOf,
						isManagedPath: persisted.isManagedPath,
						managedPaths: () => [...new Set((persisted.record()?.changes ?? []).map((change) => change.path))],
					} : undefined;
					if (op === "list") {
						const listed = state.listCheckpoints(root);
						if (!listed.length) return textResult("当前工作区没有检查点。");
						const lines = listed.map((entry) => {
							const available = state.checkpointAvailable(root, entry.checkpointId);
							return `- 检查点 ${entry.checkpointId}（${new Date(entry.at).toLocaleString()}，${entry.files} 个文件预映像）${available ? "：可回退" : "：实体已过清理期——仅存变更记录，恢复受限"}`;
						});
						return textResult(lines.join("\n"));
					}
					if (op === "preview") {
						const preview = state.previewRollback(root, checkpointId, view);
						return textResult(formatRollbackOutcome(preview, true));
					}
					if (op === "rollback") {
						const outcome = await state.rollback(root, checkpointId, view);
						return textResult(formatRollbackOutcome(outcome, false));
					}
					return textResult("参数无效：op 需要 list | preview | rollback。", true);
				}),
			});
		},
	};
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
	const processManage: NativeTool = {
		name: "process_manage",
		label: "Manage background jobs",
		description: "Background jobs for long coding commands: submit (gated like coding bash; approval card when needed), list/poll/log/wait/write/stop/close. Jobs are bound to the creating subject; other subjects get a uniform safe reply with zero data.",
		parameters: {
			type: "object",
			properties: {
				op: { type: "string", description: "submit | list | poll | log | wait | write | stop | close" },
				jobId: { type: "string", description: "Required except submit/list" },
				command: { type: "string", description: "submit: command line" },
				cursor: { type: "string", description: "log: continuation cursor" },
				stdin: { type: "string", description: "write: input (<=8KiB)" },
				waitMs: { type: "number", description: "wait: <=60000" },
			},
			required: ["op"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { op?: unknown; jobId?: unknown; command?: unknown; cursor?: unknown; stdin?: unknown; waitMs?: unknown };
			const op = typeof input.op === "string" ? input.op : "";
			const jobId = typeof input.jobId === "string" ? input.jobId : "";
			const effScope = scope ?? { botId: "local", subject: "operator", entry: "terminal", chatKey: deps.chatKey ?? "terminal-coding" };
			const effect: Effect = op === "submit" || op === "stop" || op === "close" || op === "write" ? "write" : "read";
			return await deps.runManaged({
				toolName: "process_manage", effect, verb: op || "unknown",
				args: { op, ...(jobId ? { jobId } : {}), ...(op === "submit" ? { commandBytes: Buffer.byteLength(String(input.command ?? ""), "utf8") } : {}), ...(typeof input.cursor === "string" ? { cursor: input.cursor } : {}) },
				target: jobId || undefined, signal,
				actual: () => withRoot(async (root) => {
					const ownerScope = registry.ownerScopeOf(effScope, root);
					switch (op) {
						case "submit": {
							const command = typeof input.command === "string" ? input.command : "";
							if (!command.trim() || Buffer.byteLength(command) > 4096) return textResult("后台命令不能为空或超过 4096 字节。", true);
							const result = await registry.submit({
								command,
								scope: effScope,
								workspaceRoot: root,
								gate: deps.bashGate, authorize: deps.authorize, signal,
								backendName: () => deps.backendFor(root).name ?? "unavailable",
								invokeSubmit: inv
									? async ({ needsApproval, why, execute, planArgs }) => {
										const receipt = await inv.invoke(
											{ toolId: "minipibot/process_manage", verb: "submit", effectiveArgs: planArgs, target: String(planArgs.workspaceRoot ?? root), backend: deps.backendFor(root).name ?? "local", effect: "write" },
											effScope,
											{ needsApproval, why: `${why ?? "后台作业启动"}\n\n${formatApprovalCommand(command)}`, allowedScopes: ["once"], signal, execute },
										);
										return { callId: receipt.callId, status: receipt.status === "succeeded" ? "succeeded" : receipt.reasonCode ?? receipt.status, reasonCode: receipt.reasonCode, summary: receipt.summary };
									}
									: undefined,
							});
							if (!result.ok) return textResult(result.reason, true);
							return textResult(`作业 ${result.jobId} 已提交（${result.status}）。用 op=poll/log/wait/stop/close 管理。`);
						}
						case "list":
							return textResult(registry.list(ownerScope));
						case "poll": {
							if (!jobId) return textResult("参数无效：需要 jobId。", true);
							return textResult(registry.status(jobId, ownerScope));
						}
						case "log": {
							if (!jobId) return textResult("参数无效：需要 jobId。", true);
							const page = registry.log(jobId, ownerScope, typeof input.cursor === "string" ? input.cursor : undefined);
							if ("error" in page) return textResult(page.error, true);
							return textResult(page.text);
						}
						case "wait": {
							if (!jobId) return textResult("参数无效：需要 jobId。", true);
							return textResult(await registry.wait(jobId, ownerScope, typeof input.waitMs === "number" ? input.waitMs : 10_000));
						}
						case "write": {
							if (!jobId) return textResult("参数无效：需要 jobId。", true);
							const stdin = typeof input.stdin === "string" ? input.stdin : "";
							if (!stdin) return textResult("参数无效：write 需要 stdin（≤8KiB）。", true);
							return textResult(registry.write(jobId, ownerScope, stdin));
						}
						case "stop": {
							if (!jobId) return textResult("参数无效：需要 jobId。", true);
							return textResult(registry.stop(jobId, ownerScope));
						}
						case "close": {
							if (!jobId) return textResult("参数无效：需要 jobId。", true);
							const publish = (content: Buffer, ref: string): string | undefined => {
								const store = coding?.results;
								if (!store) return undefined;
								const stored = store.store({ callId: `${ref}-${Date.now()}`, scopeRef: resultScope, content });
								return stored.ok && stored.artifactId ? stored.artifactId : undefined;
							};
							return textResult(registry.close(jobId, ownerScope, publish));
						}
						default:
							return textResult("参数无效：op 需要 submit | list | poll | log | wait | write | stop | close。", true);
					}
				}),
			});
		},
	};
	const executeCode: NativeTool = {
		name: "execute_code",
		label: "Execute code script",
		description: "Run a data-processing bash script (<=64KiB) in the selected backend with the same gate chain, budgets and cancellation as coding bash. Returns a structured result (exit_code/status/backend header + output).",
		parameters: {
			type: "object",
			properties: {
				script: { type: "string", description: "bash script body (<=64KiB)" },
				language: { type: "string", description: "bash (only; B batch)" },
				timeoutMs: { type: "number", description: "optional per-run timeout (clamped)" },
			},
			required: ["script"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { script?: unknown; language?: unknown; timeoutMs?: unknown };
			const script = typeof input.script === "string" ? input.script : "";
			return await deps.runManaged({
				toolName: "execute_code", effect: "write", verb: "execute",
				args: { scriptBytes: Buffer.byteLength(script, "utf8"), ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}) },
				signal,
				actual: () => withRoot(async (root) => {
					if (!script.trim()) return textResult("参数无效：script 为空。", true);
					if (Buffer.byteLength(script, "utf8") > MAX_SCRIPT_BYTES) return textResult("脚本超过 64KiB 上限。", true);
					const output = await executeCodeScript(
						{ config, cwd: root, backend: deps.backendFor(root), bashGate: deps.bashGate, timeoutMs: Math.min(deps.timeoutMs, config.jobsTimeoutMs) },
						{ script, language: input.language === "bash" ? "bash" : undefined, timeoutMs: typeof input.timeoutMs === "number" ? input.timeoutMs : undefined },
						signal,
					);
					return textResult(output);
				}),
			});
		},
	};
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
	return [patch, multiPatch, checkpointManage, rollback, processManage, executeCode, toolResultRead];
}

/** 回退/预览统一文本（R4：受管恢复 / 保留用户版本 / 新建不删 三分类逐文件列出）。 */
export function formatRollbackOutcome(outcome: import("./workspace-state.ts").RollbackOutcome, preview: boolean): string {
	const verb = preview ? "将恢复" : "已恢复";
	const lines = [
		outcome.restored.length
			? `${verb} ${outcome.restored.length} 个文件到检查点 ${outcome.checkpointId}（受管变更）：\n${outcome.restored.map((entry) => `- ${entry.path}`).join("\n")}`
			: `没有文件${preview ? "将被" : "被"}恢复（检查点 ${outcome.checkpointId ?? "?"}）。`,
		...(outcome.keptUserVersion.length
			? [`保留用户版本（不恢复）：\n${outcome.keptUserVersion.map((entry) => `- ${entry.path}（${entry.reason}）`).join("\n")}`]
			: []),
		...(outcome.createdAfter.length
			? [`检查点之后新建（回退不删除）：\n${outcome.createdAfter.map((entry) => `- ${entry.path}（${entry.note}）`).join("\n")}`]
			: []),
	];
	return lines.join("\n\n");
}

/**
 * 组装编码子会话工具集：SDK 七工具 + B 增补（patch/checkpoint_rollback/process_manage/
 * execute_code/tool_result_read）。
 *
 * B 增量（02 §4.1）：
 * - 受管写入前置门：write/edit/patch 统一走 敏感检查 → 版本检查 → capture → 写（顺序固定，
 *   capture 失败拒绝写入——不出现「已写无快照」）；read 对敏感目标拒绝（0 执行 0 读取）。
 * - 受管管道接线（可选 coding.invocation）：写族/读族工具包 ManagedInvocation（write 免审全
 *   审计、read 记固定字段）；bash 保持 runCodingCommand 门禁链原路径（不双扣熔断——OBSP-4）。
 * - 无 invocation（缺省）时执行行为不变；检查点/版本检查由 config 驱动仍生效。
 */
export function createPiCodingTools(
	sdk: PiSdk,
	workspace: WorkspaceLike,
	config: import("../src/config/config.ts").AppConfig,
	timeoutMs: number,
	bashGate?: CodingBashGate,
	coding?: PiCodingInvocation,
	access?: { chatKey?: string; authorize?: () => boolean; taskBridge?: CodingTaskBridge },
): ToolDefinition[] {
	const state = new WorkspaceStateManager({ config });
	const registry = codingJobs(config);
	const chatKey = access?.chatKey ?? coding?.scope.chatKey;
	const backendFor = (root: string) => {
		const backend = resolveEffectiveCodingBackend(config, chatKey ? { chatKey, workspaceRoot: root } : undefined);
		if (!access?.authorize) return backend;
		return { ...backend, async run(command: string, opts: Parameters<typeof backend.run>[1]) {
			if (access.authorize?.() === false) throw new CodingCommandRejected("denied_no_channel", "当前会话已无编码权限。");
			return backend.run(command, opts);
		} };
	};
	/** 受管写入核心：敏感检查 → 版本检查 → capture → 写 → recordWrite（fail-closed 顺序）+ BRD-025 进度记录。 */
	const managedWrite = async (root: string, requested: string, content: string): Promise<void> => {
		const destination = checkedPath(root, requested, true);
		const rel = path.relative(root, destination);
		if (isSensitivePath(requested, config.sensitivePatterns) || isSensitivePath(rel, config.sensitivePatterns)) {
			throw new Error("sensitive_target：目标路径命中敏感清单（密钥/凭据），拒绝写入（0 执行）。");
		}
		const current = state.currentSha(root, rel);
		const gate = state.beforeManagedWrite(root, rel, current);
		if (!gate.ok) throw new Error(gate.reason);
		const captured = state.capture(root, [rel]);
		if ("error" in captured) throw new Error(`检查点创建失败，本次写入已拒绝（不出现已写无快照）：${captured.error}`);
		const postSha = shaSync(content);
		const journal = access?.taskBridge?.journal;
		const stepIndex = journal?.beginStep({ kind: "write", description: `write ${rel}`, checkpointId: state.enabled ? captured.checkpointId : undefined, files: [{ path: rel, preSha256: current, postSha256: postSha }] });
		await writeFile(root, requested, content);
		state.recordWrite(root, rel, postSha, state.enabled ? captured.checkpointId : undefined);
		if (stepIndex !== undefined) {
			journal!.markFileWritten(stepIndex, rel, postSha);
			journal!.endStep(stepIndex);
		}
	};
	const rootBox = { value: "" };
	const deps: ExtendedDeps = {
		config, timeoutMs, bashGate, state, registry, coding, rootBox, backendFor, authorize: access?.authorize, chatKey,
		taskBridge: access?.taskBridge,
		runManaged: async ({ toolName, effect, verb, args, target, signal, actual }) => {
			const inv = coding?.invocation;
			const scope = coding?.scope;
			if (!inv || !scope) {
				return textResult("rejected_no_invocation：受管调用上下文缺失（chatKey/subject/entry/taskId 未传入），拒绝执行（fail-closed，0 写入）。", true);
			}
			if (toolName === "process_manage" && verb === "submit") return await actual();
			let captured: ToolResult | undefined;
			const receipt = await inv.invoke(
				{ toolId: `minipibot/coding_${toolName}`, verb, effectiveArgs: args, target, backend: resolveCodingBackend(config).name ?? "local", effect },
				scope,
				{
					// D8：写族免审全审计（审批由 bash 门禁链/工具内边界承担）；read 记固定字段。
					needsApproval: false,
					signal,
					execute: async () => {
						try {
							captured = await actual();
							return captured.isError ? { text: "", error: captured.content[0]?.text || "编码工具执行失败" } : { text: "" };
						} catch (error) {
							if (error instanceof CodingCommandRejected) return { text: "", error: error.message, rejected: error.terminal };
							throw error;
						}
					},
				},
			);
			coding?.onReceipt?.(receipt);
			if (captured && receipt.auditStatus === "committed" && (receipt.status === "succeeded" || receipt.status === "failed")) {
				return { ...captured, details: { ...(typeof captured.details === "object" ? captured.details : {}), callId: receipt.callId } };
			}
			if (receipt.status === "succeeded") return textResult(receipt.summary || "完成。", false, { callId: receipt.callId });
			return textResult(`${receipt.reasonCode ?? receipt.status}：${receipt.summary}`, true, { callId: receipt.callId });
		},
	};
	const readRoots = [path.join(config.stateDir, "skills")];
	/** SDK 文件工具的操作层（版本检查/检查点/敏感检查在操作层生效——write/edit 共用）。 */
	function fileTools(root: string): NativeTool[] {
		const write = (name: string, content: string): Promise<void> => managedWrite(root, name, content);
		const access = (name: string) => fs.promises.access(checkedPath(root, name, false, readRoots), fs.constants.R_OK);
		const sensitiveRead = async (name: string): Promise<Buffer> => {
			const destination = checkedPath(root, name, false, readRoots);
			const rel = containsPath(root, destination) ? path.relative(root, destination) : destination;
			if (isSensitivePath(name, config.sensitivePatterns) || isSensitivePath(rel, config.sensitivePatterns)) {
				throw new Error("sensitive_target：目标路径命中敏感清单（密钥/凭据），拒绝读取（0 读取）。");
			}
			const content = await readFile(root, destination, readRoots);
			if (containsPath(root, destination)) state.trackRead(root, rel, shaSync(content));
			return content;
		};
		return [
			sdk.createReadTool(root, { operations: { readFile: sensitiveRead, access } }),
			sdk.createWriteTool(root, { operations: {
				writeFile: write, mkdir: async (name) => { await fs.promises.mkdir(checkedPath(root, name, true), { recursive: true }); },
			} }),
			sdk.createEditTool(root, { operations: { readFile: sensitiveRead, writeFile: write, access } }),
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

	function definitions(root: string): NativeTool[] {
		const tools = fileTools(root);
		// 2026-12 去沙箱（用户拍板）：编码 bash 不再 bwrap 隔离，改门禁链（同聊天信任模型）——
		// 敏感/硬拒文本扫描 → 信封/规则自动放行（BRD-014）→ auto-reviewer（allow 一次放行/deny 带理由/ask 转审批卡）；
		// 编码命令是 shell 串（管道/重定向合法），不适用白名单 bash 的元字符拒绝。
		tools.push(sdk.createBashTool(root, {
			exposeSessionEnvironment: false,
			operations: { async exec(command, _cwd, { signal, timeout, onData }) {
				const effectiveTimeout = timeout && timeout > 0 ? Math.min(timeout * 1000, timeoutMs) : timeoutMs;
				// BRD-014 R1：执行上下文快照（请求时记录；批准后 gate 按快照执行——工作区/后端/编码超时预算）。
				const backend = backendFor(root);
				const snapshot = {
					workspaceRoot: root, cwd: root,
					backend: backend.name ?? "local", backendTarget: backend.approvalTarget,
					backendTargetLabel: backend.approvalTargetLabel, timeoutMs: effectiveTimeout,
				};
				const result = await runCodingCommand(command, {
					cwd: root, signal, onData,
					timeoutMs: effectiveTimeout,
					sensitivePatterns: config.sensitivePatterns,
					hardDeny: config.shellHardDeny,
					review: bashGate?.review,
					requestApproval: bashGate?.requestApproval,
					requestApprovalAndWait: bashGate?.requestApprovalAndWait
						? (cmd, why, snap, sig) => bashGate!.requestApprovalAndWait!(cmd, why, snap ?? snapshot, sig)
						: undefined,
					autoAllow: bashGate?.autoAllow,
					snapshot,
					// R6：门禁链之后的执行段（local 直跑宿主 / wsl / ssh）；进程级单例。
					backend,
				});
				if (result.terminal?.startsWith("denied_") || result.terminal === "rejected_security") {
					const marker = result.reason?.includes("硬拒绝") ? "FORBIDDEN" : "DENIED";
					throw new CodingCommandRejected(result.terminal, `${marker}: ${result.reason ?? "编码命令被拒绝"}`);
				}
				return { exitCode: result.exitCode };
			} },
		}));
		// B 增补：patch/checkpoint_rollback/process_manage/execute_code/tool_result_read。
		// root 注入：extended 工具经 rootBox 读取 per-call workspace root。
		for (const tool of assembleExtended(deps)) {
			const original = tool.execute.bind(tool);
			tools.push({
				...tool,
				execute: async (id: string, input: unknown, signal?: AbortSignal, onUpdate?: unknown) => {
					rootBox.value = root;
					return await original(id, input as never, signal, onUpdate as never);
				},
			});
		}
		return tools;
	}

	const codingTools: ToolDefinition[] = definitions(process.cwd()).map(({ name, label, description, parameters }, index) => ({
		name, label, description: `${description} Paths are relative to the selected MiniPiBot workspace.`, parameters,
		promptGuidelines: name === "bash"
			? ["Bash 执行异常时，结合退出码与输出定位原因，确认已产生的副作用，修正命令或脚本后验证重跑结果。需要审批时等待用户确认。"]
			: name === "patch"
				? ["补丁全部 hunk 精确匹配才应用；失配会报告首个失配位置，请先 read 目标文件核对上下文再重试。"]
				: name === "process_manage"
					? ["长命令转后台作业（submit 需审批时先出卡）；输出用 op=log 分页读取；离开前用 close 归档输出。"]
					: undefined,
		executionMode: "sequential",
		async execute(id, input, signal, onUpdate) {
			const root = workspace.root();
			const tool = definitions(root)[index];
			if (!tool) throw new Error("编码执行环境不可用。");
			if (name === "bash") {
				return await deps.runManaged({
					toolName: name, effect: "write", verb: "execute", args: input as Record<string, unknown>, signal,
					actual: () => tool.execute(id, input, signal, onUpdate) as Promise<ToolResult>,
				});
			}
			if (EXTENDED_TOOL_NAMES.has(name)) return await tool.execute(id, input, signal, onUpdate);
			const params = input && typeof input === "object" ? input : {};
			const requested = "path" in params ? params.path : ".";
			if (typeof requested !== "string") throw new Error("工作区路径必须是文本。");
			// 受管包装（D8）：read/ls/find/grep effect=read；write/edit effect=write（免审全审计）。
			// 越界/敏感拒绝在 execute 内发生（有调用 ID 与审计终态；0 执行）。
			const effect: Effect = READ_TOOLS.has(name) ? "read" : "write";
			return await deps.runManaged({
				toolName: name, effect, verb: effect === "read" ? "read" : "write",
				args: {
					path: requested,
					...(name === "write" && typeof (params as { content?: unknown }).content === "string"
						? { bytes: Buffer.byteLength((params as { content: string }).content, "utf8") } : {}),
				},
				target: requested, signal,
				actual: async () => {
					const checked = checkedPath(root, requested, name === "write", name === "read" ? readRoots : []);
					return await tool.execute(id, { ...(params as Record<string, unknown>), path: checked }, signal, onUpdate) as ToolResult;
				},
			});
		},
	}));
	const projectTools: ToolDefinition[] = createProjectTools(() => workspace.root(), config.sensitivePatterns, access?.authorize)
		.map((tool) => ({
			...tool,
			execute: async (id, input, signal, onUpdate, ctx) =>
				await deps.runManaged({
					toolName: tool.name, effect: "read", verb: "inspect", args: {}, signal,
					actual: async () => await tool.execute(id, input, signal, onUpdate, ctx) as ToolResult,
				}),
		}));
	return [...codingTools, ...projectTools];
}

const EXTENDED_TOOL_NAMES = new Set(["patch", "multi_patch", "checkpoint_manage", "checkpoint_rollback", "process_manage", "execute_code", "tool_result_read"]);
