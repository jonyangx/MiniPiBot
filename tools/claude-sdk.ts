/**
 * Claude Agent SDK 单点包装（BRD-022，D3/D4）。
 *
 * 两个 claude 接入点（`claude_code` 工具、`/code claude` 引擎）共享一份 SDK 语义：
 * - 懒加载（BRD-015 MCP SDK 先例）：模块级单例缓存动态 import；未使用 claude 接入点的
 *   进程零加载零内存开销；二进制部署经私有运行时目录解析（deploy/pi-runtime.json 装载，
 *   与 pi SDK 同生命周期），源码/测试态走常规 node_modules 解析。
 * - settingSources 显式钉死（R3）：绝不依赖 SDK 默认值（跨版本漂移——现行文档 all sources、
 *   旧版不加载任何文件系统设置）。
 * - 一次性 query() 形态（D1）：迭代到 SDKResultMessage，超时/外部中止经 AbortController 贯通。
 * - canUseTool 门禁缝（R4）：MINIPIBOT_CLAUDE_GATE=1 时子 claude 的 Bash 过宿主门禁链
 *   （敏感/硬拒先行不可放行 → 只读/白名单放行 → reviewer → 其余 fail-closed 拒）。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { log } from "../src/infra/logger.ts";
import { CLAUDE_AGENT_SDK_PACKAGE } from "../src/infra/sdk.ts";
import { classifyCommand, matchesReadOnly, matchesHardDeny, matchesSensitive } from "./bash.ts";
import { classifyScript } from "./script-shell.ts";
import { assessRisk, MAX_APPROVAL_COMMAND_CHARS, parseCommandSegments, requiresIndividualApproval, isReadonlyScript } from "./risk.ts";

export type ClaudeSdkModule = typeof import("@anthropic-ai/claude-agent-sdk");
export type ClaudeCanUseTool = import("@anthropic-ai/claude-agent-sdk").CanUseTool;
export type ClaudeSdkOptions = import("@anthropic-ai/claude-agent-sdk").Options;

/** D3：settingSources 显式矩阵——两接入点一致（与 CLI 现状对齐：user+project+local 全加载面）。 */
export const CLAUDE_SETTING_SOURCES: ("user" | "project" | "local")[] = ["user", "project", "local"];
/** 最大 agent 轮数默认值：30 对多步编码任务过紧（频繁 `error_max_turns: Reached maximum number of turns (30)`）。 */
export const CLAUDE_DEFAULT_MAX_TURNS = 200;

// ---- BRD-034：ask_user 交互缝（in-process SDK MCP 工具）----

/** ask_user 对模型生效的工具名（mcp__<server>__<tool>；server=minipibot）。 */
export const CLAUDE_ASK_USER_TOOL = "mcp__minipibot__ask_user";
/** in-process MCP server 名（顶层 Options.mcpServers 键）。 */
export const CLAUDE_ASK_SERVER_NAME = "minipibot";

/** 引擎侧问题入参（MCP 工具 schema 已在服务端校验；此处为结构契约）。 */
export interface ClaudeAskInput {
	question: string;
	choices?: string[];
	context?: string;
}

/** 问题结算结果（BRD-034 R1/R5：answered / unconfirmed / aborted / fallback 四态）。 */
export type ClaudeAskOutcome =
	| { status: "answered"; choice?: number; label?: string; isFreeText: boolean; text: string }
	| { status: "unconfirmed"; reason: "timeout" | "cancelled" }
	| { status: "aborted" }
	| { status: "fallback"; reason: "slots" | "limit" };

/** 引擎交互 sink（宿主 ClarifyService 注入；外部编码引擎经此提问并同步等待）。 */
export interface ClaudeInteractionSink {
	ask(input: ClaudeAskInput): Promise<ClaudeAskOutcome>;
}

/** 引擎超时暂停句柄（同步等待期间挂起 runClaudeSdkTask 自身超时定时器——D6）。 */
export interface TimeoutPauseHandle {
	suspend(): void;
	resume(): void;
}

/** 引擎流式事件（BRD-035）：子 claude 的 assistant 文本 / 工具调用名，宿主转发给用户通道。 */
export type ClaudeStreamEvent =
	| { kind: "assistant"; text: string }
	| { kind: "tool"; name: string };

/** 读取 MINIPIBOT_CLAUDE_MAX_TURNS（正整数；非法/未设回落默认值）——供未注入 config 的调用点兜底。 */
export function claudeMaxTurnsFromEnv(): number {
	const raw = process.env.MINIPIBOT_CLAUDE_MAX_TURNS?.trim();
	if (!raw) return CLAUDE_DEFAULT_MAX_TURNS;
	const value = Number(raw);
	return Number.isInteger(value) && value > 0 ? value : CLAUDE_DEFAULT_MAX_TURNS;
}

