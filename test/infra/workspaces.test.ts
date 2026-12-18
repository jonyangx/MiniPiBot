import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { CodingWorkspace, withWorkspaceRootLock } from "../../src/infra/workspaces.ts";
import { fakeConfig } from "../helpers.ts";

function fixture(t: TestContext): string {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-coding-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function lockFileFor(state: string, root: string): string {
	return path.join(state, "coding-locks", createHash("sha256").update(root).digest("hex"));
}

test("a selected workspace is locked for the complete turn and released on failure", async (t) => {
	const dir = fixture(t);
	const state = path.join(dir, "state");
	const project = path.join(dir, "project");
	mkdirSync(state);
	mkdirSync(project);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project, state } }));
	const first = new CodingWorkspace(fakeConfig(state), "first");
	const second = new CodingWorkspace(fakeConfig(state), "second");
	assert.throws(() => first.select("state"), /状态目录/);
	assert.throws(() => first.select("unknown"), /未配置/);
	first.select("project");
	second.select("project");

	// 并发独立链：整轮期间第二持有者 fail-fast（跨链/跨进程互斥不变量）。
	let release: (() => void) | undefined;
	const held = first.run(async () => {
		await new Promise<void>((resolve) => { release = resolve; });
	});
	t.after(() => release?.());
	await assert.rejects(second.run(async () => assert.fail("second owner")), /已有任务运行/);
	release?.();
	await held;

	// 同链重入（router 整轮锁 → pi_code_agent / /doc / 外部引擎 嵌套取锁）：直接放行，不再自撞 EEXIST。
	assert.equal(await first.run(async () => first.run(async () => "nested")), "nested");
	// 重入帧抛错：锁文件仍由 depth 归零帧清理，不泄漏。
	await assert.rejects(
		first.run(async () => first.run(async () => { throw new Error("inner boom"); })),
		/inner boom/,
	);
	// 同链重入彼此串行（并行 delegate 子任务排队，不在同一工作区交叠）。
	let peak = 0;
	let active = 0;
	await first.run(async () => {
		await Promise.all([
			first.run(async () => { active += 1; peak = Math.max(peak, active); await sleep(30); active -= 1; }),
			first.run(async () => { active += 1; peak = Math.max(peak, active); await sleep(10); active -= 1; }),
		]);
	});
	assert.equal(peak, 1, "同链重入 FIFO 串行");
	// 释放后第二持有者可用（失败/正常路径均不泄漏锁文件）。
	assert.equal(await second.run(async () => "available"), "available");
	assert.equal(existsSync(lockFileFor(state, first.root())), false, "锁文件已随最外层释放删除");
});

test("fire-and-forget reentrant holds the lock file until it finishes", async (t) => {
	const dir = fixture(t);
	const state = path.join(dir, "state");
	const project = path.join(dir, "project");
	mkdirSync(state);
	mkdirSync(project);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project, state } }));
	const first = new CodingWorkspace(fakeConfig(state), "first");
	const second = new CodingWorkspace(fakeConfig(state), "second");
	first.select("project");
	second.select("project");
	const lockFile = lockFileFor(state, first.root());

	// 外层先完成、同链 fire-and-forget 重入仍在跑（delegate startSlot 形态）：
	// 锁文件不得提前消失，跨进程保护持续到重入帧结束；最后归零的重入帧负责删除。
	let innerRelease: (() => void) | undefined;
	let inner: Promise<void> | undefined;
	await first.run(async () => {
		inner = first.run(async () => {
			await new Promise<void>((resolve) => { innerRelease = resolve; });
		}).then(() => undefined, () => undefined);
	});
	assert.equal(existsSync(lockFile), true, "外层完成后重入帧仍持有锁文件");
	await assert.rejects(second.run(async () => {}), /已有任务运行/, "重入帧在途时独立链仍互斥");
	innerRelease?.();
	await inner;
	assert.equal(existsSync(lockFile), false, "重入帧结束后锁文件删除");
	// 句柄已关闭：陈旧上下文的迟到取锁走 wx 正常竞争，不复活死句柄。
	assert.equal(await second.run(async () => "fresh"), "fresh");
});

test("withWorkspaceRootLock nests distinct roots in one chain and serializes reentrants per root", async (t) => {
	const dir = fixture(t);
	const state = path.join(dir, "state");
	const project = path.join(dir, "project");
	mkdirSync(state);
	mkdirSync(project);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project, state } }));
	const wsA = new CodingWorkspace(fakeConfig(state), "a");
	const wsB = new CodingWorkspace(fakeConfig(state), "b");
	wsA.select("project");
	// root A → root B → 再重入 A、B：跨 root 嵌套各自记账，互不误判。
	const order: string[] = [];
	await wsA.run(async () => {
		await wsB.run(async () => {
			await wsA.run(async () => order.push("A-reentry"));
			await wsB.run(async () => order.push("B-reentry"));
			order.push("B-body");
		});
		order.push("A-body");
	});
	assert.deepEqual(order, ["A-reentry", "B-reentry", "B-body", "A-body"]);
	assert.equal(existsSync(lockFileFor(state, wsA.root())), false);
	assert.equal(existsSync(lockFileFor(state, wsB.root())), false);
});

test("stale workspace lock recovery: dead owner PID lock is cleared, live owner lock still fails fast", async (t) => {
	const dir = fixture(t);
	const state = path.join(dir, "state");
	const project = path.join(dir, "project");
	mkdirSync(state);
	mkdirSync(project);
	writeFileSync(path.join(state, "workspaces.json"), JSON.stringify({ workspaces: { project, state } }));
	const ws = new CodingWorkspace(fakeConfig(state), "stale");
	ws.select("project");
	const lockFile = lockFileFor(state, ws.root());
	mkdirSync(path.dirname(lockFile), { recursive: true });
	// 陈旧锁：持有者 PID 已不存在（异常退出/强杀未清理）→ 自动清锁并成功获取。
	writeFileSync(lockFile, "999999999\n", { mode: 0o600 });
	assert.equal(await ws.run(async () => "recovered"), "recovered");
	assert.equal(existsSync(lockFile), false, "锁随正常释放删除");
	// 存活持有者锁（本测试进程 pid）：仍 fail-fast。
	writeFileSync(lockFile, `${process.pid}\n`, { mode: 0o600 });
	await assert.rejects(ws.run(async () => "blocked"), /已有任务运行/);
	rmSync(lockFile, { force: true });
});
