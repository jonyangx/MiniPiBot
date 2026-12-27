import { readableError } from "../infra/error-message.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { readConfigObject, writeJsonAtomic } from "../config/config-files.ts";
import { acquireExclusiveLock } from "../infra/tool-audit.ts";
import type { ChatMeta } from "../chat/router.ts";
import { ICON } from "../chat/ui.ts";
import { log } from "../infra/logger.ts";
import { TaskResultError, validateResultChecks, type ResultCheck } from "./task-acceptance.ts";

type Schedule = { kind: "interval"; intervalMs: number }
	| { kind: "daily"; hour: number; minute: number }
	| { kind: "weekly"; weekday: number; hour: number; minute: number };
type Request = Schedule & { prompt: string };
type Message = Pick<ChatMeta, "isGroup" | "fromUserid"> & { chatKey: string };
type SkillPin = { name: string; version: string };
interface WorkflowInput { checks?: ResultCheck[]; skill?: SkillPin; revision?: string }
type Job = Request & WorkflowInput & { id: string; owner: string; botId: string; timezone: string; nextAt: number; trialRunId?: string };
type Draft = WorkflowInput & { id: string; request: Request; tested: boolean; expires: number; replacement?: string; trialRunId?: string };

export interface WorkflowContext extends WorkflowInput {
	publicRead?: boolean;
	id: string;
	chatKey: string;
	/** BRD-008 §4.7：retry 为手动重试运行（同一 createWorkflowRunner）。 */
	phase: "trial" | "scheduled" | "retry";
	trialRunId?: string;
	setRunId?: (id: string) => void;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const MAX_TASKS = 32;
const MAX_TEXT = 2_000;
const DRAFT_TTL = 30 * MINUTE;
const GRACE = 5 * MINUTE;
const INTRO = /^(?:(?:请|帮我|提醒我|麻烦|我想|以后|从今以后|设置|添加|安排|创建|一个|新的?|定时(?:任务|推送|提醒)?|[：:，,\s])*)/u;
const CADENCE = /^(?:每天|每日|每晚|每周|每星期|每隔|每\s*[\d零〇一二两三四五六七八九十百])/u;
const DAY_NAMES = "日一二三四五六";
const CLOCK = /^(每天|每日|每晚|每周[一二三四五六日天]|每星期[一二三四五六日天])\s*(凌晨|早上|上午|中午|下午|晚上|晚间)?\s*([\d零〇一二两三四五六七八九十]+)\s*(?:[:：]\s*([0-9]{1,2})(?!\d)|[点时]\s*(半|[\d零〇一二两三四五六七八九十]+(?:分钟?)?)?)([\s\S]*)$/u;
const INTERVAL = /^每(?:隔)?\s*([\d零〇一二两三四五六七八九十百]+)\s*(分钟|小时|天|周)([\s\S]*)$/u;

function number(raw: string): number {
	if (/^\d+$/.test(raw)) return Number(raw);
	const digits = "零一二三四五六七八九";
	const input = raw.replaceAll("两", "二").replaceAll("〇", "零");
	if (!/^(?:[一二三四五六七八九]百零?)?(?:(?:[一二三四五六七八九]?十)?[零一二三四五六七八九]?)$/.test(input)) return NaN;
	let rest = input;
	let value = 0;
	for (const [unit, multiplier] of [["百", 100], ["十", 10]] as const) {
		if (!rest.includes(unit)) continue;
		const [digit, suffix] = rest.split(unit);
		// rest 已 contains(unit)，split 必产 ≥2 段；suffix 不可能 undefined，?? "" 与原 falsy 求值（undefined→0）终值一致。
		value += (digit ? digits.indexOf(digit) : 1) * multiplier;
		rest = suffix ?? "";
	}
	return value + (rest ? digits.indexOf(rest) : 0);
}

function promptOf(text: string): string {
	return text.replace(/^[\s，,：:。]+/u, "").trim();
}

export function parseScheduleRequest(text: string): Request | undefined {
	const input = text.trim().replace(INTRO, "");
	const interval = INTERVAL.exec(input);
	if (interval) {
		const [, rawCount, unit, tail] = interval;
		// INTERVAL 三个捕获组均必参与，非空匹配时恒有定义；undefined 分支回落与解析失败路径一致（return undefined）。
		if (rawCount === undefined || unit === undefined || tail === undefined) return;
		const unitMs = { 分钟: MINUTE, 小时: 60 * MINUTE, 天: DAY, 周: 7 * DAY };
		const intervalMs = number(rawCount) * unitMs[unit as keyof typeof unitMs];
		const prompt = promptOf(tail);
		if (prompt && intervalMs >= MINUTE && intervalMs <= 366 * DAY) return { kind: "interval", intervalMs, prompt };
		return;
	}
	const clock = CLOCK.exec(input);
	if (!clock) return;
	const [, cadence, period, rawHour, colonMinute, pointMinute, remainder] = clock;
	// cadence/rawHour/remainder 为 CLOCK 必参与组（period/colonMinute/pointMinute 为可选组，已由 ?? 链兜底）；
	// undefined 分支回落与解析失败路径一致（return undefined）。
	if (cadence === undefined || rawHour === undefined || remainder === undefined) return;
	let hour = number(rawHour);
	const minute = pointMinute === "半" ? 30 : number((colonMinute ?? pointMinute ?? "0").replace(/分钟?$/, ""));
	if (period || cadence === "每晚") {
		if (!(hour >= 0 && hour <= 12)) return;
		if (period === "凌晨" || period === "上午" || period === "早上") hour %= 12;
		else if (period === "中午") { if (hour > 0 && hour <= 3) hour += 12; }
		else if (hour < 12) hour += 12;
	}
	const prompt = promptOf(remainder);
	if (!(hour >= 0 && hour < 24 && minute >= 0 && minute < 60) || !prompt) return;
	if (cadence.startsWith("每周") || cadence.startsWith("每星期")) {
		const weekdayChar = cadence.at(-1);
		// 防御守卫：cadence 形如 每周X/每星期X（CLOCK 组内字符类保证非空），尾字符不可能 undefined；undefined 回落与解析失败路径一致。原非空断言同步拆除。
		if (weekdayChar === undefined) return;
		const weekday = DAY_NAMES.indexOf(weekdayChar.replace("天", "日"));
		return { kind: "weekly", weekday, hour, minute, prompt };
	}
	return { kind: "daily", hour, minute, prompt };
}

function localTime(time: number, formatter: Intl.DateTimeFormat): number {
	const parts = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
	// 不变量：formatter 显式请求 year/month/day/hour/minute/second 六段，formatToParts 恒全量返回；?? NaN 与原 Date.UTC(undefined) 求值同为 NaN，终值一致。
	return Date.UTC(parts.year ?? NaN, (parts.month ?? NaN) - 1, parts.day ?? NaN, parts.hour ?? NaN, parts.minute ?? NaN, parts.second ?? NaN);
}

/** Calculate the first future occurrence in the task timezone. A missing DST minute is skipped. */
export function nextWorkflowRun(schedule: Schedule, after: number, timezone: string): number {
	if (schedule.kind === "interval") return after + schedule.intervalMs;
	const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit",
		day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
	const todayLocal = Math.floor(localTime(after, formatter) / DAY) * DAY;
	for (let offset = 0; offset <= 14; offset++) {
		const day = todayLocal + offset * DAY;
		if (schedule.kind === "weekly" && new Date(day).getUTCDay() !== schedule.weekday) continue;
		const target = day + (schedule.hour * 60 + schedule.minute) * MINUTE;
		const early = target - DAY;
		const late = target + DAY;
		const possible = [target - (localTime(early, formatter) - early), target - (localTime(late, formatter) - late)]
			.filter((candidate) => localTime(candidate, formatter) === target);
		const first = Math.min(...possible);
		if (Number.isFinite(first) && first > after) return first;
	}
	throw new Error("找不到该时区的下次运行时间。");
}

function scheduleLabel(schedule: Schedule, timezone: string): string {
	if (schedule.kind === "interval") return `每 ${schedule.intervalMs / MINUTE} 分钟`;
	const time = [schedule.hour, schedule.minute].map((n) => String(n).padStart(2, "0")).join(":");
	return `${schedule.kind === "daily" ? "每天" : `每周${DAY_NAMES[schedule.weekday]}`} ${time}（${timezone}）`;
}

interface Options {
	stateDir: string;
	timezone: string;
	botId: string;
	now?: () => number;
	isAllowed: (message: Message) => boolean;
	run: (prompt: string, signal: AbortSignal, context: WorkflowContext) => Promise<string>;
	getSkill?: (chatKey: string, name: string) => Promise<SkillPin | undefined>;
	pinSkill?: (chatKey: string, pin: SkillPin, workflowId: string) => Promise<void>;
	unpinSkill?: (chatKey: string, pin: SkillPin, workflowId: string) => Promise<void>;
	notify: (owner: string, text: string) => Promise<void>;
}

function integerBetween(value: unknown, min: number, max: number): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isJob(value: unknown): value is Job {
	if (typeof value !== "object" || !value || Array.isArray(value)) return false;
	const job = value as Record<string, unknown>;
	const identity = [job.owner, job.botId, job.timezone];
	if (!identity.every((item) => typeof item === "string" && item.length > 0)) return false;
	if (typeof job.id !== "string" || !/^[a-f\d]{8}$/.test(job.id)) return false;
	if (typeof job.prompt !== "string" || !job.prompt.trim() || job.prompt.length > MAX_TEXT) return false;
	if (!integerBetween(job.nextAt, 1, 8.64e15)) return false;
	if (job.skill !== undefined && !isPin(job.skill)) return false;
	if (job.revision !== undefined && (typeof job.revision !== "string" || !/^[a-f\d]{8}$/.test(job.revision))) return false;
	try {
		new Intl.DateTimeFormat("en", { timeZone: job.timezone as string });
		validateResultChecks(job.checks);
	}
	catch { return false; }
	if (job.kind === "interval") return integerBetween(job.intervalMs, MINUTE, 366 * DAY);
	if (!integerBetween(job.hour, 0, 23) || !integerBetween(job.minute, 0, 59)) return false;
	return job.kind === "daily" || (job.kind === "weekly" && integerBetween(job.weekday, 0, 6));
}

function isPin(value: unknown): value is SkillPin {
	return !!value && typeof value === "object" && "name" in value && typeof value.name === "string"
		&& /^[a-z0-9][a-z0-9-]{0,39}$/.test(value.name) && "version" in value && typeof value.version === "string"
		&& /^[a-zA-Z0-9_.-]{1,64}$/.test(value.version);
}

function advanceJob(job: Job, now: number): { occurrence: number; nextAt: number } {
	if (job.kind === "interval") {
		const occurrence = job.nextAt + Math.floor((now - job.nextAt) / job.intervalMs) * job.intervalMs;
		return { occurrence, nextAt: occurrence + job.intervalMs };
	}
	const occurrence = nextWorkflowRun(job, Math.max(job.nextAt - 1, now - GRACE), job.timezone);
	return { occurrence, nextAt: occurrence <= now ? nextWorkflowRun(job, now, job.timezone) : occurrence };
}

export class WorkflowScheduler {
	private readonly options: Options;
	private readonly file: string;
	private readonly lockFile: string;
	private readonly lockInstance = `ws-${process.pid}-${randomUUID().slice(0, 8)}`;
	private readonly drafts = new Map<string, Draft>();
	private readonly controller = new AbortController();
	private jobs: Job[];
	private work?: Promise<void>;

