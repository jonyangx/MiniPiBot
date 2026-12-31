/**
 * [会话单源 2026-12-31] runEaseCli 的 EASE_DIR 注入测试（真实 spawn、hermetic 假 bin）。
 *
 * 背景（复盘：bot /ease watch 收不到宿主桥信息）：ease-bridge 的 CLI spawn 此前不注入
 * env，继承 serve 真实 HOME → 会话落 ~/.ease 旧存储，与技能单源（~/.minipibot/.ease）
 * 互踢——网关 SessionRegistry 是 last-wins 单会话，两侧自愈重登互杀。本测试锁定收敛
 * 语义：stateDir 传入即注入 EASE_DIR=<stateDir>/.ease；显式 process.env.EASE_DIR 优先
 * （setdefault，同 skill child_env 纪律）；stateDir 未传保持历史行为（不注入）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runEaseCli, easeSessionDir } from "../../src/ops/ease-bridge.ts";
import { resetEaseBinCache } from "../../src/ops/ease-cli-resolve.ts";

/** 假 ease-cli：回显子进程看到的 EASE_DIR（空则回显 "<unset>"）。 */
const makeFakeBin = async (dir: string): Promise<string> => {
	const script = path.join(dir, "fake-ease-cli");
	await writeFile(script, '#!/bin/sh\necho "EASE_DIR=${EASE_DIR:-<unset>}"\n', { mode: 0o755 });
	return script;
};

test("stateDir 传入 → 子进程 EASE_DIR=<stateDir>/.ease（桥与技能单源收敛）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "ease-env-"));
	try {
		const bin = await makeFakeBin(dir);
		resetEaseBinCache();
		const res = await runEaseCli({ bin, stateDir: "/tmp/fake-state" }, ["status"]);
		assert.equal(res.error, undefined, `不应报错：${res.error}`);
		assert.equal(res.ok, true, `exit 应为 0（实测 exitCode=${res.exitCode}）`);
		assert.equal(res.stdout.trim(), "EASE_DIR=/tmp/fake-state/.ease", `子进程应看到单源目录（实测 ${res.stdout.trim()}）`);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("process.env.EASE_DIR 显式设置优先（setdefault 语义，同 skill child_env）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "ease-env-"));
	const prev = process.env.EASE_DIR;
	process.env.EASE_DIR = "/explicit/ease-dir";
	try {
		const bin = await makeFakeBin(dir);
		resetEaseBinCache();
		const res = await runEaseCli({ bin, stateDir: "/tmp/fake-state" }, ["status"]);
		assert.equal(res.ok, true);
		assert.equal(res.stdout.trim(), "EASE_DIR=/explicit/ease-dir", `显式 env 应透传不被覆盖（实测 ${res.stdout.trim()}）`);
	} finally {
		if (prev === undefined) delete process.env.EASE_DIR;
		else process.env.EASE_DIR = prev;
		await rm(dir, { recursive: true, force: true });
	}
});

test("stateDir 未传 → 不注入（历史行为保持：裸调用零 env 改动）", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "ease-env-"));
	const prev = process.env.EASE_DIR;
	delete process.env.EASE_DIR;
	try {
		const bin = await makeFakeBin(dir);
		resetEaseBinCache();
		const res = await runEaseCli({ bin }, ["status"]);
		assert.equal(res.ok, true);
		assert.equal(res.stdout.trim(), "EASE_DIR=<unset>", `未传 stateDir 不应注入（实测 ${res.stdout.trim()}）`);
	} finally {
		if (prev !== undefined) process.env.EASE_DIR = prev;
		await rm(dir, { recursive: true, force: true });
	}
});

test("easeSessionDir 单源拼接：<stateDir>/.ease", () => {
	assert.equal(easeSessionDir("/home/u/.minipibot"), "/home/u/.minipibot/.ease");
	assert.equal(easeSessionDir("/opt/bot"), "/opt/bot/.ease");
});
