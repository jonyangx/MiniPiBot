/**
 * BRD-043 R1：orca-ide CLI 二进制多路径探测回退（单点，桥/orca_exec/doctor/status 共用）。
 *
 * 现状痛点（X1：断链 30 分钟）：宿主 CLI 解析单一路径——config.orca.bin（缺省 PATH 名
 * orca-ide）经 spawnSpec 一步解析；bin 指向的路径死链（ENOENT）或不可执行即全断。
 * skill 侧脚本（orca-tasks）反而已实现三路解析回退（env → PATH 双名 → 常见安装位置），
 * 宿主没有。本模块补齐同款能力：
 *
 * 候选序列（与 skills/orca/scripts/orca-tasks 的 resolve_bin 同口径对齐）：
 * 1. 显式 orca.bin（绝对路径或 PATH 名——含 env ORCA_BIN / ORCA_IDE_BIN 检查，与 skill 对齐）；
 * 2. PATH 双名 orca / orca-ide（CLI 已改名 orca，旧名仍受支持）；
 * 3. 常见安装位置（与 orca-tasks FALLBACK_BINS 同清单）。
 *
 * 候选死链（ENOENT/EACCES）逐个跳过，全部失败返回 undefined 并保留探测详情（供
 * /orca status 与 doctor 给精确修复指引）。解析结果**进程内短缓存**（成功候选缓存
 * 名；失败不缓存——修复后无需重启即可恢复），避免每次调用重复探测。
 *
 * 只读探测（accessSync X_OK + 存在性），绝不执行候选二进制；doctor 的 --version
 * 自检是显式调用方行为，不在解析层。
 */
import fs from "node:fs";
import path from "node:path";
import { platformId } from "../infra/platform.ts";

/** 探测结果：命中候选（供 spawn 的 bin 形态）或失败详情（供修复指引）。 */
export interface OrcaBinResolution {
	/** 命中候选（原样传 spawnSpec/resolveExecutable——PATH 名或绝对路径均可）。 */
	bin?: string;
	/** 全部候选探测清单（候选 → 失败原因；成功项 excluded，供诊断展示）。 */
	probed: Array<{ candidate: string; error?: string }>;
	/** 使用的探测通道（env 显式 / PATH / 安装位置）。 */
	source?: "env-config" | "env-bin" | "path" | "fallback" | "cache";
}

/** 常见安装位置（与 skills/orca/scripts/orca-tasks FALLBACK_BINS 同清单对齐）。 */
export const ORCA_FALLBACK_BINS = [
	"/usr/local/bin/orca",
	"/usr/local/bin/orca-ide",
	"/Applications/Orca.app/Contents/Resources/bin/orca",
] as const;

/** 进程内成功解析缓存（多调用零重复探测；失败不缓存——修复后自动恢复）。 */
let cached: string | undefined;

/** 测试隔离：清空缓存。 */
export function resetOrcaBinCache(): void {
	cached = undefined;
}

function probeExecutable(candidate: string): { ok: true } | { ok: false; error: string } {
	try {
		// 死链 symlink：existsSync 跟随链接（ENOENT → 不存在）；lstat 识别断链本体。
		const stat = fs.lstatSync(candidate);
		if (stat.isSymbolicLink()) {
			try { fs.statSync(candidate); }
			catch (err) { return { ok: false, error: `死链（目标不存在：${(err as Error).message.split(" ")[0] ?? "ENOENT"}）` }; }
		}
		fs.accessSync(candidate, fs.constants.X_OK);
		return { ok: true };
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		return { ok: false, error: e.code === "ENOENT" ? "不存在" : e.code === "EACCES" ? "无执行权限" : (e.message ?? "不可用").slice(0, 60) };
	}
}

/** PATH 扫描（裸名候选；无目录成分才扫 PATH）。 */
function probePathNames(nm: string, pathEnvRaw: string | undefined): Array<{ candidate: string; error?: string }> {
	if (nm.includes("/") || nm.includes("\\")) {
		const r = probeExecutable(nm);
		return r.ok ? [{ candidate: nm }] : [{ candidate: nm, error: r.error }];
	}
	const pathEnv = pathEnvRaw ?? process.env.PATH ?? "";
	const dirs = pathEnv.split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
	const probed: Array<{ candidate: string; error?: string }> = [];
	for (const dir of dirs) {
		for (const name of [nm, ...aliasesFor(nm)]) {
			const candidate = path.join(dir, name);
			if (probed.some((p) => p.candidate === candidate)) continue;
			const r = probeExecutable(candidate);
			if (r.ok) return [{ candidate }]; // 首个命中即用
			probed.push({ candidate, error: r.error });
		}
	}
	return probed;
}

