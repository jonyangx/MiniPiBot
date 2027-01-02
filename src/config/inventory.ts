import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.ts";
import { readDotenv } from "./env-file.ts";
import { readConfigJson, staleLegacyFiles } from "./runtime-config.ts";
import { resolveChannelEnv } from "./setup-channels.ts";
import { configuredSwitch, switchSpecs, switchValue, type SwitchKey } from "./switches.ts";

/** 仅展示入口、文件状态和被覆盖的键名，避免将凭据或配置内容带入终端及 JSON 输出。 */
export function configFiles(config: AppConfig): string {
	const root = config.stateDir;
	const files = [
		["config.json", "运营参数与运行状态 · config show / set / unset"],
		[".env", "凭据与环境覆盖 · 重启生效"],
		["channels.json", "企微通道 · channel wecom · 重启生效"],
		["jobs.json", "本机间隔任务 · job list · 重启生效"],
		["hooks.json", "事件钩子 · hook list · 触发时读取"],
		["workspaces.json", "编码工作区 · workspace list · 按需读取"],
		["sandbox.json", "静态挂载 · sandbox mounts · 重启生效"],
		["projects.json", "自修项目 · project list"],
		[".pi/auth.json", "Pi 凭据 · 重启生效"],
		[path.relative(root, config.modelsJsonPath), "模型目录 · model list · 重启生效"],
	] as const;
	const lines = files.map(([file, purpose]) => {
		const found = fs.existsSync(path.resolve(root, file));
		return `${file} · ${found ? "已存在" : "未创建"} · ${purpose}`;
	});
	const stale = staleLegacyFiles(root);
	if (stale.length) lines.push(`旧配置副本 ${stale.join("、")}`);
	const channel = resolveChannelEnv(path.join(root, "channels.json"), "wecom");
	const dotenv = readDotenv(path.join(root, ".env"));
	for (const [key, value] of Object.entries(channel)) {
		const override = process.env[key] || dotenv[key];
		if (override && override !== value) lines.push(`${key} 由${config.dotenvKeys?.has(key) ? ".env" : "进程环境"}覆盖 channels.json`);
	}
	return lines.join("\n");
}

export function configSwitches(config: AppConfig, filter?: string): string {
	const doc = readConfigJson(config.stateDir);
	const lines: string[] = [];
	for (const [key, spec] of Object.entries(switchSpecs)) {
		if (filter && key !== filter && spec.env !== filter) continue;
		const value = switchValue(key as SwitchKey, doc);
		const env = spec.env && process.env[spec.env];
		const raw = configuredSwitch(key as SwitchKey, doc);
		const configured = !spec.envOnly && typeof raw === "boolean";
		const source = env ? (config.dotenvKeys?.has(spec.env!) ? ".env" : "进程环境") : configured ? "config.json" : "默认";
		const timing = spec.hot ? "60s 热加载" : spec.env ? "重启生效" : "会话装配时读取";
		const locus = spec.envOnly ? " · 仅环境变量" : "";
		const shadow = env && configured ? ` · 覆盖 config.json 的 ${raw}` : "";
		lines.push(`${key} = ${value} · ${source}${spec.env ? " " + spec.env : ""} · 默认 ${spec.defaultValue} · ${timing}${locus}${shadow}`);
	}
	if (!filter || filter === "wecom.enabled" || filter === "MINIPIBOT_WECOM_ENABLED") {
		const key = "MINIPIBOT_WECOM_ENABLED";
		const channel = resolveChannelEnv(path.join(config.stateDir, "channels.json"), "wecom");
		const source = process.env[key] ? (config.dotenvKeys?.has(key) ? ".env" : "进程环境") : channel[key] ? "channels.json" : "默认";
		lines.push(`wecom.enabled = ${config.wecom.enabled} · ${source} ${key} · 默认 true · channel wecom · 重启生效`);
	}
	if (!filter || filter === "mcp.enabled") {
		const mcp = doc.mcp as Record<string, unknown> | undefined;
		lines.push(`mcp.enabled = ${!!mcp && mcp.enabled !== false} · ${mcp?.enabled === undefined ? "默认" : "config.json"} · 缺少 mcp 段时关闭 · 调用时读取`);
	}
	if (!lines.length) throw new Error(`未知开关 ${filter}，请用 minipibot config switches 查看列表。`);
	return lines.join("\n");
}
