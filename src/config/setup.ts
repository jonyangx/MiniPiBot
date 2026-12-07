import fs from "node:fs";
import path from "node:path";
import {
	legacyYamlPath,
	parseLegacyYamlObject,
	readConfigObject,
	removeLegacyYaml,
	writeJsonAtomic,
} from "./config-files.ts";
import { readRuntimeSection, updateRuntimeSection } from "./runtime-config.ts";

/** pi 原生 models.json 的 provider 条目（最小类型，宽松解析）。 */
export interface ProviderEntry {
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	models?: Array<{ id: string; input?: string[] } | string>;
	[name: string]: unknown;
}

/** 模型条目规格（setup 向导/CLI 逐项输入）：id + 可选 pi 原生 input 能力声明（如 ["text","image"]）。 */
export interface ModelSpec {
	id: string;
	input?: string[];
}

/** pi 原生 models.json 结构（宽松解析，允许未知字段）。 */
export interface ModelsJson {
	providers: Record<string, ProviderEntry>;
}

/** setup 结果（供 CLI 展示与测试断言）。 */
export interface SetupResult {
	action: "set" | "copy" | "list" | "remove" | "channel" | "job";
	/** 实际生效的目标文件 */
	targetPath: string;
	provider?: string;
	modelId?: string;
	/** 人读摘要行 */
	summary: string;
}

/* ---------------- 解析与校验 ---------------- */

/** 解析 models.json（宽松：存在且含 providers 对象即可）。返回 null 表示不可用。 */
export function parseModelsJson(raw: string): ModelsJson | null {
	try {
		const data = JSON.parse(raw) as unknown;
		if (!data || typeof data !== "object") return null;
		const providers = (data as Record<string, unknown>).providers;
		if (!providers || typeof providers !== "object" || Array.isArray(providers)) return null;
		return data as ModelsJson;
	} catch {
		return null;
	}
}

/** 读取指定路径的 models.json；文件不存在或解析失败返回 null。 */
export function readModelsJson(p: string): ModelsJson | null {
	try {
		if (!fs.existsSync(p)) return null;
		return parseModelsJson(fs.readFileSync(p, "utf8"));
	} catch {
		return null;
	}
}

/** 从 provider 条目提取模型 id 列表（字符串或 {id} 两种形态）。 */
export function providerModelIds(provider: ProviderEntry | undefined): string[] {
	if (!provider || !Array.isArray(provider.models)) return [];
	return provider.models
		.map((m) => {
			if (typeof m === "string") return m;
			if (m && typeof m === "object" && "id" in m) return String(m.id);
			return "";
		})
		.filter(Boolean);
}

/** 校验 provider/model 组合是否存在于给定 models.json。返回错误信息，null 表示通过。 */
export function validateSelection(models: ModelsJson, provider: string, modelId: string): string | null {
	const entry = models.providers[provider];
	if (!entry) {
		const available = Object.keys(models.providers).join("、") || "无";
		return `provider "${provider}" 不存在于 models.json（可用: ${available}）`;
	}
	const ids = providerModelIds(entry);
	if (!ids.includes(modelId)) {
		return `model "${modelId}" 不在 provider "${provider}" 下（可用: ${ids.join("、") || "无"}）`;
	}
	return null;
}

/**
 * 读 models.json 中某模型条目的 input 能力声明（pi 原生字段，视觉 = 含 "image"）。
 * 条目为字符串形态 / 未声明 input / 声明非法 → undefined（pi 默认 ["text"]，即无视觉）。
 */
export function modelInputCapabilities(models: ModelsJson, provider: string, modelId: string): string[] | undefined {
	const entry = models.providers[provider];
	if (!entry || !Array.isArray(entry.models)) return undefined;
	for (const m of entry.models) {
		if (typeof m !== "object" || !m || String((m as { id: unknown }).id) !== modelId) continue;
		const input = (m as { input?: unknown }).input;
		return Array.isArray(input) && input.every((s) => typeof s === "string") ? (input as string[]) : undefined;
	}
	return undefined;
}

/* ---------------- 写入 ---------------- */

function writeFileAtomic(p: string, content: string): void {
	fs.mkdirSync(path.dirname(p), { recursive: true });
	const tmp = `${p}.tmp`;
	fs.writeFileSync(tmp, content);
	fs.renameSync(tmp, p);
}

