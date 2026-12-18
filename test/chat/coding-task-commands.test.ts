/** BRD-025 R2：/code 任务子命令路由 + 与自由任务文本的兼容边界。 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TurnSession } from "../../src/agent/session.ts";
import { defaultCommands, type CommandContext } from "../../src/chat/commands.ts";

const meta = { isGroup: false, fromUserid: "u1" };

function fakeCtx(over: Partial<CommandContext> = {}): CommandContext {
	return {
		key: "k",
		session: {} as TurnSession,
		isGroup: false,
		meta,
		...over,
	} as unknown as CommandContext;
}

function codingCtx(calls: Array<{ sub: string; arg: string | undefined; flags: unknown }>, over: Partial<CommandContext> = {}): CommandContext {
	return fakeCtx({
		coding: {
			workspace: { select: () => "", status: () => "", run: () => "", root: () => "" },
			availableEngines: () => ["pi", "claude", "agy"],
			executeExternal: async () => "external",
			runPi: async (task: string) => `pi:${task}`,
			taskCommand: async (sub: string, arg: string | undefined, flags: Record<string, unknown> | undefined) => {
				calls.push({ sub, arg, flags });
				return `task:${sub}:${arg}:${Boolean((flags as { confirm?: boolean })?.confirm)}${Boolean((flags as { yes?: boolean })?.yes) ? "+yes" : ""}`;
			},
		} as never,
		...over,
	});
}

const codeCommand = defaultCommands().find((command) => command.matches("/code x"))!;

test("BRD-025 /code 子命令：status/diff/checkpoints/resume/cancel/rollback 单点分派", async () => {
	const calls: Array<{ sub: string; arg: string | undefined; flags: unknown }> = [];
	const ctx = codingCtx(calls);
	assert.match(await codeCommand.execute(ctx, "/code status"), /task:status:/);
	assert.match(await codeCommand.execute(ctx, "/code diff ct-a1b2c3-deadbeef"), /task:diff:ct-a1b2c3-deadbeef/);
	assert.match(await codeCommand.execute(ctx, "/code checkpoints"), /task:checkpoints:/);
	assert.match(await codeCommand.execute(ctx, "/code resume ct-a1b2c3-deadbeef --confirm"), /task:resume:ct-a1b2c3-deadbeef:true/);
	assert.match(await codeCommand.execute(ctx, "/code resume"), /task:resume:/);
	assert.match(await codeCommand.execute(ctx, "/code rollback 3 --yes"), /task:rollback:3:true\+yes|task:rollback:3:.*yes/);
	assert.match(await codeCommand.execute(ctx, "/code cancel ct-a1b2c3-deadbeef"), /task:cancel:ct-a1b2c3-deadbeef/);
	assert.equal(calls.length, 7);
});

test("BRD-025 /code 子命令与自由任务文本兼容（R2 定稿核对）", async () => {
	const calls: Array<{ sub: string; arg: string | undefined; flags: unknown }> = [];
	const ctx = codingCtx(calls);
	// 非 id 形态参数回落自由任务流（引擎 pi → runPi）。
	assert.equal(await codeCommand.execute(ctx, "/code diff 两个模块的性能差异"), "pi:diff 两个模块的性能差异");
	assert.equal(await codeCommand.execute(ctx, "/code resume 重构 x 模块"), "pi:resume 重构 x 模块");
	assert.equal(calls.length, 0, "未进入任务子命令分派");
	// 子命令词无词边界不误判。
	assert.equal(await codeCommand.execute(ctx, "/code statusquo 优化"), "pi:statusquo 优化");
	// resume/cancel/rollback 带 id 校验：非 id 形态回落自由任务流（保持 /code 自由文本兼容）。
	assert.equal(await codeCommand.execute(ctx, "/code resume 某任务 3"), "pi:resume 某任务 3");
	// 裸 /code 用法含子命令清单。
	assert.match(await codeCommand.execute(ctx, "/code"), /status.*diff.*checkpoints/s);
});

test("BRD-025 /code 子命令：无 taskCommand（编码面关闭）给出可读提示", async () => {
	const ctx = fakeCtx({ coding: { workspace: { root: () => "" }, availableEngines: () => ["pi"], executeExternal: async () => "", runPi: async () => "" } as never });
	assert.match(await codeCommand.execute(ctx, "/code status"), /任务持久化入口未启用/);
});

test("BRD-025 /code 子命令：群聊与无 coding 资源维持 codingDenied", async () => {
	const ctx = fakeCtx();
	assert.match(await codeCommand.execute(ctx, "/code status"), /仅在管理员单聊/);
	assert.match(await codeCommand.execute(fakeCtx({ isGroup: true }), "/code status"), /仅在管理员单聊/);
});