// ---- 懒加载（R5）----

let sdkPromise: Promise<ClaudeSdkModule> | null = null;
let fakeQuery: ClaudeQueryImpl | null = null;

/** 测试观测点：SDK 是否已被加载（未使用 claude 接入点的进程必须保持 false）。 */
export function claudeAgentSdkLoaded(): boolean {
	return sdkPromise !== null || fakeQuery !== null;
}

/** 测试缝：注入假 query 实现（跳过真 SDK 装载）；传 null 恢复。 */
export function setClaudeQueryImplForTests(impl: ClaudeQueryImpl | null): void {
	fakeQuery = impl;
}

export interface ClaudeQueryImpl {
	(params: { prompt: string; options?: unknown }): AsyncIterable<unknown>;
}

function loadClaudeSdkInternal(stateDir: string | undefined): Promise<ClaudeSdkModule> {
	// 二进制部署：私有运行时目录优先（realpath 包含校验与 runtimePackageDir 同语义）。
	if (stateDir) {
		try {
			const release = fs.realpathSync(path.join(stateDir, "runtime", "current"));
			const entry = fs.realpathSync(path.join(release, "node_modules", CLAUDE_AGENT_SDK_PACKAGE, "sdk.mjs"));
			if (entry.startsWith(`${release}${path.sep}`)) {
				return import(pathToFileURL(entry).href) as Promise<ClaudeSdkModule>;
			}
		} catch {
			/* 私有运行时未装该包 → 常规解析（源码部署/测试态） */
		}
	}
	return import(CLAUDE_AGENT_SDK_PACKAGE) as Promise<ClaudeSdkModule>;
}

function loadClaudeSdk(stateDir?: string): Promise<ClaudeSdkModule> {
	if (!sdkPromise) {
		sdkPromise = loadClaudeSdkInternal(stateDir).catch((err) => {
			sdkPromise = null;
			throw err;
		});
	}
	return sdkPromise;
}

// ---- Options 构建（纯函数，单测矩阵）----

export interface ClaudeSdkOptionsInput {
	cwd: string;
	permissionMode?: "plan" | "default" | "acceptEdits";
	maxTurns?: number;
	allowedTools?: string[];
	canUseTool?: ClaudeCanUseTool;
	env?: Record<string, string | undefined>;
	pathToClaudeCodeExecutable?: string;
	/** 追加到默认 claude code system prompt 之后（BRD-053 swarm agent-session 能力边界声明）。 */
	appendSystemPrompt?: string;
	/** BRD-034：交互 sink 在场 → allowedTools 追加 ask_user 免提示（纯交互无副作用，D7）。 */
	interact?: unknown;
}

export function buildClaudeSdkOptions(input: ClaudeSdkOptionsInput): ClaudeSdkOptions {
	const options: ClaudeSdkOptions = {
		cwd: input.cwd,
		permissionMode: input.permissionMode ?? "acceptEdits",
		maxTurns: input.maxTurns ?? CLAUDE_DEFAULT_MAX_TURNS,
		// R3：显式传，绝不依赖 SDK 默认值。
		settingSources: [...CLAUDE_SETTING_SOURCES],
	};
	const allowed = input.allowedTools?.length ? [...input.allowedTools] : [];
	if (input.interact && !allowed.includes(CLAUDE_ASK_USER_TOOL)) allowed.push(CLAUDE_ASK_USER_TOOL);
	if (allowed.length) options.allowedTools = allowed;
	if (input.canUseTool) options.canUseTool = input.canUseTool;
	if (input.env) options.env = { ...input.env };
	if (input.pathToClaudeCodeExecutable) options.pathToClaudeCodeExecutable = input.pathToClaudeCodeExecutable;
	if (input.appendSystemPrompt) {
		// 追加到默认 claude code preset system prompt 之后（SDK 无独立 appendSystemPrompt 顶层键）。
		options.systemPrompt = { type: "preset", preset: "claude_code", append: input.appendSystemPrompt };
	}
	return options;
}

// ---- 结果提取（纯函数，兼容真 SDK 消息与测试 fake）----

export interface ClaudeSdkTaskResult {
	/** success 子类型的最终文本；error 子类型为空串。 */
	result: string;
	isError: boolean;
	subtype: string;
	permissionDenials: unknown[];
	/** 本次 query 累计成本估算（本地估算，非账单）；缺省 undefined。 */
	totalCostUsd: number | undefined;
	numTurns: number;
	errors: string[];
	/** 面向用户/日志的错误摘要（success+is_error 取 result 文本；error 子类型取 errors 拼接）。 */
	errorMessage: string;
}

