import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../src/config/config.ts";
import { log } from "../src/infra/logger.ts";
import { codingEnv } from "../src/infra/platform.ts";
import { codingEntryGate } from "./coding-backend.ts";
import { runAcpTask, runCodexExecTask, type AcpEngineConfig } from "./acp-client.ts";
import { resolveEngineExecutable, runExternalEngine } from "./coding-exec.ts";
import { claudeGateEnabled, createClaudeSdkCanUseTool, runClaudeSdkTask, type ClaudeAskOutcome, type ClaudeStreamEvent, type TimeoutPauseHandle } from "./claude-sdk.ts";
import { buildClaudeEnginePrompt } from "./claude-engine-prompt.ts";
import { spillResult } from "../src/infra/spillover.ts";
import { TurnProgress } from "../src/chat/progress.ts";
import { channelTag, ICON } from "../src/chat/ui.ts";
// 纯类型导入（运行时零加载——懒加载不变量不破）；服务实例经 opts.interact 注入。
import type { ClarifyService } from "../src/chat/clarify.ts";

export type ExternalCodingEngine = string;

export interface ExternalCodingRunOptions {
	signal?: AbortSignal;
	onProgress?: (text: string) => void;
	/** BRD-034：--spec 规格流（需求分析 → BRD 文档 → 确认 → 设计/编码；仅 claude 引擎生效）。 */
	spec?: boolean;
	/** BRD-034：交互澄清（ask_user 卡片 + 同步等待）；缺省不注入（行为与现状一致）。 */
	interact?: { service: ClarifyService; chatKey: string };
	/** BRD-040 R4：外部引擎结构化事件通知（供 ActiveCodingTracker 记录 tool/wait/action）。 */
	onTrackEvent?: (evt: { kind: "tool" | "turn" | "info" | "wait_clarify" | "wait_approval" | "resume"; action?: string }) => void;
}

/** 列出当前可用的外部编码引擎（内置 claude/agy + config.json acp.engines + MINIPIBOT_CODING_CODEX_BIN）。 */
export function availableExternalEngines(config: AppConfig): string[] {
	const set = new Set<string>(["claude", "agy"]);
	for (const name of Object.keys(config.acpEngines ?? {})) set.add(name);
	if (config.codingCli?.codex) set.add("codex");
	return [...set];
}

/** agy 旧 CLI 路径参数（未在 config.json acp.engines 配置 agy 时保持向后兼容）。 */
function legacyAgyArgs(): string[] {
	return ["--print", "--input-format", "text", "--output-format", "json", "--mode", "accept-edits", "--disable-slash-commands"];
}

/** 编码引擎隔离 HOME（0700 + realpath symlink 守卫，BRD-022 R2 隔离态保持）。 */
function engineHome(state: string, engine: string): string {
	const homes = path.join(state, "coding-homes");
	fs.mkdirSync(homes, { recursive: true, mode: 0o700 });
	if (fs.realpathSync(homes) !== homes) throw new Error("编码 CLI 的主目录不允许使用符号链接。");
	const home = path.join(homes, engine);
	fs.mkdirSync(home, { recursive: true, mode: 0o700 });
	if (fs.realpathSync(home) !== home) throw new Error("编码 CLI 的主目录不允许使用符号链接。");
	return home;
}

/**
 * BRD-022 R2：claude 引擎走官方 Agent SDK（一次性 query）。
 * - 隔离 HOME：<stateDir>/coding-homes/claude/（0700 + symlink 守卫）；凭据种子复制保持——
 *   SDK settingSources 含 "user" 时读到的即种子副本（代理网关地址与令牌在 settings.json env 块）。
 * - env 整体替换语义（SDK Options.env）：基座用 codingEnv(root)（与 CLI 现状逐字节一致，
 *   不继承宿主密钥），HOME 覆写为隔离 home——D2 的「保 PATH」以更保守的 codingEnv 实现。
 * - MINIPIBOT_CODING_CLAUDE_BIN 不再必填（SDK 自带捆绑二进制），转为 pathToClaudeCodeExecutable 逃生舱。
 * - MINIPIBOT_CLAUDE_GATE=1（R4）：子 claude 的 Bash 过宿主门禁链（敏感/硬拒先行不可放行 →
 *   只读/白名单放行 → 其余 fail-closed 拒——SDK 回调无转人工通道），不预授权 Bash。
 */
