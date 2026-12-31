import { readableError } from "../infra/error-message.ts";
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
import { orcaDoctorChecks } from "./doctor-orca.ts";
import { easeDoctorChecks } from "./doctor-ease.ts";
import { swarmDoctorChecks } from "./doctor-swarm.ts";
import { memoryDoctorChecks } from "./doctor-memory.ts";
import { trashDoctorChecks } from "../infra/trash.ts";
import { resolveExecutable } from "../infra/platform.ts";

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
	checks.push(...acpEnginesDoctorChecks(config));
	// BRD-043 R1：orca 体检组（未启用 → info 单行零打扰；CLI 候选探测/版本自检/数据根/serve 可达）。
	checks.push(...(await orcaDoctorChecks(config)));
	// BRD-052 R8：ease 体检组（未启用 → info 单行；CLI 候选/-V 自检/服务端可达/登录态分型）。
	checks.push(...(await easeDoctorChecks(config)));
	// BRD-053 R8：swarm 出站协同桥体检组（未启用 → info 单行；url/tokenEnv/TLS/技能漂移/hub 连通）。
	checks.push(...(await swarmDoctorChecks(config)));
	// BRD-054：内存预算守卫体检组（off → info 单行；on → 水位配置/实时压力/cgroup MemoryMax 对照）。
	checks.push(...memoryDoctorChecks(config, ctx));
	// UC-010（001-trash-mechanism）：trash 可观测体检组——off 态 info 单行「未启用」（BR-020
	// 关闭态披露，合法稳态不误报）；on 态根可写性 / EXDEV 同卷预检（BR-010，跨卷 warn 提示
	// 复制回退降级）/ 保留期与容量护栏参数展示（BR-019）。
	// 用例文档：docs/domains/002-reversible-deletion/usecases/003-restore-observability/usecase.md
	checks.push(...(await trashDoctorChecks({ stateDir: config.stateDir, config: config.delete.trash })));

	if (opts.fix) {
		for (const c of checks) {
			if (c.fix && !c.fixedNote) c.fixedNote = c.fix();
		}
	}
	return checks;
}

/** ACP 外部编码代理体检：校验 config.json acp.engines 配置的可执行文件是否存在且可执行。 */
export function acpEnginesDoctorChecks(config: AppConfig): DoctorCheck[] {
	const engines = config.acpEngines ?? {};
	const entries = Object.entries(engines);
	if (!entries.length) {
		return [{ id: "acp-engines", label: "ACP 编码代理", status: "info", detail: "未配置（可用 minipibot setup acp add agy / codex 添加）" }];
	}
	const checks: DoctorCheck[] = [];
	for (const [name, entry] of entries) {
		let ok = false;
		let reason = "";
		try {
			const resolved = resolveExecutable(entry.command);
			fs.accessSync(resolved.cmd, fs.constants.X_OK);
			ok = true;
		} catch (err) {
			reason = readableError(err);
		}
		if (ok) {
			checks.push({
				id: `acp-engine-${name}`,
				label: `ACP 引擎 ${name}`,
				status: "ok",
				detail: `${entry.protocol} · ${entry.command}${entry.args.length ? ` ${entry.args.join(" ")}` : ""}（home=${entry.homeMode ?? "isolated"}）`,
			});
		} else {
			checks.push({
				id: `acp-engine-${name}`,
				label: `ACP 引擎 ${name}`,
				status: "error",
				detail: `可执行文件不可用：${entry.command}（${reason}）`,
				suggestion: `确认已安装并通过 minipibot setup acp add ${name} --command <路径> 修正路径`,
			});
		}
	}
	return checks;
}
