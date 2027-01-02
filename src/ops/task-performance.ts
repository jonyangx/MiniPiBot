import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { isPosix } from "../infra/platform.ts";
import { TaskTrace, type TaskTraceEvent, type TraceCheckpoint } from "./task-trace.ts";

export type TaskFailure = "timeout" | "source-unavailable" | "output-missing" | "execution-error"
	// BRD-029：Shell 任务终态映射（BRD-028 结果判定；denied/cancelled 单列，永不作为待消除失败）。
	| "goal-unmet" | "unverified" | "denied" | "cancelled" | "launch-failed";

export interface TaskSubject {
	kind: "skill" | "workflow" | "shell";
	name: string;
	version: string;
	/** Full owning chat key. An omitted owner makes aggregate metrics visible across chats. */
	owner?: string;
}

export interface TaskSample {
	input?: string;
	output?: string;
}

export interface TaskRun {
	subject: TaskSubject;
	chatKey: string;
	success: boolean;
	elapsedMs: number;
	cost?: number;
	retries: number;
	failure?: TaskFailure;
	/** Optional excerpts the caller has selected and cleared for use as review examples. */
	sample?: TaskSample;
	/** Set only when the user has explicitly confirmed the excerpt. */
	sampleConfirmed?: boolean;
	missingChecks?: readonly string[];
	phase?: "trial" | "scheduled" | "retry" | "manual";
	relatedRunId?: string;
	/** BRD-029：Shell 任务类型（诊断/变更）——只读流程提案的分组依据之一。 */
	taskType?: "diagnosis" | "mutation";
	/** 固定查询只留宿主定义的动作和原因，禁止记录调用参数或命令输出。 */
	skillCall?: { action: string; issue?: "参数" | "登录" | "环境" | "授权" | "验收" | "执行" };
}

export interface TaskCandidate {
	subject: TaskSubject;
	reason: string;
	samples: readonly TaskSample[];
	correction?: string;
	skillCall?: TaskRun["skillCall"];
	/** 只确认本次通知覆盖的运行，避免同版本的其他动作或迟到反馈被一起消费。 */
	queryReview?: { kind: "issue" | "correction"; ids: readonly number[] };
}

/** BRD-029：Shell 任务脱敏证据投影（复盘引擎输入；无命令原文/输出样本）。 */
export interface ShellTaskEvidence {
	traceId: string;
	at: number;
	/** 脱敏归一目标标签（同目标分组键）。 */
	goal: string;
	success: boolean;
	failure?: TaskFailure;
	taskType?: "diagnosis" | "mutation";
	retries: number;
	elapsedMs: number;
	missingChecks?: readonly string[];
}

interface Feedback {
	useful: boolean;
	correction?: string;
	summary?: string;
}

interface Run {
	id: number;
	traceId?: string;
	at: number;
	key: string;
	elapsedMs: number;
	cost?: number;
	retries: number;
	failure?: TaskFailure;
	sample?: TaskSample;
	sampleConfirmed?: boolean;
	missingChecks?: readonly string[];
	phase?: TaskRun["phase"];
	relatedRunId?: string;
	taskType?: TaskRun["taskType"];
	skillCall?: TaskRun["skillCall"];
	feedback?: Feedback;
	reviewedIssue?: true;
	reviewedCorrection?: true;
}

interface Track {
	subject: TaskSubject;
	lastId: number;
	lastAt: number;
	count: number;
	sourceFailures: number;
	offeredThrough: number;
	reviewedThrough: number;
}

interface Scope {
	chatKey: string;
	runs: Run[];
	tracks: Track[];
}

interface Ledger {
	schema: 1;
	nextId: number;
	correctionKey: string;
	checkpoint?: TraceCheckpoint;
	scopes: Scope[];
}

const DAY = 24 * 60 * 60 * 1_000;
const MAX_SCOPES = 32;
const MAX_TRACKS = 16;
const MAX_RUNS = 24;
const MAX_SAMPLE = 240;
const MAX_CHAT_KEY = 512;
const MAX_LABEL = 120;
const FAILURE_THRESHOLD = 3;
const CORRECTION_THRESHOLD = 2;
// Keep examples for 30 days and counters for 180 days after a subject's last run.
// Every ledger operation applies retention and persists any cleanup it performs.
const RECENT_AGE = 30 * DAY;
const UNCONFIRMED_AGE = 14 * DAY;
const SUMMARY_AGE = 180 * DAY;
// Review after 30 days without a run or two consecutive source-unavailable results.
const STALE_AGE = 30 * DAY;
const SOURCE_FAILURE_THRESHOLD = 2;
const FAILURE_LABELS: Record<TaskFailure, string> = {
	timeout: "超时", "source-unavailable": "来源不可用", "output-missing": "缺少输出", "execution-error": "执行错误",
	// BRD-029：Shell 终态类别（denied/cancelled 单列——安全拦截与用户中止不是待消除失败）。
	"goal-unmet": "目标未达成", unverified: "未验证", denied: "审批拒绝", cancelled: "已中止", "launch-failed": "启动失败",
};
const queues = new Map<string, Promise<void>>();

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function natural(value: unknown): value is number {
	return nonnegative(value) && Number.isSafeInteger(value);
}

function isFailure(value: unknown): value is TaskFailure {
	return typeof value === "string" && Object.hasOwn(FAILURE_LABELS, value);
}

function isSubject(value: unknown): value is TaskSubject {
	// BRD-029：shell 主体必须有 owner（私有记录强制绑定所有者，禁止混入全局聚合）。
	return object(value) && (value.kind === "skill" || value.kind === "workflow" || value.kind === "shell")
		&& boundedText(value.name, MAX_LABEL) && boundedText(value.version, MAX_LABEL)
		&& (value.owner === undefined || boundedText(value.owner, MAX_CHAT_KEY))
		&& (value.kind !== "shell" || boundedText(value.owner, MAX_CHAT_KEY));
}

