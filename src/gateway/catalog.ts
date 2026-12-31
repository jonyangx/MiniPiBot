/**
 * Gateway 统一能力目录与执行桥（BRD-015 R3 + BRD-053 R1）——对外暴露能力的单一真相源。
 * 白名单门禁（fail-closed：名单为空即全拒）+ 两类执行形态：
 *   - script：优先复用 resolveExecutableSkillScriptEntry（支持 solidified python/shell 入口、
 *     packageHash 整包指纹与 args 声明），漂移/归档 fail-closed 拒（绝不降级 prompt）；
 *     兼容 legacy readAdoptedScript 历史采纳路径；
 *   - prompt：SKILL.md 正文剥 frontmatter → createOneShotAsk 一次性无工具 LLM 会话（无 bash/无 memory）。
 * A2A、MCP 与后续 Swarm 出站桥共用本目录，消除协议间口径漂移。
 * 严禁暴露：内置工具、私有 memory、自由 bash、编码委派、审批管理、系统命令、凭据/工作区文件（D4）。
 */
import fs from "node:fs";
import path from "node:path";
import { platformId } from "../infra/platform.ts";
import { hasAdoptedScriptPin, parseSkillCliBins, readAdoptedScript, resolveExecutableSkillScriptEntry, skillAuthorizationIssue, skillPackageFingerprint, stripFrontmatter } from "../chat/skill-reflection.ts";
import type { SkillScriptEntry } from "../chat/skill-script-trust.ts";
import type { AppConfig } from "../config/config.ts";

/** A2A/MCP/Swarm skill 名约定（与 skill-reflection 的 SKILL_NAME_RE 一致）。 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_SKILL_MD_CHARS = 16 * 1024;

export interface CapabilityResolution {
	kind: "script" | "prompt";
	/** kind=script：固定脚本全文（已过哈希/整包指纹校验） */
	script?: string;
	/** kind=script（solidified/入口形态）：入口相对路径与类型 */
	entry?: SkillScriptEntry;
	/** kind=script：真实脚本绝对路径（python 入口执行对象） */
	source?: string;
	/** kind=script：skill 根目录绝对路径 */
	skillRoot?: string;
	/** kind=script：授权来源（solidified | legacy） */
	authorization?: "solidified" | "legacy";
	/** kind=script：固化声明的 requires-env 键 */
	envKeys?: string[];
	/** kind=prompt：SKILL.md 正文（剥 frontmatter，≤16KiB） */
	body?: string;
}

/** BRD-053 R1：能力解析诊断结果（供 Swarm 桥映射统一错误码）。 */
export type CapabilityResolveOutcome =
	| { ok: true; resolution: CapabilityResolution }
	| { ok: false; errorCode: "rejected_policy" | "drift_detected" | "not_found"; reason: string };

/** skill 解析层（读盘：skills/<name>/SKILL.md + 固化/采纳哈希；每次调用读盘——名单内更新免重启生效）。 */
export type CapabilityResolver = (name: string) => CapabilityResolution | null;

/** skill 执行层（生产：runShellScript / executePythonSkillScript / createOneShotAsk；测试注入 fake）。 */
export interface CapabilityExecutors {
	runScript: (skillName: string, script: string, signal?: AbortSignal) => Promise<string>;
	runPrompt: (skillName: string, body: string, instruction: string, signal?: AbortSignal) => Promise<string>;
}

/** 安全读取技能 SKILL.md（拒绝符号链接，防经无认证 Agent Card / MCP Prompts 泄漏宿主机文件）。 */
function readSkillMdNoFollow(config: AppConfig, name: string): string | null {
	const dir = path.join(config.stateDir, "skills", name);
	const file = path.join(dir, "SKILL.md");
	try {
		if (fs.lstatSync(dir).isSymbolicLink()) return null;
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile()) return null;
		return fs.readFileSync(file, "utf8").trim();
	} catch {
		return null;
	}
}

/**
 * 生产 skill 解析器（统一信任源，BRD-053 R1）：
 * 1) 优先 resolveExecutableSkillScriptEntry（solidified 含整包指纹 + python/shell 入口信息）；
 * 2) 兼容 legacy readAdoptedScript；
 * 3) 若存在固化/采纳记录但校验失败（package-drift / entry-drift / archived / legacy pin 漂移），
 *    fail-closed 返回 null（绝不降级到 prompt）；
 * 4) 未绑定脚本 pin 的普通 skill 读 SKILL.md 正文（剥 frontmatter）。
 */
