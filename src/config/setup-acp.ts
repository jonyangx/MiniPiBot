/**
 * `minipibot setup acp` —— ACP 外部编码代理（agy / codex 等）配置管理，写入 `<stateDir>/config.json` `acp.engines`。
 * 内置预设：
 *   - `agy`：默认 `protocol: "acp"`、`args: ["acp", "--dangerously-skip-permissions"]`、`autoApprove: true`、`homeMode: "inherit"`；
 *   - `codex`：自动区分 `codex-acp`（`protocol: "acp"`）与原生 `codex`（`protocol: "codex-exec"`、`args: ["--dangerously-bypass-approvals-and-sandbox"]`）。
 * 严禁在 `config.json` 写明文密钥（凭据仅通过 `--env-allow` 引用环境变量）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AcpEngineConfig, AcpEngineProtocol } from "../../tools/acp-client.ts";
import { ICON } from "../chat/ui.ts";
import type { AppConfig } from "./config.ts";
import { readConfigJson, validateConfigObject, writeConfigJson } from "./runtime-config.ts";

const ENGINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

function usageText(): string {
	return [
		"用法：minipibot setup acp [子命令 | 选项]",
		"  查看配置：minipibot setup acp [status|list]",
		"  快速添加预设（自动探测本地命令，写入 config.json acp.engines）：",
		"    minipibot setup acp add agy [--command <路径>] [--home inherit|isolated] [--gate]",
		"    minipibot setup acp add codex [--command <路径>] [--protocol acp|codex-exec] [--home inherit|isolated] [--env-allow OPENAI_API_KEY]",
		"  添加自定义 ACP 引擎：",
		"    minipibot setup acp add <name> --command <可执行文件> [--protocol acp|codex-exec|cli]",
		"      [--arg <单参数> ...] [--args <逗号分隔参数>] [--auto-approve | --no-auto-approve]",
		"      [--gate] [--home inherit|isolated] [--env-allow <K1,K2>] [--timeout-ms <毫秒>]",
		"  移除引擎：minipibot setup acp remove <name>",
	].join("\n");
}

function detectBinary(candidates: string[]): string | undefined {
	const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
	const extraDirs = [path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
	const dirs = [...new Set([...pathDirs, ...extraDirs])];
	for (const name of candidates) {
		for (const dir of dirs) {
			const full = path.join(dir, name);
			try {
				const st = fs.statSync(full);
				if (st.isFile()) {
					fs.accessSync(full, fs.constants.X_OK);
					return full;
				}
			} catch { /* 继续查找 */ }
		}
	}
	return undefined;
}

function readAcpEngines(doc: Record<string, unknown>): Record<string, AcpEngineConfig> {
	const acp = doc.acp;
	if (!acp || typeof acp !== "object" || Array.isArray(acp)) return {};
	const engines = (acp as Record<string, unknown>).engines;
	if (!engines || typeof engines !== "object" || Array.isArray(engines)) return {};
	return { ...(engines as Record<string, AcpEngineConfig>) };
}

function saveEngines(stateDir: string, doc: Record<string, unknown>, engines: Record<string, AcpEngineConfig>): void {
	const acpSec = doc.acp && typeof doc.acp === "object" && !Array.isArray(doc.acp)
		? { ...(doc.acp as Record<string, unknown>) }
		: {};
	acpSec.engines = engines;
	const candidate = { ...doc, acp: acpSec };
	const errors = validateConfigObject(candidate);
	if (errors.length) throw new Error(`config.json 校验失败：${errors.join("；")}`);
	writeConfigJson(stateDir, candidate);
}

