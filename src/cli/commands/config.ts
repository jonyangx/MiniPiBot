/**
 * BRD-016 R2/R4：配置与资源管理命令——统一的「名词 动词」体系（model/channel/job/hook/
 * config/workspace/sandbox/admin/project）+ `setup` 100% 兼容入口（R2.4 旧语法全保留）。
 * 业务读写全部复用 src/config/、src/ops/ 领域函数；本文件只做解析/校验/渲染。
 * 约束：本模块保持轻量（静态导入不得引入 Pi SDK / serve / WeCom SDK）；
 * `job run` 的重依赖（ModelRuntime）在 run 内动态加载。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXIT, confirmDestructive, type CliCommand, type CliContext } from "../framework.ts";
import { Out, renderRows } from "../output.ts";
import { ICON } from "../../chat/ui.ts";
import type { AppConfig } from "../../config/config.ts";
import { writeJsonAtomic } from "../../config/config-files.ts";
import {
	addJob,
	addProvider,
	clearRoleModel,
	copyModelsJson,
	enableModel,
	ensureModel,
	listJobs,
	listModels,
	parseInterval,
	removeJob,
	removeProvider,
	setChannel,
	setModel,
	setRoleModel,
	showChannel,
	SUPPORTED_CHANNELS,
} from "../../config/setup.ts";
import { loadJobs } from "../../ops/scheduler.ts";
import { containsPath } from "../../infra/workspaces.ts";
import { addHook, hooksPath, listHooks, removeHook, type HookEvent } from "../../ops/hooks.ts";
import { completePairing, pairedAdmins, removePairedAdmin } from "../../config/pairing.ts";
import { readConfigJson, updateConfigJson, updateRuntimeSection } from "../../config/runtime-config.ts";
import { loadSandboxConfig, sandboxCapabilities, sandboxStatusLine } from "../../../tools/coding-sandbox.ts";
import { setupProject } from "../../config/setup-project.ts";
import { setupA2a } from "../../config/setup-a2a.ts";
import { setupAcp } from "../../config/setup-acp.ts";
import { gatewaySummary } from "../../gateway/describe.ts";

/* ================= 领域分发（自 src/config/setup-cli.ts 迁入；setup 兼容语法共用） ================= */

interface SetupOutcome {
	summary: string;
}

function flagValue(args: string[], name: string): string {
	const i = args.indexOf(name);
	return i >= 0 ? (args[i + 1] ?? "") : "";
}

/** setup 旧语法全量分发（R2.4）；新一级名词命令复用同一批领域函数。 */
export function dispatchSetup(config: AppConfig, argv: string[]): SetupOutcome {
	const [flag, ...rest] = argv;
	switch (flag) {
		case undefined:
		case "--list":
			return listModels(config.modelsJsonPath);
		case "--set":
			return setupModel(config, rest, "--set");
		case "--add-provider":
			return setupModel(config, rest, "--add-provider");
		case "--add-model":
			return setupModel(config, rest, "--add-model");
		case "--import-models":
			return setupModel(config, rest, "--import-models");
		case "--remove":
			return setupModel(config, rest, "--remove");
		case "job":
			return setupJob(config, rest);
		case "hook":
			return setupHook(config, rest);
		case "channel":
			return setupChannel(config, rest);
		case "config":
			return setupConfig(config, rest);
		case "project":
			return setupProject(config, rest);
		case "gateway":
			// BRD-015：Gateway 查看视图（只读——token 仅经 env 提供无需写盘）。
			return { summary: gatewaySummary(config) };
		case "a2a":
			return setupA2a(config, rest);
		case "acp":
			return setupAcp(config, rest);
		default:
			throw new Error(`未知 setup 参数: ${flag}（见 minipibot help 或 minipibot setup --help）`);
	}
}

/* ---------------- 模型目录 ---------------- */

function setupModel(config: AppConfig, rest: string[], mode: string): SetupOutcome {
	const target = config.modelsJsonPath;
	const name = rest.find((s) => !s.startsWith("--"));
	if (mode === "--set") {
		const [provider, modelId] = rest.filter((s) => !s.startsWith("--"));
		if (!provider || !modelId) throw new Error("用法: minipibot model set <provider> <modelId> [--base-url URL] [--api-key KEY]（旧语法 setup --set 同义）");
		const result = setModel(target, path.join(config.stateDir, ".env"), provider, modelId, {
			baseUrl: flagValue(rest, "--base-url") || undefined,
			apiKey: flagValue(rest, "--api-key") || undefined,
		});
		enableModel(config.stateDir, provider, modelId);
		return result;
	}
	if (mode === "--add-provider") {
		if (!name) throw new Error("用法: minipibot model add-provider <name> [--base-url URL] [--api-key KEY] [--api openai-completions]");
		return addProvider(target, name, {
			baseUrl: flagValue(rest, "--base-url") || undefined,
			apiKey: flagValue(rest, "--api-key") || undefined,
			api: flagValue(rest, "--api") || undefined,
		});
	}
	if (mode === "--add-model") {
		const [provider, modelId] = rest.filter((s) => !s.startsWith("--"));
		if (!provider || !modelId) throw new Error("用法: minipibot model add-model <provider> <modelId>");
		// 显式添加 = 生效；copy-global 复制的目录条目不自动生效（运营者按需 add-model）。
		const result = ensureModel(target, provider, modelId);
		enableModel(config.stateDir, provider, modelId);
		return result;
	}
	if (mode === "--import-models") {
		if (!name) throw new Error("用法: minipibot model import <文件> [--overwrite]");
		return copyModelsJson(path.resolve(name), target, { overwrite: rest.includes("--overwrite") });
	}
	if (!name) throw new Error("用法: minipibot model remove <provider>");
	return removeProvider(target, name);
}

