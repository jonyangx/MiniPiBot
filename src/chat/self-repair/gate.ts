import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../../config/config.ts";
import { platformId } from "../../infra/platform.ts";
import { redactText } from "../../infra/diagnostics.ts";
import type { ResolvedProject } from "../../ops/self-repair-store.ts";
import { SELF_PROTECTED_DEFAULTS } from "../../ops/self-repair-store.ts";
import { diffNameStatus, fileDiff, hostExec, NPM_TIMEOUT_MS } from "../../ops/self-repair-git.ts";
import type { HostRun } from "../../ops/self-repair-git.ts";
import { splitCommand } from "../../ops/self-repair-install.ts";

/**
 * BRD-012 R4：安装前验证门禁（宿主确定性执行，不经模型转译）+ R3 安全红线扫描。
 * - self：npm run build → npm test -- --test-concurrency=1（单并发防 Pi 4 内存触顶 OOM；
 *   二进制模式的 build-bin 试编挪到安装阶段单次执行，
 *   避免 Pi 2GB 双次编译——有意偏离 BRD R4.1 原文，资源纪律优先）；
 * - 外部项目：buildCmd? → testCmd?（缺 testCmd → noAutoTests，卡片强制人工确认）；
 * - 失败摘录脱敏限长，回喂修复子会话（≤2 轮自修迭代）。
 */

export interface GateDeps {
	config: AppConfig;
	run?: HostRun;
}

export interface GateStep {
	cmd: string;
	ok: boolean;
	durationMs: number;
}

export interface GateReport {
	passed: boolean;
	steps: GateStep[];
	/** 失败摘录（脱敏 + 限长），供修复子会话迭代。 */
	failureExcerpt?: string;
	/** 外部项目缺 testCmd：门禁以人工确认为准。 */
	noAutoTests?: boolean;
}

const EXCERPT_CHARS = 4000;

export async function runGateChecks(deps: GateDeps, opts: { project: ResolvedProject; cwd: string }): Promise<GateReport> {
	const run = deps.run ?? hostExec;
	const steps: GateStep[] = [];
	const project = opts.project;
	const buildCmd = project.isSelf ? "npm run build" : project.buildCmd;
	const testCmd = project.isSelf ? "npm test -- --test-concurrency=1" : project.testCmd;

	for (const cmd of [buildCmd, testCmd].filter((c): c is string => !!c)) {
		const started = Date.now();
		let ok = true;
		let output = "";
		try {
			const argv = splitCommand(cmd);
			if (!argv.length) throw new Error(`命令为空：${cmd}`);
			const head = argv[0];
			// 不变量：上方 !argv.length 已抛 ⇒ 首元素必在；缺失为不可达防御分支，走同款错误。
			if (head === undefined) throw new Error(`命令为空：${cmd}`);
			const result = await run(head, argv.slice(1), NPM_TIMEOUT_MS, opts.cwd);
			output = `${result.stdout}\n${result.stderr}`;
		} catch (err) {
			ok = false;
			const e = err as Error & { stdout?: string; stderr?: string };
			output = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message}`;
		}
		steps.push({ cmd, ok, durationMs: Date.now() - started });
		if (!ok) {
			return {
				passed: false,
				steps,
				failureExcerpt: redactText(output.slice(-EXCERPT_CHARS), deps.config.sensitivePatterns),
			};
		}
	}
	return { passed: true, steps, noAutoTests: !project.isSelf && !testCmd ? true : undefined };
}

/* ---------------- BRD-035 R8：失败前证据探针（tdd：先证明它失败过） ---------------- */

export interface FailingBeforeProbe {
	/** 探针命令。 */
	cmd: string;
	/** 基线（未含修复）是否复现失败。 */
	reproduced: boolean;
	/** 失败摘录（脱敏、≤10 行）；复现时给出。 */
	excerpt?: string;
}

const PROBE_EXCERPT_LINES = 10;
const PROBE_TIMEOUT_MS = 300_000;

/**
 * 失败前证据探针：worktree 处于基线（未含修复）时运行一次 test 命令。
 * 无 test 命令 / 超时预算不足 → undefined（fail-open，不阻塞修复流程）；
 * 超时按失败计（探针没有结论 ≠ 失败未发生——记「未采集」由调用方兜底）。
 */
export async function runFailingBeforeProbe(deps: GateDeps, opts: { project: ResolvedProject; cwd: string; timeoutMs?: number }): Promise<FailingBeforeProbe | undefined> {
	const run = deps.run ?? hostExec;
	const project = opts.project;
	const cmd = project.isSelf ? "npm test -- --test-concurrency=1" : project.testCmd;
	if (!cmd) return undefined;
	const timeoutMs = Math.min(PROBE_TIMEOUT_MS, Math.max(10_000, opts.timeoutMs ?? PROBE_TIMEOUT_MS));
	try {
		const argv = splitCommand(cmd);
		if (!argv.length) return undefined;
		const head = argv[0];
		// 不变量：上方 !argv.length 已返回 ⇒ 首元素必在；缺失为不可达防御分支，按无命令处理（既有 return undefined）。
		if (head === undefined) return undefined;
		const result = await run(head, argv.slice(1), timeoutMs, opts.cwd);
		const output = `${result.stdout}\n${result.stderr}`.trim();
		return { cmd, reproduced: false, excerpt: `探针通过（基线未复现失败）——失败可能与环境相关或已随外部变化消失；输出末 400 字：${redactText(output.slice(-400), deps.config.sensitivePatterns)}` };
	} catch (err) {
		const e = err as Error & { stdout?: string; stderr?: string };
		const output = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message}`;
		const lines = redactText(output, deps.config.sensitivePatterns).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-PROBE_EXCERPT_LINES);
		return { cmd, reproduced: true, excerpt: lines.join("\n").slice(0, 2000) };
	}
}

