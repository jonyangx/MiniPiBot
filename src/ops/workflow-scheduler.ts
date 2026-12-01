import { randomUUID } from "node:crypto";
import path from "node:path";
import { readConfigObject, writeJsonAtomic } from "../config/config-files.ts";
import type { ChatMeta } from "../chat/router.ts";
import { ICON } from "../chat/ui.ts";
import { log } from "../infra/logger.ts";

type Schedule = { kind: "interval"; intervalMs: number }
	| { kind: "daily"; hour: number; minute: number }
	| { kind: "weekly"; weekday: number; hour: number; minute: number };
type Request = Schedule & { prompt: string };
type Message = Pick<ChatMeta, "isGroup" | "fromUserid"> & { chatKey: string };
type Job = Request & { id: string; owner: string; botId: string; timezone: string; nextAt: number };
type Draft = { request: Request; tested: boolean; expires: number };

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
		value += (digit ? digits.indexOf(digit) : 1) * multiplier;
		rest = suffix;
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
		const unitMs = { 分钟: MINUTE, 小时: 60 * MINUTE, 天: DAY, 周: 7 * DAY };
		const intervalMs = number(interval[1]) * unitMs[interval[2] as keyof typeof unitMs];
		const prompt = promptOf(interval[3]);
		if (prompt && intervalMs >= MINUTE && intervalMs <= 366 * DAY) return { kind: "interval", intervalMs, prompt };
		return;
	}
	const clock = CLOCK.exec(input);
	if (!clock) return;
	const [, cadence, period, rawHour, colonMinute, pointMinute, remainder] = clock;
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
		const weekday = DAY_NAMES.indexOf(cadence.at(-1)!.replace("天", "日"));
		return { kind: "weekly", weekday, hour, minute, prompt };
	}
	return { kind: "daily", hour, minute, prompt };
}

