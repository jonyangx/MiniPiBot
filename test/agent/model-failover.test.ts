import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, type Model } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { FALLBACK_RECOVERY_MS, isFailoverableError, routeFailover, type FailoverEvent, type FailoverState } from "../../src/agent/model-failover.ts";
import { createBotRuntime, createBotSession, registerFailoverModel, runTurn } from "../../src/agent/session.ts";
import { fakeConfig } from "../helpers.ts";

/** 一对独立 faux provider 的主/备模型（真实 Model 对象，免目录注册即可用于纯路由测试）。 */
function pair() {
	const p = fauxProvider({ provider: "primary-prov", models: [{ id: "primary-model", contextWindow: 100_000 }] });
	const f = fauxProvider({ provider: "fallback-prov", models: [{ id: "fallback-model", contextWindow: 64_000 }] });
	return { primary: p.getModel("primary-model")!, fallback: f.getModel("fallback-model")! };
}

function req(model: Model<string>, over: Partial<ModelRouteRequest> = {}): ModelRouteRequest {
	return { model, thinkingLevel: "off", reason: "user", messages: [], ...over };
}

/** retry 请求：selected model 仅占位（路由逻辑不读它），failedModel = 失败的物理模型。 */
function failedReq(selected: Model<string>, failedModel: Model<string>, errorMessage: string, over: Partial<ModelRouteRequest> = {}): ModelRouteRequest {
	return req(selected, {
		reason: "retry",
		failed: { model: failedModel, message: fauxAssistantMessage("", { stopReason: "error", errorMessage }) },
		...over,
	});
}

const FAIL_MSG = "HTTP 503: upstream overloaded";

test("isFailoverableError：aborted 与上下文溢出不转移，其余广谱转移", () => {
	// 用户主动中止——换模型违背意图
	assert.equal(isFailoverableError({ stopReason: "aborted", errorMessage: "Aborted" }), false);
	// 上下文溢出归 compaction 车道（换窗口更小的 fallback 只会更糟）
	for (const msg of [
		"prompt is too long: 210000 tokens > 190000 maximum context length",
		"Request too large: exceeds the model's context window",
		"input length exceeds context limit",
		"your request used too many tokens",
		"maximum context length is 200000 tokens",
	]) {
		assert.equal(isFailoverableError({ stopReason: "error", errorMessage: msg }), false, msg);
	}
	// 广谱转移：负载/限流/5xx/网络/认证/计费/未知
	for (const msg of ["HTTP 503: upstream overloaded", "rate limit exceeded (429)", "fetch failed", "invalid api key", "insufficient_quota", ""]) {
		assert.equal(isFailoverableError({ stopReason: "error", errorMessage: msg }), true, msg);
	}
	// 无 errorMessage（裸 error）→ 未知错误，转移
	assert.equal(isFailoverableError({ stopReason: "error", errorMessage: undefined }), true);
	// 非 error 停止原因（防御性）：length 是截断不是失败
	assert.equal(isFailoverableError({ stopReason: "length", errorMessage: undefined }), true);
});

test("routeFailover：首轮与正常用户轮 → 主模型", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const deps = { primary, fallback, now: () => 1_000_000, onEvent: (e: FailoverEvent) => events.push(e) };

	// 无状态（首请求）→ 主模型 + 建立状态
	let route = routeFailover(req(primary), deps);
	assert.equal(route.model, primary);
	assert.deepEqual(route.state, { active: "primary" });

	// 主模型黏贴状态保持
	route = routeFailover(req(primary, { state: { active: "primary" } }), deps);
	assert.equal(route.model, primary);
	assert.deepEqual(route.state, { active: "primary" });
	assert.deepEqual(events, []);
});