/** 读取 JSON 原始对象（解析失败/非对象返回 null），保留未知字段。 */
function readJsonSafe(p: string): Record<string, unknown> | null {
	try {
		if (!fs.existsSync(p)) return null;
		const data = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
		return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** 读取完整 models.json 文档：providers + providers 外的未知顶层字段（写入时原样保留）。 */
function readModelsDoc(p: string): { providers: Record<string, ProviderEntry>; rest: Record<string, unknown> } | null {
	const doc = readJsonSafe(p);
	if (!doc) return null;
	const providers = doc.providers;
	if (!providers || typeof providers !== "object" || Array.isArray(providers)) return null;
	const rest = { ...doc };
	delete rest.providers;
	return { providers: providers as Record<string, ProviderEntry>, rest };
}

function readEnvFile(p: string): Map<string, string> {
	const map = new Map<string, string>();
	try {
		if (!fs.existsSync(p)) return map;
		for (const line of fs.readFileSync(p, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq <= 0) continue;
			map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
		}
	} catch {
		/* 读取失败按空处理 */
	}
	return map;
}

function writeEnvFile(p: string, map: Map<string, string>): void {
	const content = `${[...map.entries()].map(([k, v]) => `${k}=${v}`).join("\n")}\n`;
	writeFileAtomic(p, content);
	try {
		fs.chmodSync(p, 0o600);
	} catch {
		/* chmod 失败不致命 */
	}
}

/**
 * 设置默认模型（provider + modelId）：
 * 1) 校验组合存在于目标 models.json；provider 不存在且给了 baseUrl 时创建 openai-completions 兼容条目并注册该模型；
 * 2) 把 MINIPIBOT_MODEL_PROVIDER / MINIPIBOT_MODEL_ID 写入 envFile（<stateDir>/env），重启/下次运行生效。
 */
export function setModel(
	modelsPath: string,
	envFile: string,
	provider: string,
	modelId: string,
	opts?: { baseUrl?: string; apiKey?: string; api?: string },
): SetupResult {
	const models = readModelsJson(modelsPath) ?? { providers: {} };
	let err = validateSelection(models, provider, modelId);
	if (err && !models.providers[provider] && opts?.baseUrl) {
		// 新 provider：创建条目并注册该模型，然后重新校验
		models.providers[provider] = {
			baseUrl: opts.baseUrl,
			api: opts.api ?? "openai-completions",
			apiKey: opts.apiKey ?? "",
			models: [{ id: modelId }],
		};
		err = null;
	}
	if (err) {
		const hint = models.providers[provider] ? "" : "；若是新 provider，请附 --base-url";
		throw new Error(`${err}${hint}`);
	}

	writeFileAtomic(modelsPath, `${JSON.stringify(models, null, 2)}\n`);

	const env = readEnvFile(envFile);
	env.set("MINIPIBOT_MODEL_PROVIDER", provider);
	env.set("MINIPIBOT_MODEL_ID", modelId);
	writeEnvFile(envFile, env);

	return {
		action: "set",
		targetPath: modelsPath,
		provider,
		modelId,
		summary: `默认模型已设为 ${provider}/${modelId}\n  models.json: ${modelsPath}\n  已写入 ${envFile}（MINIPIBOT_MODEL_PROVIDER/MINIPIBOT_MODEL_ID；重启服务或重新运行 chat 生效）`,
	};
}

/* ---------------- 逐项维护（addProvider / addModel） ---------------- */

const INVALID_PROVIDER_RE = /[^A-Za-z0-9_.-]/;

/**
 * 校验 provider 名（严格）或 model id（宽松：允许 : 与 / 等常见路由字符，
 * 如 "qwen2.5-coder:7b"、"group/free"）；仅拒绝空白、空串与路径逃逸。非法抛错。
 */
function assertValidIdentifier(kind: string, value: string): void {
	if (typeof value !== "string" || !value || /\s|[\x00-\x1f\x7f]/.test(value) || value.startsWith("/") || value.includes("..") || ["__proto__", "constructor", "prototype"].includes(value)) {
		throw new Error(`${kind} 名非法："${value}"（不能为空或含空白）`);
	}
	if (kind === "provider" && INVALID_PROVIDER_RE.test(value)) {
		throw new Error(`provider 名非法："${value}"（只允许字母/数字/_ . -）`);
	}
}

/** provider 名校验（setup 向导逐字段校验复用）；合法返回 null，否则返回错误文案。 */
export function validateProviderName(name: string): string | null {
	try {
		assertValidIdentifier("provider", name);
		return null;
	} catch (err) {
		return (err as Error).message;
	}
}

/** model id 校验（宽松规则，允许 : / 等路由字符）；合法返回 null，否则返回错误文案。 */
export function validateModelId(id: string): string | null {
	try {
		assertValidIdentifier("model", id);
		return null;
	} catch (err) {
		return (err as Error).message;
	}
}

/** baseUrl 校验（http/https 绝对地址）；合法返回 null，否则返回错误文案。 */
export function validateBaseUrl(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return `baseUrl 非法："${url}"（需 http(s):// 开头的绝对地址，如 https://api.example.com/v1）`;
	}
	if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
		return `baseUrl 非法："${url}"（需 http(s):// 开头的绝对地址，如 https://api.example.com/v1）`;
	}
	return null;
}