/* ---------------- 定时任务 ---------------- */

function setupJob(config: AppConfig, rest: string[]): SetupOutcome {
	const [sub, ...args] = rest;
	const jobsPath = path.join(config.stateDir, "jobs.json");
	if (!sub || sub === "list") return listJobs(jobsPath);
	if (sub === "add") {
		const name = args[0];
		const rawInterval = flagValue(args, "--every");
		const prompt = flagValue(args, "--prompt");
		if (!name || !rawInterval || !prompt) {
			throw new Error("用法: minipibot job add <name> --every <1h|30m|90s|ms> --prompt <文本>（注意：定时任务会话无编码工具，不支持编码任务）");
		}
		const intervalMs = parseInterval(rawInterval);
		if (intervalMs === null) throw new Error(`无效的时间间隔: "${rawInterval}"（示例: 30s / 15m / 1h / 60000ms）`);
		return addJob(jobsPath, name, intervalMs, prompt);
	}
	if (sub === "remove") {
		const name = args.find((a) => !a.startsWith("--"));
		if (!name) throw new Error("用法: minipibot job remove <name>");
		return removeJob(jobsPath, name);
	}
	// run 为异步重命令（加载 ModelRuntime），不经同步分发：一级 `job run` 由命令入口先行拦截。
	if (sub === "run") throw new Error("用法: minipibot job run <name> [--notify]（兼容入口 setup job 不支持 run）");
	throw new Error(`未知 job 子命令: ${sub}（list | add | remove | run <name> [--notify]）`);
}

/** R6.5：`job run <name>`——手动立即试跑定时任务，结果打印终端（--notify 同时推企微）。
 *  重命令：动态加载 ModelRuntime（与 serve 定时任务同一装配：inMemory 语义 + 白名单 bash）。 */
async function runJobNow(config: AppConfig, name: string | undefined, notify: boolean): Promise<SetupOutcome> {
	if (!name) throw new Error("用法: minipibot job run <name> [--notify]");
	const jobs = loadJobs(path.join(config.stateDir, "jobs.json"));
	const job = jobs.find((j) => j.name === name);
	if (!job) throw new Error(`未知任务: ${name}（可用: ${jobs.map((j) => j.name).join("、") || "（无）"}——minipibot job list 查看）`);
	const { createBotRuntime, createBotSession, runTurn } = await import("../../agent/session.ts");
	const { buildChatToolset } = await import("../../chat/assembly.ts");
	const apiKey = process.env[`${config.modelProvider.toUpperCase()}_API_KEY`];
	const { modelRuntime, model } = await createBotRuntime(config, apiKey);
	const toolset = buildChatToolset(config);
	const session = await createBotSession({ config, modelRuntime, model, loadExtensions: false, customTools: [toolset.bashTool] });
	try {
		const result = await runTurn(session, job.prompt, { timeoutMs: config.turnTimeoutMs });
		const text = result.text || (result.timedOut ? "任务超时" : "未得到有效回复");
		if (notify && config.wecom.enabled && config.wecom.notifyChatid) {
			const { WeComBotClient } = await import("../../channel/wecom.ts");
			const client = new WeComBotClient({ botId: config.wecom.botId, secret: config.wecom.secret });
			await client.pushMarkdown(config.wecom.notifyChatid, `${ICON.steps} **${job.name}**（手动试跑）\n\n${text}`);
		}
		return { summary: `【${job.name}】${text}` };
	} finally {
		await session.dispose();
	}
}

/* ---------------- 钩子 ---------------- */

function setupHook(config: AppConfig, rest: string[]): SetupOutcome {
	const [sub, ...args] = rest;
	const hookFile = hooksPath(config.stateDir);
	if (!sub || sub === "list") return listHooks(hookFile);
	if (sub === "add") {
		const id = args[0];
		const event = flagValue(args, "--event") as HookEvent;
		const url = flagValue(args, "--url");
		const cmdIdx = args.indexOf("--cmd");
		const hookArgv = cmdIdx >= 0
			? [args[cmdIdx + 1] ?? "", ...args.slice(cmdIdx + 2).filter((a) => !a.startsWith("--"))]
			: [];
		if (!id) throw new Error("用法: minipibot hook add <id> --event <message|turn_end|command> (--cmd <program> | --url <https://…>)");
		if (hookArgv[0]) return addHook(hookFile, { id, event, type: "command", argv: hookArgv });
		if (url) return addHook(hookFile, { id, event, type: "webhook", url });
		throw new Error("需要 --cmd <program> 或 --url <https://…>");
	}
	if (sub === "remove") {
		const id = args.find((a) => !a.startsWith("--"));
		if (!id) throw new Error("用法: minipibot hook remove <id>");
		return removeHook(hookFile, id);
	}
	throw new Error(`未知 hook 子命令: ${sub}（list | add | remove）`);
}

