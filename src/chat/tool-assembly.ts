import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";
import { scopeRefOf } from "../infra/redact.ts";
import { ToolResultStore } from "../infra/tool-results.ts";
import { ToolAuditStore } from "../infra/tool-audit.ts";
import { ManagedInvocation, type InvocationScope } from "../agent/tool-invocation.ts";
import { wrapWithExecutionGuard, type DiscoveryHostOptions } from "../agent/tool-discovery.ts";
import { sharedToolCatalog, type ToolCatalog, type ToolScope } from "../agent/tool-catalog.ts";
import { TaskInteractionStore } from "./task-interaction.ts";
import { SkillCatalog } from "./skill-catalog.ts";
import { SkillVersionStore } from "./skill-versions.ts";
import { resolveExecutableSkillScriptEntry, skillAuthorizationIssue } from "./skill-reflection.ts";
import type { PiCodingInvocation } from "../../tools/pi-coding.ts";
import { listWorkOrders } from "./workorder-store.ts";
import { installSkillPackage } from "./skill-install.ts";
import {
	createCronjobManageTool,
	createInteractionTools,
	createProjectVerifyTool,
	createSessionSearchTool,
	createSkillManageTool,
	createSkillViewTools,
	createToolResultReadTool,
	type ManagedToolDeps,
} from "./host-tools.ts";

/**
 * BRD-008 A：受管工具的进程级装配单点（assembly.ts 消费）。
 *
 * - 目录元数据注册一次；投影按入口/主体实时过滤（trustFor/chatToolsFor 语义不变）。
 * - 结果存储/审计/交互/技能目录均进程级单例（同 stateDir 只建一份）。
 * - 发现工厂仅在获权会话存在 deferred 候选时挂载（SDK tool_search；受限 API 包装）。
 * - 故障隔离：任一新工具构造失败只降级该工具（诊断 init_failed），不影响其余能力。
 */

/** per-process 单例（keyed by stateDir）。 */
const instances = new Map<string, {
	results: ToolResultStore;
	audit: ToolAuditStore;
	interactions: TaskInteractionStore;
	skillCatalog: SkillCatalog;
	catalog: ToolCatalog;
}>();

export function toolAssemblyFor(config: AppConfig): {
	results: ToolResultStore;
	audit: ToolAuditStore;
	interactions: TaskInteractionStore;
	skillCatalog: SkillCatalog;
	catalog: ToolCatalog;
} {
	let assembled = instances.get(config.stateDir);
	if (!assembled) {
		assembled = {
			results: new ToolResultStore({ stateDir: config.stateDir }),
			audit: new ToolAuditStore({ stateDir: config.stateDir }),
			interactions: new TaskInteractionStore({ stateDir: config.stateDir }),
			skillCatalog: new SkillCatalog({
				stateDir: config.stateDir,
				store: new SkillVersionStore(config.stateDir),
				install: (skill, source, authorize) => installSkillPackage(config, skill, source, authorize),
			}),
			catalog: sharedToolCatalog(config.stateDir),
		};
		instances.set(config.stateDir, assembled);
	}
	return assembled;
}

/** 宿主编码入口用真实主体构造受管调用，并在执行前复查授权。 */
export function createCodingInvocation(config: AppConfig, scope: InvocationScope, authorize?: () => boolean): PiCodingInvocation {
	const { audit, results } = toolAssemblyFor(config);
	const invocation = new ManagedInvocation({
		config: { stateDir: config.stateDir },
		audit, results,
		requireApprovalHandler: true,
		authorize: () => authorize?.() === false ? { ok: false, reasonCode: "authorization_revoked" } : { ok: true },
		execute: async () => ({ text: "" }),
	});
	return { invocation, scope, results };
}

/** 目录条目注册（受管工具元数据；buildChatToolset 一次）。 */
export function registerCatalogEntries(catalog: ToolCatalog, entries: Array<{ id: string; name: string; group: Parameters<ToolCatalog["register"]>[0]["group"]; exposure: "direct" | "deferred"; summary?: string; /** 实时资格（web 工具的就绪性：未配置提供方 → missing_dependency）。 */ check?: () => { status: "available" | "missing_dependency" | "init_failed"; reason?: string; missingDependency?: string } }>): void {
	for (const entry of entries) {
		const check = entry.check
			? (): { status: "available" | "missing_dependency" | "init_failed"; reason?: string; missingDependency?: string } => entry.check!()
			: (): { status: "available" } => ({ status: "available" });
		catalog.register({
			id: entry.id,
			name: entry.name,
			group: entry.group,
			source: "host",
			exposure: entry.exposure,
			summary: entry.summary,
			check: check as Parameters<ToolCatalog["register"]>[0]["check"],
		});
	}
}