export function summarizeClaudeResultMessage(msg: unknown): ClaudeSdkTaskResult {
	const m = (msg ?? {}) as {
		type?: unknown; subtype?: unknown; result?: unknown; is_error?: unknown;
		permission_denials?: unknown; total_cost_usd?: unknown; num_turns?: unknown; errors?: unknown;
	};
	const denials = Array.isArray(m.permission_denials) ? m.permission_denials as unknown[] : [];
	const errors = Array.isArray(m.errors) ? m.errors.filter((e): e is string => typeof e === "string") : [];
	const cost = typeof m.total_cost_usd === "number" ? m.total_cost_usd : undefined;
	const turns = typeof m.num_turns === "number" ? m.num_turns : 0;
	if (m.type === "result" && m.subtype === "success") {
		const result = typeof m.result === "string" ? m.result : "";
		const isError = m.is_error === true;
		return {
			result, isError, subtype: "success", permissionDenials: denials,
			totalCostUsd: cost, numTurns: turns, errors,
			errorMessage: isError ? (result.trim() || errors.join("; ")).slice(0, 500) : "",
		};
	}
	const subtype = typeof m.subtype === "string" ? m.subtype : "unknown";
	return {
		result: "", isError: true, subtype, permissionDenials: denials,
		totalCostUsd: cost, numTurns: turns, errors,
		errorMessage: (errors.join("; ") || `结果子类型 ${subtype}`).slice(0, 500),
	};
}

// ---- 一次性任务执行（D1/D7）----

export interface ClaudeSdkTaskParams {
	/** 私有运行时解析基座（二进制部署）；源码部署可不传。 */
	stateDir?: string;
	cwd: string;
	prompt: string;
	permissionMode?: "plan" | "default" | "acceptEdits";
	maxTurns?: number;
	allowedTools?: string[];
	canUseTool?: ClaudeCanUseTool;
	/** 整体替换语义（SDK Options.env）——调用方负责完整环境（含 PATH）。 */
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
	signal?: AbortSignal;
	pathToClaudeCodeExecutable?: string;
	/** BRD-053：追加到默认 claude code preset system prompt 之后（swarm agent-session 能力边界声明）。 */
	appendSystemPrompt?: string;
	label?: string;
	/** BRD-034：交互 sink 在场 → 注入 in-process ask_user MCP server（顶层 mcpServers，D1）。 */
	interact?: ClaudeInteractionSink;
	/** BRD-034 D6：查询启动前回传引擎超时暂停句柄（同步等待期间挂起计时）。 */
	timeoutPauseSink?: (handle: TimeoutPauseHandle) => void;
	/** BRD-035：流式事件转发（assistant 文本 / 工具调用名）——宿主推给用户通道（WeCom 流式气泡）。 */
	onEvent?: (event: ClaudeStreamEvent) => void;
}

