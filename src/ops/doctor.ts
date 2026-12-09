import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { platformId } from "../infra/platform.ts";
import { gatewayDoctorChecks } from "../gateway/doctor.ts";
import { isPidAlive, SERVICE_NAME, systemctlCapture } from "./service.ts";
import { cmpVersion, doctorExitCode, type CheckStatus, type DoctorCheck, type DoctorContext } from "./doctor-types.ts";
import { adminAndApprovalDoctorChecks, configAndAccessDoctorChecks, defaultModelProbe, modelDoctorChecks } from "./doctor-models.ts";
import { permissionChecks, platformDoctorChecks, platformLine, serviceStatusCheck } from "./doctor-platform.ts";
import { appVersionDoctorCheck, runtimeHealthChecks, selfRepairChecks } from "./doctor-runtime.ts";
import { runToolAuditQuery, toolsDoctorChecks, type ToolAuditQueryResult } from "./doctor-tools.ts";
import { claudeSdkDoctorChecks } from "./doctor-claude.ts";

export { doctorExitCode, platformLine, runToolAuditQuery };
export type { CheckStatus, DoctorCheck, DoctorContext, ToolAuditQueryResult };

/**
 * minipibot doctor —— 环境与运行状态体检编排入口：
 * Node 版本 / 状态目录与权限 / 模型配置与可用性 / 企微凭据 / 平台与沙箱 /
 * 服务运行状态 / jobs.json / 磁盘空间与体积 / 日志错误 / 自修与 Gateway。
 */
export async function runDoctor(
	config: AppConfig,
	opts: { fix?: boolean; ctx?: Partial<DoctorContext>; /** BRD-008 AC-1：--tools 输出工具目录状态矩阵。 */ tools?: boolean } = {},
): Promise<DoctorCheck[]> {
	const ctx: DoctorContext = {
		env: process.env,
		platform: platformId(),
		nodeVersion: process.versions.node,
		now: new Date(),
		pidAlive: isPidAlive,
		exists: (p) => fs.existsSync(p),
		statfs: (p) => {
			const s = fs.statfsSync(p);
			return { bsize: s.bsize, bavail: s.bavail };
		},
		readText: (p) => fs.readFileSync(p, "utf8"),
		systemdActive: () => {
			const r = systemctlCapture(["is-active", SERVICE_NAME], platformId());
			if (r.status !== 0) return null;
			const s = r.stdout.trim();
			return s === "active" || s === "inactive" || s === "failed" ? s : null;
		},
		modelProbe: defaultModelProbe,
		...opts.ctx,
	};
	const checks: DoctorCheck[] = [];

	if (opts.tools) checks.push(...(await toolsDoctorChecks(config)));

	if (cmpVersion(ctx.nodeVersion, 22, 19) < 0) {
		checks.push({
			id: "node", label: "Node 版本", status: "error",
			detail: `v${ctx.nodeVersion} < 要求的 v22.19（strip-types 需要）`,
			suggestion: "安装 Node 24 LTS（NodeSource；Pi 上勿用系统自带 apt Node）",
		});
	} else {
		checks.push({ id: "node", label: "Node 版本", status: "ok", detail: `v${ctx.nodeVersion} ≥ v22.19` });
	}

	// ---- 状态目录（--fix 时最先执行，后续检查受益） ----
	const wantedDirs = [config.stateDir, config.agentDir, path.join(config.stateDir, "logs"), path.join(config.stateDir, "memories"), config.tmpDir, config.extensionsDir];
	const missing = wantedDirs.filter((d) => !ctx.exists(d));
	const dirsCheck: DoctorCheck = missing.length === 0
		? { id: "dirs", label: "状态目录", status: "ok", detail: wantedDirs.join("、") }
		: {
			id: "dirs", label: "状态目录", status: "warn",
			detail: `缺失: ${missing.join(", ")}`,
			fix: () => {
				for (const d of missing) fs.mkdirSync(d, { recursive: true });
				return `创建 ${missing.join(", ")}`;
			},
		};
	if (opts.fix && dirsCheck.fix) dirsCheck.fixedNote = dirsCheck.fix();
	checks.push(dirsCheck);

	checks.push(...(await modelDoctorChecks(config, ctx)));
	checks.push(...configAndAccessDoctorChecks(config));
	checks.push(...platformDoctorChecks(config, ctx));
	checks.push(serviceStatusCheck(config, ctx));
	checks.push(...runtimeHealthChecks(config, ctx));
	checks.push(permissionChecks(config, ctx));
	checks.push(appVersionDoctorCheck(config));
	checks.push(...adminAndApprovalDoctorChecks(config));
	checks.push(...selfRepairChecks(config, ctx));
	checks.push(...gatewayDoctorChecks(config));
	checks.push(...claudeSdkDoctorChecks(config, ctx));

	if (opts.fix) {
		for (const c of checks) {
			if (c.fix && !c.fixedNote) c.fixedNote = c.fix();
		}
	}
	return checks;
}
