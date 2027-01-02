import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { atomicReplace } from "../infra/platform.ts";
import { parseProposalScripts, type SkillScriptFile } from "./skill-reflection.ts";
import { pythonEntryUnderScripts } from "./skill-script-trust.ts";

export type SkillScope = "chat" | "global";

export interface SkillVersionInput {
	readonly name: string;
	readonly title: string;
	readonly summary: string;
	readonly draft: string;
	readonly scripts?: readonly SkillScriptFile[];
	readonly owner: string;
	readonly scope: SkillScope;
	readonly examples?: readonly string[];
	readonly checks?: readonly unknown[];
	/** BRD-030 R2：提案的证据来源（来源任务/请求的摘要，随版本固化并在 draft 展示；对非所有者脱敏）。 */
	readonly evidence?: string;
}

export interface SkillVersion extends SkillVersionInput {
	readonly version: string;
	readonly sourceHash: string;
	readonly examples: readonly string[];
	readonly createdAt: number;
	readonly verifiedAt?: number;
	readonly testResult?: string;
	/** First activation, retained when a later revision becomes active. */
	readonly activatedAt?: number;
	readonly lastUsedAt?: number;
}

interface WorkflowPin {
	version: string;
	chatKey: string;
	workflowId?: string;
}

interface SkillHistory {
	name: string;
	owner: string;
	scope: SkillScope;
	versions: SkillVersion[];
	pinned: WorkflowPin[];
	active?: string;
	previous?: string;
}

interface SkillState {
	format: 1;
	skills: SkillHistory[];
	/** 查询展示规则独立于同名技能、脚本和工作流绑定。 */
	progressRules?: ProgressRule[];
}

export interface ProgressRule {
	owner: string;
	version: string;
	base: string;
	check: string;
	evidence: string;
	through: number;
	status: "draft" | "tested" | "active" | "rejected" | "rolled-back";
}

const MAX_SKILLS = 128;
const MAX_VERSIONS = 8;
const MAX_PINS = 4;
const MAX_BINDINGS = 32;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_DRAFT_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 2_000;
const MAX_CHECK_BYTES = 8 * 1024;
const MAX_EXAMPLES = 8;

// One queue per state file, including when several callers construct their own store.
const writes = new Map<string, Promise<void>>();

function hash(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function sourceHashOf(input: SkillVersionInput): string {
	const { name, owner, scope, title, summary, draft, evidence, checks } = input;
	const fields = [name, owner, scope, title, summary, draft, evidence, checks];
	if (input.scripts) fields.push(input.scripts);
	return hash(JSON.stringify(fields));
}

function validateName(name: string): void {
	if (typeof name !== "string" || name.length > 40 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
		throw new Error("Invalid skill name. Use lowercase letters or digits separated by hyphens (up to 40 characters).");
	}
}

function requireText(value: string, field: string, maxBytes = MAX_FIELD_BYTES): void {
	if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxBytes) {
		throw new Error(`Invalid skill ${field}. Expected nonblank text up to ${maxBytes} bytes.`);
	}
}

function freezeTree(value: unknown): void {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) freezeTree(child);
		Object.freeze(value);
	}
}

function copyChecks(checks: readonly unknown[]): readonly unknown[] {
	if (!Array.isArray(checks)) throw new Error("Skill checks must be a JSON array.");
	const encoded = JSON.stringify([...checks], (_key, value: unknown) => {
		if (value === undefined || typeof value === "function" || typeof value === "symbol" ||
			(typeof value === "number" && !Number.isFinite(value))) {
			throw new Error("Skill checks must contain JSON values.");
		}
		return value;
	});
	if (Buffer.byteLength(encoded) > MAX_CHECK_BYTES) throw new Error("Skill checks exceed the size limit.");
	return JSON.parse(encoded) as unknown[];
}

function view(version: SkillVersion, chatKey: string): SkillVersion {
	if (version.owner !== chatKey) {
		// BRD-030：证据来源与试跑结果、用量一样属于所有者私有材料，非所有者视图一并脱敏。
		const { testResult: _testResult, lastUsedAt: _lastUsedAt, evidence: _evidence, ...publicVersion } = version;
		version = { ...publicVersion, examples: [] };
	}
	freezeTree(version);
	return version;
}