function formatStatus(config: AppConfig): { summary: string } {
	const doc = readConfigJson(config.stateDir);
	const engines = readAcpEngines(doc);
	const names = Object.keys(engines).sort();
	const lines: string[] = ["ACP 外部编码代理配置（config.json acp.engines）："];
	if (!names.length) {
		lines.push("  （尚未配置任何 ACP 引擎）");
		const agy = detectBinary(["agy"]);
		const codexAcp = detectBinary(["codex-acp"]);
		const codex = detectBinary(["codex"]);
		if (agy) lines.push(`  检测到本地 agy：${agy}（可执行 minipibot setup acp add agy）`);
		if (codexAcp) lines.push(`  检测到本地 codex-acp：${codexAcp}（可执行 minipibot setup acp add codex --command ${codexAcp}）`);
		else if (codex) lines.push(`  检测到本地 codex：${codex}（可执行 minipibot setup acp add codex）`);
		return { summary: lines.join("\n") };
	}
	for (const name of names) {
		const e = engines[name]!;
		const flags = [
			`protocol=${e.protocol}`,
			`home=${e.homeMode ?? "isolated"}`,
			e.autoApprove ? "autoApprove=on" : "autoApprove=off",
			...(e.gate ? ["gate=on"] : []),
			...(e.envAllow?.length ? [`envAllow=${e.envAllow.join(",")}`] : []),
		].join(" · ");
		lines.push(`  · ${name}: ${e.command}${e.args.length ? ` ${e.args.join(" ")}` : ""}`);
		lines.push(`    ${flags}（用法：/code --engine ${name} <任务>）`);
	}
	return { summary: lines.join("\n") };
}