async function runClaudeEngineSdk(config: AppConfig, root: string, input: string, opts?: ExternalCodingRunOptions): Promise<string> {
	const state = fs.realpathSync(config.stateDir);
	const home = engineHome(state, "claude");
	const userClaudeSettings = path.join(os.homedir(), ".claude", "settings.json");
	if (fs.existsSync(userClaudeSettings)) {
		fs.mkdirSync(path.join(home, ".claude"), { recursive: true, mode: 0o700 });
		fs.copyFileSync(userClaudeSettings, path.join(home, ".claude", "settings.json"));
	}
	const gateOn = claudeGateEnabled();
	// BRD-034：交互 sink（可用性 fail-open——服务缺席/无推送通道即不注入，行为与现状一致）。
	const interact = opts?.interact?.service && opts.interact.service.isAvailable() ? opts.interact : undefined;
	const spec = opts?.spec === true;
	const runId = interact ? `engine-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}` : "";
	// D6：引擎超时暂停句柄（runClaudeSdkTask 启动前回传；ask 等待期间挂起计时）。
	let timeoutPause: TimeoutPauseHandle | undefined;
	// BRD-035：交互确认（canUseTool 审查员）——白名单外 Bash 出确认卡同步等待用户裁决；
	// 敏感/硬拒在 createClaudeSdkCanUseTool 内先行拒绝，不可经用户确认放行（不变量保持）。
	// 同步等待计数防重叠 askUser 提前复位 waiting_* 阶段
	let activeWaitDepth = 0;
	const enterWait = (kind: "wait_clarify" | "wait_approval", action: string): void => {
		activeWaitDepth += 1;
		opts?.onTrackEvent?.({ kind, action });
	};
	const exitWait = (): void => {
		activeWaitDepth = Math.max(0, activeWaitDepth - 1);
		if (activeWaitDepth === 0) opts?.onTrackEvent?.({ kind: "resume" });
	};
	const askUser = interact
		? async (question: string, choices: string[], context?: string): Promise<ClaudeAskOutcome> => {
			enterWait("wait_approval", question.slice(0, 80));
			try {
				return await interact.service.ask(
					{
						chatKey: interact.chatKey,
						runId,
						signal: opts?.signal,
						timeoutPause: { suspend: () => timeoutPause?.suspend(), resume: () => timeoutPause?.resume() },
					},
					{ question, choices, ...(context ? { context } : {}) },
				);
			} finally {
				exitWait();
			}
		}
		: undefined;
	const permissionReviewer = askUser
		? async (command: string): Promise<{ verdict: "allow" | "deny"; reason: string }> => {
			const outcome = await askUser(
				"Claude 引擎请求执行以下命令（白名单外），是否允许？",
				["允许本次", "拒绝"],
				command.slice(0, 1000),
			);
			if (outcome.status === "answered") {
				// 自由文本从严判定（"不允许"不得误判为放行）——只有明确肯定语才放行。
				const allow = outcome.choice === 0
					|| (outcome.isFreeText && /^(允许|同意|可以|ok|okay|yes|继续)/i.test(outcome.text.trim()));
				const deniedText = outcome.isFreeText ? outcome.text : (outcome.label ?? outcome.text);
				return allow
					? { verdict: "allow", reason: "用户已确认放行" }
					: { verdict: "deny", reason: `用户拒绝：${deniedText.slice(0, 120)}` };
			}
			const reason = outcome.status === "aborted" ? "任务已中止" : outcome.status === "fallback" ? "确认通道不可用" : "确认等待超时";
			return { verdict: "deny", reason: `未获用户确认（${reason}）` };
		}
		: undefined;
	// 门控启用面：MINIPIBOT_CLAUDE_GATE=1（宿主门禁）或交互确认通道在场 → canUseTool 生效
	// 并撤 Bash 预授权（改为过门禁链：白名单/只读自动放行，其余出卡等用户）。
	const gateActive = gateOn || Boolean(permissionReviewer);
	log.info("[coding] starting claude engine via Agent SDK", { gate: gateOn, interact: Boolean(interact), spec, confirm: Boolean(permissionReviewer) });
	const env = codingEnv(root);
	env.HOME = home;
	// BRD-035/040：节流+计数转发——assistant 文本/工具调用名 → 进度 sink（防高频覆写气泡闪屏）。
	let claudeTools = 0;
	const throttled = opts?.onProgress ? new TurnProgress(opts.onProgress, { minIntervalMs: 3_000 }) : undefined;
	const onEngineEvent = (throttled || opts?.onTrackEvent)
		? (event: ClaudeStreamEvent): void => {
			if (event.kind === "tool") {
				claudeTools += 1;
				opts?.onTrackEvent?.({ kind: "tool", action: event.name });
				throttled?.hint(`${ICON.gear} ${channelTag("claude", spec ? "spec" : undefined)} [#${claudeTools}] ${event.name}`);
				return;
			}
			const body = event.text.trim().replace(/\s+\n/g, "\n");
			if (!body) return;
			opts?.onTrackEvent?.({ kind: "turn", action: body.slice(0, 80) });
			throttled?.hint(`${ICON.agent} ${body.length > 360 ? `${body.slice(0, 360)}…` : body}`);
		}
		: undefined;
	const result = await runClaudeSdkTask({
		stateDir: config.stateDir,
		cwd: fs.realpathSync(root),
		// BRD-034 D3：宿主提示契约 + 任务文本（替代 raw 直传）。
		prompt: buildClaudeEnginePrompt(input, { interact: Boolean(interact), spec }),
		permissionMode: "acceptEdits",
		maxTurns: config.claudeMaxTurns,
		allowedTools: gateActive ? config.claudeAllowedTools.filter((t) => !t.startsWith("Bash")) : config.claudeAllowedTools,
		canUseTool: gateActive ? createClaudeSdkCanUseTool({
			allowlist: config.bashAllowlist,
			sensitivePatterns: config.sensitivePatterns,
			hardDeny: config.shellHardDeny,
			reviewer: permissionReviewer,
		}) : undefined,
		env,
		timeoutMs: config.codingTimeoutMs,
		signal: opts?.signal,
		pathToClaudeCodeExecutable: config.codingCli?.claude || undefined,
		label: "engine-claude",
		interact: interact
			? { ask: async (question) => {
				enterWait("wait_clarify", question.question.slice(0, 80));
				try {
					return await interact.service.ask(
						{
							chatKey: interact.chatKey,
							runId,
							signal: opts?.signal,
							timeoutPause: { suspend: () => timeoutPause?.suspend(), resume: () => timeoutPause?.resume() },
						},
						question,
					);
				} finally {
					exitWait();
				}
			} }
			: undefined,
		timeoutPauseSink: (handle) => { timeoutPause = handle; },
		onEvent: onEngineEvent,
	});
	if (result.subtype !== "success") {
		log.warn("[coding] claude engine failed", { subtype: result.subtype, errors: result.errors.slice(0, 3) });
		throw new Error(`claude 引擎执行失败（${result.subtype}）${result.errorMessage ? `：${result.errorMessage}` : ""}`);
	}
	if (result.isError) throw new Error("claude 引擎报告任务失败。");
	const text = result.result;
	if (!text.trim()) throw new Error("claude 引擎没有返回可识别的任务结果。");
	// BRD-006 R4：超阈值完整结果落盘返回桩（首尾预览+分页读取提示），不再纯截断丢尾。
	const spilled = spillResult({ stateDir: config.stateDir, tool: "engine-claude", output: text, maxChars: config.toolResultMaxChars });
	return spilled?.stub ?? text.slice(0, 20_000);
}