	constructor(options: Options) {
		this.options = options;
		this.file = path.join(options.stateDir, "scheduled-workflows.json");
		this.lockFile = path.join(options.stateDir, "scheduled-workflows.json.lock");
		const jobs = readConfigObject(this.file)?.jobs ?? [];
		if (!Array.isArray(jobs) || jobs.length > MAX_TASKS || !jobs.every(isJob)) throw new Error("scheduled-workflows.json 含无效的任务配置。");
		this.jobs = jobs;
	}

	private now(): number { return (this.options.now ?? Date.now)(); }

	private persist(jobs: Job[]): void {
		// 与 WorkflowRunStore 共用 scheduled-workflows.json.lock 独占锁，防止与 WorkflowManager
		// 并发写盘互相覆盖；合并保留 v2 字段（schemaVersion / managedJobs / runs）。
		const release = acquireExclusiveLock(this.lockFile, this.lockInstance);
		try {
			const existing = readConfigObject(this.file) ?? {};
			writeJsonAtomic(this.file, { ...existing, jobs });
			this.jobs = jobs;
		} finally {
			release?.();
		}
	}

	private allowed(owner: string): boolean {
		const { botId, isAllowed } = this.options;
		return isAllowed({ chatKey: `${botId}:u:${owner}`, fromUserid: owner, isGroup: false });
	}

