import fs from "node:fs";
import path from "node:path";

/**
 * BRD-059 R5：评审器校准（check-the-checker）——**对本仓自己的评审回执做体检**。
 *
 * 材料里的判据很直接：放行一切的 Reviewer 是废品，吹毛求疵编造假问题的 Reviewer 更可怕
 * （会把主 Agent 的预算全耗在讨好裁判上）。上线前该拿已知答案跑一遍，统计漏报与臆造。
 *
 * 本仓库能诚实做的那一半（且**零模型调用**）：评审回执已按 BRD-026 落盘在
 * `<stateDir>/tmp/reviews/`，每份都带着评审契约要求的结构（首行三值结论、证据等级标注、
 * Dropped 清单、末行「评审结论」）。于是可以**用真实历史回执**统计「报告缺陷率」：
 * - 缺证据等级标注的发现（契约要求：无标注即报告缺陷）
 * - 缺 `文件:行号` 指认的发现（材料说的"编造"最典型的形态）
 * - 缺 Dropped 清单 / 首末行结论不一致（结构性缺陷）
 *
 * 另一半（拿已知正确结果跑漏报率）需要重放历史变更 + 模型调用，属人工触发的高成本面，
 * 本模块**不做**，只给出「哪些回执值得人工复核」的清单。全部只读，不改任何状态。
 */

export interface ReviewReceiptAudit {
	/** 回执文件名（不含目录） */
	file: string;
	bytes: number;
	mtimeMs: number;
	/** 首行三值结论（缺失 = undefined） */
	verdict?: "PASS" | "ISSUES" | "BLOCKED";
	/** 末行「评审结论」是否与首行一致 */
	verdictConsistent: boolean;
	/** 发现的条数（按列表行计） */
	findings: number;
	/** 缺证据等级标注的发现数 */
	missingEvidence: number;
	/** 缺 file:line 指认的发现数 */
	missingLocation: number;
	/** 是否有 Dropped 清单 */
	hasDroppedList: boolean;
	/** 结构性缺陷汇总（空 = 契约合规） */
	defects: string[];
}

export interface ReviewAuditReport {
	dir: string;
	total: number;
	compliant: number;
	receipts: ReviewReceiptAudit[];
	/** 建议人工复核的回执（缺陷最多者优先） */
	needsAttention: string[];
}

const FINDING_LINE = /^\s*(?:[-*]|\d+[.)])\s+/;
const HAS_LOCATION = /[\w./-]+\.\w{1,8}:\d+/;
const HAS_EVIDENCE = /证据\s*[:：]\s*(?:run-proven|code-pointed|inferred)/;

function parseReceipt(file: string, text: string, mtimeMs: number): ReviewReceiptAudit {
	const lines = text.split("\n");
	const verdictLine = lines.find((line) => /结论\s*[:：]\s*(PASS|ISSUES|BLOCKED)/.test(line)) ?? "";
	const verdict = /PASS/.test(verdictLine) ? "PASS" : /ISSUES/.test(verdictLine) ? "ISSUES" : /BLOCKED/.test(verdictLine) ? "BLOCKED" : undefined;
	const tail = [...lines].reverse().find((line) => /评审结论\s*[:：]/.test(line)) ?? "";
	const tailVerdict = /范围受限|BLOCKED/.test(tail) ? "BLOCKED" : /通过|PASS/.test(tail) ? "PASS" : /有\s*\d+\s*项发现|ISSUES/.test(tail) ? "ISSUES" : undefined;
	// 只统计「发现」小节内的列表行：出现「Dropped」或「局限」标题即结束
	let inFindings = false;
	let findings = 0;
	let missingEvidence = 0;
	let missingLocation = 0;
	for (const line of lines) {
		if (/^\s*#{1,6}\s/.test(line) || /^[0-9]+[.)]\s*\S/.test(line)) {
			if (/发现|findings/i.test(line)) { inFindings = true; continue; }
			if (/dropped|局限|未验证|审阅范围/i.test(line)) { inFindings = false; continue; }
		}
		if (!inFindings) continue;
		if (!FINDING_LINE.test(line)) continue;
		findings += 1;
		if (!HAS_EVIDENCE.test(line)) missingEvidence += 1;
		if (!HAS_LOCATION.test(line)) missingLocation += 1;
	}
	const hasDroppedList = /dropped/i.test(text);
	const defects: string[] = [];
	if (!verdict) defects.push("缺首行三值结论（PASS/ISSUES/BLOCKED）");
	else if (tailVerdict && tailVerdict !== verdict) defects.push(`首末行结论不一致（${verdict} vs ${tailVerdict}）`);
	if (findings > 0 && missingEvidence > 0) defects.push(`${missingEvidence}/${findings} 条发现缺证据等级标注`);
	if (findings > 0 && missingLocation > 0) defects.push(`${missingLocation}/${findings} 条发现缺 文件:行号 指认`);
	if (!hasDroppedList) defects.push("缺 Dropped 清单");
	return {
		file,
		bytes: Buffer.byteLength(text, "utf8"),
		mtimeMs,
		...(verdict ? { verdict } : {}),
		verdictConsistent: verdict !== undefined && (tailVerdict === undefined || tailVerdict === verdict),
		findings,
		missingEvidence,
		missingLocation,
		hasDroppedList,
		defects,
	};
}

/** 扫描评审回执目录并统计契约合规性（只读；目录不存在返回空报告）。 */
export function auditReviewReceipts(stateDir: string, opts: { limit?: number } = {}): ReviewAuditReport {
	const dir = path.join(stateDir, "tmp", "reviews");
	const limit = Math.max(1, opts.limit ?? 50);
	let files: string[];
	try {
		files = fs.readdirSync(dir).filter((name) => name.endsWith(".md")).map((name) => path.join(dir, name));
	} catch {
		return { dir, total: 0, compliant: 0, receipts: [], needsAttention: [] };
	}
	const receipts: ReviewReceiptAudit[] = [];
	for (const file of files) {
		try {
			const stat = fs.statSync(file);
			const text = fs.readFileSync(file, "utf8");
			receipts.push(parseReceipt(path.basename(file), text, stat.mtimeMs));
		} catch {
			/* 单份损坏：跳过（不阻塞整体体检） */
		}
	}
	receipts.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const selected = receipts.slice(0, limit);
	const compliant = selected.filter((receipt) => receipt.defects.length === 0).length;
	const needsAttention = [...selected]
		.filter((receipt) => receipt.defects.length > 0)
		.sort((a, b) => b.defects.length - a.defects.length)
		.slice(0, 5)
		.map((receipt) => receipt.file);
	return { dir, total: receipts.length, compliant, receipts: selected, needsAttention };
}
