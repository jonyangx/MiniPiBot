import fs from "node:fs";
import path from "node:path";
import { readRuntimeSection } from "../src/config/runtime-config.ts";
import { writeJsonDurable } from "../src/config/durable-write.ts";

/**
 * BRD-008 C（FR-3⑥⑦/C5）：连接器——服务目录=运营者显式清单 + 主体授权层（02 §4.3⑥⑦）。
 * 每个连接器 = 一个 MCP server（复用 §4.3 全部传输/守卫/审计形态）；命名约定 `connectors_<name>`。
 * 双用户隔离在授权层而非连接层：`grants.json` 按 subject → accountRef（连接共享、授权分账）。
 */

export interface ConnectorServerConfig {
	url?: string;
	command?: string;
	args?: string[];
	headers?: Record<string, string>;
	auth: "oauth" | "header";
	grantPolicy: "operator" | "user";
}

export interface ConnectorsSection {
	servers: Record<string, ConnectorServerConfig>;
}

export function readConnectorsSection(stateDir: string): ConnectorsSection {
	const section = readRuntimeSection<Record<string, unknown>>(stateDir, "connectors", {});
	const raw = section.servers && typeof section.servers === "object" && !Array.isArray(section.servers) ? section.servers : {};
	const servers: Record<string, ConnectorServerConfig> = {};
	for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
		if (!entry || typeof entry !== "object") continue;
		const config = entry as Record<string, unknown>;
		const auth = config.auth === "oauth" ? "oauth" : "header";
		const grantPolicy = config.grantPolicy === "user" ? "user" : "operator";
		servers[name] = {
			auth,
			grantPolicy,
			...(typeof config.url === "string" ? { url: config.url } : {}),
			...(typeof config.command === "string" ? { command: config.command } : {}),
			...(Array.isArray(config.args) ? { args: config.args as string[] } : {}),
			...(config.headers && typeof config.headers === "object" ? { headers: config.headers as Record<string, string> } : {}),
		};
	}
	return { servers };
}

export function connectorsReadiness(section: ConnectorsSection): { ready: boolean; reason?: string } {
	if (!Object.keys(section.servers).length) return { ready: false, reason: "连接器清单为空（connectors.servers={}，缺省）——零声明零连接" };
	return { ready: true };
}

/* ---------------- 主体授权层（grants） ---------------- */

export interface ConnectorGrant {
	accountRef: string;
	grantedAt: number;
	grantedVia: "terminal" | "approval";
	revokedAt?: number;
}

export interface ConnectorGrantsFile {
	schemaVersion: 1;
	grants: Record<string, ConnectorGrant>;
}

function grantsFile(stateDir: string, connector: string): string {
	return path.join(stateDir, "connectors", connector, "grants.json");
}

export function readGrants(stateDir: string, connector: string): ConnectorGrantsFile {
	try {
		const raw = JSON.parse(fs.readFileSync(grantsFile(stateDir, connector), "utf8")) as ConnectorGrantsFile;
		return raw.schemaVersion === 1 && typeof raw.grants === "object" ? raw : { schemaVersion: 1, grants: {} };
	} catch {
		return { schemaVersion: 1, grants: {} };
	}
}

function saveGrants(stateDir: string, connector: string, doc: ConnectorGrantsFile): void {
	fs.mkdirSync(path.join(stateDir, "connectors", connector), { recursive: true, mode: 0o700 });
	writeJsonDurable(grantsFile(stateDir, connector), doc);
}

/** 守卫资格判定：当前 subject 必须持有未撤销 grant（A revoke → A 0 执行；B 不受影响）。 */
export function subjectHasGrant(stateDir: string, connector: string, subject: string): { granted: boolean; accountRef?: string } {
	const doc = readGrants(stateDir, connector);
	const grant = doc.grants[subject];
	if (!grant || grant.revokedAt !== undefined) return { granted: false };
	return { granted: true, accountRef: grant.accountRef };
}

export function grantSubject(stateDir: string, connector: string, subject: string, accountRef: string, via: "terminal" | "approval"): void {
	const doc = readGrants(stateDir, connector);
	doc.grants[subject] = { accountRef, grantedAt: Date.now(), grantedVia: via };
	saveGrants(stateDir, connector, doc);
}

export function revokeSubject(stateDir: string, connector: string, subject: string): void {
	const doc = readGrants(stateDir, connector);
	if (doc.grants[subject] && doc.grants[subject].revokedAt === undefined) {
		doc.grants[subject].revokedAt = Date.now();
		saveGrants(stateDir, connector, doc);
	}
}

/** 守卫追加判定（mcp-assembly 对 connectors_* server 的 tool_call 前置）：subject grant 检查。 */
export function connectorQualifier(stateDir: string, serverName: string, scope: { botId: string; subject: string; entry: string; chatKey: string }): string | undefined {
	if (!serverName.startsWith("connectors_")) return undefined; // 非 connectors server：不追加判定
	const connector = serverName.slice("connectors_".length);
	const { granted, accountRef } = subjectHasGrant(stateDir, connector, scope.subject);
	if (!granted) return `连接器「${connector}」需要主体授权（subject ${scope.subject.slice(0, 8)}… 无未撤销 grant）——用 connectors op=connect 发起授权。`;
	void accountRef; // accountRef 由调用方写入 ActionPlan.accountRef（审计/审批绑定——换账户重放出卡）
	return undefined;
}
