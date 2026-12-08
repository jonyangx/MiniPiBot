import {
	readConfigObject,
	removeLegacyYaml,
	writeJsonAtomic,
} from "./config-files.ts";
import { readEnvFile, writeEnvFile } from "./env-file.ts";
import type { SetupResult } from "./setup.ts";
import { STATE } from "../chat/ui.ts";

/** 已支持的通道（与 src/config.ts 的 wecom 配置对应）。 */
export const SUPPORTED_CHANNELS = ["wecom"] as const;
export type ChannelName = (typeof SUPPORTED_CHANNELS)[number];

/** channels.json 的单通道条目（宽松解析，允许未知字段）。 */
export interface ChannelEntry {
	enabled?: boolean;
	botId?: string;
	secret?: string;
	notifyChatid?: string;
	[key: string]: unknown;
}

/** channels.json 结构（channels.<name> → 条目）。 */
export interface ChannelsJson {
	channels: Record<string, ChannelEntry>;
}

/** 解析 channels JSON（宽松：存在且含 channels 对象即可）。返回 null 表示不可用。 */
export function parseChannelsJson(raw: string): ChannelsJson | null {
	try {
		const data = JSON.parse(raw) as unknown;
		if (!data || typeof data !== "object") return null;
		const channels = (data as Record<string, unknown>).channels;
		if (!channels || typeof channels !== "object" || Array.isArray(channels)) return null;
		return { channels: channels as Record<string, ChannelEntry> };
	} catch {
		return null;
	}
}

/** 读取 channels.json；不存在或无效返回 null。 */
export function readChannelsJson(p: string): ChannelsJson | null {
	try {
		const doc = readConfigObject(p);
		if (!doc) return null;
		const channels = doc.channels;
		if (!channels || typeof channels !== "object" || Array.isArray(channels)) return null;
		return { channels: channels as Record<string, ChannelEntry> };
	} catch {
		return null;
	}
}

/** 写 channels.json（原子写 + 600），并清理同名旧 yaml。 */
function writeChannelsJson(p: string, _raw: string | null, channels: Record<string, ChannelEntry>): void {
	writeJsonAtomic(p, { channels });
	removeLegacyYaml(p);
}

/** 展开 secret 中的 $ENV 引用（与 models.json 的 apiKey 插值约定一致）；无 $ 前缀原样返回。 */
export function expandEnvRef(value: string | undefined): string {
	if (!value || !value.startsWith("$")) return value ?? "";
	const name = value.slice(1);
	return process.env[name] ?? "";
}

/** 把 channels.json 的 wecom 条目解析为 config 可用的键值（已插值）；兼容读旧 channels.yaml。 */
export function resolveChannelEnv(channelsPath: string, channel: string): Record<string, string> {
	const out: Record<string, string> = {};
	const doc = readChannelsJson(channelsPath);
	const entry = doc?.channels[channel];
	if (!entry) return out;
	if (typeof entry.enabled === "boolean") out.MINIPIBOT_WECOM_ENABLED = entry.enabled ? "1" : "0";
	if (entry.botId) out.WECOM_BOT_ID = String(entry.botId);
	if (entry.secret) {
		const v = expandEnvRef(String(entry.secret));
		if (v) out.WECOM_BOT_SECRET = v;
	}
	if (entry.notifyChatid) out.WECOM_NOTIFY_CHATID = String(entry.notifyChatid);
	return out;
}

/**
 * 配置通道：写入 channels.json（持久化主存储）+ 同步 env 文件（兼容迁移；真实环境变量仍优先）。
 * secret 原样写入 channels.json（支持 "$ENV" 引用避免明文）。
 */
