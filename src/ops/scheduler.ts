import fs from "node:fs";
import { log } from "../infra/logger.ts";
import { parseLegacyYamlObject } from "../config/config-files.ts";

export interface JobDef {
	name: string;
	intervalMs: number;
	prompt: string;
}

/** Load jobs from <stateDir>/jobs.json; falls back to legacy jobs.yaml. */
export function loadJobs(jobsPath: string): JobDef[] {
	try {
		let p = jobsPath;
		if (!fs.existsSync(p) && p.endsWith(".json")) {
			const legacy = p.replace(/\.json$/, ".yaml");
			if (fs.existsSync(legacy)) p = legacy;
		}
		const raw = fs.readFileSync(p, "utf8");
		// 迁移期兼容：旧 jobs.yaml 仅在 jobs.json 缺失时读取；解析复用极简 YAML 规则（见 src/config-files.ts）。
		const parsed = (p.endsWith(".yaml") ? parseLegacyYamlObject(raw) : JSON.parse(raw)) as { jobs?: JobDef[] };
		return (parsed.jobs ?? []).filter(
			(j) =>
				typeof j.name === "string" &&
				typeof j.prompt === "string" &&
				typeof j.intervalMs === "number" &&
				j.intervalMs > 0,
		);
	} catch (err) {
		// F16（BRD-047）：读取/解析失败不再静默空吞——此前一个 JSON 语法错误即静默禁用
		// 全部定时任务且零日志，运营者只看到「任务再不触发」。fail-open 语义保持（仍返回
		// 空表保可用），但失效必须 warn 可见；ENOENT（尚未配置任何任务）是常态，静默零噪音。
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
		log.warn("[scheduler] jobs 配置读取失败，全部定时任务未加载（fail-open 空表）：", err);
		return [];
	}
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

	constructor(
		runJob: (job: JobDef) => Promise<void>,
		onError?: (job: JobDef, err: unknown) => void,
	) {
		this.runJob = runJob;
		this.onError = onError;
	}

	start(jobs: JobDef[]): void {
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

	private async tick(job: JobDef): Promise<void> {
		if (this.busy.has(job.name)) return;
		this.busy.add(job.name);
		try {
			await this.runJob(job);
		} catch (err) {
			this.onError?.(job, err);
		} finally {
			this.busy.delete(job.name);
		}
	}
}
