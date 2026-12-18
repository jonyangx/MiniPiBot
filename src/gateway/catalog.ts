/**
 * Gateway 统一能力目录与执行桥（BRD-015 R3）——对外暴露能力的单一真相源。
 * 白名单门禁（fail-closed：名单为空即全拒）+ 两类执行形态（与既有信任模型逐字节一致）：
 *   - script：readAdoptedScript SHA-256 哈希绑定校验（漂移即拒）→ runShellScript 全套护栏无参执行；
 *   - prompt：SKILL.md 正文剥 frontmatter → createOneShotAsk 一次性无工具 LLM 会话（无 bash/无 memory）。
 * A2A 与 MCP 共用本目录，解析/描述/哈希漂移拒绝行为完全一致——消除协议间口径漂移（G4）。
 * 严禁暴露：内置工具、私有 memory、自由 bash、编码委派、审批管理、系统命令、凭据/工作区文件（D4）。
 */
import fs from "node:fs";
import path from "node:path";
import { hasAdoptedScriptPin, readAdoptedScript, stripFrontmatter } from "../chat/skill-reflection.ts";
import type { AppConfig } from "../config/config.ts";

/** A2A/MCP skill 名约定（与 skill-reflection 的 SKILL_NAME_RE 一致）。 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_SKILL_MD_CHARS = 16 * 1024;

export interface CapabilityResolution {
	kind: "script" | "prompt";
	/** kind=script：固定脚本全文（已过哈希校验） */
	script?: string;
	/** kind=prompt：SKILL.md 正文（剥 frontmatter，≤16KiB） */
	body?: string;
}

/** skill 解析层（读盘：skills/<name>/SKILL.md + 采纳哈希；每次调用读盘——名单内更新免重启生效）。 */
export type CapabilityResolver = (name: string) => CapabilityResolution | null;

/** skill 执行层（生产：runShellScript / createOneShotAsk；测试注入 fake）。 */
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
 * 生产 skill 解析器：先读已采纳固定脚本（readAdoptedScript 含 sha256 哈希校验）。
 * 若存在已采纳脚本哈希 pin 但校验失败（漂移/缺失/符号链接），fail-closed 返回 null（绝不降级到 prompt）；
 * 未绑定脚本 pin 的普通 skill 读 SKILL.md 正文（剥 frontmatter）。
 */
export function createFileSkillResolver(config: AppConfig): CapabilityResolver {
	return (name) => {
		if (!SKILL_NAME_RE.test(name)) return null;
		const script = readAdoptedScript(config, name);
		if (script !== null) return { kind: "script", script };
		if (hasAdoptedScriptPin(config, name)) return null;
		const raw = readSkillMdNoFollow(config, name);
		if (!raw) return null;
		const body = stripFrontmatter(raw).slice(0, MAX_SKILL_MD_CHARS);
		return body ? { kind: "prompt", body } : null;
	};
}

/** 生产 skill 描述（agent card / MCP tools list 共用）：frontmatter description，否则正文首行截断。 */
export function fileSkillDescription(config: AppConfig, name: string): string {
	const raw = SKILL_NAME_RE.test(name) ? readSkillMdNoFollow(config, name) : null;
	if (!raw) return `skill ${name}`;
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
	const desc = fm?.[1]?.split("\n").find((l) => l.startsWith("description:"))?.slice(12).trim();
	if (desc) return desc.slice(0, 200);
	const firstLine = stripFrontmatter(raw).split("\n").find((l) => l.trim()) ?? "";
	return firstLine.trim().slice(0, 200);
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