export async function runClaudeSdkTask(params: ClaudeSdkTaskParams): Promise<ClaudeSdkTaskResult> {
	const label = params.label ?? "claude-sdk";
	const timeoutMs = params.timeoutMs ?? 120_000;
	const controller = new AbortController();
	// BRD-034 D6：可挂起超时计时（deadline 簿记 + suspend/resume 重设定时器；
	// 挂起下限 1s 防 0 计时立即触发）。
	let remaining = timeoutMs;
	let deadlineAt = Date.now() + timeoutMs;
	let timerClosed = false;
	const fireTimeout = () => controller.abort(new Error(`超时（上限 ${timeoutMs}ms）`));
	let timer: ReturnType<typeof setTimeout> = setTimeout(fireTimeout, timeoutMs);
	const timeoutPause: TimeoutPauseHandle = {
		suspend: () => {
			if (timerClosed || controller.signal.aborted) return;
			clearTimeout(timer);
			remaining = Math.max(1_000, deadlineAt - Date.now());
		},
		resume: () => {
			if (timerClosed || controller.signal.aborted) return;
			deadlineAt = Date.now() + remaining;
			timer = setTimeout(fireTimeout, remaining);
		},
	};
	const onExternalAbort = () => controller.abort(new Error("外部中止"));
	if (params.signal) {
		if (params.signal.aborted) controller.abort(new Error("外部中止"));
		else params.signal.addEventListener("abort", onExternalAbort, { once: true });
	}
	const options = buildClaudeSdkOptions(params);
	options.abortController = controller;
	const started = Date.now();
	log.info("[claude-sdk] task start", { label, cwd: params.cwd, timeoutMs });
	try {
		params.timeoutPauseSink?.(timeoutPause);
		// BRD-035：assistant 消息内容块 → 流式事件转发（文本块 + 工具调用名）。
		const emitStreamEvents = (message: unknown): void => {
			if (!params.onEvent) return;
			const m = message as { type?: unknown; message?: { content?: unknown } };
			if (m?.type !== "assistant") return;
			const content = m.message?.content;
			if (!Array.isArray(content)) return;
			for (const block of content as Array<{ type?: unknown; text?: unknown; name?: unknown }>) {
				if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
					params.onEvent({ kind: "assistant", text: block.text });
				} else if (block?.type === "tool_use" && typeof block.name === "string" && block.name) {
					params.onEvent({ kind: "tool", name: block.name });
				}
			}
		};
		let last: unknown;
		if (fakeQuery) {
			for await (const message of fakeQuery({ prompt: params.prompt, options })) {
				emitStreamEvents(message);
				last = message;
			}
		} else {
			const sdk = await loadClaudeSdk(params.stateDir);
			if (params.interact) {
				options.mcpServers = { [CLAUDE_ASK_SERVER_NAME]: await createAskUserServer(sdk, params.interact) };
			}
			const q = sdk.query({ prompt: params.prompt, options });
			for await (const message of q) {
				emitStreamEvents(message);
				if ((message as { type?: unknown }).type === "result") last = message;
			}
		}
		if (!last) throw new Error("Claude 任务没有返回结果消息");
		const summary = summarizeClaudeResultMessage(last);
		log.info("[claude-sdk] task done", {
			label, subtype: summary.subtype, turns: summary.numTurns,
			costUsd: summary.totalCostUsd, durationMs: Date.now() - started,
		});
		return summary;
	} catch (error) {
		if (controller.signal.aborted) {
			const reason = controller.signal.reason instanceof Error ? controller.signal.reason.message : String(controller.signal.reason ?? "");
			throw new Error(`Claude 任务中止（${reason || "取消"}）`);
		}
		throw error;
	} finally {
		timerClosed = true;
		clearTimeout(timer);
		params.signal?.removeEventListener("abort", onExternalAbort);
	}
}

// ---- ask_user in-process MCP server（BRD-034 R1/D1）----

/**
 * 构造 ask_user in-process MCP server（需已加载 SDK 模块——tool/createSdkMcpServer 取自模块实例；
 * zod 惰性动态 import，保持 claude-sdk.ts 模块加载图与懒加载不变量不变）。
 * 入参在宿主侧 fail-closed 校验；结算结果按四态格式化为引擎可读的中文指引（R5 措辞纪律）。
 */
export async function createAskUserServer(sdk: ClaudeSdkModule, sink: ClaudeInteractionSink): Promise<NonNullable<ClaudeSdkOptions["mcpServers"]>[string]> {
	const { z } = await import("zod");
	const invalid = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
	const askTool = sdk.tool(
		"ask_user",
		"Ask the end user a decision question (requirement clarification, design choice, destructive trade-off). One question per call; the host renders a card on the user's message channel and synchronously waits for the answer. Do not ask things you can resolve by reading the workspace.",
		{
			question: z.string().describe("The question, max 2000 chars. Concrete and self-contained."),
			choices: z.array(z.string().max(200)).max(8).optional().describe("Up to 8 short option labels; '0 = cancel' is appended by the host automatically."),
			context: z.string().max(1000).optional().describe("Brief background (task title / phase / doc path), max 1000 chars."),
		},
		async (args) => {
			const question = (args.question ?? "").trim();
			if (!question || question.length > 2000) return invalid("参数无效：question 必填且不超过 2000 字。");
			const rawChoices = Array.isArray(args.choices) ? args.choices : [];
			const choices = rawChoices.map((c) => String(c).trim()).filter(Boolean).slice(0, 8);
			if (choices.some((c) => c.length > 200)) return invalid("参数无效：每个选项不超过 200 字，且最多 8 项。");
			const context = typeof args.context === "string" ? args.context.trim().slice(0, 1000) : undefined;
			const outcome = await sink.ask({ question, choices: choices.length ? choices : undefined, context });
			return { content: [{ type: "text" as const, text: formatAskOutcome(outcome) }] };
		},
	);
	return sdk.createSdkMcpServer({
		name: CLAUDE_ASK_SERVER_NAME,
		version: "1.0.0",
		tools: [askTool],
	});
}

