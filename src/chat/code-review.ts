import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readableError } from "../infra/error-message.ts";
import { mergeEnv } from "../infra/platform.ts";
import type { AppConfig } from "../config/config.ts";
import { runPiCodingTurn, type CodingSessionFactory, type PiCodingAgentDeps } from "./coding-agent.ts";
import { resolveReviewModel } from "./model-roles.ts";
import type { ProgressSink } from "./progress.ts";
import { ICON } from "./ui.ts";
/**
 * BRD-026 独立代码评审。
 *
 * R1：/review 宿主直答 + code_review 受管工具（privileged 编码面）。评审目标四形态：
 * 默认当前变更（暂存+未暂存+未跟踪）/ --staged 仅暂存 / --base <ref> 差异基线 /
 * <commit> 指定提交 / <file> 单文件。评审范围（实际基线、是否含暂存/未暂存/未跟踪、
 * 是否截断）由宿主确定性采集并置于报告头部——不依赖模型转述。
 *
 * R2：评审在独立只读子会话（runPiCodingTurn readOnly:true，物理移除写入与执行工具，
 * 仅 read/ls/find/grep 检索），差异由宿主采集注入、上下文经只读工具在工作区内查证；
 * 可读取 BRD-023 验证回执（fail-open：未启用时明示「未验证」）。
 *
 * R3：发现按严重程度排序、定位到文件:行号并写明触发条件/后果/建议；无发现时输出
 * 审阅范围、检查局限与未验证项（输出契约注入子会话提示）。
 *
 * R4：用户独立发起；编码验证后按配置（review.afterCoding，缺省关）自动触发；
 * 复用单进程模型运行时（可选独立模型角色 models.review，env MINIPIBOT_REVIEW_MODEL，
 * 沿用角色键 fail-closed/运行期 fail-open 约定）；workspace 锁内与编码串行。
 */

/** 差异总量上限（字符）：超限按文件粒度截断，报告已审阅范围与未读文件。 */
const REVIEW_DIFF_MAX_CHARS = 80_000;
/** 未跟踪新文件单文件内容上限（字符）。 */
const UNTRACKED_FILE_MAX_CHARS = 20_000;
/** 评审回执落盘目录（<stateDir>/tmp/reviews；随 tmp 每日清理）。 */
const RECEIPTS_DIR = "tmp/reviews";

export class ReviewInputError extends Error {}
/** 目标文件不存在（允许回落到提交引用消歧）；策略性拒绝（越界/目录）直接抛 ReviewInputError。 */
class ReviewTargetNotFound extends ReviewInputError {}

export type ReviewTarget =
	| { kind: "changes"; include: "all" | "staged" }
	| { kind: "base"; ref: string }
	| { kind: "commit"; ref: string }
	| { kind: "file"; path: string };

export interface ReviewScope {
	/** 人读范围描述（报告头部，宿主确定性生成）。 */
	header: string;
	/** 实际基线（HEAD@sha / 指定 ref / 提交 sha）。 */
	baseline: string;
	includeStaged: boolean;
	includeUnstaged: boolean;
	includeUntracked: boolean;
	/** 差异涉及的文件（不含未跟踪）。 */
	changedFiles: string[];
	untrackedFiles: string[];
	/** 注入子会话的差异文本（可能按文件粒度截断）。 */
	diffText: string;
	/** 因总量上限未读入的文件（截断时非空）。 */
	omittedFiles: string[];
	truncated: boolean;
}

/* ---------------- git 采集（只读子命令；argv 直跑不经 shell） ---------------- */

// LC_ALL=C + LANG=C：git 报错恒为英文，"not a git repository" 守卫不随系统 locale 漂移（BRD-032 R3：mergeEnv 避 Windows Path/PATH 重键）
function gitEnv(): NodeJS.ProcessEnv {
	return mergeEnv(process.env, { LC_ALL: "C", LANG: "C" });
}

function git(root: string, args: string[]): string {
	try {
		return execFileSync("git", args, { cwd: root, env: gitEnv(), encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }).trim();
	} catch (error) {
		const message = readableError(error);
		if (/not a git repository/i.test(message)) {
			throw new ReviewInputError("当前工作区不是 git 仓库，无法确定评审范围；请指定文件或先初始化仓库。");
		}
		throw new ReviewInputError(`git ${args[0]} 失败：${message}`);
	}
}

