import type { AppConfig } from "../config/config.ts";
import type { DoctorCheck, DoctorContext } from "./doctor-types.ts";
import { activeMemoryGuard } from "./memory-guard.ts";

/**
 * BRD-054：doctor memory 体检组。
 *
 * - 守卫关闭 → info 单行（合法稳态零打扰；明示 systemd 为唯一防线）。
 * - 守卫启用 → 水位配置展示 + 活跃进程当前压力态（serve 在跑时）。
 * - cgroup 对照（Linux systemd 部署才有意义，ctx.readText 注入缝）：
 *   cgroup v2 `memory.max` / v1 `memory/memory.limit_in_bytes`，`max`/超大哨兵值视为不限；
 *   限值可读且 maxMib ≥ cgroup 限值 → error（水位永远到不了——内核先杀）；余量 <10% → warn。
 *   非 cgroup 环境（macOS 开发机/无限值）跳过不误报。
 */
export function memoryDoctorChecks(config: AppConfig, ctx: Pick<DoctorContext, "readText">): DoctorCheck[] {
	if (!config.memory.guardEnabled) {
		return [{
			id: "memory-guard", label: "内存预算守卫", status: "info",
			detail: "未启用（memory.guardEnabled=false / MINIPIBOT_MEMORY_GUARD=0 关闭）——systemd MemoryHigh/MemoryMax 为唯一防线",
		}];
	}
	const checks: DoctorCheck[] = [];
	const { warnMib, maxMib, shedCoding } = config.memory;
	checks.push({
		id: "memory-guard", label: "内存预算守卫", status: "ok",
		detail: `已启用 · 告警 ${warnMib} / 上限 ${maxMib} MiB${shedCoding ? " · 临界拒新编码委派（shedCoding）" : " · 临界限流未开启（memory.shedCoding）"}`,
	});

	// 活跃 serve 进程的实时压力态（CLI 独立运行 doctor 时守卫单例缺席 → 跳过，不虚报）。
	const live = activeMemoryGuard();
	if (live) {
		const s = live.status();
		if (s.pressure === "critical") {
			checks.push({
				id: "memory-live", label: "当前内存压力", status: "error",
				detail: `临界：RSS ${s.rssMib.toFixed(0)} MiB ≥ 上限 ${s.maxMib} MiB（已回收 ${s.disposals} 个空闲会话${s.shedActive ? "，编码委派已限流" : ""}）`,
				suggestion: "检查内存泄漏（/tasks 看在途委派与 QuickJS worker）或降低并发/会话驻留；持续临界将被 systemd 杀进程",
			});
		} else if (s.pressure === "high") {
			checks.push({
				id: "memory-live", label: "当前内存压力", status: "warn",
				detail: `高压：RSS ${s.rssMib.toFixed(0)} MiB ≥ 告警线 ${s.warnMib} MiB（已回收 ${s.disposals} 个空闲会话）`,
			});
		} else {
			checks.push({ id: "memory-live", label: "当前内存压力", status: "ok", detail: `正常：RSS ${s.rssMib.toFixed(1)} MiB` });
		}
	}

	// cgroup MemoryMax 对照：null = 可读但不限（max/哨兵值）→ info 单行；
	// undefined = 非 cgroup 环境或路径均缺席 → 跳过不误报。
	const limitBytes = readCgroupMemoryMax(ctx.readText);
	if (limitBytes === null) {
		checks.push({ id: "memory-cgroup", label: "cgroup 内存限值对照", status: "info", detail: "cgroup 内存未设限（max）——进程内水位为唯一防线" });
		return checks;
	}
	if (limitBytes === undefined) return checks;
	const limitMib = limitBytes / 1024 / 1024;
	if (maxMib >= limitMib) {
		checks.push({
			id: "memory-cgroup", label: "cgroup 内存限值对照", status: "error",
			detail: `memory.maxMib（${maxMib}）≥ cgroup MemoryMax（${Math.round(limitMib)} MiB）——临界线永远到不了，内核会先杀进程`,
			suggestion: `下调 memory.maxMib 至 cgroup 限值以内（建议 ${Math.max(128, Math.round(limitMib) - 50)} MiB），或同步上调 systemd MemoryMax`,
		});
	} else if (maxMib > limitMib * 0.9) {
		checks.push({
			id: "memory-cgroup", label: "cgroup 内存限值对照", status: "warn",
			detail: `余量不足：上限 ${maxMib} MiB 距 cgroup MemoryMax（${Math.round(limitMib)} MiB）仅 ${Math.round(limitMib - maxMib)} MiB——自救窗口偏窄`,
			suggestion: "建议 memory.maxMib 预留 cgroup 限值 10% 以上余量",
		});
	} else {
		checks.push({ id: "memory-cgroup", label: "cgroup 内存限值对照", status: "ok", detail: `cgroup MemoryMax ${Math.round(limitMib)} MiB · 守卫上限 ${maxMib} MiB · 余量 ${Math.round(limitMib - maxMib)} MiB` });
	}
	return checks;
}

