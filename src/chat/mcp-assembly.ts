import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { readConfigJson } from "../config/runtime-config.ts";
import { clipJson } from "../infra/format.ts";
import { digestOf, ManagedInvocation, type ActionPlan, type ApprovalBinding, type InvocationReceipt, type InvocationScope } from "../agent/tool-invocation.ts";
import { breakerReply, TurnToolBreaker } from "../agent/tool-breaker.ts";
import { TOOL_GROUPS, type ToolCatalog, type ToolGroup } from "../agent/tool-catalog.ts";
import { log } from "../infra/logger.ts";
import { redactText, scopeRefOf } from "../infra/redact.ts";

/**
 * BRD-008 B（FR-5）：MCP 受控装配（src/chat/mcp-assembly.ts，02 §4.5）。
 *
 * 配置单源：`config.json` 的 `mcp.servers` 段（BRD-006 单一载体；不调 SDK 的 loadMcpConfig，
 * 不给 agentDir 留 mcp.json 回退面——全局/项目 mcp.json 零读取，TC-19）。
 *
 * exposure 防线（OBS-1）：SDK 缺省 exposure=codemode 必须在配置层显式覆写——buildLoadedMcpConfig
 * 对每 server 缺省注入 `exposure:"deferred"`、`autoEnableCodemode:false` 恒置、`codemode/oauth/
 * sse/timeout>120/非法 group` 的 server 记入 errors 并跳过（0 连接，诊断 init_failed+原因）。
 *
 * 宿主守卫扩展（R02 收口，D1）：SDK createMcpExtension 独占传输生命周期；宿主守卫在
 * tool_call/tool_result 钩子层收口授权/审批/审计/熔断/并发/产物。D3 探针结论（见
 * test/agent/mcp-hook-probe.test.ts）：事件处理器上下文没有 executeTool——02 §4.5 D3 的
 * 「审批回调经 ctx.executeTool 补执行」不可按字面实现，改为 **armed-retry**：
 *   首次调用 → begin + approval_requested 审计 → managed 卡（block，模型转述）
 *   → /approve（executeManaged=arm：approval_decided 审计 + 武装 HMAC 绑定）
 *   → 模型原样重发（digest 匹配）→ 恰放行一次 → tool_result 结算。
 * 审批语义不变：批准前 0 执行 / 批准后恰 1 次 / 换参重放被 digest 拒 / TTL 5 分钟。
 *
 * OBSP-6（mcp 结构变更生效路径，二择一的定案口径）：**会话 retire 重建后生效**——工厂列表
 * 按会话装配（createBotSession），60s sweeper 既有 retire-on-change 机制重建会话即换新
 * loadConfig；无需进程重启。doctor 提示同口径（见 ops/doctor.ts）。
 *
 * R5 兜底：SDK 1.7.0 的 mcp_servers_change 仅覆盖 registerMcpServer 注册的 server（config.json
 * 加载的不触发），工具清单不可编程枚举——目录降级为「server 聚合项（配置声明 + 诚实标注）+
 * 观察到的工具逐条目（首次调用时登记）」；执行守卫不受影响（tool_call 按名即时校验）。
 */

/* ---------------- 配置读取与 LoadedMcpConfig 构建 ---------------- */

export interface McpServerSpec {
	enabled: boolean;
	/** stdio：command+args+env+cwd；http：url+headers。 */
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	headers?: Record<string, string>;
	exposure: "direct" | "deferred" | "hidden";
	group: ToolGroup;
	toolEffects: Record<string, "read" | "write">;
	timeout: number;
	description?: string;
	/** C 批（Q-4/OBSP-1 probe-gated）：server 显式 sampling 授权意向——SDK 1.7.0 无 server→client
	 * sampling 回调面（探针 test/agent/sdk-seam-probe.test.ts P1 实证同名 API 无关），true 在
	 * 接缝确认前不改变任何行为（默认拒绝=守卫 block+目录标注，终态形态）。 */
	sampling?: boolean;
	/** C 批（sseAdapter 条件接受）："sse" 旧传输经 SseLegacyTransport 注入（sseAdapter=true 才接受）。 */
	type?: "sse";
	/** C 批（oauthEntry 条件接受）：OAuth 授权意向（oauthEntry=true 才接受，凭据走 McpOAuthCredentialStore）。 */
	oauth?: unknown;
}

export interface McpSection {
	enabled: boolean;
	maxInFlight: number;
	servers: Record<string, McpServerSpec>;
}