function localTime(time: number, formatter: Intl.DateTimeFormat): number {
	const parts = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
	return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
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
	run: (prompt: string, signal: AbortSignal) => Promise<string>;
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
	try { new Intl.DateTimeFormat("en", { timeZone: job.timezone as string }); }
	catch { return false; }
	if (job.kind === "interval") return integerBetween(job.intervalMs, MINUTE, 366 * DAY);
	if (!integerBetween(job.hour, 0, 23) || !integerBetween(job.minute, 0, 59)) return false;
	return job.kind === "daily" || (job.kind === "weekly" && integerBetween(job.weekday, 0, 6));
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
	private readonly drafts = new Map<string, Draft>();
	private readonly controller = new AbortController();
	private jobs: Job[];
	private work?: Promise<void>;

	constructor(options: Options) {
		this.options = options;
		this.file = path.join(options.stateDir, "scheduled-workflows.json");
		const jobs = readConfigObject(this.file)?.jobs ?? [];
		if (!Array.isArray(jobs) || jobs.length > MAX_TASKS || !jobs.every(isJob)) throw new Error("scheduled-workflows.json 含无效的任务配置。");
		this.jobs = jobs;
	}

	private now(): number { return (this.options.now ?? Date.now)(); }

	private persist(jobs: Job[]): void {
		writeJsonAtomic(this.file, { jobs });
		this.jobs = jobs;
	}

	private allowed(owner: string): boolean {
		const { botId, isAllowed } = this.options;
		return isAllowed({ chatKey: `${botId}:u:${owner}`, fromUserid: owner, isGroup: false });
	}

	async handleText(message: Message, text: string): Promise<string | null> {
		const input = text.trim();
		const command = /^\/schedule(?:\s+(.*))?$/is.exec(input);
		const natural = CADENCE.test(input.replace(INTRO, ""));
		const explicit = /^定时(?:任务|推送|提醒)?/.test(input) || /^[\s\S]{0,30}(?:帮我|请|提醒我)[\s\S]{0,20}每(?:天|日|晚|周|隔|星期)/u.test(input);
		if (!command && !explicit && (!natural || (input.length <= MAX_TEXT && !parseScheduleRequest(input)))) return null;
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
		this.drafts.set(owner, { request, tested: false, expires: this.now() + DRAFT_TTL });
		return `${ICON.job} 定时任务草稿\n频率：${scheduleLabel(request, this.options.timezone)}\n任务：${request.prompt}\n\n发送 /schedule test 试跑，或重新描述以修改草稿。`;
	}

	private command(owner: string, args: string, draft: Draft | undefined): string {
		const { botId } = this.options;
		const mine = this.jobs.filter((job) => job.owner === owner && job.botId === botId);
		if (args === "list") return mine.length ? mine.map((job) => `- ${job.id} · ${scheduleLabel(job, job.timezone)} · ${job.prompt}`).join("\n") : `${ICON.info} 当前没有已启用的定时任务。`;
		if (args === "cancel") {
			this.drafts.delete(owner);
			return `${ICON.ok} 已取消定时任务草稿。`;
		}
		const remove = /^remove\s+([a-f\d]{8})$/.exec(args);
		if (remove) {
			const job = mine.find(({ id }) => id === remove[1]);
			if (!job) return `${ICON.info} 未找到该定时任务。`;
			this.persist(this.jobs.filter((other) => other !== job));
			return `${ICON.ok} 已移除任务 ${job.id}。`;
		}
		if (args === "test") return draft ? this.test(owner, draft) : `${ICON.info} 请先用自然语言描述一个定时任务。`;
		if (args === "enable") return this.enable(owner, draft);
		return `${ICON.info} 直接发送「每天7点查询深圳天气」创建草稿。命令：/schedule test · enable · list · cancel · remove <任务编号>`;
	}

	private test(owner: string, draft: Draft): string {
		if (this.work) return `${ICON.queue} 有工作流正在执行，请稍后试跑。`;
		draft.tested = false;
		this.track(async () => {
			const { signal } = this.controller;
			try {
				signal.throwIfAborted();
				const result = await this.options.run(draft.request.prompt, signal);
				if (this.drafts.get(owner) !== draft || signal.aborted || !this.allowed(owner)) return;
				await this.options.notify(owner, `${ICON.job} 定时任务试跑结果\n\n${result}\n\n确认结果后发送 /schedule enable 启用。`);
				if (this.drafts.get(owner) === draft) {
					draft.tested = true;
					draft.expires = this.now() + DRAFT_TTL;
				}
			} catch (error) {
				if (this.drafts.get(owner) !== draft || signal.aborted || !this.allowed(owner)) return;
				await this.options.notify(owner, `${ICON.warn} 试跑失败：${error instanceof Error ? error.message.slice(0, 200) : "任务执行出错"}。可修改草稿或重试。`);
			}
		});
		return `${ICON.job} 定时任务试跑中，完成后会推送结果。`;
	}

	private enable(owner: string, draft?: Draft): string {
		if (!draft?.tested) return `${ICON.info} 请先描述定时任务并发送 /schedule test 完成试跑。`;
		if (this.jobs.length >= MAX_TASKS) return `${ICON.warn} 已达到 ${MAX_TASKS} 个定时任务上限。`;
		const { timezone, botId } = this.options;
		const job: Job = { ...draft.request, id: randomUUID().slice(0, 8), owner, botId, timezone,
			nextAt: nextWorkflowRun(draft.request, this.now(), timezone) };
		this.persist([...this.jobs, job]);
		this.drafts.delete(owner);
		const next = new Intl.DateTimeFormat("zh-CN", { timeZone: timezone, dateStyle: "short", timeStyle: "short" }).format(job.nextAt);
		return `${ICON.ok} 已启用任务 ${job.id}。下次运行 ${next}（${timezone}），结果会发送到当前单聊。`;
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
				try { result = await this.options.run(job.prompt, signal); }
				catch (error) {
					if (signal.aborted) return;
					log.warn("[workflow] scheduled run failed", { id: job.id }, error);
					result = `${ICON.warn} 本次执行失败，请检查数据源或模型服务。`;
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
