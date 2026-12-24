/**
 * F10（BRD-048）回归：信号转发/退出码映射的单一逻辑源（scripts/forward-signals.mjs）。
 *
 * 缺陷（审查报告 §3.1 F10）：bin/minipibot.js shim 与 scripts/dev.mjs 各自内联一份
 * 信号转发循环（同集 ["SIGTERM","SIGINT","SIGBREAK","SIGHUP"]、同 try/catch kill 形态），
 * 退出码映射口径不一：shim 复刻 128+n 全表（SIGINT 130 / SIGHUP 129 / SIGBREAK 149 /
 * 其余 143），dev.mjs 仅两类（SIGINT 130 / 其余一律 143）——SIGHUP 在 dev 面错报 143
 * （应为 129）。
 *
 * 修复契约：
 *   - 抽出 scripts/forward-signals.mjs 单一逻辑源：FORWARDED_SIGNALS 信号集、
 *     forwardSignals 转发注册（target 可注入——生产 process、测试 EventEmitter）、
 *     removeSignalForwarding（shim 复刻 child 信号死法前摘除）、signalExitCode 128+n 全表；
 *   - dev.mjs 退出码对齐 128+n 全表（SIGHUP 143→129、SIGBREAK 143→149 是有意的行为修正）；
 *     dev 与 shim 的残留语义差异在源码注释声明（shim 复刻信号死法 re-raise、dev 以
 *     128+n 码正常退出——wrapper 面父进程见普通退出码）；
 *   - 共用模块只用 ES2015 基础语法（shim 须在旧 Node 可解析，F5/BRD-047 版本守卫的
 *     friendly 报错不得因依赖模块语法炸掉）；
 *   - 两处调用面不再内联转发循环（防再重复的静态守卫）。
 *
 * dev.mjs 行为测试以夹具实跑（dev.mjs + forward-signals.mjs + dev-deps.mjs 复制进夹具，
 * deps 走借用布局同 windows-scripts.test.ts 先例；bin/minipibot.js 为 stub 常驻子进程），
 * 对 dev 进程投递信号、断言 dev 退出码 == 128+n 表。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEV_MJS = path.join(PROJECT_ROOT, "scripts", "dev.mjs");
const DEV_DEPS_MJS = path.join(PROJECT_ROOT, "scripts", "dev-deps.mjs");
const FORWARD_SIGNALS_MJS = path.join(PROJECT_ROOT, "scripts", "forward-signals.mjs");
const SHIM = path.join(PROJECT_ROOT, "bin", "minipibot.js");

test("F10：forward-signals 共用模块契约——128+n 退出码全表 + 信号集 + 可注入转发/摘除", async () => {
	const mod = await import(FORWARD_SIGNALS_MJS);
	assert.deepEqual(mod.FORWARDED_SIGNALS, ["SIGTERM", "SIGINT", "SIGBREAK", "SIGHUP"], "信号集应与 shim/dev 两面既有口径一致");
	assert.equal(mod.signalExitCode("SIGINT"), 130);
	assert.equal(mod.signalExitCode("SIGHUP"), 129, "SIGHUP 应为 129（shim 既有口径，dev 面对齐对象）");
	assert.equal(mod.signalExitCode("SIGBREAK"), 149);
	assert.equal(mod.signalExitCode("SIGTERM"), 143);
	assert.equal(mod.signalExitCode("SIGQUIT"), 143, "其余信号按 128+n 约定兜底 143（SIGTERM=15→143 同口径）");

	const { EventEmitter } = await import("node:events");
	const killed: string[] = [];
	const fakeChild = { kill: (sig: string) => { killed.push(sig); } };
	const target = new EventEmitter();
	mod.forwardSignals(fakeChild, ["SIGTERM", "SIGHUP"], target);
	target.emit("SIGTERM");
	target.emit("SIGHUP");
	assert.deepEqual(killed, ["SIGTERM", "SIGHUP"], "收到信号应转投 child");
	mod.removeSignalForwarding(["SIGTERM", "SIGHUP"], target);
	target.emit("SIGTERM");
	assert.deepEqual(killed, ["SIGTERM", "SIGHUP"], "摘除后不再转投");
});

test("F10：两处调用面不再内联信号转发循环，均走共用模块（防再重复静态守卫）", () => {
	const shimSrc = readFileSync(SHIM, "utf8");
	const devSrc = readFileSync(DEV_MJS, "utf8");
	assert.ok(shimSrc.includes("forward-signals"), "bin/minipibot.js 应 import scripts/forward-signals.mjs");
	assert.ok(devSrc.includes("forward-signals"), "scripts/dev.mjs 应 import ./forward-signals.mjs");
	assert.ok(!/for \(const sig of/.test(shimSrc), "shim 不得再内联转发循环");
	assert.ok(!/for \(const sig of/.test(devSrc), "dev 不得再内联转发循环");
});

// ————————————————————————— dev.mjs 行为（夹具实跑，信号投递） —————————————————————————

interface DevFixture {
	root: string;
	scriptsDir: string;
	readyMarker: string;
}

function makeDevFixture(t: TestContext): DevFixture {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-sigrelay-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const scriptsDir = path.join(root, "scripts");
	mkdirSync(scriptsDir, { recursive: true });
	copyFileSync(DEV_MJS, path.join(scriptsDir, "dev.mjs"));
	copyFileSync(DEV_DEPS_MJS, path.join(scriptsDir, "dev-deps.mjs"));
	// 修复后 dev.mjs import ./forward-signals.mjs——夹具需一并携带（修复前不存在则跳过）。
	if (existsSync(FORWARD_SIGNALS_MJS)) copyFileSync(FORWARD_SIGNALS_MJS, path.join(scriptsDir, "forward-signals.mjs"));

	// deps 借用布局（同 windows-scripts.test.ts 先例）：root 与 depsDir 双 package-lock
	// 逐字节一致 + 检出形制（package.json/src）齐备。
	const depsDir = path.join(root, "deps");
	for (const dir of [root, depsDir]) {
		mkdirSync(path.join(dir, "src"), { recursive: true });
		writeFileSync(path.join(dir, "package.json"), '{"name":"minipibot"}');
		writeFileSync(path.join(dir, "package-lock.json"), '{"lockfileVersion":3}');
	}
	mkdirSync(path.join(depsDir, "node_modules", "demo"), { recursive: true });
	writeFileSync(path.join(depsDir, "node_modules", "demo", "index.js"), "export const ok = 1;\n");

	// stub bin：常驻 node 子进程（写 ready marker 后 setInterval 保活，无信号处理器——
	// 收到转发信号按默认动作死于该信号，dev 的 exit 处理器才能走 signal 分支）。
	const binDir = path.join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	const stub = path.join(binDir, "minipibot.js");
	writeFileSync(stub, [
		'const fs = require("node:fs");',
		'try { fs.writeFileSync(process.env.MINIPIBOT_DEV_STUB_READY, "ready\\n"); } catch (e) {}',
		"setInterval(() => {}, 1000);",
		"",
	].join("\n"));
	chmodSync(stub, 0o755);
	return { root, scriptsDir, readyMarker: path.join(root, "stub-ready.marker") };
}

async function runDevSignal(t: TestContext, sig: NodeJS.Signals): Promise<number | null> {
	const fx = makeDevFixture(t);
	const env: NodeJS.ProcessEnv = { ...process.env, MINIPIBOT_DEPS_CHECKOUT: path.join(fx.root, "deps"), MINIPIBOT_DEV_STUB_READY: fx.readyMarker };
	delete env.MINIPIBOT_CHAT_SLOT;

	const dev = spawn(process.execPath, [path.join(fx.scriptsDir, "dev.mjs"), "--version"], {
		cwd: fx.root,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	t.after(() => {
		try { dev.kill("SIGKILL"); } catch { /* already exited */ }
	});

	// 等 stub 子进程就绪（dev → dev-deps → spawn stub 的全链就绪信号）。
	const deadline = Date.now() + 15_000;
	while (!existsSync(fx.readyMarker)) {
		if (dev.exitCode !== null || dev.signalCode !== null) throw new Error(`dev 提前退出: code=${dev.exitCode} signal=${dev.signalCode}`);
		if (Date.now() > deadline) throw new Error("stub 子进程就绪超时");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	await new Promise((resolve) => setTimeout(resolve, 100));

	const exitInfo = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
		const timer = setTimeout(() => resolve([-999, null]), 15_000);
		dev.once("exit", (code, signal) => {
			clearTimeout(timer);
			resolve([code, signal]);
		});
		dev.kill(sig);
	});
	const [code, exitSignal] = exitInfo;
	assert.equal(exitSignal, null, `dev 应以退出码（而非信号死亡）收场，实际 signal=${exitSignal}`);
	assert.notEqual(code, -999, "dev 投递信号后 15s 内未退出");
	return code;
}

test("F10：dev 面退出码对齐 128+n 全表——SIGHUP → 129（缺陷形态：一律 143）", async (t) => {
	const code = await runDevSignal(t, "SIGHUP");
	assert.equal(code, 129, `dev 收到 SIGHUP 转投后应按 128+n 以 129 退出（缺陷形态 143），实际 ${code}`);
});

test("F10：dev 面 SIGINT → 130（既有正确口径不回归）", async (t) => {
	const code = await runDevSignal(t, "SIGINT");
	assert.equal(code, 130, `实际 ${code}`);
});

test("F10：dev 面 SIGTERM → 143（既有正确口径不回归）", async (t) => {
	const code = await runDevSignal(t, "SIGTERM");
	assert.equal(code, 143, `实际 ${code}`);
});
