/**
 * BRD-022：Claude Agent SDK 体检项——依赖在位性、平台原生二进制匹配、逃生舱态、门禁开关态。
 * claude 接入是可选能力：依赖缺失降 warn（不进 exit 3），开关态与逃生舱为 info/ok 呈现。
 */
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { CLAUDE_AGENT_SDK_PACKAGE } from "../infra/sdk.ts";
import { platformId } from "../infra/platform.ts";
import type { DoctorCheck, DoctorContext } from "./doctor-types.ts";
import { describeDualClaudeEnv } from "./orca-status.ts";
import { readBridgeState } from "./orca-bridge.ts";

export function claudeSdkDoctorChecks(config: AppConfig, ctx: DoctorContext): DoctorCheck[] {
	const gateOn = ctx.env.MINIPIBOT_CLAUDE_GATE === "1";
	const checks: DoctorCheck[] = [];
	// SDK 依赖在位：私有运行时（二进制部署，deploy/pi-runtime.json 随 /update 装载）或源码部署 node_modules。
	const runtimeRoot = path.join(config.stateDir, "runtime", "current", "node_modules");
	const repoRoot = path.join(config.repoDir, "node_modules");
	const sdkPresent = ctx.exists(path.join(runtimeRoot, CLAUDE_AGENT_SDK_PACKAGE)) || ctx.exists(path.join(repoRoot, CLAUDE_AGENT_SDK_PACKAGE));
	// 平台原生二进制 optional dep（npm os/arch 命名与 platformId 对齐：darwin/linux/win32）。
	const binaryPkg = `${CLAUDE_AGENT_SDK_PACKAGE}-${platformId()}-${process.arch}`;
	const binaryPresent = ctx.exists(path.join(runtimeRoot, binaryPkg)) || ctx.exists(path.join(repoRoot, binaryPkg));
	if (!sdkPresent) {
		checks.push({
			id: "claude-sdk", label: "Claude Agent SDK", status: "warn",
			detail: "SDK 未安装（私有运行时与 node_modules 均无）——/code claude 与 claude_code 将报清晰错误（fail-open，不影响其余功能）",
			suggestion: "源码部署执行 npm ci；二进制部署执行 minipibot pi install（BRD-022 随私有运行时装载）",
		});
	} else if (!binaryPresent) {
		checks.push({
			id: "claude-sdk", label: "Claude Agent SDK", status: "warn",
			detail: `SDK 在位但平台原生二进制缺失（${binaryPkg}）——调用时 SDK 会抛 Native CLI binary not found`,
			suggestion: "重装依赖（npm ci / pi install）；或设置 MINIPIBOT_CODING_CLAUDE_BIN 指向独立安装的 claude（pathToClaudeCodeExecutable 逃生舱）",
		});
	} else {
		checks.push({ id: "claude-sdk", label: "Claude Agent SDK", status: "ok", detail: `${CLAUDE_AGENT_SDK_PACKAGE} + 平台二进制（${binaryPkg}）在位` });
	}
	// 逃生舱（R1）：MINIPIBOT_CODING_CLAUDE_BIN → pathToClaudeCodeExecutable。
	const escapeHatch = ctx.env.MINIPIBOT_CODING_CLAUDE_BIN;
	if (escapeHatch) {
		const escapeOk = ctx.exists(escapeHatch);
		checks.push({
			id: "claude-sdk-escape", label: "claude 逃生舱", status: escapeOk ? "ok" : "warn",
			detail: escapeOk ? `MINIPIBOT_CODING_CLAUDE_BIN=${escapeHatch}（覆盖 SDK 捆绑二进制）` : `MINIPIBOT_CODING_CLAUDE_BIN 指向不存在的路径（${escapeHatch}）`,
		});
	}
	// 门禁开关态（R4/D5）：默认 allowedTools 预授权（已知边界）；=1 接入宿主门禁链。
	checks.push({
		id: "claude-gate", label: "claude 门禁", status: "ok",
		detail: gateOn
			? "MINIPIBOT_CLAUDE_GATE=1：子 claude 的 Bash 过宿主门禁链（敏感/硬拒先行不可放行 → 只读/白名单放行 → 其余 fail-closed 拒）"
			: "默认：Bash 经 allowedTools 预授权（既有已知边界——设 MINIPIBOT_CLAUDE_GATE=1 接入宿主门禁链）",
	});
	// BRD-034：引擎交互澄清（ask_user）配置态（R6 体检）。
	const waitMinutes = Math.round(config.clarifyWaitMs / 60_000);
	checks.push({
		id: "claude-clarify", label: "claude 交互澄清", status: "ok",
		detail: `ask_user 卡片：同步等待 ${waitMinutes} 分钟/题（MINIPIBOT_CLARIFY_WAIT_MS）· 并发槽 ${config.clarifyWaitSlots} · 单轮额度 ${config.clarifyMaxPerRun}；卡片直推需企微单聊推送通道（终端形态内联呈现，离线形态不注入）`,
	});
	// BRD-039 R6 + BRD-041 R7：启用 Orca 桥时披露双 Claude 环境差异与桥健康三态（只读检查，不读密钥值）。
	if (config.orca.bridgeEnabled) {
		checks.push({
			id: "dual-claude-env", label: "双 Claude 环境差异", status: "info",
			detail: describeDualClaudeEnv(config.stateDir, ctx.exists).join("；"),
		});
		const diag = readBridgeState(config.stateDir).diag;
		checks.push({
			id: "orca-bridge-health", label: "Orca 推送桥健康",
			status: diag?.health === "quiet" || (diag?.deadLetterCount ?? 0) > 0 ? "warn" : "ok",
			detail: `状态=${diag?.health ?? "待首轮"} · 最近推送成功=${diag?.lastPushOkAt ?? "无"} · 死信=${diag?.deadLetterCount ?? 0}${diag?.lastPushError ? ` · 最近错误=${diag.lastPushError}` : ""}`,
		});
	}
	return checks;
}
