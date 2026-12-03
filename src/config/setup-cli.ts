import path from "node:path";
import type { AppConfig } from "./config.ts";
import { addHook, hooksPath, listHooks, removeHook, type HookEvent } from "../ops/hooks.ts";
import { completePairing, pairedAdmins } from "./pairing.ts";
import { readConfigJson, writeConfigJson } from "./runtime-config.ts";
import { setupProject } from "./setup-project.ts";
import { gatewaySummary } from "../gateway/describe.ts";
import {
	addJob,
	addProvider,
	copyModelsJson,
	enableModel,
	enabledModelsPath,
	ensureModel,
	listJobs,
	listModels,
	parseInterval,
	removeJob,
	removeProvider,
	setChannel,
	setModel,
	showChannel,
} from "./setup.ts";

/**
 * `minipibot setup` 子命令分发 —— 从 cli.ts 抽出：CLI 入口只做编排，
 * 每个子域（模型 / 任务 / 钩子 / 通道）一个函数，便于单独测试与维护。
 */

/** setup 各子命令的返回：统一只有一段可打印的摘要。 */
interface SetupOutcome {
	summary: string;
}

/** 入口：执行 setup 子命令，返回进程退出码（0 成功 / 1 失败）。 */
export function runSetupCommand(config: AppConfig, argv: string[]): number {
	try {
		console.log(dispatchSetup(config, argv).summary);
		return 0;
	} catch (err) {
		console.error(`setup 失败: ${(err as Error).message}`);
		return 1;
	}
}

/** 按首个参数分发到各子域处理器。 */
function dispatchSetup(config: AppConfig, argv: string[]): SetupOutcome {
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
			// BRD-015：Gateway 查看视图（监听/名单/接入示例；只读——token 仅经 env 提供无需写盘）。
			return { summary: gatewaySummary(config) };
		default:
			throw new Error(`未知 setup 参数: ${flag}（见 minipibot help）`);
	}
}

/** 取 `--name value` 形式的参数值。 */
function flagValue(args: string[], name: string): string {
	const i = args.indexOf(name);
	return i >= 0 ? (args[i + 1] ?? "") : "";
}

/* ---------------- 模型目录 ---------------- */

/** 模型子命令：--set / --add-provider / --add-model / --copy-global / --remove。 */
function setupModel(config: AppConfig, rest: string[], mode: string): SetupOutcome {
	const target = config.modelsJsonPath;
	const name = rest.find((s) => !s.startsWith("--"));
	if (mode === "--set") {
		const [provider, modelId] = rest.filter((s) => !s.startsWith("--"));
		if (!provider || !modelId) throw new Error("用法: minipibot setup --set <provider> <modelId> [--base-url URL] [--api-key KEY]");
		const result = setModel(target, path.join(config.stateDir, "env"), provider, modelId, {
			baseUrl: flagValue(rest, "--base-url") || undefined,
			apiKey: flagValue(rest, "--api-key") || undefined,
		});
		// 显式设置 = 生效（/models、/model 的列表来源）。
		enableModel(config.stateDir, provider, modelId);
		return result;
	}
	if (mode === "--add-provider") {
		if (!name) throw new Error("用法: minipibot setup --add-provider <name> [--base-url URL] [--api-key KEY] [--api openai-completions]");
		return addProvider(target, name, {
			baseUrl: flagValue(rest, "--base-url") || undefined,
			apiKey: flagValue(rest, "--api-key") || undefined,
			api: flagValue(rest, "--api") || undefined,
		});
	}
	if (mode === "--add-model") {
		const [provider, modelId] = rest.filter((s) => !s.startsWith("--"));
		if (!provider || !modelId) throw new Error("用法: minipibot setup --add-model <provider> <modelId>");
		const result = ensureModel(target, provider, modelId);
		// 显式添加 = 生效；copy-global 复制的目录条目不自动生效（运营者按需 --add-model）。
		enableModel(config.stateDir, provider, modelId);
		return result;
	}
	if (mode === "--import-models") {
		if (!name) throw new Error("用法: minipibot setup --import-models <文件> [--overwrite]");
		return copyModelsJson(path.resolve(name), target, { overwrite: rest.includes("--overwrite") });
	}
	if (!name) throw new Error("用法: minipibot setup --remove <provider>");
	return removeProvider(target, name);
}

/* ---------------- 定时任务 ---------------- */