test("routeFailover：主模型可转移失败 → engage 转移 fallback（retry 理由）", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const deps = { primary, fallback, now: () => 1_000_000, onEvent: (e: FailoverEvent) => events.push(e) };

	const route = routeFailover(failedReq(primary, primary, FAIL_MSG), deps);
	assert.equal(route.model, fallback);
	assert.deepEqual(route.state, { active: "fallback", fallbackSince: 1_000_000 });
	assert.deepEqual(events, [{ kind: "engage", from: "primary-prov/primary-model", to: "fallback-prov/fallback-model", error: FAIL_MSG }]);

	// errorMessage 超长截断到 160
	const long = "x".repeat(400);
	const events2: FailoverEvent[] = [];
	routeFailover(failedReq(primary, primary, long), { ...deps, onEvent: (e: FailoverEvent) => events2.push(e) });
	assert.equal(events2[0]?.error?.length, 160);
});

test("routeFailover：aborted / 上下文溢出失败不转移（retry 理由保持失败模型）", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const deps = { primary, fallback, now: () => 1_000_000, onEvent: (e: FailoverEvent) => events.push(e) };

	const aborted = fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "Aborted" });
	let route = routeFailover(req(primary, { reason: "retry", failed: { model: primary, message: aborted } }), deps);
	assert.equal(route.model, primary, "aborted 不换模型");

	const overflow = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 210000 tokens > 190000 maximum" });
	route = routeFailover(req(primary, { reason: "retry", failed: { model: primary, message: overflow } }), deps);
	assert.equal(route.model, primary, "上下文溢出归 compaction 车道");
	assert.deepEqual(events, [], "两种情形都不出 engage 事件");
});

test("routeFailover：fallback 自身失败继续 fallback（单级链，无级联、无新事件）", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const state: FailoverState = { active: "fallback", fallbackSince: 1_000_000 };
	const route = routeFailover(
		failedReq(primary, fallback, FAIL_MSG, { state }),
		{ primary, fallback, now: () => 1_000_500, onEvent: (e: FailoverEvent) => events.push(e) },
	);
	assert.equal(route.model, fallback);
	assert.equal(route.state, state, "状态对象原样保持（不重写会话分支条目）");
	assert.deepEqual(events, []);
});

test("routeFailover：黏贴期内用户轮继续 fallback（会话黏贴，不探测主模型）", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const state: FailoverState = { active: "fallback", fallbackSince: 1_000_000 };
	// 冷却窗口内（4 分钟后）
	const route = routeFailover(
		req(primary, { state }),
		{ primary, fallback, now: () => 1_000_000 + 4 * 60_000, onEvent: (e: FailoverEvent) => events.push(e) },
	);
	assert.equal(route.model, fallback);
	assert.equal(route.state, state, "黏贴状态原样保持");
	assert.deepEqual(events, [], "黏贴期内无恢复探测事件");
});

test("routeFailover：冷却到期 → 恢复探测主模型（recover-attempt 事件 + 状态复位）", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const state: FailoverState = { active: "fallback", fallbackSince: 1_000_000 };
	const route = routeFailover(
		req(primary, { state }),
		{ primary, fallback, now: () => 1_000_000 + FALLBACK_RECOVERY_MS + 1, onEvent: (e: FailoverEvent) => events.push(e) },
	);
	assert.equal(route.model, primary);
	assert.deepEqual(route.state, { active: "primary" });
	assert.deepEqual(events, [{ kind: "recover-attempt", from: "fallback-prov/fallback-model", to: "primary-prov/primary-model" }]);
});

test("routeFailover：恢复探测后再失败 → 重新 engage（fallbackSince 刷新）", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const state: FailoverState = { active: "primary" };
	const route = routeFailover(
		failedReq(primary, primary, FAIL_MSG, { state }),
		{ primary, fallback, now: () => 2_000_000, onEvent: (e: FailoverEvent) => events.push(e) },
	);
	assert.equal(route.model, fallback);
	assert.deepEqual(route.state, { active: "fallback", fallbackSince: 2_000_000 });
	assert.equal(events.length, 1);
});

