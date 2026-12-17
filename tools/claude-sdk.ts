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
import { classifyCommand } from "./bash.ts";

export type ClaudeSdkModule = typeof import("@anthropic-ai/claude-agent-sdk");
export type ClaudeCanUseTool = import("@anthropic-ai/claude-agent-sdk").CanUseTool;
export type ClaudeSdkOptions = import("@anthropic-ai/claude-agent-sdk").Options;

/** D3：settingSources 显式矩阵——两接入点一致（与 CLI 现状对齐：user+project+local 全加载面）。 */
export const CLAUDE_SETTING_SOURCES: ("user" | "project" | "local")[] = ["user", "project", "local"];
/** 最大 agent 轮数默认值：30 对多步编码任务过紧（频繁 `error_max_turns: Reached maximum number of turns (30)`）。 */
export const CLAUDE_DEFAULT_MAX_TURNS = 200;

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
}

export function buildClaudeSdkOptions(input: ClaudeSdkOptionsInput): ClaudeSdkOptions {
	const options: ClaudeSdkOptions = {
		cwd: input.cwd,
		permissionMode: input.permissionMode ?? "acceptEdits",
		maxTurns: input.maxTurns ?? CLAUDE_DEFAULT_MAX_TURNS,
		// R3：显式传，绝不依赖 SDK 默认值。
		settingSources: [...CLAUDE_SETTING_SOURCES],
	};
	if (input.allowedTools?.length) options.allowedTools = [...input.allowedTools];
	if (input.canUseTool) options.canUseTool = input.canUseTool;
	if (input.env) options.env = { ...input.env };
	if (input.pathToClaudeCodeExecutable) options.pathToClaudeCodeExecutable = input.pathToClaudeCodeExecutable;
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
	label?: string;
}

export async function runClaudeSdkTask(params: ClaudeSdkTaskParams): Promise<ClaudeSdkTaskResult> {
	const label = params.label ?? "claude-sdk";
	const timeoutMs = params.timeoutMs ?? 120_000;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error(`超时（上限 ${timeoutMs}ms）`)), timeoutMs);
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
		let last: unknown;
		if (fakeQuery) {
			for await (const message of fakeQuery({ prompt: params.prompt, options })) last = message;
		} else {
			const sdk = await loadClaudeSdk(params.stateDir);
			const q = sdk.query({ prompt: params.prompt, options });
			for await (const message of q) {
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
		clearTimeout(timer);
		params.signal?.removeEventListener("abort", onExternalAbort);
	}
}

// ---- canUseTool 门禁缝（R4，默认关）----

export interface ClaudeSdkGateConfig {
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
		const verdict = classifyCommand(command, {
			allowlist: config.allowlist,
			sensitivePatterns: config.sensitivePatterns,
			hardDeny: config.hardDeny,
			// 白名单外不直接拒——转 reviewer / fail-closed（BRD-022 R4 链序）。
			needsApproval: true,
		});
		if (verdict === "reject") return deny("命令含 shell 元字符或越权路径，任何配置不可放行");
		if (verdict === "reject-harddeny") return deny("命令命中硬拒清单，不可经门禁放行");
		if (verdict === "reject-sensitive") return deny("命令命中敏感目标，不可经门禁放行");
		if (verdict === "run") return { behavior: "allow" };
		if (!config.reviewer) {
			return deny("白名单外命令且门禁模式无审查员可用（fail-closed 拒绝）。请改用更安全的等价命令，或由运营者调整白名单/关闭 MINIPIBOT_CLAUDE_GATE。");
		}
		const review = await config.reviewer(command);
		if (review.verdict === "allow") return { behavior: "allow" };
		if (review.verdict === "deny") return deny(`审查员拒绝：${review.reason}`);
		return deny(`审查员要求人工确认，但 SDK 门禁模式不支持转人工（fail-closed 拒绝）：${review.reason}。请改用更安全的等价命令，或由运营者关闭 MINIPIBOT_CLAUDE_GATE。`);
	};
}