export interface ManagedToolsOptions {
	config: AppConfig;
	/** 当前会话信任/主体。 */
	scope: ToolScope;
	chatKey: string;
	fromUserid: string;
	/** 受管审批通道（企微管理员审批模式；终端模型 = false → skill_manage 拒绝）。 */
	hasApprovalChannel: boolean;
	authorize?: () => boolean;
	/** 需审工具的出卡闭包（宿主接线 ApprovalGate.request(kind=managed)）。 */
	requestManagedApproval?: ManagedToolDeps["invocation"] extends never ? never : ConstructorParameters<typeof ManagedInvocation>[0]["requestApproval"];
	/** 模型侧定时工作流管理器（serve/cli 装配；缺省不注入 cronjob_manage）。 */
	cronjob?: {
		manage: (scope: { owner: string; botId: string; chatKey: string; isTerminal?: boolean }, input: unknown) => Promise<string>;
	};
	isTerminal?: boolean;
	projectVerify?: Parameters<typeof createProjectVerifyTool>[0];
}

/**
 * 构造该会话的受管工具集（direct + deferred 全量；披露由 discovery/目录控制——
 * deferred 工具注册为 exposure:"deferred" 的 ToolDefinition，默认不声明，搜索后同会话可用）。
 * 返回 null = 该入口无任何受管工具（无工具会话最小装配不变）。
 */
