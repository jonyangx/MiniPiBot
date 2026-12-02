import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolCatalog } from "../../src/agent/tool-catalog.ts";

function entry(catalog: ToolCatalog, id: string, name: string, group: Parameters<ToolCatalog["register"]>[0]["group"], over: { exposure?: "direct" | "deferred"; source?: string; check?: Parameters<ToolCatalog["register"]>[0]["check"]; missingDependency?: string } = {}): void {
	const ok = catalog.register({
		id, name, group, source: over.source ?? "host", exposure: over.exposure ?? "direct",
		check: over.check, ...(over.missingDependency ? { missingDependency: over.missingDependency } : {}),
	});
	assert.ok(ok.ok, `register ${id}: ${ok.reason ?? ""}`);
}

const SCOPE = { entry: "wecom", subject: "admin", botId: "bot1", trust: "admin" };

test("目录投影：direct 首轮可见、deferred 按需、off/受限撤下（TC-01/AC-1）", () => {
	const catalog = new ToolCatalog({ readGroups: () => ({}) });
	entry(catalog, "minipibot/fetch_url", "fetch_url", "web", { exposure: "direct" });
	entry(catalog, "minipibot/session_search", "session_search", "history", { exposure: "deferred" });
	entry(catalog, "minipibot/backup_tool", "backup_tool", "web", { check: () => ({ status: "disabled", reason: "tools.groups.web=off" }) });
	entry(catalog, "minipibot/net_tool", "net_tool", "web", { check: () => ({ status: "missing_dependency" }), missingDependency: "curl" });
	const projected = catalog.project(SCOPE);
	const byName = new Map(projected.map((row) => [row.name, row]));
	assert.equal(byName.get("fetch_url")?.status, "available");
	assert.equal(byName.get("fetch_url")?.exposure, "direct");
	assert.equal(byName.get("session_search")?.exposure, "deferred");
	assert.equal(byName.get("backup_tool")?.status, "disabled");
	assert.equal(byName.get("net_tool")?.status, "missing_dependency");
	assert.equal(byName.get("net_tool")?.missingDependency, "curl");
	// available 且 exposure 非 off 才可见
	assert.deepEqual(catalog.visible(SCOPE).map((row) => row.name).sort(), ["fetch_url", "session_search"]);
	assert.deepEqual(catalog.direct(SCOPE).map((row) => row.name), ["fetch_url"]);
	assert.deepEqual(catalog.deferred(SCOPE).map((row) => row.name), ["session_search"]);
});

test("组配置：off 显式优先撤下、direct/deferred 覆盖缺省（TC-01）", () => {
	let groups: Record<string, string> = { web: "off" };
	const catalog = new ToolCatalog({ readGroups: () => groups });
	entry(catalog, "minipibot/fetch_url", "fetch_url", "web", { exposure: "direct" });
	assert.equal(catalog.visible(SCOPE).length, 0, "web=off 撤下");
	assert.equal(catalog.project(SCOPE)[0]?.status, "disabled");
	groups = { web: "direct" };
	assert.deepEqual(catalog.direct(SCOPE).map((row) => row.name), ["fetch_url"], "组值覆盖缺省");
	groups = { web: "deferred" };
	assert.deepEqual(catalog.deferred(SCOPE).map((row) => row.name), ["fetch_url"]);
});

test("授权交集：未授权组 restricted（实时资格；TC-01/TC-05 撤权）", () => {
	const catalog = new ToolCatalog({ readGroups: () => ({}) });
	entry(catalog, "minipibot/cronjob_manage", "cronjob_manage", "schedule", { exposure: "direct" });
	assert.equal(catalog.visible(SCOPE).length, 1);
	const restricted = catalog.project({ ...SCOPE, authorizedGroups: ["web"] });
	assert.equal(restricted[0]?.status, "restricted");
	assert.equal(catalog.visible({ ...SCOPE, authorizedGroups: ["web"] }).length, 0);
});

test("冲突：非宿主来源同公开名 → 相关候选标 conflict 撤下；宿主预留保留（TC-04）", () => {
	const catalog = new ToolCatalog({ readGroups: () => ({}) });
	entry(catalog, "minipibot/fetch_url", "fetch_url", "web", { exposure: "direct" });
	entry(catalog, "acme/fetch_url", "fetch_url", "web", { source: "acme", exposure: "direct" });
	entry(catalog, "minipibot/local_tool", "local_tool", "web", { exposure: "direct" });
	const byId = new Map(catalog.project(SCOPE).map((row) => [row.id, row]));
	// 宿主预留名保留：host 候选可用，冲突来源（acme）撤下。
	assert.equal(byId.get("minipibot/fetch_url")?.status, "available", "宿主所有者保留");
	assert.equal(byId.get("minipibot/fetch_url")?.exposure, "direct");
	assert.equal(byId.get("acme/fetch_url")?.status, "conflict", "冲突来源撤下");
	assert.equal(byId.get("acme/fetch_url")?.exposure, "off");
	assert.equal(byId.get("minipibot/local_tool")?.status, "available", "健康项保留");
	assert.equal(byId.get("minipibot/local_tool")?.exposure, "direct");
});

test("冲突：两个非宿主来源同公开名且无宿主所有者 → 相关候选都标冲突撤下（TC-04）", () => {
	const catalog = new ToolCatalog({ readGroups: () => ({}) });
	entry(catalog, "acme/tool_a", "tool_a", "web", { source: "acme", exposure: "direct" });
	entry(catalog, "beta/tool_a", "tool_a", "web", { source: "beta", exposure: "direct" });
	const rows = catalog.project(SCOPE);
	assert.ok(rows.every((row) => row.status === "conflict" && row.exposure === "off"), "无宿主所有者：候选都撤下");
});

test("claude_code：factory_only 可诊断、不进入任何会话投影（AC-4）", () => {
	const catalog = new ToolCatalog({ readGroups: () => ({}) });
	catalog.registerFactoryOnly("minipibot/claude_code", "claude_code", "agents", "工厂存在、未装配");
	const rows = catalog.project(SCOPE);
	assert.equal(rows[0]?.status, "factory_only");
	assert.equal(rows[0]?.exposure, "off", "模型可见数 0");
	assert.equal(catalog.visible(SCOPE).length, 0);
	const diag = catalog.diagnostics();
	assert.equal(diag[0]?.status, "factory_only");
});

test("重复注册拒绝（同 ID 稳定性；TC-01 ID 稳定）", () => {
	const catalog = new ToolCatalog({ readGroups: () => ({}) });
	assert.ok(catalog.register({ id: "minipibot/x", name: "x", group: "web", source: "host", exposure: "direct" }).ok);
	assert.equal(catalog.register({ id: "minipibot/x", name: "x", group: "web", source: "host", exposure: "direct" }).ok, false);
});
