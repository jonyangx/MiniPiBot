import { readableError } from "../infra/error-message.ts";
import { sha256Of } from "../infra/format.ts";
import fs from "node:fs";
import path from "node:path";
import { readRuntimeSection, updateRuntimeSection } from "../config/runtime-config.ts";
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import type { SkillVersionStore } from "./skill-versions.ts";

/**
 * BRD-008 §4.5：本地技能来源与版本管理（skills_list / skill_view / skill_manage，AC-5）。
 *
 * - `skills.sources[]` 由运营者声明 `{id, root, scope: operator|shared|chat, ownerKey?}`；
 *   缺省只有已安装技能与该主体的已验收版本，无新增来源根、禁止任意路径扫描。
 * - 列举/预览按来源 ID 与技能名寻址；相对文件拒绝 `..`、符号链接与敏感目标；
 *   realpath 包含关系校验；正文/配套文本每页 8 KiB；每页最多 20 条。
 * - manage：install（来源+指纹）/ update（当前版本+候选）/ archive / rollback（期望当前版本）。
 *   企微模型请求经原单聊 ApprovalGate once 续办；无审批通道返回 approval_unavailable，
 *   正式写入/草稿/生效变更数为 0。
 * - 版本权威：SkillVersionStore（stage/activate/rollback/archive 已有事务队列）；
 *   归档版本从活跃列表/新会话披露消失，直接请求运行被拒；有权作用域保留归档标记。
 */

export const SKILL_PAGE_BYTES = 8192;
export const SKILLS_PAGE_SIZE = 20;
import { isSensitiveSkillPath, readSkillPackage, type SkillPackage } from "./skill-install.ts";

export interface SkillSource {
	id: string;
	root: string;
	scope: "operator" | "shared" | "chat";
	/** chat 来源必须带完整入口/Bot/主体标识。 */
	ownerKey?: string;
}

export interface SkillSourceScope {
	/** 当前主体（chatKey / 终端操作员标识）。 */
	subject: string;
	/** 是否终端操作员（operator 来源限本机）。 */
	isOperator?: boolean;
}

export interface SkillCatalogDeps {
	stateDir: string;
	/** 版本仓储（SkillVersionStore 已有事务队列）。 */
	store: {
		get(chatKey: string, name: string, version?: string): Promise<{ version: string; title: string; summary: string; draft: string; owner: string; scope: string; sourceHash: string; activatedAt?: number } | undefined>;
		list(chatKey: string): Promise<Array<{ name: string; version: string; title: string; summary: string; activatedAt?: number; scope: string }>>;
		listWithArchives?: SkillVersionStore["listWithArchives"];
		stage(input: { name: string; title: string; summary: string; draft: string; owner: string; scope: "chat" | "global" }): Promise<unknown>;
		activate(chatKey: string, name: string, version: string): Promise<unknown>;
		rollback(chatKey: string, name: string, scope?: "chat" | "global"): Promise<unknown>;
		archive(chatKey: string, name: string, scope?: "chat" | "global"): Promise<unknown>;
		effectiveScriptVersion?(chatKey: string, name: string): Promise<unknown | null | undefined>;
	};
	/** 安装（既有 installSkill：目录识别/名称规则/约束/指纹由其承担）。 */
	install?: (skill: SkillPackage, source: string, authorize: () => boolean) => Promise<string>;
}

export interface SkillCatalogScope extends SkillSourceScope {
	chatKey: string;
}

/** 运营者来源声明（config.json skills.sources；缺省空 = 只用已安装+已验收版本）。 */
export function readSkillSources(stateDir: string): SkillSource[] {
	const section = readRuntimeSection<{ sources?: unknown }>(stateDir, "skills", {});
	const sources = section?.sources;
	if (!Array.isArray(sources)) return [];
	const out: SkillSource[] = [];
	for (const raw of sources) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		if (typeof entry.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(entry.id)) continue;
		if (typeof entry.root !== "string" || !path.isAbsolute(entry.root)) continue;
		if (entry.scope !== "operator" && entry.scope !== "shared" && entry.scope !== "chat") continue;
		if (entry.scope === "chat" && typeof entry.ownerKey !== "string") continue;
		out.push({ id: entry.id, root: entry.root, scope: entry.scope, ...(typeof entry.ownerKey === "string" ? { ownerKey: entry.ownerKey } : {}) });
	}
	return out;
}

/** 来源可见性：operator 限本机操作员；shared 两端有资格者可读；chat 限 ownerKey。 */
function sourceVisible(source: SkillSource, scope: SkillCatalogScope): boolean {
	if (source.scope === "operator") return Boolean(scope.isOperator);
	if (source.scope === "chat") return source.ownerKey === scope.chatKey;
	return true;
}