/** $ENV 插值（config-files 同款语义：字符串值中的 ${NAME} 以 process.env 替换；缺失置空）。 */
function interpolateEnv(value: string): string {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, name: string) => process.env[name] ?? "");
}

/** 读 mcp 段级开关（sseAdapter/oauthEntry——缺省 false 保留 B 拒绝语义）。 */
/** mcp 段开关读取（入参就是 mcp 段本身——此前传整份 config doc，迫使读点全量解析）。 */
function sectionFlag(section: Record<string, unknown>, key: string): boolean {
	return section[key] === true;
}

function parseServerSpec(name: string, raw: unknown, section: Record<string, unknown> = {}): { spec: McpServerSpec } | { error: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `server ${name} 配置必须是对象` };
	const entry = raw as Record<string, unknown>;
	// C 批边界（TC-21/22）：旧 SSE / OAuth / codemode 明确拒绝，不静默降级。
	// C 批受控放宽（NFR-5 只紧不松）：oauth/sse 由 mcp.oauthEntry/mcp.sseAdapter 条件接受——
	// 两开关缺省 false 时保留 B 拒绝语义逐字一致（TC-52 回归钉）。
	if ("oauth" in entry && !sectionFlag(section, "oauthEntry")) {
		return { error: `server ${name}：oauth 授权入口未启用（mcp.oauthEntry=false，缺省）——保持 B 拒绝语义，0 连接` };
	}
	if (entry.type === "sse" && !sectionFlag(section, "sseAdapter")) {
		return { error: `server ${name}：SSE 兼容适配器未启用（mcp.sseAdapter=false，缺省）——保持 B 拒绝语义，0 连接` };
	}
	if (entry.exposure === "codemode") return { error: `server ${name}：exposure=codemode 被 B 批配置层显式禁止（OBS-1；缺省 deferred）` };
	const timeoutRaw = entry.timeout === undefined ? 60 : entry.timeout;
	if (typeof timeoutRaw !== "number" || !Number.isInteger(timeoutRaw) || timeoutRaw < 1 || timeoutRaw > 120) {
		return { error: `server ${name}：timeout 必须是 1..120 秒（NFR-2 上限 120s 不得放宽）` };
	}
	const exposureRaw = entry.exposure === undefined ? "deferred" : entry.exposure;
	if (exposureRaw !== "direct" && exposureRaw !== "deferred" && exposureRaw !== "hidden") {
		return { error: `server ${name}：exposure 必须是 direct/deferred/hidden` };
	}
	const groupRaw = entry.group === undefined ? "agents" : entry.group;
	if (typeof groupRaw !== "string" || !(TOOL_GROUPS as readonly string[]).includes(groupRaw)) {
		return { error: `server ${name}：group 必须是工具组之一（${TOOL_GROUPS.join("/")}）` };
	}
	const toolEffects: Record<string, "read" | "write"> = {};
	if (entry.toolEffects !== undefined) {
		if (!entry.toolEffects || typeof entry.toolEffects !== "object" || Array.isArray(entry.toolEffects)) {
			return { error: `server ${name}：toolEffects 必须是对象` };
		}
		for (const [tool, effect] of Object.entries(entry.toolEffects as Record<string, unknown>)) {
			if (effect !== "read" && effect !== "write") return { error: `server ${name}：toolEffects.${tool} 必须是 read/write` };
			toolEffects[tool] = effect;
		}
	}
	const spec: McpServerSpec = {
		enabled: entry.enabled !== false,
		exposure: exposureRaw,
		group: groupRaw as ToolGroup,
		toolEffects,
		timeout: timeoutRaw,
		...(typeof entry.description === "string" ? { description: entry.description } : {}),
		// C 批 probe-gated / 条件接受键（parseServerSpec 入口已按 sectionFlag 门控 oauth/sse）。
		...(entry.sampling === true ? { sampling: true } : {}),
		...(entry.type === "sse" ? { type: "sse" as const } : {}),
		...("oauth" in entry ? { oauth: entry.oauth } : {}),
	};
	if (typeof entry.command === "string" && entry.command.trim()) {
		// stdio server。
		spec.command = entry.command;
		if (entry.args !== undefined) {
			if (!Array.isArray(entry.args) || !entry.args.every((a) => typeof a === "string")) return { error: `server ${name}：args 必须是字符串数组` };
			spec.args = entry.args as string[];
		}
		if (entry.env !== undefined) {
			if (!entry.env || typeof entry.env !== "object" || Array.isArray(entry.env)) return { error: `server ${name}：env 必须是对象` };
			spec.env = Object.fromEntries(Object.entries(entry.env as Record<string, unknown>).map(([k, v]) => [k, interpolateEnv(String(v))]));
		}
		if (entry.cwd !== undefined && typeof entry.cwd === "string") spec.cwd = entry.cwd;
		return { spec };
	}
	if (typeof entry.url === "string" && /^https?:\/\//.test(entry.url)) {
		// Streamable HTTP server（header 认证；401 → 连接失败 → init_failed，无浏览器流程）。
		spec.url = entry.url;
		if (entry.headers !== undefined) {
			if (!entry.headers || typeof entry.headers !== "object" || Array.isArray(entry.headers)) return { error: `server ${name}：headers 必须是对象` };
			spec.headers = Object.fromEntries(Object.entries(entry.headers as Record<string, unknown>).map(([k, v]) => [k, interpolateEnv(String(v))]));
		}
		return { spec };
	}
	return { error: `server ${name}：需要 command+args（stdio）或 url（Streamable HTTP）` };
}