/**
 * cgroup 限值读取（对照 systemd MemoryMax）。
 *
 * 关键事实：systemd 单元的 MemoryMax 落在**单元自身节点**下
 * （v2：`/sys/fs/cgroup/system.slice/<unit>.service/memory.max`；v1：`/sys/fs/cgroup/memory/<path>/memory.limit_in_bytes`），
 * 根节点通常是 "max"——只读根节点会把 AC-5 要抓的配置漂移误报成「未设限」。
 * 先经 /proc/self/cgroup 解析本进程所属 scope 相对路径，失败回退根路径（fail-open）。
 *
 * 返回：数值 = 已设限字节数；null = 可读但不限（`max` / v1 哨兵值）；undefined = 读不到（非 cgroup 环境）。
 */
function readCgroupMemoryMax(readText: (p: string) => string): number | null | undefined {
	const scope = cgroupScopePaths(readText);
	const candidates: { path: string; v1: boolean }[] = [
		...scope.v2.map((r) => ({ path: `/sys/fs/cgroup${r}/memory.max`, v1: false })),
		{ path: "/sys/fs/cgroup/memory.max", v1: false },
		...scope.v1.map((r) => ({ path: `/sys/fs/cgroup/memory${r}/memory.limit_in_bytes`, v1: true })),
		{ path: "/sys/fs/cgroup/memory/memory.limit_in_bytes", v1: true },
	];
	for (const { path, v1 } of candidates) {
		try {
			const raw = readText(path).trim();
			if (!raw) continue;
			if (raw === "max") return null;
			const value = Number(raw);
			if (!Number.isFinite(value) || value <= 0) continue;
			// v1 未设限哨兵值（近上限的页对齐数）视为不限。
			if (v1 && value >= Number(1n << 62n)) return null;
			return value;
		} catch {
			/* 尝试下一候选 */
		}
	}
	return undefined;
}

/** /proc/self/cgroup → 本进程 cgroup 相对路径（v2 统一层级 + v1 memory 控制器；不可读/无匹配 → 空清单）。 */
function cgroupScopePaths(readText: (p: string) => string): { v2: string[]; v1: string[] } {
	const result: { v2: string[]; v1: string[] } = { v2: [], v1: [] };
	try {
		for (const line of readText("/proc/self/cgroup").split("\n")) {
			const m = line.match(/^\d+:([^:]*):(.+)$/);
			if (!m) continue;
			const rel = m[2]!.startsWith("/") ? m[2]! : `/${m[2]!}`;
			if (m[1] === "") result.v2.push(rel);
			else if (m[1]!.split(",").includes("memory")) result.v1.push(rel);
		}
	} catch {
		/* 容器外/不可读：回退根路径候选 */
	}
	return result;
}
