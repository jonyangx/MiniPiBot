import { log } from "../infra/logger.ts";
import { ICON } from "../chat/ui.ts";

/**
 * BRD-054：运行时内存预算守卫（Memory Guard）。
 *
 * 水位判定挂既有 60s sweeper（tick()），三级动作阶梯：
 * - L1 告警（high）：log + diag 采集点（onTransition）+ 提醒卡推送（同一水位期同一档位一次，失败重试封顶）。
 * - L2 降载（进入 high/critical 时）：retireIdle() 回收全部空闲会话（JSONL 持久化，重开自动恢复；
 *   router.retireIfIdle 既有语义保证在途会话不受影响）。
 * - L3 限流（critical 且 shedCoding 显式开启）：codingShedReason() 返回可读拒绝文本，
 *   pi_code_agent 工具入口注入（createPiCodeAgentTool opts.guard）。
 *
 * 缺省行为：guardEnabled=false 时 serve 不构造本类、单例不注入——全链路与现状逐字节一致。
 * systemd MemoryHigh/MemoryMax 仍是最终防线，本守卫只在超水位前给进程留出自救窗口。
 */

const MIB = 1024 * 1024;
/** 进入 high 需连续超告警线的采样数（60s 档 = 3 分钟）。 */
export const HIGH_ENTER_TICKS = 3;
/** 回落需连续低于「告警线 − 滞回带」的采样数（60s 档 = 5 分钟）。 */
export const LOW_EXIT_TICKS = 5;
/** 滞回带（MiB）：防水位在线附近抖荡反复进出高压态。 */
export const HYSTERESIS_MIB = 16;
/** 同一水位期推送尝试封顶（含失败重试；ease 桥毒丸先例）。 */
export const NOTIFY_MAX_ATTEMPTS = 3;

export type MemoryPressure = "ok" | "high" | "critical";

/** 水位判定的度量源（BRD-056：执法量优先——cgroup current 与 systemd MemoryHigh/Max 同口径）。 */
export type MemoryMeasureSource = "cgroup-current" | "rss";

export interface MemoryGuardStatus {
	pressure: MemoryPressure;
	/** 真实 RSS（MiB）——诊断字段，判 cgroup 时与判定值同屏对照。 */
	rssMib: number;
	/** 水位判定输入（MiB）——度量源对齐后的执法量或 RSS。 */
	measureMib: number;
	/** 判定值来源。 */
	source: MemoryMeasureSource;
	warnMib: number;
	maxMib: number;
	/** 进入当前水位期的时刻（ok 时 undefined）。 */
	enteredAt?: number;
	/** 当前水位期内回收的空闲会话累计数。 */
	disposals: number;
	/** L3 限流是否生效（shedCoding && critical）。 */
	shedActive: boolean;
}

export interface MemoryGuardOptions {
	warnMib: number;
	maxMib: number;
	/** L3 开关（缺省 false——用户可见的行为改变走显式 opt-in）。 */
	shedCoding: boolean;
	now?: () => number;
	/** RSS 字节采样缝（测试注入；缺省 process.memoryUsage.rss()）。 */
	rss?: () => number;
	/** BRD-056：cgroup 执法量字节采样缝（serve 注入 cgroupCurrentSampler；undefined = 回退 RSS）。 */
	cgroupCurrentBytes?: () => number | undefined;
	/** 提醒卡推送缝（serve 注入 client.pushMarkdown；无目标/离线模式不注入 → 仅日志）。 */
	notify?: (text: string) => Promise<void>;
	/** L2 降载缝（serve 注入 router.retireAllIdle）。 */
	retireIdle?: () => number;
	/** 水位跃迁采集缝（serve 注入 recordDiagnostic——high/critical 进入与升级时调用）。 */
	onTransition?: (status: MemoryGuardStatus, measureMib: number) => void;
}

export class MemoryGuard {
	private pressure: MemoryPressure = "ok";
	private highStreak = 0;
	private lowStreak = 0;
	private enteredAt?: number;
	private disposals = 0;
	/** 当前水位期已成功推送过的档位（high→critical 升级各推一次）。 */
	private readonly notifiedLevels = new Set<Exclude<MemoryPressure, "ok">>();
	/** 每档位独立重试预算（同水位期）——high 档失败耗尽不得吞掉 critical 升级后的告警机会。 */
	private readonly notifyAttempts = new Map<Exclude<MemoryPressure, "ok">, number>();

	private readonly opts: MemoryGuardOptions;

	constructor(opts: MemoryGuardOptions) {
		if (!(opts.maxMib >= opts.warnMib + HYSTERESIS_MIB)) {
			throw new Error(`memory.maxMib（${opts.maxMib}）必须 ≥ memory.warnMib（${opts.warnMib}）+ ${HYSTERESIS_MIB}（滞回带）`);
		}
		this.opts = opts;
	}