/* ---------------- 通道 ---------------- */

export function setupChannel(config: AppConfig, rest: string[]): SetupOutcome {
	const [channel, ...args] = rest;
	if (!channel) throw new Error(`用法: minipibot channel <${SUPPORTED_CHANNELS.join("|")}> [pair <配对码> | --bot-id ID | --secret SECRET | --notify-chatid ID | --enable | --disable]`);
	const envFile = path.join(config.stateDir, ".env");
	const channelsPath = path.join(config.stateDir, "channels.json");
	// 配对子命令：channel wecom pair <code> —— 配对码命中后绑定发起配对请求的 userid 为管理员。
	if (args[0] === "pair") {
		const code = args[1]?.trim() ?? "";
		if (!code) throw new Error("用法: minipibot admin pair <配对码>（配对码来自用户单聊发送「配对」后 bot 回复的指令）");
		const result = completePairing(config.stateDir, code);
		if (!result) throw new Error("配对码无效或已过期；请让用户在与 bot 的单聊中重新发送「配对」获取新指令。");
		const admins = pairedAdmins(config.stateDir);
		return {
			summary: `${ICON.ok} 配对成功：userid ${result.userid} 已成为管理员（无需重启；用户下一条消息自动按管理员处理）。\n已配对管理员：${admins.join(", ") || "（无）"}（与 MINIPIBOT_ADMIN_USERIDS 取并集）`,
		};
	}
	const fieldFlags = ["--bot-id", "--secret", "--notify-chatid", "--enable", "--disable"];
	const unknown = args.find((a) => a.startsWith("--") && !fieldFlags.includes(a));
	if (unknown) throw new Error(`未知 channel 参数: ${unknown}`);
	if (!args.length) return showChannel(channelsPath, envFile, channel);
	return setChannel(channelsPath, envFile, channel, {
		botId: flagValue(args, "--bot-id") || undefined,
		secret: flagValue(args, "--secret") || undefined,
		notifyChatid: flagValue(args, "--notify-chatid") || undefined,
		...(args.includes("--enable") ? { enabled: true } : {}),
		...(args.includes("--disable") ? { enabled: false } : {}),
	});
}

/* ---------------- config.json 运营配置（R4.4；自 setup-cli.ts 迁入） ---------------- */

/** 可设置的运营键白名单（点路径 → 段.键 / 段.子段.键）；未知键拒绝（防误写运行段）。 */
export const SETTABLE_KEYS = new Set([
	"approval.mode", "approval.ttlMs", "approval.reviewer", "approval.sideEffects", "approval.resume",
	"approval.readonlyAuto", "approval.pendingMax", "approval.waitLimit", "approval.cardRatePerMin",
	"bash.allowlist",
	"session.idleTtlMs", "session.turnTimeoutMs", "session.codingTimeoutMs", "session.queueMax", "session.retentionDays", "session.compactionReserveTokens",
	"tools.codemode",
	"tmp.cleanup", "tmp.days", "tmp.hour", "tmp.maxTotalMiB",
	"limits.toolCallLimit", "limits.toolResultMaxChars",
	"reflection.enabled", "reflection.turns", "reflection.toolCalls", "reflection.traceCooldownMin",
	"reflection.dailyProposals", "reflection.skipCooldownHours", "reflection.taskReflection",
	"review.afterCoding",
	"update.preserveDevDependencies",
	"memory.router", "memory.routerModel",
	"codingTasks.retentionDays", "codingTasks.maxPerChat",
	"codingExperience.enabled", "codingExperience.retentionDays", "codingExperience.maxPerProject",
	"orca.bridgeEnabled", "orca.bin", "orca.userDataPath", "orca.bridgePollMs",
	"orca.bridgeActivePollMs", "orca.bridgeNotifyChatid", "orca.bridgeTerminalHandle", "orca.preflight",
	"task.notifyEnabled", "task.notifyChatid", "task.heartbeatMinutes", "task.stallMinutes",
	"delete.trash.enabled", "delete.trash.retentionDays", "delete.trash.maxTotalMiB", "delete.trash.roots",
	"selfRepair.enabled", "selfRepair.timeoutMs", "selfRepair.bootTimeoutS",
	"selfRepair.reviewTtlMs", "selfRepair.dailyQuota", "selfRepair.cooldownDays",
	"selfRepair.maxPerFingerprint", "selfRepair.verifyTimeoutS", "selfRepair.strictProtectedDeny",
	// media 段（多模型自适应切换 2026-12：生图计费门与额度；provider/apiKeyEnv 等同段键）
	"media.enabled", "media.provider", "media.apiKeyEnv", "media.timeoutMs",
	"media.maxConcurrentPerProvider", "media.maxCostPerActionUsd", "media.maxActionsPerDay",
	"media.maxUploadBytes", "media.voiceTranscribe", "media.generateApproval",
	// gateway 段（非凭据配置项；*token* 键由 validateConfigObject 严格拒绝写盘）
	"gateway.a2aServerPort", "gateway.a2aServerBind", "gateway.a2aPublicUrl",
	"gateway.mcpServerPort", "gateway.mcpServerBind",
	"gateway.maxConcurrency", "gateway.rateLimit", "gateway.requestTimeoutMs",
	"gateway.skills", "gateway.a2aSkills", "gateway.mcpSkills", "gateway.allowedOrigins", "gateway.exposePrompts",
]);