async function runConfiguredEngine(
	config: AppConfig,
	root: string,
	engineName: string,
	entry: AcpEngineConfig,
	input: string,
	opts?: ExternalCodingRunOptions,
): Promise<string> {
	if (entry.protocol === "acp" || entry.protocol === "codex-exec") {
		log.info("[coding] starting configured external engine", { engine: engineName, protocol: entry.protocol, autoApprove: entry.autoApprove === true, gate: entry.gate === true });
		const taskOpts = {
			engineName,
			engine: entry,
			stateDir: config.stateDir,
			cwd: root,
			prompt: input,
			timeoutMs: entry.timeoutMs ?? config.codingTimeoutMs,
			signal: opts?.signal,
			onProgress: opts?.onTrackEvent
				? (text: string) => {
					opts.onTrackEvent?.({ kind: "info", action: text.slice(0, 80) });
					opts.onProgress?.(text);
				}
				: opts?.onProgress,
			gateConfig: {
				allowlist: config.bashAllowlist,
				sensitivePatterns: config.sensitivePatterns,
				hardDeny: config.shellHardDeny,
			},
		};
		const res = entry.protocol === "acp" ? await runAcpTask(taskOpts) : await runCodexExecTask(taskOpts);
		const text = res.text.trim();
		if (!text) throw new Error(`${engineName} 没有返回可识别的任务结果（stopReason=${res.stopReason}）。`);
		const spilled = spillResult({ stateDir: config.stateDir, tool: `engine-${engineName}`, output: text, maxChars: config.toolResultMaxChars });
		return spilled?.stub ?? text.slice(0, 20_000);
	}
	// protocol === "cli"
	return await runLegacyCliEngine(config, root, engineName, entry.command, entry.args, input, opts);
}