/**
 * 一次解析同时产出「段视图 + 逐 server 错误」：buildLoadedMcpConfig 此前 readMcpSection 与
 * mcpServerErrors 各读一遍 config.json（同一次调用里两份全量解析）；这里共享同一次解析结果。
 * 不做跨调用缓存——配置热生效必须精确（就地同尺寸重写落在同一时钟 tick 时 stat 键不变）。
 */
function parseMcpState(stateDir: string): { section: McpSection; errors: Array<{ server: string; error: string }> } {
	const fallback: McpSection = { enabled: false, maxInFlight: 4, servers: {} };
	let doc: Record<string, unknown>;
	try {
		doc = readConfigJson(stateDir);
	} catch {
		return { section: fallback, errors: [] };
	}
	const section = doc.mcp;
	if (!section || typeof section !== "object" || Array.isArray(section)) return { section: fallback, errors: [] };
	const raw = section as Record<string, unknown>;
	const maxInFlight = typeof raw.maxInFlight === "number" && Number.isInteger(raw.maxInFlight) && raw.maxInFlight >= 1 && raw.maxInFlight <= 8 ? raw.maxInFlight : 4;
	const servers: Record<string, McpServerSpec> = {};
	const errors: Array<{ server: string; error: string }> = [];
	if (raw.servers && typeof raw.servers === "object" && !Array.isArray(raw.servers)) {
		for (const [name, entry] of Object.entries(raw.servers as Record<string, unknown>)) {
			const parsed = parseServerSpec(name, entry, raw);
			if ("spec" in parsed) servers[name] = parsed.spec;
			else errors.push({ server: name, error: parsed.error });
			// 非法 server 不进 servers（0 连接）——诊断原因见 errors。
		}
	}
	return { section: { enabled: raw.enabled !== false, maxInFlight, servers }, errors };
}

/** 现读 mcp 段（热键：enabled/servers.<n>.enabled 守卫热读；结构变更经会话 retire 重建生效——OBSP-6）。 */
export function readMcpSection(stateDir: string): McpSection {
	return parseMcpState(stateDir).section;
}

/** 逐 server 语义校验（与 readMcpSection 同规则；供诊断与 errors 明细）。 */
export function mcpServerErrors(stateDir: string): Array<{ server: string; error: string }> {
	return parseMcpState(stateDir).errors;
}

/** SDK LoadedMcpConfig 形状（duck-typed：避免 SDK 类型对测试的强耦合）。 */
export interface LoadedMcpConfigLike {
	servers: Array<{ name: string; config: Record<string, unknown>; source: string }>;
	autoEnableCodemode: false;
	errors: string[];
}

/**
 * 构建宿主 SDK `LoadedMcpConfig`（createMcpExtension 的 loadConfig 回调产物）：
 * **只**读 config.json mcp 段；autoEnableCodemode 恒 false（codemode 不启用，OBS-1）；
 * 每 server 缺省 exposure=deferred（SDK 缺省 codemode 在配置层被显式覆写，不可能静默落缺省）；
 * 非法 server 记 errors 并跳过（0 连接）。
 */
