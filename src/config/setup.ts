import fs from "node:fs";
import path from "node:path";
import { readEnvFile, writeEnvFile, writeTextAtomic } from "./env-file.ts";
import { readRuntimeSection, updateRuntimeSection } from "./runtime-config.ts";

export {
	SUPPORTED_CHANNELS,
	type ChannelName,
	type ChannelEntry,
	type ChannelsJson,
	parseChannelsJson,
	readChannelsJson,
	expandEnvRef,
	resolveChannelEnv,
	setChannel,
	showChannel,
} from "./setup-channels.ts";
export {
	parseInterval,
	listJobs,
	addJob,
	removeJob,
} from "./setup-jobs.ts";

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

/** 若模型条目已存在且传入了显式 input，则合并更新其 input 声明（防向导勾选视觉后沿用旧无 input 条目）。 */
function upsertModelInput(
	list: Array<{ id: string; input?: string[] } | string>,
	modelId: string,
	input: string[],
): boolean {
	const idx = list.findIndex((m) => (typeof m === "string" ? m : String(m?.id ?? "")) === modelId);
	if (idx < 0) return false;
	const prev = list[idx]!;
	const next = typeof prev === "string"
		? { id: prev, input: [...input] }
		: { ...prev, input: [...input] };
	list[idx] = next;
	return true;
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

	writeTextAtomic(modelsPath, `${JSON.stringify(models, null, 2)}\n`);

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
 * 生效模型列表（BRD-006 R6：config.json models.enabled；旧 models.enabled.json 已迁移）：
 * 运营者经 `setup --set` / `--add-model` 显式启用的模型子集。
 */
export function enabledModelsPath(stateDir: string): string {
	return path.join(stateDir, "models.enabled.json");
}

/** 读生效列表（stateDir）：解析失败/条目非法（无 provider 前缀等）的条目跳过，不抛错。 */
export function readEnabledModels(stateDir: string): string[] {
	const section = readRuntimeSection<{ enabled?: unknown }>(stateDir, "models", {});
	return modelKeys(section?.enabled);
}

function modelKeys(models: unknown): string[] {
	if (!Array.isArray(models)) return [];
	return models.filter((m): m is string => typeof m === "string" && /^[^/\s]+\/\S+$/.test(m));
}

/** 把 provider/modelId 加入生效列表（config.json models.enabled；去重、原子写回保留运营者键）。 */
export function enableModel(stateDir: string, provider: string, modelId: string): void {
	assertValidIdentifier("provider", provider);
	if (typeof modelId !== "string" || !modelId.trim()) throw new Error(`模型 id 非法："${modelId}"`);
	updateRuntimeSection(stateDir, "models", (cur) => {
		const base = (cur && typeof cur === "object" && !Array.isArray(cur)
			? { ...(cur as Record<string, unknown>) } : {});
		const current = new Set(modelKeys(base.enabled));
		current.add(`${provider}/${modelId.trim()}`);
		base.enabled = [...current].sort();
		return base;
	});
}

/* ---------------- 角色化模型键（多模型自适应切换 2026-12） ---------------- */

/**
 * 设置角色化模型键（config.json models.vision / models.imageGen / models.fallback / models.review，值 "provider/id"）。
 */
export function setRoleModel(
	stateDir: string,
	role: "vision" | "imageGen" | "fallback" | "review",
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
	const roleSummary: Record<typeof role, string> = {
		vision: "视觉模型（图片理解）",
		imageGen: "图片生成模型",
		fallback: "fallback 模型（主模型不可用时故障转移，会话黏贴）",
		review: "独立评审模型（BRD-026 代码评审子会话）",
	};
	return {
		action: "set",
		targetPath: path.join(stateDir, "config.json"),
		provider,
		modelId: id,
		summary: `${roleSummary[role]}已设为 ${provider}/${id}（config.json models.${role}）${hint}\n  重启服务生效（models.* 需重启）`,
	};
}

/** 清除角色化模型键（config.json models.<role>；段/键不存在时幂等）。 */
export function clearRoleModel(stateDir: string, role: "vision" | "imageGen" | "fallback" | "review"): SetupResult {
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

function normalizeModelSpec(m: string | ModelSpec): { id: string; input?: string[] } {
	if (typeof m === "string") return { id: m };
	return m.input?.length ? { id: m.id, input: [...m.input] } : { id: m.id };
}

/**
 * 添加或合并一个 provider 条目：只写给出的字段，保留既有 provider 的全部字段（含未知字段）；
 * models 列表在原基础上追加去重（已有条目若显式给出 input，则更新其 input 能力声明）。
 */
export function addProvider(
	modelsPath: string,
	name: string,
	opts?: { baseUrl?: string; apiKey?: string; api?: string; models?: Array<string | ModelSpec> },
): SetupResult {
	assertValidIdentifier("provider", name);
	sanitizeOptionalFields(opts);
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
			if (ids.has(id)) {
				if (typeof m !== "string" && m.input?.length) upsertModelInput(list, id, m.input);
				continue;
			}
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
	writeTextAtomic(modelsPath, `${JSON.stringify({ ...rest, providers }, null, 2)}\n`);
	return {
		action: "set",
		targetPath: modelsPath,
		provider: name,
		summary: raw
			? `provider "${name}" 已合并（${updates.join("、")}）→ ${modelsPath}`
			: `provider "${name}" 已添加${updates.length ? `（${updates.join("、")}）` : ""} → ${modelsPath}`,
	};
}

/** 向指定 provider 追加一个模型；provider 不存在或重复 id 抛错。 */
export function addModel(modelsPath: string, providerName: string, modelId: string, opts?: { baseUrl?: string; apiKey?: string; api?: string; input?: string[] }): SetupResult {
	assertValidIdentifier("provider", providerName);
	assertValidIdentifier("model", modelId);
	sanitizeOptionalFields(opts);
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
	writeTextAtomic(modelsPath, `${JSON.stringify({ ...doc.rest, providers: doc.providers }, null, 2)}\n`);
	return {
		action: "set",
		targetPath: modelsPath,
		provider: providerName,
		modelId,
		summary: `模型 ${providerName}/${modelId} 已加入 ${modelsPath}（重启服务或重新运行 chat 生效）`,
	};
}

/** 确保目录中有该条目（已有不算错；若显式传入 opts.input，则更新已有条目的 input 能力声明）。 */
export function ensureModel(modelsPath: string, providerName: string, modelId: string, opts?: { input?: string[] }): SetupResult {
	try {
		return addModel(modelsPath, providerName, modelId, opts);
	} catch (err) {
		if (!/已存在于 provider/.test((err as Error).message)) throw err;
		if (opts?.input?.length) {
			const doc = readModelsDoc(modelsPath);
			const entry = doc?.providers[providerName];
			if (doc && entry && Array.isArray(entry.models)) {
				const list = [...entry.models];
				if (upsertModelInput(list, modelId, opts.input)) {
					doc.providers[providerName] = { ...entry, models: list };
					writeTextAtomic(modelsPath, `${JSON.stringify({ ...doc.rest, providers: doc.providers }, null, 2)}\n`);
				}
			}
		}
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
	writeTextAtomic(targetPath, raw);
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
	writeTextAtomic(targetPath, `${JSON.stringify(models, null, 2)}\n`);
	return { action: "remove", targetPath, provider, summary: `已移除 provider "${provider}"` };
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
