import { readableError } from "../infra/error-message.ts";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { parseLegacyYamlObject } from "../config/config-files.ts";
import { MAX_LOG_BYTES } from "../infra/logger.ts";
import { tscBinName } from "../infra/platform.ts";
import { readAppVersion } from "./ops.ts";
import { readRecoveryStatus } from "./recovery.ts";
import { loadProjects, readTransaction, validateProjectRepo } from "./self-repair-store.ts";
import { collectTmpUsage } from "./tmp-cleanup.ts";
import { dirSize, mb, type CheckStatus, type DoctorCheck, type DoctorContext } from "./doctor-types.ts";

/** jobs.json、磁盘空间与体积、最近 24h 日志错误、崩溃恢复记录体检。 */
export function runtimeHealthChecks(config: AppConfig, ctx: DoctorContext): DoctorCheck[] {
	const checks: DoctorCheck[] = [];
	// ---- jobs.json（兼容读旧 jobs.yaml）----
	try {
		let jobsPath = path.join(config.stateDir, "jobs.json");
		if (!ctx.exists(jobsPath) && ctx.exists(path.join(config.stateDir, "jobs.yaml"))) {
			jobsPath = path.join(config.stateDir, "jobs.yaml");
		}
		const raw = ctx.readText(jobsPath);
		const parsed = (jobsPath.endsWith(".json") ? JSON.parse(raw) : parseLegacyYamlObject(raw)) as { jobs?: unknown[] };
		const jobs = parsed.jobs ?? [];
		const valid = jobs.filter(
			(j) =>
				!!j && typeof j === "object"
				&& typeof (j as { name?: unknown }).name === "string"
				&& typeof (j as { prompt?: unknown }).prompt === "string"
				&& typeof (j as { intervalMs?: unknown }).intervalMs === "number"
				&& (j as { intervalMs: number }).intervalMs > 0,
		).length;
		const invalid = jobs.length - valid;
		if (jobs.length === 0) {
			checks.push({ id: "jobs", label: "定时任务", status: "info", detail: "jobs.json 无任务" });
		} else if (invalid > 0) {
			checks.push({
				id: "jobs", label: "定时任务", status: "warn",
				detail: `${valid} 条有效，${invalid} 条无效（被忽略）`,
				suggestion: "检查 name/prompt/intervalMs 字段类型与 intervalMs > 0",
			});
		} else {
			checks.push({ id: "jobs", label: "定时任务", status: "ok", detail: `${valid} 条任务已配置` });
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			checks.push({ id: "jobs", label: "定时任务", status: "info", detail: "未配置 jobs.json（setup job add 添加）" });
		} else {
			checks.push({
				id: "jobs", label: "定时任务", status: "error",
				detail: `jobs.json 解析失败: ${readableError(err)}`,
				suggestion: "修正 JSON 语法",
			});
		}
	}

	// ---- 磁盘与体积 ----
	try {
		const { bsize, bavail } = ctx.statfs(config.stateDir);
		const free = bsize * bavail;
		const logsSize = dirSize(path.join(config.stateDir, "logs"));
		const sessionsSize = dirSize(path.join(config.stateDir, "sessions"));
		const details = [`磁盘可用 ${mb(free)}`, `logs ${mb(logsSize)}（上限 ${mb(MAX_LOG_BYTES * 3)}）`, `sessions ${mb(sessionsSize)}`];
		let status: CheckStatus = "ok";
		let suggestion: string | undefined;
		if (free < 50 * 1024 * 1024) {
			status = "error";
			suggestion = "磁盘即将耗尽：清理日志/旧会话或扩容；SD 卡写满会损坏服务";
		} else if (free < 200 * 1024 * 1024) {
			status = "warn";
			suggestion = "空间偏低，建议清理 state/logs 与旧 sessions";
		}
		if (logsSize > MAX_LOG_BYTES * 3) {
			status = status === "error" ? status : "warn";
			suggestion ??= `logs 超出轮转上限（${mb(logsSize)}），检查是否有外部文件混入`;
		}
		checks.push({ id: "disk", label: "磁盘与体积", status, detail: details.join("；"), suggestion });
	} catch {
		checks.push({ id: "disk", label: "磁盘与体积", status: "warn", detail: "无法读取文件系统统计", suggestion: "确认 state 目录挂载正常" });
	}

	// ---- tmp 临时目录（BRD-018 F4：占用/最老条目年龄/容量护栏余量——观测不动盘） ----
	try {
		const usage = collectTmpUsage(config.tmpDir);
		const nowMs = ctx.now.getTime();
		const oldestDays = usage.oldestMs ? (nowMs - usage.oldestMs) / 86400_000 : 0;
		const details = [`占用 ${mb(usage.totalBytes)}`, `${usage.leafCount} 个文件`, usage.oldestMs ? `最老条目 ${oldestDays.toFixed(1)} 天` : "无条目"];
		const maxMib = config.tmpCleanup.maxTotalMiB;
		if (maxMib > 0) details.push(`容量护栏 ${maxMib} MiB 已用 ${Math.round((usage.totalBytes / (maxMib * 1048576)) * 100)}%`);
		let tmpStatus: CheckStatus = "ok";
		let tmpSuggestion: string | undefined;
		if (maxMib > 0 && usage.totalBytes > maxMib * 1048576) {
			tmpStatus = "warn";
			tmpSuggestion = `tmp 超出容量护栏（${mb(usage.totalBytes)} > ${maxMib} MiB）：等待每日低峰清扫或运行 minipibot tmp clean --yes`;
		} else if (config.tmpCleanup.enabled && usage.oldestMs && oldestDays > config.tmpCleanup.olderThanDays + 2) {
			tmpStatus = "warn";
			tmpSuggestion = `tmp 存在超龄条目（${oldestDays.toFixed(1)} 天 > 保留期 ${config.tmpCleanup.olderThanDays} 天 + 余量）：检查每日清扫是否正常运行（服务是否常驻、tmp.hour 是否已过）`;
		}
		checks.push({ id: "tmp", label: "临时目录", status: tmpStatus, detail: details.join("；"), suggestion: tmpSuggestion });
	} catch {
		checks.push({ id: "tmp", label: "临时目录", status: "info", detail: "tmp 目录不可读（启动时会自动创建）" });
	}

	// ---- 最近日志错误 ----
	try {
		const raw = ctx.readText(path.join(config.stateDir, "logs", "minipibot.log"));
		const lines = raw.split("\n").filter(Boolean).slice(-500);
		const cutoff = ctx.now.getTime() - 24 * 60 * 60 * 1000;
		const errors = lines.filter((l) => {
			const m = l.match(/^(\S+) \[ERROR\]/);
			// 捕获组必参与，非空匹配时恒有定义；undefined 分支 false 与原 Date.parse(undefined)→NaN 比较结果一致。
			return m !== null && m[1] !== undefined && Date.parse(m[1]) >= cutoff;
		});
		if (errors.length === 0) {
			checks.push({ id: "logs", label: "最近日志", status: "ok", detail: "近 24h 无 ERROR" });
		} else {
			checks.push({
				id: "logs", label: "最近日志", status: "warn",
				detail: `近 24h ${errors.length} 条 ERROR，最后一条: ${errors.at(-1)!.slice(0, 160)}`,
				suggestion: "结合 detail 与 AGENTS.md「通道/部署」章节定位",
			});
		}
	} catch {
		checks.push({ id: "logs", label: "最近日志", status: "info", detail: "暂无日志文件" });
	}

	const recovery = readRecoveryStatus(config, { pidAlive: ctx.pidAlive });
	checks.push({
		id: "recovery", label: "崩溃恢复",
		status: recovery?.uncleanCount ? "warn" : "ok",
		detail: recovery
			? `记录 ${recovery.runCount} 次运行，未正常收尾 ${recovery.uncleanCount} 次；最近状态 ${recovery.lastRun?.kind ?? "未知"}（原因需查系统日志）`
			: "暂无服务运行记录",
	});
	return checks;
}