/** 结算结果 → 引擎工具结果文本（R5：区分拒绝与超时；fail-closed 指引明确）。 */
export function formatAskOutcome(outcome: ClaudeAskOutcome): string {
	switch (outcome.status) {
		case "answered": {
			const head = outcome.isFreeText
				? "用户已自由答复"
				: `用户已选定方案 ${outcome.choice}${outcome.label ? `（${outcome.label}）` : ""}`;
			return `【用户答复】${head}。\n答复内容：${outcome.text}\n这是用户的明确决定，请严格按该答复继续执行；不要再次就同一分歧提问。`;
		}
		case "unconfirmed":
			return outcome.reason === "cancelled"
				? "【未确认：用户取消】用户明确取消回答该问题（不是超时）。不得就同一分歧重复出卡，也不得臆测关键分歧点：停止当前步骤，在最终回复中列出「未决项 + 已完成 + 下一步」。"
				: "【未确认：等待超时】问题在等待预算内未获用户答复。不得臆测关键分歧点：停止当前步骤，在最终回复中列出「未决项 + 已完成 + 下一步」（规格流中不得进入设计/编码阶段）。";
		case "aborted":
			return "【已中止】任务已被用户中止（/stop）。立即停止工作，不要继续执行任何步骤。";
		case "fallback":
			return outcome.reason === "limit"
				? "【问题额度用尽】本轮提问额度已用完。请基于已知信息继续并显式标注假设，或结束本轮并在最终回复中汇总待确认项。"
				: "【转为异步】同步等待槽占用，问题卡已推送给用户（答复稍后送达）。请基于已知信息继续并显式标注假设，或结束本轮并在最终回复中汇总待确认项；不要等待该答复。";
	}
}

// ---- canUseTool 门禁缝（R4，默认关）----

export interface ClaudeSdkGateConfig {
	autoAllow?: (command: string) => boolean;
	allowlist: string[];
	sensitivePatterns?: string[];
	hardDeny?: string[];
	/** 白名单外命令的审查员（可选）；未提供时 fail-closed 拒。 */
	reviewer?: (command: string) => Promise<{ verdict: "allow" | "deny" | "ask"; reason: string }>;
}

/** D5：门禁开关默认关——执行面开关走环境变量，不进 config.json。 */
export function claudeGateEnabled(): boolean {
	return process.env.MINIPIBOT_CLAUDE_GATE === "1";
}

export function createClaudeSdkCanUseTool(config: ClaudeSdkGateConfig): ClaudeCanUseTool {
	const deny = (message: string) => ({ behavior: "deny" as const, message });
	return async (toolName, input) => {
		// 门禁只管 Bash；其他工具交回 permissionMode 语义（acceptEdits 覆盖文件编辑）。
		if (toolName !== "Bash") return { behavior: "allow" };
		const command = typeof input?.command === "string" ? input.command : "";
		if (!command.trim()) return deny("Bash 命令为空，拒绝执行");
		const segments = parseCommandSegments(command);
		if (command.length > MAX_APPROVAL_COMMAND_CHARS || command.includes("\0") || !segments.length ||
			segments.some(s => !s.exec || s.hasSubshell || /(?:^|[\\/ ])\.\.(?:[\\/ ]|$)/.test(s.raw))) {
			return deny("命令过长、含子 shell 或越权路径，拒绝执行");
		}
		if (classifyScript(command, config) !== "run" || segments.some(s =>
			matchesHardDeny([s.exec, ...s.tokens, ...s.flags].join(" "), config.hardDeny ?? []) || matchesSensitive(s.raw, config.sensitivePatterns ?? []))) {
			return deny("命令命中敏感目标或硬拒清单，不可经门禁放行");
		}
		if (!requiresIndividualApproval(assessRisk(segments))) {
			const plain = !/[$\\*?{}<>]/.test(command) && !segments.some(s => s.redirects.length);
			if (plain && (segments.every(s => classifyCommand(s.raw, config) === "run") ||
				isReadonlyScript(command, segment => matchesReadOnly(segment)))) return { behavior: "allow" };
			if (plain && config.autoAllow?.(command)) return { behavior: "allow" };
		}
		if (!config.reviewer) {
			return deny("白名单外命令且门禁模式无审查员可用（fail-closed 拒绝）。请改用更安全的等价命令，或由运营者调整白名单/关闭 MINIPIBOT_CLAUDE_GATE。");
		}
		const review = await config.reviewer(command);
		if (review.verdict === "allow") return { behavior: "allow" };
		if (review.verdict === "deny") return deny(`审查员拒绝：${review.reason}`);
		return deny(`审查员要求人工确认，但 SDK 门禁模式不支持转人工（fail-closed 拒绝）：${review.reason}。请改用更安全的等价命令，或由运营者关闭 MINIPIBOT_CLAUDE_GATE。`);
	};
}