test("routeFailover：continuation 黏贴 previous（轮内不漂移），无 previous 时按状态", () => {
	const { primary, fallback } = pair();
	const deps = { primary, fallback, now: () => 1_000_000 };

	// 轮内续跑：黏贴本轮已在处理的模型（previous）——prompt cache 与 thinking 签名不失效
	let route = routeFailover(req(primary, { reason: "continuation", previous: { model: fallback } }), deps);
	assert.equal(route.model, fallback);

	// 无 previous：状态 fallback → fallback；状态 primary/无状态 → primary
	route = routeFailover(req(primary, { reason: "continuation", state: { active: "fallback", fallbackSince: 1 } }), deps);
	assert.equal(route.model, fallback);
	route = routeFailover(req(primary, { reason: "continuation", state: { active: "primary" } }), deps);
	assert.equal(route.model, primary);
	route = routeFailover(req(primary, { reason: "continuation" }), deps);
	assert.equal(route.model, primary);

	// direct（agent 循环外，如 compaction 摘要）：SDK 不传 state → 主模型
	route = routeFailover(req(primary, { reason: "direct" }), deps);
	assert.equal(route.model, primary);
});

test("routeFailover：损坏 state 纯函数 fail-open（非法 active / 非数字 fallbackSince）", () => {
	const { primary, fallback } = pair();
	const events: FailoverEvent[] = [];
	const deps = { primary, fallback, now: () => 1_000, onEvent: (e: FailoverEvent) => events.push(e) };

	// 非法 active（来自持久化损坏）→ 视为无黏贴 → 主模型
	let route = routeFailover(req(primary, { state: { active: "garbage" as never } }), deps);
	assert.equal(route.model, primary);
	assert.deepEqual(route.state, { active: "primary" });

	// fallbackSince 非数字 → since=0；now=1000 时冷却未到 → 继续黏贴 fallback
	route = routeFailover(req(primary, { state: { active: "fallback", fallbackSince: "oops" as never } }), deps);
	assert.equal(route.model, fallback);
	assert.deepEqual(events, []);

	// now 远超冷却 → 视为冷却已到 → 恢复探测
	const events2: FailoverEvent[] = [];
	route = routeFailover(
		req(primary, { state: { active: "fallback", fallbackSince: "oops" as never } }),
		{ primary, fallback, now: () => 4_000_000, onEvent: (e: FailoverEvent) => events2.push(e) },
	);
	assert.equal(route.model, primary);
	assert.equal(events2.length, 1);
});

test("registerFailoverModel：fail-open 矩阵（未配置/目录无此模型/与主模型同键 → 不注册）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-failover-open-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const runtime = await createBotRuntime(fakeConfig(dir), "test-key-no-network");
	const p = fauxProvider({ provider: "primary-prov", models: [{ id: "primary-model" }] });
	const f = fauxProvider({ provider: "fallback-prov", models: [{ id: "fallback-model" }] });
	runtime.modelRuntime.registerNativeProvider(p.provider);
	runtime.modelRuntime.registerNativeProvider(f.provider);
	const { primary, fallback } = { primary: p.getModel("primary-model")!, fallback: f.getModel("fallback-model")! };

	// 未配置 fallback 角色键 → undefined，目录无虚拟模型
	let registered = registerFailoverModel(fakeConfig(dir), runtime.modelRuntime, primary);
	assert.equal(registered, undefined);
	assert.equal(runtime.modelRuntime.getModel("minipibot", "failover"), undefined);

	// 角色键指向目录外模型 → undefined
	registered = registerFailoverModel({ ...fakeConfig(dir), fallbackModel: "ghost/missing" }, runtime.modelRuntime, primary);
	assert.equal(registered, undefined);

	// 与主模型同键 → undefined（无转移效果）
	registered = registerFailoverModel({ ...fakeConfig(dir), fallbackModel: "primary-prov/primary-model" }, runtime.modelRuntime, primary);
	assert.equal(registered, undefined);
});