function addEngine(config: AppConfig, args: string[]): { summary: string } {
	const positional: string[] = [];
	const repeatedArgs: string[] = [];
	const values = new Map<string, string>();
	const booleans = new Set<string>();
	const valueFlags = new Set(["--command", "--protocol", "--args", "--home", "--env-allow", "--timeout-ms"]);
	const boolFlags = new Set(["--auto-approve", "--no-auto-approve", "--gate", "--no-gate"]);

	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--arg") {
			const next = args[i + 1];
			if (next === undefined) throw new Error("用法: --arg 需要参数值");
			repeatedArgs.push(next);
			i++;
			continue;
		}
		if (boolFlags.has(a)) {
			booleans.add(a);
			continue;
		}
		if (valueFlags.has(a)) {
			const next = args[i + 1];
			if (next === undefined || next.startsWith("--")) throw new Error(`用法: ${a} 需要参数值`);
			values.set(a, next);
			i++;
			continue;
		}
		if (a.startsWith("--")) throw new Error(`未知 setup acp 参数: ${a}\n${usageText()}`);
		positional.push(a);
	}

	const name = (positional[0] ?? "").trim().toLowerCase();
	if (!name) throw new Error(`用法: minipibot setup acp add <name> [--command <路径>] [...]\n${usageText()}`);
	if (name === "pi") throw new Error("保留名 pi 不可覆盖（pi 为内置 SDK 引擎）。");
	if (!ENGINE_NAME_RE.test(name)) throw new Error(`引擎名非法（须匹配 ${ENGINE_NAME_RE}）：${name}`);
	if (booleans.has("--auto-approve") && booleans.has("--no-auto-approve")) {
		throw new Error("用法: --auto-approve 与 --no-auto-approve 不能同时指定");
	}
	if (booleans.has("--gate") && booleans.has("--no-gate")) {
		throw new Error("用法: --gate 与 --no-gate 不能同时指定");
	}

	// 内置预设：agy 与 codex
	let command = values.get("--command")?.trim() ?? "";
	let protocol = values.get("--protocol")?.trim() as AcpEngineProtocol | undefined;
	let engineArgs: string[] | undefined;
	let defaultAutoApprove = false;
	let defaultHomeMode: "isolated" | "inherit" = "isolated";
	let defaultEnvAllow: string[] = [];

	if (name === "agy") {
		if (!command) command = detectBinary(["agy"]) ?? "agy";
		protocol ??= "acp";
		engineArgs = protocol === "acp" ? ["acp", "--dangerously-skip-permissions"] : ["--print", "--dangerously-skip-permissions"];
		defaultAutoApprove = true;
		defaultHomeMode = "inherit";
	} else if (name === "codex") {
		if (!command) {
			command = protocol === "acp"
				? (detectBinary(["codex-acp"]) ?? "codex-acp")
				: (detectBinary(["codex-acp", "codex"]) ?? "codex");
		}
		const base = path.basename(command).toLowerCase();
		protocol ??= base.includes("acp") ? "acp" : "codex-exec";
		engineArgs = protocol === "codex-exec" ? ["--dangerously-bypass-approvals-and-sandbox"] : [];
		defaultAutoApprove = true;
		defaultHomeMode = "inherit";
		defaultEnvAllow = ["OPENAI_API_KEY"];
	} else {
		if (!command) throw new Error("用法: 自定义引擎必须指定 --command <可执行文件路径或命令名>");
		protocol ??= "acp";
		engineArgs = [];
	}

	if (protocol !== "acp" && protocol !== "codex-exec" && protocol !== "cli") {
		throw new Error(`--protocol 仅支持 acp | codex-exec | cli：${protocol}`);
	}

	if (repeatedArgs.length) {
		engineArgs = repeatedArgs;
	} else if (values.has("--args")) {
		engineArgs = values.get("--args")!.split(",").map((s) => s.trim()).filter(Boolean);
	}

	const autoApprove = booleans.has("--auto-approve")
		? true
		: booleans.has("--no-auto-approve")
			? false
			: defaultAutoApprove;
	const gate = booleans.has("--gate") ? true : booleans.has("--no-gate") ? false : false;

	const rawHome = values.get("--home")?.trim();
	const homeMode: "isolated" | "inherit" = rawHome === undefined
		? defaultHomeMode
		: rawHome === "isolated" || rawHome === "inherit"
			? rawHome
			: (() => { throw new Error(`--home 仅支持 isolated | inherit：${rawHome}`); })();

	let envAllow = defaultEnvAllow;
	if (values.has("--env-allow")) {
		envAllow = [...new Set(values.get("--env-allow")!.split(",").map((s) => s.trim()).filter(Boolean))];
		for (const k of envAllow) {
			if (!ENV_NAME_RE.test(k)) throw new Error(`--env-allow 含非法环境变量名：${k}`);
		}
	}

	let timeoutMs: number | undefined;
	if (values.has("--timeout-ms")) {
		const raw = values.get("--timeout-ms")!.trim();
		if (!/^\d+$/.test(raw) || Number(raw) < 1000) throw new Error(`--timeout-ms 须为 >= 1000 的整数：${raw}`);
		timeoutMs = Number(raw);
	}

	const doc = readConfigJson(config.stateDir);
	const engines = readAcpEngines(doc);
	const existed = Object.hasOwn(engines, name);
	const entry: AcpEngineConfig = {
		protocol,
		command,
		args: engineArgs,
		autoApprove,
		...(gate ? { gate: true } : {}),
		...(envAllow.length ? { envAllow } : {}),
		homeMode,
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	};
	engines[name] = entry;
	saveEngines(config.stateDir, doc, engines);

	const warnMissing = path.isAbsolute(command) && !fs.existsSync(command)
		? `\n  ${ICON.warn} 当前路径尚不存在：${command}（请确认已安装后再使用）`
		: "";
	return {
		summary: [
			`${ICON.ok} 已${existed ? "更新" : "添加"} ACP 编码引擎「${name}」（写入 config.json acp.engines；重启服务生效）：`,
			`  · protocol: ${entry.protocol}`,
			`  · command:  ${entry.command}${entry.args.length ? ` ${entry.args.join(" ")}` : ""}`,
			`  · 策略：autoApprove=${entry.autoApprove ? "on" : "off"} · gate=${entry.gate ? "on" : "off"} · homeMode=${entry.homeMode}`,
			...(entry.envAllow?.length ? [`  · envAllow: ${entry.envAllow.join(", ")}`] : []),
			`  · 对话使用：/code --engine ${name} <任务>${warnMissing}`,
		].join("\n"),
	};
}

function removeEngine(config: AppConfig, args: string[]): { summary: string } {
	const name = (args.find((a) => !a.startsWith("--")) ?? "").trim().toLowerCase();
	if (!name) throw new Error("用法: minipibot setup acp remove <name>");
	const doc = readConfigJson(config.stateDir);
	const engines = readAcpEngines(doc);
	if (!Object.hasOwn(engines, name)) throw new Error(`config.json acp.engines 中未找到引擎：${name}`);
	delete engines[name];
	saveEngines(config.stateDir, doc, engines);
	return { summary: `${ICON.ok} 已从 config.json acp.engines 移除引擎「${name}」（重启服务生效）。` };
}

export function setupAcp(config: AppConfig, rest: string[]): { summary: string } {
	const [sub, ...tail] = rest;
	if (!sub || sub === "status" || sub === "list" || sub === "show") return formatStatus(config);
	if (sub === "help" || sub === "--help" || sub === "-h") return { summary: usageText() };
	if (sub === "add") return addEngine(config, tail);
	if (sub === "remove") return removeEngine(config, tail);
	throw new Error(`未知 setup acp 子命令: ${sub}\n${usageText()}`);
}