	async handleText(message: Message, text: string): Promise<string | null> {
		const input = text.trim();
		const command = /^\/schedule(?:\s+(.*))?$/is.exec(input);
		if (!command && input.length > MAX_TEXT) return null;
		const natural = CADENCE.test(input.replace(INTRO, ""));
		const explicit = /^定时(?:任务|推送|提醒|\s*每(?:天|日|晚|周|隔|星期))/.test(input)
			|| /^[\s\S]{0,30}(?:帮我|请|提醒我)[\s\S]{0,20}每(?:天|日|晚|周|隔|星期)/u.test(input);
		if (!command && !explicit && (!natural || !parseScheduleRequest(input))) return null;
		if (message.isGroup || !this.options.isAllowed(message)) return `${ICON.deny} 请在管理员单聊中设置定时任务。`;
		if (this.controller.signal.aborted) return `${ICON.warn} 服务正在关闭，请稍后重试。`;
		const args = command?.[1]?.trim();
		const owner = message.fromUserid;
		const current = this.drafts.get(owner);
		if (current && current.expires <= this.now()) this.drafts.delete(owner);
		const draft = this.drafts.get(owner);
		if (!command || args?.startsWith("add ")) return this.propose(owner, args?.slice(4) ?? input);
		return this.command(owner, args ?? "", draft);
	}