function isFingerprint(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isRun(value: unknown): value is Run {
	if (!object(value) || !natural(value.id) || !nonnegative(value.at) || !boundedText(value.key, 5_000)
		|| !nonnegative(value.elapsedMs) || !natural(value.retries) || (value.cost !== undefined && !nonnegative(value.cost))
		|| (value.failure !== undefined && !isFailure(value.failure)) || (value.traceId !== undefined && !validRunId(value.traceId))
		|| (value.sampleConfirmed !== undefined && typeof value.sampleConfirmed !== "boolean")
		|| (value.taskType !== undefined && value.taskType !== "diagnosis" && value.taskType !== "mutation")
		|| (value.relatedRunId !== undefined && !validRunId(value.relatedRunId))) return false;
	if (value.skillCall !== undefined && !validSkillCall(value.skillCall)) return false;
	if (value.reviewedIssue !== undefined && value.reviewedIssue !== true) return false;
	if (value.reviewedCorrection !== undefined && value.reviewedCorrection !== true) return false;
	const { sample, feedback, missingChecks, phase } = value;
	return (phase === undefined || phase === "trial" || phase === "scheduled" || phase === "retry" || phase === "manual")
		&& (missingChecks === undefined || (Array.isArray(missingChecks) && missingChecks.length <= 8
			&& missingChecks.every((text) => boundedText(text, MAX_SAMPLE))))
		&& (sample === undefined || (object(sample)
			&& (sample.input === undefined || boundedText(sample.input, MAX_SAMPLE))
			&& (sample.output === undefined || boundedText(sample.output, MAX_SAMPLE))))
		&& (feedback === undefined || (object(feedback) && typeof feedback.useful === "boolean"
			&& (feedback.correction === undefined || isFingerprint(feedback.correction))
			&& (feedback.summary === undefined || SAFE_CORRECTIONS.some(([, safe]) => safe === feedback.summary))));
}

function isTrack(value: unknown): value is Track {
	return object(value) && isSubject(value.subject) && nonnegative(value.lastAt)
		&& [value.lastId, value.count, value.sourceFailures, value.offeredThrough, value.reviewedThrough].every(natural);
}

function isScope(value: unknown): value is Scope {
	return object(value) && boundedText(value.chatKey, MAX_CHAT_KEY)
		&& Array.isArray(value.runs) && value.runs.length <= MAX_RUNS && value.runs.every(isRun)
		&& Array.isArray(value.tracks) && value.tracks.length <= MAX_TRACKS && value.tracks.every(isTrack);
}

function initialLedger(): Ledger {
	return { schema: 1, nextId: 1, correctionKey: randomBytes(32).toString("hex"), scopes: [] };
}

function isCheckpoint(value: unknown): value is TraceCheckpoint {
	return object(value) && boundedText(value.filename, 80) && natural(value.offset);
}

async function load(file: string): Promise<Ledger | undefined> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (!object(error) || error.code !== "ENOENT") throw error;
		return undefined;
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		throw new Error("Invalid task performance ledger JSON", { cause: error });
	}
	if (!object(data) || data.schema !== 1 || !natural(data.nextId) || data.nextId < 1 || !isFingerprint(data.correctionKey)
		|| (data.checkpoint !== undefined && !isCheckpoint(data.checkpoint))
		|| !Array.isArray(data.scopes) || data.scopes.length > MAX_SCOPES || !data.scopes.every(isScope)) {
		throw new Error("Invalid task performance ledger");
	}
	return { schema: 1, nextId: data.nextId, correctionKey: data.correctionKey, scopes: data.scopes, checkpoint: data.checkpoint };
}