export const HOT_KEYS = "bash.allowlist, tmp.cleanup, tmp.days, tmp.hour, tmp.maxTotalMiB, limits.toolCallLimit, limits.toolResultMaxChars, reflection.enabled, reflection.turns, reflection.toolCalls, reflection.traceCooldownMin, reflection.dailyProposals, reflection.skipCooldownHours, approval.resume, approval.readonlyAuto, orca.preflight";

export function parseConfigValue(raw: string): unknown {
	const text = raw.trim();
	if (text === "true" || text === "false") return text === "true";
	if (/^-?\d+(?:\.\d+)?$/.test(text)) {
		const n = Number(text);
		if (Number.isFinite(n)) return n;
	}
	if (text.startsWith("[") || text.startsWith("{")) {
		try { return JSON.parse(text); } catch { /* 保留原文 */ }
	}
	return text;
}

export function setConfigKey(config: AppConfig, dotted: string, value: unknown): SetupOutcome {
	if (!SETTABLE_KEYS.has(dotted)) {
		throw new Error(`不可设置的键：${dotted}（可设：${[...SETTABLE_KEYS].join(", ")}）`);
	}
	const parts = dotted.split(".");
	const section = parts[0];
	const rest = parts.slice(1);
	if (!section || !rest.length) throw new Error(`不可设置的键：${dotted}（可设：${[...SETTABLE_KEYS].join(", ")}）`);
	updateRuntimeSection(config.stateDir, section, (current) => {
		const base = current && typeof current === "object" && !Array.isArray(current) ? { ...(current as Record<string, unknown>) } : {};
		if (rest.length === 1) {
			base[rest[0]!] = value;
			return base;
		}
		const subKey = rest[0]!;
		const leafKey = rest[1]!;
		const existingSub = base[subKey];
		const sub = existingSub && typeof existingSub === "object" && !Array.isArray(existingSub)
			? { ...(existingSub as Record<string, unknown>) } : {};
		sub[leafKey] = value;
		base[subKey] = sub;
		return base;
	});
	return { summary: `已设置 ${dotted} = ${JSON.stringify(value)}（写入 config.json；热键 60s 内生效，其余需重启）。` };
}

export function unsetConfigKey(config: AppConfig, dotted: string): SetupOutcome {
	if (!SETTABLE_KEYS.has(dotted)) throw new Error(`不可操作的键：${dotted}`);
	const parts = dotted.split(".");
	const section = parts[0];
	const rest = parts.slice(1);
	if (!section || !rest.length) throw new Error(`不可操作的键：${dotted}`);
	return updateConfigJson(config.stateDir, (doc, save) => {
		const current = doc[section] as Record<string, unknown> | undefined;
		if (rest.length === 1) {
			if (!current || !Object.hasOwn(current, rest[0]!)) return { summary: `config.json 中没有 ${dotted}（当前即默认值）。` };
			delete current[rest[0]!];
			save();
			return { summary: `已移除 ${dotted}（回落 env/内置默认）。` };
		}
		const sub = current?.[rest[0]!] as Record<string, unknown> | undefined;
		if (!sub || !Object.hasOwn(sub, rest[1]!)) return { summary: `config.json 中没有 ${dotted}（当前即默认值）。` };
		delete sub[rest[1]!];
		save();
		return { summary: `已移除 ${dotted}（回落 env/内置默认）。` };
	});
}

export function getConfigKey(config: AppConfig, dotted: string): unknown {
	let node: unknown = (() => {
		try { return readConfigJson(config.stateDir); } catch { return {}; }
	})();
	for (const part of dotted.split(".")) {
		if (node && typeof node === "object" && part in (node as Record<string, unknown>)) {
			node = (node as Record<string, unknown>)[part];
		} else return undefined;
	}
	return node;
}

function showRuntimeConfig(config: AppConfig): SetupOutcome {
	const doc = readConfigJson(config.stateDir);
	const summary = Object.keys(doc).length
		? JSON.stringify(doc, null, "	")
		: "（config.json 尚不存在——全部使用 env/内置默认值）";
	return { summary: [
		"<stateDir>/config.json 内容：",
		summary,
		"",
		`热加载键（60s 内生效，env 显式设置时 env 优先）：${HOT_KEYS}`,
		"其余键（approval.mode、models.*、session.*、通道凭据等）需重启生效。",
		"优先级：真实环境变量 > .env > config.json > 内置默认。",
	].join("\n") };
}