export function buildManagedTools(options: ManagedToolsOptions): {
	direct: ToolDefinition[];
	deferred: ToolDefinition[];
	/** 发现工厂的宿主侧选项（SDK 工厂由 createBotSession 在 loadSdk 后接线）。 */
	discovery?: DiscoveryHostOptions;
} | null {
	const assembled = toolAssemblyFor(options.config);
	const scopeRefBase = `${options.config.stateDir}`;
	const skillScope = { chatKey: options.chatKey, subject: options.chatKey, isOperator: options.isTerminal };
	const invocation = new ManagedInvocation({
		config: { stateDir: options.config.stateDir },
		audit: assembled.audit,
		results: assembled.results,
		authorize: () => options.authorize?.() === false ? { ok: false, reasonCode: "authorization_revoked" } : { ok: true },
		requestApproval: options.requestManagedApproval,
		// OBSP-1（GATE2 跨批缺陷修复）：生产装配不再占位——按 toolId 路由到真实执行段。
		// 旧占位 `execute: async () => ({ text: "" })` 导致模型侧 skill_manage 四 op 显式批准后
		// 实际变更不执行、回执却 succeeded（测试自建实例注入真实 execute 故未暴露）。
		execute: async (plan) => {
			if (plan.toolId === "minipibot/skill_manage") {
				const args = plan.effectiveArgs as { name?: unknown; sourceId?: unknown; expectedVersion?: unknown; fingerprint?: unknown; candidate?: unknown };
				const result = await assembled.skillCatalog.manage({ ...skillScope, authorize: options.authorize }, {
					op: plan.verb as "install" | "update" | "archive" | "rollback",
					name: typeof args.name === "string" ? args.name : String(plan.target ?? ""),
					sourceId: typeof args.sourceId === "string" ? args.sourceId : undefined,
					expectedVersion: typeof args.expectedVersion === "string" ? args.expectedVersion : undefined,
					fingerprint: typeof args.fingerprint === "string" ? args.fingerprint : undefined,
					candidate: (args.candidate && typeof args.candidate === "object")
						? args.candidate as { title: string; summary: string; draft: string }
						: undefined,
					// 批准即确认：执行段只在审批绑定 approve 闭包内到达（approval_decided 已落审计）。
					confirmed: true,
				});
				return result.ok
					? { text: result.detail || `已${plan.verb === "install" ? "安装" : plan.verb === "update" ? "提交候选版本" : plan.verb === "archive" ? "归档" : "回退"}技能 ${plan.target ?? ""}${result.version ? `（版本 ${result.version.slice(0, 12)}）` : ""}。` }
					: { text: "", error: `${result.reason}${result.detail ? `：${result.detail}` : ""}` };
			}
			// 其他 toolId：宿主尚未注册真实执行段——按失败结算（不静默 succeeded）。
			return { text: "", error: `工具 ${plan.toolId} 没有注册执行段（宿主装配缺口）` };
		},
	});
	const direct: ToolDefinition[] = [];
	const deferred: ToolDefinition[] = [];
	const invocationScope: InvocationScope = {
		botId: options.scope.botId,
		subject: options.scope.subject,
		entry: options.scope.entry,
		chatKey: options.chatKey,
	};
	const scopeRef = managedScopeRef(scopeRefBase, invocationScope);
	try {
		// P2（2026-12，token 效率）：低频重 schema 工具转 deferred——注册进会话但默认不声明，
		// tool_search 检索激活后同会话可用（省每轮 schema 成本；激活后整会话免重复检索）。
		if (options.projectVerify) deferred.push(createProjectVerifyTool(options.projectVerify));
		deferred.push(createToolResultReadTool({
			results: assembled.results, scopeRef,
			workOrderScope: invocationScope.entry === "wecom" ? (taskId) => {
				const order = listWorkOrders(options.config, options.chatKey).find((record) =>
					record.id === taskId && record.chatKey === invocationScope.chatKey && record.owner === invocationScope.subject);
				return order ? managedScopeRef(scopeRefBase, { ...invocationScope, entry: "workorder", taskId }) : undefined;
			} : undefined,
		}));
		deferred.push(createSessionSearchTool({ stateDir: options.config.stateDir, chatKey: options.chatKey }));
		const [skillsList, skillView] = createSkillViewTools({
			catalog: assembled.skillCatalog, scope: skillScope,
			solidified: (name) => resolveExecutableSkillScriptEntry(options.config, name) !== null,
			solidifiedIssue: (name) => skillAuthorizationIssue(options.config, name),
		});
		// 不变量：createSkillViewTools 恒返回 [listTool, viewTool] 两件；缺件为不可达防御分支（跳过注册）。
		if (skillsList) direct.push(skillsList);
		if (skillView) deferred.push(skillView);
		direct.push(createSkillManageTool({
			invocation,
			scope: invocationScope,
			scopeRef,
			catalog: assembled.skillCatalog,
			skillScope,
			hasApprovalChannel: options.hasApprovalChannel,
		}));
		direct.push(...createInteractionTools({ interactions: assembled.interactions, chatKey: options.chatKey }));
		if (options.cronjob) {
			// 定时工作流管理是间歇性操作（配置/启停时才用）——deferred（P2）。
			deferred.push(createCronjobManageTool({
				manage: options.cronjob.manage,
				owner: options.fromUserid,
				botId: options.scope.botId,
				chatKey: options.chatKey,
				isTerminal: options.isTerminal,
			}));
		}
	} catch (err) {
		// 故障隔离：单个受管工具构造失败只降级该组（诊断可见），其余能力保留。
		log.warn("[tool-assembly] managed tool construction failed:", (err as Error).message);
	}
	const guardNames = new Set([...direct, ...deferred].map((tool) => tool.name));
	const guard = (name: string): boolean => {
		// 实时资格：目录投影 available 才放行（deferred/direct 一致；组配置 off 即拒）。
		const entry = assembled.catalog.get(`minipibot/${name}`);
		if (!entry) return true; // 非目录受管工具走各自工具内边界
		const visible = assembled.catalog.visible(options.scope).some((candidate) => candidate.name === name);
		return visible && guardNames.has(name);
	};
	const guardedDirect = direct.map((tool) => wrapWithExecutionGuard(tool, guard));
	// deferred 工具注册进会话但默认不声明（SDK exposure:"deferred"；tool_search 激活后同会话可用）。
	const guardedDeferred = deferred.map((tool) => ({ ...wrapWithExecutionGuard(tool, guard), exposure: "deferred" as const }));
	// 发现工厂选项：仅存在 deferred 候选时挂载（§4.1）；SDK 工厂在 createBotSession 内接线。
	const discovery = deferred.length
		? {
			deferredNames: () => deferred.map((tool) => tool.name),
			guard,
			activeNames: () => guardedDirect.map((tool) => tool.name),
		}
		: undefined;
	return { direct: guardedDirect, deferred: guardedDeferred, discovery };
}

/** 受管作用域摘要（与 ManagedInvocation.scopeRef 完全一致，产物授权比对同 stateDir 稳定）。 */
export function managedScopeRef(stateDir: string, scope: string | InvocationScope): string {
	if (typeof scope === "string") return scopeRefOf(stateDir, [scope]);
	return scopeRefOf(stateDir, [scope.botId, scope.subject, scope.entry, scope.chatKey, scope.taskId]);
}