/** 任务子命令：list / add / remove。 */
function setupJob(config: AppConfig, rest: string[]): SetupOutcome {
	const [sub, ...args] = rest;
	const jobsPath = path.join(config.stateDir, "jobs.json");
	if (!sub || sub === "list") return listJobs(jobsPath);
	if (sub === "add") {
		const name = args[0];
		const rawInterval = flagValue(args, "--every");
		const prompt = flagValue(args, "--prompt");
		if (!name || !rawInterval || !prompt) {
			throw new Error("用法: minipibot setup job add <name> --every <1h|30m|90s|ms> --prompt <文本>（注意：定时任务会话无编码工具，不支持编码任务；prompt 应为查询/汇总/推送类提示词，需编码产出请维护脚本走 run_adopted_skill）");
		}
		const intervalMs = parseInterval(rawInterval);
		if (intervalMs === null) throw new Error(`无效的时间间隔: "${rawInterval}"（示例: 30s / 15m / 1h / 60000ms）`);
		return addJob(jobsPath, name, intervalMs, prompt);
	}
	if (sub === "remove") {
		const name = args.find((a) => !a.startsWith("--"));
		if (!name) throw new Error("用法: minipibot setup job remove <name>");
		return removeJob(jobsPath, name);
	}
	throw new Error(`未知 job 子命令: ${sub}（见 minipibot help）`);
}

/* ---------------- 钩子 ---------------- */

/**
 * 钩子子命令：list / add / remove。
 * 钩子只由运营者在本机配置（信任边界同 systemd unit）；聊天文本永不进入命令行。
 */
function setupHook(config: AppConfig, rest: string[]): SetupOutcome {
	const [sub, ...args] = rest;
	const hookFile = hooksPath(config.stateDir);
	if (!sub || sub === "list") return listHooks(hookFile);
	if (sub === "add") {
		const id = args[0];
		const event = flagValue(args, "--event") as HookEvent;
		const url = flagValue(args, "--url");
		// --cmd 之后的非 -- 开头参数作为 argv 追加（不经 shell，无转义歧义）。
		const cmdIdx = args.indexOf("--cmd");
		const argv = cmdIdx >= 0
			? [args[cmdIdx + 1] ?? "", ...args.slice(cmdIdx + 2).filter((a) => !a.startsWith("--"))]
			: [];
		if (!id) throw new Error("用法: minipibot setup hook add <id> --event <message|turn_end|command> (--cmd <program> | --url <https://…>)");
		if (argv[0]) return addHook(hookFile, { id, event, type: "command", argv });
		if (url) return addHook(hookFile, { id, event, type: "webhook", url });
		throw new Error("需要 --cmd <program> 或 --url <https://…>");
	}
	if (sub === "remove") {
		const id = args.find((a) => !a.startsWith("--"));
		if (!id) throw new Error("用法: minipibot setup hook remove <id>");
		return removeHook(hookFile, id);
	}
	throw new Error(`未知 hook 子命令: ${sub}（见 minipibot help）`);
}

/* ---------------- 通道 ---------------- */

