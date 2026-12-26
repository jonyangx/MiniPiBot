import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { writeJsonDurable } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";

const HOUR = 3_600_000;
const HOURS = 7 * 24;
const MIB = 1024 * 1024;

interface Sample {
	at: number;
	rss: number;
	peak: number;
	count: number;
}

function loadSamples(file: string): Sample[] {
	try {
		if (fs.statSync(file).size > 64 * 1024) return [];
		const rows = JSON.parse(fs.readFileSync(file, "utf8")) as Sample[];
		return rows.filter(row => row && [row.at, row.rss, row.peak, row.count].every(Number.isSafeInteger)
			&& row.rss > 0 && row.peak >= row.rss && row.count > 0).slice(-HOURS);
	} catch {
		return [];
	}
}

/** 每分钟随现有 sweeper 采样，跨小时写一次。历史只保留聚合值。 */
export class HealthMonitor {
	private readonly file: string;
	private readonly samples: Sample[];
	private previous = performance.eventLoopUtilization();
	private utilization?: number;
	private lastTick = performance.now();
	private delay = 0;
	private free?: number;
	private persisted = true;
	private lowDisk = false;

	private readonly options: { stateDir: string; now?: () => number; rss?: () => number };

	constructor(options: { stateDir: string; now?: () => number; rss?: () => number }) {
		this.options = options;
		this.file = path.join(options.stateDir, "health.json");
		this.samples = loadSamples(this.file);
		this.sample();
	}

	sample(): void {
		const now = this.options.now?.() ?? Date.now();
		const tick = performance.now();
		const elapsed = tick - this.lastTick;
		if (elapsed >= 1000) {
			const current = performance.eventLoopUtilization();
			this.utilization = performance.eventLoopUtilization(current, this.previous).utilization;
			this.previous = current;
			this.delay = Math.max(0, elapsed - 60_000);
		}
		this.lastTick = tick;
		const rss = this.options.rss?.() ?? process.memoryUsage.rss();
		const hour = Math.floor(now / HOUR);
		const latest = this.samples.at(-1);
		if (latest && Math.floor(latest.at / HOUR) === hour && latest.at <= now) {
			latest.at = now;
			latest.rss = rss;
			latest.peak = Math.max(latest.peak, rss);
			latest.count++;
		} else {
			if (latest) this.flush();
			this.samples.push({ at: now, rss, peak: rss, count: 1 });
			while (this.samples.length > HOURS) this.samples.shift();
		}
		try {
			const disk = fs.statfsSync(this.options.stateDir);
			this.free = disk.bavail * disk.bsize;
			if (!this.lowDisk && this.free < 200 * MIB) {
				log.warn("[health] 剩余磁盘空间低于 200 MiB", { freeBytes: this.free });
			}
			this.lowDisk = this.free < 200 * MIB;
		} catch {
			this.free = undefined;
		}
	}

	flush(): void {
		this.persisted = writeJsonDurable(this.file, this.samples).kind === "committed";
		if (!this.persisted) log.warn("[health] 历史采样写入失败");
	}

	render(channel: string, sessions: number, tasks: number): string {
		const now = this.options.now?.() ?? Date.now();
		const latest = this.samples.at(-1)!;
		const day = this.samples.filter(row => row.at > now - 24 * HOUR && row.at <= now);
		const oldest = this.samples.find(row => row.at > now - HOURS * HOUR && row.at <= now);
		const memory = process.memoryUsage();
		const rss = this.options.rss?.() ?? memory.rss;
		const mib = (value: number) => (value / MIB).toFixed(1);
		const peak = Math.max(rss, ...day.map(row => row.peak));
		const span = oldest ? (latest.at - oldest.at) / HOUR : 0;
		const delta = oldest && span >= 1 ? `${span.toFixed(1)} 小时内 RSS 变化 ${mib(rss - oldest.rss)} MiB` : "趋势待采样";
		return [
			`MiniPiBot 健康报告 · 运行 ${(process.uptime() / 3600).toFixed(1)} 小时`,
			`RSS ${mib(rss)} MiB · Heap ${mib(memory.heapUsed)} MiB`,
			`近 24 小时采样峰值 ${mib(peak)} MiB · ${day.reduce((n, row) => n + row.count, 0)} 次采样`,
			delta,
			this.utilization === undefined ? "事件循环待采样" : `事件循环利用率 ${(100 * this.utilization).toFixed(1)}% · 上次巡检延迟 ${Math.round(this.delay)} ms`,
			`磁盘剩余 ${this.free === undefined ? "未知" : mib(this.free) + " MiB"}${this.lowDisk ? " · 空间偏低" : ""}`,
			`${channel} · 活跃会话 ${sessions} · 在途编码 ${tasks}`,
			`数据截至 ${new Date(latest.at).toLocaleString()}${this.persisted ? "" : " · 历史写入失败"}`,
		].join("\n");
	}
}
