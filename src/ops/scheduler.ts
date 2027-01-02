import fs from "node:fs";
import { log } from "../infra/logger.ts";
import { parseLegacyYamlObject } from "../config/config-files.ts";

export interface JobDef {
	name: string;
	intervalMs: number;
	prompt: string;
}

/** 预演和调度共用文件优先级与过滤规则，预演另行核对被过滤的条目。 */
export function readJobDefinitions(jobsPath: string) {
	let p = jobsPath;
	if (!fs.existsSync(p) && p.endsWith(".json")) {
		const legacy = p.replace(/\.json$/, ".yaml");
		if (fs.existsSync(legacy)) p = legacy;
	}
	const raw = fs.readFileSync(p, "utf8");
	const parsed = (p.endsWith(".yaml") ? parseLegacyYamlObject(raw) : JSON.parse(raw)) as { jobs?: JobDef[] };
	const entries = parsed.jobs ?? [];
	const jobs = entries.filter((j) => typeof j.name === "string" && typeof j.prompt === "string"
		&& typeof j.intervalMs === "number" && j.intervalMs > 0);
	return { path: p, parsed, jobs, ignored: entries.length - jobs.length };
}

/** Load jobs from <stateDir>/jobs.json; falls back to legacy jobs.yaml. */
export function loadJobs(jobsPath: string): JobDef[] {
	try {
		return readJobDefinitions(jobsPath).jobs;
	} catch (err) {
		// F16（BRD-047）：读取/解析失败不再静默空吞——此前一个 JSON 语法错误即静默禁用
		// 全部定时任务且零日志，运营者只看到「任务再不触发」。fail-open 语义保持（仍返回
		// 空表保可用），但失效必须 warn 可见；ENOENT（尚未配置任何任务）是常态，静默零噪音。
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
		log.warn("[scheduler] jobs 配置读取失败，全部定时任务未加载（fail-open 空表）：", err);
		return [];
	}
}

/** 单任务运行摘要（BRD-049 R1：/tasks 定时任务域——下次触发 + 最近一次结果）。 */
export interface CronJobStatus {
	name: string;
	intervalMs: number;
	/** 最近一次触发时刻（未运行过 = undefined）。 */
	lastRunAt?: number;
	/** 最近一次结果（成功/失败；只存脱敏标记 + 时间戳，不存输出内容——同 029 纪律）。 */
	lastOk?: boolean;
	/** 正在执行（overlap guard busy）。 */
	inFlight: boolean;
}

/**
 * Interval scheduler with per-job overlap guard (a still-running job is not
 * re-entered) and isolated error handling.
 */
export class Scheduler {
	private timers = new Map<string, NodeJS.Timeout>();
	private readonly busy = new Set<string>();
	private readonly runJob: (job: JobDef) => Promise<void>;
	private readonly onError?: (job: JobDef, err: unknown) => void;
	/** BRD-049 R1：最近一次触发/结果（内存态有界：单行每任务，只存脱敏标记 + 时间戳）。 */
	private readonly lastRunAt = new Map<string, number>();
	private readonly lastOk = new Map<string, boolean>();
	/** start() 时快照的任务集（status() 以调度态为权威，不重读磁盘）。 */
	private scheduled: JobDef[] = [];

	constructor(
		runJob: (job: JobDef) => Promise<void>,
		onError?: (job: JobDef, err: unknown) => void,
	) {
		this.runJob = runJob;
		this.onError = onError;
	}

	start(jobs: JobDef[]): void {
		this.scheduled = jobs;
		for (const job of jobs) {
			// F18（BRD-048）：同名 job 重复 start（jobs.json 重名或 start() 二次调用）时
			// Map.set 只覆盖引用不清旧 interval——泄漏的旧 timer 持续空拍触发且 stop()
			// 清不到（已不在表内）；set 前先清同名旧 timer。按名清而非整表 stop()：
			// 子集重启不得误伤不在新列表里的既有任务。
			const existing = this.timers.get(job.name);
			if (existing) clearInterval(existing);
			this.timers.set(job.name, setInterval(() => void this.tick(job), job.intervalMs));
		}
	}

	stop(): void {
		for (const t of this.timers.values()) clearInterval(t);
		this.timers.clear();
	}

	/** BRD-049 R1：/tasks 定时任务域数据源（现读调度态内存；只读零副作用）。 */
	status(): CronJobStatus[] {
		return this.scheduled.map((j) => ({
			name: j.name,
			intervalMs: j.intervalMs,
			lastRunAt: this.lastRunAt.get(j.name),
			lastOk: this.lastOk.get(j.name),
			inFlight: this.busy.has(j.name),
		}));
	}

	private async tick(job: JobDef): Promise<void> {
		if (this.busy.has(job.name)) return;
		this.busy.add(job.name);
		this.lastRunAt.set(job.name, Date.now());
		try {
			await this.runJob(job);
			this.lastOk.set(job.name, true);
		} catch (err) {
			this.onError?.(job, err);
			this.lastOk.set(job.name, false);
		} finally {
			this.busy.delete(job.name);
		}
	}
}