async function save(file: string, ledger: Ledger): Promise<void> {
	const directory = path.dirname(file);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		const handle = await open(temporary, "wx", 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(ledger)}\n`);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temporary, file);
		if (isPosix()) {
			const parent = await open(directory, "r");
			try { await parent.sync(); }
			finally { await parent.close(); }
		}
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

function clean(ledger: Ledger, now: number): boolean {
	let changed = false;
	for (const scope of ledger.scopes) {
		const runs = scope.runs.filter((run) => now - run.at < RECENT_AGE);
		for (const run of runs) {
			if (now - run.at < UNCONFIRMED_AGE) continue;
			if (run.sample && !run.sampleConfirmed) {
				delete run.sample;
				changed = true;
			}
			if (run.missingChecks) {
				delete run.missingChecks;
				changed = true;
			}
		}
		const tracks = scope.tracks.filter((track) => now - track.lastAt < SUMMARY_AGE);
		changed ||= runs.length !== scope.runs.length || tracks.length !== scope.tracks.length;
		scope.runs = runs;
		scope.tracks = tracks;
	}
	const scopes = ledger.scopes.filter((scope) => scope.tracks.length > 0);
	changed ||= scopes.length !== ledger.scopes.length;
	ledger.scopes = scopes;
	return changed;
}

function taskKey(subject: TaskSubject, includeVersion = true): string {
	return JSON.stringify([subject.kind, subject.owner, subject.name, includeVersion ? subject.version : null]);
}

/** 每次读取仅按当前会话建索引，保留明细原有顺序及主体隔离。 */
function runsByKey(scope: Scope): Map<string, Run[]> {
	const byKey = new Map<string, Run[]>();
	for (const run of scope.runs) {
		const runs = byKey.get(run.key);
		if (runs) runs.push(run);
		else byKey.set(run.key, [run]);
	}
	return byKey;
}

function latestVersions(tracks: Track[]): Track[] {
	const byName = new Map<string, Track>();
	for (const track of tracks) {
		const key = taskKey(track.subject, false);
		const last = byName.get(key);
		if (!last || track.lastId > last.lastId) byName.set(key, track);
	}
	return [...byName.values()].sort((a, b) => b.lastId - a.lastId);
}

function visible(subject: TaskSubject, chatKey: string): boolean {
	return subject.owner === undefined || subject.owner === chatKey;
}

// Samples are opt-in excerpts. Discard fields containing common credential or PII
// markers before truncating; arbitrary unlabeled secrets cannot be detected reliably.
export function sampleText(text: string | undefined): string | undefined {
	if (!text || text.length > 4_096) return;
	const inspected = text.normalize("NFKC");
	if (/\b(?:api[ _-]?key|client[ _-]?secret|password|passwd|secret|token|authorization|cookie|credential)\s*[:=]|(?:密钥|密码|令牌)\s*[:=]|\b(?:bearer|basic)\s+[\w+/=-]+|-----BEGIN |\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]+|github_pat_[\w-]+|xox[baprs]-[\w-]+|AKIA[A-Z\d]{16})|[A-Z\d_+/=-]{32}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\/\S*[?@#]/iu.test(inspected)) return;
	const compact = text.replace(/[\p{C}\s]+/gu, " ").trim();
	const clipped = compact.slice(0, MAX_SAMPLE).replace(/[\uD800-\uDBFF]$/, "");
	return clipped || undefined;
}

const SAFE_CORRECTIONS = [
	[/^(?:use utc dates?|使用\s*utc\s*日期)$/u, "使用 UTC 日期"],
	[/^(?:(?:add|cite) (?:the )?sources?|添加来源|注明来源)$/u, "注明来源"],
	[/^(?:use (?:a )?table|使用表格|用表格)$/u, "使用表格"],
	[/^(?:reply in chinese|use chinese|用中文|使用中文)$/u, "使用中文"],
	[/^(?:reply in english|use english|用英文|使用英文)$/u, "使用英文"],
	[/^(?:keep it short|make it shorter|精简输出|缩短输出)$/u, "精简输出"],
] as const;

function correctionRecord(key: string, chatKey: string, task: string, correction: string | undefined): string | undefined {
	if (!correction || correction.length > 4_096) return;
	const normalized = correction.normalize("NFKC").toLowerCase().replace(/[\p{C}\p{P}\s]+/gu, " ").trim();
	if (!normalized) return;
	const digest = createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify([chatKey, task, normalized])).digest("hex");
	const summary = SAFE_CORRECTIONS.find(([pattern]) => pattern.test(normalized))?.[1];
	return summary ? `${digest}:${summary}` : digest;
}

function feedbackRecord(useful: boolean, correction: string | undefined): Feedback {
	const [digest, summary] = boundedText(correction, 128) ? correction.split(":", 2) : [];
	return { useful, correction: isFingerprint(digest) ? digest : undefined,
		summary: SAFE_CORRECTIONS.some(([, safe]) => safe === summary) ? summary : undefined };
}

function reportLabel(value: string): string {
	return `\`${value.replace(/[\p{C}`]/gu, " ").trim()}\``;
}

/** BRD-030 §4：新旧版对比各取最近 10 次正式运行；任一版本不足 5 次 → 证据不足。 */
const COMPARISON_MAX_RUNS = 10;
const COMPARISON_MIN_RUNS = 5;

/** BRD-030 §4 口径：正式运行集——phase=trial 单列不计入；retry 顶替其前最近的 scheduled（每任务按最终结果计一次）；重复回调由记录层去重。 */
function officialRuns(runs: Run[]): Run[] {
	const official = runs.filter((run) => run.phase !== "trial").sort((a, b) => a.id - b.id);
	const superseded = new Set<number>();
	const scheduled: number[] = [];
	for (const run of official) {
		if (run.phase === "scheduled") scheduled.push(run.id);
		if (run.phase === "retry") {
			const previous = scheduled.pop();
			if (previous !== undefined) superseded.add(previous);
		}
	}
	return superseded.size ? official.filter((run) => !superseded.has(run.id)) : official;
}

/** BRD-030 §4 口径：达成率 = 已验证 / 已启动（正式）；主动取消与审批拒绝单列并从分母排除（安全拦截不是待消除失败）。 */
function acceptanceRate(started: Run[]): { verified: number; denominator: number; excluded: number } {
	const counted = started.filter((run) => run.failure !== "cancelled" && run.failure !== "denied");
	return {
		verified: counted.filter((run) => run.failure === undefined).length,
		denominator: counted.length,
		excluded: started.length - counted.length,
	};
}