/* ---------------- 红线扫描（R3.3，宿主确定性，不信任模型自述） ---------------- */

export interface RedlineResult {
	/** 硬拒（strictProtectedDeny 命中 / 越界路径）——fail-closed 直接失败。 */
	blocked: boolean;
	blockedFiles: string[];
	/** 高风险触碰（审阅卡顶部标红 + 禁免审 + 强制闸门 2）。 */
	highRisk: string[];
	sensitiveHits: string[];
	files: Array<{ status: string; file: string }>;
}

function matchPattern(file: string, pattern: string): boolean {
	const plat = platformId();
	const ci = plat === "darwin" || plat === "win32";
	const f = ci ? file.toLowerCase() : file;
	const p = ci ? pattern.toLowerCase() : pattern;
	return f === p || f.startsWith(p) || (p.startsWith("*") && f.endsWith(p.slice(1)));
}

/** 依赖清单变更（D5 安装行为 + 卡片风险提示）。 */
export function touchesDependencyManifest(files: Array<{ file: string }>): boolean {
	return files.some((f) => f.file === "package.json" || f.file === "package-lock.json");
}

export async function redlineScan(deps: GateDeps & { run?: HostRun }, opts: {
	project: ResolvedProject; repoDir: string; fromCommit: string;
}): Promise<RedlineResult> {
	const run = deps.run ?? hostExec;
	// fail-closed：git diff 异常绝不静默返回空列表放行。
	let files: Array<{ status: string; file: string }>;
	try {
		files = await diffNameStatus(run, opts.repoDir, opts.fromCommit);
	} catch (err) {
		return {
			blocked: true,
			blockedFiles: [`<git-diff-error:${(err as Error).message.slice(0, 80)}>`],
			highRisk: [],
			sensitiveHits: [],
			files: [],
		};
	}
	const protectedList = [
		...(opts.project.isSelf ? SELF_PROTECTED_DEFAULTS : []),
		...(opts.project.protectedPaths ?? []),
	];
	const blockedFiles: string[] = [];
	const highRisk: string[] = [];
	const sensitiveHits: string[] = [];
	for (const { file } of files) {
		// 越界判定：diff 出现绝对路径 / 越出仓库的相对跳转 / 符号链接 → fail-closed
		if (file.startsWith("/") || file.split("/").includes("..")) {
			blockedFiles.push(file);
			continue;
		}
		try {
			if (fs.lstatSync(path.join(opts.repoDir, file)).isSymbolicLink()) {
				blockedFiles.push(file);
				continue;
			}
		} catch { /* 删除的文件或 fake run 路径不存在，跳过 lstat */ }
		if (protectedList.some((p) => matchPattern(file, p))) highRisk.push(file);
		if (deps.config.sensitivePatterns.some((p) => p && file.toLowerCase().includes(p.toLowerCase()))) sensitiveHits.push(file);
	}
	const blocked = deps.config.selfRepair.strictProtectedDeny && highRisk.length > 0;
	return {
		blocked: blocked || blockedFiles.length > 0,
		blockedFiles: blocked ? [...blockedFiles, ...(blocked && deps.config.selfRepair.strictProtectedDeny ? highRisk : [])] : blockedFiles,
		highRisk: [...new Set([...highRisk, ...sensitiveHits])],
		sensitiveHits,
		files,
	};
}

/** 审阅卡高危文件的逐文件 diff 摘录（≤3 文件 × 60 行）。 */
export async function redlineExcerpts(run: HostRun, repoDir: string, fromCommit: string, files: string[]): Promise<string> {
	const out: string[] = [];
	for (const file of files.slice(0, 3)) {
		out.push(`【${file}】`, await fileDiff(run, repoDir, fromCommit, file, 3000).catch(() => "（diff 不可用）"));
	}
	return out.join("\n").slice(0, 9000);
}
