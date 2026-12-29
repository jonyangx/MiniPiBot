/** BRD-027：编码经验学习——隔离/锚过时/候选确认/节奏配额/注入有界/宿主命令。 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultCommands, type CommandContext } from "../../src/chat/commands.ts";
import {
	CodingExperienceCoordinator, CodingExperienceStore,
	anchorDrifted, anchorDriftNote, captureExperienceAnchor, classifyAnchorDrift, experiencesPrompt,
} from "../../src/chat/coding-experience.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: { after: (fn: () => void) => void }): { state: string; project: string } {
	const state = fs.mkdtempSync(path.join(os.tmpdir(), "experience-state-"));
	const project = fs.mkdtempSync(path.join(os.tmpdir(), "experience-project-"));
	t.after(() => {
		fs.rmSync(state, { recursive: true, force: true });
		fs.rmSync(project, { recursive: true, force: true });
	});
	return { state, project };
}

function coordinator(state: string, opts: { ask?: (prompt: string) => Promise<string>; now?: () => number; persistCalls?: Array<{ projectRoot: string; chatKey: string; text: string }> } = {}) {
	const store = new CodingExperienceStore(fakeConfig(state));
	const config = fakeConfig(state);
	return {
		store,
		config,
		persistCalls: opts.persistCalls ?? [],
		coord: new CodingExperienceCoordinator({
			config,
			ask: opts.ask ?? (async () => '{"experiences":[]}'),
			persist: (projectRoot, chatKey, entry) => {
				opts.persistCalls?.push({ projectRoot, chatKey, text: entry.text });
				return store.add(projectRoot, chatKey, entry);
			},
			now: opts.now,
		}),
	};
}

const TASK_CTX = {
	chatKey: "bot:u:alice",
	taskSource: "任务 ct-test-abc",
	goal: "给 x 模块加导出",
	verification: "宿主验证通过：build + test 全绿",
	changedFiles: ["src/x.ts", "test/x.test.ts"],
};

test("BRD-027 store：项目×主体隔离——跨主体/跨项目零数据（AC-2）", async (t) => {
	const { state, project } = fixture(t);
	const { store } = coordinator(state);
	store.add(project, "bot:u:alice", { category: "build-test", text: "使用 pnpm（项目有 pnpm-lock.yaml）", source: "任务 ct-test-abc", chatKey: "bot:u:alice", verifiedAt: "" });
	// 同主体同项目可见；同项目其他主体零数据；同主体其他项目零数据。
	assert.equal(store.list(project, "bot:u:alice").length, 1);
	assert.equal(store.list(project, "bot:u:bob").length, 0, "跨主体零数据");
	const other = fs.mkdtempSync(path.join(os.tmpdir(), "experience-other-"));
	t.after(() => fs.rmSync(other, { recursive: true, force: true }));
	assert.equal(store.list(other, "bot:u:alice").length, 0, "跨项目零数据");
});

test("BRD-027 store：上限淘汰最旧 + 凭据/围栏拒收", async (t) => {
	const { state, project } = fixture(t);
	const config = fakeConfig(state);
	config.codingExperience.maxPerProject = 3;
	const store = new CodingExperienceStore(config);
	for (let i = 1; i <= 4; i++) {
		const added = store.add(project, "bot:u:alice", { category: "build-test", text: `经验条目第${i}条内容足够长`, source: "s", chatKey: "bot:u:alice", verifiedAt: "" });
		assert.ok(added.ok);
	}
	const list = store.list(project, "bot:u:alice");
	assert.equal(list.length, 3, "上限 3，最旧被淘汰");
	assert.ok(!list.some((e) => e.text.includes("第1条")), "最旧淘汰");
	assert.match(store.add(project, "bot:u:alice", { category: "build-test", text: "密钥是 sk-abcdefabcdefabcdef", source: "s", chatKey: "bot:u:alice", verifiedAt: "" }).message, /凭据/);
	assert.match(store.add(project, "bot:u:alice", { category: "build-test", text: "```bash\nrm -rf /\n```", source: "s", chatKey: "bot:u:alice", verifiedAt: "" }).message, /脚本|日志/);
});

test("BRD-027 store：保留期清理（R4，0=关）", async (t) => {
	const { state, project } = fixture(t);
	const { sanitizeId } = await import("../../src/config/config.ts");
	const { store } = coordinator(state);
	for (let i = 1; i <= 3; i++) {
		assert.ok(store.add(project, "bot:u:alice", { category: "build-test", text: `保留期条目${i}内容足够长`, source: "s", chatKey: "bot:u:alice", verifiedAt: "" }).ok);
	}
	// 手工把前两条 updatedAt 拨回 100 天前（直接改持久化文件）。
	const file = path.join(state, "coding-experiences", sanitizeId(project), `${sanitizeId("bot:u:alice")}.json`);
	const doc = JSON.parse(fs.readFileSync(file, "utf8")) as { experiences: Array<{ updatedAt: string }> };
	const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
	doc.experiences[0]!.updatedAt = old;
	doc.experiences[1]!.updatedAt = old;
	fs.writeFileSync(file, JSON.stringify(doc));
	assert.equal(store.retireExpired(90, Date.now()), 2, "过期的两条被清理");
	assert.equal(store.list(project, "bot:u:alice").length, 1);
	assert.equal(store.retireExpired(0, Date.now()), 0, "0=关");
});

test("BRD-031 anchor 二分：锁文件+代码同变 = 目标语义变更；仅锁文件变 = 经验过时（stale）", async (t) => {
	const { state, project } = fixture(t);
	// git 仓库 fixture：init + 提交，使 codeHead 可比。
	const git = (args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: project, encoding: "utf8" });
	git(["init"]);
	fs.writeFileSync(path.join(project, "pnpm-lock.yaml"), "lockfileVersion: 1\n");
	fs.writeFileSync(path.join(project, "src.ts"), "export {};\n");
	execFileSync("git", ["add", "."], { cwd: project });
	git(["commit", "-m", "base"]);
	const anchor = captureExperienceAnchor(project);
	assert.ok(anchor && anchor.name === "pnpm-lock.yaml" && anchor.codeHead, "git 项目锚应捕获 codeHead");
	assert.equal(classifyAnchorDrift(anchor, project), "none", "未漂移");
	assert.equal(anchorDriftNote("none"), "");
	// 仅锁文件变（代码未动，HEAD 不变）→ stale：仅提示核实。
	fs.writeFileSync(path.join(project, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
	assert.equal(classifyAnchorDrift(anchor, project), "stale");
	assert.equal(anchorDrifted(anchor, project), true, "二分的宽松包装：任一漂移即 true");
	assert.match(anchorDriftNote("stale"), /可能过时/);
	// 锁文件与代码同变（新提交）→ semantic-change：升级标注。
	fs.writeFileSync(path.join(project, "src.ts"), "export const changed = true;\n");
	execFileSync("git", ["add", "."], { cwd: project });
	git(["commit", "-m", "change code"]);
	assert.equal(classifyAnchorDrift(anchor, project), "semantic-change");
	assert.match(anchorDriftNote("semantic-change"), /目标已变/);
	// 注入标注两档分流 + 语义漂移进入修订分析输入（编码子会话提示含升级标注）。
	const { store, config, coord } = coordinator(state);
	store.add(project, "bot:u:alice", { category: "build-test", text: "依赖安装用 pnpm 而非 npm", source: "s", chatKey: "bot:u:alice", verifiedAt: "", anchor });
	const prompt = experiencesPrompt(config, project, "bot:u:alice");
	assert.match(prompt, /目标已变：依赖清单与代码均变化/);
	// overview 同款两档标注（用户修订入口可见）。
	const overview = coord.renderOverview("bot:u:alice", project, store);
	assert.match(overview, /目标已变：依赖清单与代码均变化/);
	// 捕获时刻 HEAD 回滚不可比（一侧缺失）→ stale 兜底。
	assert.equal(classifyAnchorDrift({ ...anchor, codeHead: undefined }, project), "stale");
	assert.equal(classifyAnchorDrift(undefined, project), "none");
});

test("BRD-027 anchor：锁文件漂移识别为可能过时（AC-3，非 git 项目 = stale）", async (t) => {
	const { state, project } = fixture(t);
	fs.writeFileSync(path.join(project, "pnpm-lock.yaml"), "lockfileVersion: 1\n");
	const anchor = captureExperienceAnchor(project);
	assert.ok(anchor && anchor.name === "pnpm-lock.yaml");
	assert.equal(anchorDrifted(anchor, project), false, "未漂移");
	fs.writeFileSync(path.join(project, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
	assert.equal(anchorDrifted(anchor, project), true, "锁文件更新 → 漂移");
	// 注入标注：带漂移锚的经验标「可能过时」。
	const { store, config } = coordinator(state);
	store.add(project, "bot:u:alice", { category: "build-test", text: "依赖安装用 pnpm 而非 npm", source: "s", chatKey: "bot:u:alice", verifiedAt: "", anchor });
	const prompt = experiencesPrompt(config, project, "bot:u:alice");
	assert.match(prompt, /可能过时/);
	assert.match(prompt, /以当前证据为准/);
	// 修正（重捕锚）→ 不再标过时。
	const updated = store.update(project, "bot:u:alice", "1", "依赖安装用 pnpm@9（2026-12 验证）");
	assert.match(updated, /已修正/);
	assert.doesNotMatch(experiencesPrompt(config, project, "bot:u:alice"), /可能过时/);
});

test("BRD-027 coordinator：完成任务提取候选（带来源/类别/验证时间）", async (t) => {
	const { state, project } = fixture(t);
	const { coord } = coordinator(state, {
		ask: async () => '{"experiences":[{"category":"build-test","text":"测试统一用 make test（package.json scripts.test 指向它）"},{"category":"linkage","text":"改 api.ts 后需同步 client.ts 的类型定义"}]}',
	});
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	const pending = coord.pendingList("bot:u:alice");
	assert.equal(pending.length, 2);
	assert.equal(pending[0]!.source, "任务 ct-test-abc", "来源可追溯");
	assert.ok(pending[0]!.verifiedAt, "含验证时间");
	assert.equal(pending[0]!.projectRoot, project);
});

test("BRD-027 coordinator：凭据/代码围栏/过短/无范围猜测被过滤", async (t) => {
	const { state, project } = fixture(t);
	const { coord } = coordinator(state, {
		ask: async () => JSON.stringify({ experiences: [
			{ category: "build-test", text: "测试统一用 make test（package.json scripts.test 指向它）" },
			{ category: "weird", text: "未知类别回退 build-test 且文本足够长可用" },
			{ category: "environment", text: "token 是 ghp_abcdefghijklmnopqrst" },
			{ category: "environment", text: "```bash\nexport FOO=1\n```" },
			{ category: "build-test", text: "短的" },
			{ category: "build-test", text: "测试统一用 make test（package.json scripts.test 指向它）" },
		] }),
	});
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	const pending = coord.pendingList("bot:u:alice");
	assert.equal(pending.length, 2, "每批至多 2 条；凭据/围栏/过短被滤，未知类别归 build-test");
	assert.deepEqual(pending.map((c) => c.category), ["build-test", "build-test"]);
});

test("BRD-027 coordinator：冷却与每日提案上限（R4 沿用反思节奏）", async (t) => {
	const { state, project } = fixture(t);
	// 固定正午 UTC 时钟，避免在 21:48–23:59 UTC 运行时叠加 +132min 跨过 UTC 午夜触发次日配额重置。
	let clock = Date.UTC(2026, 5, 1, 10, 0, 0);
	let call = 0;
	const { coord } = coordinator(state, {
		now: () => clock,
		ask: async () => `{"experiences":[{"category":"build-test","text":"第${++call}条经验：构建前先跑 lint（历史验证失败原因）"}]}`,
	});
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	assert.equal(coord.pendingList("bot:u:alice").length, 1);
	// 冷却内：不提取。
	clock += 10 * 60 * 1000;
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	assert.equal(coord.pendingList("bot:u:alice").length, 1, "冷却期内不再提取");
	// 冷却外但同日第二次提案：允许（每日 2）。
	clock += 61 * 60 * 1000;
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	assert.equal(coord.pendingList("bot:u:alice").length, 2, "每日第 2 次提案");
	// 同日第三次：配额拒绝。
	clock += 61 * 60 * 1000;
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	assert.equal(coord.pendingList("bot:u:alice").length, 2, "每日上限 2");
	// 次日恢复（旧候选此刻已过 24h TTL 自然作废——过期语义独立生效）。
	clock += 24 * 60 * 60 * 1000;
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	assert.ok(call >= 3, "次日配额重置——提取重新放行");
	assert.equal(coord.pendingList("bot:u:alice").length, 1, "过期候选作废，仅新候选在列");
	assert.match(coord.pendingList("bot:u:alice")[0]!.text, /第3条/);
});

test("BRD-027 coordinator：拒绝后不再重提；接受后入库且注入（AC-1）", async (t) => {
	const { state, project } = fixture(t);
	// 固定正午 UTC 时钟，避免在 21:48–23:59 UTC 运行时叠加 +132min 跨过 UTC 午夜触发次日配额重置。
	let clock = Date.UTC(2026, 5, 1, 10, 0, 0);
	const persistCalls: Array<{ projectRoot: string; chatKey: string; text: string }> = [];
	const { coord, store, config } = coordinator(state, {
		now: () => clock,
		persistCalls,
		ask: async () => '{"experiences":[{"category":"failure-handling","text":"长构建用后台作业跑（前台会超时中断）"}]}',
	});
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	// 拒绝 → 同文本不再重提。
	assert.match(coord.reject("bot:u:alice", "1"), /已拒绝/);
	clock += 25 * 60 * 60 * 1000; // 次日，冷却也过了
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	assert.equal(coord.pendingList("bot:u:alice").length, 0, "被拒绝的候选不再重提");
	// 新候选（不同文本）→ 接受 → 入库 + 注入。
	clock += 61 * 60 * 1000;
	coord.observeTask({ ...TASK_CTX, projectRoot: project, verification: "宿主验证通过：lint 修复后全绿" });
	await coord.idle();
	// 同文本已在账本？——候选文本不同（verification 不同），但 ask 返回同文本 → 账本拦截。
	// 用不同文本再触发。
	const { coord: coord2 } = coordinator(state, {
		now: () => clock,
		persistCalls,
		ask: async () => '{"experiences":[{"category":"failure-handling","text":"构建超时改用后台作业并轮询日志（已验证两次）"}]}',
	});
	coord2.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord2.idle();
	assert.equal(coord2.pendingList("bot:u:alice").length, 1);
	assert.match(coord2.accept("bot:u:alice", "1"), /已保存项目经验/);
	assert.equal(persistCalls.length, 1);
	assert.equal(store.list(project, "bot:u:alice").length, 1);
	const prompt = experiencesPrompt(config, project, "bot:u:alice");
	assert.match(prompt, /后台作业/);
	// forget（删除）→ 不再注入（AC-1）。
	assert.match(store.remove(project, "bot:u:alice", "1"), /已删除/);
	assert.equal(experiencesPrompt(config, project, "bot:u:alice"), "");
});

test("BRD-027 注入：数量/长度有界（≤6 条 / ≤2KiB）", async (t) => {
	const { state, project } = fixture(t);
	const { store, config } = coordinator(state);
	for (let i = 1; i <= 8; i++) {
		store.add(project, "bot:u:alice", { category: "build-test", text: `经验条目${i}：这一条内容足够长以便撑出有界断言`, source: "s", chatKey: "bot:u:alice", verifiedAt: "" });
	}
	const prompt = experiencesPrompt(config, project, "bot:u:alice");
	const entries = prompt.split("\n").filter((l) => l.startsWith("- ["));
	assert.equal(entries.length, 6, "最多注入 6 条");
	assert.ok(prompt.length <= 2 * 1024 + 400, "总长有界");
});

test("BRD-027 注入：开关关闭/无记录/群聊返回空（R3 边界）", async (t) => {
	const { state, project } = fixture(t);
	const { store, config } = coordinator(state);
	assert.equal(experiencesPrompt(config, project, "bot:u:alice"), "", "无经验");
	store.add(project, "bot:u:alice", { category: "build-test", text: "使用 pnpm 安装依赖并走 lockfile", source: "s", chatKey: "bot:u:alice", verifiedAt: "" });
	config.codingExperience.enabled = false;
	assert.equal(experiencesPrompt(config, project, "bot:u:alice"), "", "开关关闭不注入");
	config.codingExperience.enabled = true;
	assert.equal(experiencesPrompt(config, project, "bot:g:room1"), "", "群聊 key 不注入");
	assert.equal(experiencesPrompt(config, project, "bot:u:bob"), "", "其他主体零数据");
});

test("BRD-027 /experience：候选确认与已接受条目分别呈现", async (t) => {
	const { state, project } = fixture(t);
	const { coord, store } = coordinator(state, {
		ask: async () => '{"experiences":[{"category":"build-test","text":"测试统一用 make test（package.json scripts.test 指向它）"}]}',
	});
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	const access = {
		overview: (chatKey: string) => coord.renderOverview(chatKey, project, store),
		accept: (chatKey: string, id: string, edited?: string) => coord.accept(chatKey, id, edited),
		reject: (chatKey: string, id: string) => coord.reject(chatKey, id),
		forget: (chatKey: string, id: string) => store.remove(project, chatKey, id),
	};
	const overview1 = access.overview("bot:u:alice");
	assert.match(overview1, /待确认经验候选/);
	assert.match(overview1, /make test/);
	assert.doesNotMatch(overview1, /已保存的项目经验/);
	assert.match(access.accept("bot:u:alice", "1"), /已保存/);
	const overview2 = access.overview("bot:u:alice");
	assert.match(overview2, /已保存的项目经验/);
	assert.doesNotMatch(overview2, /待确认/);
	assert.match(access.forget("bot:u:alice", "1"), /已删除/);
	assert.match(access.overview("bot:u:alice"), /没有编码经验/);
});

test("BRD-027 /experience 命令：accept/reject/forget 分派 + 未启用/群聊门禁", async (t) => {
	const { state, project } = fixture(t);
	const { coord, store } = coordinator(state, {
		ask: async () => '{"experiences":[{"category":"build-test","text":"长构建需转后台作业（前台超时）"}]}',
	});
	coord.observeTask({ ...TASK_CTX, projectRoot: project });
	await coord.idle();
	const access = {
		overview: (chatKey: string) => coord.renderOverview(chatKey, project, store),
		accept: (chatKey: string, id: string, edited?: string) => coord.accept(chatKey, id, edited),
		reject: (chatKey: string, id: string) => coord.reject(chatKey, id),
		forget: (chatKey: string, id: string) => store.remove(project, chatKey, id),
	};
	const command = defaultCommands().find((c) => c.matches("/experience x"))!;
	const meta = { isGroup: false, fromUserid: "alice" };
	const ctx = (over: Partial<CommandContext> = {}) => ({ key: "bot:u:alice", session: {} as never, isGroup: false, meta, ...over } as unknown as CommandContext);
	const coding = { experience: access } as never;
	assert.match(await command.execute(ctx({ coding }), "/experience"), /待确认经验候选/);
	assert.match(await command.execute(ctx({ coding }), "/experience accept 1"), /已保存/);
	assert.match(await command.execute(ctx({ coding }), "/experience accept 1 修改后的经验内容足够长"), /这条内容|没有这条|已在|过短|不予保存/);
	assert.match(await command.execute(ctx({ coding }), "/experience"), /已保存的项目经验/);
	// 未启用（coding 存在但 experience 未接线）/ 群聊。
	assert.match(await command.execute(ctx({ coding: {} as never }), "/experience"), /未启用/);
	assert.match(await command.execute(ctx({ isGroup: true, coding }), "/experience"), /仅在管理员单聊/);
	assert.match(await command.execute(ctx({ coding }), "/experience bogus"), /用法/);
});
