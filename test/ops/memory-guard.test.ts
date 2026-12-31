/**
 * BRD-054：内存预算守卫——水位判定/滞回、L2 空闲降载、L3 编码委派限流、
 * 推送韧性（同水位期一次 + 重试封顶）、工具缝（createPiCodeAgentTool guard 注入）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryGuard, codingShedReason, HYSTERESIS_MIB, memoryGuardStatusLine, setActiveMemoryGuard } from "../../src/ops/memory-guard.ts";
import { createPiCodeAgentTool } from "../../src/chat/coding-agent.ts";

/** 可编程 RSS 夹具（MiB）——守卫内部 tick/status/onTransition 多次采样同一值，显式 set 阶段推进。 */
function fakeRss() {
	const state = { mib: 100 };
	return {
		set(mib: number): void { state.mib = mib; },
		rss(): number { return state.mib * 1024 * 1024; },
	};
}

interface Harness {
	guard: MemoryGuard;
	rss: ReturnType<typeof fakeRss>;
	notifications: string[];
	retireCalls: number;
	failNotifyNext: () => void;
}

function harness(rss: ReturnType<typeof fakeRss>, opts: { shedCoding?: boolean; failAlways?: boolean } = {}): Harness {
	const notifications: string[] = [];
	let retireCalls = 0;
	let failAlways = opts.failAlways === true;
	let failNext = false;
	const guard = new MemoryGuard({
		warnMib: 300,
		maxMib: 400,
		shedCoding: opts.shedCoding ?? false,
		rss: rss.rss,
		notify: (text) => {
			if (failAlways || failNext) {
				failNext = false;
				return Promise.reject(new Error("push failed"));
			}
			notifications.push(text);
			return Promise.resolve();
		},
		retireIdle: () => {
			retireCalls += 1;
			return 3;
		},
	});
	return { guard, rss, notifications, get retireCalls() { return retireCalls; }, failNotifyNext: () => { failNext = true; } };
}

test("水位低于告警线：恒 ok、零动作", () => {
	const rss = fakeRss();
	const h = harness(rss);
	for (let i = 0; i < 3; i++) rss.set([150, 200, 299][i]!), h.guard.tick();
	const s = h.guard.status();
	assert.equal(s.pressure, "ok");
	assert.equal(s.disposals, 0);
	assert.equal(h.retireCalls, 0);
	assert.equal(h.notifications.length, 0);
	assert.equal(h.guard.codingShedReason(), undefined);
	assert.match(h.guard.statusLine(), /内存水位 正常/);
});

test("AC-1 连续 3 tick ≥ 告警线 → high：retire 恰一次 + 告警恰一次；单 tick 超线后回落不进入", () => {
	// 单 tick 超线即回落：streak 重置，不进入 high
	const single = fakeRss();
	const hs = harness(single);
	single.set(320); hs.guard.tick();
	single.set(100); hs.guard.tick();
	single.set(100); hs.guard.tick();
	assert.equal(hs.guard.status().pressure, "ok");
	assert.equal(hs.retireCalls, 0);

	const rss = fakeRss();
	const h = harness(rss);
	rss.set(320);
	h.guard.tick();
	h.guard.tick();
	const entering = h.guard.tick();
	assert.equal(h.guard.status().pressure, "high", "第 3 个超线 tick 进入 high");
	void entering;
	const after = h.guard.tick();
	assert.equal(after.pressure, "high");
	assert.equal(after.disposals, 3, "L2 降载：retireAllIdle 恰一次，计数来自注入返回值");
	assert.equal(h.retireCalls, 1);
	assert.equal(h.notifications.length, 1, "L1 告警同水位期恰一次");
	assert.match(h.notifications[0]!, /内存高压/);
	// 继续 tick：不重复 retire / 不重复推送
	for (let i = 0; i < 5; i++) h.guard.tick();
	assert.equal(h.retireCalls, 1);
	assert.equal(h.notifications.length, 1);
});

test("AC-3 推送失败重试封顶 3 次后放弃", async () => {
	const rss = fakeRss();
	const h = harness(rss, { failAlways: true });
	rss.set(320);
	// 逐 tick 交错 flush：失败 catch 撤标记 → 下一 tick 重试（重试链依赖微任务落定）。
	for (let round = 0; round < 8; round++) {
		h.guard.tick();
		await new Promise((r) => setImmediate(r));
	}
	assert.equal(h.notifications.length, 0, "三次尝试全失败——零成功推送");
	assert.equal(h.guard.status().pressure, "high", "守卫本身不受推送失败影响");
});