/**
/**
 * 生效模型列表（BRD-006 R6：config.json models.enabled；旧 models.enabled.json 已迁移）：
 * 运营者经 `setup --set` / `--add-model` 显式启用的模型子集（models.json 本身是 pi 原生
 * 格式不塞私有字段，copy-global 复制的目录条目不自动生效）。/models、/model 只认该列表
 * ∪ 默认模型；段缺失/为空时回退整个 models.json（向后兼容手工维护的配置）。
 */
export function enabledModelsPath(stateDir: string): string {
	return path.join(stateDir, "models.enabled.json");
}

/** 读生效列表（stateDir）：解析失败/条目非法（无 provider 前缀等）的条目跳过，不抛错。 */
export function readEnabledModels(stateDir: string): string[] {
	const section = readRuntimeSection<{ enabled?: unknown }>(stateDir, "models", {});
	const models = section?.enabled;
	if (!Array.isArray(models)) return [];
	return models.filter((m): m is string => typeof m === "string" && /^[^/\s]+\/\S+$/.test(m));
}

/** 把 provider/modelId 加入生效列表（config.json models.enabled；去重、原子写回保留运营者键）。 */
export function enableModel(stateDir: string, provider: string, modelId: string): void {
	assertValidIdentifier("provider", provider);
	if (typeof modelId !== "string" || !modelId.trim()) throw new Error(`模型 id 非法："${modelId}"`);
	const current = new Set(readEnabledModels(stateDir));
	current.add(`${provider}/${modelId.trim()}`);
	updateRuntimeSection(stateDir, "models", (cur) => {
		const base = (cur && typeof cur === "object" && !Array.isArray(cur)
			? { ...(cur as Record<string, unknown>) } : {});
		base.enabled = [...current].sort();
		return base;
	});
}

/* ---------------- 角色化模型键（多模型自适应切换 2026-12） ---------------- */

/**
 * 设置角色化模型键（config.json models.vision / models.imageGen，值 "provider/id"）。
 * 校验组合存在于 models.json；vision 另要求条目声明含 "image" 的 input（已声明但无 image
 * 直接拒绝；未声明（未知）给提示不拦——pi 默认 ["text"]，运营者需自查）。
 * 需重启生效（models.* 口径）。
 */
export function setRoleModel(
	stateDir: string,
	role: "vision" | "imageGen",
	modelsPath: string,
	provider: string,
	modelId: string,
): SetupResult {
	assertValidIdentifier("provider", provider);
	const id = String(modelId).trim();
	if (!id) throw new Error(`模型 id 非法："${modelId}"`);
	const models = readModelsJson(modelsPath);
	const err = models ? validateSelection(models, provider, id) : `models.json 不存在或不可解析（${modelsPath}）`;
	if (err) throw new Error(err);
	let hint = "";
	if (role === "vision" && models) {
		const caps = modelInputCapabilities(models, provider, id);
		if (caps && !caps.includes("image")) {
			throw new Error(`模型 ${provider}/${id} 的 input 声明为 [${caps.join(",")}]，不含 "image"——请在 models.json 该条目补 "input": ["text","image"] 后重试`);
		}
		if (!caps) hint = `\n  提示：该条目未声明 input（pi 默认 ["text"]，无视觉）——请在 models.json 写 "input": ["text","image"]，否则图片理解不可用`;
	}
	updateRuntimeSection(stateDir, "models", (cur) => {
		const base = (cur && typeof cur === "object" && !Array.isArray(cur)
			? { ...(cur as Record<string, unknown>) } : {});
		base[role] = `${provider}/${id}`;
		return base;
	});
	return {
		action: "set",
		targetPath: path.join(stateDir, "config.json"),
		provider,
		modelId: id,
		summary: `${role === "vision" ? "视觉模型（图片理解）" : "图片生成模型"}已设为 ${provider}/${id}（config.json models.${role}）${hint}\n  重启服务生效（models.* 需重启）`,
	};
}