function gitQuiet(root: string, args: string[]): string | undefined {
	try {
		const out = execFileSync("git", args, { cwd: root, env: gitEnv(), encoding: "utf8", timeout: 15_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
		return out.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** 解析引用指向的提交（不存在/非法 → undefined；拒绝选项形态入参防注入）。 */
function resolveCommitRef(root: string, ref: string): string | undefined {
	if (!ref || ref.startsWith("-") || ref.includes("..") && ref.split("..").some((part) => part.startsWith("-"))) return undefined;
	return gitQuiet(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
}

function listChangedFiles(root: string, diffArgs: string[]): string[] {
	return git(root, [...diffArgs, "--name-only", "--format="]).split("\n").map((line) => line.trim()).filter(Boolean);
}

function listUntracked(root: string): string[] {
	const out = gitQuiet(root, ["ls-files", "--others", "--exclude-standard"]);
	return out ? out.split("\n").map((line) => line.trim()).filter(Boolean) : [];
}

/** 未跟踪文件渲染为新文件伪差异（超出单文件上限截断并标注）。 */
function untrackedPatch(root: string, file: string): string {
	const abs = path.join(root, file);
	try {
		const raw = fs.readFileSync(abs, "utf8");
		const body = raw.length > UNTRACKED_FILE_MAX_CHARS
			? `${raw.slice(0, UNTRACKED_FILE_MAX_CHARS)}\n…（新文件内容超 ${UNTRACKED_FILE_MAX_CHARS} 字符已截断）`
			: raw;
		return [`diff --git a/${file} b/${file}`, "new file mode", "--- /dev/null", `+++ b/${file}`, "@@ 新文件（未跟踪） @@", ...body.split("\n").map((line) => `+${line}`)].join("\n");
	} catch (error) {
		return `diff --git a/${file} b/${file}\n（新文件读取失败：${readableError(error)}）`;
	}
}

/** 工作区内路径守卫：拒绝绝对路径/越界/目录；不存在抛 ReviewTargetNotFound（调用方决定是否回落到引用消歧）。 */
function resolveWorkspaceFile(root: string, target: string): string {
	const rel = target.replace(/^["']|["']$/g, "").trim();
	if (!rel || rel.startsWith("-")) throw new ReviewInputError(`文件参数非法：${target}`);
	const abs = path.resolve(root, rel);
	const normRoot = path.resolve(root) + path.sep;
	if (abs !== path.resolve(root) && !abs.startsWith(normRoot)) {
		throw new ReviewInputError(`文件越出工作区，拒绝评审：${target}`);
	}
	let stat: fs.Stats;
	try {
		stat = fs.statSync(abs);
	} catch {
		throw new ReviewTargetNotFound(`工作区内无此文件：${target}`);
	}
	if (stat.isDirectory()) throw new ReviewInputError(`目标是目录，评审仅支持单文件：${target}`);
	return path.relative(path.resolve(root), abs);
}

function headBaseline(root: string): { label: string; sha?: string } {
	const sha = gitQuiet(root, ["rev-parse", "--quiet", "--verify", "HEAD"]);
	return sha ? { label: `HEAD@${sha.slice(0, 10)}`, sha } : { label: "空仓库（无提交，基线=空树）" };
}

/**
 * 采集评审差异（宿主确定性单点——「读取范围与请求一致」由此保证）。
 * 目标消歧：先按工作区内现存文件判定，再按提交引用判定；两者皆非 → 可读错误。
 */
export function collectReviewDiff(root: string, arg: string): ReviewScope {
	const input = arg.trim();
	// 非 git 仓库先行判定（gitQuiet 会吞掉该错误，不能依赖后续采集失败）。
	git(root, ["rev-parse", "--is-inside-work-tree"]);
	const head = headBaseline(root);
	const includeStagedDefault = true;
	if (!input) {
		// 默认当前变更：暂存 + 未暂存 + 未跟踪
		const staged = gitQuiet(root, ["diff", "--cached", "--name-only", "--format="]) ?? "";
		const unstaged = gitQuiet(root, ["diff", "--name-only", "--format="]) ?? "";
		const untracked = listUntracked(root);
		const changedFiles = [...new Set([...staged.split("\n"), ...unstaged.split("\n")].map((s) => s.trim()).filter(Boolean))];
		if (!changedFiles.length && !untracked.length) {
			throw new ReviewInputError(`当前没有可评审的变更（相对 ${head.label} 工作区干净）。可用：/review --staged、/review --base <分支|提交>、/review <提交|文件>。`);
		}
		const patches = [git(root, ["diff", "--cached"]), git(root, ["diff"])].filter(Boolean);
		const untrackedPatches = untracked.map((file) => untrackedPatch(root, file));
		const packed = packPatches([...patches, ...untrackedPatches], changedFiles, untracked);
		return {
			header: `评审范围：基线 ${head.label}；含暂存 ${staged.split("\n").filter(Boolean).length || 0} 文件 + 未暂存 ${unstaged.split("\n").filter(Boolean).length || 0} 文件 + 未跟踪 ${untracked.length} 文件；${packed.summary}`,
			baseline: head.label,
			includeStaged: includeStagedDefault,
			includeUnstaged: true,
			includeUntracked: true,
			changedFiles,
			untrackedFiles: untracked,
			...packed.fields,
		};
	}
	if (input === "--staged") {
		const staged = listChangedFiles(root, ["diff", "--cached"]);
		if (!staged.length) throw new ReviewInputError("暂存区为空：请先 git add，或不带参数评审全部当前变更。");
		const packed = packPatches([git(root, ["diff", "--cached"])], staged, []);
		return {
			header: `评审范围：基线 ${head.label}；仅暂存 ${staged.length} 文件（不含未暂存与未跟踪）；${packed.summary}`,
			baseline: head.label,
			includeStaged: true,
			includeUnstaged: false,
			includeUntracked: false,
			changedFiles: staged,
			untrackedFiles: [],
			...packed.fields,
		};
	}
	const baseMatch = /^--base(?:\s+|=)(\S+)$/.exec(input);
	if (baseMatch) {
		const ref = baseMatch[1];
		const sha = resolveCommitRef(root, ref);
		if (!sha) throw new ReviewInputError(`差异基线不是有效引用：${ref}（用法 /review --base <分支|提交|tag>）`);
		const files = listChangedFiles(root, ["diff", sha]);
		if (!files.length) throw new ReviewInputError(`工作区相对 ${ref} 无差异。`);
		const packed = packPatches([git(root, ["diff", sha])], files, []);
		return {
			header: `评审范围：差异基线 ${ref}@${sha.slice(0, 10)}（工作区全部已跟踪变更，含暂存与未暂存；不含未跟踪）；${packed.summary}`,
			baseline: `${ref}@${sha.slice(0, 10)}`,
			includeStaged: true,
			includeUnstaged: true,
			includeUntracked: false,
			changedFiles: files,
			untrackedFiles: [],
			...packed.fields,
		};
	}
	if (input.includes(" ")) {
		throw new ReviewInputError(`评审目标无法解析：${input}（支持：空=当前变更 / --staged / --base <引用> / <提交引用> / <工作区文件>）`);
	}
	// 单文件 vs 提交：先文件（工作区内现存），再提交引用；策略性拒绝（越界/目录/非法参数）不回落。
	let notFound: ReviewTargetNotFound | undefined;
	const isFile = (() => {
		try {
			resolveWorkspaceFile(root, input);
			return true;
		} catch (error) {
			if (error instanceof ReviewTargetNotFound) notFound = error;
			else throw error;
			return false;
		}
	})();
	if (isFile) {
		const rel = resolveWorkspaceFile(root, input);
		const untracked = listUntracked(root).includes(rel);
		const diff = untracked ? "" : gitQuiet(root, ["diff", "HEAD", "--", rel]) ?? "";
		if (untracked) {
			const patch = untrackedPatch(root, rel);
			const packed = packPatches([patch], [], [rel]);
			return {
				header: `评审范围：基线 ${head.label}；单文件（未跟踪新文件）${rel}；${packed.summary}`,
				baseline: head.label,
				includeStaged: false,
				includeUnstaged: false,
				includeUntracked: true,
				changedFiles: [],
				untrackedFiles: [rel],
				...packed.fields,
			};
		}
		if (!diff) throw new ReviewInputError(`${rel} 相对 ${head.label} 无差异（未修改或已全部提交）；如需评审历史提交请用 /review <提交引用>。`);
		const packed = packPatches([diff], [rel], []);
		return {
			header: `评审范围：基线 ${head.label}；单文件 ${rel}（暂存+未暂存）；${packed.summary}`,
			baseline: head.label,
			includeStaged: true,
			includeUnstaged: true,
			includeUntracked: false,
			changedFiles: [rel],
			untrackedFiles: [],
			...packed.fields,
		};
	}
	const sha = resolveCommitRef(root, input);
	if (sha) {
		const files = listChangedFiles(root, ["show", sha]);
		if (!files.length) throw new ReviewInputError(`${input} 是空提交（无文件变更）。`);
		const patch = git(root, ["show", "--format=medium", sha]);
		const packed = packPatches([patch], files, []);
		return {
			header: `评审范围：指定提交 ${input}@${sha.slice(0, 10)}（${files.length} 文件；仅该提交自身变更，不含工作区）；${packed.summary}`,
			baseline: `${input}@${sha.slice(0, 10)}`,
			includeStaged: false,
			includeUnstaged: false,
			includeUntracked: false,
			changedFiles: files,
			untrackedFiles: [],
			...packed.fields,
		};
	}
	throw notFound ?? new ReviewInputError(`评审目标无法解析：${input}（不是工作区内现存文件，也不是有效提交引用）`);
}

/** 差异按文件粒度装填：整体超上限时停在被完整装入的最后一个补丁，余下文件进 omittedFiles。 */
function packPatches(patches: string[], changedFiles: string[], untrackedFiles: string[]): { fields: Pick<ReviewScope, "diffText" | "omittedFiles" | "truncated">; summary: string } {
	const kept: string[] = [];
	const omitted: string[] = [];
	let used = 0;
	for (const patch of patches) {
		const size = patch.length + 1;
		if (used + size > REVIEW_DIFF_MAX_CHARS) {
			omitted.push(patch.match(/^diff --git a\/(\S+)/m)?.[1] ?? "(未知文件)");
			continue;
		}
		kept.push(patch);
		used += size;
	}
	const diffText = kept.join("\n");
	const total = changedFiles.length + untrackedFiles.length;
	const truncated = omitted.length > 0;
	const summary = truncated
		? `差异 ${total} 文件中已读入 ${kept.length} 文件（总量超 ${REVIEW_DIFF_MAX_CHARS} 字符截断），未读入：${omitted.join("、")}`
		: `差异 ${total} 文件全量读入（${diffText.length} 字符，无截断）`;
	return { fields: { diffText, omittedFiles: omitted, truncated }, summary };
}

/* ---------------- BRD-023 验证回执（fail-open） ---------------- */

/** BRD-023 验证回执读取（fail-open）：023 未合入/无回执时返回 undefined，评审明示「未验证」。 */
export function readVerificationReceipt(config: AppConfig): string | undefined {
	const dir = path.join(config.stateDir, "tmp");
	for (const candidate of ["verify-receipt.md", "verify-receipt.json", "verify/last-receipt.md"]) {
		const file = path.join(dir, candidate);
		try {
			const raw = fs.readFileSync(file, "utf8").trim();
			if (raw) return `宿主验证回执（${candidate}）：\n${raw.slice(0, 4000)}`;
		} catch {
			/* 缺文件 → 试下一候选 */
		}
	}
	return undefined;
}

function verificationSection(config: AppConfig): string {
	const receipt = readVerificationReceipt(config);
	return receipt
		? `## 测试覆盖（宿主验证回执）\n${receipt}\n测试通过/失败/未执行以下方回执为准，不得凭 diff 推断改判。`
		: "## 测试覆盖\n无宿主验证回执（BRD-023 验证闭环未启用或未运行）——测试是否通过属**未验证**状态：测试缺口按差异推断并明确标注「未验证」，不得陈述为「测试通过」。";
}

/* ---------------- BRD-031 R1：证据等级与证据声明 ---------------- */

/**
 * 证据声明（宿主确定性生成，进报告头与评审提示）：只读评审未运行任何代码；
 * 发现按三级证据标注，运行级证明只能引用宿主验证回执。
 */
export function reviewEvidenceDeclaration(config: AppConfig): string {
	const hasReceipt = readVerificationReceipt(config) !== undefined;
	return `评审方式声明：本次评审为只读评审，评审过程未运行任何代码。每条发现必须标注证据等级（run-proven / code-pointed / inferred）；run-proven 只能引用宿主验证回执（${hasReceipt ? "本次已附回执" : "本次无回执——涉及测试状态均为未验证"}）。`;
}

/* ---------------- 评审提示（R3 输出契约） ---------------- */

export const REVIEW_FOCUS_AREAS = "业务逻辑、异常处理、并发与资源释放、兼容性、测试缺口、Pi 资源影响（低内存长驻进程、SD 写放大、事件循环阻塞）";

export function buildReviewPrompt(scope: ReviewScope, config: AppConfig): string {
	return [
		"你是独立代码评审员，在只读模式下评审宿主采集的差异。差异是评审范围的唯一权威边界：只评审下方差异涉及的文件，工作区内其他文件仅可用于查证上下文（被调方/调用方/类型定义），不得评审其本身。",
		`## 评审范围（宿主采集）\n${scope.header}\n\n### 差异\n\`\`\`diff\n${scope.diffText}\n\`\`\``,
		verificationSection(config),
		reviewEvidenceDeclaration(config),
		[
			"## 输出要求（固定结构）",
			"0. 首行给三值终态（宿主与自动化按此消费）：`结论：PASS`（完成评审且无发现或仅低风险提示）/ `结论：ISSUES`（有发现）/ `结论：BLOCKED`（无法完成评审——差异不可读、范围元数据缺失等，须说明原因）。",
			"1. 发现（按严重程度 高→中→低 排序）：每条含 `文件:行号`（以差异/文件实际内容为准，禁止虚构行号）、触发条件（什么输入/时序会触发）、后果、修复建议，且末尾必须标注证据等级：`证据：run-proven`（引用宿主验证回执的具体条目）/ `证据：code-pointed`（file:line 与触发条件构成代码证据）/ `证据：inferred`（显式声明为推断）。证据正面标准：「核实过」= 你亲自读过该 file:line 的上下文或引用了宿主回执条目；仅凭命名/结构猜测不算核实。无证据等级标注的发现视为报告缺陷；无代码指认的猜测不进发现列表（如需提及写入检查局限）。只报告有差异或文件证据支撑的发现；查证上下文后再下结论。",
			"2. 无发现（或仅有低风险提示）时输出：实际审阅范围、检查局限（差异截断/无测试回执/未运行程序等）、未验证项清单。",
			"2b. Dropped 清单（必给）：逐项列出本次未读入或未检查的文件与关注面及原因（差异截断/超出范围/上下文不足），与头部截断声明互补；确认无遗漏时写「无遗漏」。",
			`3. 评审关注面：${REVIEW_FOCUS_AREAS}。`,
			"4. 末行给结论：`评审结论：通过` / `评审结论：有 N 项发现（高 x / 中 y / 低 z）` / `评审结论：范围受限（原因）`（与首行三值对应：通过↔PASS、有发现↔ISSUES、范围受限↔BLOCKED）。",
			"5. 评审对象若为缺陷修复：检查差异或宿主回执是否提供「修复前失败」证据（failingBefore）；缺失时在测试覆盖节明示「无失败前证据」，不得据此推断修复有效。",
		].join("\n\n"),
	].join("\n\n");
}

/* ---------------- 编排：只读子会话一轮 ---------------- */

export interface CodeReviewDeps extends PiCodingAgentDeps {}
export interface CodeReviewOptions {
	signal?: AbortSignal;
	onProgress?: ProgressSink;
	createSession?: CodingSessionFactory;
}

/**
 * 一次评审 = 差异采集（workspace 锁内）→ 只读子会话一轮 → 报告（宿主范围头 + 子会话发现）。
 * 回执落盘 <stateDir>/tmp/reviews/<时间戳>.md 供后续任务引用（失败不阻断评审）。
 */
export async function runCodeReview(deps: CodeReviewDeps, arg: string, opts: CodeReviewOptions = {}): Promise<string> {
	const { config, workspace } = deps;
	if (opts.signal?.aborted || deps.authorize?.() === false) return `${ICON.stop} 评审已取消或权限已变化。`;
	return await workspace.run(async (root) => {
		let scope: ReviewScope;
		try {
			scope = collectReviewDiff(root, arg);
		} catch (error) {
			if (error instanceof ReviewInputError) return `${ICON.warn} ${error.message}`;
			return `${ICON.warn} 评审范围采集失败：${readableError(error)}`;
		}
		const reviewModel = resolveReviewModel(config, deps.runtime.modelRuntime);
		const answer = await runPiCodingTurn(deps, buildReviewPrompt(scope, config), {
			...opts,
			readOnly: true,
			...(reviewModel ? { model: reviewModel } : {}),
		});
		if (answer.status === "cancelled") return answer.text;
		if (answer.status === "timed_out") return `${scope.header}\n\n${reviewEvidenceDeclaration(config)}\n\n${ICON.warn} 评审超时已中止：${answer.text}`;
		// BRD-031 R1：报告头 = 确定性范围声明 + 证据声明（均宿主生成，不依赖模型转述）。
		const report = answer.text
			? `${scope.header}\n${reviewEvidenceDeclaration(config)}\n\n${answer.text}`
			: `${scope.header}\n${reviewEvidenceDeclaration(config)}\n\n${ICON.warn} 评审子会话未返回有效结论（检查局限：评审未能完成），请重试或缩小评审范围。`;
		saveReceipt(config, report);
		return report;
	});
}

/** 评审回执落盘（供后续任务引用；fail-open 不阻断评审）。 */
export function saveReceipt(config: AppConfig, report: string): string | undefined {
	try {
		const dir = path.join(config.stateDir, RECEIPTS_DIR);
		fs.mkdirSync(dir, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const file = path.join(dir, `review-${stamp}.md`);
		fs.writeFileSync(file, report, "utf8");
		return file;
	} catch {
		return undefined;
	}
}

/** R4：编码验证成功后按配置自动评审（review.afterCoding，缺省关）；失败仅追加一行提示，不影响编码结果。 */
export async function withPostCodingReview(deps: CodeReviewDeps, result: { status: string; text: string }, opts: CodeReviewOptions = {}): Promise<string> {
	if (!deps.config.reviewAfterCoding || result.status !== "ok") return result.text;
	try {
		const report = await runCodeReview(deps, "", { ...opts, signal: opts.signal });
		return `${result.text}\n\n---\n${ICON.agent} 代码评审（编码验证后自动触发，review.afterCoding）\n\n${report}`;
	} catch (error) {
		return `${result.text}\n\n---\n${ICON.warn} 编码后自动评审失败：${readableError(error)}`;
	}
}

/** /review 与 code_review 共用的用法文案。 */
export const REVIEW_USAGE = "用法：/review [目标]（空=当前变更；--staged=仅暂存；--base <分支|提交>=差异基线；<提交引用>=指定提交；<文件>=单文件）";

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}
/**
 * code_review 受管工具（BRD-026 R1，privileged 编码面）：主会话模型识别到「评审」意图时调用。
 * 评审本身无文件副作用（只读子会话 + 宿主采集差异），免审批——与 pi_code_agent 同注入面。
 */
export function createCodeReviewTool(run: (target: string, signal?: AbortSignal) => Promise<string>): ToolDefinition {
	const parameters = {
		type: "object",
		properties: {
			target: { type: "string", description: "Review target: empty = current changes (staged+unstaged+untracked); --staged = staged only; --base <ref> = diff baseline; <commit-ref> = specific commit; <file> = single file." },
		},
		required: [],
		// SAFETY: 纯 JSON Schema 对象，SDK 工具适配器按原样校验参数。
	} as never;
	return {
		name: "code_review",
		label: "Independent code review (read-only sub-session)",
		description: "Run an independent read-only code review in the MiniPiBot workspace: host collects the diff for the requested target (current changes / --staged / --base <ref> / <commit> / <file>), a read-only sub-session reviews it and returns severity-sorted findings with file:line, trigger, consequence and suggestion. Use when the user asks to review/评审 current changes, a commit, a baseline diff or a file. Applying suggested fixes is a separate coding task (pi_code_agent).",
		promptGuidelines: [
			"用户要求审查当前变更/指定提交/基线差异/单文件时调用 code_review；target 按目标填写（空=当前变更）。",
			"评审报告只读不改代码：把发现转述给用户；落地修复需另起 pi_code_agent 编码任务。",
		],
		parameters,
		async execute(_toolCallId: string, params: unknown, signal: AbortSignal | undefined) {
			const target = String((params as { target?: unknown }).target ?? "").trim();
			try {
				return textResult(await run(target, signal));
			} catch (error) {
				return textResult(`${ICON.warn} ${readableError(error)}`);
			}
		},
		// SAFETY: 工具对象为字面量（name/label/description/parameters/execute），结构与 SDK ToolDefinition 契约一致。
	} satisfies ToolDefinition;
}
