/**
 * BRD-052：ease-cli 二进制多路径探测回退（单点，桥/doctor/受管工具共用）。
 *
 * 与 orca-cli-resolve（BRD-043 R1）同款能力、同款语义——ease-cli 未抽象出通用
 * resolve 层前按仓先例各持一份（候选清单不同，强行泛化属过早抽象）：
 *
 * 候选序列（与 skills/ease-cli/scripts/cli.py 的 resolve_binary 同口径对齐）：
 * 1. env 显式（MINIPIBOT_EASE_BIN / EASE_CLI_BIN——skill 侧 cli.py 认 EASE_CLI_BIN）；
 * 2. config.ease.bin（PATH 名或绝对路径；缺省 ease-cli）；
 * 3. 常见安装位置（与 cli.py DEFAULT_FALLBACKS 同清单）。
 *
 * 候选死链（ENOENT/EACCES）逐个跳过，全部失败返回 undefined 并保留探测详情；
 * 解析结果进程内短缓存（失败不缓存——修复后无需重启即恢复）。
 * 只读探测（accessSync X_OK），绝不执行候选二进制。
 */
import fs from "node:fs";
import path from "node:path";

export interface EaseBinResolution {
	bin?: string;
	probed: Array<{ candidate: string; error?: string }>;
	source?: "env-bin" | "config" | "fallback" | "cache";
}

/** 常见安装位置（与 skills/ease-cli/scripts/cli.py DEFAULT_FALLBACKS 同清单对齐）。 */
export const EASE_FALLBACK_BINS = [
	"/usr/local/bin/ease-cli",
	"/opt/ease-lynes/resources/ease-cli/ease-linux-arm64",
] as const;

let cached: string | undefined;

/** 测试隔离：清空缓存。 */
export function resetEaseBinCache(): void {
	cached = undefined;
}

function probeExecutable(candidate: string): { ok: true } | { ok: false; error: string } {
	try {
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
function probePathNames(nm: string): Array<{ candidate: string; error?: string }> {
	const pathEnv = process.env.PATH ?? "";
	const dirs = pathEnv.split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
	const probed: Array<{ candidate: string; error?: string }> = [];
	for (const dir of dirs) {
		const candidate = path.join(dir, nm);
		if (probed.some((p) => p.candidate === candidate)) continue;
		const r = probeExecutable(candidate);
		if (r.ok) return [{ candidate }];
		probed.push({ candidate, error: r.error });
	}
	return probed;
}

export function resolveEaseBin(opts: {
	/** config.ease.bin（缺省 ease-cli）。 */
	bin?: string;
	/** env 注入缝（缺省 process.env）。 */
	env?: Record<string, string | undefined>;
	/** 跳过进程缓存（测试用）。 */
	noCache?: boolean;
	/** 常见安装位置注入缝（测试用）。 */
	fallbackBins?: readonly string[];
}): EaseBinResolution {
	if (!opts.noCache && cached) return { bin: cached, probed: [], source: "cache" };
	const env = opts.env ?? process.env;
	const bin = opts.bin ?? "ease-cli";
	const probed: Array<{ candidate: string; error?: string }> = [];
	const tryCandidate = (candidate: string, source: EaseBinResolution["source"]): string | undefined => {
		const r = probeExecutable(candidate);
		if (r.ok) {
			if (!opts.noCache) cached = candidate;
			return candidate;
		}
		probed.push({ candidate, error: r.error });
		return undefined;
	};
	// ① env 显式（MINIPIBOT_EASE_BIN / EASE_CLI_BIN——后者与 skill 侧 cli.py 同名优先级）。
	for (const name of ["MINIPIBOT_EASE_BIN", "EASE_CLI_BIN"]) {
		const v = env[name];
		if (v && v.trim()) {
			const hit = tryCandidate(v.trim(), "env-bin");
			if (hit) return { bin: hit, probed, source: "env-bin" };
		}
	}
	// ② config ease.bin（绝对路径直探；PATH 名扫 PATH）。
	if (bin.includes("/") || bin.includes("\\")) {
		const hit = tryCandidate(bin, "config");
		if (hit) return { bin: hit, probed, source: "config" };
	} else {
		const candidates = probePathNames(bin);
		if (candidates.length === 1 && !candidates[0]!.error) {
			if (!opts.noCache) cached = candidates[0]!.candidate;
			return { bin: candidates[0]!.candidate, probed, source: "config" };
		}
		probed.push(...candidates.filter((c) => c.error));
	}
	// ③ 常见安装位置。
	for (const fallback of opts.fallbackBins ?? EASE_FALLBACK_BINS) {
		const hit = tryCandidate(fallback, "fallback");
		if (hit) return { bin: hit, probed, source: "fallback" };
	}
	return { probed };
}

/** 失败详情的修复指引文案（桥状态卡与 doctor 共用）。 */
export function easeBinRepairHint(probed: Array<{ candidate: string; error?: string }>): string[] {
	const lines = [`修复指引：`];
	const shown = probed.slice(0, 6);
	for (const p of shown) lines.push(`  - ${p.candidate}：${p.error ?? "未探测"}`);
	if (probed.length > shown.length) lines.push(`  …（共 ${probed.length} 个候选）`);
	lines.push(`  常见修复：sudo ln -sf <真实 ease-cli 二进制路径> /usr/local/bin/ease-cli；或设置 env MINIPIBOT_EASE_BIN=<路径> 后重启服务。`);
	return lines;
}