	private propose(owner: string, input: string): string {
		const request = input.length <= MAX_TEXT ? parseScheduleRequest(input) : undefined;
		if (!request) return `${ICON.warn} 请写明频率、时间和任务内容，例如「每天7点查询深圳天气」或「每隔30分钟检查公开页面」。`;
		for (const [id, draft] of this.drafts) if (draft.expires <= this.now()) this.drafts.delete(id);
		if (this.drafts.size >= MAX_TASKS && !this.drafts.has(owner)) return `${ICON.queue} 待试跑任务已满，请稍后重试。`;
		this.drafts.set(owner, { id: randomUUID().slice(0, 8), revision: randomUUID().slice(0, 8), request, tested: false, expires: this.now() + DRAFT_TTL });
		return `${ICON.job} 定时任务草稿\n频率：${scheduleLabel(request, this.options.timezone)}\n任务：${request.prompt}\n\n发送 /schedule test 试跑，或重新描述以修改草稿。`;
	}

	private async command(owner: string, args: string, draft: Draft | undefined): Promise<string> {
		const { botId } = this.options;
		const mine = this.jobs.filter((job) => job.owner === owner && job.botId === botId);
		if (args === "list") return mine.length ? mine.map((job) => `- ${job.id} · ${scheduleLabel(job, job.timezone)} · ${job.prompt}${job.skill ? ` · Skill ${job.skill.name}@${job.skill.version}` : ""}`).join("\n") : `${ICON.info} 当前没有已启用的定时任务。`;
		if (args.startsWith("checks ") || /^skill(?:\s|$)/.test(args)) return this.configureDraft(owner, args, draft);
		if (args === "cancel") {
			this.drafts.delete(owner);
			return `${ICON.ok} 已取消定时任务草稿。`;
		}
		const remove = /^remove\s+([a-f\d]{8})$/.exec(args);
		if (remove) {
			const job = mine.find(({ id }) => id === remove[1]);
			if (!job) return `${ICON.info} 未找到该定时任务。`;
			this.persist(this.jobs.filter((other) => other !== job));
			await this.unpin(job);
			return `${ICON.ok} 已移除任务 ${job.id}。`;
		}
		if (args === "test") return draft ? this.test(owner, draft) : `${ICON.info} 请先用自然语言描述一个定时任务。`;
		if (args === "enable") return this.enable(owner, draft);
		return `${ICON.info} 直接发送「每天7点查询深圳天气」创建草稿。命令：/schedule test · enable · checks <JSON> · skill <名称> · list · cancel · remove <任务编号>`;
	}

