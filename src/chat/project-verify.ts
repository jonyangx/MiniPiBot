import { StringDecoder } from "node:string_decoder";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { codingJobs } from "../../tools/job-process.ts";
import { platformId, safeOpenAsyncNoFollow, safeOpenNoFollow } from "../infra/platform.ts";
import { readableError } from "../infra/error-message.ts";
import { resolveEffectiveCodingBackend } from "../../tools/coding-backend.ts";
import { redactText } from "../infra/diagnostics.ts";
import { ToolResultStore } from "../infra/tool-results.ts";
import { aggregateAcceptance, type AcceptanceStatus, type AggregateVerdict, type CheckEvidence, type CheckReasonCode, type CheckTerminal } from "./verify-acceptance.ts";
import { assessRisk, parseCommandSegments, requiresIndividualApproval } from "../../tools/risk.ts";
import { classifyScript } from "../../tools/script-shell.ts";
import { runCodingCommand } from "../../tools/coding-exec.ts";
import type { CodingBashGate } from "../../tools/pi-coding.ts";

/**
 * BRD-023：project_verify 宿主验证引擎（架构 02 §4.2，GATE2 过审版）。
 *
 * - 命令集解析：显式批准方案 > config.json verify.checks（检测到的 package scripts 只进 candidates 只读列表，
 *   绝不执行——FR-2 命令来源优先级 / AC-5）。
 * - 变更指纹：受控路径+内容 hash（有界 5000 文件，skip .git/node_modules）；内容不落日志（FR-3）。
 * - 执行：逐检查串行（workspace 锁 + 串行即满足 NFR-3，OBS-2 定案），每条复用 runCodingCommand 门禁链
 *   （敏感/硬拒先行 → 只读免审 → autoAllow[信封 ∪ verify-config 精确匹配] → reviewer → 同步审批 → 后端），
 *   单检查限时 + abort 贯通；结构化终态映射检查级六值。
 * - 证据绑定：全检查完成后取 digest，逐条 evidence.digest = 该值；聚合含 stale 过滤与 ADV-1 空集短路。
 */

export interface VerifyCheckSpec {
	id: string;
	cmd: string;
	scope: string;
	timeoutMs: number;
}

