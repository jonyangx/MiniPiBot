import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/config/config.ts";
import { log } from "../src/infra/logger.ts";
import { mountsForRoot, resolveCodingSandbox } from "./coding-sandbox.ts";
import { resolveEngineExecutable, runExternalEngine } from "./coding-exec.ts";
import { spillResult } from "../src/infra/spillover.ts";

export type ExternalCodingEngine = "claude" | "agy";

function engineArgs(engine: ExternalCodingEngine, config: AppConfig): string[] {
	if (engine === "agy") return ["--print", "--input-format", "text", "--output-format", "json", "--mode", "accept-edits", "--disable-slash-commands"];
	return ["-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--max-turns", "30",
		...(config.claudeAllowedTools.length ? ["--allowedTools", ...config.claudeAllowedTools] : [])];
}

export async function runExternalCoding(config: AppConfig, root: string, engine: ExternalCodingEngine, input: string): Promise<string> {
	const configured = config.codingCli?.[engine];
	if (!configured) throw new Error(`尚未配置 ${engine} CLI。请设置 MINIPIBOT_CODING_${engine.toUpperCase()}_BIN。`);
	const executable = resolveEngineExecutable(configured);
	const state = fs.realpathSync(config.stateDir);
	const homes = path.join(state, "coding-homes");
	fs.mkdirSync(homes, { recursive: true, mode: 0o700 });
	if (fs.realpathSync(homes) !== homes) throw new Error("编码 CLI 的主目录不允许使用符号链接。");
	const home = path.join(homes, engine);
	fs.mkdirSync(home, { recursive: true, mode: 0o700 });
	if (fs.realpathSync(home) !== home) throw new Error("编码 CLI 的主目录不允许使用符号链接。");
	// 外部引擎凭据：种子用户 claude 配置（代理网关地址与令牌在 settings.json env 块），
	// 否则引擎在独立 home 中无法认证而挂起。
	const userClaudeSettings = path.join(os.homedir(), ".claude", "settings.json");
	if (engine === "claude" && fs.existsSync(userClaudeSettings)) {
		fs.mkdirSync(path.join(home, ".claude"), { recursive: true, mode: 0o700 });
		fs.copyFileSync(userClaudeSettings, path.join(home, ".claude", "settings.json"));
	}

	log.info("[coding] starting explicit external CLI", { engine });
	// 2026-12 去沙箱（用户拍板）：外部引擎直跑宿主（独立 HOME 凭据种子、cwd=工作区、超时 SIGKILL）；
	// 引擎内部 Bash 是既有已知边界（同 claude_code 工具，workdir 约束）。
	const result = await runExternalEngine({ executable, args: engineArgs(engine, config), home, root, input, timeoutMs: config.codingTimeoutMs });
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