/** 清除角色化模型键（config.json models.<role>；段/键不存在时幂等）。 */
export function clearRoleModel(stateDir: string, role: "vision" | "imageGen"): SetupResult {
	updateRuntimeSection(stateDir, "models", (cur) => {
		if (!cur || typeof cur !== "object" || Array.isArray(cur)) return cur;
		const base = { ...(cur as Record<string, unknown>) };
		delete base[role];
		return base;
	});
	return {
		action: "set",
		targetPath: path.join(stateDir, "config.json"),
		summary: `已清除 models.${role} 角色键（重启服务生效；相关场景回退默认模型）`,
	};
}

/** 校验可选 baseUrl / apiKey / api：非法值抛错（不静默丢弃）。 */
function sanitizeOptionalFields(opts?: { baseUrl?: string; apiKey?: string; api?: string }): void {
	if (opts?.baseUrl !== undefined) {
		const err = validateBaseUrl(opts.baseUrl);
		if (err) throw new Error(err);
	}
	if (opts?.apiKey !== undefined && (typeof opts.apiKey !== "string" || !opts.apiKey.trim())) {
		throw new Error("apiKey 非法：不能为空字符串（省略即不写）");
	}
	if (opts?.api !== undefined && (typeof opts.api !== "string" || !opts.api.trim())) {
		throw new Error("api 非法：不能为空字符串（省略即不写）");
	}
}

/**
 * 归一化模型条目：string → {id}；ModelSpec → {id, input?}（仅当 input 非空数组时写入，
 * pi 默认 ["text"] 不落冗余字段）。
 */
function normalizeModelSpec(m: string | ModelSpec): { id: string; input?: string[] } {
	if (typeof m === "string") return { id: m };
	return m.input?.length ? { id: m.id, input: [...m.input] } : { id: m.id };
}

/**
 * 添加或合并一个 provider 条目：只写给出的字段，保留既有 provider 的全部字段
 * （含未知字段）；models 列表在原基础上追加去重（条目支持 string 或 {id, input}）。
 * 已存在且无任何新字段时报错提示（用 addModel 加模型）。返回写入后的 SetupResult。
 */
export function addProvider(
	modelsPath: string,
	name: string,
	opts?: { baseUrl?: string; apiKey?: string; api?: string; models?: Array<string | ModelSpec> },
): SetupResult {
	assertValidIdentifier("provider", name);
	sanitizeOptionalFields(opts);
	// 原始文档读取：写入时保留 providers 外的未知顶层字段。
	const doc = readModelsDoc(modelsPath);
	if (!doc && fs.existsSync(modelsPath)) throw new Error(`models.json 无效，拒绝覆盖: ${modelsPath}`);
	const providers = doc?.providers ?? {};
	const rest = doc?.rest ?? {};
	const raw = providers[name];
	if (Object.hasOwn(providers, name) && (!raw || typeof raw !== "object" || Array.isArray(raw))) {
		throw new Error(`provider "${name}" 已存在且条目类型异常，拒绝覆盖`);
	}
	const existing = (raw ?? {}) as ProviderEntry;
	const updates: string[] = [];
	const entry: ProviderEntry = { ...existing };
	if (opts?.baseUrl !== undefined) { entry.baseUrl = opts.baseUrl; updates.push("baseUrl"); }
	if (opts?.apiKey !== undefined) { entry.apiKey = opts.apiKey; updates.push("apiKey"); }
	if (opts?.api !== undefined) { entry.api = opts.api; updates.push("api"); }
	const modelIds = opts?.models ?? [];
	if (!Array.isArray(modelIds)) throw new Error("models 必须是数组");
	if (entry.models !== undefined && !Array.isArray(entry.models)) throw new Error("已有 models 非法，拒绝覆盖");
	if (modelIds.length) {
		for (const m of modelIds) assertValidIdentifier("model", typeof m === "string" ? m : m?.id);
		const list = [...(entry.models ?? [])];
		const ids = new Set(providerModelIds(entry));
		let added = 0;
		for (const m of modelIds) {
			const id = typeof m === "string" ? m : m.id;
			if (ids.has(id)) continue;
			list.push(normalizeModelSpec(m));
			ids.add(id);
			added++;
		}
		entry.models = list;
		updates.push(`models(${added} 新增)`);
	}
	if (!raw && !updates.length) throw new Error("未给出任何字段（--base-url / --api-key / --api / --model）；已存在的 provider 请用 add-model");
	if (raw && !updates.length) throw new Error(`provider "${name}" 已存在且未给出任何字段；加模型用 add-model`);
	if (!raw && !opts?.baseUrl && opts?.apiKey !== undefined) {
		throw new Error("新 provider 需要 baseUrl（openai 兼容端点）");
	}
	providers[name] = entry;
	writeFileAtomic(modelsPath, `${JSON.stringify({ ...rest, providers }, null, 2)}\n`);
	return {
		action: "set",
		targetPath: modelsPath,
		provider: name,
		summary: raw
			? `provider "${name}" 已合并（${updates.join("、")}）→ ${modelsPath}`
			: `provider "${name}" 已添加${updates.length ? `（${updates.join("、")}）` : ""} → ${modelsPath}`,
	};
}