function current(history: SkillHistory | undefined): SkillVersion | undefined {
	return history?.versions.find((revision) => revision.version === history.active);
}

function newestPending(history: SkillHistory | undefined): SkillVersion | undefined {
	return history?.versions.findLast((revision) => revision.activatedAt === undefined);
}

function historiesFor(state: SkillState, chatKey: string, name: string) {
	return {
		privateHistory: state.skills.find((item) => item.name === name && item.scope === "chat" && item.owner === chatKey),
		globalHistory: state.skills.find((item) => item.name === name && item.scope === "global"),
	};
}

function visibleRevision(state: SkillState, chatKey: string, name: string, version: string) {
	const { privateHistory, globalHistory } = historiesFor(state, chatKey, name);
	for (const history of [privateHistory, globalHistory]) {
		const revision = history?.versions.find((item) => item.version === version);
		if (history && revision && (revision.owner === chatKey || revision.activatedAt !== undefined)) {
			return { history, revision };
		}
	}
	return undefined;
}

function ownedRevision(state: SkillState, chatKey: string, name: string, version: string) {
	const found = visibleRevision(state, chatKey, name, version);
	if (found?.revision.owner !== chatKey) throw new Error("Skill version is unavailable to this owner.");
	return found;
}

async function readState(file: string): Promise<SkillState> {
	let handle: Awaited<ReturnType<typeof fs.open>>;
	try {
		handle = await fs.open(file, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { format: 1, skills: [] };
		throw error;
	}
	try {
		const { size } = await handle.stat();
		if (size > MAX_STATE_BYTES) throw new Error("Skill version store exceeds the size limit.");
		const text = await handle.readFile("utf8");
		let envelope: { state?: SkillState; digest?: string } | null;
		try {
			envelope = JSON.parse(text) as typeof envelope;
		} catch {
			throw new Error("Skill version store integrity check failed.");
		}
		const state = envelope?.state;
		if (state?.format !== 1 || !Array.isArray(state.skills) || envelope?.digest !== hash(JSON.stringify(state))) {
			throw new Error("Skill version store integrity check failed.");
		}
		return state;
	} finally {
		await handle.close();
	}
}

async function writeState(file: string, state: SkillState): Promise<void> {
	const body = JSON.stringify(state);
	const text = `{"digest":"${hash(body)}","state":${body}}\n`;
	if (Buffer.byteLength(text) > MAX_STATE_BYTES) throw new Error("Skill version store has reached its size limit.");
	await fs.mkdir(path.dirname(file), { recursive: true });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(temporary, text, { mode: 0o600, flag: "wx" });
		atomicReplace(temporary, file); // BRD-013 R4：平台原子替换单点（POSIX 单次 rename 不变；win32 EPERM 有界重试）
	} finally {
		await fs.rm(temporary, { force: true });
	}
}

/** Stores reviewed skill source and activation pointers. Callers supply their authenticated chat key. */
export class SkillVersionStore {
	private readonly file: string;
	private readonly now: () => number;

	constructor(stateDir: string, now: () => number = Date.now) {
		this.file = path.resolve(stateDir, "skill-versions.json");
		this.now = now;
	}

	async progressRule(owner: string): Promise<ProgressRule | undefined> {
		return (await this.read()).progressRules?.findLast((rule) => rule.owner === owner
			&& (rule.status === "draft" || rule.status === "tested" || rule.status === "active"));
	}

	async stageProgress(owner: string, base: string, check: string, evidence: string, through: number): Promise<ProgressRule | undefined> {
		return this.change((state, skipWrite) => {
			const rules = state.progressRules ??= [];
			const history = rules.filter((item) => item.owner === owner);
			const existing = history.findLast((item) => item.status === "draft" || item.status === "tested" || item.status === "active");
			if (existing || history.some((item) => item.through >= through)) {
				skipWrite();
				return existing?.through === through && existing.base === base && existing.check === check ? existing : undefined;
			}
			if (history.length >= MAX_VERSIONS) rules.splice(rules.indexOf(history[0]!), 1);
			else if (rules.length >= MAX_SKILLS) throw new Error("查询规则版本库已满。");
			const revision: ProgressRule = { owner, base, check, evidence, through, version: randomUUID(), status: "draft" };
			rules.push(revision);
			return revision;
		});
	}