/** 双名别名（orca ↔ orca-ide；两个名字都试，PATH 名场景）。 */
function aliasesFor(nm: string): string[] {
	if (nm === "orca") return ["orca-ide"];
	if (nm === "orca-ide") return ["orca"];
	return [];
}

/**
 * 解析 orca CLI 候选序列（fail-open：全部失败返回 bin=undefined + 探测清单）。
 * deps 注入缝（测试用）：env / fallbackBins（缺省 ORCA_FALLBACK_BINS——真实系统路径，
 * 测试注入临时目录保证确定性）。
 */
export function resolveOrcaBin(opts: {
	/** config.orca.bin（缺省 orca-ide）。 */
	bin?: string;
	/** env 注入缝（缺省 process.env）。 */
	env?: Record<string, string | undefined>;
	/** 跳过进程缓存（测试用）。 */
	noCache?: boolean;
	/** 常见安装位置注入缝（测试用；缺省 ORCA_FALLBACK_BINS）。 */
	fallbackBins?: readonly string[];
}): OrcaBinResolution {
	if (!opts.noCache && cached) {
		if (probeExecutable(cached).ok) return { bin: cached, probed: [], source: "cache" };
		cached = undefined; // 运行期二进制被删除/换链：自动失效重探测
	}
	const env = opts.env ?? process.env;
	const bin = opts.bin ?? "orca-ide";
	const probed: Array<{ candidate: string; error?: string }> = [];
	const tryCandidate = (candidate: string, source: OrcaBinResolution["source"]): string | undefined => {
		const r = probeExecutable(candidate);
		if (r.ok) {
			if (!opts.noCache) cached = candidate;
			return candidate;
		}
		probed.push({ candidate, error: r.error });
		return undefined;
	};
	// ① env 显式（ORCA_BIN / ORCA_IDE_BIN——与 skill 侧 orca-tasks resolve_bin 同口径优先）。
	for (const name of ["ORCA_BIN", "ORCA_IDE_BIN"]) {
		const v = env[name];
		if (v && v.trim()) {
			const hit = tryCandidate(v.trim(), "env-bin");
			if (hit) return { bin: hit, probed, source: "env-bin" };
		}
	}
	// ② config orca.bin（绝对路径或 PATH 名；PATH 名场景双名回退）。
	if (bin.includes("/") || bin.includes("\\") || platformId() === "win32") {
		const hit = tryCandidate(bin, "env-config");
		if (hit) return { bin: hit, probed, source: "env-config" };
	} else {
		const candidates = probePathNames(bin, env.PATH);
		if (candidates.length === 1 && !candidates[0]!.error) {
			if (!opts.noCache) cached = candidates[0]!.candidate;
			return { bin: candidates[0]!.candidate, probed, source: "path" };
		}
		probed.push(...candidates.filter((c) => c.error));
	}
	// ③ 常见安装位置。
	for (const fallback of opts.fallbackBins ?? ORCA_FALLBACK_BINS) {
		const hit = tryCandidate(fallback, "fallback");
		if (hit) return { bin: hit, probed, source: "fallback" };
	}
	return { probed };
}

/** 失败详情的修复指引文案（/orca status 与 doctor 共用；对照 sandbox-setup.md 配置清单）。 */
export function orcaBinRepairHint(probed: Array<{ candidate: string; error?: string }>): string[] {
	const lines = [`修复指引（对照 skills/orca/references/sandbox-setup.md 配置清单）：`];
	const shown = probed.slice(0, 6);
	for (const p of shown) lines.push(`  - ${p.candidate}：${p.error ?? "未探测"}`);
	if (probed.length > shown.length) lines.push(`  …（共 ${probed.length} 个候选）`);
	lines.push(`  常见修复：sudo ln -sf <真实 orca 二进制路径> /usr/local/bin/orca（或 orca-ide）；或设置 env MINIPIBOT_ORCA_BIN=<路径> 后重启服务。`);
	return lines;
}
