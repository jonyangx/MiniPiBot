import { readRuntimeSection } from "../config/runtime-config.ts";

/**
 * BRD-008 §4.1：工具目录（静态元数据 + 会话投影 + 实时资格交集）。
 *
 * - 宿主工具稳定 ID = `minipibot/<公开名称>`；其他来源 = 运营者来源 ID + 工具名。
 * - `check(scope)` 返回 available | disabled | missing_dependency | conflict |
 *   init_failed | factory_only | restricted 及安全原因码。
 * - 组配置 `tools.groups.<group>=off|direct|deferred`（config.json 运营段，每次投影
 *   现读——与 60s 热加载语义一致）；显式 off 优先；组值只在既有入口与实时资格交集内生效。
 * - 冲突：同 ID 或同公开名且无宿主所有者时相关候选都标 conflict 并撤下；健康项保留。
 * - `claude_code` 使用 factory_only，无注册（模型可见数 0，仅诊断显示）。
 * - 诊断不构造模型、不连外部账户、不起子进程。
 */

export type ToolGroup = "operations" | "web" | "documents" | "coding" | "agents" | "skills" | "history" | "interaction" | "schedule" | "results";
export const TOOL_GROUPS: readonly ToolGroup[] = ["operations", "web", "documents", "coding", "agents", "skills", "history", "interaction", "schedule", "results"];

export type ToolStatus = "available" | "disabled" | "missing_dependency" | "conflict" | "init_failed" | "factory_only" | "restricted";

export type Exposure = "direct" | "deferred";

/** 目录条目声明（宿主注册一次；check 每次投影现查）。 */
export interface ToolEntrySpec {
	/** 宿主稳定 ID：`minipibot/<name>` 或 `<sourceId>/<name>`。 */
	id: string;
	/** SDK 工具名（沿用现有名称）。 */
	name: string;
	group: ToolGroup;
	/** 来源：host | 运营者来源 ID。 */
	source: string;
	/** 披露模式（配置前的目录缺省）。 */
	exposure: Exposure;
	/** 参数摘要（描述/JSON schema 简表；供 tool_describe 等价入口）。 */
	parameters?: Record<string, string>;
	/** 一句话说明。 */
	summary?: string;
	/** 实时资格检查（注入 scope；返回非 available 时执行被守卫拒绝）。 */
	check?: (scope: ToolScope) => { status: ToolStatus; reason?: string };
	/** 缺失依赖描述（诊断输出）。 */
	missingDependency?: string;
}

/** 投影时的调用主体/入口范围。 */
export interface ToolScope {
	entry: string;
	subject: string;
	botId: string;
	/** 会话信任档位（装配/显示用快照）。 */
	trust?: string;
	/** 授权组（已启用组列表）。 */
	authorizedGroups?: readonly ToolGroup[];
}

export interface CatalogEntryStatus {
	id: string;
	name: string;
	group: ToolGroup;
	source: string;
	/** 配置组值与实时资格交集后的最终披露。 */
	exposure: Exposure | "off";
	status: ToolStatus;
	reason?: string;
	missingDependency?: string;
	parameters?: Record<string, string>;
	summary?: string;
}

/** 宿主预留名（冲突时保留宿主侧，拒绝冲突扩展来源）。 */
export const HOST_RESERVED_IDS = "minipibot/";

export interface ToolCatalogOptions {
	/** 组配置读取（config.json tools.groups；缺省返回空 → 各组按条目缺省披露）。 */
	readGroups?: () => Record<string, string>;
}

export class ToolCatalog {
	private readonly entries = new Map<string, ToolEntrySpec>();
	private readonly readGroups: () => Record<string, string>;

	constructor(options?: ToolCatalogOptions) {
		this.readGroups = options?.readGroups ?? (() => readGroupsFromConfig());
	}

	/** 注册目录条目（宿主单点；同 ID 重复注册后者拒绝）。 */
	register(spec: ToolEntrySpec): { ok: boolean; reason?: string } {
		if (!spec.id.startsWith(HOST_RESERVED_IDS) && !spec.id.includes("/")) {
			return { ok: false, reason: "id 必须形如 <source>/<name>" };
		}
		if (this.entries.has(spec.id)) return { ok: false, reason: `duplicate id: ${spec.id}` };
		this.entries.set(spec.id, spec);
		return { ok: true };
	}

	/** factory_only 条目（claude_code 等）：只出现在诊断，不进入任何会话声明。 */
	registerFactoryOnly(id: string, name: string, group: ToolGroup, summary?: string): void {
		this.entries.set(id, { id, name, group, source: "factory", exposure: "deferred", summary, check: () => ({ status: "factory_only" }) });
	}

	list(): ToolEntrySpec[] {
		return [...this.entries.values()];
	}

	get(id: string): ToolEntrySpec | undefined {
		return this.entries.get(id);
	}

	private groupValue(group: ToolGroup): "off" | "direct" | "deferred" | undefined {
		const raw = this.readGroups()[group];
		return raw === "off" || raw === "direct" || raw === "deferred" ? raw : undefined;
	}

