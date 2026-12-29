import { sharedToolCatalog } from "../agent/tool-catalog.ts";
import type { AppConfig } from "../config/config.ts";
import { backendCapabilities, probeBackend } from "../../tools/coding-backend.ts";
import { mcpServerErrors, readMcpSection } from "../chat/mcp-assembly.ts";
import { redactText } from "../infra/redact.ts";
import { ToolAuditStore, type AuditEvent } from "../infra/tool-audit.ts";
import type { DoctorCheck } from "./doctor-types.ts";

/** BRD-008 AC-1 / FR-5 / FR-8：--tools 诊断矩阵（工具目录、执行后端披露、MCP 段校验）。 */
export async function toolsDoctorChecks(config: AppConfig): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const catalog = sharedToolCatalog(config.stateDir);
	const rows = catalog.diagnostics({ entry: "doctor", subject: "operator", botId: "local" });
	const unavailable = rows.filter((row) => row.status !== "available" && row.status !== "factory_only");
	const lines = rows.map((row) =>
		`- ${row.id} · ${row.group} · ${row.source} · ${row.status}${row.reason ? `（${row.reason}）` : ""}${row.missingDependency ? ` · 缺依赖：${row.missingDependency}` : ""}`);
	checks.push({
		id: "tools-catalog", label: "工具目录",
		status: unavailable.length ? "warn" : "ok",
		detail: lines.length
			? `${rows.length} 项（${unavailable.length} 项不可用）：\n${lines.join("\n")}`
			: "目录为空（未注册任何受管工具）。",
		suggestion: unavailable.length ? "按状态逐项处理（disabled=组配置、restricted=入口授权、missing_dependency=补依赖、conflict=来源冲突）。" : undefined,
	});
	const probe = await probeBackend(config);
	const caps = backendCapabilities(config.codingBackend);
	const backendLines = [
		`- 生效后端：${config.codingBackend}${probe.available ? "（可用）" : `（不可用：${probe.reason ?? "?"}）`}`,
		`- ${caps.name}：执行=${caps.commandExecution} · 持久化=${caps.filePersistence}`,
		`- 进程=${caps.processLifecycle} · 网络=${caps.network} · 状态=${caps.stateSemantics}`,
		...(probe.degradations.length ? probe.degradations.map((entry) => `- 降级：${entry.code}（${entry.detail}）`) : []),
		"- 未启用连接/实例零创建（BR-001）。",
	];
	checks.push({
		id: "backend-disclosure", label: "执行后端",
		status: probe.available ? "ok" : "warn",
		detail: backendLines.join("\n"),
		suggestion: probe.available ? undefined : "按降级原因处理（沙箱 gate-only 属预期降级——见 /status Sandbox 行；需要围栏可启用 bwrap）。",
	});
	const mcpErrors = mcpServerErrors(config.stateDir);
	const mcpSection = readMcpSection(config.stateDir);
	const serverCount = Object.keys(mcpSection.servers).length;
	checks.push({
		id: "mcp-config", label: "MCP 服务",
		status: !mcpSection.enabled || serverCount === 0 ? "ok" : mcpErrors.length ? "warn" : "ok",
		detail: mcpSection.enabled && serverCount > 0
			? `${serverCount} 个 server（启用 ${Object.values(mcpSection.servers).filter((spec) => spec.enabled).length} 个）${mcpErrors.length ? `；非法项：${mcpErrors.map((entry) => `${entry.server}（${entry.error}）`).join("、")}` : ""}\n结构变更（增删 server/改传输）经会话 retire 重建生效（≤60s sweeper + 下一条消息），无需重启进程。`
			: "未启用（mcp.enabled=false 或 servers 为空）：零连接零子进程（BR-001）。",
		suggestion: mcpErrors.length ? "修正非法 server 配置（exposure 缺省 deferred；codemode/oauth/sse 不支持）。" : undefined,
	});
	return checks;
}

export interface ToolAuditQueryResult {
	found: boolean;
	/** 脱敏后的固定字段投影（无原始参数——审计事件本身只存固定字段）。 */
	lines: string[];
	/** 审计事件数（含 started/settled 等）。 */
	events: number;
	corrupt: boolean;
}

/** ToolAuditStore 按 callId 查询 + 脱敏投影（doctor --tool-audit <callId>）。 */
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