/** 通道子命令：setup channel <wecom> [pair <配对码>] [字段参数]（无参数则查看当前配置）。 */
function setupChannel(config: AppConfig, rest: string[]): SetupOutcome {
	const [channel, ...args] = rest;
	if (!channel) throw new Error("用法: minipibot setup channel <wecom> [pair <配对码> | --bot-id ID | --secret SECRET | --notify-chatid ID | --enable | --disable]");
	const envFile = path.join(config.stateDir, "env");
	const channelsPath = path.join(config.stateDir, "channels.json");
	// 配对子命令：setup channel wecom pair <code> —— 配对码命中后绑定发起配对请求的
	// WeCom userid 为管理员（pairings.json，与 MINIPIBOT_ADMIN_USERIDS 取并集，动态生效）。
	if (args[0] === "pair") {
		const code = args[1]?.trim() ?? "";
		if (!code) throw new Error("用法: minipibot setup channel wecom pair <配对码>（配对码来自用户单聊发送「配对」后 bot 回复的指令）");
		const result = completePairing(config.stateDir, code);
		if (!result) throw new Error("配对码无效或已过期；请让用户在与 bot 的单聊中重新发送「配对」获取新指令。");
		const admins = pairedAdmins(config.stateDir);
		return {
			summary: `✅ 配对成功：userid ${result.userid} 已成为管理员（无需重启；用户下一条消息自动按管理员处理，发送 /new 立即切换）。\n已配对管理员：${admins.join(", ") || "（无）"}（与 MINIPIBOT_ADMIN_USERIDS 取并集）`,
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


/* ---------------- BRD-006 R6：config.json 运营配置 ---------------- */

/** setup config [--show | --set <k> <v> | --unset <k>]：点路径键（如 bash.allowlist）。 */
function setupConfig(config: AppConfig, rest: string[]): SetupOutcome {
	const [mode, key, value] = rest;
	if (!mode || mode === "--show") return showRuntimeConfig(config);
	if (mode === "--set") {
		if (!key) throw new Error("用法: setup config --set <k> <v>（点路径键如 bash.allowlist）");
		const parsed = parseConfigValue(rest.slice(2).join(" "));
		return setConfigKey(config, key, parsed);
	}
	if (mode === "--unset") {
		if (!key) throw new Error("用法: setup config --unset <k>");
		return unsetConfigKey(config, key);
	}
	throw new Error(`未知 setup config 参数: ${mode}（可用 --show / --set / --unset）`);
}

/** 展示 config.json 全文 + 分层生效值（env 优先级提示）。 */
function showRuntimeConfig(config: AppConfig): SetupOutcome {
	const doc = readConfigJson(config.stateDir);
	const summary = Object.keys(doc).length
		? JSON.stringify(doc, null, "	")
		: "（config.json 尚不存在——全部使用 env/内置默认值）";
	const hot = [
		"bash.allowlist", "tmp.cleanup", "tmp.days", "tmp.hour",
		"limits.toolCallLimit", "limits.toolResultMaxChars", "reflection.enabled", "reflection.turns",
	].join(", ");
	return { summary: [
		`<stateDir>/config.json 内容：`,
		summary,
		"",
		`热加载键（60s 内生效，env 显式设置时 env 优先）：${hot}`,
		"其余键（approval.mode、models.*、session.*、通道凭据等）需重启生效。",
		"优先级：真实环境变量 > .env > config.json > 内置默认。",
	].join("\n") };
}

/** 值解析：true/false → 布尔；整数 → 数字；其余保持字符串（数组用 JSON）。 */
function parseConfigValue(raw: string): unknown {
	const text = raw.trim();
	if (text === "true" || text === "false") return text === "true";
	if (/^-?\d+$/.test(text)) return Number(text);
	if (text.startsWith("[") || text.startsWith("{")) {
		try { return JSON.parse(text); } catch { /* 保留原文 */ }
	}
	return text;
}

/** 可设置的运营键白名单（点路径 → 段.键）；未知键拒绝（防误写运行段）。 */
const SETTABLE_KEYS = new Set([
	"approval.mode", "approval.ttlMs", "approval.reviewer", "approval.sideEffects", "approval.resume",
	"bash.allowlist",
	"session.idleTtlMs", "session.turnTimeoutMs", "session.codingTimeoutMs", "session.queueMax",
	"tmp.cleanup", "tmp.days", "tmp.hour",
	"limits.toolCallLimit", "limits.toolResultMaxChars",
	"reflection.enabled", "reflection.turns",
	"selfRepair.enabled", "selfRepair.timeoutMs", "selfRepair.bootTimeoutS",
	"selfRepair.reviewTtlMs", "selfRepair.dailyQuota", "selfRepair.cooldownDays",
	"selfRepair.maxPerFingerprint", "selfRepair.verifyTimeoutS", "selfRepair.strictProtectedDeny",
]);

function setConfigKey(config: AppConfig, dotted: string, value: unknown): SetupOutcome {
	if (!SETTABLE_KEYS.has(dotted)) {
		throw new Error(`不可设置的键：${dotted}（可设：${[...SETTABLE_KEYS].join(", ")}）`);
	}
	const [section, key] = dotted.split(".");
	const doc = readConfigJson(config.stateDir);
	const current = (doc[section] && typeof doc[section] === "object" && !Array.isArray(doc[section])
		? { ...(doc[section] as Record<string, unknown>) } : {});
	current[key] = value;
	doc[section] = current;
	writeConfigJson(config.stateDir, doc);
	return { summary: `已设置 ${dotted} = ${JSON.stringify(value)}（写入 config.json；热键 60s 内生效，其余需重启）。` };
}

function unsetConfigKey(config: AppConfig, dotted: string): SetupOutcome {
	if (!SETTABLE_KEYS.has(dotted)) throw new Error(`不可操作的键：${dotted}`);
	const [section, key] = dotted.split(".");
	const doc = readConfigJson(config.stateDir);
	const current = (doc[section] && typeof doc[section] === "object" && !Array.isArray(doc[section])
		? (doc[section] as Record<string, unknown>) : undefined);
	if (!current || !(key in current)) return { summary: `config.json 中没有 ${dotted}（当前即默认值）。` };
	delete current[key];
	writeConfigJson(config.stateDir, doc);
	return { summary: `已移除 ${dotted}（回落 env/内置默认）。` };
}