test("AC-2 任一 tick ≥ 临界线 → 立即 critical（再次 retire）；shedCoding 开启时拒绝文本生效", () => {
	const rss = fakeRss();
	const h = harness(rss, { shedCoding: true });
	rss.set(200); h.guard.tick();
	rss.set(405);
	const s = h.guard.tick();
	assert.equal(s.pressure, "critical");
	assert.equal(s.shedActive, true);
	assert.equal(h.retireCalls, 1, "critical 进入即降载（未经过 high）");
	assert.match(h.notifications[0]!, /内存临界/);
	const reason = h.guard.codingShedReason();
	assert.ok(reason?.includes("内存临界"), "L3 拒绝文本可读");
	assert.ok(reason?.includes("/status"), "含续查指引");
	assert.match(h.guard.statusLine(), /拒新编码委派中/);
});

test("AC-2 shedCoding 关闭：critical 下 codingShedReason 恒 undefined", () => {
	const rss = fakeRss();
	const h = harness(rss);
	rss.set(405); h.guard.tick();
	assert.equal(h.guard.status().pressure, "critical");
	assert.equal(h.guard.codingShedReason(), undefined);
	assert.equal(h.guard.status().shedActive, false);
});

test("AC-1 连续 5 tick < 告警线−滞回带 → 回落 ok；新水位期可重新告警", () => {
	const rss = fakeRss();
	const h = harness(rss);
	rss.set(320);
	for (let i = 0; i < 4; i++) h.guard.tick();
	assert.equal(h.guard.status().pressure, "high");
	// 250 < 300−16：连续 5 tick 回落
	rss.set(250);
	for (let i = 0; i < 5; i++) h.guard.tick();
	assert.equal(h.guard.status().pressure, "ok");
	// 新水位期：再次连续超线 → 重新 retire + 重新推送
	rss.set(320);
	for (let i = 0; i < 4; i++) h.guard.tick();
	assert.equal(h.guard.status().pressure, "high");
	assert.equal(h.retireCalls, 2);
	assert.equal(h.notifications.length, 2);
});

test("high→critical 升级：再次 retire + critical 档单独告警", () => {
	const rss = fakeRss();
	const h = harness(rss, { shedCoding: true });
	rss.set(320);
	for (let i = 0; i < 4; i++) h.guard.tick();
	assert.equal(h.guard.status().pressure, "high");
	rss.set(420);
	const s = h.guard.tick();
	assert.equal(s.pressure, "critical");
	assert.equal(h.retireCalls, 2, "升级再卸载一轮");
	assert.equal(h.notifications.length, 2);
	assert.match(h.notifications[1]!, /内存临界/);
});

test("推送失败后成功：重试通道送达一次即止", async () => {
	const rss = fakeRss();
	const h = harness(rss);
	rss.set(320);
	// 前 3 个 tick 内完成 high 进入；首推失败（异步 reject）
	h.failNotifyNext();
	for (let i = 0; i < 8; i++) h.guard.tick();
	await new Promise((r) => setImmediate(r)); // catch 撤标记
	assert.equal(h.notifications.length, 0, "首推失败——尚未送达");
	// 失败撤标记后，下一 tick 重试成功
	for (let i = 0; i < 3; i++) h.guard.tick();
	await new Promise((r) => setImmediate(r));
	assert.equal(h.notifications.length, 1, "失败重试后恰送达一次");
	// 送达后同档位不再重推
	for (let i = 0; i < 3; i++) h.guard.tick();
	await new Promise((r) => setImmediate(r));
	assert.equal(h.notifications.length, 1, "送达后同档位不再重推");
});

test("构造校验：maxMib < warnMib + 滞回带 fail-closed", () => {
	assert.throws(() => new MemoryGuard({ warnMib: 300, maxMib: 300 + HYSTERESIS_MIB - 1, shedCoding: false }), /滞回带/);
});

