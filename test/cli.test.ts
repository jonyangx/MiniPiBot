import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { ChatMeta } from "../src/chat/router.ts";
import { parseCommand } from "../src/cli/index.ts";
import { TerminalChat } from "../src/cli/terminal-chat.ts";
import { isPidAlive, resolveBackend } from "../src/ops/service.ts";

const meta: ChatMeta = { isGroup: false, fromUserid: "tester" };

test("parseCommand: 已知命令大小写不敏感，未知/空返回 null", () => {
	for (const cmd of ["start", "STOP", "Doctor", "chat", "help"]) {
		assert.ok(parseCommand([cmd]), cmd);
	}
	assert.equal(parseCommand(["deploy"]), null);
	assert.equal(parseCommand([]), null);
});

test("resolveBackend: linux+unit 走 systemd，否则守护进程", () => {
	const exists = (p: string) => p === "/run/systemd/system" || p.endsWith(".service");
	assert.equal(resolveBackend(exists, "linux"), "systemd");
	assert.equal(resolveBackend(() => false, "linux"), "daemon");
	assert.equal(resolveBackend(exists, "darwin"), "daemon");
});

test("isPidAlive: 自身存活，已退出进程为 false", () => {
	assert.equal(isPidAlive(process.pid), true);
	const exited = spawnSync("true");
	assert.equal(isPidAlive(exited.pid), false);
});

test("TerminalChat: 逐行对话、/exit 退出、流式输出不加换行", async () => {
	const handled: string[] = [];
	const router = {
		handle: async (_key: string, text: string, _meta: ChatMeta, onDelta?: (d: string) => void) => {
			handled.push(text);
			onDelta?.("流式");
			return `echo:${text}`;
		},
	};
	const input = new PassThrough();
	const output = new PassThrough();
	let out = "";
	output.on("data", (c: Buffer) => {
		out += c.toString();
	});
	const chat = new TerminalChat({ router, chatKey: "k", meta, io: { input, output } });
	const done = chat.run("横幅");
	input.write("讲个笑话\n/exit\n");
	await done;
	assert.deepEqual(handled, ["讲个笑话"]);
	assert.match(out, /横幅/);
	assert.match(out, /流式/);
	assert.ok(!out.includes("echo:讲个笑话"), "流式输出后不应再打印整段答案");
	assert.match(out, /再见/);
});

test("TerminalChat: 无流式时打印完整答案，router 抛错输出错误提示", async () => {
	let fail = false;
	const router = {
		handle: async (_k: string, text: string) => {
			if (fail) throw new Error("模型不可用");
			fail = true;
			return `answer:${text}`;
		},
	};
	const input = new PassThrough();
	const output = new PassThrough();
	let out = "";
	output.on("data", (c: Buffer) => {
		out += c.toString();
	});
	const chat = new TerminalChat({ router, chatKey: "k", meta, io: { input, output } });
	const done = chat.run();
	input.write("hi\n再试\n/quit\n");
	await done;
	assert.match(out, /answer:hi/);
	assert.match(out, /出错了: 模型不可用/);
});