export function createFileSkillResolver(config: AppConfig): CapabilityResolver {
	return (name) => {
		if (!SKILL_NAME_RE.test(name)) return null;
		const executable = resolveExecutableSkillScriptEntry(config, name);
		if (executable) {
			return {
				kind: "script",
				script: executable.script,
				entry: executable.entry,
				source: executable.source,
				skillRoot: executable.skillRoot,
				authorization: executable.authorization,
				...(executable.envKeys?.length ? { envKeys: executable.envKeys } : {}),
			};
		}
		const issue = skillAuthorizationIssue(config, name);
		if (issue === "package-drift" || issue === "entry-drift" || issue === "archived") return null;
		const legacyScript = readAdoptedScript(config, name);
		if (legacyScript !== null) return { kind: "script", script: legacyScript, authorization: "legacy" };
		if (hasAdoptedScriptPin(config, name)) return null;
		const raw = readSkillMdNoFollow(config, name);
		if (!raw) return null;
		const body = stripFrontmatter(raw).slice(0, MAX_SKILL_MD_CHARS);
		return body ? { kind: "prompt", body } : null;
	};
}

/** 带结构化错误码的能力解析（供 Swarm 桥映射 drift_detected / rejected_policy）。 */
export function resolveCapabilityOutcome(
	config: AppConfig,
	exposedSkills: readonly string[],
	name: string,
): CapabilityResolveOutcome {
	if (!SKILL_NAME_RE.test(name) || !exposedSkills.includes(name)) {
		return { ok: false, errorCode: "rejected_policy", reason: `skill「${name}」不在暴露白名单内` };
	}
	const issue = skillAuthorizationIssue(config, name);
	if (issue === "package-drift" || issue === "entry-drift") {
		return {
			ok: false,
			errorCode: "drift_detected",
			reason: issue === "package-drift"
				? `skill「${name}」整包指纹漂移，需重新 /skill solidify ${name} <SHA-256> --refresh`
				: `skill「${name}」入口哈希漂移，需重新 /skill solidify ${name}`,
		};
	}
	if (issue === "archived") {
		return { ok: false, errorCode: "rejected_policy", reason: `skill「${name}」已归档` };
	}
	const resolved = createFileSkillResolver(config)(name);
	if (!resolved) {
		return { ok: false, errorCode: "not_found", reason: `skill「${name}」不可解析或脚本哈希校验失败` };
	}
	return { ok: true, resolution: resolved };
}

/** 生产 skill 描述（agent card / MCP tools list / Swarm capabilities 共用）：frontmatter description，否则正文首行截断。 */
export function fileSkillDescription(config: AppConfig, name: string): string {
	const raw = SKILL_NAME_RE.test(name) ? readSkillMdNoFollow(config, name) : null;
	if (!raw) return `skill ${name}`;
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
	const desc = fm?.[1]?.split("\n").find((l) => l.startsWith("description:"))?.slice(12).trim();
	if (desc) return desc.slice(0, 200);
	const firstLine = stripFrontmatter(raw).split("\n").find((l) => l.trim()) ?? "";
	return firstLine.trim().slice(0, 200);
}

/** BRD-053 R1 / bot-swarm-dsh 2.1 对齐：单个技能的结构化能力声明。 */
export interface SwarmSkillCapability {
	name: string;
	kind: "python" | "shell" | "prompt";
	argsSupported: boolean;
	cliBins?: string[];
	packageHash?: string;
	requiresApproval: boolean;
	effect: "read" | "write" | "unknown";
	description: string;
	authorization?: "solidified" | "legacy" | "prompt";
}

/** BRD-053 R1 / bot-swarm-dsh 2.1 对齐：MiniPiBot 节点上报给中心协调器的能力清单。 */
export interface SwarmNodeCapabilities {
	agentKind: "minipibot";
	agentVersion: string;
	platform: string;
	maxConcurrent: number;
	trustMode: "solidified-only" | "readonly-plus-solidified" | "local-admin-approval";
	modes: Array<"skill-exec" | "prompt" | "readonly-diag">;
	skills: SwarmSkillCapability[];
}

