import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AppConfig } from "../../config/config.ts";
import type { ChatRouter } from "../router.ts";
import type { ApprovalGate } from "../approval.ts";
import type { CodingBashGate } from "../../../tools/pi-coding.ts";
import type { HostRun } from "../../ops/self-repair-git.ts";
import type { GovernanceStore, IssueStore, ResolvedProject } from "../../ops/self-repair-store.ts";
import type { GateStep } from "./gate.ts";
import type { SelfReflection } from "./reflection.ts";

/**
 * BRD-012 受控自修流水线类型与常量定义。
 */

export const MAX_REPAIRS_KEPT = 10;
export const MIN_DISK_MB = 200;
export const GATE_RETRIES = 2;

export type RepairStatus =
	| "analyzing" | "fixing" | "gating" | "pending-approval"
	| "installing" | "delivered" | "failed" | "cancelled";

export interface RepairRecord {
	id: string;
	issueId?: string;
	/** 直接描述问题发起（无 Issue）时的原文。 */
	description?: string;
	chatKey: string;
	owner: string;
	project: string;
	repoDir: string;
	worktreeDir: string;
	branch: string;
	baseCommit: string;
	status: RepairStatus;
	gateSteps?: GateStep[];
	redlineHighRisk?: string[];
	targetTestFiles?: string[];
	/** BRD-035 R8：修复前失败证据（探针命令 + 关键输出 ≤10 行，脱敏）；缺字段 = 未采集（fail-open）。 */
	failingBefore?: string;
	patchOnly: boolean;
	spentMs: number;
	budgetMs: number;
	createdAt: number;
	updatedAt: number;
	reason?: string;
}

export type RepairPhaseRunner = (
	stage: "analyze" | "fix" | "fix-retry",
	ctx: {
		record: RepairRecord;
		project: ResolvedProject;
		plan?: string;
		failureExcerpt?: string;
		signal: AbortSignal;
		remainingMs?: number;
	},
) => Promise<{ text: string; failed?: boolean; stopped?: boolean }>;

export interface SelfRepairDeps {
	config: AppConfig;
	runtime: { modelRuntime: ModelRuntime; model: unknown };
	approvalGate: ApprovalGate;
	getRouter: () => ChatRouter;
	/** 管理员推送（serve 实现 admin-broadcast 解析）。 */
	push: (chatKey: string, text: string) => Promise<void> | void;
	/** 受控重启（serve 的 opsDeps.restart 闭包）。 */
	restart: () => void;
	/** 受控重启前延迟（默认 2000ms，留出 /approve 回执送达窗口；测试可传 0）。 */
	restartDelayMs?: number;
	/** 通道健康（重启后验收用；离线模式返回固定文案）。 */
	platformHealth?: () => string;
	bashGateFor?: (chatKey: string, fromUserid: string) => CodingBashGate | undefined;
	/** 活跃编码工作单存在时拒绝启动修复（Pi 2GB 构建互斥）。 */
	codingBusy?: () => boolean;
	/** 测试注入。 */
	runPhase?: RepairPhaseRunner;
	run?: HostRun;
	issues?: IssueStore;
	governance?: GovernanceStore;
	reflection?: SelfReflection;
	now?: () => number;
}