	private async configureDraft(owner: string, args: string, draft?: Draft): Promise<string> {
		if (!draft) return `${ICON.info} 请先描述一个定时任务。`;
		try {
			const update: WorkflowInput = {};
			if (args.startsWith("checks ")) update.checks = validateResultChecks(JSON.parse(args.slice(7)));
			else {
				const name = args.slice(5).trim();
				update.skill = await this.options.getSkill?.(this.chatKey(owner), name);
				if (!update.skill) return `${ICON.warn} 找不到可绑定的已验收 Skill。`;
			}
			if (this.drafts.get(owner) !== draft) return `${ICON.warn} 草稿已经更换，请重新选择。`;
			this.drafts.set(owner, { ...draft, ...update, tested: false, trialRunId: undefined });
			return `${ICON.ok} 已更新草稿的${update.skill ? `绑定版本 ${update.skill.name}@${update.skill.version}` : "验收规则"}，请用 /schedule test 重新试跑。`;
		} catch (error) { return `${ICON.warn} ${readableError(error)}`; }
	}

	private chatKey(owner: string): string { return `${this.options.botId}:u:${owner}`; }

	private test(owner: string, draft: Draft): string {
		if (this.work) return `${ICON.queue} 有工作流正在执行，请稍后试跑。`;
		draft.tested = false;
		this.track(async () => {
			const { signal } = this.controller;
			try {
				signal.throwIfAborted();
				const result = await this.options.run(draft.request.prompt, signal, {
					id: draft.id, chatKey: this.chatKey(owner), phase: "trial", checks: draft.checks, skill: draft.skill, revision: draft.revision,
					setRunId: (id) => { draft.trialRunId = id; },
				});
				if (this.drafts.get(owner) !== draft || signal.aborted || !this.allowed(owner)) return;
				await this.options.notify(owner, `${ICON.job} 定时任务试跑结果\n\n${result}\n\n确认结果后发送 /schedule enable 启用。`);
				if (this.drafts.get(owner) === draft) {
					draft.tested = true;
					draft.expires = this.now() + DRAFT_TTL;
				}
			} catch (error) {
				if (this.drafts.get(owner) !== draft || signal.aborted || !this.allowed(owner)) return;
				await this.options.notify(owner, `${ICON.warn} 试跑失败：${readableError(error).slice(0, 200)}。可修改草稿或重试。`);
			}
		});
		return `${ICON.job} 定时任务试跑中，完成后会推送结果。`;
	}

	private async enable(owner: string, draft?: Draft): Promise<string> {
		if (!draft?.tested) return `${ICON.info} 请先描述定时任务并发送 /schedule test 完成试跑。`;
		if (this.jobs.length >= MAX_TASKS && !draft.replacement) return `${ICON.warn} 已达到 ${MAX_TASKS} 个定时任务上限。`;
		const { botId } = this.options;
		const original = this.jobs.find((job) => job.id === draft.replacement && job.owner === owner && job.botId === botId);
		if (draft.replacement && !original) return `${ICON.info} 原定时任务已经移除。`;
		try { if (draft.skill) await this.options.pinSkill?.(this.chatKey(owner), draft.skill, draft.id); }
		catch { return `${ICON.warn} 无法保留 Skill 版本，请重新绑定和试跑。`; }
		if (this.drafts.get(owner) !== draft || (original && !this.jobs.includes(original))) return `${ICON.warn} 草稿或原任务发生变化，请重试。`;
		if (this.jobs.length >= MAX_TASKS && !original) return `${ICON.warn} 已达到 ${MAX_TASKS} 个定时任务上限。`;
		const timezone = original?.timezone ?? this.options.timezone;
		const job: Job = { ...draft.request, id: draft.id, owner, botId, timezone, checks: draft.checks, skill: draft.skill,
			revision: draft.revision, trialRunId: draft.trialRunId, nextAt: nextWorkflowRun(draft.request, this.now(), timezone) };
		this.persist([...this.jobs.filter((entry) => entry !== original), job]);
		this.drafts.delete(owner);
		if (original && (original.skill?.name !== job.skill?.name || original.skill?.version !== job.skill?.version)) await this.unpin(original);
		const next = new Intl.DateTimeFormat("zh-CN", { timeZone: timezone, dateStyle: "short", timeStyle: "short" }).format(job.nextAt);
		return `${ICON.ok} 已启用任务 ${job.id}。下次运行 ${next}（${timezone}），结果会发送到当前单聊。`;
	}

