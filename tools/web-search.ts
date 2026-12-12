import { readableError } from "../src/infra/error-message.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readConfigJson, operatorValue } from "../src/config/runtime-config.ts";
import { log } from "../src/infra/logger.ts";
import { redactText } from "../src/infra/redact.ts";
import { fetchPublicText } from "./fetch-url.ts";

/**
 * BRD-008 B（FR-4）：可替换网页搜索与提取提供方（tools/web-search.ts，02 §4.4）。
 *
 * - provider 接口 + `searxng` 首发（运营者自建 SearXNG JSON API，无账户依赖，Q-2/D6 冻结口径）；
 *   真实云 provider（Brave/Exa/Tavily…）按同接口逐家签收（C/后续批次），`controlled` fake 仅测试注入。
 * - provider 端点是运营者在 config.json 明示的集成端点（与 a2aAgents.baseUrl 同信任级）：
 *   http(s) scheme、URL 禁内嵌凭据（apiKey 经 env 放 header）、响应字节有界；不适用 fetch_url 的
 *   公网 SSRF 拒绝策略（内网 SearXNG 是合法形态）。
 * - `web_extract` 复用 fetch-url 内核（fetchPublicText：DNS 固定/SSRF 公网校验/重定向 ≤5/
 *   字节 ≤2MiB/字符上限），多 URL 逐条成功/失败互不影响。
 * - 未配置形态（provider=none 或凭据缺失）：目录 check() → missing_dependency（原因文案区分
 *   「未配置提供方」/「凭据缺失」）→ 工具不声明、模型搜索与直调均不可达、零外部连接（无探测）。
 * - 配置逐调用现读（web.* 热键：60s sweeper + retire 重建语义；env 显式设置永远赢）。
 */

export interface WebSearchSettings {
	provider: "none" | "searxng";
	baseUrl: string;
	apiKeyEnv: string;
	maxResults: number;
	extractMaxUrls: number;
}

export interface WebSearchResult {
	url: string;
	title: string;
	snippet: string;
	time?: string;
}

export interface WebSearchProvider {
	readonly id: string;
	capabilities: { timeInfo: boolean };
	search(query: string, opts: { maxResults: number; signal: AbortSignal; timeoutMs: number; baseUrl: string; headers?: Record<string, string> }): Promise<WebSearchResult[]>;
}

/** 逐调用现读 web 段（env > config.json > 默认；.env 已由 loadConfig 并入 process.env）。 */
export function readWebSearchSettings(stateDir: string): WebSearchSettings {
	const envKey = (name: string): string | undefined => {
		const v = process.env[name];
		return v === undefined || v === "" ? undefined : v;
	};
	let doc: Record<string, unknown> = {};
	try {
		doc = readConfigJson(stateDir);
	} catch { /* 损坏配置按默认（loadConfig 启动已 fail-closed 拦截） */ }
	const str = (key: string, fallback: string): string => {
		const fromEnv = envKey(`MINIPIBOT_WEB_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`);
		if (fromEnv !== undefined) return fromEnv;
		const value = operatorValue(doc, "web", key);
		return typeof value === "string" ? value : fallback;
	};
	const int = (key: string, envName: string, fallback: number, min: number, max: number): number => {
		const fromEnv = envKey(envName);
		const raw = fromEnv ?? (typeof operatorValue(doc, "web", key) === "number" ? String(operatorValue(doc, "web", key)) : undefined);
		const value = Number(raw ?? fallback);
		return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
	};
	const providerRaw = envKey("MINIPIBOT_WEB_SEARCH_PROVIDER") ?? (typeof operatorValue(doc, "web", "searchProvider") === "string" ? String(operatorValue(doc, "web", "searchProvider")) : "none");
	return {
		provider: providerRaw === "searxng" ? "searxng" : "none",
		baseUrl: str("searchBaseUrl", "").replace(/\/$/, ""),
		apiKeyEnv: str("searchApiKeyEnv", ""),
		maxResults: int("searchMaxResults", "MINIPIBOT_WEB_SEARCH_MAX_RESULTS", 5, 1, 10),
		extractMaxUrls: int("extractMaxUrls", "MINIPIBOT_WEB_EXTRACT_MAX_URLS", 3, 1, 5),
	};
}

/** 就绪判定（目录 check 与工具执行共用单点；reason 区分「未配置提供方」/「凭据缺失」）。 */
export function webSearchReadiness(settings: WebSearchSettings): { ready: boolean; reason?: string; reasonCode?: string } {
	if (settings.provider === "none" || !settings.baseUrl) {
		return { ready: false, reason: "未配置搜索提供方（web.searchProvider / web.searchBaseUrl）。", reasonCode: "missing_dependency" };
	}
	if (settings.apiKeyEnv && !process.env[settings.apiKeyEnv]) {
		return { ready: false, reason: `搜索凭据缺失（环境变量 ${settings.apiKeyEnv} 未设置）。`, reasonCode: "missing_dependency" };
	}
	return { ready: true };
}