/** 导出供 bot-swarm-dsh `hello.capabilities` / `capabilities_update` 使用的结构化能力快照。 */
export function exportSwarmCapabilities(
	config: AppConfig,
	opts: {
		skills: readonly string[];
		agentVersion: string;
		platform?: string;
		maxConcurrent?: number;
		trustMode?: SwarmNodeCapabilities["trustMode"];
		includeReadonlyDiag?: boolean;
	},
): SwarmNodeCapabilities {
	const trustMode = opts.trustMode ?? "solidified-only";
	const allowed = [...new Set(opts.skills.filter((n) => SKILL_NAME_RE.test(n)))];
	const resolver = createFileSkillResolver(config);
	const skills: SwarmSkillCapability[] = [];
	for (const name of allowed) {
		const resolved = resolver(name);
		if (!resolved) continue;
		const description = fileSkillDescription(config, name);
		if (resolved.kind === "script") {
			const rawMd = readSkillMdNoFollow(config, name) ?? "";
			const kind = resolved.entry?.kind === "python" ? "python" : "shell";
			const cliBins = kind === "python" ? parseSkillCliBins(rawMd) : [];
			const packageHash = resolved.skillRoot ? skillPackageFingerprint(resolved.skillRoot) : undefined;
			skills.push({
				name,
				kind,
				argsSupported: kind === "python",
				...(cliBins.length ? { cliBins } : {}),
				...(packageHash ? { packageHash } : {}),
				requiresApproval: false,
				effect: resolved.authorization === "solidified" ? "read" : "unknown",
				description,
				authorization: resolved.authorization ?? "legacy",
			});
		} else {
			skills.push({
				name,
				kind: "prompt",
				argsSupported: false,
				requiresApproval: false,
				effect: "read",
				description,
				authorization: "prompt",
			});
		}
	}
	const modes: SwarmNodeCapabilities["modes"] = ["skill-exec", "prompt"];
	if (opts.includeReadonlyDiag !== false) modes.push("readonly-diag");
	return {
		agentKind: "minipibot",
		agentVersion: opts.agentVersion,
		// 平台标识走平台层唯一来源（platform-guard；arch 非受限面，拼装在本层完成）。
		platform: opts.platform ?? `${platformId()}-${process.arch}`,
		maxConcurrent: Math.max(1, Math.floor(opts.maxConcurrent ?? 1)),
		trustMode,
		modes,
		skills,
	};
}

export interface CapabilityCatalogOptions {
	/** 本目录可解析的暴露名单（并集；空名单 = 一切调用拒绝，fail-closed） */
	skills: string[];
	resolver: CapabilityResolver;
	describe: (name: string) => string;
	executors: CapabilityExecutors;
}

export class CapabilityCatalog {
	private readonly skills: string[];
	private readonly resolver: CapabilityResolver;
	private readonly describeFn: (name: string) => string;
	private readonly executors: CapabilityExecutors;

	constructor(opts: CapabilityCatalogOptions) {
		this.skills = [...new Set(opts.skills.filter((n) => SKILL_NAME_RE.test(n)))];
		this.resolver = opts.resolver;
		this.describeFn = opts.describe;
		this.executors = opts.executors;
	}

	/** 暴露名单（已过滤非法名）；card / tools list 顺序稳定。 */
	list(): string[] {
		return [...this.skills];
	}

	isExposed(name: string): boolean {
		return this.skills.includes(name);
	}

	describe(name: string): string {
		return this.describeFn(name) || `skill ${name}`;
	}

	/** 解析 skill（读盘）；名单外返回 null（调用方不得据此执行）。 */
	resolve(name: string): CapabilityResolution | null {
		if (!this.isExposed(name)) return null;
		return this.resolver(name);
	}

	/**
	 * 执行已解析的 capability（调用方须先经白名单 + resolve；本层不再重复鉴权——
	 * 鉴权在 gateway 门禁与各协议适配器，纵深防御在 runShellScript/oneShot 内部）。
	 */
	async execute(name: string, resolution: CapabilityResolution, instruction: string, signal?: AbortSignal): Promise<string> {
		if (resolution.kind === "script") {
			return this.executors.runScript(name, resolution.script ?? "", signal);
		}
		return this.executors.runPrompt(name, resolution.body ?? "", instruction, signal);
	}
}

export { SKILL_NAME_RE };