/** 路径安全：拒绝 ..、符号链接、敏感目标；realpath 必须仍在 root 内。 */
function safeSkillPath(root: string, relative: string): string | undefined {
	if (relative.includes("..") || path.isAbsolute(relative)) return undefined;
	const full = path.resolve(root, relative);
	if (full !== root && !full.startsWith(root + path.sep)) return undefined;
	if (isSensitiveSkillPath(relative)) return undefined;
	try {
		if (fs.lstatSync(full).isSymbolicLink()) return undefined;
		const real = fs.realpathSync(full);
		const realRoot = fs.realpathSync(root);
		if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return undefined;
		return full;
	} catch {
		return undefined;
	}
}

export interface SkillCatalogEntry {
	name: string;
	sourceId: string;
	title?: string;
	summary?: string;
	/** 活跃版本（SkillVersionStore 权威）与指纹。 */
	activeVersion?: string;
	fingerprint?: string;
	archived?: boolean;
}

export interface SkillListPage {
	ok: boolean;
	reason?: "invalid_input" | "not_found";
	entries?: SkillCatalogEntry[];
	nextCursor?: string | null;
}

export class SkillCatalog {
	private readonly deps: SkillCatalogDeps;

	constructor(deps: SkillCatalogDeps) {
		this.deps = deps;
	}

	private sources(): SkillSource[] {
		return readSkillSources(this.deps.stateDir);
	}

	private async sourcePackage(scope: SkillCatalogScope, sourceId: string, name: string): Promise<SkillPackage | undefined> {
		const source = this.sources().find((candidate) => candidate.id === sourceId);
		if (!source || !sourceVisible(source, scope)) return undefined;
		const skillFile = safeSkillPath(source.root, path.join(name, "SKILL.md"));
		if (!skillFile) return undefined;
		const skill = await readSkillPackage(path.dirname(skillFile));
		return skill.name === name ? skill : undefined;
	}

	/** 已安装技能目录（<stateDir>/skills/<name>/SKILL.md；唯一挂载点）。 */
	private installedSkillNames(query: string): string[] {
		const dir = path.join(this.deps.stateDir, "skills");
		try {
			return fs.readdirSync(dir).filter((name) => {
				if (name.startsWith(".") || (query && !name.toLowerCase().includes(query))) return false;
				try {
					return fs.statSync(path.join(dir, name)).isDirectory() && fs.existsSync(path.join(dir, name, "SKILL.md"));
				} catch {
					return false;
				}
			});
		} catch {
			return [];
		}
	}

	/** skills_list：来源×已装×活跃版本（≤20/页；query 过滤）。 */
	async list(scope: SkillCatalogScope, input?: { query?: string; sourceId?: string; cursor?: number }): Promise<SkillListPage> {
		const query = input?.query?.trim().toLowerCase() ?? "";
		const offset = input?.cursor ?? 0;
		const entries: SkillCatalogEntry[] = [];
		// 1) 已安装目录（skills/<name>）。
		const activeByName = new Map<string, { version: string; title: string; summary: string; activatedAt?: number }>();
		const { store } = this.deps;
		let versionArchives: Set<string> | undefined;
		try {
			const snapshot = await store.listWithArchives?.(scope.chatKey);
			versionArchives = snapshot?.archived;
			const active = snapshot?.active ?? await store.list(scope.chatKey);
			for (const skill of active) activeByName.set(skill.name, skill);
		} catch (err) {
			log.warn("[skill-catalog] version list failed:", (err as Error).message);
		}
		const archivedSet = new Set(this.archivedNames());
		for (const name of this.installedSkillNames(query)) {
			const active = activeByName.get(name);
			let archived = !active && (archivedSet.has(name) || versionArchives?.has(name) === true);
			if (!active && !archived && !store.listWithArchives && store.effectiveScriptVersion) {
				try { archived = (await store.effectiveScriptVersion(scope.chatKey, name)) === null; } catch { /* 保持 false */ }
			}
			// 归档（版本记录存在但无活跃指针）→ 从活跃列表消失，保留归档标记供授权历史核对。
			entries.push({
				name,
				sourceId: "installed",
				title: active?.title,
				summary: active?.summary,
				activeVersion: active?.version,
				fingerprint: active ? sha256Of(`${name}:${active.version}`) : undefined,
				archived,
			});
		}
		// 2) 运营者来源（可见者才列出）。
		for (const source of this.sources()) {
			if (!sourceVisible(source, scope)) continue;
			if (input?.sourceId && input.sourceId !== source.id) continue;
			let dirs: string[];
			try {
				dirs = fs.readdirSync(source.root);
			} catch {
				continue;
			}
			for (const name of dirs) {
				if (name.startsWith(".")) continue;
				if (query && !name.toLowerCase().includes(query)) continue;
				if (!fs.existsSync(path.join(source.root, name, "SKILL.md"))) continue;
				const active = activeByName.get(name);
				entries.push({
					name,
					sourceId: source.id,
					title: active?.title,
					summary: active?.summary,
					activeVersion: active?.version,
					fingerprint: active ? sha256Of(`${name}:${active.version}`) : undefined,
				});
			}
		}
		const page = entries.slice(offset, offset + SKILLS_PAGE_SIZE);
		const next = offset + SKILLS_PAGE_SIZE < entries.length ? String(offset + SKILLS_PAGE_SIZE) : null;
		return { ok: true, entries: page, nextCursor: next };
	}