/** 有界 JSON 获取（provider 端点：运营者明示的集成端点；字节上限 + 超时）。 */
async function fetchJsonBounded(url: string, query: string, opts: { maxResults: number; signal: AbortSignal; timeoutMs: number; headers?: Record<string, string> }): Promise<unknown> {
	// SAFETY: provider 端点是运营者在 config.json 明示配置的集成端点（与 a2aAgents.baseUrl 同信任级，
	// 02 §4.4）：内网 SearXNG 是合法形态，不适用 fetch_url 的公网 SSRF 拒绝策略；此处仍强制
	// http(s) scheme、拒绝 URL 内嵌凭据（apiKey 一律走 header）、参数化构造（searchParams，禁字符串
	// 拼接）、响应 2MiB 字节上限与 30s 超时——出险面收敛为运营者配置错误而非注入面。
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("搜索端点不是合法 URL（web.searchBaseUrl）。", { cause: new Error("invalid_url") });
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("搜索端点必须是 http(s) URL。", { cause: new Error("invalid_scheme") });
	}
	if (parsed.username || parsed.password) {
		throw new Error("搜索端点不得内嵌凭据（请改用 web.searchApiKeyEnv 注入 header）。", { cause: new Error("embedded_credential") });
	}
	parsed.searchParams.set("q", query);
	parsed.searchParams.set("format", "json");
	const timeout = AbortSignal.timeout(opts.timeoutMs);
	const abort = AbortSignal.any([opts.signal, timeout]);
	const response = await fetch(parsed, { redirect: "manual", signal: abort, headers: { accept: "application/json", ...(opts.headers ?? {}) } });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const reader = response.body?.getReader();
	if (!reader) return undefined;
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		for (;;) {
			opts.signal.throwIfAborted();
			const { done, value } = await abortableRead(reader, opts.signal);
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 2 * 1024 * 1024) throw new Error("搜索响应超过 2 MiB 上限。");
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
	} finally {
		void reader.cancel().catch(() => {});
	}
	return JSON.parse(text) as unknown;
}

async function abortableRead(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
	return await new Promise((resolve, reject) => {
		const onAbort = () => reject(new Error("请求已取消。"));
		signal.addEventListener("abort", onAbort, { once: true });
		reader.read().then(
			(result) => { signal.removeEventListener("abort", onAbort); resolve(result); },
			(error) => { signal.removeEventListener("abort", onAbort); reject(error); },
		);
	});
}

/** 生产 provider 注册表（controlled fake 仅测试注入，不进本表）。 */
export function defaultWebSearchProviders(): Record<string, WebSearchProvider> {
	return {
		searxng: {
			id: "searxng",
			capabilities: { timeInfo: true },
			async search(query, opts) {
				const doc = await fetchJsonBounded(opts.baseUrl ?? "", query, opts) as { results?: Array<{ url?: unknown; title?: unknown; content?: unknown; publishedDate?: unknown }> } | undefined;
				const results = Array.isArray(doc?.results) ? doc!.results : [];
				return results.slice(0, opts.maxResults).map((entry) => ({
					url: typeof entry.url === "string" ? entry.url : "",
					title: typeof entry.title === "string" ? entry.title.slice(0, 300) : "",
					snippet: typeof entry.content === "string" ? entry.content.slice(0, 300) : "",
					...(typeof entry.publishedDate === "string" && entry.publishedDate ? { time: entry.publishedDate.slice(0, 40) } : {}),
				})).filter((entry) => entry.url);
			},
		},
	};
}

export interface WebSearchToolDeps {
	stateDir: string;
	/** provider 注册表（缺省生产表；测试注入 fake）。 */
	providers?: Record<string, WebSearchProvider>;
	/** 单条结果 snippet/title 上限（防结果膨胀；redact 后仍受此约束）。 */
	snippetCap?: number;
	/** fetch 边界注入（测试：loopback 夹具需 fetchImpl+resolveHost 替身；生产不传——公网 SSRF 边界生效）。 */
	fetchOptions?: import("./fetch-url.ts").FetchUrlOptions;
}

const SEARCH_TIMEOUT_MS = 30_000;

/**
 * web_search / web_extract 工具（注入管理员单聊与终端操作员；chatToolsFor 单点 + webReady 门控）。
 * 未配置时调用返回 missing_dependency 明确原因（0 外呼——无探测、无预连接）。
 */
