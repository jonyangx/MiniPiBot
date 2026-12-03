import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hasUnixShell, skipUnless } from "../helpers.ts";
import {
	addHook,
	fireHooks,
	hooksPath,
	listHooks,
	loadHooks,
	removeHook,
	saveHooks,
	type Hook,
} from "../../src/ops/hooks.ts";

function tmpFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-hooks-"));
	return path.join(dir, "hooks.json");
}

test("hooks.json 读写与增删（同名覆盖、按 id 删除）", () => {
	const file = tmpFile();
	addHook(file, { id: "audit", event: "message", type: "command", argv: ["/bin/true"] });
	addHook(file, { id: "notify", event: "turn_end", type: "webhook", url: "https://example.com/hook" });
	assert.equal(loadHooks(file).length, 2);

	addHook(file, { id: "audit", event: "command", type: "command", argv: ["/bin/false"] });
	const hooks = loadHooks(file);
	assert.equal(hooks.length, 2, "同名覆盖不新增");
	assert.equal(hooks.find((h) => h.id === "audit")?.event, "command");

	assert.match(listHooks(file).summary, /audit/);
	assert.match(removeHook(file, "audit").summary, /已从/);
	assert.equal(loadHooks(file).length, 1);
	assert.throws(() => removeHook(file, "audit"), /未找到钩子/);
});

test("非法钩子被拒（坏 id / 未知事件 / 空 argv / 非 http url）", () => {
	const file = tmpFile();
	assert.throws(() => addHook(file, { id: "bad id", event: "message", type: "command", argv: ["/bin/true"] }), /只能含/);
	assert.throws(() => addHook(file, { id: "x", event: "nope" as never, type: "command", argv: ["/bin/true"] }), /未知事件/);
	assert.throws(() => addHook(file, { id: "x", event: "message", type: "command", argv: [] }), /argv/);
	assert.throws(() => addHook(file, { id: "x", event: "message", type: "webhook", url: "file:///etc/passwd" }), /http/);
});

test("配置文件损坏时按无钩子处理（不让 bot 起不来）", () => {
	const file = tmpFile();
	fs.writeFileSync(file, "{ not json");
	assert.deepEqual(loadHooks(file), []);
	assert.equal(listHooks(file).summary.includes("无钩子"), true);
});

test("command 钩子执行固定 argv，文本经环境变量传递（不进命令行）", { ...skipUnless(hasUnixShell, "spawn /bin/sh 需 POSIX shell") }, async () => {
	const file = tmpFile();
	const out = path.join(path.dirname(file), "out.txt");
	// 钩子把环境变量里的文本落盘：验证 payload 只经 env 传递。
	const hook: Hook = {
		id: "echo",
		event: "message",
		type: "command",
		argv: ["/bin/sh", "-c", `printf '%s' "$MINIPIBOT_HOOK_TEXT" > ${out}`],
	};
	saveHooks(file, [hook]);
	await fireHooks(loadHooks(file), { event: "message", text: "hello; rm -rf /", chatKey: "bot:u:u1" });
	assert.equal(fs.readFileSync(out, "utf8"), "hello; rm -rf /", "文本原样传递，不参与命令解析");
});

test("钩子失败不影响其他钩子（异常被吞、只记日志）", { ...skipUnless(hasUnixShell, "spawn /bin/sh 需 POSIX shell") }, async () => {
	const file = tmpFile();
	const ok = tmpFile();
	const hooks: Hook[] = [
		{ id: "boom", event: "message", type: "command", argv: ["/nonexistent/binary"] },
		{ id: "ok", event: "message", type: "command", argv: ["/bin/sh", "-c", `printf ok > ${ok}`] },
	];
	saveHooks(file, hooks);
	await assert.doesNotReject(fireHooks(loadHooks(file), { event: "message", text: "x" }));
	assert.equal(fs.readFileSync(ok, "utf8"), "ok", "失败钩子不影响后续钩子");
});

test("事件不匹配的钩子不触发", async () => {
	const file = tmpFile();
	const out = tmpFile();
	saveHooks(file, [{ id: "only-turn", event: "turn_end", type: "command", argv: ["/bin/sh", "-c", `printf x > ${out}`] }]);
	await fireHooks(loadHooks(file), { event: "message", text: "x" });
	assert.equal(fs.existsSync(out), false);
});

test("hooksPath 落在 stateDir 下", () => {
	assert.equal(hooksPath("/tmp/state"), path.join("/tmp/state", "hooks.json"));
});