	/** skill_view：frontmatter + 正文/配套文件分页（8 KiB/页、码点边界）。 */
	async view(scope: SkillCatalogScope, input: { sourceId?: string; name: string; version?: string; file?: string; cursor?: number }): Promise<{ ok: boolean; reason?: string; content?: string; nextCursor?: string | null; fingerprint?: string; version?: string; archived?: boolean }> {
		const name = input.name.trim();
		if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) return { ok: false, reason: "invalid_input" };
		// 版本读取：SkillVersionStore 权威（归档版本读取不产生执行权限）。
		let record: Awaited<ReturnType<SkillCatalogDeps["store"]["get"]>> | undefined;
		try {
			record = await this.deps.store.get(scope.chatKey, name, input.version);
		} catch {
			record = undefined;
		}
		// 正文来源：显式来源文件优先；否则已装目录；版本化正文（draft）兜底。
		let body: string | undefined;
		let fingerprint: string | undefined;
		if (input.version || (!input.sourceId && !input.file && record)) {
			if (!record || input.file || (input.sourceId && input.sourceId !== "installed")) return { ok: false, reason: "not_found" };
			body = record.draft;
			fingerprint = record.sourceHash;
		} else if (input.sourceId && input.sourceId !== "installed") {
			try {
				const skill = await this.sourcePackage(scope, input.sourceId, name);
				const relative = input.file?.replaceAll("\\", "/") ?? "SKILL.md";
				const key = relative.startsWith(`${name}/`) ? relative.slice(name.length + 1) : relative;
				const file = skill?.files.get(key);
				if (!skill || !file) return { ok: false, reason: "not_found" };
				body = file.content.toString("utf8");
				fingerprint = skill.fingerprint;
				record = undefined;
			} catch {
				return { ok: false, reason: "not_found" };
			}
		} else {
			const root = path.join(this.deps.stateDir, "skills");
			const directory = path.join(root, name);
			const relative = input.file ?? "SKILL.md";
			const safe = !path.isAbsolute(relative) && safeSkillPath(root, name)
				? safeSkillPath(directory, relative)
				: undefined;
			if (safe && fs.existsSync(safe)) {
				try {
					body = fs.readFileSync(safe, "utf8");
					fingerprint = sha256Of(body);
					record = undefined;
				} catch {
					body = undefined;
				}
			}
		}
		// 归档判定：config.json skills.archived 名单（有权作用域保留标记）或版本记录无活跃指针。
		const archived = this.archivedNames().includes(name) || Boolean(record && record.activatedAt === undefined) || (!body && Boolean(record));
		if (body === undefined && record) {
			body = record.draft;
			fingerprint = record.sourceHash;
		}
		if (body === undefined) return { ok: false, reason: "not_found" };
		const offset = input.cursor ?? 0;
		const buf = Buffer.from(body, "utf8");
		let end = Math.min(offset + SKILL_PAGE_BYTES, buf.length);
		// 不变量：end < buf.length ⇒ 字节必在界内；?? 0 仅为类型面兜底（不可达，0 不满足 UTF-8 续字节判定，同旧 undefined 位运算语义）。
		while (end > offset && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
		const content = buf.subarray(offset, end).toString("utf8");
		return {
			ok: true,
			content,
			nextCursor: end < buf.length ? String(end) : null,
			fingerprint,
			version: record?.version,
			archived,
		};
	}