export function buildLoadedMcpConfig(stateDir: string): LoadedMcpConfigLike {
	const section = readMcpSection(stateDir);
	const errors = mcpServerErrors(stateDir).map(({ error }) => error);
	const servers: LoadedMcpConfigLike["servers"] = [];
	if (section.enabled) {
		for (const [name, spec] of Object.entries(section.servers)) {
			if (!spec.enabled) continue; // enabled:false 的 server 不下发（0 连接 0 声明；停用即失效）
			const base: Record<string, unknown> = {
				// OBS-1：显式覆写 SDK 缺省 codemode → deferred；autoEnableCodemode 由外层恒 false。
				exposure: spec.exposure,
				timeout: spec.timeout,
				...(spec.description ? { description: spec.description } : {}),
			};
			if (spec.command) {
				servers.push({
					name,
					config: { command: spec.command, ...(spec.args?.length ? { args: spec.args } : {}), ...(spec.env ? { env: spec.env } : {}), ...(spec.cwd ? { cwd: spec.cwd } : {}), ...base },
					source: "config.json:mcp",
				});
			} else if (spec.url) {
				servers.push({
					name,
					config: { url: spec.url, ...(spec.headers ? { headers: spec.headers } : {}), ...base },
					source: "config.json:mcp",
				});
			}
		}
	}
	return { servers, autoEnableCodemode: false, errors };
}

/* ---------------- 宿主守卫扩展（R02 收口） ---------------- */

export interface McpGuardDeps {
	stateDir: string;
	scope: InvocationScope;
	/** 受管管道（分段原语；audit/results 由装配注入）。 */
	invocation: ManagedInvocation;
	/** 实时资格目录（聚合项+观察到的工具条目；同 ID 重复注册静默忽略——进程级目录）。 */
	catalog: ToolCatalog;
	/** managed 审批通道（缺省 = 无通道：write 工具 fail-closed 拒，沿用 A 终端语义）。 */
	requestApproval?: (req: {
		binding: ApprovalBinding;
		display: string;
		why?: string;
		approve: (scope: "once" | "session" | "always") => Promise<InvocationReceipt>;
		deny: () => void;
	}) => Promise<string | null> | string | null;
	/** 会话级熔断（createBotSession 构造后 attachBreaker 接线——与其他工具同轮语义）。 */
	breaker?: TurnToolBreaker;
	maxInFlight?: number;
	/** 审批 TTL（armed 绑定有效期；缺省 5 分钟与 ApprovalGate pendingTtl 一致）。 */
	approvalTtlMs?: number;
	now?: () => number;
}

export interface McpGuardHandle {
	factory: InlineExtension;
	/** MCP deferred 工具名（观察到的、当前配置可达的）——discovery deferredNames 扩展。 */
	deferredToolNames: () => string[];
	/** 激活过滤谓词（tool_search 激活请求里的 mcp__ 名按当前配置实时判定）。 */
	canActivate: (toolName: string) => boolean;
	/** MCP direct 工具名（观察到的、当前声明可达的）——narrowAfterCreate 活动集扩展。 */
	activeToolNames: () => string[];
	/** 诊断：server 状态快照（doctor --tools / 目录聚合项 check 用）。 */
	serversStatus: () => Array<{ server: string; declared: boolean; enabled: boolean; observedTools: number }>;
	/** 绑定会话级工具循环熔断器（createBotSession 构造后注入）。 */
	attachBreaker: (breaker: TurnToolBreaker) => void;
}

/** server/tool 解析（mcp__<server>__<tool>；伪造前缀 0 执行）。 */
function parseMcpToolName(toolName: string): { server: string; tool: string } | undefined {
	if (!toolName.startsWith("mcp__")) return undefined;
	const rest = toolName.slice("mcp__".length);
	const idx = rest.indexOf("__");
	if (idx <= 0 || idx + 2 >= rest.length) return undefined;
	return { server: rest.slice(0, idx), tool: rest.slice(idx + 2) };
}

/** 参数规范化（armed 绑定 digest 用；键排序消除 JSON 序差异，换参重放必拒）。 */
function canonicalArgs(input: unknown): string {
	if (input === null || typeof input !== "object") return JSON.stringify(input ?? null);
	if (Array.isArray(input)) return `[${input.map(canonicalArgs).join(",")}]`;
	const entries = Object.entries(input as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalArgs(v)}`).join(",")}}`;
}

interface ArmedApproval {
	approvalId: string;
	callId: string;
	scopeRef: string;
	toolName: string;
	argsDigest: string;
	expires: number;
	approvedScope: "once" | "session" | "always";
}

interface InFlightCall {
	callId: string;
	plan: ActionPlan;
	server: string;
	armed?: { approvalId: string; approvedScope: string };
}