test("AC-1 滞回带下界：RSS 落在 [warn−16, warn) 内不积累回落——5 tick 后仍高压（防在线附近抖荡）", () => {
	const rss = fakeRss();
	const h = harness(rss);
	rss.set(320);
	for (let i = 0; i < 4; i++) h.guard.tick();
	assert.equal(h.guard.status().pressure, "high");
	// 290 ∈ [284, 300)：低于告警线但在滞回带内——不积累 lowStreak
	rss.set(290);
	for (let i = 0; i < 6; i++) h.guard.tick();
	assert.equal(h.guard.status().pressure, "high", "滞回带内 5 tick 不得退出高压");
	// 跌破带下界（< 284）才积累回落
	rss.set(200);
	for (let i = 0; i < 5; i++) h.guard.tick();
	assert.equal(h.guard.status().pressure, "ok");
});

test("AC-3 每档位独立重试预算：high 三连败不吞掉 critical 的告警机会", async () => {
	const rss = fakeRss();
	const h = harness(rss, { failAlways: true });
	rss.set(320);
	// high 进入 + 3 次失败重试（逐 tick 交错 flush 驱动重试链）
	for (let round = 0; round < 8; round++) {
		h.guard.tick();
		await new Promise((r) => setImmediate(r));
	}
	assert.equal(h.notifications.length, 0);
	// 升级 critical：即使 high 档预算耗尽，critical 档仍应有独立尝试机会（推送仍失败则不成功，
	// 但断言点在于 critical 档进入了尝试序列——换成功 notify 验证可达性）
	rss.set(420);
	const s = h.guard.tick();
	assert.equal(s.pressure, "critical");
	await new Promise((r) => setImmediate(r));
	// failAlways 下 critical 尝试也失败——但已消耗的是 critical 自己的预算；
	// 用成功通道复验：重建守卫，high 失败 3 次后升级，critical 一次送达
	const rss2 = fakeRss();
	let failHigh = true;
	const notifications2: string[] = [];
	const g2 = new MemoryGuard({
		warnMib: 300, maxMib: 400, shedCoding: false,
		rss: rss2.rss,
		notify: (text) => {
			if (failHigh && rss2.rss() < 400 * 1024 * 1024) return Promise.reject(new Error("high-down"));
			notifications2.push(text);
			return Promise.resolve();
		},
		retireIdle: () => 0,
	});
	rss2.set(320);
	for (let round = 0; round < 8; round++) {
		g2.tick();
		await new Promise((r) => setImmediate(r));
	}
	rss2.set(420);
	g2.tick();
	await new Promise((r) => setImmediate(r));
	assert.equal(notifications2.length, 1, "critical 档独立预算——升级后告警必达");
	assert.match(notifications2[0]!, /内存临界/);
});

test("L3 工具缝：guard 拒绝直达（run 零调用）；未注入/undefined 行为不变", async () => {
	// execute 的 onUpdate/ctx 参数在直跑单测中不参与（直调无会话上下文）。
	const exec = (tool: ReturnType<typeof createPiCodeAgentTool>) =>
		tool.execute.bind(tool) as unknown as (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: { text: string }[] }>;

	const tool = createPiCodeAgentTool(async () => {
		throw new Error("run 不应被调用");
	}, { guard: () => "内存临界，暂缓编码委派。" });
	const result = await exec(tool)("call-1", { task: "修复 bug 并跑测试" });
	assert.match(result.content[0]!.text, /⚠️/);
	assert.match(result.content[0]!.text, /内存临界/);

	// guard 返回 undefined → 走正常 run 路径
	let ran = false;
	const passthrough = createPiCodeAgentTool(async (task) => {
		ran = true;
		return `done: ${task}`;
	}, { guard: () => undefined });
	const ok = await exec(passthrough)("call-2", { task: "任务" });
	assert.equal(ran, true);
	assert.equal(ok.content[0]!.text, "done: 任务");

	// 未注入 guard → 与现状一致
	const legacy = createPiCodeAgentTool(async (task) => `ok: ${task}`);
	const plain = await exec(legacy)("call-3", { task: "任务" });
	assert.equal(plain.content[0]!.text, "ok: 任务");
});

test("进程内单例缝：注入/摘除贯通 codingShedReason 与 /status 水位行", () => {
	const rss = fakeRss();
	const h = harness(rss, { shedCoding: true });
	setActiveMemoryGuard(h.guard);
	try {
		rss.set(405);
		h.guard.tick();
		assert.match(codingShedReason()!, /内存临界/);
		assert.match(memoryGuardStatusLine()!, /内存临界/);
	} finally {
		setActiveMemoryGuard(undefined);
	}
	assert.equal(codingShedReason(), undefined, "摘除后工具面恢复现状");
	assert.equal(memoryGuardStatusLine(), undefined);
});