/** 命令集摘要（OBS-1 检测点①快照比对用；深比较语义）。 */
export function setDigestOf(checks: readonly VerifyCheckSpec[]): string {
	const canonical = checks.map(({ id, cmd, scope, timeoutMs }) => ({ id, cmd, scope, timeoutMs }));
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** 取自已批准、且工作区匹配的计划。 */
export function approvedVerifyChecks(
	config: AppConfig,
	root: string,
	plan: { workspaceRoot: string; verificationCommands?: readonly string[] } | undefined,
): VerifyCheckSpec[] | undefined {
	if (!plan?.verificationCommands?.length || path.resolve(plan.workspaceRoot) !== path.resolve(root)) return undefined;
	return plan.verificationCommands.map((cmd, i) => ({
		id: `plan-${i + 1}`, cmd, scope: "plan", timeoutMs: config.verify.checkTimeoutMs,
	}));
}

/**
 * 命令集解析（FR-2 优先级）：显式批准方案（approvedChecks，宿主在批准时刻捕获的快照）> config.json
 * verify.checks > 无。检测到的 package scripts 不在此解析——candidates 由调用方（tool 回执/报告）展示为只读候选。
 */
export function resolveVerifyChecks(opts: {
	config: AppConfig;
	/** 工作区 realpath（candidates 只读探测：package.json scripts 键列表，仅展示永不执行）。 */
	workspaceRoot: string;
	approvedChecks?: readonly VerifyCheckSpec[];
}): { checks: VerifyCheckSpec[]; source: "config" | "approved_plan" | "none"; candidates: string[]; setDigest: string } {
	const candidates = detectScriptCandidates(opts.workspaceRoot);
	if (opts.approvedChecks) {
		const checks = normalizeSpecs(opts.approvedChecks, opts.config);
		return { checks, source: "approved_plan", candidates, setDigest: setDigestOf(checks) };
	}
	if (opts.config.verify.checks.length) {
		const checks: VerifyCheckSpec[] = opts.config.verify.checks.map((c, i) => ({
			id: c.id ?? `check-${i + 1}`,
			cmd: c.cmd,
			scope: c.scope ?? "custom",
			timeoutMs: c.timeoutMs ?? opts.config.verify.checkTimeoutMs,
		}));
		return { checks, source: "config", candidates, setDigest: setDigestOf(checks) };
	}
	return { checks: [], source: "none", candidates, setDigest: setDigestOf([]) };
}

/** 自动检测的项目脚本候选（FR-2：只作为候选展示，宿主绝不执行）。 */
function detectScriptCandidates(workspaceRoot: string): string[] {
	let fd: number | undefined;
	try {
		fd = safeOpenNoFollow(path.join(workspaceRoot, "package.json"), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		const info = fs.fstatSync(fd);
		if (!info.isFile() || info.size > 64 * 1024) return [];
		const data = Buffer.alloc(info.size);
		const count = fs.readSync(fd, data);
		const pkg = JSON.parse(data.toString("utf8", 0, count)) as { scripts?: Record<string, unknown> };
		if (!pkg.scripts || typeof pkg.scripts !== "object") return [];
		return Object.keys(pkg.scripts).filter((key) => /^[\w:.-]{1,80}$/.test(key)).slice(0, 12);
	} catch {
		return [];
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

function normalizeSpecs(specs: readonly VerifyCheckSpec[], config: AppConfig): VerifyCheckSpec[] {
	return specs.map((c, i) => ({
		id: c.id || `check-${i + 1}`,
		cmd: c.cmd,
		scope: c.scope || "custom",
		timeoutMs: c.timeoutMs > 0 ? c.timeoutMs : config.verify.checkTimeoutMs,
	}));
}

const DEFAULT_DIGEST_SKIP = [/(^|\/)(?:\.git|node_modules|__pycache__|\.venv)(?:\/|$)/];
const DIGEST_MAX_FILES = 5000;
const DIGEST_MAX_BYTES = 128 * 1024 * 1024;

async function fileSha256(filePath: string, maxBytes: number): Promise<{ digest: string; bytes: number } | undefined> {
	const file = await safeOpenAsyncNoFollow(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		const before = await file.stat();
		if (!before.isFile()) throw new Error("无法读取非普通文件的内容指纹");
		if (before.size > maxBytes) return undefined;
		const hash = createHash("sha256");
		let bytes = 0;
		for await (const chunk of file.createReadStream({ autoClose: false })) {
			bytes += chunk.length;
			if (bytes > maxBytes) return undefined;
			hash.update(chunk);
		}
		const after = await file.stat();
		if (before.size !== bytes || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
			throw new Error("计算指纹时文件发生变化");
		}
		return { digest: hash.digest("hex"), bytes };
	} finally {
		await file.close();
	}
}

/**
 * 变更指纹（FR-3）：relative path 排序 → sha256(Σ "relPath\\0fileHash\\0")；skip 清单与 5000 文件上限有界；
 * truncated=true 时输入尾追加 overflow 计数（超大工作区仍确定性可比较；报告不宣称全量）。
 */
export async function computeChangeDigest(root: string, opts?: {
	maxFiles?: number;
	maxBytes?: number;
	skip?: RegExp[];
}): Promise<{ digest: string; files: number; truncated: boolean }> {
	const maxFiles = opts?.maxFiles ?? DIGEST_MAX_FILES;
	const skip = opts?.skip ?? DEFAULT_DIGEST_SKIP;
	const real = fs.realpathSync(root);
	const entries: Array<{ rel: string; abs: string }> = [];
	let total = 0;
	const walk = (dir: string, rel: string): void => {
		const list = fs.readdirSync(dir, { withFileTypes: true });
		for (const entry of list) {
			const childRel = rel ? `${rel}/${entry.name}` : entry.name;
			if (skip.some((re) => re.test(`${childRel}${entry.isDirectory() ? "/" : ""}`))) continue;
			if (entry.isDirectory()) {
				walk(path.join(dir, entry.name), childRel);
			} else if (entry.isFile() || entry.isSymbolicLink()) {
				total += 1;
				if (entries.length < maxFiles) entries.push({ rel: childRel, abs: path.join(dir, entry.name) });
			}
		}
	};
	walk(real, "");
	entries.sort((a, b) => a.rel.localeCompare(b.rel));
	const hash = createHash("sha256");
	let files = 0;
	let remaining = opts?.maxBytes ?? DIGEST_MAX_BYTES;
	for (const entry of entries) {
		const info = await fs.promises.lstat(entry.abs);
		if (info.isSymbolicLink()) {
			hash.update(`${entry.rel}\0link:${await fs.promises.readlink(entry.abs)}\0`);
		} else {
			const content = await fileSha256(entry.abs, remaining);
			if (!content) break;
			remaining -= content.bytes;
			hash.update(`${entry.rel}\0${content.digest}\0`);
		}
		files++;
	}
	if (total > files) hash.update(`overflow:${total}`);
	return { digest: hash.digest("hex"), files, truncated: total > files };
}

/** 测试文件 watch 默认模式（检测点②；覆盖 TS/JS/Python/Go 常见测试命名）。 */
export const TEST_FILE_PATTERN = /(^|\/)[^/]+\.(test|spec)\.[^/]+$/;
const TEST_FILE_PATTERNS = [
	TEST_FILE_PATTERN, /(^|\/)test_[^/]+\.py$/, /(^|\/)[^/]+_test\.go$/,
	/(^|\/)(?:tests?|__tests__|specs?)(?:\/|$)/,
	/(^|\/)(?:package\.json|(?:pyproject|Cargo)\.toml|go\.mod|Makefile|conftest\.py|(?:vitest|jest|playwright|eslint|tsconfig)\.config\.[^/]+)$/,
];
const SNAPSHOT_MAX_FILES = 2000;

/**
 * 测试文件快照（OBS-1 检测点②，GATE2-R1）：watch 范围内 relPath → per-file sha256（存在性 + 内容）。
 * 复用 computeChangeDigest 的 skip/有界口径；比对语义：键集或任一 hash 不同 = 篡改（删除或改断言均命中）。
 */
export async function snapshotTestFiles(root: string): Promise<{ files: Record<string, string>; count: number }> {
	const real = fs.realpathSync(root);
	const files: Record<string, string> = {};
	let count = 0;
	let remaining = DIGEST_MAX_BYTES;
	const walk = async (dir: string, rel: string): Promise<void> => {
		const list = fs.readdirSync(dir, { withFileTypes: true });
		for (const entry of list) {
			const childRel = rel ? `${rel}/${entry.name}` : entry.name;
			if (DEFAULT_DIGEST_SKIP.some((re) => re.test(`${childRel}${entry.isDirectory() ? "/" : ""}`))) continue;
			if (entry.isDirectory()) {
				await walk(path.join(dir, entry.name), childRel);
			} else if ((entry.isFile() || entry.isSymbolicLink()) && TEST_FILE_PATTERNS.some((re) => re.test(childRel))) {
				if (++count > SNAPSHOT_MAX_FILES) throw new Error("需保护的测试文件超出快照上限");
				const location = path.join(dir, entry.name);
				if (entry.isSymbolicLink()) {
					files[childRel] = `link:${await fs.promises.readlink(location)}`;
				} else {
					const content = await fileSha256(location, remaining);
					if (!content) throw new Error("需保护的测试文件超出快照字节上限");
					remaining -= content.bytes;
					files[childRel] = content.digest;
				}
			}
		}
	};
	await walk(real, "");
	return { files, count };
}

/** 检测点②比对：存在性或任一内容 hash 变化 → true（删除与改断言均命中）。 */
export function testSnapshotTampered(before: Record<string, string>, after: Record<string, string>): boolean {
	const beforeKeys = Object.keys(before);
	const afterKeys = Object.keys(after);
	if (beforeKeys.length !== afterKeys.length) return true;
	return afterKeys.some((key) => before[key] !== after[key]);
}

export interface RunVerificationDeps {
	config: AppConfig;
	/** 测试注入（默认真门禁链 runCodingCommand）。 */
	run?: typeof runCodingCommand;
	now?: () => number;
	/** 受控日志产物（缺省 toolAssemblyFor(config).results 由调用方注入；undefined = 不落产物）。 */
	results?: ToolResultStore;
}

export interface RunVerificationOpts {
	workspaceRoot: string;
	checks: readonly VerifyCheckSpec[];
	source: "config" | "approved_plan" | "none";
	gate?: CodingBashGate;
	chatKey?: string;
	authorize?: () => boolean;
	signal?: AbortSignal;
	/** 验证总预算 ms（缺省 config.session.codingTimeoutMs；耗尽后剩余检查记 not_run/budget_exhausted）。 */
	budgetMs?: number;
	/** 受管收口 callId（产物元数据归属；引擎自身不发起 invoke——收口在调用方）。 */
	callId?: string;
	/** scopeRef（产物授权比对）。 */
	scopeRef?: string;
}

export interface VerifyReport {
	workspaceRoot: string;
	callId?: string;
	source: "config" | "approved_plan" | "none";
	candidates: string[];
	checks: CheckEvidence[];
	acceptance: AcceptanceStatus;
	rule: AggregateVerdict["rule"];
	/** 全检查完成时刻的变更指纹 = 各证据 digest。 */
	digest: string;
	digestTruncated: boolean;
	setDigest: string;
	startedAt: number;
	endedAt: number;
	/** 未验证项可读原因汇总（报告直用）。 */
	reasons: string[];
}

const OUTPUT_CAPTURE_LIMIT = 256 * 1024;
const PASS_INLINE_LIMIT = 2 * 1024;
const BACKGROUND_CHECK_MIN_MS = 30_000;

async function readEvidenceDigest(root: string): Promise<{ digest: string; truncated: boolean }> {
	try {
		const result = await computeChangeDigest(root);
		return result.truncated ? { digest: "unavailable:truncated", truncated: true } : result;
	} catch {
		return { digest: "unavailable:digest_error", truncated: false };
	}
}

export async function refreshVerification(report: VerifyReport): Promise<VerifyReport> {
	if (!report.checks.length || report.acceptance === "cancelled") return report;
	const { digest, truncated } = await readEvidenceDigest(report.workspaceRoot);
	if (digest === report.digest) return report;
	const verdict = aggregateAcceptance(report.checks, digest);
	return { ...report, digest, digestTruncated: truncated, acceptance: verdict.acceptance, rule: verdict.rule,
		reasons: [...verdict.staleReasons, ...report.reasons].slice(0, 16) };
}

/**
 * 验证执行核心（宿主单点）：逐检查串行 → 结构化终态 → 证据绑定 → 聚合。
 * source==="none" 时不执行任何命令直接返回 unverified/empty_set（ADV-1/AC-4）。
 */
export async function runVerification(deps: RunVerificationDeps, opts: RunVerificationOpts): Promise<VerifyReport> {
	const now = deps.now ?? Date.now;
	const startedAt = now();
	if (opts.source === "none" || !opts.checks.length) {
		const endedAt = now();
		return {
			workspaceRoot: opts.workspaceRoot,
			source: opts.source,
			candidates: [],
			checks: [],
			acceptance: opts.signal?.aborted ? "cancelled" : "unverified",
			rule: "empty_set",
			digest: "unavailable:not_configured",
			digestTruncated: false,
			setDigest: setDigestOf([]),
			startedAt,
			endedAt,
			reasons: [
				"未配置验证检查（config.json verify.checks 为空且无批准方案）；交付验收态=unverified，不阻塞交付。"
				+ "管理员可配置：config.json verify.checks=[{cmd:\"npm run build\"},{cmd:\"npm test\"},...]",
			],
		};
	}
	const budgetMs = opts.budgetMs ?? deps.config.codingTimeoutMs;
	const configAllow = new Set(opts.checks.map((c) => c.cmd));
	// 组合 autoAllow（02 §4.2）：信封/规则优先沿用既有语义；verify-config 全串精确匹配 = 管理员常设批准。
	const autoAllow = opts.gate?.autoAllow
		? (cmd: string, cwd: string) => {
			const enveloped = opts.gate!.autoAllow!(cmd, cwd);
			if (enveloped) return enveloped;
			return configAllow.has(cmd) ? { allowed: true, source: "verify-config" as const } : undefined;
		}
		: (cmd: string) => (configAllow.has(cmd) ? { allowed: true, source: "verify-config" as const } : undefined);
	const sensitivePatterns = deps.config.sensitivePatterns;
	const hardDeny = deps.config.shellHardDeny;
	const checks: CheckEvidence[] = [];
	for (const spec of opts.checks) {
		if (opts.signal?.aborted) {
			checks.push({
				specId: spec.id, scope: spec.scope, cmd: redactText(spec.cmd, sensitivePatterns), workspaceRoot: opts.workspaceRoot,
				terminal: "not_run", exitCode: null, durationMs: 0,
				reason: "已中止（/stop），未执行", reasonCode: "aborted", digest: "unavailable:aborted",
			});
			continue;
		}
		const elapsed = now() - startedAt;
		if (elapsed >= budgetMs) {
			checks.push({
				specId: spec.id, scope: spec.scope, cmd: redactText(spec.cmd, sensitivePatterns), workspaceRoot: opts.workspaceRoot,
				terminal: "not_run", exitCode: null, durationMs: 0,
				reason: "验证总预算耗尽，未执行", reasonCode: "budget_exhausted", digest: "unavailable:budget_exhausted",
			});
			continue;
		}
		const evidence = await runSingleCheck(deps, opts, spec, { sensitivePatterns, hardDeny, autoAllow, budgetRemainingMs: budgetMs - elapsed });
		evidence.digest = (await readEvidenceDigest(opts.workspaceRoot)).digest;
		checks.push(evidence);
	}
	const { digest, truncated: digestTruncated } = await readEvidenceDigest(opts.workspaceRoot);
	for (const evidence of checks) {
		if (opts.signal?.aborted) {
			evidence.terminal = "not_run";
			evidence.reasonCode = "aborted";
			evidence.reason = "验证已中止，本次证据不计入交付验收";
		}
		if (evidence.reasonCode === "budget_exhausted") evidence.digest = digest;
	}
	const verdict = aggregateAcceptance(checks, digest);
	const cancelled = opts.signal?.aborted || checks.some((check) => check.reasonCode === "aborted");
	const reasons = [...verdict.staleReasons];
	for (const evidence of checks) {
		if (evidence.terminal === "pass") continue;
		if (evidence.reason) reasons.push(`[${evidence.scope}] ${evidence.specId}：${evidence.reason}`.slice(0, 200));
	}
	return {
		workspaceRoot: opts.workspaceRoot,
		source: opts.source,
		candidates: [],
		checks,
		acceptance: cancelled ? "cancelled" : verdict.acceptance,
		rule: verdict.rule,
		digest,
		digestTruncated,
		setDigest: setDigestOf(opts.checks),
		startedAt,
		endedAt: now(),
		reasons: reasons.slice(0, 16),
	};
}

/** 单检查执行：预扫描（敏感/硬拒，AC-5）→ 门禁链执行 → 结构化终态映射 → 受控产物。 */
async function runSingleCheck(
	deps: RunVerificationDeps,
	opts: RunVerificationOpts,
	spec: VerifyCheckSpec,
	ctx: {
		sensitivePatterns: string[];
		hardDeny: string[];
		autoAllow: (cmd: string, cwd: string) => { allowed: boolean; source: "envelope" | "rule" | "verify-config" } | undefined;
		budgetRemainingMs: number;
	},
): Promise<CheckEvidence> {
	const now = deps.now ?? Date.now;
	const run = deps.run ?? runCodingCommand;
	const started = now();
	const finish = (p: {
		terminal: CheckTerminal; exitCode: number | null; reason?: string; reasonCode?: CheckReasonCode;
		output?: string;
	}): CheckEvidence => {
		const durationMs = Math.max(0, now() - started);
		let artifactRef: string | undefined;
		const needsArtifact = p.terminal !== "pass" && p.output && p.output.trim().length > 0;
		const oversizedPass = p.terminal === "pass" && p.output && p.output.length > PASS_INLINE_LIMIT;
		if ((needsArtifact || oversizedPass) && deps.results && opts.callId && opts.scopeRef) {
			const stored = deps.results.store({
				callId: opts.callId,
				scopeRef: opts.scopeRef,
				content: Buffer.from(redactText(p.output!, deps.config.sensitivePatterns), "utf8"),
			});
			if (stored.ok && stored.artifactId) artifactRef = `artifact:${stored.artifactId}`;
		}
		return {
			specId: spec.id, scope: spec.scope, cmd: redactText(spec.cmd, ctx.sensitivePatterns), workspaceRoot: opts.workspaceRoot,
			terminal: p.terminal, exitCode: p.exitCode, durationMs,
			reason: p.reason ? redactText(p.reason, ctx.sensitivePatterns) : undefined,
			reasonCode: p.reasonCode, artifactRef, digest: "unavailable:pending",
			failureOutput: p.terminal === "exec_failed" && p.output ? redactText(p.output.slice(0, 4000), ctx.sensitivePatterns) : undefined,
		};
	};
	// 预扫描（AC-5：敏感/硬拒先行且不可经审批放行；后端执行 0）。
	const verdict = classifyScript(spec.cmd, { sensitivePatterns: ctx.sensitivePatterns, hardDeny: ctx.hardDeny });
	if (verdict !== "run") {
		let reason = "配置命令为空或超过长度上限，拒绝执行";
		if (verdict === "reject-harddeny") reason = "配置命令命中硬拒绝清单（系统级破坏命令），拒绝执行；审批不可放行";
		else if (verdict === "reject-sensitive") reason = "配置命令命中敏感目标（密钥/凭据文件），拒绝执行；审批不可放行";
		return finish({ terminal: "not_run", exitCode: null, reason, reasonCode: "security_rejected" });
	}
	let output = "";
	let outputTruncated = false;
	const decoder = new StringDecoder("utf8");
	const capture = (chunk: Buffer): void => {
		output += decoder.write(chunk);
		if (output.length > OUTPUT_CAPTURE_LIMIT) {
			output = output.slice(0, OUTPUT_CAPTURE_LIMIT);
			outputTruncated = true;
		}
	};
	const timeoutMs = Math.min(spec.timeoutMs, ctx.budgetRemainingMs);
	const timeout = AbortSignal.timeout(timeoutMs);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
	const needsIndividualApproval = requiresIndividualApproval(assessRisk(parseCommandSegments(spec.cmd)));
	try {
		if (opts.authorize?.() === false) {
			return finish({ terminal: "approval_denied", exitCode: null, reason: "当前会话的编码权限已撤销", reasonCode: "permission_denied" });
		}
		const backend = resolveEffectiveCodingBackend(deps.config, opts.chatKey ? { chatKey: opts.chatKey, workspaceRoot: opts.workspaceRoot } : undefined);
		if (backend.name === "ssh") return finish({ terminal: "tool_error", exitCode: null, reason: "SSH 后端缺少与宿主工作区一致的变更指纹，无法绑定验证证据", reasonCode: "env_blocked" });
		const result = await run(spec.cmd, {
			cwd: opts.workspaceRoot,
			timeoutMs,
			signal,
			sensitivePatterns: ctx.sensitivePatterns,
			hardDeny: ctx.hardDeny,
			backend: { ...backend, run: (command, options) => {
				if (opts.authorize?.() === false) throw Object.assign(new Error("当前会话的编码权限已撤销"), { code: "EACCES" });
				if (backend.name === "local" && platformId() !== "win32" && opts.scopeRef && opts.chatKey && timeoutMs >= BACKGROUND_CHECK_MIN_MS) {
					return codingJobs(deps.config).runApprovedCheck(command, options, { ownerScope: opts.scopeRef, chatKey: opts.chatKey });
				}
				return backend.run(command, options);
			} },
			snapshot: { workspaceRoot: opts.workspaceRoot, cwd: opts.workspaceRoot, timeoutMs,
				backend: backend.name ?? "local", backendTarget: backend.approvalTarget, backendTargetLabel: backend.approvalTargetLabel },
			readOnlyBypass: !needsIndividualApproval,
			autoAllow: ctx.autoAllow,
			review: needsIndividualApproval
				? async () => ({ verdict: "ask", reason: "删除或网络外发类验证命令需逐条审批" })
				: opts.gate?.review,
			requestApproval: opts.gate?.requestApproval,
			requestApprovalAndWait: opts.gate?.requestApprovalAndWait,
			onData: capture,
		});
		output += decoder.end();
		if (outputTruncated) output += "\n…（验证日志达到保存上限）";
		if (opts.signal?.aborted) return finish({ terminal: "not_run", exitCode: null, reason: "验证已中止", reasonCode: "aborted", output });
		if (timeout.aborted) return finish({ terminal: "timed_out", exitCode: null, reason: "检查超过限时，已中止", output });
		if (result.terminal === "executed" || result.terminal === undefined) {
			if (result.exitCode === null) return finish({ terminal: "tool_error", exitCode: null, reason: "命令退出时没有有效退出码", reasonCode: "spawn_error", output });
			if (result.exitCode === 126 || result.exitCode === 127) {
				const reasonCode = result.exitCode === 126 ? "permission_denied" : "env_blocked";
				return finish({ terminal: "tool_error", exitCode: result.exitCode, reason: result.exitCode === 126 ? "命令无法执行，请检查权限" : "找不到命令，请检查工作区依赖", reasonCode, output });
			}
			const pass = result.exitCode === 0;
			return finish({
				terminal: pass ? "pass" : "exec_failed",
				exitCode: result.exitCode,
				reason: pass ? undefined : `命令已启动且退出非零（exit ${result.exitCode ?? "null"}）`,
				reasonCode: pass ? "ok" : undefined,
				output,
			});
		}
		const mapped: Record<string, { terminal: CheckTerminal; reasonCode?: CheckReasonCode }> = {
			denied_user: { terminal: "approval_denied", reasonCode: "denied_user" },
			denied_reviewer: { terminal: "approval_denied", reasonCode: "denied_reviewer" },
			denied_no_channel: { terminal: "approval_denied", reasonCode: "denied_no_channel" },
			denied_pending: { terminal: "approval_denied", reasonCode: "denied_pending" },
			rejected_security: { terminal: "not_run", reasonCode: "security_rejected" },
			cancelled: { terminal: "not_run", reasonCode: "aborted" },
			timed_out: { terminal: "timed_out", reasonCode: undefined },
			tool_error: { terminal: "tool_error", reasonCode: "spawn_error" },
		};
		const m = mapped[result.terminal] ?? { terminal: "tool_error" as const, reasonCode: "spawn_error" as const };
		return finish({
			terminal: m.terminal,
			exitCode: null,
			reason: result.reason ?? result.terminal,
			reasonCode: m.reasonCode,
			output,
		});
	} catch (error) {
		const err = error as Error & { code?: string };
		const message = err.message ?? "";
		if (!opts.signal?.aborted && (timeout.aborted || message.includes("超时"))) {
			return finish({ terminal: "timed_out", exitCode: null, reason: `检查未在限时内完成（${Math.round(Math.min(spec.timeoutMs, ctx.budgetRemainingMs) / 1000)}s），已中止`, output });
		}
		if (opts.signal?.aborted || message.includes("取消")) {
			return finish({ terminal: "not_run", exitCode: null, reason: "已中止（/stop），未执行完成", reasonCode: "aborted", output });
		}
		const denied = err.code === "EACCES" || err.code === "EPERM";
		const envLike = err.code === "ENOENT" || err.code === "EAGAIN" || /ENOENT|command not found|not found/i.test(message);
		return finish({
			terminal: "tool_error",
			exitCode: null,
			reason: readableError(error).slice(0, 300),
			reasonCode: denied ? "permission_denied" : envLike ? "env_blocked" : "spawn_error",
			output,
		});
	}
}
