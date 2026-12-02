import fs from "node:fs";
import path from "node:path";
import { parseLegacyYamlObject } from "../config/config-files.ts";
import { readRecoveryStatus } from "./recovery.ts";
import { sharedToolCatalog } from "../agent/tool-catalog.ts";
import { createBotRuntime } from "../agent/session.ts";
import type { AppConfig } from "../config/config.ts";
import { pairedAdmins } from "../config/pairing.ts";
import { staleLegacyFiles, validateConfigJson } from "../config/runtime-config.ts";
import { readAppVersion } from "./ops.ts";
import { MAX_LOG_BYTES } from "../infra/logger.ts";
import { probeBwrap } from "../../tools/coding-sandbox.ts";
import { backendCapabilities, probeBackend } from "../../tools/coding-backend.ts";
import { mcpServerErrors, readMcpSection } from "../chat/mcp-assembly.ts";
import { redactText } from "../infra/redact.ts";
import { ToolAuditStore, type AuditEvent } from "../infra/tool-audit.ts";
import {
	clearPidFile,
	isPidAlive,
	readPidFile,
	resolveBackend,
	SERVICE_NAME,
	systemctlCapture,
} from "./service.ts";

/**
 * minipibot doctor —— 环境与运行状态体检：
 * Node 版本 / 状态目录与权限 / 模型配置与可用性 / 企微凭据 / 服务运行状态 /
 * jobs.json / 磁盘空间与体积 / 日志错误 / 敏感文件权限。
 * 每项检查产出 {status, detail, suggestion?, fix?}；--fix 时执行 fix 并标注。
 */
export type CheckStatus = "ok" | "warn" | "error" | "info";

export interface DoctorCheck {
	id: string;
	label: string;
	status: CheckStatus;
	detail: string;
	suggestion?: string;
	/** --fix 时执行；返回修复说明。state-dirs 的 fix 会先于其余检查执行。 */
	fix?: () => string;
	/** 已执行的修复说明（仅 opts.fix 时出现）。 */
	fixedNote?: string;
}

export interface DoctorContext {
	env: Record<string, string | undefined>;
	platform: string;
	nodeVersion: string;
	now: Date;
	pidAlive: (pid: number) => boolean;
	exists: (p: string) => boolean;
	statfs: (p: string) => { bsize: number; bavail: number };
	readText: (p: string) => string;
	/** systemctl is-active 的结果；null = systemd 上没有该 unit。 */
	systemdActive: () => "active" | "inactive" | "failed" | null;
	/** 深度模型探测（默认真实 createBotRuntime；测试注入 fake）。 */
	modelProbe: (config: AppConfig, apiKey?: string) => Promise<{ provider: string; id: string }>;
}

function defaultModelProbe(config: AppConfig, apiKey?: string) {
	return createBotRuntime(config, apiKey, { inMemoryModelStore: true }).then(({ model }) => ({
		provider: model.provider,
		id: model.id,
	}));
}

function cmpVersion(version: string, minMajor: number, minMinor: number): number {
	const [major = 0, minor = 0] = version.split(".").map((n) => Number(n) || 0);
	return major !== minMajor ? major - minMajor : minor - minMinor;
}

function collectEnvRefs(value: unknown, refs: Set<string>): void {
	if (typeof value === "string") {
		for (const m of value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) refs.add(m[1]);
	} else if (Array.isArray(value)) {
		for (const v of value) collectEnvRefs(v, refs);
	} else if (value && typeof value === "object") {
		for (const v of Object.values(value)) collectEnvRefs(v, refs);
	}
}

