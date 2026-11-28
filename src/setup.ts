import fs from "node:fs";
import path from "node:path";

/** pi 原生 models.json 的 provider 条目（最小类型，宽松解析）。 */
export interface ProviderEntry {
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	models?: Array<{ id: string } | string>;
	[name: string]: unknown;
}

/** pi 原生 models.json 结构（宽松解析，允许未知字段）。 */
export interface ModelsJson {
	providers: Record<string, ProviderEntry>;
}

/** setup 结果（供 CLI 展示与测试断言）。 */
export interface SetupResult {
	action: "set" | "copy" | "list" | "remove";
	/** 实际生效的目标 models.json */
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
		return { providers: providers as Record<string, ProviderEntry> };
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

/* ---------------- 写入 ---------------- */

function writeFileAtomic(p: string, content: string): void {
	fs.mkdirSync(path.dirname(p), { recursive: true });
	const tmp = `${p}.tmp`;
	fs.writeFileSync(tmp, content);
	fs.renameSync(tmp, p);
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
	const content = [...map.entries()].map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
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

/* ---------------- 全局 pi 配置发现与概览 ---------------- */

/** 全局 pi agent 目录（PI_CODING_AGENT_DIR 优先，默认 ~/.pi/agent）。 */
export function globalPiAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || "", ".pi", "agent");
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
		lines.push("  （不存在或无效 — 可用 minipibot setup --copy-global 或 --set 初始化）");
	}
	const globalPath = path.join(globalPiAgentDir(), "models.json");
	if (path.resolve(globalPath) !== path.resolve(targetPath)) {
		lines.push(readModelsJson(globalPath)
			? `全局 pi 配置可用作复制源: ${globalPath}（minipibot setup --copy-global）`
			: `全局 pi 配置无 models.json: ${globalPath}`);
	}
	return { action: "list", targetPath, summary: lines.join("\n") };
}