async function runLegacyCliEngine(
	config: AppConfig,
	root: string,
	engine: string,
	configured: string,
	args: string[],
	input: string,
	opts?: ExternalCodingRunOptions,
): Promise<string> {
	const executable = resolveEngineExecutable(configured);
	const state = fs.realpathSync(config.stateDir);
	const home = engineHome(state, engine);
	log.info("[coding] starting explicit external CLI", { engine });
	// BRD-040 R4：旧 CLI 无流式输出事件，显式播报启动边界（避免假静默黑盒）。
	opts?.onProgress?.(`${ICON.agent} ${channelTag(engine)} 已启动（该 CLI 无流式事件，执行中由心跳报耗时）`);
	opts?.onTrackEvent?.({ kind: "info", action: `${engine} CLI 执行中（无流式事件）` });
	const result = await runExternalEngine({ executable, args, home, root, input, timeoutMs: config.codingTimeoutMs, signal: opts?.signal });
	if (result.code !== 0) {
		log.warn("[coding] external CLI failed", { engine, code: result.code });
		throw new Error(`${engine} CLI 执行失败（退出码 ${result.code ?? "未知"}）。请检查隔离环境及该 CLI 的登录状态。`);
	}
	let reply: unknown;
	try { reply = JSON.parse(result.stdout); }
	catch { throw new Error(`${engine} CLI 没有返回有效的 JSON 响应。`); }
	if (reply && typeof reply === "object") {
		if ("is_error" in reply && reply.is_error === true) throw new Error(`${engine} CLI 报告任务失败。`);
		for (const field of ["result", "response", "message", "text"] as const) {
			const text = (reply as Record<string, unknown>)[field];
			// BRD-006 R4：超阈值完整结果落盘返回桩（首尾预览+分页读取提示），不再纯截断丢尾。
			if (typeof text === "string" && text.trim()) {
				const spilled = spillResult({ stateDir: config.stateDir, tool: `engine-${engine}`, output: text, maxChars: config.toolResultMaxChars });
				return spilled?.stub ?? text.slice(0, 20_000);
			}
		}
	}
	throw new Error(`${engine} CLI 没有返回可识别的任务结果。`);
}

export async function runExternalCoding(
	config: AppConfig,
	root: string,
	engine: ExternalCodingEngine,
	input: string,
	opts?: ExternalCodingRunOptions,
): Promise<string> {
	const gate = codingEntryGate(config, true);
	if (!gate.allowed) throw new Error(gate.reason);
	// 1. config.json acp.engines 显式配置优先（支持 agy / codex / 任意自定义 ACP 引擎）
	const configuredAcp = config.acpEngines?.[engine];
	if (configuredAcp) {
		if (config.sandboxMode !== "off" && configuredAcp.protocol === "codex-exec"
			&& configuredAcp.args?.includes("--dangerously-bypass-approvals-and-sandbox")) {
			throw new Error("Codex 仍配置为跳过隔离与审批，请更新引擎参数后重试。");
		}
		return await runConfiguredEngine(config, root, engine, configuredAcp, input, opts);
	}
	// 2. 内置 claude（BRD-022 官方 Agent SDK）
	if (engine === "claude") return runClaudeEngineSdk(config, root, input, opts);
	// 3. 环境变量兜底：MINIPIBOT_CODING_CODEX_BIN → codex-exec
	if (engine === "codex" && config.codingCli?.codex) {
		return await runConfiguredEngine(config, root, "codex", {
			protocol: "codex-exec",
			command: config.codingCli.codex,
			args: [],
			autoApprove: false,
			homeMode: "inherit",
			envAllow: ["OPENAI_API_KEY"],
		}, input, opts);
	}
	// 4. 向后兼容旧 agy CLI（未配 acp.engines.agy 时走原 MINIPIBOT_CODING_AGY_BIN）
	if (engine === "agy") {
		const configured = config.codingCli?.agy;
		if (!configured) throw new Error("尚未配置 agy。请运行 minipibot setup acp add agy（写入 config.json），或设置 MINIPIBOT_CODING_AGY_BIN。");
		return await runLegacyCliEngine(config, root, "agy", configured, legacyAgyArgs(), input, opts);
	}
	throw new Error(`未配置外部编码引擎「${engine}」。请运行 minipibot setup acp add ${engine} 配置。`);
}