	/** 在同一个写队列中校验版本、证据和验收状态，过期审批不能恢复已拒绝的草稿。 */
	async changeProgress(rule: ProgressRule, status: "tested" | "active" | "rejected" | "rolled-back"): Promise<boolean> {
		return this.change((state, skipWrite) => {
			const current = state.progressRules?.find((item) => item.owner === rule.owner && item.version === rule.version);
			if (!current || current.base !== rule.base || current.check !== rule.check || current.through !== rule.through || current.status !== rule.status
				|| (status === "active" && current.status !== "tested")
				|| (status === "rolled-back" && current.status !== "active")
				|| (status === "rejected" && current.status === "active")
				|| (status === "tested" && current.status !== "draft")) {
				skipWrite();
				return false;
			}
			current.status = status;
			return true;
		});
	}

	async stage(input: SkillVersionInput): Promise<SkillVersion> {
		const { name, title, summary, draft, owner, scope } = input;
		validateName(name);
		requireText(title, "title");
		requireText(summary, "summary");
		requireText(draft, "draft", MAX_DRAFT_BYTES);
		requireText(owner, "owner", 512);
		if (scope !== "chat" && scope !== "global") throw new Error("Invalid skill scope.");
		if (input.examples !== undefined && (!Array.isArray(input.examples) || input.examples.length > MAX_EXAMPLES)) {
			throw new Error(`Provide up to ${MAX_EXAMPLES} skill examples.`);
		}
		const examples = [...(input.examples ?? [])];
		for (const example of examples) requireText(example, "example");
		const checks = input.checks === undefined ? undefined : copyChecks(input.checks);
		const scripts = input.scripts ? parseProposalScripts(input.scripts) : undefined;
		if (scripts && (scope !== "chat" || scripts.length !== input.scripts?.length ||
			!pythonEntryUnderScripts(() => scripts.map((file) => file.name)) ||
			Buffer.byteLength(JSON.stringify(scripts)) > MAX_DRAFT_BYTES)) {
			throw new Error("私有 Python 草稿须有唯一入口，文件名、数量或总大小超限时无法暂存。");
		}
		const evidence = input.evidence?.trim() || undefined;
		if (evidence) requireText(evidence, "evidence");
		const sourceHash = sourceHashOf({ name, owner, scope, title, summary, draft, evidence, checks, scripts });
		return this.change((state) => {
			const { privateHistory, globalHistory } = historiesFor(state, owner, name);
			let history = scope === "chat" ? privateHistory : globalHistory;
			if (history && history.owner !== owner) throw new Error("This global skill name belongs to another owner.");
			if (!history) {
				if (state.skills.length >= MAX_SKILLS) throw new Error("Skill version store has reached its skill limit.");
				history = { name, owner, scope, versions: [], pinned: [] };
				state.skills.push(history);
			}
			if (history.versions.length >= MAX_VERSIONS) {
				const retained = new Set([history.active, history.previous, ...history.pinned.map((pin) => pin.version)]);
				const discard = history.versions.findIndex((item) => !retained.has(item.version));
				if (discard < 0) throw new Error("No space is available for another skill version.");
				history.versions.splice(discard, 1);
			}
			const revision: SkillVersion = {
				name, title, summary, draft, owner, scope, version: randomUUID(), sourceHash,
				...(scripts ? { scripts } : {}),
				examples, ...(checks === undefined ? {} : { checks }), ...(evidence ? { evidence } : {}), createdAt: this.now(),
			};
			history.versions.push(revision);
			return view(revision, owner);
		});
	}

	async get(chatKey: string, name: string, version?: string): Promise<SkillVersion | undefined> {
		validateName(name);
		const state = await this.read();
		const { privateHistory, globalHistory } = historiesFor(state, chatKey, name);
		const revision = version === undefined
			? current(privateHistory) ?? current(globalHistory)
			: visibleRevision(state, chatKey, name, version)?.revision;
		return revision && view(revision, chatKey);
	}