/**
 * 向指定 provider 追加一个模型（保留 models 列表其余形态与 provider 全部字段）；
 * provider 不存在时报错（先 addProvider）。重复 id 抛错，避免静默覆盖。
 * opts.input 可选：写入 pi 原生 input 能力声明（如 ["text","image"]，视觉模型）。
 */
export function addModel(modelsPath: string, providerName: string, modelId: string, opts?: { baseUrl?: string; apiKey?: string; api?: string; input?: string[] }): SetupResult {
	assertValidIdentifier("provider", providerName);
	assertValidIdentifier("model", modelId);
	sanitizeOptionalFields(opts);
	// 原始文档读取：写入时保留 providers 外的未知顶层字段。
	const doc = readModelsDoc(modelsPath);
	if (!doc) throw new Error(`models.json 不存在或无效: ${modelsPath}（先 addProvider）`);
	const entry = doc.providers[providerName];
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
		throw new Error(`provider "${providerName}" 不存在或类型异常（先 addProvider；可用: ${Object.keys(doc.providers).join("、") || "无"}）`);
	}
	if (entry.models !== undefined && !Array.isArray(entry.models)) throw new Error("已有 models 非法，拒绝覆盖");
	const current = providerModelIds(entry);
	if (current.includes(modelId)) throw new Error(`模型 "${modelId}" 已存在于 provider "${providerName}"（无需重复添加）`);
	const list = Array.isArray(entry.models) ? [...entry.models] : [];
	list.push(normalizeModelSpec({ id: modelId, input: opts?.input }));
	const next: ProviderEntry = { ...entry, models: list };
	if (opts?.baseUrl !== undefined) next.baseUrl = opts.baseUrl;
	if (opts?.apiKey !== undefined) next.apiKey = opts.apiKey;
	if (opts?.api !== undefined) next.api = opts.api;
	doc.providers[providerName] = next;
	writeFileAtomic(modelsPath, `${JSON.stringify({ ...doc.rest, providers: doc.providers }, null, 2)}\n`);
	return {
		action: "set",
		targetPath: modelsPath,
		provider: providerName,
		modelId,
		summary: `模型 ${providerName}/${modelId} 已加入 ${modelsPath}（重启服务或重新运行 chat 生效）`,
	};
}

/**
 * --add-model 的生效语义（copy-global 用户主路径）：确保目录中有该条目（已有不算错，
 * 否则 copy-global 复制的条目永远无法经 --add-model 启用）并启用进 /models 生效列表
 * （cli 侧紧随 enableModel）。目录没有则新增。
 */
export function ensureModel(modelsPath: string, providerName: string, modelId: string, opts?: { input?: string[] }): SetupResult {
	try {
		return addModel(modelsPath, providerName, modelId, opts);
	} catch (err) {
		if (!/已存在于 provider/.test((err as Error).message)) throw err;
		return {
			action: "set",
			targetPath: modelsPath,
			provider: providerName,
			modelId,
			summary: `模型 ${providerName}/${modelId} 已在目录中（已启用进生效列表）`,
		};
	}
}

