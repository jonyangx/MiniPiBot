import fs from "node:fs";

export interface JobDef {
	name: string;
	intervalMs: number;
	prompt: string;
}

/** Load jobs from <stateDir>/jobs.json: { "jobs": [{ name, intervalMs, prompt }] }. */
export function loadJobs(jobsPath: string): JobDef[] {
	try {
		const raw = fs.readFileSync(jobsPath, "utf8");
		const parsed = JSON.parse(raw) as { jobs?: JobDef[] };
		return (parsed.jobs ?? []).filter(
			(j) =>
				typeof j.name === "string" &&
				typeof j.prompt === "string" &&
				typeof j.intervalMs === "number" &&
				j.intervalMs > 0,
		);
	} catch {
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
