import { readFileSync } from "node:fs";

/**
 * cgroup 读取单源（BRD-054 doctor 限值对照 + BRD-056 守卫执法量采样共用）。
 *
 * 关键事实：systemd 单元的限值/现值落在**单元自身节点**下
 * （v2：`/sys/fs/cgroup/system.slice/<unit>.service/…`；v1：`/sys/fs/cgroup/memory/<path>/…`），
 * 根节点通常不含单元配置——只读根节点会把配置漂移误报成「未设限」。
 * 先经 /proc/self/cgroup 解析本进程所属 scope 相对路径，失败回退根路径（fail-open）。
 */

/** 运行期读取器（readText 契约：返回内容，缺失抛错——候选循环逐个 try）。 */
export function runtimeReadText(p: string): string {
	return readFileSync(p, "utf8");
}

/** /proc/self/cgroup → 本进程 cgroup 相对路径（v2 统一层级 + v1 memory 控制器；不可读/无匹配 → 空清单）。 */
export function cgroupScopePaths(readText: (p: string) => string): { v2: string[]; v1: string[] } {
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

/** cgroup 节点候选序（v2 scope → v2 根 → v1 scope → v1 根；读取失败的候选逐个跳过）。 */
function candidatePaths(readText: (p: string) => string, fileName: { v2: string; v1: string }): { path: string; v1: boolean }[] {
	const scope = cgroupScopePaths(readText);
	return [
		...scope.v2.map((r) => ({ path: `/sys/fs/cgroup${r}/${fileName.v2}`, v1: false })),
		{ path: `/sys/fs/cgroup/${fileName.v2}`, v1: false },
		...scope.v1.map((r) => ({ path: `/sys/fs/cgroup/memory${r}/${fileName.v1}`, v1: true })),
		{ path: `/sys/fs/cgroup/memory/${fileName.v1}`, v1: true },
	];
}

/**
 * cgroup 限值读取（对照 systemd MemoryMax）。
 *
 * 返回：数值 = 已设限字节数；null = 可读但不限（`max` / v1 哨兵值）；undefined = 读不到（非 cgroup 环境）。
 */
export function readCgroupMemoryMax(readText: (p: string) => string): number | null | undefined {
	for (const { path, v1 } of candidatePaths(readText, { v2: "memory.max", v1: "memory.limit_in_bytes" })) {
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

/**
 * cgroup 执法量现值读取（BRD-056 R1：与 systemd MemoryHigh/MemoryMax 同口径——RSS + page cache + kernel memory）。
 *
 * 返回：数值 = 字节数；undefined = 读不到（非 cgroup 环境/读取失败——调用方回退 RSS）。
 * 现值恒为数字（无 `max` 哨兵形态）。
 */
export function readCgroupMemoryCurrent(readText: (p: string) => string): number | undefined {
	for (const { path, v1 } of candidatePaths(readText, { v2: "memory.current", v1: "memory.usage_in_bytes" })) {
		try {
			const value = Number(readText(path).trim());
			if (!Number.isFinite(value) || value < 0) continue;
			// v1 未设限哨兵值同样出现在 usage_in_bytes——哨兵不是真实执法量，按读不到处理（回退 RSS）。
			if (v1 && value >= Number(1n << 62n)) continue;
			return value;
		} catch {
			/* 尝试下一候选 */
		}
	}
	return undefined;
}

/**
 * 运行期执法量采样器（守卫注入缝）：scope 解析进程内缓存（/proc/self/cgroup 进程生命周期内不变；
 * cgroupScopePaths 内部容错，失败即空清单 → 候选只剩根路径），现值每 tick 现读（60s 档文件读取
 * 开销可忽略）；读取失败 → undefined（调用方回退 RSS）。
 */
export function cgroupCurrentSampler(): () => number | undefined {
	let scope: { v2: string[]; v1: string[] } | undefined;
	return () => {
		if (!scope) scope = cgroupScopePaths(runtimeReadText);
		return readCgroupMemoryCurrent(runtimeReadText);
	};
}