	/** null 表示该命名空间曾发布且已归档，undefined 才可交给已安装技能解析。 */
	async effectiveScriptVersion(chatKey: string, name: string): Promise<SkillVersion | null | undefined> {
		validateName(name);
		const { privateHistory, globalHistory } = historiesFor(await this.read(), chatKey, name);
		for (const history of [privateHistory, globalHistory]) {
			const revision = current(history);
			if (revision) return sourceHashOf(revision) === revision.sourceHash ? view(revision, chatKey) : null;
			if (history?.versions.some((known) => known.activatedAt !== undefined)) return null;
		}
		return undefined;
	}

	async reviewCount(chatKey: string, staleBefore: number): Promise<number> {
		const state = await this.read();
		const pending = state.progressRules?.filter((rule) => rule.owner === chatKey && (rule.status === "draft" || rule.status === "tested")).length ?? 0;
		return pending + state.skills.filter(h => {
			if (h.owner !== chatKey) return false;
			const active = current(h);
			return newestPending(h) || (active && (active.lastUsedAt ?? active.verifiedAt ?? active.createdAt) <= staleBefore);
		}).length;
	}

	async list(chatKey: string): Promise<SkillVersion[]> {
		return (await this.listWithArchives(chatKey)).active;
	}

	/** 目录展示用同一份版本快照。私有归档只对所有者可见，同名生效版优先。 */
	async listWithArchives(chatKey: string): Promise<{ active: SkillVersion[]; archived: Set<string> }> {
		const state = await this.read();
		const visible = new Map<string, SkillVersion>();
		const archived = new Set<string>();
		for (const history of state.skills) {
			if (history.scope === "chat" && history.owner !== chatKey) continue;
			const revision = current(history);
			if (revision && (history.scope === "chat" || !visible.has(history.name))) {
				visible.set(history.name, view(revision, chatKey));
			}
			if (!revision && history.versions.some((item) => item.activatedAt !== undefined)) archived.add(history.name);
		}
		for (const name of visible.keys()) archived.delete(name);
		const active = [...visible.values()].sort((a, b) => a.name.localeCompare(b.name));
		return { active, archived };
	}

	async pending(chatKey: string, name: string, scope?: SkillScope): Promise<SkillVersion | undefined> {
		validateName(name);
		const { privateHistory, globalHistory } = historiesFor(await this.read(), chatKey, name);
		const privateDraft = scope !== "global" ? newestPending(privateHistory) : undefined;
		const globalDraft = scope !== "chat" && globalHistory?.owner === chatKey ? newestPending(globalHistory) : undefined;
		const revision = privateDraft && (!globalDraft || privateDraft.createdAt > globalDraft.createdAt)
			? privateDraft : globalDraft;
		if (revision && sourceHashOf(revision) !== revision.sourceHash) throw new Error("待试跑版本指纹不符。");
		return revision && view(revision, chatKey);
	}

	async markTested(chatKey: string, name: string, version: string, result: string): Promise<void> {
		validateName(name);
		requireText(result, "test result");
		return this.change((state, skipWrite) => {
			const { history, revision } = ownedRevision(state, chatKey, name, version);
			if (revision.testResult === result) return skipWrite();
			if (revision.activatedAt !== undefined) throw new Error("This published skill version already has a saved test result.");
			const index = history.versions.indexOf(revision);
			history.versions[index] = { ...revision, verifiedAt: this.now(), testResult: result };
		});
	}

	async activate(chatKey: string, name: string, version: string): Promise<SkillVersion> {
		validateName(name);
		return this.change((state, skipWrite) => {
			const { history, revision } = ownedRevision(state, chatKey, name, version);
			if (revision.verifiedAt === undefined) throw new Error("Skill version must be tested before activation.");
			if (history.active === version) {
				skipWrite();
				return view(revision, chatKey);
			}
			const activated = revision.activatedAt === undefined ? { ...revision, activatedAt: this.now() } : revision;
			history.versions[history.versions.indexOf(revision)] = activated;
			history.previous = history.active;
			history.active = version;
			return view(activated, chatKey);
		});
	}

	async rollback(chatKey: string, name: string, scope?: SkillScope): Promise<SkillVersion> {
		validateName(name);
		return this.change((state) => {
			const { privateHistory, globalHistory } = historiesFor(state, chatKey, name);
			const history = scope !== "global" && privateHistory?.active
				? privateHistory
				: scope !== "chat" && globalHistory?.owner === chatKey ? globalHistory : undefined;
			const previous = history?.versions.find((revision) => revision.version === history.previous);
			if (!history || !previous) throw new Error("No previous active skill version is available to this owner.");
			history.previous = history.active;
			history.active = previous.version;
			return view(previous, chatKey);
		});
	}