	/** 当前 RSS（MiB，一位小数）。 */
	rssMib(): number {
		return (this.opts.rss?.() ?? process.memoryUsage.rss()) / MIB;
	}

	/**
	 * 水位判定采样（BRD-056 R1）：优先 cgroup 执法量（与 systemd MemoryHigh/MemoryMax 同口径），
	 * 读不到（非 cgroup 环境/单 tick 读取失败）回退 RSS——保护性护栏方向恒 fail-open。
	 */
	private sample(): { mib: number; source: MemoryMeasureSource } {
		const bytes = this.opts.cgroupCurrentBytes?.();
		if (bytes !== undefined && Number.isFinite(bytes) && bytes >= 0) {
			return { mib: bytes / MIB, source: "cgroup-current" };
		}
		return { mib: this.rssMib(), source: "rss" };
	}

	/** 度量源展示标签（状态行/提醒卡/L3 文本共用）。 */
	private static sourceLabel(source: MemoryMeasureSource): string {
		return source === "cgroup-current" ? "cgroup current" : "RSS";
	}

	status(): MemoryGuardStatus {
		const { mib, source } = this.sample();
		return {
			pressure: this.pressure,
			rssMib: this.rssMib(),
			measureMib: mib,
			source,
			warnMib: this.opts.warnMib,
			maxMib: this.opts.maxMib,
			enteredAt: this.enteredAt,
			disposals: this.disposals,
			shedActive: this.opts.shedCoding && this.pressure === "critical",
		};
	}

	/**
	 * L3 查询缝：critical 且 shedCoding 开 → 返回可读拒绝文本（pi_code_agent 直达工具结果，
	 * 不建任务记录不占工作区锁）；其余恒 undefined（调用方零改动）。
	 */
	codingShedReason(): string | undefined {
		if (!this.opts.shedCoding || this.pressure !== "critical") return undefined;
		const { mib, source } = this.sample();
		return `进程内存临界（${MemoryGuard.sourceLabel(source)} ${mib.toFixed(0)} MiB ≥ 上限 ${this.opts.maxMib} MiB），新编码委派已暂停直至回落——请稍后重试，或发送 /status 查看内存水位。`;
	}

	/** /status 内存水位行（守卫启用时由 serve 健康报告拼接；未启用返回 undefined）。 */
	statusLine(): string {
		const s = this.status();
		const label = MemoryGuard.sourceLabel(s.source);
		const measure = s.measureMib.toFixed(1);
		if (s.pressure === "ok") {
			return `内存水位 正常 · ${label} ${measure} MiB / RSS ${s.rssMib.toFixed(1)} MiB（告警 ${s.warnMib} / 上限 ${s.maxMib} MiB）`;
		}
		if (s.pressure === "high") {
			return `${ICON.warn} 内存高压 · ${label} ${measure} MiB ≥ ${s.warnMib}（RSS ${s.rssMib.toFixed(1)}）· 已回收 ${s.disposals} 个空闲会话`;
		}
		return `${ICON.error} 内存临界 · ${label} ${measure} MiB ≥ 上限 ${s.maxMib} MiB（RSS ${s.rssMib.toFixed(1)}）${s.shedActive ? " · 拒新编码委派中" : ""}`;
	}

	/** 60s sweeper 驱动；异常绝不外抛（守卫自身故障不影响主循环）。 */
	tick(): MemoryGuardStatus {
		try {
			const { mib: measureMib } = this.sample();
			const { warnMib, maxMib } = this.opts;
			if (this.pressure === "ok") {
				if (measureMib >= maxMib) {
					this.enter("critical", measureMib);
				} else if (measureMib >= warnMib) {
					this.highStreak += 1;
					this.lowStreak = 0;
					if (this.highStreak >= HIGH_ENTER_TICKS) this.enter("high", measureMib);
				} else {
					this.highStreak = 0;
				}
			} else {
				if (measureMib >= maxMib) {
					if (this.pressure !== "critical") this.enter("critical", measureMib); // high → critical 升级
				} else if (measureMib >= warnMib) {
					this.lowStreak = 0;
				} else if (measureMib >= warnMib - HYSTERESIS_MIB) {
					// 滞回带内（[warn−16, warn)）：既不升级也不积累回落——防在线附近抖荡反复进出高压态。
					this.lowStreak = 0;
				} else {
					this.lowStreak += 1;
					if (this.lowStreak >= LOW_EXIT_TICKS) this.exit(measureMib);
				}
				this.retryPendingNotify(measureMib);
			}
		} catch (err) {
			log.warn("[memory-guard] tick 异常（不外抛）:", (err as Error).message);
		}
		return this.status();
	}