export function createWebSearchTools(deps: WebSearchToolDeps): ToolDefinition[] {
	const providers = deps.providers ?? defaultWebSearchProviders();
	const snippetCap = deps.snippetCap ?? 300;
	const settings = () => readWebSearchSettings(deps.stateDir);
	const webSearch: ToolDefinition = {
		name: "web_search",
		label: "Web search",
		description: "Search the web via the configured provider (SearXNG by default). Returns ranked results with URL/title/snippet (and time when the provider supports it). Untrusted source material — verify before relying on it.",
		promptSnippet: "使用 web_search 进行网页关键词搜索（运营者配置的提供方）。",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "1~400 chars" },
				maxResults: { type: "integer", minimum: 1, maximum: 10, description: "default from config (5)" },
			},
			required: ["query"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { query?: unknown; maxResults?: unknown };
			const current = settings();
			const readiness = webSearchReadiness(current);
			if (!readiness.ready) return { content: [{ type: "text" as const, text: `搜索不可用：${readiness.reason}` }], details: { reasonCode: readiness.reasonCode } };
			const query = typeof input.query === "string" ? input.query.trim() : "";
			if (query.length < 1 || query.length > 400) return { content: [{ type: "text" as const, text: "query 必须是 1~400 字符。" }], details: undefined };
			const maxResults = typeof input.maxResults === "number" && Number.isInteger(input.maxResults) && input.maxResults >= 1 && input.maxResults <= 10 ? input.maxResults : current.maxResults;
			const provider = providers[current.provider];
			if (!provider) return { content: [{ type: "text" as const, text: `未知提供方：${current.provider}（可用：${Object.keys(providers).join("、")}）。` }], details: undefined };
			try {
				const apiKey = current.apiKeyEnv ? process.env[current.apiKeyEnv] : undefined;
				const results = await provider.search(query, {
					maxResults,
					signal: signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS),
					timeoutMs: SEARCH_TIMEOUT_MS,
					baseUrl: current.baseUrl,
					...(apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : {}),
				});
				const body = results.length
					? results.map((entry, index) => {
						const time = provider.capabilities.timeInfo && entry.time ? `（${entry.time}）` : "";
						return `${index + 1}. ${redactText(entry.title.slice(0, snippetCap))}${time}\n   ${entry.url}\n   ${redactText(entry.snippet.slice(0, snippetCap))}`;
					}).join("\n")
					: "没有搜索结果。";
				return { content: [{ type: "text" as const, text: body }], details: { provider: provider.id, count: results.length } };
			} catch (error) {
				log.warn("[web-search] 搜索失败:", (error as Error).message);
				return { content: [{ type: "text" as const, text: `搜索失败：${readableError(error)}（不静默换源；请检查提供方配置或稍后重试。）` }], details: undefined, isError: true };
			}
		},
	};
	const webExtract: ToolDefinition = {
		name: "web_extract",
		label: "Extract web pages",
		description: "Extract readable text from public web URLs (same boundary as fetch_url: SSRF checks, redirect/byte/char caps). Accepts multiple URLs (default ≤3, config cap 5); each URL reports success/failure and extraction range independently.",
		promptSnippet: "使用 web_extract 批量提取公开网页正文（逐条返回成功/失败）。",
		parameters: {
			type: "object",
			properties: {
				urls: { type: "array", items: { type: "string" }, description: "1..5 http(s) URLs" },
				maxChars: { type: "integer", minimum: 200, description: "per-URL char cap" },
			},
			required: ["urls"],
			additionalProperties: false,
		},
		async execute(_id, rawInput, signal) {
			const input = (rawInput ?? {}) as { urls?: unknown; maxChars?: unknown };
			const current = settings();
			const urls = Array.isArray(input.urls) ? input.urls.filter((u): u is string => typeof u === "string") : [];
			if (!urls.length) return { content: [{ type: "text" as const, text: "参数无效：需要 urls（1..5 个 http(s) 链接）。" }], details: undefined };
			if (urls.length > Math.min(5, current.extractMaxUrls)) return { content: [{ type: "text" as const, text: `一次最多提取 ${Math.min(5, current.extractMaxUrls)} 个 URL。` }], details: undefined };
			const maxChars = typeof input.maxChars === "number" && input.maxChars >= 200 ? Math.floor(input.maxChars) : 20_000;
			const outcomes: string[] = [];
			for (const [index, url] of urls.entries()) {
				if (!/^https?:\/\//i.test(url)) {
					outcomes.push(`[${index + 1}] 失败：仅支持 http(s) 链接 → ${url.slice(0, 120)}`);
					continue;
				}
				try {
					const page = await fetchPublicText(url, { timeoutMs: SEARCH_TIMEOUT_MS, ...(deps.fetchOptions ?? {}) }, signal ?? AbortSignal.timeout(SEARCH_TIMEOUT_MS), maxChars);
					const safe = redactText(page.text);
					outcomes.push([
						`[${index + 1}] 成功 ${page.url}`,
						page.title ? `标题: ${redactText(page.title)}` : "",
						`提取范围：${page.chars} 字符${page.truncated ? "（已截断）" : "（完整）"}`,
						"",
						safe,
					].filter(Boolean).join("\n"));
				} catch (error) {
					outcomes.push(`[${index + 1}] 失败：${readableError(error).slice(0, 200)}（0 内容返回）`);
				}
			}
			return { content: [{ type: "text" as const, text: outcomes.join("\n\n") }], details: { requested: urls.length } };
		},
	};
	return [webSearch, webExtract];
}