	/**
	 * 会话投影：组值 ∩ 实时资格。冲突检测：同公开名在多个来源出现——有宿主所有者时保留
	 * 宿主预留名、冲突来源撤下；无宿主所有者时相关候选都标 conflict 并撤下。
	 */
	project(scope: ToolScope): CatalogEntryStatus[] {
		const groups = this.readGroups();
		const nameCounts = new Map<string, number>();
		for (const entry of this.entries.values()) {
			if (entry.source !== "host") nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
		}
		const hostOwns = new Set<string>();
		for (const entry of this.entries.values()) {
			if (entry.source === "host") hostOwns.add(entry.name);
		}
		const out: CatalogEntryStatus[] = [];
		for (const entry of this.entries.values()) {
			const groupRaw = groups[entry.group];
			const groupValue = groupRaw === "off" || groupRaw === "direct" || groupRaw === "deferred" ? groupRaw : undefined;
			const authorized = !scope.authorizedGroups || scope.authorizedGroups.includes(entry.group);
			// 冲突判定：非宿主来源撞宿主预留名 → 仅冲突来源撤下（宿主保留）；
			// 非宿主来源与其它非宿主来源同公开名 → 都标冲突。
			const duplicate = entry.source !== "host"
				&& (hostOwns.has(entry.name) || (nameCounts.get(entry.name) ?? 0) > 1);
			const checked = entry.check?.(scope) ?? { status: "available" as const };
			let status = checked.status;
			let reason = checked.reason;
			// 显式关闭优先：组 off → disabled；未授权组 → restricted。
			if (groupValue === "off") {
				status = "disabled";
				reason = reason ?? `tools.groups.${entry.group}=off`;
			} else if (!authorized) {
				status = "restricted";
				reason = reason ?? "入口或主体未获该组授权";
			}
			if (duplicate && status === "available") {
				status = "conflict";
				reason = `同公开名在多个来源出现：${entry.name}`;
			}
			// 冲突/禁用/受限条目撤下披露。
			const exposure: Exposure | "off" = status === "available"
				? (groupValue ?? entry.exposure)
				: "off";
			out.push({
				id: entry.id,
				name: entry.name,
				group: entry.group,
				source: entry.source,
				exposure,
				status,
				reason,
				missingDependency: entry.missingDependency,
				parameters: entry.parameters,
				summary: entry.summary,
			});
		}
		return out;
	}

	/** 会话可见条目：available 且 exposure 非 off。 */
	visible(scope: ToolScope): CatalogEntryStatus[] {
		return this.project(scope).filter((entry) => entry.status === "available" && entry.exposure !== "off");
	}

	/** 首轮直接披露的条目。 */
	direct(scope: ToolScope): CatalogEntryStatus[] {
		return this.visible(scope).filter((entry) => entry.exposure === "direct");
	}

	/** 按需发现（deferred）候选：仅当前有权条目传给搜索工厂。 */
	deferred(scope: ToolScope): CatalogEntryStatus[] {
		return this.visible(scope).filter((entry) => entry.exposure === "deferred");
	}

	/** doctor --tools 行：ID、名称、组、来源、入口、状态和缺失依赖。 */
	diagnostics(scope?: ToolScope): Array<Pick<CatalogEntryStatus, "id" | "name" | "group" | "source" | "status" | "reason" | "missingDependency"> & { entry: string }> {
		return this.project(scope ?? { entry: "diagnostic", subject: "operator", botId: "local" }).map((entry) => ({
			id: entry.id,
			name: entry.name,
			group: entry.group,
			source: entry.source,
			entry: scope?.entry ?? "diagnostic",
			status: entry.status,
			reason: entry.reason,
			missingDependency: entry.missingDependency,
		}));
	}
}

/** config.json tools.groups 现读（非法值忽略按缺省）。 */
export function readGroupsFromConfig(): Record<string, string> {
	const section = readRuntimeSection<{ groups?: unknown }>(process.env.MINIPIBOT_STATE_DIR ?? "", "tools", {});
	const groups = section?.groups;
	if (!groups || typeof groups !== "object" || Array.isArray(groups)) return {};
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(groups as Record<string, unknown>)) {
		if ((value === "off" || value === "direct" || value === "deferred") && (TOOL_GROUPS as readonly string[]).includes(key)) {
			out[key] = value;
		}
	}
	return out;
}

/**
 * 进程级默认目录（宿主条目注册单点）。
 * buildChatToolset 注册受管元数据；claude_code 仅 factory_only。
 */
export function defaultToolCatalog(): ToolCatalog {
	const catalog = new ToolCatalog();
	// claude_code：工厂存在可诊断，模型可见数 0（AC-4）。
	catalog.registerFactoryOnly("minipibot/claude_code", "claude_code", "agents", "外部 Claude CLI 委派工厂（本装配未启用；/code claude 走宿主入口）");
	return catalog;
}

/** 进程级共享目录实例（宿主条目注册单点；测试可注入新实例）。 */
export function sharedToolCatalog(): ToolCatalog {
	return defaultToolCatalog();
}