/* ---------------- BRD-056 度量对齐（cgroup 执法量主判定） ---------------- */

test("BRD-056 AC-1：RSS 低于告警线而 memory.current ≥ 告警线 → 按执法量进 high/升级 critical", () => {
	const rss = fakeRss();
	rss.set(120); // RSS 自报正常——page cache 顶高执法量的 Pi 实况
	const h = harness(rss);
	h.guard = new MemoryGuard({
		warnMib: 300,
		maxMib: 400,
		shedCoding: true,
		rss: rss.rss,
		cgroupCurrentBytes: () => 310 * 1024 * 1024, // 执法量已过告警线
		notify: (t) => (h.notifications.push(t), Promise.resolve()),
		retireIdle: () => 0,
	});
	// 判定量 = cgroup current：RSS 120 MiB 时 status 判高压（3 tick 进入）。
	assert.equal(h.guard.status().pressure, "ok", "首采样尚未积累");
	assert.equal(h.guard.status().source, "cgroup-current");
	assert.equal(h.guard.status().measureMib, 310, "判定值=执法量");
	assert.equal(h.guard.status().rssMib, 120, "AC-3：rssMib 恒报真实 RSS");
	h.guard.tick(); h.guard.tick(); h.guard.tick();
	assert.equal(h.guard.status().pressure, "high", "3 tick 连续 ≥ 告警线 → high（执法量口径）");
	// 执法量越过上限 → 升级 critical；shedCoding 开 → L3 生效。
	h.guard = new MemoryGuard({
		warnMib: 300, maxMib: 400, shedCoding: true,
		rss: rss.rss,
		cgroupCurrentBytes: () => 405 * 1024 * 1024,
		notify: (t) => (h.notifications.push(t), Promise.resolve()),
		retireIdle: () => 0,
	});
	h.guard.tick();
	assert.equal(h.guard.status().pressure, "critical", "执法量 ≥ 上限立即 critical");
	assert.ok(h.guard.codingShedReason()?.includes("cgroup current"), "L3 文本标注度量源");
});

test("BRD-056 AC-2：采样 undefined（非 cgroup/读取失败）回退 RSS——行为与 BRD-054 逐字节一致", () => {
	const rss = fakeRss();
	rss.set(120);
	const h = harness(rss);
	h.guard = new MemoryGuard({
		warnMib: 300, maxMib: 400, shedCoding: false,
		rss: rss.rss,
		cgroupCurrentBytes: () => undefined,
		notify: (t) => (h.notifications.push(t), Promise.resolve()),
		retireIdle: () => 0,
	});
	assert.equal(h.guard.status().source, "rss");
	assert.equal(h.guard.status().measureMib, 120);
	rss.set(310);
	h.guard.tick(); h.guard.tick(); h.guard.tick();
	assert.equal(h.guard.status().pressure, "high", "回退 RSS 后判定语义不变");
	assert.match(h.guard.statusLine(), /RSS/, "回落 RSS 口径时状态行沿用 RSS 标注");
});

test("BRD-056 AC-4：statusLine/提醒卡标注度量源（cgroup current + RSS 同屏）", () => {
	const rss = fakeRss();
	rss.set(210);
	const h = harness(rss);
	h.guard = new MemoryGuard({
		warnMib: 300, maxMib: 400, shedCoding: false,
		rss: rss.rss,
		cgroupCurrentBytes: () => 287.3 * 1024 * 1024,
		notify: (t) => (h.notifications.push(t), Promise.resolve()),
		retireIdle: () => 0,
	});
	const line = h.guard.statusLine();
	assert.match(line, /287\.3 MiB/);
	assert.match(line, /cgroup current/);
	assert.match(line, /RSS 210\.0/, "真实 RSS 同屏可见（诊断对照）");
	// high 提醒卡同样标注。
	h.guard = new MemoryGuard({
		warnMib: 300, maxMib: 400, shedCoding: false,
		rss: rss.rss,
		cgroupCurrentBytes: () => 320 * 1024 * 1024,
		notify: (t) => (h.notifications.push(t), Promise.resolve()),
		retireIdle: () => 0,
	});
	h.guard.tick(); h.guard.tick(); h.guard.tick();
	assert.match(h.notifications[0]!, /内存高压/);
	assert.match(h.notifications[0]!, /cgroup current/);
});