/** 从源 models.json 复制到目标路径（原样复制，保留未知字段；覆盖需显式 overwrite）。 */
export function copyModelsJson(sourcePath: string, targetPath: string, opts?: { overwrite?: boolean }): SetupResult {
	if (!fs.existsSync(sourcePath)) throw new Error(`源文件不存在: ${sourcePath}`);
	let raw: string;
	try {
		raw = fs.readFileSync(sourcePath, "utf8");
	} catch (e) {
		throw new Error(`源文件不可读: ${sourcePath}（${(e as Error).message}）`);
	}
	if (!parseModelsJson(raw)) throw new Error(`源文件不是有效的 models.json: ${sourcePath}`);
	if (fs.existsSync(targetPath) && !opts?.overwrite) {
		throw new Error(`目标已存在（加 --overwrite 覆盖）: ${targetPath}`);
	}
	writeFileAtomic(targetPath, raw);
	const n = Object.keys(parseModelsJson(raw)!.providers).length;
	return {
		action: "copy",
		targetPath,
		summary: `已从 ${sourcePath} 复制 ${n} 个 provider 到 ${targetPath}\n  下一步: minipibot setup --set <provider> <modelId> 选择默认模型`,
	};
}

/** 移除目标 models.json 中的一个 provider（不存在报错）。 */
export function removeProvider(targetPath: string, provider: string): SetupResult {
	const models = readModelsJson(targetPath);
	if (!models) throw new Error(`目标不存在或无效: ${targetPath}`);
	if (!models.providers[provider]) throw new Error(`provider "${provider}" 不存在`);
	delete models.providers[provider];
	writeFileAtomic(targetPath, `${JSON.stringify(models, null, 2)}\n`);
	return { action: "remove", targetPath, provider, summary: `已移除 provider "${provider}"` };
}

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
 * secret 原样写入 channels.json（支持 "\$ENV" 引用避免明文）。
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
		lines.push("  ⚠ 已启用但 botId 缺失 — doctor 会报 error；补齐或 minipibot setup channel wecom --disable");
	}
	return { action: "channel", targetPath: channelsPath, summary: lines.join("\n") };
}

/* ---------------- 定时任务（jobs.json） ---------------- */

/** 解析时间间隔字符串（如 "30m"、"1h"、"90s"、纯毫秒数）。非法返回 null。 */
export function parseInterval(raw: string): number | null {
	const m = /^(\d+)\s*(ms|s|m|h)?$/i.exec(raw.trim());
	if (!m) return null;
	const n = Number(m[1]);
	if (!Number.isSafeInteger(n) || n <= 0) return null;
	const unit = (m[2] ?? "ms").toLowerCase();
	const mult = ((): number => {
		if (unit === "s") return 1000;
		if (unit === "m") return 60_000;
		if (unit === "h") return 3_600_000;
		return 1;
	})();
	const ms = n * mult;
	return ms > 0 && Number.isSafeInteger(ms) ? ms : null;
}

interface JobFile {
	jobs?: Array<{ name?: unknown; intervalMs?: unknown; prompt?: unknown }>;
	[key: string]: unknown;
}

function writeJobFile(jobsPath: string, file: JobFile): void {
	writeJsonAtomic(jobsPath, file);
	removeLegacyYaml(jobsPath);
}

function readJobFile(jobsPath: string): JobFile {
	try {
		const doc = readConfigObject(jobsPath);
		if (!doc) return {};
		return doc as JobFile;
	} catch {
		return {};
	}
}

/** 迁移期回退读取：json 路径无 jobs 内容（不存在/损坏/空列表）时读旧 yaml。 */
function readJobFileWithLegacy(jobsPath: string): { file: JobFile; legacyPath: string } {
	const file = readJobFile(jobsPath);
	const hasJobs = Array.isArray(file.jobs) && file.jobs.length > 0;
	const legacy = legacyYamlPath(jobsPath);
	if (!hasJobs && legacy && fs.existsSync(legacy)) {
		const legacyFile = readJobFileYaml(legacy);
		if (Array.isArray(legacyFile.jobs) && legacyFile.jobs.length > 0) return { file: legacyFile, legacyPath: legacy };
	}
	return { file, legacyPath: legacy ?? jobsPath };
}

/** 兼容读旧 jobs.yaml（迁移期）：复用极简 YAML 解析。 */
function readJobFileYaml(p: string): JobFile {
	try {
		const parsed = parseLegacyYamlObject(fs.readFileSync(p, "utf8")) as JobFile | null;
		return parsed ?? {};
	} catch {
		return {};
	}
}