export function setChannel(
	channelsPath: string,
	envFile: string,
	channel: string,
	fields: { botId?: string; secret?: string; notifyChatid?: string; enabled?: boolean },
): SetupResult {
	if (!(SUPPORTED_CHANNELS as readonly string[]).includes(channel)) {
		throw new Error(`不支持的通道 "${channel}"（可用: ${SUPPORTED_CHANNELS.join("、")}）`);
	}
	const updates: Array<[string, string]> = [];
	if (fields.botId !== undefined) updates.push(["WECOM_BOT_ID", fields.botId]);
	if (fields.secret !== undefined) updates.push(["WECOM_BOT_SECRET", fields.secret]);
	if (fields.notifyChatid !== undefined) updates.push(["WECOM_NOTIFY_CHATID", fields.notifyChatid]);
	if (fields.enabled !== undefined) updates.push(["MINIPIBOT_WECOM_ENABLED", fields.enabled ? "1" : "0"]);
	if (!updates.length) {
		throw new Error("未给出任何字段（--bot-id / --secret / --notify-chatid / --enable / --disable）");
	}
	for (const [k, v] of updates) {
		if (/[\r\n]/.test(v)) throw new Error(`字段 ${k} 不能包含换行符`);
	}
	// channels.json：只更新给出的字段，保留条目其余字段。
	const doc = readChannelsJson(channelsPath) ?? { channels: {} };
	const entry: ChannelEntry = { ...doc.channels[channel] };
	if (fields.botId !== undefined) entry.botId = fields.botId;
	if (fields.secret !== undefined) entry.secret = fields.secret;
	if (fields.notifyChatid !== undefined) entry.notifyChatid = fields.notifyChatid;
	if (fields.enabled !== undefined) entry.enabled = fields.enabled;
	doc.channels[channel] = entry;
	writeChannelsJson(channelsPath, null, doc.channels);

	// env 文件同步（兼容迁移：旧部署/显式 env 优先路径不受影响）。
	const env = readEnvFile(envFile);
	for (const [k, v] of updates) env.set(k, v);
	writeEnvFile(envFile, env);

	const changed = updates.map(([k]) => k).join("、");
	return {
		action: "channel",
		targetPath: channelsPath,
		summary: `通道 ${channel} 已更新（${changed}）\n  已写入 ${channelsPath}（持久化，启动自动加载；600 权限）\n  已同步 ${envFile}\n  重启服务（minipibot restart）生效`,
	};
}

/** 通道配置概览（掩码显示 secret，标注来源：channels.json / env / 环境变量）。 */
export function showChannel(channelsPath: string, envFile: string, channel: string): SetupResult {
	if (!(SUPPORTED_CHANNELS as readonly string[]).includes(channel)) {
		throw new Error(`不支持的通道 "${channel}"（可用: ${SUPPORTED_CHANNELS.join("、")}）`);
	}
	const entry = readChannelsJson(channelsPath)?.channels[channel];
	const env = readEnvFile(envFile);
	const envGet = (k: string): string => env.get(k) ?? "";
	const processGet = (k: string): string => process.env[k] ?? "";
	const mask = (v: string): string => (v ? `${v.slice(0, 4)}***（len=${v.length}）` : "（未设置）");
	const src = (fromJson: unknown, envKey: string): string => {
		if (processGet(envKey)) return `${envKey}（环境变量）`;
		if (fromJson !== undefined) return `channels.json`;
		if (envGet(envKey)) return "state/env";
		return "（未设置）";
	};
	const enabledJson = entry?.enabled;
	let enabled: boolean;
	if (processGet("MINIPIBOT_WECOM_ENABLED")) {
		enabled = processGet("MINIPIBOT_WECOM_ENABLED") !== "0";
	} else if (enabledJson !== undefined) {
		enabled = enabledJson;
	} else {
		enabled = envGet("MINIPIBOT_WECOM_ENABLED") !== "0";
	}
	const botId = entry?.botId ?? envGet("WECOM_BOT_ID");
	const notify = entry?.notifyChatid ?? envGet("WECOM_NOTIFY_CHATID");
	const secretShown = entry?.secret ? expandEnvRef(entry.secret) : envGet("WECOM_BOT_SECRET");
	const lines = [
		`通道 ${channel}:`,
		`  enabled: ${enabled ? "true" : "false"}（来源: ${src(enabledJson, "MINIPIBOT_WECOM_ENABLED")}）`,
		`  botId:   ${botId || "（未设置）"}（来源: ${src(entry?.botId, "WECOM_BOT_ID")}）`,
		`  secret:  ${mask(secretShown)}（来源: ${src(entry?.secret, "WECOM_BOT_SECRET")}）`,
		`  notifyChatid: ${notify || "（未设置）"}（来源: ${src(entry?.notifyChatid, "WECOM_NOTIFY_CHATID")}）`,
		`  配置文件: ${channelsPath}${readChannelsJson(channelsPath) ? "" : "（不存在 — set 时创建）"}`,
	];
	if (enabled && !botId) {
		lines.push(`  ${STATE.errored} 已启用但 botId 缺失 — doctor 会报 error；补齐或 minipibot setup channel wecom --disable`);
	}
	return { action: "channel", targetPath: channelsPath, summary: lines.join("\n") };
}