function setupConfig(config: AppConfig, rest: string[]): SetupOutcome {
	const [mode, key] = rest;
	if (!mode || mode === "--show") return showRuntimeConfig(config);
	if (mode === "--set") {
		if (!key || rest.length < 3) throw new Error("用法: minipibot config set <k> <v>（点路径键如 bash.allowlist）");
		const parsed = parseConfigValue(rest.slice(2).join(" "));
		return setConfigKey(config, key, parsed);
	}
	if (mode === "--unset") {
		if (!key) throw new Error("用法: minipibot config unset <k>");
		return unsetConfigKey(config, key);
	}
	throw new Error(`未知 setup config 参数: ${mode}（可用 --show / --set / --unset）`);
}

/* ================= R4.1：workspace 管理 ================= */

const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export function readWorkspaces(stateDir: string): Record<string, string> {
	const file = path.join(stateDir, "workspaces.json");
	try {
		const data = JSON.parse(fs.readFileSync(file, "utf8")) as { workspaces?: Record<string, string> };
		return data.workspaces && typeof data.workspaces === "object" ? { ...data.workspaces } : {};
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
		throw err;
	}
}

function writeWorkspaces(stateDir: string, workspaces: Record<string, string>): void {
	fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	// F35（BRD-048）：改走项目原子写单点（tmp + rename，0600）——裸 writeFileSync 直写
	// 在写盘中断时留下截断 JSON 并破坏既有登记（其余状态文件均为原子写，此处是例外）。
	writeJsonAtomic(path.join(stateDir, "workspaces.json"), { workspaces });
}

/** 全量安全校验后登记工作区（与 CodingWorkspace 同口径：绝对路径/realpath/不覆盖 HOME 与 stateDir/不嵌套/保留名）。 */
export function workspaceAdd(config: AppConfig, alias: string, location: string): string {
	if (!ALIAS_RE.test(alias) || alias === "scratch") throw new Error("工作区别名须为字母/数字/连字符/下划线且不等于保留名 scratch");
	if (!path.isAbsolute(location)) throw new Error("工作区路径必须为绝对路径");
	const real = fs.realpathSync(location);
	if (!fs.statSync(real).isDirectory()) throw new Error(`不是目录: ${real}`);
	const home = fs.realpathSync(os.homedir());
	const stateDir = fs.realpathSync(config.stateDir);
	if (containsPath(home, real)) throw new Error("工作区不得位于 $HOME 之内（防逃逸）");
	if (containsPath(stateDir, real)) throw new Error("工作区不得位于 stateDir 之内");
	const listed = readWorkspaces(config.stateDir);
	for (const [a, p] of Object.entries(listed)) {
		let root: string;
		try { root = fs.realpathSync(p); } catch { continue; }
		if (containsPath(root, real) || containsPath(real, root)) {
			throw new Error(`与既有工作区 ${a}（${root}）互相嵌套——工作区之间不得包含`);
		}
	}
	listed[alias] = real;
	writeWorkspaces(config.stateDir, listed);
	return `已登记工作区 ${alias} → ${real}`;
}

export function workspaceRemove(config: AppConfig, alias: string): string {
	const listed = readWorkspaces(config.stateDir);
	if (!Object.hasOwn(listed, alias)) throw new Error(`工作区未配置: ${alias}（可用: ${Object.keys(listed).join("、") || "（无）"}）`);
	delete listed[alias];
	writeWorkspaces(config.stateDir, listed);
	return `已移除工作区 ${alias}（目录文件不受影响）。`;
}

export function workspaceList(config: AppConfig): Array<{ alias: string; path: string; note: string }> {
	const listed = readWorkspaces(config.stateDir);
	const rows = [{ alias: "scratch", path: "<stateDir>/tmp/coding/<scope>", note: "内置暂存" }];
	for (const [a, p] of Object.entries(listed)) {
		let note = "";
		try { note = fs.realpathSync(p) === p ? "" : "路径已漂移"; } catch { note = "目录不存在"; }
		rows.push({ alias: a, path: p, note });
	}
	return rows;
}

/* ================= R4.2：sandbox 查看/撤销 ================= */

export function sandboxMounts(config: AppConfig): { staticMounts: Array<{ sandbox: string; host: string; mode: string }>; grants: Array<{ host: string; mode: string; at: number }> } {
	const cfg = loadSandboxConfig(config.stateDir, { repoDir: config.repoDir, sensitivePatterns: config.sensitivePatterns });
	const staticMounts = [
		...cfg.ro.map((m) => ({ sandbox: m.sandbox, host: m.host, mode: "ro" })),
		...cfg.rw.map((m) => ({ sandbox: m.sandbox, host: m.host, mode: "rw" })),
	];
	let grants: Array<{ host: string; mode: string; at: number }> = [];
	try {
		const doc = readConfigJson(config.stateDir) as { sandbox?: { grants?: Array<{ host: string; mode: string; at: number }> } };
		grants = Array.isArray(doc.sandbox?.grants) ? doc.sandbox.grants : [];
	} catch { /* config.json 不存在 = 无永久授权 */ }
	return { staticMounts, grants };
}