	private enter(level: Exclude<MemoryPressure, "ok">, measureMib: number): void {
		const freshEpisode = this.pressure === "ok";
		this.pressure = level;
		if (freshEpisode) {
			this.enteredAt = this.opts.now?.() ?? Date.now();
			this.disposals = 0;
			this.notifiedLevels.clear();
			this.notifyAttempts.clear();
		}
		this.highStreak = 0;
		this.lowStreak = 0;
		// L2 降载：回收全部空闲会话（升级 critical 时再卸一轮——压力加重继续卸载）。
		try {
			this.disposals += this.opts.retireIdle?.() ?? 0;
		} catch (err) {
			log.warn("[memory-guard] 空闲会话回收失败:", (err as Error).message);
		}
		log.warn(`[memory-guard] 内存${level === "critical" ? "临界" : "高压"}`, { measureMib: Number(measureMib.toFixed(1)), warnMib: this.opts.warnMib, maxMib: this.opts.maxMib, disposals: this.disposals });
		try {
			this.opts.onTransition?.(this.status(), measureMib);
		} catch (err) {
			log.warn("[memory-guard] onTransition 采集失败:", (err as Error).message);
		}
		this.dispatchNotify(level, measureMib);
	}

	private exit(measureMib: number): void {
		this.pressure = "ok";
		this.highStreak = 0;
		this.lowStreak = 0;
		this.enteredAt = undefined;
		this.notifiedLevels.clear();
		this.notifyAttempts.clear();
		// 恢复不推卡（低噪声纪律）：/status 与日志可见即可。
		log.info("[memory-guard] 内存水位回落至正常", { measureMib: Number(measureMib.toFixed(1)) });
	}

	/** 同水位期未送达的档位继续尝试（tick 驱动的重试通道；封顶后静默放弃）。 */
	private retryPendingNotify(measureMib: number): void {
		const level = this.pressure;
		if (level === "ok" || this.notifiedLevels.has(level)) return;
		this.dispatchNotify(level, measureMib);
	}

	private dispatchNotify(level: Exclude<MemoryPressure, "ok">, measureMib: number): void {
		if (!this.opts.notify || this.notifiedLevels.has(level)) return;
		const attempts = this.notifyAttempts.get(level) ?? 0;
		if (attempts >= NOTIFY_MAX_ATTEMPTS) return;
		this.notifyAttempts.set(level, attempts + 1);
		// 乐观标记（确定性语义）：派发即标记，失败 catch 撤标记交下 tick 重试——
		// 成功不再重推不依赖 promise resolution 时序（60s sweeper 间隔远长于微任务，但语义不靠它）。
		this.notifiedLevels.add(level);
		const text = this.renderNotify(level);
		void this.opts.notify(text).catch((err: unknown) => {
			this.notifiedLevels.delete(level);
			log.warn(`[memory-guard] 高压提醒推送失败（同水位期至多尝试 ${NOTIFY_MAX_ATTEMPTS} 次）:`, (err as Error).message);
		});
	}

	private renderNotify(level: Exclude<MemoryPressure, "ok">): string {
		const { mib, source } = this.sample();
		const label = MemoryGuard.sourceLabel(source);
		const measure = mib.toFixed(1);
		if (level === "high") {
			return [
				`${ICON.warn} [memory] 进程内存高压 · ${label} ${measure} MiB（RSS ${this.rssMib().toFixed(1)} MiB，告警 ${this.opts.warnMib} / 上限 ${this.opts.maxMib} MiB）`,
				`已自动回收 ${this.disposals} 个空闲会话（会话记录已持久化，下条消息自动恢复）`,
				`自查：/status · doctor memory`,
			].join("\n");
		}
		return [
			`${ICON.error} [memory] 进程内存临界 · ${label} ${measure} MiB ≥ 上限 ${this.opts.maxMib} MiB（RSS ${this.rssMib().toFixed(1)} MiB）`,
			`已回收 ${this.disposals} 个空闲会话${this.opts.shedCoding ? "；新编码委派已暂停（memory.shedCoding）" : ""}`,
			`临近 systemd MemoryMax——请减载或检查内存泄漏；自查：/status · doctor memory`,
		].join("\n");
	}
}

/* ---------------- 进程内单例（setDiagnosticSink 同款缝——装配点注入，工具面零穿透） ---------------- */

let activeGuard: MemoryGuard | undefined;

/** serve 装配点注入；守卫关闭/关停时传 undefined 摘除。 */
export function setActiveMemoryGuard(guard: MemoryGuard | undefined): void {
	activeGuard = guard;
}

export function activeMemoryGuard(): MemoryGuard | undefined {
	return activeGuard;
}

/** L3 查询（assembly-privileged → createPiCodeAgentTool opts.guard；无守卫恒 undefined）。 */
export function codingShedReason(): string | undefined {
	return activeGuard?.codingShedReason();
}

/** /status 健康报告水位行（无守卫恒 undefined——输出与现状一致）。 */
export function memoryGuardStatusLine(): string | undefined {
	return activeGuard?.statusLine();
}