export function appVersionDoctorCheck(config: AppConfig): DoctorCheck {
	return { id: "app-version", label: "应用版本", status: "info", detail: readAppVersion(config.repoDir) };
}

/** BRD-012 R8/D5：自修能力体检（tsc 就绪、注册项目健康、残留事务单）。 */
export function selfRepairChecks(config: AppConfig, ctx: DoctorContext): DoctorCheck[] {
	const out: DoctorCheck[] = [];
	const sr = config.selfRepair;
	if (!sr.enabled) {
		out.push({ id: "self-repair", label: "自修闭环", status: "info", detail: "未启用（MINIPIBOT_SELF_REPAIR=1 开启；启用需企微通道 + 审批模式 + devDependencies 就绪）" });
		return out;
	}
	const tscBin = path.join(config.repoDir, "node_modules", ".bin", tscBinName(ctx.platform === "win32" ? "win32" : undefined));
	const tscReady = ctx.exists(tscBin);
	out.push({
		id: "self-repair", label: "自修闭环", status: tscReady ? "ok" : "warn",
		detail: tscReady
			? `已启用；applyMode=${sr.selfApplyMode}；devDependencies 就绪（tsc 可用）；bootTimeout=${sr.bootTimeoutS}s；每日配额 ${sr.dailyQuota}`
			: `已启用（applyMode=${sr.selfApplyMode}），但源码目录缺 typescript（npm ci --omit=dev 的默认部署装不出 tsc）——self 修复门禁会失败`,
		suggestion: tscReady ? undefined : "在源码目录执行 npm install（保留 devDependencies）；或 MINIPIBOT_SELF_REPAIR=1 的环境让 npm ci 不带 --omit=dev（BRD-012 D5）",
	});
	if (sr.selfApplyMode === "full" && ctx.platform !== "win32") {
		const guardPath = path.join(config.repoDir, "scripts", "boot-guard.sh");
		if (!ctx.exists(guardPath)) {
			out.push({
				id: "self-repair-boot-guard", label: "自修启动看门狗", status: "warn",
				detail: `applyMode=full 但缺少 ${guardPath}——崩溃重启后无法自动回滚`,
				suggestion: "确认源码目录完整包含 scripts/boot-guard.sh，或在 config.json 将 selfRepair.selfApplyMode 切回 patch-only",
			});
		}
	}
	try {
		for (const p of loadProjects(config.stateDir)) {
			try {
				validateProjectRepo(p.repoDir, config.stateDir);
				out.push({ id: "self-repair-projects", label: `项目 ${p.name}`, status: "ok", detail: `${p.repoDir}（${p.applyMode}）` });
			} catch (err) {
				out.push({ id: "self-repair-projects", label: `项目 ${p.name}`, status: "error", detail: readableError(err), suggestion: `minipibot setup project remove ${p.name} 后重新注册` });
			}
		}
	} catch { /* 注册表缺文件 */ }
	try {
		const tx = readTransaction(config.stateDir);
		if (tx && !["verified", "failed", "delivered", "cancelled", "rolled-back"].includes(tx.phase)) {
			out.push({
				id: "self-repair-active", label: "自修事务", status: "warn",
				detail: `残留未收尾事务 ${tx.repairId}（phase=${tx.phase}）`,
				suggestion: "minipibot self-repair boot-rollback 回滚；或确认服务健康后人工删除 self-repair/active.json",
			});
		}
	} catch { /* 忽略 */ }
	return out;
}