export function sandboxRevoke(config: AppConfig, target: string): string {
	const normalized = path.resolve(target);
	return updateConfigJson(config.stateDir, (doc, save) => {
		const section = (doc.sandbox ?? {}) as { grants?: Array<{ host: string; mode: string; at: number }> };
		const grants = section.grants ?? [];
		const remaining = grants.filter((g) => g.host !== target && g.host !== normalized);
		if (remaining.length === grants.length) throw new Error(`没有命中 ${target} 的永久挂载授权（minipibot sandbox mounts 查看）`);
		section.grants = remaining;
		doc.sandbox = section;
		save();
		return `已撤销永久挂载授权：${target}（${grants.length - remaining.length} 条；运行中会话的已生效挂载不受追溯）。`;
	});
}

/* ================= R4.3：admin 管理 ================= */

export function adminList(config: AppConfig): Array<{ userid: string; source: string }> {
	const merged = new Map<string, Set<string>>();
	for (const a of config.adminUserids) merged.set(a, new Set(["env"]));
	for (const a of pairedAdmins(config.stateDir)) {
		if (merged.has(a)) merged.get(a)!.add("pairings");
		else merged.set(a, new Set(["pairings"]));
	}
	return [...merged.entries()].map(([userid, sources]) => ({ userid, source: [...sources].join(" + ") }));
}

/** 从 config.json pairing.admins 移除已配对管理员（env 配置的不可移除——改 MINIPIBOT_ADMIN_USERIDS）。 */
export function adminRemove(stateDir: string, userid: string): string {
	const removed = removePairedAdmin(stateDir, userid);
	if (!removed) throw new Error(`已配对管理员中没有 ${userid}（env 配置的管理员请改 MINIPIBOT_ADMIN_USERIDS）`);
	return `已移除已配对管理员 ${userid}（动态生效，无需重启）。`;
}

/* ================= 命令对象 ================= */

/** setup 兼容入口（R2.4：旧语法 100% 保留）。交互终端（TTY）下无参数或 `wizard` 子命令
 *  进入分步配置向导（provider/模型/角色键）；非 TTY / --json 保持一次性命令行为（脚本兼容）。 */
export const setupCommand: CliCommand = {
	name: "setup",
	summary: "兼容入口：模型/通道/任务/钩子/项目/A2A/ACP/config 配置（TTY 直接运行进入分步向导）",
	usage: "[wizard | --set <provider> <modelId> | --add-provider <name> | --add-model <provider> <modelId> | --import-models <文件> | --remove <provider> | job|hook|channel|config|project|gateway|a2a|acp ...]",
	run: async (ctx) => {
		const interactive = ctx.io.isTTY && !ctx.flags.json && (ctx.args.length === 0 || ctx.args[0] === "wizard");
		if (interactive) {
			const { runSetupWizard } = await import("../setup-wizard.ts");
			return runSetupWizard(ctx);
		}
		if (ctx.args[0] === "wizard") {
			const out = new Out(ctx.io, ctx.flags);
			return out.error("setup wizard 需要交互终端（TTY）；非交互环境请用 --set / --add-provider / --add-model / --import-models 或一级名词命令", EXIT.usage);
		}
		return runDomain(ctx, "setup", (config, args) => dispatchSetup(config, args));
	},
};

/** 「名词 动词」域命令的统一包装：文本/JSON 双输出、用法错误映射退出码 2。 */
function runDomain(ctx: CliContext, name: string, dispatch: (config: AppConfig, args: string[]) => SetupOutcome): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	try {
		const result = dispatch(ctx.config, ctx.args);
		if (ctx.flags.json) return Promise.resolve(out.json({ summary: result.summary }));
		out.line(result.summary);
		return Promise.resolve(EXIT.ok);
	} catch (err) {
		const message = (err as Error).message;
		return Promise.resolve(out.error(`${name} 失败: ${message}`, message.startsWith("用法:") || message.startsWith("未知") ? EXIT.usage : EXIT.error));
	}
}

/**
 * F22（BRD-046）：--notify 退出收口缝。结果/错误已先行输出、退出码已结算，此处先排空
 * stdout（管道写是异步 flush，硬退出会截断已打印内容；上限兜底防对端不读悬挂）再硬退出
 * ——WeCom SDK 长连 socket 不阻塞 CLI 退出的既有诉求保持。
 */
export async function drainCliOutput(
	streams: Array<{ writableNeedDrain: boolean; once(ev: string, listener: () => void): unknown }> = [process.stdout, process.stderr],
	limitMs = 1_000,
): Promise<void> {
	const pending = streams.filter((s) => s.writableNeedDrain);
	if (!pending.length) return;
	await new Promise<void>((resolve) => {
		let left = pending.length;
		const timer = setTimeout(resolve, limitMs);
		timer.unref?.();
		for (const s of pending) {
			s.once("drain", () => {
				left -= 1;
				if (left <= 0) { clearTimeout(timer); resolve(); }
			});
		}
	});
}

export async function exitAfterJobNotify(exitCode: number, exit: (code: number) => void = (code) => process.exit(code)): Promise<number> {
	await drainCliOutput();
	exit(exitCode);
	return exitCode;
}

