import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { writeJsonAtomic } from "../config/config-files.ts";
import { log } from "../infra/logger.ts";

/**
 * Hooks —— 事件驱动的扩展点（运营者配置，零代码改动扩展 bot 行为）。
 *
 * 定位：pi extension 是「进程内 JS 扩展」（要写代码、要重启）；
 * hooks 是「配置驱动的外部动作」——改 <stateDir>/hooks.json 即生效。
 *
 * 信任边界：hooks 只由运营者在本机配置，等同于编辑 systemd unit / 脚本；
 * 聊天用户输入**不会**进入命令行（只经环境变量传递），命令形态固定。
 * 失败只记日志，绝不影响对话主流程。
 */

const execFileP = promisify(execFile);

/** 可挂钩子的事件。 */
export type HookEvent = "message" | "turn_end" | "command";

export const HOOK_EVENTS: readonly HookEvent[] = ["message", "turn_end", "command"];

/** 执行外部命令的钩子（固定 argv，不经 shell）。 */
export interface CommandHook {
	id: string;
	event: HookEvent;
	type: "command";
	argv: string[];
	timeoutMs?: number;
}

/** 回调外部 HTTP 端点的钩子（POST JSON 负载）。 */
export interface WebhookHook {
	id: string;
	event: HookEvent;
	type: "webhook";
	url: string;
	method?: "POST" | "PUT";
	headers?: Record<string, string>;
	timeoutMs?: number;
}

export type Hook = CommandHook | WebhookHook;