function dirSize(dir: string): number {
	let total = 0;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const e of entries) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) total += dirSize(p);
		else if (e.isFile()) {
			try {
				total += fs.statSync(p).size;
			} catch {
				/* raced delete */
			}
		}
	}
	return total;
}

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)}MB`;

function fileMode(p: string): number | null {
	try {
		return fs.statSync(p).mode & 0o777;
	} catch {
		return null;
	}
}

/** 汇总建议：state 目录收紧 700，state/env 与 auth.json 收紧 600。 */
function permissionChecks(config: AppConfig): DoctorCheck {
	const items: { p: string; want: number; label: string }[] = [
		{ p: config.stateDir, want: 0o700, label: "state 目录权限" },
		{ p: path.join(config.stateDir, "env"), want: 0o600, label: "env 文件权限" },
		{ p: path.join(config.stateDir, ".env"), want: 0o600, label: ".env 权限" },
		{ p: path.join(config.agentDir, "auth.json"), want: 0o600, label: "auth.json 权限" },
	];
	const looseOf = () =>
		items.filter((it) => {
			const mode = fileMode(it.p);
			// 700/600 的本质要求：group/other 无任何权限位。
			return mode !== null && (mode & 0o077) !== 0;
		});
	const loose = looseOf();
	const check: DoctorCheck = loose.length === 0
		? { id: "permissions", label: "敏感文件权限", status: "ok", detail: "state 目录 700、凭据文件 600（或尚不存在）" }
		: {
			id: "permissions",
			label: "敏感文件权限",
			status: "warn",
			detail: `权限过宽: ${loose.map((it) => `${it.p} (${fileMode(it.p)!.toString(8)})`).join(", ")}`,
			suggestion: "执行 --fix 收紧权限，或手动 chmod",
		};
	if (loose.length > 0) {
		check.fix = () => {
			const notes: string[] = [];
			for (const it of looseOf()) {
				fs.chmodSync(it.p, it.want);
				notes.push(`chmod ${it.want.toString(8)} ${it.p}`);
			}
			if (looseOf().length === 0) {
				check.status = "ok";
				check.detail = "state 目录 700、凭据文件 600（已修复）";
				check.suggestion = undefined;
			}
			return notes.join("; ");
		};
	}
	return check;
}

export async function runDoctor(
	config: AppConfig,
	opts: { fix?: boolean; ctx?: Partial<DoctorContext>; /** BRD-008 AC-1：--tools 输出工具目录状态矩阵。 */ tools?: boolean } = {},
): Promise<DoctorCheck[]> {
	const ctx: DoctorContext = {
		env: process.env,
		platform: process.platform,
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
			const r = systemctlCapture(["is-active", SERVICE_NAME], process.platform);
			if (r.status !== 0) return null;
			const s = r.stdout.trim();
			return s === "active" || s === "inactive" || s === "failed" ? s : null;
		},
		modelProbe: defaultModelProbe,
		...opts.ctx,
	};
	const checks: DoctorCheck[] = [];

	// ---- 工具目录（BRD-008 AC-1：--tools 输出 ID/名称/组/来源/状态/缺失依赖；诊断不构造模型、
	// 不连外部账户、不起子进程；故障与冲突只有相应项目失效）----
	if (opts.tools) {
		const catalog = sharedToolCatalog();
		const rows = catalog.diagnostics({ entry: "doctor", subject: "operator", botId: "local" });
		const unavailable = rows.filter((row) => row.status !== "available" && row.status !== "factory_only");
		const lines = rows.map((row) =>
			`- ${row.id} · ${row.group} · ${row.source} · ${row.status}${row.reason ? `（${row.reason}）` : ""}${row.missingDependency ? ` · 缺依赖：${row.missingDependency}` : ""}`);
		checks.push({
			id: "tools-catalog",
			label: "工具目录",
			status: unavailable.length ? "warn" : "ok",
			detail: lines.length
				? `${rows.length} 项（${unavailable.length} 项不可用）：\n${lines.join("\n")}`
				: "目录为空（未注册任何受管工具）。",
			suggestion: unavailable.length ? "按状态逐项处理（disabled=组配置、restricted=入口授权、missing_dependency=补依赖、conflict=来源冲突）。" : undefined,
		});
		// BRD-008 B（FR-8）：执行后端披露（可用后端/当前生效/降级原因三元组；probe 只读）。
		const probe = await probeBackend(config);
		const caps = backendCapabilities(config.codingBackend);
		const backendLines = [
			`- 生效后端：${config.codingBackend}${probe.available ? "（可用）" : `（不可用：${probe.reason ?? "?"}）`}`,
			`- ${caps.name}：执行=${caps.commandExecution} · 持久化=${caps.filePersistence}`,
			`- 进程=${caps.processLifecycle} · 网络=${caps.network} · 状态=${caps.stateSemantics}`,
			...(probe.degradations.length ? probe.degradations.map((entry) => `- 降级：${entry.code}（${entry.detail}）`) : []),
			"- 未启用连接/实例零创建（BR-001）；显式 docker 失败不回退 local（BR-005）。",
		];
		checks.push({
			id: "backend-disclosure",
			label: "执行后端",
			status: probe.available ? "ok" : "warn",
			detail: backendLines.join("\n"),
			suggestion: probe.available ? undefined : "按降级原因处理（镜像未配置补 MINIPIBOT_CODING_DOCKER_IMAGE；daemon 不可用检查 docker 服务）。",
		});
		// BRD-008 B（FR-5）：MCP 段诊断（OBSP-6 定案口径提示：结构变更经会话 retire 重建生效）。
		const mcpErrors = mcpServerErrors(config.stateDir);
		const mcpSection = readMcpSection(config.stateDir);
		const serverCount = Object.keys(mcpSection.servers).length;
		checks.push({
			id: "mcp-config",
			label: "MCP 服务",
			status: !mcpSection.enabled || serverCount === 0 ? "ok" : mcpErrors.length ? "warn" : "ok",
			detail: mcpSection.enabled && serverCount > 0
				? `${serverCount} 个 server（启用 ${Object.values(mcpSection.servers).filter((spec) => spec.enabled).length} 个）${mcpErrors.length ? `；非法项：${mcpErrors.map((entry) => `${entry.server}（${entry.error}）`).join("、")}` : ""}\n结构变更（增删 server/改传输）经会话 retire 重建生效（≤60s sweeper + 下一条消息），无需重启进程。`
				: "未启用（mcp.enabled=false 或 servers 为空）：零连接零子进程（BR-001）。",
			suggestion: mcpErrors.length ? "修正非法 server 配置（exposure 缺省 deferred；codemode/oauth/sse 不支持）。" : undefined,
		});
	}

	// ---- Node 版本 ----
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
	const missing = wantedDirs.filter((d) => !fs.existsSync(d));
	let dirsCheck: DoctorCheck;
	if (missing.length === 0) {
		dirsCheck = { id: "dirs", label: "状态目录", status: "ok", detail: wantedDirs.join("、") };
	} else {
		dirsCheck = {
			id: "dirs", label: "状态目录", status: "warn",
			detail: `缺失: ${missing.join(", ")}`,
			fix: () => {
				for (const d of missing) fs.mkdirSync(d, { recursive: true });
				return `创建 ${missing.join(", ")}`;
			},
		};
	}
	if (opts.fix && dirsCheck.fix) dirsCheck.fixedNote = dirsCheck.fix();
	checks.push(dirsCheck);

	// ---- 模型配置（静态） ----
	const providerKey = `${config.modelProvider.toUpperCase()}_API_KEY`;
	const envKey = ctx.env[providerKey];
	const modelsJsonExists = fs.existsSync(config.modelsJsonPath);
	let modelsJsonOk = false;
	if (modelsJsonExists) {
		try {
			const parsed = JSON.parse(ctx.readText(config.modelsJsonPath)) as { providers?: Record<string, unknown> };
			const providerCount = Object.keys(parsed.providers ?? {}).length;
			if (providerCount === 0) throw new Error("providers 为空");
			modelsJsonOk = true;
			const refs = new Set<string>();
			collectEnvRefs(parsed.providers, refs);
			const missingRefs = [...refs].filter((name) => ctx.env[name] === undefined);
			checks.push({
				id: "models-json", label: "models.json", status: missingRefs.length ? "warn" : "ok",
				detail: `${config.modelsJsonPath}（${providerCount} 个 provider）`
					+ (missingRefs.length ? `；缺失环境变量: $${missingRefs.join(", $")}` : ""),
				suggestion: missingRefs.length ? "在 env/环境变量里补上缺失的 key，或改用字面量" : undefined,
			});
		} catch (err) {
			checks.push({
				id: "models-json", label: "models.json", status: "error",
				detail: `${config.modelsJsonPath} 解析失败: ${(err as Error).message}`,
				suggestion: "修正 JSON 语法（参考 deploy/models.example.json）",
			});
		}
	}
	if (!modelsJsonOk && !envKey) {
		checks.push({
			id: "model-credentials", label: "模型凭据", status: "error",
			detail: `既无 ${config.modelsJsonPath} 也无 ${providerKey}`,
			suggestion: `export ${providerKey}=sk-...，或复制 deploy/models.example.json 为 <stateDir>/models.json`,
		});
	} else if (!modelsJsonOk) {
		checks.push({ id: "model-credentials", label: "模型凭据", status: "ok", detail: `${providerKey} 已设置（无 models.json）` });
	}

	// ---- 模型可用性（深度探测；凭据缺失时仍执行，让错误信息更完整） ----
	try {
		const model = await ctx.modelProbe(config, envKey);
		checks.push({
			id: "model-probe", label: "模型可用", status: "ok",
			detail: `已解析 ${model.provider}/${model.id}`,
		});
	} catch (err) {
		checks.push({
			id: "model-probe", label: "模型可用", status: "error",
			detail: `模型解析失败: ${(err as Error).message}`,
			suggestion: "检查凭据 / MINIPIBOT_MODEL_PROVIDER+MODEL_ID / models.json 后重启",
		});
	}

	// ---- config.json（BRD-006 R6）：schema 校验 + 迁移陈旧副本提示 ----
	const schemaErrors = validateConfigJson(config.stateDir);
	if (schemaErrors.length) {
		checks.push({
			id: "runtime-config", label: "config.json",
			status: "error",
			detail: schemaErrors.join("；"),
			suggestion: "修正 config.json 的键类型后重启（fail-closed：非法配置不静默忽略）",
		});
	} else {
		const stale = staleLegacyFiles(config.stateDir);
		checks.push({
			id: "runtime-config", label: "config.json",
			status: stale.length ? "warn" : "ok",
			detail: stale.length
				? `已合并为 config.json；旧副本仍在盘上：${stale.join("、")}（确认无需回滚后可删除）`
				: "单一配置载体，schema 校验通过",
		});
	}

	// ---- 企业微信 ----
	const { enabled, botId, secret } = config.wecom;
	if (!enabled) {
		checks.push({ id: "wecom", label: "企业微信通道", status: "info", detail: "未启用（离线模式，仅定时任务）" });
	} else if (!botId || !secret) {
		checks.push({
			id: "wecom", label: "企业微信通道", status: "error",
			detail: "已启用但缺凭据",
			suggestion: "设置 WECOM_BOT_ID / WECOM_BOT_SECRET，或 MINIPIBOT_WECOM_ENABLED=0 走离线模式",
		});
	} else {
		checks.push({ id: "wecom", label: "企业微信通道", status: "ok", detail: `已启用（botId=${botId}）` });
	}

	// ---- 编码沙箱（BRD-004 R6）----
	// 探测 bwrap 可用性 + 内核非特权 userns（老系统需 kernel.unprivileged_userns_clone=1）。
	if (ctx.platform === "linux") {
		const probe = probeBwrap();
		let userns = "（内核默认）";
		try {
			const clone = ctx.readText("/proc/sys/kernel/unprivileged_userns_clone").trim();
			if (clone === "0") userns = "已禁用（sysctl kernel.unprivileged_userns_clone=0）";
		} catch { /* 新内核无该开关即默认可用 */ }
		const disabled = userns.includes("已禁用");
		checks.push({
			id: "coding-sandbox", label: "编码沙箱",
			status: probe.available && !disabled ? "ok" : "info",
			detail: probe.available ? `bubblewrap 可用，${userns}` : probe.reason,
			suggestion: probe.available && !disabled ? undefined : "Pi 上建议 apt install bubblewrap 启用编码沙箱（MINIPIBOT_SANDBOX=auto；降级时 /status 显示 gate-only）",
		});
	} else {
		checks.push({ id: "coding-sandbox", label: "编码沙箱", status: "info", detail: `平台 ${ctx.platform} 降级 gate-only（macOS sandbox-exec 已弃用，实测不可用；门禁链直跑为开发形态默认）` });
	}

	// ---- 服务运行状态 ----
	const backend = resolveBackend(ctx.exists, ctx.platform);
	if (backend === "systemd") {
		const state = ctx.systemdActive();
		if (state === "active") {
			checks.push({ id: "service", label: "服务状态", status: "ok", detail: "systemd 服务运行中" });
		} else if (state === "failed") {
			checks.push({
				id: "service", label: "服务状态", status: "error", detail: "systemd 服务 failed",
				suggestion: `journalctl -u ${SERVICE_NAME} -n 50 查看原因；修复后 minipibot start`,
			});
		} else {
			checks.push({
				id: "service", label: "服务状态", status: "warn", detail: "systemd 服务未运行",
				suggestion: "minipibot start",
			});
		}
	} else {
		const pid = readPidFile(config);
		if (pid && ctx.pidAlive(pid)) {
			let rss = "";
			if (ctx.platform === "linux") {
				try {
					const m = ctx.readText(`/proc/${pid}/status`).match(/VmRSS:\s+(\d+) kB/);
					if (m) rss = `，RSS ${mb(Number(m[1]) * 1024)}`;
				} catch {
					/* /proc 不可读则跳过 */
				}
			}
			checks.push({ id: "service", label: "服务状态", status: "ok", detail: `守护进程运行中 (pid ${pid}${rss})` });
		} else if (pid) {
			checks.push({
				id: "service", label: "服务状态", status: "warn",
				detail: `pid 文件过期 (pid ${pid} 已不在运行)`,
				fix: () => {
					clearPidFile(config);
					return `删除 ${pidFilePathLabel(config)}`;
				},
			});
		} else {
			checks.push({
				id: "service", label: "服务状态", status: "warn", detail: "未运行",
				suggestion: "minipibot start（若在树莓派上且未装 systemd unit，先部署 deploy/minipibot.service）",
			});
		}
	}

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
				detail: `jobs.json 解析失败: ${(err as Error).message}`,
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

	// ---- 最近日志错误 ----
	try {
		const raw = ctx.readText(path.join(config.stateDir, "logs", "minipibot.log"));
		const lines = raw.split("\n").filter(Boolean).slice(-500);
		const cutoff = ctx.now.getTime() - 24 * 60 * 60 * 1000;
		const errors = lines.filter((l) => {
			const m = l.match(/^(\S+) \[ERROR\]/);
			return m && Date.parse(m[1]) >= cutoff;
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
	checks.push(permissionChecks(config));

	// ---- 应用版本（尽力而为：repoDir 是 git 检出时取短哈希） ----
	checks.push({ id: "app-version", label: "应用版本", status: "info", detail: readAppVersion(config.repoDir) });

	// ---- 管理员/配对 bootstrap（会话能否获得运维工具的根因体检） ----
	const envAdmins = config.adminUserids.length;
	const paired = pairedAdmins(config.stateDir).length;
	const hasAdmin = envAdmins + paired > 0;
	checks.push(hasAdmin
		? {
			id: "admin", label: "管理员", status: "ok",
			detail: `env ${envAdmins} 个 + 配对 ${paired} 个（会话工具/审批/系统命令均需要管理员）`,
		}
		: {
			id: "admin", label: "管理员", status: "warn",
			detail: "尚未配置任何管理员（MINIPIBOT_ADMIN_USERIDS 为空、无配对记录）——单聊会话只有 memory 工具，天气/脚本/系统命令都不可用",
			suggestion: "在单聊发送「配对」→ 按回复在后台执行 minipibot setup channel wecom pair <码>；或 .env 配 MINIPIBOT_ADMIN_USERIDS=<企微userid> 后重启",
		});
	checks.push({
		id: "approval", label: "命令审批", status: config.approvalMode === "admin" ? "ok" : "info",
		detail: `approvalMode=${config.approvalMode}${config.approvalMode === "off" ? "（白名单外命令直接拒绝；run_shell_script 不注入）" : "（run_shell_script 脚本审批执行可用）"}`,
	});

	// ---- 其余 fix（state-dirs 之外的，检查后执行） ----
	if (opts.fix) {
		for (const c of checks) {
			if (c.fix && !c.fixedNote) c.fixedNote = c.fix();
		}
	}
	return checks;
}

function pidFilePathLabel(config: AppConfig): string {
	return path.join(config.stateDir, `${SERVICE_NAME}.pid`);
}

export function doctorExitCode(checks: DoctorCheck[]): number {
	return checks.some((c) => c.status === "error") ? 1 : 0;
}

/* ---------------- BRD-008 B（OBSP-2）：doctor --tool-audit <callId> ---------------- */

export interface ToolAuditQueryResult {
	found: boolean;
	/** 脱敏后的固定字段投影（无原始参数——审计事件本身只存固定字段）。 */
	lines: string[];
	/** 审计事件数（含 started/settled 等）。 */
	events: number;
	corrupt: boolean;
}

/**
 * A 02 §4.3 原设计的薄封装：ToolAuditStore 按 callId 查询 + 脱敏投影。
 * 保留范围外（轮转淘汰/无效 ID）→ found=false「保留范围内无记录」；读取 0 执行。
 * AC-1～3/5/6/7 的受管管道对账入口（审计三门前置于执行；终态唯一）。
 */
export function runToolAuditQuery(config: AppConfig, callId: string): ToolAuditQueryResult {
	const audit = new ToolAuditStore({ stateDir: config.stateDir });
	const query = audit.queryByCallId(callId);
	if (!query.events.length) {
		return {
			found: false,
			lines: [query.corrupt
				? `审计存储损坏（${callId.slice(0, 12)}…）：无法确认该调用（fail-closed，不臆造终态）。`
				: `保留范围内无记录（${callId.slice(0, 12)}…）：审计按代际轮转，超出保留期的调用不可查。`],
			events: 0,
			corrupt: query.corrupt,
		};
	}
	const lines = query.events.map((event: AuditEvent & { generation: number }) => {
		const base = `${event.kind.padEnd(20)} decision=${event.decision.padEnd(14)} backend=${event.backend} started=${String(event.executionStarted)}`;
		const status = event.status !== undefined ? ` status=${event.status}${event.reasonCode ? `（${event.reasonCode}）` : ""}` : "";
		const duration = event.durationMs !== undefined ? ` duration=${event.durationMs}ms` : "";
		return `[${new Date(event.at).toISOString()}] ${base}${status}${duration} tool=${event.toolId} verb=${event.verb} entry=${event.entry} subject=${redactText(event.subjectRef).slice(0, 8)}…`;
	});
	return { found: true, lines, events: query.events.length, corrupt: query.corrupt };
}
