/**
 * `minipibot setup a2a` —— A2A 入站服务端与出站远端 Agent 配置管理。
 * 所有非凭据配置持久化到 `<stateDir>/config.json`（`gateway.*` 与 `a2a.agents`），
 * 凭据（`--token` / `--generate-token`）严格写入 `<stateDir>/.env`（0600 原子写），
 * 绝不将明文 token 写入 `config.json` 或回显到 stdout。
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ICON } from "../chat/ui.ts";
import { SKILL_NAME_RE } from "../gateway/catalog.ts";
import { isLoopback } from "../gateway/middleware.ts";
import type { AppConfig } from "./config.ts";
import { readEnvFile, writeEnvFile } from "./env-file.ts";
import { readConfigJson, validateConfigObject, writeConfigJson } from "./runtime-config.ts";

const AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;

interface A2aAgentRecord {
	name: string;
	baseUrl: string;
	tokenEnv?: string;
}

const SERVER_VALUE_FLAGS = new Set([
	"--port",
	"--bind",
	"--skills",
	"--public-url",
	"--origins",
	"--concurrency",
	"--rate-limit",
	"--timeout-ms",
	"--token",
]);

const SERVER_BOOL_FLAGS = new Set([
	"--disable",
	"--clear-skills",
	"--clear-public-url",
	"--generate-token",
]);

function usageText(): string {
	return [
		"用法：minipibot setup a2a [子命令 | 选项]",
		"  查看状态：minipibot setup a2a [status|show]",
		"  配置入站 A2A Server（写入 config.json gateway.*，token 写 .env）：",
		"    minipibot setup a2a --port <1..65535> [--bind <地址>] [--skills <a,b>]",
		"      [--public-url <https://...>] [--origins <o1,o2>]",
		"      [--concurrency <1..4>] [--rate-limit <每分钟次数>] [--timeout-ms <毫秒>]",
		"      [--token <密钥> | --generate-token] [--clear-skills] [--clear-public-url]",
		"    minipibot setup a2a disable（或 --port 0 / --disable）",
		"  管理暴露 skill 白名单（gateway.a2aSkills）：",
		"    minipibot setup a2a add-skill <name...>",
		"    minipibot setup a2a remove-skill <name>",
		"  管理出站远端 A2A Agents（a2a.agents，凭据仅写 .env + tokenEnv 引用）：",
		"    minipibot setup a2a add-agent <name> --url <http(s)://...> [--token-env <ENV>] [--token <密钥>]",
		"    minipibot setup a2a remove-agent <name>",
		"    minipibot setup a2a list-agents",
	].join("\n");
}

function parseFlags(args: string[], valueFlags: Set<string>, boolFlags: Set<string>): {
	values: Map<string, string>;
	booleans: Set<string>;
	positional: string[];
} {
	const values = new Map<string, string>();
	const booleans = new Set<string>();
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (boolFlags.has(arg)) {
			booleans.add(arg);
			continue;
		}
		if (valueFlags.has(arg)) {
			const next = args[i + 1];
			if (next === undefined || next.startsWith("--")) {
				throw new Error(`用法: ${arg} 需要提供参数值`);
			}
			values.set(arg, next);
			i++;
			continue;
		}
		if (arg.startsWith("--")) {
			throw new Error(`未知 setup a2a 参数: ${arg}\n${usageText()}`);
		}
		positional.push(arg);
	}
	return { values, booleans, positional };
}

function validateHttpUrl(raw: string, flagName: string): string {
	const trimmed = raw.trim();
	if (!/^https?:\/\/\S+$/.test(trimmed) || trimmed.includes("@")) {
		throw new Error(`${flagName} 必须为有效 http(s):// URL 且不含 @：${raw}`);
	}
	let parsed: URL;
	try { parsed = new URL(trimmed); }
	catch { throw new Error(`${flagName} 不是合法 URL：${raw}`); }
	if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
		throw new Error(`${flagName} 必须为有效 http(s):// URL：${raw}`);
	}
	return trimmed.replace(/\/+$/, "");
}

function validateSkillName(raw: string): string {
	const normalized = raw.trim().toLowerCase();
	if (!SKILL_NAME_RE.test(normalized)) {
		throw new Error(`skill 名非法（须匹配 ${SKILL_NAME_RE}）：${raw}`);
	}
	return normalized;
}

function parseIntStrict(raw: string, flagName: string, min: number, max: number): number {
	if (!/^\d+$/.test(raw.trim())) throw new Error(`${flagName} 必须为整数（${min}..${max}）：${raw}`);
	const n = Number(raw.trim());
	if (!Number.isSafeInteger(n) || n < min || n > max) {
		throw new Error(`${flagName} 必须在 [${min}, ${max}] 范围内：${raw}`);
	}
	return n;
}

function defaultAgentTokenEnv(name: string): string {
	const upper = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
	return `MINIPIBOT_A2A_AGENT_${upper}_TOKEN`.slice(0, 64);
}

function readSectionObject(doc: Record<string, unknown>, key: string): Record<string, unknown> {
	const sec = doc[key];
	return sec && typeof sec === "object" && !Array.isArray(sec) ? { ...(sec as Record<string, unknown>) } : {};
}

function readConfiguredAgents(doc: Record<string, unknown>): A2aAgentRecord[] {
	const a2a = readSectionObject(doc, "a2a");
	if (!Array.isArray(a2a.agents)) return [];
	return a2a.agents
		.filter((item): item is A2aAgentRecord => Boolean(item && typeof item === "object" && !Array.isArray(item)))
		.map((item) => ({
			name: String(item.name ?? ""),
			baseUrl: String(item.baseUrl ?? ""),
			...(item.tokenEnv ? { tokenEnv: String(item.tokenEnv) } : {}),
		}));
}

function saveValidatedConfig(stateDir: string, candidate: Record<string, unknown>): void {
	const errors = validateConfigObject(candidate);
	if (errors.length) throw new Error(`config.json 校验失败：${errors.join("；")}`);
	writeConfigJson(stateDir, candidate);
}

function writeDotenvKey(stateDir: string, key: string, value: string): string {
	const dotenvPath = path.join(stateDir, ".env");
	const env = readEnvFile(dotenvPath);
	env.set(key, value);
	writeEnvFile(dotenvPath, env);
	return dotenvPath;
}

function hasEffectiveServerToken(config: AppConfig, stateDir: string): boolean {
	if (config.a2aServerToken || config.gatewayToken) return true;
	const dotenv = readEnvFile(path.join(stateDir, ".env"));
	return Boolean(dotenv.get("MINIPIBOT_A2A_SERVER_TOKEN")?.trim() || dotenv.get("MINIPIBOT_GATEWAY_TOKEN")?.trim());
}

function formatStatus(config: AppConfig): { summary: string } {
	const doc = readConfigJson(config.stateDir);
	const gw = readSectionObject(doc, "gateway");
	const agents = readConfiguredAgents(doc);
	const dotenv = readEnvFile(path.join(config.stateDir, ".env"));

	const port = config.a2aServerPort;
	const bind = config.a2aServerBind;
	const authConfigured = Boolean(config.a2aServerToken || config.gatewayToken);
	const lines: string[] = [
		"A2A 配置摘要（优先级：真实 env > .env > state/env > config.json > 默认）：",
		"",
		"[入站 A2A Server（config.json gateway.*）]",
		`  状态：${port > 0 ? `已启用（${bind}:${port}，${isLoopback(bind) ? "loopback" : "非 loopback"}）` : "未启用（a2aServerPort = 0）"}`,
		`  认证：${authConfigured ? "Bearer token 已配置（来自 env/.env，不写入 config.json）" : "未配置（仅 loopback 安全；非 loopback 启动将 fail-closed 拒绝）"}`,
		`  暴露 skills（gateway.a2aSkills）：${config.a2aSkills.join(", ") || "（空——所有调用拒绝）"}`,
	];
	if (config.a2aPublicUrl) lines.push(`  对外 URL（gateway.a2aPublicUrl）：${config.a2aPublicUrl}`);
	lines.push(`  治理参数：concurrency=${config.gatewayMaxConcurrency} · rateLimit=${config.gatewayRateLimit}/min · timeoutMs=${config.gatewayRequestTimeoutMs}`);
	if (config.gatewayAllowedOrigins.length) lines.push(`  允许 Origin：${config.gatewayAllowedOrigins.join(", ")}`);
	const cfgPort = typeof gw.a2aServerPort === "number" ? gw.a2aServerPort : undefined;
	if (cfgPort !== undefined && cfgPort !== port) {
		lines.push(`  提示：config.json gateway.a2aServerPort=${cfgPort} 当前被环境变量 MINIPIBOT_A2A_SERVER_PORT=${port} 覆盖。`);
	}
	lines.push("");
	lines.push("[出站远端 A2A Agents（config.json a2a.agents）]");
	if (process.env.MINIPIBOT_A2A_AGENTS?.trim()) {
		lines.push(`  当前生效（来自环境变量 MINIPIBOT_A2A_AGENTS）：${config.a2aAgents.map((a) => `${a.name} → ${a.baseUrl}${a.token ? "（已配 token）" : ""}`).join("；")}`);
	}
	if (!agents.length) {
		lines.push("  （config.json 未配置远端 agent；用 minipibot setup a2a add-agent <name> --url <url> 添加）");
	} else {
		for (const a of agents) {
			const hasTok = a.tokenEnv
				? Boolean(process.env[a.tokenEnv]?.trim() || dotenv.get(a.tokenEnv)?.trim())
				: false;
			const authLabel = a.tokenEnv
				? `tokenEnv=${a.tokenEnv}（${hasTok ? "已就绪" : "未在 env/.env 中设置"}）`
				: "无认证";
			lines.push(`  · ${a.name} → ${a.baseUrl}（${authLabel}）`);
		}
	}
	return { summary: lines.join("\n") };
}

function configureServer(config: AppConfig, args: string[]): { summary: string } {
	const { values, booleans, positional } = parseFlags(args, SERVER_VALUE_FLAGS, SERVER_BOOL_FLAGS);
	if (positional.length) {
		throw new Error(`未知 setup a2a 参数: ${positional[0]}\n${usageText()}`);
	}
	if (values.has("--token") && booleans.has("--generate-token")) {
		throw new Error("用法: --token 与 --generate-token 不能同时指定");
	}
	if (values.has("--skills") && booleans.has("--clear-skills")) {
		throw new Error("用法: --skills 与 --clear-skills 不能同时指定");
	}
	if (values.has("--public-url") && booleans.has("--clear-public-url")) {
		throw new Error("用法: --public-url 与 --clear-public-url 不能同时指定");
	}
	if (!values.size && !booleans.size) {
		return formatStatus(config);
	}

	const doc = readConfigJson(config.stateDir);
	const gw = readSectionObject(doc, "gateway");
	const changes: string[] = [];

	if (booleans.has("--disable")) {
		gw.a2aServerPort = 0;
		changes.push("gateway.a2aServerPort = 0（关闭入站 A2A）");
	}
	if (values.has("--port")) {
		const port = parseIntStrict(values.get("--port")!, "--port", 0, 65535);
		gw.a2aServerPort = port;
		changes.push(`gateway.a2aServerPort = ${port}`);
	}
	if (values.has("--bind")) {
		const bind = values.get("--bind")!.trim();
		if (!bind || /\s/.test(bind) || bind.length > 253) throw new Error(`--bind 非法：${values.get("--bind")}`);
		gw.a2aServerBind = bind;
		changes.push(`gateway.a2aServerBind = "${bind}"`);
	}
	if (booleans.has("--clear-public-url")) {
		delete gw.a2aPublicUrl;
		changes.push("已移除 gateway.a2aPublicUrl");
	} else if (values.has("--public-url")) {
		const url = validateHttpUrl(values.get("--public-url")!, "--public-url");
		gw.a2aPublicUrl = url;
		changes.push(`gateway.a2aPublicUrl = "${url}"`);
	}
	if (booleans.has("--clear-skills")) {
		gw.a2aSkills = [];
		changes.push("gateway.a2aSkills = []");
	} else if (values.has("--skills")) {
		const raw = values.get("--skills")!.split(",").map((s) => s.trim()).filter(Boolean);
		const normalized = [...new Set(raw.map(validateSkillName))];
		gw.a2aSkills = normalized;
		changes.push(`gateway.a2aSkills = [${normalized.join(", ")}]`);
	}
	if (values.has("--origins")) {
		const origins = [...new Set(values.get("--origins")!.split(",").map((s) => s.trim()).filter(Boolean))];
		gw.allowedOrigins = origins;
		changes.push(`gateway.allowedOrigins = [${origins.join(", ")}]`);
	}
	if (values.has("--concurrency")) {
		const c = parseIntStrict(values.get("--concurrency")!, "--concurrency", 1, 4);
		gw.maxConcurrency = c;
		changes.push(`gateway.maxConcurrency = ${c}`);
	}
	if (values.has("--rate-limit")) {
		const r = parseIntStrict(values.get("--rate-limit")!, "--rate-limit", 1, 100_000);
		gw.rateLimit = r;
		changes.push(`gateway.rateLimit = ${r}`);
	}
	if (values.has("--timeout-ms")) {
		const ms = parseIntStrict(values.get("--timeout-ms")!, "--timeout-ms", 1000, 3_600_000);
		gw.requestTimeoutMs = ms;
		changes.push(`gateway.requestTimeoutMs = ${ms}`);
	}

	let tokenWritten = false;
	let dotenvPath = "";
	if (values.has("--token")) {
		const tok = values.get("--token")!.trim();
		if (!tok) throw new Error("--token 不能为空");
		if (/[\r\n]/.test(tok)) throw new Error("--token 不能包含换行符");
		dotenvPath = writeDotenvKey(config.stateDir, "MINIPIBOT_A2A_SERVER_TOKEN", tok);
		tokenWritten = true;
		changes.push(`MINIPIBOT_A2A_SERVER_TOKEN 已写入 ${dotenvPath}（0600，不写 config.json）`);
	} else if (booleans.has("--generate-token")) {
		const generated = randomBytes(32).toString("hex");
		dotenvPath = writeDotenvKey(config.stateDir, "MINIPIBOT_A2A_SERVER_TOKEN", generated);
		tokenWritten = true;
		changes.push(`已生成 256-bit 随机 MINIPIBOT_A2A_SERVER_TOKEN 并写入 ${dotenvPath}（0600，不写 config.json、不回显明文）`);
	}

	const candidate = { ...doc, gateway: gw };
	saveValidatedConfig(config.stateDir, candidate);

	const effectivePort = typeof gw.a2aServerPort === "number" ? gw.a2aServerPort : config.a2aServerPort;
	const effectiveBind = typeof gw.a2aServerBind === "string" ? gw.a2aServerBind : config.a2aServerBind;
	const warnings: string[] = [];
	if (effectivePort > 0 && !isLoopback(effectiveBind) && !tokenWritten && !hasEffectiveServerToken(config, config.stateDir)) {
		warnings.push(`${ICON.warn} 非 loopback 绑定（${effectiveBind}:${effectivePort}）尚未配置认证 token；请追加 --token / --generate-token 或在运行环境设置 MINIPIBOT_A2A_SERVER_TOKEN，否则服务启动将 fail-closed 拒绝。`);
	}
	if (effectivePort > 0 && Array.isArray(gw.a2aSkills) && gw.a2aSkills.length === 0) {
		warnings.push(`${ICON.info} gateway.a2aSkills 当前为空（fail-closed：服务可启动但拒绝全部调用）；可用 minipibot setup a2a add-skill <name> 添加暴露技能。`);
	}

	return {
		summary: [
			`${ICON.ok} 已更新 A2A 配置（config.json；重启服务后生效）：`,
			...changes.map((c) => `  · ${c}`),
			...warnings.map((w) => `  ${w}`),
		].join("\n"),
	};
}

function addSkill(config: AppConfig, args: string[]): { summary: string } {
	const rawNames = args.filter((a) => !a.startsWith("--"));
	if (!rawNames.length) throw new Error("用法: minipibot setup a2a add-skill <name...>");
	const names = rawNames.map(validateSkillName);
	const doc = readConfigJson(config.stateDir);
	const gw = readSectionObject(doc, "gateway");
	const current = Array.isArray(gw.a2aSkills) ? (gw.a2aSkills as unknown[]).map((s) => String(s)) : [];
	const merged = [...new Set([...current, ...names])];
	gw.a2aSkills = merged;
	saveValidatedConfig(config.stateDir, { ...doc, gateway: gw });

	const missing = names.filter((n) => !fs.existsSync(path.join(config.stateDir, "skills", n, "SKILL.md")));
	const lines = [
		`${ICON.ok} 已将 skill 加入 config.json gateway.a2aSkills：${names.join(", ")}`,
		`  当前名单：[${merged.join(", ")}]（重启服务后生效）`,
	];
	if (missing.length) {
		lines.push(`  ${ICON.warn} 本地尚未找到 SKILL.md：${missing.join(", ")}（请确认目录 <stateDir>/skills/<name>/SKILL.md）`);
	}
	return { summary: lines.join("\n") };
}

function removeSkill(config: AppConfig, args: string[]): { summary: string } {
	const rawName = args.find((a) => !a.startsWith("--"));
	if (!rawName) throw new Error("用法: minipibot setup a2a remove-skill <name>");
	const name = validateSkillName(rawName);
	const doc = readConfigJson(config.stateDir);
	const gw = readSectionObject(doc, "gateway");
	const current = Array.isArray(gw.a2aSkills) ? (gw.a2aSkills as unknown[]).map((s) => String(s)) : [];
	if (!current.includes(name)) throw new Error(`gateway.a2aSkills 中没有 skill：${name}`);
	const next = current.filter((s) => s !== name);
	gw.a2aSkills = next;
	saveValidatedConfig(config.stateDir, { ...doc, gateway: gw });
	return {
		summary: `${ICON.ok} 已从 config.json gateway.a2aSkills 移除 ${name}；当前名单：[${next.join(", ")}]（重启服务后生效）。`,
	};
}

function addAgent(config: AppConfig, args: string[]): { summary: string } {
	const { values, positional } = parseFlags(args, new Set(["--url", "--token-env", "--token"]), new Set());
	const name = positional[0]?.trim() ?? "";
	const rawUrl = values.get("--url") ?? "";
	if (!name || !rawUrl) {
		throw new Error("用法: minipibot setup a2a add-agent <name> --url <http(s)://...> [--token-env <ENV>] [--token <密钥>]");
	}
	if (!AGENT_NAME_RE.test(name)) {
		throw new Error(`agent 名非法（须匹配 ${AGENT_NAME_RE}）：${name}`);
	}
	const baseUrl = validateHttpUrl(rawUrl, "--url");
	let tokenEnv = values.get("--token-env")?.trim() || undefined;
	if (tokenEnv && !ENV_NAME_RE.test(tokenEnv)) {
		throw new Error(`--token-env 须为合法环境变量名（${ENV_NAME_RE}）：${tokenEnv}`);
	}
	const notes: string[] = [];
	if (values.has("--token")) {
		const secret = values.get("--token")!.trim();
		if (!secret) throw new Error("--token 不能为空");
		if (/[\r\n]/.test(secret)) throw new Error("--token 不能包含换行符");
		tokenEnv = tokenEnv ?? defaultAgentTokenEnv(name);
		const dotenvPath = writeDotenvKey(config.stateDir, tokenEnv, secret);
		notes.push(`凭据已写入 ${dotenvPath}（${tokenEnv}，0600）；config.json 仅保存 tokenEnv 引用`);
	}

	const doc = readConfigJson(config.stateDir);
	const a2a = readSectionObject(doc, "a2a");
	const agents = readConfiguredAgents(doc);
	const entry: A2aAgentRecord = { name, baseUrl, ...(tokenEnv ? { tokenEnv } : {}) };
	const idx = agents.findIndex((a) => a.name === name);
	const existed = idx >= 0;
	if (existed) agents[idx] = entry;
	else agents.push(entry);
	a2a.agents = agents;
	saveValidatedConfig(config.stateDir, { ...doc, a2a });

	return {
		summary: [
			`${ICON.ok} 已${existed ? "更新" : "添加"}远端 A2A agent「${name}」→ ${baseUrl}（写入 config.json a2a.agents；重启生效）`,
			...(tokenEnv ? [`  认证引用：tokenEnv = ${tokenEnv}`] : ["  认证：无"]),
			...notes.map((n) => `  · ${n}`),
		].join("\n"),
	};
}

function removeAgent(config: AppConfig, args: string[]): { summary: string } {
	const name = args.find((a) => !a.startsWith("--"))?.trim();
	if (!name) throw new Error("用法: minipibot setup a2a remove-agent <name>");
	const doc = readConfigJson(config.stateDir);
	const a2a = readSectionObject(doc, "a2a");
	const agents = readConfiguredAgents(doc);
	const idx = agents.findIndex((a) => a.name === name);
	if (idx < 0) throw new Error(`config.json a2a.agents 中未找到 agent：${name}`);
	const [removed] = agents.splice(idx, 1);
	a2a.agents = agents;
	saveValidatedConfig(config.stateDir, { ...doc, a2a });
	return {
		summary: `${ICON.ok} 已从 config.json a2a.agents 移除 ${removed!.name}（${removed!.baseUrl}；重启生效）。`,
	};
}

function listAgents(config: AppConfig): { summary: string } {
	const doc = readConfigJson(config.stateDir);
	const agents = readConfiguredAgents(doc);
	if (!agents.length) {
		return { summary: "config.json a2a.agents 为空（用 minipibot setup a2a add-agent <name> --url <http(s)://...> 添加）。" };
	}
	return {
		summary: [
			"已配置的远端 A2A Agents（config.json a2a.agents）：",
			...agents.map((a) => `  · ${a.name} → ${a.baseUrl}${a.tokenEnv ? `（tokenEnv=${a.tokenEnv}）` : "（无认证）"}`),
		].join("\n"),
	};
}

export function setupA2a(config: AppConfig, rest: string[]): { summary: string } {
	const [first, ...tail] = rest;
	if (!first || first === "status" || first === "show") return formatStatus(config);
	if (first === "help" || first === "--help" || first === "-h") return { summary: usageText() };
	if (first === "disable") return configureServer(config, ["--disable", ...tail]);
	if (first === "server") return configureServer(config, tail);
	if (first === "add-skill") return addSkill(config, tail);
	if (first === "remove-skill") return removeSkill(config, tail);
	if (first === "add-agent") return addAgent(config, tail);
	if (first === "remove-agent") return removeAgent(config, tail);
	if (first === "list-agents") return listAgents(config);
	if (first.startsWith("--")) return configureServer(config, rest);
	throw new Error(`未知 setup a2a 子命令: ${first}\n${usageText()}`);
}