/** 耗时中位数（BRD-030 §4 辅助指标：避免用执行更快掩盖漏检——均值会稀释离群慢轮）。 */
function medianMs(runs: Run[]): number {
	const sorted = runs.map((run) => run.elapsedMs).sort((a, b) => a - b);
	if (!sorted.length) return 0;
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function validSkillCall(value: unknown): value is NonNullable<TaskRun["skillCall"]> {
	return object(value) && typeof value.action === "string"
		&& ["status", "task-list", "task-progress", "task-detail", "session-get", "固定入口"].includes(value.action)
		&& (value.issue === undefined || (typeof value.issue === "string" && ["参数", "登录", "环境", "授权", "验收", "执行"].includes(value.issue)));
}

function skillActions(runs: Run[]): Map<string, Run[]> {
	const actions = new Map<string, Run[]>();
	for (const run of runs) {
		if (!run.skillCall || run.failure === "cancelled" || run.phase === "trial") continue;
		const list = actions.get(run.skillCall.action) ?? [];
		list.push(run);
		actions.set(run.skillCall.action, list);
	}
	return actions;
}

/** BRD-057：整包指纹与宿主规则共同标识查询版本，旧入口哈希只供历史查看。 */
function verifiedQueryVersion(version: string): boolean {
	return /^query-v\d+(?:-compact)?:[a-f0-9]{64}$/.test(version);
}

function queryRun(run: Run): boolean {
	return run.skillCall !== undefined && run.skillCall.action !== "固定入口";
}

/** 只比较同一套验收规则、同一个包内的展示变体。试跑与取消不计入正式查询。 */
function progressComparison(scope: Scope): string[] {
	const lines: string[] = [];
	for (const { subject } of scope.tracks) {
		if (subject.name !== "ease-cli" || subject.owner !== scope.chatKey || !verifiedQueryVersion(subject.version)
			|| !subject.version.includes("-compact:")) continue;
		const base = { ...subject, version: subject.version.replace("-compact:", ":") };
		const window = (version: TaskSubject) => {
			const key = taskKey(version);
			return scope.runs.filter((run) => run.key === key && run.skillCall?.action === "task-progress"
				&& run.phase === "manual" && run.failure !== "cancelled").slice(0, COMPARISON_MAX_RUNS);
		};
		const old = window(base);
		const next = window(subject);
		if (!next.length) continue;
		const describe = (calls: Run[]) => {
			const passed = calls.filter((run) => !run.failure && !run.retries).length;
			const success = calls.filter((run) => !run.failure).length;
			const rated = calls.filter((run) => run.feedback);
			const corrections = rated.filter((run) => run.feedback?.summary === "精简输出" && !run.feedback.useful).length;
			const feedback = rated.length ? `已反馈 ${rated.length} 次，精简输出纠正 ${corrections} 次` : "反馈效果未知";
			const issues = new Map<string, number>();
			for (const call of calls) {
				const issue = call.skillCall?.issue;
				if (issue) issues.set(issue, (issues.get(issue) ?? 0) + 1);
			}
			const failures = [...issues].map(([issue, n]) => `${issue} ${n} 次`).join("、");
			return `首次通过 ${passed}/${calls.length}，最终成功 ${success}/${calls.length}`
				+ (failures ? `，${failures}` : "") + `，${feedback}，未反馈 ${calls.length - rated.length} 次`
				+ `，中位耗时 ${calls.length ? medianMs(calls) + " ms" : "未知"}，重试 ${calls.reduce((n, run) => n + run.retries, 0)} 次，额外审批未知`;
		};
		lines.push(`Ease task-progress 查询对照 · ${versionLabel(base.version)}（各取最近 ${COMPARISON_MAX_RUNS} 次正式查询）`,
			`默认 ${describe(old)}`, `精简 ${describe(next)}`);
		if (old.length < COMPARISON_MIN_RUNS || next.length < COMPARISON_MIN_RUNS) {
			lines.push(`证据不足，默认 ${old.length} 次，精简 ${next.length} 次，各需至少 ${COMPARISON_MIN_RUNS} 次。`);
			continue;
		}
		const count = (calls: Run[], issue: string) => calls.filter((run) => run.skillCall?.issue === issue).length;
		if (next.some((run) => run.skillCall?.issue === "登录" || run.skillCall?.issue === "环境")) {
			lines.push("请先核对登录状态和服务环境。");
		} else if (count(next, "验收") / next.length > count(old, "验收") / old.length) {
			lines.push(`验收失败比例上升，可用 /skill rollback ease-cli --query task-progress 恢复默认答复。`);
		}
	}
	return lines;
}

export function versionLabel(version: string): string {
	return verifiedQueryVersion(version) ? version.slice(0, version.indexOf(":") + 13) : version;
}

function reportRow(track: Track, runs: Run[], total: number, now: number): string {
	const { subject } = track;
	const kind = subject.kind === "skill" ? "Skill" : subject.kind === "workflow" ? "工作流" : "Shell 任务";
	const version = versionLabel(subject.version);
	const head = `- ${kind} ${reportLabel(subject.name)}（${reportLabel(version)}）｜最近 ${runs.length} 次`;
	const ageDays = Math.floor(Math.max(0, now - track.lastAt) / DAY);
	const summary = `，累计 ${total} 次，距最近运行 ${ageDays} 天`;
	if (!runs.length) return head + summary;
	let successes = 0;
	let retries = 0;
	let totalCost: number | undefined;
	let trialCount = 0;
	let useful = 0;
	let corrections = 0;
	const failureCounts = new Map<TaskFailure, number>();
	for (const run of runs) {
		if (!run.failure) successes++;
		else if (!run.skillCall?.issue) failureCounts.set(run.failure, (failureCounts.get(run.failure) ?? 0) + 1);
		retries += run.retries;
		if (run.cost !== undefined) totalCost = (totalCost ?? 0) + run.cost;
		if (run.phase === "trial") trialCount++;
		if (run.feedback?.useful === true) useful++;
		if (run.feedback?.useful === false) corrections++;
	}
	const cost = totalCost === undefined ? "" : `，已记录成本 ${Number(totalCost.toPrecision(6))}`;
	const labels = (Object.keys(FAILURE_LABELS) as TaskFailure[]).flatMap((failure) => {
		const count = failureCounts.get(failure);
		return count ? [`${FAILURE_LABELS[failure]} ${count} 次`] : [];
	});
	for (const [action, calls] of skillActions(runs)) {
		const passed = calls.filter((run) => !run.failure && run.retries === 0).length;
		const issues = new Map<string, number>();
		for (const run of calls) {
			const issue = run.skillCall?.issue;
			if (issue) issues.set(issue, (issues.get(issue) ?? 0) + 1);
		}
		labels.push(`${action} 首次通过 ${passed}/${calls.length}`, ...[...issues].map(([issue, count]) => `${issue} ${count} 次`));
		const corrections = calls.filter((run) => run.feedback?.useful === false && run.skillCall?.issue !== "授权");
		if (corrections.length) labels.push(`需改进 ${corrections.length} 次`);
	}
	const failureSummary = labels.length ? `（${labels.join("、")}）` : "";
	// BRD-030 §4：达成率=已验证/已启动（正式运行）；cancelled/denied 出分母单列；trial 单列。
	const official = officialRuns(runs);
	const rate = acceptanceRate(official);
	const rateNote = rate.denominator
		? `，正式达成率 ${rate.verified}/${rate.denominator}${rate.excluded ? `（取消/拒绝 ${rate.excluded} 次出分母单列）` : ""}`
		: trialCount ? "，暂无正式运行" : "";
	const trialNote = trialCount ? `，试跑 ${trialCount} 次` : "";
	const firstTry = rate.denominator
		? `，首次即过 ${official.filter((run) => run.failure === undefined && run.retries === 0).length} 次` : "";
	return `${head}，成功 ${successes} 次${failureSummary}${rateNote}${trialNote}，中位耗时 ${medianMs(runs)} ms，重试 ${retries} 次${firstTry}${cost}`
		+ `，反馈有用 ${useful}，需改进 ${corrections}${summary}`;
}

/** BRD-030 §4：同主体跨版本对比（各取最近 10 次正式运行；任一不足 5 次 → 证据不足仍列实际数量；口径一致性无法由存储数据判定，明示）。 */
function comparisonLine(rows: Array<{ track: Track; runs: Run[] }>): string | undefined {
	if (rows.length < 2) return undefined;
	// 保留稳定排序的首尾选择：最早同分取首行，最晚同分取末行。
	let oldRow = rows[0]!;
	let newRow = oldRow;
	let earliest = Infinity;
	let latest = -Infinity;
	for (const row of rows) {
		let first = Infinity;
		for (const run of row.runs) first = Math.min(first, run.id);
		if (first < earliest) {
			earliest = first;
			oldRow = row;
		}
		if (first >= latest) {
			latest = first;
			newRow = row;
		}
	}
	if (oldRow.track.subject.version === newRow.track.subject.version) return undefined;
	const rateOf = (runs: Run[]) => acceptanceRate(officialRuns(runs).slice(-COMPARISON_MAX_RUNS));
	const oldRate = rateOf(oldRow.runs);
	const newRate = rateOf(newRow.runs);
	const label = (rate: { verified: number; denominator: number }) => rate.denominator ? `${rate.verified}/${rate.denominator}` : "无正式运行";
	if (oldRate.denominator < COMPARISON_MIN_RUNS || newRate.denominator < COMPARISON_MIN_RUNS) {
		return `  · 新旧对比：证据不足（旧版 ${oldRate.denominator} 次 / 新版 ${newRate.denominator} 次正式运行，各需 ≥${COMPARISON_MIN_RUNS}）；实际：旧版 ${oldRow.track.subject.version} ${label(oldRate)}，新版 ${newRow.track.subject.version} ${label(newRate)}`;
	}
	const trend = newRate.verified / newRate.denominator < oldRate.verified / oldRate.denominator
		? "；新版达成率低于旧版，建议复核数据源与验收规则，或 /skill rollback 回退" : "";
	return `  · 新旧对比（各取最近 ${COMPARISON_MAX_RUNS} 次正式运行；检查口径一致性未经核验，供复核参考）：旧版 ${oldRow.track.subject.version} ${label(oldRate)} vs 新版 ${newRow.track.subject.version} ${label(newRate)}${trend}`;
}

interface CandidateSignal {
	evidence: Run[];
	reason: string;
	correction?: string;
	skillCall?: TaskRun["skillCall"];
}

function correctionSignals(runs: Run[], action?: string): CandidateSignal[] {
	const corrections = new Map<string, Run[]>();
	for (const run of runs) {
		// 查询反馈按白名单摘要合并同义说法，其他内容只按不可逆指纹分组。
		const key = (action && run.feedback?.summary) || run.feedback?.correction;
		if (!key) continue;
		const matches = corrections.get(key) ?? [];
		matches.push(run);
		corrections.set(key, matches);
	}
	const results: CandidateSignal[] = [];
	for (const matches of corrections.values()) {
		if (matches.length < CORRECTION_THRESHOLD) continue;
		const prefix = action ? `${action} ` : "";
		results.push({ evidence: matches, reason: `${prefix}同类纠正在 ${matches.length} 次独立执行中出现。`,
			skillCall: action ? { action } : undefined,
			correction: matches.find((run) => run.feedback?.summary)?.feedback?.summary });
	}
	return results;
}

function signals(runs: Run[], query: boolean): CandidateSignal[] {
	const results: CandidateSignal[] = [];
	for (const [action, calls] of skillActions(runs)) {
		if (!query && action !== "固定入口") continue;
		const list = calls.filter((run) => run.skillCall?.issue !== "授权");
		if (query) {
			results.push(...correctionSignals(list.filter((run) => !run.reviewedCorrection && run.feedback?.useful === false), action));
		}
		const call = list[0]?.skillCall;
		if (!call?.issue) continue;
		const end = list.findIndex((item) => item.reviewedIssue || item.skillCall?.issue !== call.issue);
		const evidence = end < 0 ? list : list.slice(0, end);
		if (evidence.length >= FAILURE_THRESHOLD) {
			results.push({ evidence, skillCall: call, reason: `${call.action} 连续 ${evidence.length} 次出现${call.issue}问题。` });
		}
	}
	runs = runs.filter((run) => !run.skillCall && run.failure !== "denied" && run.failure !== "cancelled");
	const firstSuccess = runs.findIndex((run) => run.failure === undefined);
	const failures = firstSuccess < 0 ? runs : runs.slice(0, firstSuccess);
	if (failures.length >= FAILURE_THRESHOLD) {
		results.push({ evidence: failures, reason: `连续 ${failures.length} 次执行失败。` });
	}
	return [...results, ...correctionSignals(runs)];
}

function validRunId(value: unknown): value is string {
	return boundedText(value, 128) && /^[a-z0-9_-]+$/i.test(value);
}

function usableRun(run: TaskRun): boolean {
	return isSubject(run.subject) && boundedText(run.chatKey, MAX_CHAT_KEY) && visible(run.subject, run.chatKey)
		&& typeof run.success === "boolean" && nonnegative(run.elapsedMs) && natural(run.retries)
		&& (run.cost === undefined || nonnegative(run.cost))
		// BRD-029：shell 私有记录强制绑定所有者（owner 必须等于 chatKey，禁止全局聚合）。
		&& (run.subject.kind !== "shell" || run.subject.owner === run.chatKey);
}

function sanitizeRun(run: TaskRun): TaskRun {
	const { kind, name, version, owner } = run.subject;
	const subject = { kind, name, version, ...(owner === undefined ? {} : { owner }) };
	const reportedFailure = isFailure(run.failure) ? run.failure : "execution-error";
	const failure = run.success ? undefined : reportedFailure;
	const input = sampleText(run.sample?.input);
	const output = sampleText(run.sample?.output);
	const sample = input || output ? { input, output } : undefined;
	const checks = Array.isArray(run.missingChecks) ? run.missingChecks.slice(0, 8) : [];
	const missingChecks = checks.flatMap((item: unknown) => {
		const text = typeof item === "string" ? sampleText(item) : undefined;
		return text ? [text] : [];
	});
	const phase = run.phase === "trial" || run.phase === "scheduled" || run.phase === "retry" || run.phase === "manual" ? run.phase : undefined;
	return { subject, chatKey: run.chatKey, success: run.success, elapsedMs: run.elapsedMs, retries: run.retries,
		skillCall: validSkillCall(run.skillCall) ? { action: run.skillCall.action, issue: run.skillCall.issue } : undefined,
		cost: run.cost, failure, sample, sampleConfirmed: sample && run.sampleConfirmed === true ? true : undefined,
		missingChecks: missingChecks.length ? missingChecks : undefined, phase,
		taskType: run.taskType === "diagnosis" || run.taskType === "mutation" ? run.taskType : undefined,
		relatedRunId: validRunId(run.relatedRunId) ? run.relatedRunId : undefined };
}

function recordRun(ledger: Ledger, traceId: string, at: number, run: TaskRun): void {
	const { subject, chatKey, failure, elapsedMs, cost, retries, sample, sampleConfirmed, missingChecks, phase, taskType, relatedRunId } = run;
	const key = taskKey(subject);
	const scope = ledger.scopes.find((item) => item.chatKey === chatKey) ?? { chatKey, runs: [], tracks: [] };
	if (scope.runs.some((item) => item.traceId === traceId)) return;
	const id = ledger.nextId++;
	const previousTrack = scope.tracks.find((item) => taskKey(item.subject) === key);
	const track: Track = {
		subject, lastId: id, lastAt: at, count: (previousTrack?.count ?? 0) + 1,
		sourceFailures: failure === "source-unavailable"
			? Math.min((previousTrack?.sourceFailures ?? 0) + 1, SOURCE_FAILURE_THRESHOLD) : 0,
		offeredThrough: previousTrack?.offeredThrough ?? 0, reviewedThrough: previousTrack?.reviewedThrough ?? 0,
	};
	scope.tracks = [track, ...scope.tracks.filter((item) => item !== previousTrack)].slice(0, MAX_TRACKS);
	const liveKeys = new Set(scope.tracks.map((item) => taskKey(item.subject)));
	scope.runs = [{ id, traceId, at, key, elapsedMs, retries, cost, failure, sample, sampleConfirmed, missingChecks, phase, taskType, relatedRunId, skillCall: run.skillCall },
		...scope.runs.filter((item) => liveKeys.has(item.key))].slice(0, MAX_RUNS);
	ledger.scopes = [scope, ...ledger.scopes.filter((item) => item !== scope)].slice(0, MAX_SCOPES);
}

function applyEvent(ledger: Ledger, event: TaskTraceEvent, now: number): void {
	if (!validRunId(event.runId) || now - event.at >= SUMMARY_AGE) return;
	if (event.type === "run") {
		if (usableRun(event.run)) recordRun(ledger, event.runId, event.at, sanitizeRun(event.run));
		return;
	}
	const scope = ledger.scopes.find((item) => item.chatKey === event.chatKey);
	const run = scope?.runs.find((item) => item.traceId === event.runId);
	if (run && !run.feedback) run.feedback = feedbackRecord(event.useful, event.correction);
}

function scopeCandidate(scope: Scope) {
	// BRD-029：shell 主体不进 skill-evolution 候选流——同类信号由独立复盘引擎按不同阈值处理。
	const tracks = scope.tracks.filter((track) => track.subject.kind !== "shell" && visible(track.subject, scope.chatKey));
	const byKey = runsByKey(scope);
	const queries: Track[] = [];
	const ordinary: Track[] = [];
	for (const track of tracks) {
		const runs = byKey.get(taskKey(track.subject));
		// 只有累计计数的最新版本也必须遮蔽旧版，避免重复提案。
		if (!runs?.some(queryRun)) ordinary.push(track);
		else if (verifiedQueryVersion(track.subject.version)) queries.push(track);
	}
	let best: (CandidateSignal & { track: Track }) | undefined;
	for (const track of [...queries, ...latestVersions(ordinary)]) {
		const runs = byKey.get(taskKey(track.subject));
		if (!runs) continue;
		const eligible = runs.filter((run) => run.id > track.reviewedThrough);
		for (const signal of signals(eligible, verifiedQueryVersion(track.subject.version))) {
			if (!best || (signal.evidence[0]?.id ?? 0) > (best.evidence[0]?.id ?? 0)) best = { ...signal, track };
		}
	}
	return best;
}

export class TaskPerformance {
	private readonly file: string;
	private readonly now: () => number;
	private readonly trace: TaskTrace;

	constructor(stateDir: string, now: () => number = Date.now) {
		this.file = path.resolve(stateDir, "task-performance.json");
		this.now = now;
		this.trace = new TaskTrace(stateDir, { now });
	}

	private serialize<T>(work: () => Promise<T>): Promise<T> {
		const previous = queues.get(this.file) ?? Promise.resolve();
		const job = previous.then(work);
		const settle = () => {
			if (queues.get(this.file) === tail) queues.delete(this.file);
		};
		const tail = job.then(settle, settle);
		queues.set(this.file, tail);
		return job;
	}

	private transaction<T>(
		apply: (ledger: Ledger, now: number) => { result: T; changed?: boolean },
		trace = this.trace,
		afterCommit?: () => Promise<unknown>,
	): Promise<T> {
		return this.serialize(async () => {
			const ledger = await load(this.file) ?? initialLedger();
			const now = this.now();
			const previous = ledger.checkpoint;
			ledger.checkpoint = await trace.scan(previous, (event) => applyEvent(ledger, event, now));
			const replayed = ledger.checkpoint?.filename !== previous?.filename || ledger.checkpoint?.offset !== previous?.offset;
			const cleaned = clean(ledger, now);
			const { result, changed } = apply(ledger, now);
			if (replayed || cleaned || changed) await save(this.file, ledger);
			await afterCommit?.();
			return result;
		});
	}

	async record(run: TaskRun, runId?: string): Promise<string> {
		if (!usableRun(run)) throw new Error("Invalid task performance run");
		// BRD-029：可选显式 runId（shell 任务按任务 ID 反馈/去重重放终态）。非法或重复由记录层去重。
		const id = runId !== undefined ? (validRunId(runId) ? runId : randomUUID()) : randomUUID();
		const safe = sanitizeRun(run);
		return this.serialize(async () => {
			await this.trace.append({ type: "run", runId: id, at: this.now(), run: safe });
			return id;
		});
	}

	feedback(chatKey: string, useful: boolean, correction?: string, runId?: string): Promise<boolean> {
		return this.serialize(async () => {
			if (!boundedText(chatKey, MAX_CHAT_KEY) || typeof useful !== "boolean" || (runId !== undefined && !validRunId(runId))) return false;
			const persisted = await load(this.file);
			const ledger = persisted ?? initialLedger();
			const now = this.now();
			const scope = ledger.scopes.find((item) => item.chatKey === chatKey);
			const retained = runId === undefined ? scope?.runs[0] : scope?.runs.find((run) => run.traceId === runId);
			let target = retained?.traceId && now - retained.at < RECENT_AGE
				? { id: retained.traceId, key: retained.key, rated: !!retained.feedback } : undefined;
			// Look up the target without compacting the trace or moving the aggregate checkpoint.
			await this.trace.scan(ledger.checkpoint, (event) => {
				if (event.type === "run") {
					if (event.run.chatKey === chatKey && (runId === undefined || event.runId === runId)
						&& event.runId !== target?.id && now - event.at < RECENT_AGE && usableRun(event.run)) {
						target = { id: event.runId, key: taskKey(event.run.subject), rated: false };
					}
				} else if (target && event.chatKey === chatKey && event.runId === target.id) {
					target.rated = true;
				}
			});
			if (!target || target.rated) return false;
			if (!persisted) await save(this.file, ledger); // Persist the key before appending the first fingerprint.
			const fingerprint = correctionRecord(ledger.correctionKey, chatKey, target.key, correction);
			await this.trace.append({ type: "feedback", runId: target.id, at: now, chatKey, useful, correction: fingerprint });
			return true;
		});
	}

	/** Confirm the retained desensitized excerpt for a run in its owning chat. */
	confirmSample(chatKey: string, runId: string): Promise<boolean> {
		return this.transaction((ledger) => {
			const run = ledger.scopes.find((scope) => scope.chatKey === chatKey)?.runs.find((item) => item.traceId === runId);
			if (!run?.sample) return { result: false };
			if (run.sampleConfirmed) return { result: true };
			run.sampleConfirmed = true;
			return { result: true, changed: true };
		});
	}

	/** Replay unprocessed trace records, then clean the trace after committing the checkpoint. */
	reviewTraces(trace: TaskTrace = this.trace): Promise<string[]> {
		return this.transaction((ledger) => ({
			result: ledger.scopes.filter((scope) => scopeCandidate(scope) !== undefined).map((scope) => scope.chatKey),
		}), trace, () => trace.cleanup());
	}

	/** BRD-030 R7：同主体各版本达成率（§4 正式口径）——回退建议判定的数据源（跨可见 scope 合并，与 report 同口径）。 */
	acceptanceByVersion(chatKey: string, name: string): Promise<Array<{ version: string; verified: number; denominator: number }>> {
		return this.transaction((ledger) => {
			const perVersion = new Map<string, Run[]>();
			for (const scope of ledger.scopes) {
				// 单名查询只读匹配版本，避免为无关任务建立索引。
				for (const track of scope.tracks) {
					if (track.subject.kind === "shell" || track.subject.name !== name || verifiedQueryVersion(track.subject.version)) continue;
					if (!visible(track.subject, chatKey)) continue;
					const key = taskKey(track.subject);
					const runs = scope.runs.filter((run) => run.key === key);
					if (runs.some(queryRun)) continue;
					const list = perVersion.get(track.subject.version) ?? [];
					list.push(...runs);
					perVersion.set(track.subject.version, list);
				}
			}
			return { result: [...perVersion.entries()].map(([version, runs]) => {
				const rate = acceptanceRate(officialRuns(runs));
				return { version, verified: rate.verified, denominator: rate.denominator };
			}) };
		});
	}

	report(chatKey: string, showRuns = false): Promise<string> {
		return this.transaction((ledger, now) => {
			const rows = new Map<string, { track: Track; runs: Run[]; count: number }>();
			for (const scope of ledger.scopes) {
				const byKey = runsByKey(scope);
				for (const track of scope.tracks) {
					if (!visible(track.subject, chatKey)) continue;
					const key = taskKey(track.subject);
					const row = rows.get(key) ?? { track, runs: [], count: 0 };
					row.count += track.count;
					const runs = byKey.get(key);
					if (runs) row.runs.push(...runs);
					if (track.lastId > row.track.lastId) row.track = track;
					rows.set(key, row);
				}
			}
			if (!rows.size) return { result: "暂无可查看的任务运行记录。" };
			const ordered = [...rows.values()].sort((a, b) => b.track.lastId - a.track.lastId).slice(0, MAX_TRACKS);
			const lines = ordered.map(({ track, runs, count }) => reportRow(track, runs, count, now));
			// BRD-030 §4：同主体多版本 → 新旧对比行（达成率口径 + 证据不足规则；回退建议随对比行给出）。
			const groups = new Map<string, Array<{ track: Track; runs: Run[] }>>();
			for (const row of ordered) {
				if (row.track.subject.kind === "shell" || row.track.subject.version === "执行前检查"
					|| verifiedQueryVersion(row.track.subject.version) || row.runs.some(queryRun)) continue;
				const groupKey = `${row.track.subject.kind}|${row.track.subject.name}`;
				const list = groups.get(groupKey) ?? [];
				list.push(row);
				groups.set(groupKey, list);
			}
			for (const comparison of groups.values()) {
				const line = comparisonLine(comparison);
				if (line) lines.push(line);
			}
			if (rows.size > ordered.length) lines.push(`另有 ${rows.size - ordered.length} 个任务版本。`);
			const scope = ledger.scopes.find((item) => item.chatKey === chatKey);
			if (scope) lines.push(...progressComparison(scope));
			const pending = scope?.runs.filter((run) => queryRun(run) && run.phase !== "trial" && run.traceId && !run.feedback
				&& run.failure !== "cancelled" && run.skillCall?.issue !== "授权") ?? [];
			if (pending.length && !showRuns) lines.push("查看可反馈的查询运行 ID 请用 /skill stats runs。");
			if (pending.length && showRuns) {
				lines.push("可反馈的查询（最近在前）");
				for (const run of pending) {
					const call = run.skillCall!;
					const subject = rows.get(run.key)?.track.subject;
					if (subject) lines.push(`- ${reportLabel(subject.name)} ${versionLabel(subject.version)} · ${call.action} ${call.issue ?? "成功"} · ${run.traceId}`);
				}
			}
			return { result: ["最近 30 天的任务表现（每个会话最多保留 24 条明细，闲置 180 天后清理累计计数）", ...lines].join("\n") };
		});
	}

	candidate(chatKey: string): Promise<TaskCandidate | undefined> {
		return this.transaction((ledger) => {
			const scope = ledger.scopes.find((item) => item.chatKey === chatKey);
			const candidate = scope && scopeCandidate(scope);
			if (!candidate) return { result: undefined };
			const { track, evidence, reason } = candidate;
			// 防御守卫：signals() 仅在 evidence ≥ 阈值时入列，evidence[0] 不可能 undefined；undefined 回落与无候选路径一致（result: undefined）。
			const firstEvidence = evidence[0];
			if (firstEvidence === undefined) return { result: undefined };
			const through = firstEvidence.id;
			const queryReview: TaskCandidate["queryReview"] = verifiedQueryVersion(track.subject.version)
				? { kind: candidate.skillCall?.issue ? "issue" : "correction", ids: evidence.map((run) => run.id) }
				: undefined;
			const changed = !queryReview && through > track.offeredThrough;
			if (changed) track.offeredThrough = through;
			const samples = evidence.flatMap((run) => run.sample ? [run.sample] : []).slice(0, 3).toReversed();
			const correction = candidate.correction;
			return { result: { subject: track.subject, reason, samples, ...(correction ? { correction } : {}),
				...(candidate.skillCall ? { skillCall: candidate.skillCall } : {}), ...(queryReview ? { queryReview } : {}) }, changed };
		});
	}

	reviewed(chatKey: string, subject: TaskSubject, queryReview?: TaskCandidate["queryReview"]): Promise<void> {
		return this.transaction((ledger) => {
			const key = taskKey(subject);
			const scope = ledger.scopes.find((item) => item.chatKey === chatKey);
			const track = scope?.tracks.find((item) => taskKey(item.subject) === key && visible(item.subject, chatKey));
			if (scope && track && queryReview && verifiedQueryVersion(subject.version)) {
				const field = queryReview.kind === "issue" ? "reviewedIssue" : "reviewedCorrection";
				let changed = false;
				for (const run of scope.runs) {
					if (run.key !== key || !queryReview.ids.includes(run.id) || run[field]) continue;
					run[field] = true;
					changed = true;
				}
				return { result: undefined, changed };
			}
			if (!track || track.offeredThrough <= track.reviewedThrough) return { result: undefined };
			track.reviewedThrough = track.offeredThrough;
			return { result: undefined, changed: true };
		});
	}

	reviewDue(chatKey: string): Promise<TaskSubject[]> {
		return this.transaction((ledger, now) => {
			// BRD-029：shell 主体不走 skill-evolution 的过期复核（自有复盘节奏）。
			const tracks = ledger.scopes.flatMap((scope) => scope.tracks.filter((track) => track.subject.kind !== "shell" && visible(track.subject, chatKey)));
			const due = latestVersions(tracks).filter((track) => now - track.lastAt >= STALE_AGE
				|| track.sourceFailures >= SOURCE_FAILURE_THRESHOLD);
			return { result: due.map((track) => track.subject) };
		});
	}

	/** BRD-029：Shell 任务脱敏证据投影（无命令原文/脚本/输出样本——仅统计、终态与检查标签）。 */
	shellRuns(chatKey: string, sinceDays: number): Promise<ShellTaskEvidence[]> {
		return this.transaction((ledger, now) => {
			const cutoff = now - sinceDays * DAY;
			const scope = ledger.scopes.find((item) => item.chatKey === chatKey);
			const empty: ShellTaskEvidence[] = [];
			if (!scope) return { result: empty };
			const goals = new Map<string, string>();
			for (const track of scope.tracks) {
				if (track.subject.kind === "shell") goals.set(taskKey(track.subject), track.subject.name);
			}
			const result = scope.runs
				.filter((run) => goals.has(run.key) && run.at >= cutoff)
				.map((run) => ({
					traceId: run.traceId ?? String(run.id),
					at: run.at,
					goal: goals.get(run.key)!,
					success: run.failure === undefined,
					failure: run.failure,
					taskType: run.taskType,
					retries: run.retries,
					elapsedMs: run.elapsedMs,
					missingChecks: run.missingChecks,
				}));
			return { result };
		});
	}
}