/** 列出 jobs.json 中的任务概览（兼容读旧 jobs.yaml）。 */
export function listJobs(jobsPath: string): SetupResult {
	const { file } = readJobFileWithLegacy(jobsPath);
	const jobs = Array.isArray(file.jobs) ? file.jobs : [];
	const lines: string[] = [`jobs.json: ${jobsPath}`];
	if (!jobs.length) {
		lines.push("  （无任务 — minipibot setup job add <name> --every 1h --prompt <文本> 添加）");
	} else {
		for (const j of jobs) {
			const name = typeof j.name === "string" ? j.name : "（无效条目）";
			const ms = typeof j.intervalMs === "number" ? j.intervalMs : 0;
			const prompt = typeof j.prompt === "string" ? j.prompt.slice(0, 60) : "";
			lines.push(`  ${name} — 每 ${ms ? `${ms / 1000}s` : "?"}${prompt ? `：${prompt}${j.prompt && String(j.prompt).length > 60 ? "…" : ""}` : ""}`);
		}
	}
	lines.push("  提示：需要 WECOM_NOTIFY_CHATID 才能推送结果（setup channel wecom --notify-chatid …）");
	return { action: "job", targetPath: jobsPath, summary: lines.join("\n") };
}

/** 添加（或覆盖同名）定时任务；写入 jobs.json 并删除同名旧 jobs.yaml（迁移）。interval 已预解析为毫秒。 */
export function addJob(
	jobsPath: string,
	name: string,
	intervalMs: number,
	prompt: string,
): SetupResult {
	if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`任务名只能含字母/数字/下划线/连字符: "${name}"`);
	if (!prompt.trim()) throw new Error("prompt 不能为空");
	// 旧 jobs.yaml 存在时先迁移到 json 之上再修改，避免双文件分叉。
	const { file, legacyPath: legacy } = readJobFileWithLegacy(jobsPath);
	const jobs = Array.isArray(file.jobs) ? file.jobs.filter((j) => j && typeof j === "object") : [];
	const existed = jobs.some((j) => j.name === name);
	const entry = { name, intervalMs, prompt };
	const others = jobs.filter((j) => j.name !== name);
	file.jobs = [...others, entry];
	writeJobFile(jobsPath, file);
	try { if (legacy !== jobsPath) fs.unlinkSync(legacy); } catch { /* 旧文件不存在无需处理 */ }
	return {
		action: "job",
		targetPath: jobsPath,
		summary: `任务 "${name}" 已${existed ? "覆盖" : "添加"}（每 ${(intervalMs / 1000).toFixed(0)}s）写入 ${jobsPath}\n  重启服务（minipibot restart）生效`,
	};
}

/** 移除一个定时任务（不存在报错）。 */
export function removeJob(jobsPath: string, name: string): SetupResult {
	const { file, legacyPath: legacy } = readJobFileWithLegacy(jobsPath);
	const jobs = Array.isArray(file.jobs) ? file.jobs : [];
	if (!jobs.some((j) => j && j.name === name)) throw new Error(`任务 "${name}" 不存在`);
	file.jobs = jobs.filter((j) => j.name !== name);
	writeJobFile(jobsPath, file);
	try { if (legacy !== jobsPath) fs.unlinkSync(legacy); } catch { /* 旧文件不存在无需处理 */ }
	return { action: "job", targetPath: jobsPath, summary: `任务 "${name}" 已移除（重启服务生效）` };
}

/** 列出目标 models.json 的 provider 与模型概览（人读多行文本）。 */
export function listModels(targetPath: string): SetupResult {
	const models = readModelsJson(targetPath);
	const lines: string[] = [`models.json: ${targetPath}`];
	if (models) {
		for (const [name, entry] of Object.entries(models.providers)) {
			const ids = providerModelIds(entry);
			lines.push(`  ${name} — ${ids.length} 个模型${entry.baseUrl ? `（${String(entry.baseUrl)}）` : ""}`);
			for (const id of ids) lines.push(`    · ${id}`);
		}
	} else {
		lines.push("  （不存在或无效 — 可用 minipibot setup --import-models <文件> 或 --set 初始化）");
	}
	return { action: "list", targetPath, summary: lines.join("\n") };
}
