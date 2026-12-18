import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { writeJsonAtomic } from "../config/config-files.ts";
import { ToolResultStore } from "../infra/tool-results.ts";
import { computeChangeDigest, type VerifyReport } from "./project-verify.ts";

const exec = promisify(execFile);
const LIMIT = 64 * 1024;

interface ReviewBaseline {
	head: string;
	index: string;
}

interface ReviewReceipt {
	baseline: ReviewBaseline;
	workspace: string;
	digest: string;
	setDigest: string;
	source: VerifyReport["source"];
	callId: string;
	acceptance: VerifyReport["acceptance"];
	checks: Array<Pick<VerifyReport["checks"][number], "specId" | "cmd" | "terminal" | "exitCode">>;
}

/** 评审默认视图含暂存内容，HEAD 和 Git 索引都要与验证时匹配。 */
export async function captureReviewBaseline(root: string): Promise<ReviewBaseline | undefined> {
	const options = {
		cwd: root, timeout: 4000, maxBuffer: 1024 * 1024,
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
	};
	try {
		const [head, index] = await Promise.all([
			exec("git", ["rev-parse", "--verify", "HEAD"], options),
			exec("git", ["ls-files", "--stage", "-z"], options),
		]);
		return { head: head.stdout.trim(), index: createHash("sha256").update(index.stdout).digest("hex") };
	} catch {
		return undefined;
	}
}

function receiptPath(stateDir: string, root: string, chatKey: string): string {
	const key = createHash("sha256").update(JSON.stringify([chatKey, root])).digest("hex");
	return path.join(stateDir, "tmp", "verify", `${key}.json`);
}

export async function saveVerificationEvidence(stateDir: string, chatKey: string, report: VerifyReport, baseline: ReviewBaseline | undefined): Promise<void> {
	if (!baseline || !report.callId || !report.checks.length || report.digestTruncated || !/^[0-9a-f]{64}$/.test(report.digest)) return;
	try {
		const root = await fs.realpath(report.workspaceRoot);
		const current = await captureReviewBaseline(root);
		if (!current || current.head !== baseline.head || current.index !== baseline.index) return;
		const receipt: ReviewReceipt = {
			baseline, workspace: root, digest: report.digest, setDigest: report.setDigest, acceptance: report.acceptance,
			source: report.source, callId: report.callId,
			checks: report.checks.map(({ specId, cmd, terminal, exitCode }) => ({ specId, cmd: cmd.slice(0, 1000), terminal, exitCode })),
		};
		const raw = JSON.stringify(receipt);
		if (Buffer.byteLength(raw) > LIMIT) return;
		const results = new ToolResultStore({ stateDir });
		writeJsonAtomic(receiptPath(stateDir, root, chatKey), {
			receipt: raw, signature: results.signMetadata("review-receipt", chatKey, raw),
		});
	} catch {
		// 评审回执是宿主验收结果的派生索引，写入失败时评审标为未验证。
	}
}

export async function readVerificationReceipt(stateDir: string, workspace: string, chatKey: string): Promise<string | undefined> {
	try {
		const root = await fs.realpath(workspace);
		const baseline = await captureReviewBaseline(root);
		if (!baseline) return;
		const file = receiptPath(stateDir, root, chatKey);
		if ((await fs.stat(file)).size > 2 * LIMIT) return;
		const envelope = JSON.parse(await fs.readFile(file, "utf8")) as { receipt?: string; signature?: string };
		if (typeof envelope.receipt !== "string" || typeof envelope.signature !== "string") return;
		const results = new ToolResultStore({ stateDir });
		if (!results.verifyMetadata("review-receipt", chatKey, envelope.receipt, envelope.signature)) return;
		const receipt = JSON.parse(envelope.receipt) as ReviewReceipt;
		if (receipt.workspace !== root || receipt.baseline.head !== baseline.head || receipt.baseline.index !== baseline.index) return;
		const change = await computeChangeDigest(root);
		if (change.truncated || change.digest !== receipt.digest) return;
		return [
			`宿主验证回执 ${receipt.callId}（${receipt.acceptance}，来源 ${receipt.source}）`,
			`基线 ${baseline.head}，检查集 ${receipt.setDigest}，工作区摘要 ${receipt.digest}`,
			...receipt.checks.map((check) => `- ${check.specId} · ${check.terminal} · exit=${check.exitCode ?? "无"} · ${check.cmd}`),
		].join("\n").slice(0, 4000);
	} catch {
		return undefined;
	}
}