export function createMcpGuard(deps: McpGuardDeps): McpGuardHandle {
	const now = deps.now ?? Date.now;
	const maxInFlight = deps.maxInFlight ?? 4;
	const approvalTtl = deps.approvalTtlMs ?? 300_000;
	const scopeRef = scopeRefOf(deps.stateDir, [deps.scope.botId, deps.scope.subject, deps.scope.entry, deps.scope.chatKey, deps.scope.taskId]);
	const armed = new Map<string, ArmedApproval>(); // key: toolName\0argsDigest\0scopeRef
	const inFlight = new Map<string, number>();
	const calls = new Map<string, InFlightCall>(); // SDK toolCallId → 受管调用上下文
	/** 观察到的工具（首次调用登记进目录；R5 兜底）。 */
	const observed = new Map<string, { tool: string; group: ToolGroup }>();
	let breaker = deps.breaker;

	const section = (): McpSection => readMcpSection(deps.stateDir);

	/** F44（BRD-048）：过期武装绑定惰性清扫——批准后未重发的条目按 expires 回收，
	 * 不再滞留进程生命周期。回收点：mcp tool_call 入口 + 武装登记前（approve 闭包）；
	 * 无常驻定时器，内存上界 = TTL 窗口（缺省 5 分钟）内未消费的审批数。 */
	function sweepArmed(): number {
		let removed = 0;
		for (const [key, entry] of armed) {
			if (entry.expires < now()) {
				armed.delete(key);
				removed++;
			}
		}
		return removed;
	}

	function planFor(toolName: string, server: string, tool: string, spec: McpServerSpec, input: Record<string, unknown>): ActionPlan {
		return {
			toolId: `mcp/${server}/${tool}`,
			verb: "call",
			effectiveArgs: { argsDigest: digestOf(deps.stateDir, [canonicalArgs(input)]).slice(0, 16) },
			target: toolName,
			backend: spec.command ? "mcp:stdio" : "mcp:http",
			effect: spec.toolEffects[tool] === "read" ? "read" : "write",
		};
	}

	function registerCatalogEntries(): void {
		const current = section();
		for (const [name, spec] of Object.entries(current.servers)) {
			// server 聚合项（R5：配置声明 + 诚实标注；同 ID 重复注册被目录拒绝——进程级单例）。
			deps.catalog.register({
				id: `mcp/${name}`,
				name: `mcp__${name}`,
				group: spec.group,
				source: `mcp/${name}`,
				exposure: "deferred",
				summary: spec.description ?? `MCP server ${name}（配置声明；工具清单按实际调用观察——SDK 未暴露清单事件）`,
				check: () => {
					const live = section();
					const server = live.servers[name];
					if (!live.enabled || !server || !server.enabled) return { status: "disabled" as const, reason: "server 已停用或配置已移除" };
					return { status: "available" as const };
				},
			});
		}
		for (const [key, observedTool] of observed) {
			const [server, tool] = key.split("\u0000");
			// 不变量：observed 键恒为 `${server}\u0000${tool}`（见 observe 处组装）⇒ split 必产生两段；
			// 缺段为不可达防御分支（跳过该条目，不注册）。
			if (server === undefined || tool === undefined) continue;
			deps.catalog.register({
				id: `mcp/${server}/${tool}`,
				name: `mcp__${server}__${tool}`,
				group: observedTool.group,
				source: `mcp/${server}`,
				exposure: "deferred",
				summary: `MCP 工具（观察注册；效果判定 ${spec9Effect(server, tool)}）`,
				check: () => {
					const live = section();
					const serverSpec = live.servers[server];
					if (!live.enabled || !serverSpec || !serverSpec.enabled) return { status: "disabled" as const, reason: "server 已停用或配置已移除" };
					return { status: "available" as const };
				},
			});
		}
	}

	function spec9Effect(server: string, tool: string): "read" | "write" {
		return section().servers[server]?.toolEffects[tool] === "read" ? "read" : "write";
	}

	/** 实时资格：server 存在且 enabled（停用/撤权后旧 schema 下一次调用即失效——BR-002/AC-5）。 */
	function qualification(toolName: string): { server: string; tool: string; spec: McpServerSpec } | { block: string } {
		const parsed = parseMcpToolName(toolName);
		if (!parsed) return { block: `工具名 ${toolName.slice(0, 60)} 不是合法的 mcp__<server>__<tool> 形态（该前缀仅宿主注册）。` };
		const current = section();
		if (!current.enabled) return { block: "MCP 已整体停用（mcp.enabled=false）：本次调用不执行。请重新确认能力来源，不要重试旧引用。" };
		const spec = current.servers[parsed.server];
		if (!spec) return { block: `MCP server「${parsed.server}」不存在或配置非法：调用不执行。` };
		if (!spec.enabled) return { block: `MCP server「${parsed.server}」已停用：旧工具声明已失效，调用不执行（0 后端执行）。` };
		return { server: parsed.server, tool: parsed.tool, spec };
	}

	const factory: InlineExtension = ((pi: unknown) => {
		const api = pi as {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => () => void;
		};
		// tool_call：R02 收口（伪造前缀/越权 server/停用失效 → block 0 执行；熔断；并发；
		// read 免审放行；write 走 managed 卡 + armed-retry）。
		api.on("tool_call", async (rawEvent) => {
			const event = rawEvent as { type?: string; toolName?: string; toolCallId?: string; input?: Record<string, unknown> };
			if (event.type !== "tool_call" || typeof event.toolName !== "string" || !event.toolName.startsWith("mcp__")) return undefined;
			const toolName: string = event.toolName; // 闭包内收窄不跨 await——捕获为常量
			const qualified = qualification(toolName);
			if ("block" in qualified) return { block: true, reason: qualified.block };
			const { server, tool, spec } = qualified;
			// 熔断（NFR-2：与其他工具同语义；第 21 次不启动返引导）。
			if (breaker && breaker.consume(event.toolName)) {
				return { block: true, reason: breakerReply(event.toolName, breaker.limit) };
			}
			const input = (event.input && typeof event.input === "object" ? event.input : {}) as Record<string, unknown>;
			const plan = planFor(toolName, server, tool, spec, input);
			const effect = plan.effect;
			// 同一输入的 canonicalArgs + digest 只算一次（armedKey 与下面的 argsDigest 同源；
			// 大参数下 canonicalArgs 的序列化成本不低）。
			const inputDigest = digestOf(deps.stateDir, [canonicalArgs(input)]);
			const armedKey = `${toolName}\u0000${inputDigest}\u0000${scopeRef}`;
			// 过期重发优先判（保留「批准已超时失效」明示语义；命中条目单独删除后重扫其余）。
			const stale = armed.get(armedKey);
			if (stale && stale.expires < now()) {
				armed.delete(armedKey);
				sweepArmed();
				return { block: true, reason: "该操作的批准已超时失效，请重新发起（将重新出卡）。" };
			}
			// F44：惰性清扫其余过期绑定（批准后未重发条目不滞留进程生命周期）。
			sweepArmed();
			const armedEntry = armed.get(armedKey);
			if (effect === "write" && !armedEntry) {
				// 首次 write 调用：begin + approval_requested → managed 卡（armed-retry，D3 探针结论）。
				if (!deps.requestApproval) {
					return { block: true, reason: "approval_unavailable：该 MCP 工具为写效果（fail-closed 默认需审），当前无审批通道（终端形态或审批模式关闭），调用不执行。" };
				}
				const begun = await deps.invocation.beginInvocation(plan, deps.scope);
				if (!begun.ok) return { block: true, reason: `${begun.receipt.reasonCode ?? begun.receipt.status}：${begun.receipt.summary}` };
				const binding = deps.invocation.recordApprovalRequested(begun.callId, plan, deps.scope, { allowedScopes: ["once"] });
				if (!binding) return { block: true, reason: "audit_unavailable：审批申请持久化失败，操作未执行。" };
				const display = redactText(`${toolName} ${clipJson(input, 240)}`.slice(0, 240));
				const argsDigest = inputDigest;
				const ack = await deps.requestApproval({
					binding,
					display,
					why: `MCP 写操作：${toolName}`,
					// armed-retry（D3 探针结论：事件上下文无 executeTool）：批准 = approval_decided 审计
					// + 武装绑定；真正执行发生在模型原样重发（digest 匹配恰放行一次）→ tool_result 结算。
					approve: async (approvedScope) => {
						const committed = deps.invocation.recordApprovalDecided(begun.callId, plan, deps.scope, binding.approvalId, "approved");
						if (!committed) {
							return {
								callId: begun.callId,
								approvalId: binding.approvalId,
								status: "rejected",
								reasonCode: "audit_unavailable",
								summary: "审批决定持久化失败，批准未生效（未执行）。",
								backend: plan.backend,
								executionStarted: false,
								auditStatus: "unavailable",
								outputState: "none",
							} as InvocationReceipt;
						}
						// F44：登记点即回收点——武装登记前清掉其余过期绑定。
						sweepArmed();
						armed.set(armedKey, {
							approvalId: binding.approvalId,
							callId: begun.callId,
							scopeRef,
							toolName,
							argsDigest,
							expires: now() + approvalTtl,
							approvedScope,
						});
						// 门禁 executeManaged 的回执文本（approvalOutcomeNote 经 router.note 回注模型——
						// BRD-001 R1），模型据此原样重发。
						return {
							callId: begun.callId,
							approvalId: binding.approvalId,
							status: "succeeded",
							summary: "已批准（一次性）：系统将放行该 MCP 工具的下一次原样调用（参数不得变化，恰执行一次并返回结果）。",
							backend: plan.backend,
							executionStarted: false,
							auditStatus: "committed",
							outputState: "none",
						} as InvocationReceipt;
					},
					deny: () => {
						// /deny：approval_decided(denied) + 调用结算 rejected（gate 对 managed 卡的 /deny
						// 不调本闭包时，检查点由重启恢复接手——与 A skill_manage 同语义）。
						if (deps.invocation.recordApprovalDecided(begun.callId, plan, deps.scope, binding.approvalId, "denied")) {
							void deps.invocation.settleInvocation(begun.callId, plan, deps.scope, {
								status: "rejected",
								reasonCode: "approval_denied",
								summary: "用户取消了该 MCP 操作（/deny），未执行。",
								decision: "denied",
							}, { approvalId: binding.approvalId, approvedScope: "once" });
						}
					},
				});
				void ack;
				// 出卡时**不武装** armed（批准前 0 执行——armed 只在 approve 闭包登记）。
				const cardText = typeof ack === "string" && ack ? ack : "已提交审批，等待用户确认。";
				return { block: true, reason: `${cardText}\n审批 ID：${binding.approvalId}（用户 /approve 后请**原样重发该工具调用**——参数不得变化；系统将恰放行一次并返回结果）。` };
			}
			// 过期重发已在 armedKey 查取点前置判定（「批准已超时失效」明示路径不变）——
			// 走到这里 armedEntry（若有）必在 TTL 内。
			// 同步抢占 per-server 并发槽（在任何 await 之前计数，防并行 tool_call TOCTOU 绕过 maxInFlight）。
			const currentInFlight = inFlight.get(server) ?? 0;
			if (currentInFlight >= maxInFlight) {
				return { block: true, reason: `busy：server「${server}」在途调用已达 ${maxInFlight}，请稍后重试。` };
			}
			inFlight.set(server, currentInFlight + 1);
			const releaseSlot = (): void => {
				const left = (inFlight.get(server) ?? 1) - 1;
				if (left <= 0) inFlight.delete(server);
				else inFlight.set(server, left);
			};
			if (!armedEntry) {
				// read/write 直调（免审/直调效果）：begin（requested 审计+检查点）→ markDispatched → 放行。
				try {
					const begun = await deps.invocation.beginInvocation(plan, deps.scope);
					if (!begun.ok) { releaseSlot(); return { block: true, reason: `${begun.receipt.reasonCode ?? begun.receipt.status}：${begun.receipt.summary}` }; }
					const dispatched = await deps.invocation.markDispatched(begun.callId, plan, deps.scope);
					if (!dispatched.ok) { releaseSlot(); return { block: true, reason: `${dispatched.receipt.reasonCode ?? dispatched.receipt.status}：${dispatched.receipt.summary}` }; }
					calls.set(event.toolCallId ?? "", { callId: begun.callId, plan, server });
					observed.set(`${server}\u0000${tool}`, { tool, group: spec.group });
					registerCatalogEntries();
					return undefined; // 放行
				} catch (err) {
					releaseSlot();
					throw err;
				}
			}
			// armed 重发（write，批准后恰一次）：markDispatched（approval_decided 已落）→ 放行 → tool_result 结算。
			try {
				const dispatched = await deps.invocation.markDispatched(armedEntry.callId, plan, deps.scope,
					{ approvalId: armedEntry.approvalId, approvedScope: armedEntry.approvedScope });
				if (!dispatched.ok) {
					armed.delete(armedKey);
					releaseSlot();
					return { block: true, reason: `${dispatched.receipt.reasonCode ?? dispatched.receipt.status}：${dispatched.receipt.summary}` };
				}
				armed.delete(armedKey);
				calls.set(event.toolCallId ?? "", { callId: armedEntry.callId, plan, server, armed: { approvalId: armedEntry.approvalId, approvedScope: armedEntry.approvedScope } });
				observed.set(`${server}\u0000${tool}`, { tool, group: spec.group });
				registerCatalogEntries();
				return undefined; // 放行（恰一次）
			} catch (err) {
				releaseSlot();
				throw err;
			}
		});
		// tool_result：脱敏/溢出产物/结算（唯一终态）/在途递减。
		api.on("tool_result", async (rawEvent) => {
			const event = rawEvent as {
				type?: string;
				toolName?: string;
				toolCallId?: string;
				content?: Array<{ type?: string; text?: string }>;
				isError?: boolean;
			};
			if (event.type !== "tool_result" || typeof event.toolName !== "string" || !event.toolName.startsWith("mcp__")) return undefined;
			const context = calls.get(event.toolCallId ?? "");
			if (!context) return undefined; // 被守卫 block 的调用没有受管上下文（不结算不递减）
			calls.delete(event.toolCallId ?? "");
			inFlight.set(context.server, Math.max(0, (inFlight.get(context.server) ?? 1) - 1));
			const rawText = (event.content ?? []).map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
			const safe = redactText(rawText);
			const receipt = await deps.invocation.settleInvocation(context.callId, context.plan, deps.scope, {
				status: event.isError ? "failed" : "succeeded",
				summary: "",
				text: safe,
				decision: context.armed ? "approved" : "not_applicable",
			}, context.armed ? { approvalId: context.armed.approvalId, approvedScope: context.armed.approvedScope } : undefined);
			log.info("[mcp-guard] settled", { tool: context.plan.toolId, callId: receipt.callId, status: receipt.status, outputState: receipt.outputState });
			// 内容替换：脱敏 + 溢出产物化（>100K → 桩 + tool_result_read 分页）。
			if (receipt.outputState === "stored" && receipt.artifactId) {
				return {
					content: [{ type: "text", text: `${safe.slice(0, 2000)}\n…（完整结果已保存为产物 ${receipt.artifactId.slice(0, 24)}…，用 tool_result_read 分页读取）` }],
				};
			}
			if (safe !== rawText) {
				return { content: [{ type: "text", text: safe }] };
			}
			return undefined;
		});
	}) as InlineExtension;

	registerCatalogEntries();

	return {
		factory,
		deferredToolNames: () => {
			const current = section();
			if (!current.enabled) return [];
			return [...observed.entries()]
				.filter(([key]) => {
					const server = key.split("\u0000")[0];
					// 不变量：observed 键恒为 `${server}\u0000${tool}` ⇒ 首段必在；?? "" 仅为类型面收窄（不可达，查无此 server 同样过滤掉）。
					const spec = current.servers[server ?? ""];
					return Boolean(spec?.enabled) && spec?.exposure === "deferred";
				})
				.map(([key]) => {
					const [server, tool] = key.split("\u0000");
					// 同上：两段必在；?? "" 仅为类型面收窄（不可达分支）。
					return `mcp__${server ?? ""}__${tool ?? ""}`;
				});
		},
		canActivate: (toolName: string) => {
			const qualified = qualification(toolName);
			if ("block" in qualified) return false;
			return qualified.spec.exposure !== "hidden";
		},
		activeToolNames: () => {
			const current = section();
			if (!current.enabled) return [];
			return [...observed.entries()]
				.filter(([key]) => {
					const server = key.split("\u0000")[0];
					// 不变量：observed 键恒为 `${server}\u0000${tool}` ⇒ 首段必在；?? "" 仅为类型面收窄（不可达，查无此 server 同样过滤掉）。
					const spec = current.servers[server ?? ""];
					return Boolean(spec?.enabled) && spec?.exposure === "direct";
				})
				.map(([key]) => {
					const [server, tool] = key.split("\u0000");
					// 同上：两段必在；?? "" 仅为类型面收窄（不可达分支）。
					return `mcp__${server ?? ""}__${tool ?? ""}`;
				});
		},
		serversStatus: () => {
			const current = section();
			return Object.entries(current.servers).map(([server, spec]) => ({
				server,
				declared: true,
				enabled: current.enabled && spec.enabled,
				observedTools: [...observed.keys()].filter((key) => key.startsWith(`${server}\u0000`)).length,
			}));
		},
		attachBreaker: (b: TurnToolBreaker) => { breaker = b; },
	};
}
