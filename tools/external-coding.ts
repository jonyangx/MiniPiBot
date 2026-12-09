import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/config/config.ts";
import { log } from "../src/infra/logger.ts";
import { codingEnv } from "../src/infra/platform.ts";
import { resolveEngineExecutable, runExternalEngine } from "./coding-exec.ts";
import { claudeGateEnabled, createClaudeSdkCanUseTool, runClaudeSdkTask } from "./claude-sdk.ts";
import { spillResult } from "../src/infra/spillover.ts";

export type ExternalCodingEngine = "claude" | "agy";

/** agy 保持 CLI 路径（BRD-022：claude 已切 Agent SDK，非 Claude 生态引擎不迁移）。 */
function engineArgs(engine: ExternalCodingEngine): string[] {
	if (engine === "agy") return ["--print", "--input-format", "text", "--output-format", "json", "--mode", "accept-edits", "--disable-slash-commands"];
	return [];
}

/** 编码引擎隔离 HOME（0700 + realpath symlink 守卫，BRD-022 R2 隔离态保持）。 */
function engineHome(state: string, engine: ExternalCodingEngine): string {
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
async function runClaudeEngineSdk(config: AppConfig, root: string, input: string): Promise<string> {
	const state = fs.realpathSync(config.stateDir);
	const home = engineHome(state, "claude");
	const userClaudeSettings = path.join(os.homedir(), ".claude", "settings.json");
	if (fs.existsSync(userClaudeSettings)) {
		fs.mkdirSync(path.join(home, ".claude"), { recursive: true, mode: 0o700 });
		fs.copyFileSync(userClaudeSettings, path.join(home, ".claude", "settings.json"));
	}
	const gateOn = claudeGateEnabled();
	log.info("[coding] starting claude engine via Agent SDK", { gate: gateOn });
	const env = codingEnv(root);
	env.HOME = home;
	const result = await runClaudeSdkTask({
		stateDir: config.stateDir,
		cwd: fs.realpathSync(root),
		prompt: input,
		permissionMode: "acceptEdits",
		maxTurns: 30,
		allowedTools: gateOn ? config.claudeAllowedTools.filter((t) => !t.startsWith("Bash")) : config.claudeAllowedTools,
		canUseTool: gateOn ? createClaudeSdkCanUseTool({
			allowlist: config.bashAllowlist,
			sensitivePatterns: config.sensitivePatterns,
			hardDeny: config.shellHardDeny,
		}) : undefined,
		env,
		timeoutMs: config.codingTimeoutMs,
		pathToClaudeCodeExecutable: config.codingCli?.claude || undefined,
		label: "engine-claude",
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

export async function runExternalCoding(config: AppConfig, root: string, engine: ExternalCodingEngine, input: string): Promise<string> {
	if (engine === "claude") return runClaudeEngineSdk(config, root, input);
	// ---- agy（保持 CLI 路径不变）----
	const configured = config.codingCli?.agy;
	if (!configured) throw new Error("尚未配置 agy CLI。请设置 MINIPIBOT_CODING_AGY_BIN。");
	const executable = resolveEngineExecutable(configured);
	const state = fs.realpathSync(config.stateDir);
	const home = engineHome(state, engine);
	log.info("[coding] starting explicit external CLI", { engine });
	// 2026-12 去沙箱（用户拍板）：外部引擎直跑宿主（独立 HOME 凭据种子、cwd=工作区、超时 SIGKILL）；
	// 引擎内部 Bash 是既有已知边界（同 claude_code 工具，workdir 约束）。
	const result = await runExternalEngine({ executable, args: engineArgs(engine), home, root, input, timeoutMs: config.codingTimeoutMs });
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