test("registerFailoverModel：注册虚拟模型并承接故障转移全链路（轮内 engage + 会话黏贴）", { timeout: 30_000 }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-failover-run-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const runtime = await createBotRuntime(fakeConfig(dir), "test-key-no-network");
	const primary = fauxProvider({ provider: "primary-prov", models: [{ id: "primary-model" }] });
	const backup = fauxProvider({ provider: "fallback-prov", models: [{ id: "fallback-model" }] });
	// 凭据先于 provider 注册：虚拟模型路由在请求前校验被路由物理模型的凭据（resolveModel fail-closed），
	// 且注册触发的后台目录刷新会覆盖注册后注入的凭据快照（测试驱出：必须先 setRuntimeApiKey）。
	for (const handle of [primary, backup]) {
		const auth = handle.provider.auth.apiKey;
		if (auth) auth.check = async () => ({ type: "api_key", source: "faux test credential" });
		await runtime.modelRuntime.setRuntimeApiKey(handle.provider.id, "test-key-no-network");
	}
	runtime.modelRuntime.registerNativeProvider(primary.provider);
	runtime.modelRuntime.registerNativeProvider(backup.provider);
	const primaryModel = primary.getModel("primary-model")!;
	const fallbackModel = backup.getModel("fallback-model")!;
	const config = { ...fakeConfig(dir), fallbackModel: "fallback-prov/fallback-model" };

	const registered = registerFailoverModel(config, runtime.modelRuntime, primaryModel);
	assert.ok(registered, "fallback 合法时返回注册产物");
	assert.equal(registered.virtual.provider, "minipibot");
	assert.equal(registered.virtual.id, "failover");
	assert.ok(runtime.modelRuntime.getModel("minipibot", "failover"), "虚拟模型进目录可查询");
	const virtual = registered.virtual;

	// 第 1 轮：主模型 503 → SDK 自动重试路由 fallback → 轮完成
	const session = await createBotSession({ config, modelRuntime: runtime.modelRuntime, model: virtual });
	try {
		primary.setResponses([() => { throw new Error("HTTP 503: upstream overloaded"); }]);
		backup.setResponses([fauxAssistantMessage("fallback answer"), fauxAssistantMessage("fallback again")]);
		const first = await runTurn(session, "hello");
		assert.equal(first.text, "fallback answer", JSON.stringify({ stop: first.stopped, timedOut: first.timedOut }));
		assert.ok(primary.state.callCount >= 1, "主模型被调用过（失败源）");
		assert.equal(backup.state.callCount, 1, "fallback 恰好服务第 1 轮");

		// 第 2 轮（紧随其后）：会话黏贴 → 直达 fallback，主模型不再被探测
		const second = await runTurn(session, "again");
		assert.equal(second.text, "fallback again");
		assert.equal(backup.state.callCount, 2);
		assert.equal(primary.state.callCount, 1, "黏贴期内不探测主模型");
	} finally {
		await session.dispose();
	}
});

test("createBotRuntime：failover 展示名随注册产物给出（/status Model 行数据源）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-failover-display-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(path.join(dir, "models.json"), JSON.stringify({
		providers: {
			"primary-prov": { baseUrl: "http://primary.example/v1", api: "openai-completions", apiKey: "k", models: [{ id: "primary-model" }] },
			"fallback-prov": { baseUrl: "http://fallback.example/v1", api: "openai-completions", apiKey: "k", models: [{ id: "fallback-model" }] },
		},
	}));
	const base = { ...fakeConfig(dir), modelProvider: "primary-prov", modelId: "primary-model" };
	// 配置 fallback → 默认模型即虚拟模型，展示名 = 主/回退 provider/id（注册点单源）
	const withFailover = await createBotRuntime({ ...base, fallbackModel: "fallback-prov/fallback-model" }, "test-key-no-network");
	assert.equal(withFailover.model.provider, "minipibot");
	assert.equal(withFailover.model.id, "failover");
	assert.deepEqual(withFailover.failover, { primary: "primary-prov/primary-model", fallback: "fallback-prov/fallback-model" });
	// 未配置 fallback → 物理主模型直连，无展示名
	const without = await createBotRuntime(base, "test-key-no-network");
	assert.equal(without.model.provider, "primary-prov");
	assert.equal(without.model.id, "primary-model");
	assert.equal(without.failover, undefined);
});