/** R6.5 `job run` 异步包装：runJobNow 加载 ModelRuntime（heavy 语义），输出同 runDomain 口径。
 *  F22（BRD-046）：结果/错误先行输出、退出码先结算（catch 非零），--notify 硬退出收口
 *  在输出与退出码之后——原 runJobNow finally process.exit 使结果不打印、错误被吞、退出码恒 0。 */
async function runJobRun(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const notify = ctx.args.includes("--notify");
	let exitCode: number = EXIT.ok;
	try {
		const name = ctx.args.slice(1).find((a) => !a.startsWith("--"));
		const result = await runJobNow(ctx.config, name, notify);
		if (ctx.flags.json) exitCode = out.json({ summary: result.summary });
		else out.line(result.summary);
	} catch (err) {
		const message = (err as Error).message;
		exitCode = out.error(`job 失败: ${message}`, message.startsWith("用法:") ? EXIT.usage : EXIT.error);
	} finally {
		// F22：notify 时输出已落、退出码已定——排空 stdout 后硬退出（socket 不阻塞退出）。
		if (notify) await exitAfterJobNotify(exitCode);
	}
	return exitCode;
}

export const commands: CliCommand[] = [
	{
		name: "model",
		summary: "模型目录管理（models.json + 生效列表 + 角色键）",
		usage: "[list | set <p> <m> | set-vision <p>/<m> | set-image <p>/<m> | set-fallback <p>/<m> | set-review <p>/<m> | clear-vision | clear-image | clear-fallback | clear-review | add-provider <n> | add-model <p> <m> | import <文件> | remove <p>]",
		run: (ctx) => runDomain(ctx, "model", (config, args) => {
			const [verb, ...rest] = args;
			const map: Record<string, string> = { set: "--set", "add-provider": "--add-provider", "add-model": "--add-model", import: "--import-models", remove: "--remove" };
			if (!verb || verb === "list") return listModels(config.modelsJsonPath);
			// 角色化模型键（多模型自适应切换 + 故障转移 + BRD-026 评审）：vision=图片理解 / imageGen=图片生成 / fallback=故障转移 / review=独立代码评审；写 config.json models 段，重启生效。
			const role = ({
				"set-vision": "vision", "set-image": "imageGen", "set-fallback": "fallback", "set-review": "review",
				"clear-vision": "vision", "clear-image": "imageGen", "clear-fallback": "fallback", "clear-review": "review",
			} as const)[verb];
			if (role && verb.startsWith("set-")) {
				const [key] = rest.filter((s) => !s.startsWith("--"));
				if (!key) throw new Error(`用法: minipibot model ${verb} <provider>/<modelId>`);
				const sep = key.indexOf("/");
				if (sep <= 0) throw new Error(`用法: minipibot model ${verb} <provider>/<modelId>（键必须是 provider/modelId 形式，收到: ${key}）`);
				return setRoleModel(config.stateDir, role, config.modelsJsonPath, key.slice(0, sep), key.slice(sep + 1));
			}
			if (role && verb.startsWith("clear-")) return clearRoleModel(config.stateDir, role);
			const mode = map[verb];
			if (!mode) throw new Error(`未知 model 子命令: ${verb}（list | set | set-vision | set-image | set-fallback | set-review | clear-vision | clear-image | clear-fallback | clear-review | add-provider | add-model | import | remove）`);
			return setupModel(config, rest, mode);
		}),
	},
	{ name: "channel", summary: "通道配置（企微智能机器人凭据/开关/配对）", usage: `<${SUPPORTED_CHANNELS.join("|")}> [pair <配对码> | --bot-id ID | --secret SECRET | --notify-chatid ID | --enable | --disable]`, run: (ctx) => runDomain(ctx, "channel", setupChannel) },
	{ name: "job", summary: "定时任务管理（run 手动试跑会加载模型运行时）", usage: "[list | add <name> --every <间隔> --prompt <文本> | remove <name> | run <name> [--notify]]", run: (ctx) => ctx.args[0] === "run" ? runJobRun(ctx) : runDomain(ctx, "job", setupJob) },
	{ name: "hook", summary: "钩子管理（hooks.json；改完即生效）", usage: "[list | add <id> --event <事件> (--cmd <程序> | --url <https://…>) | remove <id>]", run: (ctx) => runDomain(ctx, "hook", setupHook) },
	{
		name: "config",
		summary: "config.json 运营配置（热加载键见 show）",
		usage: "[show | get <k> | set <k> <v> | unset <k>]",
		run: (ctx) => runDomain(ctx, "config", (config, args) => {
			const [verb, key, ...valueRest] = args;
			if (!verb || verb === "show") return setupConfig(config, ["--show"]);
			if (verb === "get") {
				if (!key) throw new Error("用法: minipibot config get <k>");
				const value = getConfigKey(config, key);
				return { summary: value === undefined ? `（${key} 未在 config.json 设置——当前为 env/内置默认值）` : `${key} = ${JSON.stringify(value)}` };
			}
			if (verb === "set") {
				if (!key || !valueRest.length) throw new Error("用法: minipibot config set <k> <v>");
				return setupConfig(config, ["--set", key, ...valueRest]);
			}
			if (verb === "unset") {
				if (!key) throw new Error("用法: minipibot config unset <k>");
				return setupConfig(config, ["--unset", key]);
			}
			throw new Error(`未知 config 子命令: ${verb}（show | get | set | unset）`);
		}),
	},
	{ name: "project", summary: "自修项目注册表管理（BRD-012）", usage: "[list | add | show | remove]", run: (ctx) => runDomain(ctx, "project", setupProject) },
	{
		name: "workspace",
		summary: "编码工作区管理（workspaces.json；全量安全校验）",
		usage: "[list | add <别名> <绝对路径> | remove <别名>]",
		run: async (ctx) => {
			const out = new Out(ctx.io, ctx.flags);
			const [verb, alias, location] = ctx.args;
			try {
				if (!verb || verb === "list") {
					const rows = workspaceList(ctx.config);
					return out.json(rows, renderRows(rows.map((r) => [r.alias, `${r.path}${r.note ? `（${r.note}）` : ""}`])));
				}
				if (verb === "add") {
					if (!alias || !location) throw new Error("用法: minipibot workspace add <别名> <绝对路径>");
					return finishSimple(out, ctx, workspaceAdd(ctx.config, alias, location));
				}
				if (verb === "remove") {
					if (!alias) throw new Error("用法: minipibot workspace remove <别名>");
					return finishSimple(out, ctx, workspaceRemove(ctx.config, alias));
				}
				throw new Error("用法: minipibot workspace [list | add <别名> <绝对路径> | remove <别名>]");
			} catch (err) {
				const message = (err as Error).message;
				return out.error(`workspace 失败: ${message}`, message.startsWith("用法:") ? EXIT.usage : EXIT.error);
			}
		},
	},
	{
		name: "sandbox",
		summary: "编码沙箱查看与永久授权撤销（BRD-004）",
		usage: "[status | mounts | revoke <路径>]",
		run: async (ctx) => {
			const out = new Out(ctx.io, ctx.flags);
			const [verb, target] = ctx.args;
			try {
				if (!verb || verb === "status") {
					const line = sandboxStatusLine(ctx.config);
					const caps = sandboxCapabilities(ctx.config);
					return out.json({ status: line, capabilities: caps }, `${line}${caps.summary ? `\n${caps.summary}` : ""}`);
				}
				if (verb === "mounts") {
					const payload = sandboxMounts(ctx.config);
					const rows: Array<[string, string]> = [
						...payload.staticMounts.map((m) => [m.sandbox, `${m.host} (${m.mode})`] as [string, string]),
						...payload.grants.map((g) => ["grant", `${g.host} (${g.mode}, ${new Date(g.at).toISOString()})`] as [string, string]),
					];
					return out.json(payload, rows.length ? renderRows(rows) : "（无静态挂载与永久授权）");
				}
				if (verb === "revoke") {
					if (!target) throw new Error("用法: minipibot sandbox revoke <路径>");
					if (!await confirmDestructive(ctx, `撤销挂载授权 ${target}`)) return EXIT.usage;
					return finishSimple(out, ctx, sandboxRevoke(ctx.config, target));
				}
				throw new Error("用法: minipibot sandbox [status | mounts | revoke <路径>]");
			} catch (err) {
				const message = (err as Error).message;
				return out.error(`sandbox 失败: ${message}`, message.startsWith("用法:") ? EXIT.usage : EXIT.error);
			}
		},
	},
	{
		name: "admin",
		summary: "管理员查看/配对/移除（env ∪ pairings.json 动态并集）",
		usage: "[list | pair <配对码> | remove <userid>]",
		run: async (ctx) => {
			const out = new Out(ctx.io, ctx.flags);
			const [verb, arg] = ctx.args;
			try {
				if (!verb || verb === "list") {
					const admins = adminList(ctx.config);
					return out.json({ admins }, admins.length ? renderRows(admins.map((a) => [a.userid, a.source])) : "（无管理员——单聊发送「配对」后用 minipibot admin pair <码> 完成）");
				}
				if (verb === "pair") {
					if (!arg) throw new Error("用法: minipibot admin pair <配对码>");
					const result = setupChannel(ctx.config, ["wecom", "pair", arg]);
					return out.json({ summary: result.summary }, result.summary);
				}
				if (verb === "remove") {
					if (!arg) throw new Error("用法: minipibot admin remove <userid>");
					if (!await confirmDestructive(ctx, `移除管理员 ${arg}`)) return EXIT.usage;
					return finishSimple(out, ctx, adminRemove(ctx.config.stateDir, arg));
				}
				throw new Error("用法: minipibot admin [list | pair <配对码> | remove <userid>]");
			} catch (err) {
				const message = (err as Error).message;
				return out.error(`admin 失败: ${message}`, message.startsWith("用法:") ? EXIT.usage : EXIT.error);
			}
		},
	},
	setupCommand,
];

function finishSimple(out: Out, _ctx: CliContext, summary: string): number {
	return out.json({ summary }, summary);
}