	/**
	 * skill_manage：install / update / archive / rollback。
	 * `confirm` 为宿主续办结果（企微原单聊 ApprovalGate once；终端操作员显式 /skill）。
	 * 无审批通道时四项返回 approval_unavailable 且 0 写入。
	 */
	async manage(scope: SkillCatalogScope & { authorize?: () => boolean }, input: {
		op: "install" | "update" | "archive" | "rollback";
		sourceId?: string;
		name: string;
		expectedVersion?: string;
		candidate?: { title: string; summary: string; draft: string };
		fingerprint?: string;
		/** 宿主确认：true = 已获权显式续办；false/undefined = 模型无审批通道。 */
		confirmed?: boolean;
	}): Promise<{ ok: boolean; reason?: string; version?: string; detail?: string }> {
		const name = input.name.trim();
		if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) return { ok: false, reason: "invalid_input" };
		// 无人审通道：四种变更请求直接拒绝，正式写入/存储草稿/生效变更数 0（AC-5 终端模型）。
		if (!input.confirmed) return { ok: false, reason: "approval_unavailable", detail: "需要人工确认：请在原单聊回复审批，或由运营者使用 /skill 显式执行。" };
		if (scope.authorize?.() === false) return { ok: false, reason: "authorization_revoked" };
		try {
			if (input.op === "install") {
				if (!this.deps.install) return { ok: false, reason: "not_supported" };
				if (!input.sourceId || !input.fingerprint || !/^[a-f0-9]{64}$/.test(input.fingerprint)) {
					return { ok: false, reason: "invalid_input", detail: "请用 skill_view 获取指定来源和技能的包指纹。" };
				}
				const sourceId = input.sourceId;
				const source = this.sources().find((candidate) => candidate.id === sourceId);
				if (!source || !sourceVisible(source, scope)) return { ok: false, reason: "not_found" };
				const skill = await this.sourcePackage(scope, sourceId, name);
				if (!skill) return { ok: false, reason: "not_found" };
				if (skill.fingerprint !== input.fingerprint) {
					return { ok: false, reason: "fingerprint_mismatch", detail: "来源内容已变化，请重新预览后安装。" };
				}
				const authorize = () => scope.authorize?.() !== false && this.sources().some((current) =>
					current.id === sourceId && current.root === source.root && sourceVisible(current, scope));
				if (!authorize()) return { ok: false, reason: "authorization_revoked" };
				const report = await this.deps.install(skill, sourceId, authorize);
				return { ok: true, detail: redactText(report) };
			}
			if (input.op === "update") {
				if (!input.candidate) return { ok: false, reason: "invalid_input" };
				// 期望版本 CAS：传入时必须等于当前活跃版本（不匹配即拒绝，不产生候选）。
				const currentActive = await this.deps.store.get(scope.chatKey, name, input.expectedVersion);
				if (!currentActive) {
					const withoutVersion = await this.deps.store.get(scope.chatKey, name);
					if (input.expectedVersion && withoutVersion) return { ok: false, reason: "version_mismatch" };
					return { ok: false, reason: "not_found" };
				}
				if (input.expectedVersion && currentActive.version !== input.expectedVersion) {
					return { ok: false, reason: "version_mismatch" };
				}
				const staged = await this.deps.store.stage({
					name,
					title: input.candidate.title,
					summary: input.candidate.summary,
					draft: input.candidate.draft,
					owner: scope.chatKey,
					scope: "global",
				}) as { version: string };
				return { ok: true, version: staged.version, detail: "已提交候选版本；试跑通过后经 /skill enable 生效。" };
			}
			if (input.op === "archive") {
				const current = await this.deps.store.get(scope.chatKey, name, input.expectedVersion);
				if (!current) return { ok: false, reason: "not_found" };
				await this.deps.store.archive(scope.chatKey, name);
				// 归档标记进 config.json 运行段（有权作用域保留，防名称下落）。
				if (current.scope === "global") updateRuntimeSection(this.deps.stateDir, "skills", (currentSection) => {
					const base = currentSection && typeof currentSection === "object" && !Array.isArray(currentSection)
						? { ...(currentSection as Record<string, unknown>) }
						: {};
					const archived = Array.isArray(base.archived) ? [...(base.archived as string[])] : [];
					if (!archived.includes(name)) archived.push(name);
					base.archived = archived;
					return base;
				});
				return { ok: true, detail: `已归档 ${name}（活跃列表与新会话披露移除；直接运行已拒绝）。` };
			}
			// rollback
			const current = await this.deps.store.get(scope.chatKey, name, input.expectedVersion);
			if (!current) return { ok: false, reason: "not_found" };
			const rolled = await this.deps.store.rollback(scope.chatKey, name) as { version?: string } | undefined;
			return { ok: true, version: rolled?.version, detail: "已回退到上一获准版本并校验文件指纹。" };
		} catch (err) {
			return { ok: false, reason: "failed", detail: readableError(err).slice(0, 200) };
		}
	}

	/** 归档名单（有权作用域读取；直接运行归档版本的守卫依据）。 */
	archivedNames(): string[] {
		const section = readRuntimeSection<{ archived?: unknown }>(this.deps.stateDir, "skills", {});
		return Array.isArray(section?.archived) ? (section.archived as string[]).filter((name) => typeof name === "string") : [];
	}
}