	private async unpin(job: Job): Promise<void> {
		try { if (job.skill) await this.options.unpinSkill?.(this.chatKey(job.owner), job.skill, job.id); }
		catch (error) { log.warn("[workflow] could not release skill version", { id: job.id }, error); }
	}

	reviewable(chatKey: string, id: string, revision: string): Job | undefined {
		return this.jobs.find((job) => job.botId === this.options.botId && this.chatKey(job.owner) === chatKey
			&& job.id === id && (job.revision ?? "legacy") === revision && this.allowed(job.owner));
	}

	stageRevision(chatKey: string, id: string, revision: string, prompt: string): string | undefined {
		const job = this.reviewable(chatKey, id, revision);
		if (!job || !prompt.trim() || prompt.length > MAX_TEXT || prompt.trim() === job.prompt) return;
		const draft = this.drafts.get(job.owner);
		if (draft && draft.expires > this.now()) return;
		const { id: _id, owner: _owner, botId: _bot, timezone: _tz, nextAt: _next, trialRunId: _trial, ...schedule } = job;
		this.drafts.set(job.owner, {
			id, revision: randomUUID().slice(0, 8), replacement: id, request: { ...schedule, prompt: prompt.trim() },
			checks: job.checks, skill: job.skill, tested: false, expires: this.now() + DRAFT_TTL,
		});
		return `定时任务 ${id} 的修订草稿\n原任务：${job.prompt}\n候选任务：${prompt.trim()}\n验收规则：${JSON.stringify(job.checks ?? [])}\n发送 /schedule test 试跑，确认后再发送 /schedule enable。`;
	}

	private track(run: () => Promise<void>): Promise<void> {
		const work = Promise.resolve().then(run).catch((error: unknown) => log.warn("[workflow] execution failed", error)).finally(() => { this.work = undefined; });
		this.work = work;
		return work;
	}

	async tick(): Promise<void> {
		const { signal } = this.controller;
		if (signal.aborted || this.work) return;
		const now = this.now();
		const due = this.jobs.filter((job) => job.botId === this.options.botId && job.nextAt <= now);
		if (!due.length) return;
		await this.track(async () => {
			for (const job of due) {
				if (signal.aborted || !this.jobs.includes(job)) continue;
				const { occurrence, nextAt } = advanceJob(job, now);
				const updated = { ...job, nextAt };
				// Claim the occurrence before starting I/O so a restart cannot replay an already started run.
				this.persist(this.jobs.map((entry) => entry === job ? updated : entry));
				if (occurrence > now || now - occurrence >= GRACE || !this.allowed(job.owner)) continue;
				let result: string;
				try { result = await this.options.run(job.prompt, signal, {
					id: job.id, chatKey: this.chatKey(job.owner), phase: "scheduled", checks: job.checks, skill: job.skill, revision: job.revision, trialRunId: job.trialRunId,
				}); }
				catch (error) {
					if (signal.aborted) return;
					log.warn("[workflow] scheduled run failed", { id: job.id }, error);
					result = error instanceof TaskResultError ? `${ICON.warn} ${error.message}${error.partialOutput ? `\n\n${error.partialOutput}` : ""}`
						: `${ICON.warn} 本次执行失败，请检查数据源或模型服务。`;
				}
				if (!signal.aborted && this.jobs.includes(updated) && this.allowed(job.owner)) {
					try { await this.options.notify(job.owner, `${ICON.job} 定时任务 ${job.id} · ${job.prompt}\n\n${result}`); }
					catch (error) { log.warn("[workflow] notification failed", { id: job.id }, error); }
				}
			}
		});
	}

	async waitForIdle(): Promise<void> { await this.work; }
	async close(): Promise<void> { this.controller.abort(); await this.waitForIdle(); }
}