/** 事件负载（JSON 序列化后传给钩子；文本经环境变量或请求体，不进命令行）。 */
export interface HookPayload {
	event: HookEvent;
	/** 触发文本：消息内容或命令原文。 */
	text?: string;
	/** 会话 key（`<botId>:u:<userid>` / `<botId>:g:<chatid>`）。 */
	chatKey?: string;
	isGroup?: boolean;
	/** turn_end 时的模型答复。 */
	answer?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_HOOKS = 20;
const MAX_OUTPUT = 2000;

/** hooks.json 路径（<stateDir>/hooks.json）。 */
export function hooksPath(stateDir: string): string {
	return path.join(stateDir, "hooks.json");
}

/** 读配置：缺失或非法一律按「无钩子」处理（坏文件不该让 bot 起不来）。 */
export function loadHooks(file: string): Hook[] {
	try {
		if (!fs.existsSync(file)) return [];
		const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		const list = Array.isArray(raw) ? raw : (raw as { hooks?: unknown })?.hooks;
		if (!Array.isArray(list)) return [];
		return list.filter(isHook).slice(0, MAX_HOOKS);
	} catch (err) {
		log.warn("[hooks] 配置读取失败，按无钩子处理:", (err as Error).message);
		return [];
	}
}

/** 结构校验：字段齐全且类型正确才算有效钩子。 */
function isHook(value: unknown): value is Hook {
	if (!value || typeof value !== "object") return false;
	const h = value as Record<string, unknown>;
	if (typeof h.id !== "string" || !h.id) return false;
	if (!HOOK_EVENTS.includes(h.event as HookEvent)) return false;
	if (h.type === "command") return Array.isArray(h.argv) && h.argv.every((a) => typeof a === "string") && h.argv.length > 0;
	if (h.type === "webhook") return typeof h.url === "string" && h.url.startsWith("http");
	return false;
}

/** 写配置（原子写，600 权限）。 */
export function saveHooks(file: string, hooks: Hook[]): void {
	writeJsonAtomic(file, { hooks });
}

/**
 * 触发某事件的全部钩子。
 * 逐个隔离执行：单个钩子失败/超时不影响其他钩子，也不抛出到调用方。
 */
export async function fireHooks(hooks: Hook[], payload: HookPayload): Promise<void> {
	const matched = hooks.filter((h) => h.event === payload.event);
	if (!matched.length) return;
	await Promise.all(matched.map((hook) => runHook(hook, payload)));
}

/** 执行单个钩子（内部：异常吞掉，只记日志）。 */
async function runHook(hook: Hook, payload: HookPayload): Promise<void> {
	const timeout = clampTimeout(hook.timeoutMs);
	try {
		if (hook.type === "command") {
			const bin = hook.argv[0];
			// 防御守卫：注册面校验保证 argv 非空（isHook/addHook 均查 length > 0），bin 不可能 undefined；undefined 走本函数既有 catch 记日志路径。
			if (bin === undefined) throw new Error("command 钩子需要非空的 argv");
			const { stdout, stderr } = await execFileP(bin, hook.argv.slice(1), {
				timeout,
				killSignal: "SIGKILL",
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
				env: hookEnv(payload),
			});
			log.info("[hooks] command done", { id: hook.id, event: hook.event, stdout: stdout.slice(0, MAX_OUTPUT), stderr: stderr.slice(0, MAX_OUTPUT) });
			return;
		}
		const res = await postJson(hook.url, hook.method ?? "POST", hook.headers ?? {}, payload, timeout);
		log.info("[hooks] webhook done", { id: hook.id, event: hook.event, status: res.status });
	} catch (err) {
		// 钩子失败只记日志：bot 主流程必须继续。
		log.warn("[hooks] 执行失败", { id: hook.id, event: hook.event, error: (err as Error).message });
	}
}

/**
 * webhook 出站请求。
 * URL 来自运营者本机配置（hooks.json，非聊天输入）——信任边界同 systemd unit；
 * 仍做协议/凭据/元数据地址校验：只允许 http(s)，拒绝 URL 内嵌凭据与云元数据地址。
 */
async function postJson(
	url: string,
	method: string,
	headers: Record<string, string>,
	payload: HookPayload,
	timeoutMs: number,
): Promise<{ status: number }> {
	assertAllowedUrl(url);
	const res = await fetch(url, {
		method,
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(timeoutMs),
	});
	return { status: res.status };
}

/** 出站地址校验：协议、凭据、内网元数据地址。 */
function assertAllowedUrl(raw: string): void {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`无效的 webhook url: ${raw}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`webhook url 仅支持 http/https: ${raw}`);
	if (url.username || url.password) throw new Error("webhook url 不允许内嵌凭据");
	if (url.hostname === "169.254.169.254" || url.hostname === "metadata.google.internal") {
		throw new Error(`禁止访问云元数据地址: ${url.hostname}`);
	}
}

/**
 * 钩子子进程环境：事件与文本经环境变量传递（**不进 argv**，用户文本无法变成命令）。
 * 文本以 JSON 承载，避免换行/引号歧义。
 */
function hookEnv(payload: HookPayload): NodeJS.ProcessEnv {
	return {
		...process.env,
		MINIPIBOT_HOOK_EVENT: payload.event,
		MINIPIBOT_HOOK_TEXT: payload.text ?? "",
		MINIPIBOT_HOOK_CHAT_KEY: payload.chatKey ?? "",
		MINIPIBOT_HOOK_IS_GROUP: payload.isGroup ? "1" : "0",
		MINIPIBOT_HOOK_ANSWER: payload.answer ?? "",
		MINIPIBOT_HOOK_PAYLOAD: JSON.stringify(payload),
	};
}

function clampTimeout(ms?: number): number {
	if (!Number.isFinite(ms) || !ms || ms <= 0) return DEFAULT_TIMEOUT_MS;
	return Math.min(ms, MAX_TIMEOUT_MS);
}

/* ---------------- 配置管理（setup hook 子命令） ---------------- */

export interface HookSetupResult {
	summary: string;
}

/** 列出已配置钩子。 */
export function listHooks(file: string): HookSetupResult {
	const hooks = loadHooks(file);
	const lines = [`hooks.json: ${file}`];
	if (!hooks.length) {
		lines.push("  （无钩子 — minipibot setup hook add <id> --event <message|turn_end|command> --cmd <program>）");
	} else {
		for (const h of hooks) {
			const target = h.type === "command" ? h.argv.join(" ") : `${h.method ?? "POST"} ${h.url}`;
			lines.push(`  ${h.id} — ${h.event}/${h.type}：${target}`);
		}
	}
	return { summary: lines.join("\n") };
}

/** 添加（或覆盖同 id）钩子；type=command 需 argv，type=webhook 需 url。 */
export function addHook(file: string, hook: Hook): HookSetupResult {
	if (!/^[A-Za-z0-9_-]+$/.test(hook.id)) throw new Error(`钩子 id 只能含字母/数字/下划线/连字符: "${hook.id}"`);
	if (!HOOK_EVENTS.includes(hook.event)) throw new Error(`未知事件: ${hook.event}（可选：${HOOK_EVENTS.join(" / ")}）`);
	if (hook.type === "command" && (!hook.argv.length || hook.argv.some((a) => !a.trim()))) {
		throw new Error("command 钩子需要非空的 argv");
	}
	if (hook.type === "webhook" && !hook.url.startsWith("http")) {
		throw new Error("webhook 钩子的 url 必须以 http 开头");
	}
	const hooks = loadHooks(file).filter((h) => h.id !== hook.id);
	if (hooks.length >= MAX_HOOKS) throw new Error(`钩子数量已达上限（${MAX_HOOKS}）`);
	hooks.push(hook);
	saveHooks(file, hooks);
	return { summary: `钩子 "${hook.id}"（${hook.event}/${hook.type}）已写入 ${file}\n  立即生效，无需重启` };
}

/** 删除钩子；不存在即报错。 */
export function removeHook(file: string, id: string): HookSetupResult {
	const hooks = loadHooks(file);
	const rest = hooks.filter((h) => h.id !== id);
	if (rest.length === hooks.length) throw new Error(`未找到钩子: ${id}`);
	saveHooks(file, rest);
	return { summary: `钩子 "${id}" 已从 ${file} 删除` };
}