	/** Removes current activation and pending drafts while retaining published history and pins. */
	async archive(chatKey: string, name: string, scope?: SkillScope): Promise<void> {
		validateName(name);
		return this.change((state) => {
			const { privateHistory, globalHistory } = historiesFor(state, chatKey, name);
			const local = scope !== "global" && (current(privateHistory) || newestPending(privateHistory)) ? privateHistory : undefined;
			const global = scope !== "chat" && globalHistory?.owner === chatKey ? globalHistory : undefined;
			const history = local ?? global;
			if (!history) throw new Error("No skill is available to archive for this owner.");
			history.active = undefined;
			history.previous = undefined;
			history.versions = history.versions.filter((revision) => revision.activatedAt !== undefined);
		});
	}

	/** Tracks the caller's use of their own published version. Legacy or public views are skipped. */
	async recordUse(chatKey: string, name: string, version: string): Promise<void> {
		validateName(name);
		return this.change((state, skipWrite) => {
			const found = visibleRevision(state, chatKey, name, version);
			if (!found || found.revision.owner !== chatKey || found.revision.activatedAt === undefined) return skipWrite();
			const { history, revision } = found;
			const lastUsedAt = this.now();
			if (revision.lastUsedAt !== undefined && revision.lastUsedAt >= lastUsedAt) return skipWrite();
			history.versions[history.versions.indexOf(revision)] = { ...revision, lastUsedAt };
		});
	}

	/** Retains an activated version for an approved workflow. Repeating a binding is idempotent. */
	async pin(chatKey: string, name: string, version: string, workflowId?: string): Promise<SkillVersion> {
		validateName(name);
		if (workflowId !== undefined) requireText(workflowId, "workflow ID", 128);
		return this.change((state, skipWrite) => {
			const found = visibleRevision(state, chatKey, name, version);
			if (!found || found.revision.activatedAt === undefined) throw new Error("Only published skill versions can be pinned.");
			if (found.revision.scripts) throw new Error("私有 Python 脚本不能绑定到定时工作流。");
			const { history, revision } = found;
			if (history.pinned.some((pin) => pin.version === version && pin.chatKey === chatKey && pin.workflowId === workflowId)) {
				skipWrite();
				return view(revision, chatKey);
			}
			const versions = new Set(history.pinned.map((pin) => pin.version));
			if ((!versions.has(version) && versions.size >= MAX_PINS) || history.pinned.length >= MAX_BINDINGS) {
				throw new Error("This skill has reached its workflow pin limit.");
			}
			history.pinned.push({ version, chatKey, workflowId });
			return view(revision, chatKey);
		});
	}

	/** Releases only the binding owned by the caller. The version remains under normal retention. */
	async unpin(chatKey: string, name: string, version: string, workflowId?: string): Promise<void> {
		validateName(name);
		if (workflowId !== undefined) requireText(workflowId, "workflow ID", 128);
		return this.change((state, skipWrite) => {
			const history = visibleRevision(state, chatKey, name, version)?.history;
			if (!history) return skipWrite();
			const index = history.pinned.findIndex((pin) => pin.version === version && pin.chatKey === chatKey && pin.workflowId === workflowId);
			if (index < 0) return skipWrite();
			history.pinned.splice(index, 1);
		});
	}

	private async read(): Promise<SkillState> {
		await writes.get(this.file);
		return readState(this.file);
	}

	private change<T>(modify: (state: SkillState, skipWrite: () => void) => T): Promise<T> {
		const operation = (writes.get(this.file) ?? Promise.resolve()).then(async () => {
			const state = await readState(this.file);
			let changed = true;
			const result = modify(state, () => { changed = false; });
			if (changed) await writeState(this.file, state);
			return result;
		});
		const settled = operation.then(() => undefined, () => undefined);
		writes.set(this.file, settled);
		void settled.then(() => {
			if (writes.get(this.file) === settled) writes.delete(this.file);
		});
		return operation;
	}
}
