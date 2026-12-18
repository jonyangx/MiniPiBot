import assert from "node:assert/strict";
import net from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig, isWindows, skipUnless } from "../helpers.ts";
import { controlEndpoint, sendControlCommand, startControlChannel } from "../../src/ops/control-channel.ts";

/**
 * BRD-013 R2：本机控制通道。POSIX 用例走真实 unix socket（macOS/linux 开发机与 CI；
 * Windows 宿主按能力 skip——管道分支逻辑由注入用例覆盖）；端点形态/命名管道分支经注入覆盖。
 */

test("controlEndpoint: posix socket 路径 / win32 命名管道（含 stateDir 哈希）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	const config = fakeConfig(dir);
	assert.equal(controlEndpoint(config, { platform: "linux" }), path.join(dir, "ctrl.sock"));
	const pipe = controlEndpoint(config, { platform: "win32" });
	assert.match(pipe, /^\\\\\.\\pipe\\minipibot-ctrl-[0-9a-f]{8}$/);
	assert.notEqual(
		controlEndpoint(fakeConfig(path.join(dir, "other")), { platform: "win32" }),
		pipe,
		"不同 stateDir → 不同管道名",
	);
});

test("startControlChannel + sendControlCommand: 正确 token 下发 shutdown（真实 socket 往返）", { ...skipUnless(!isWindows, "unix socket 需 POSIX 宿主（Windows 走命名管道，逻辑同构）") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const reasons: Array<string | undefined> = [];
	const channel = await startControlChannel(config, { onShutdown: (reason) => reasons.push(reason) });
	t.after(() => channel.close());
	assert.ok(existsSync(path.join(dir, "ctrl-token")), "token 文件已创建");
	assert.equal((statSync(path.join(dir, "ctrl-token")).mode & 0o777), 0o600, "token 0600");

	const result = await sendControlCommand(config, "shutdown", { reason: "cli stop" });
	assert.equal(result.ok, true, result.detail);
	// 回执异步派发，稍等回调
	await new Promise((r) => setTimeout(r, 100));
	assert.deepEqual(reasons, ["cli stop"]);
});

test("sendControlCommand: 错误 token 被拒（服务不下发 shutdown）", { ...skipUnless(!isWindows, "unix socket 需 POSIX 宿主") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const reasons: Array<string | undefined> = [];
	const channel = await startControlChannel(config, { onShutdown: (reason) => reasons.push(reason) });
	t.after(() => channel.close());
	// 篡改 token 文件 → 客户端持有的秘密与服务不符
	writeFileSync(path.join(dir, "ctrl-token"), "wrong-token\n");
	const result = await sendControlCommand(config, "shutdown", { reason: "evil" });
	assert.equal(result.ok, false, "错误 token 必须被拒");
	await new Promise((r) => setTimeout(r, 100));
	assert.deepEqual(reasons, [], "shutdown 回调未被触发");
});

test("控制通道保留跨块 UTF-8 字符且只处理首帧", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	const config = fakeConfig(dir);
	const reasons: Array<string | undefined> = [];
	const channel = await startControlChannel(config, { onShutdown: (reason) => reasons.push(reason) });
	t.after(() => { channel.close(); rmSync(dir, { recursive: true, force: true }); });
	const token = readFileSync(path.join(dir, "ctrl-token"), "utf8").trim();
	const first = Buffer.from(`${JSON.stringify({ token, cmd: "shutdown", reason: "维护" })}\n`);
	const second = Buffer.from(`${JSON.stringify({ token, cmd: "shutdown", reason: "duplicate" })}\n`);
	const split = first.indexOf(Buffer.from("维")) + 1;
	const reply = await new Promise<string>((resolve, reject) => {
		let received = "";
		const socket = net.connect(controlEndpoint(config), () => {
			socket.write(first.subarray(0, split));
			setImmediate(() => socket.write(Buffer.concat([first.subarray(split), second])));
		});
		socket.setTimeout(3_000, () => socket.destroy(new Error("控制通道测试超时")));
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => { received += chunk; });
		socket.on("error", reject);
		socket.on("close", () => resolve(received));
	});
	assert.deepEqual(JSON.parse(reply), { ok: true });
	assert.deepEqual(reasons, ["维护"]);
});

test("sendControlCommand: token 缺失（服务未运行）→ ok:false + 引导", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const result = await sendControlCommand(config, "shutdown");
	assert.equal(result.ok, false);
	assert.match(result.detail, /无控制通道凭据/);
});

test("sendControlCommand: 端点不可达（服务已死）→ ok:false + 语义化失败", { ...skipUnless(!isWindows, "unix socket 需 POSIX 宿主") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	writeFileSync(path.join(dir, "ctrl-token"), "some-token\n"); // 有凭据但无人监听
	const result = await sendControlCommand(config, "shutdown", { timeoutMs: 1000 });
	assert.equal(result.ok, false);
	assert.match(result.detail, /不可达|超时|失败/);
});

test("startControlChannel: 关闭后端点清理（POSIX socket 文件移除）", { ...skipUnless(!isWindows, "unix socket 需 POSIX 宿主") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const channel = await startControlChannel(config, {});
	const endpoint = controlEndpoint(config, { platform: "linux" });
	assert.ok(existsSync(endpoint));
	channel.close();
	assert.ok(!existsSync(endpoint), "close 后 socket 文件已清理");
});

test("startControlChannel: stale socket 文件被启动清理（崩溃残留可重连）", { ...skipUnless(!isWindows, "unix socket 需 POSIX 宿主") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	writeFileSync(path.join(dir, "ctrl.sock"), "stale"); // 伪造残留（非 socket 普通文件同样阻断 listen）
	const channel = await startControlChannel(config, {});
	channel.close();
});

/** 协议层健壮性：非法 JSON / 无换行超长输入被忽略，不影响后续合法请求。 */
test("协议层: 非法 JSON / 无换行超长输入被忽略，不影响后续合法请求", { ...skipUnless(!isWindows, "unix socket 需 POSIX 宿主") }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = fakeConfig(dir);
	const reasons: Array<string | undefined> = [];
	const channel = await startControlChannel(config, { onShutdown: (reason) => reasons.push(reason) });
	const endpoint = controlEndpoint(config, { platform: "linux" });
	const token = readFileSync(path.join(dir, "ctrl-token"), "utf8").trim();

	const send = (payload: string): Promise<void> => new Promise((resolve) => {
		const socket = net.connect(endpoint, () => {
			socket.end(payload);
			setTimeout(() => { socket.destroy(); resolve(); }, 60);
		});
		socket.on("error", () => resolve());
	});
	await send("not-json\n");
	await send(Buffer.alloc(5000, "x").toString()); // 无换行超长
	await send(`${JSON.stringify({ token, cmd: "shutdown", reason: "after-garbage" })}\n`);
	await new Promise((r) => setTimeout(r, 150));
	channel.close();
	assert.deepEqual(reasons, ["after-garbage"], "垃圾输入不阻断合法请求");
});
