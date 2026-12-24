/**
 * F2（BRD-047）回归：scripts/start.sh 拉起启动看门狗的 phase 判定行为测试（stub 实跑）。
 *
 * 缺陷（审查报告 §3.1 F2）：start.sh 以 `grep -q '"phase": "restarting"'` 固定串解析
 * active.json——依赖写入端 durable-write 的 `JSON.stringify(x, null, 2)` 带空格格式；
 * 写入端一旦改为紧凑序列化或键序调整，grep 静默不中 → 看门狗不被拉起（防变砖第一道
 * 防线静默失效，且无告警）。boot-guard.sh 同文件已用宽松 field() sed 提取、
 * boot-guard.mjs 用 JSON.parse——三处解析方式不一。
 *
 * 修复契约：start.sh 改用与 boot-guard.sh 相同的 field() 宽松字段提取 phase，不再依赖
 * 整行固定串。测试以 stub 环境实跑 start.sh（stub 可执行文件走快失败/存活两条路径、
 * stub boot-guard.sh 记录被拉起事实），断言：
 *   - 紧凑格式 active.json（缺陷形态）下两条路径（启动失败线 66 / 启动成功线 79）都拉起看门狗；
 *   - 带空格 pretty 格式（现行写入端格式）下拉起行为不回归（放行面不扩大）；
 *   - phase 非 restarting 时仍不拉起（门禁语义保持）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { hasUnixShell, isWindows, skipUnless } from "../helpers.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const START_SH = path.join(PROJECT_ROOT, "scripts", "start.sh");

function waitFor(t: TestContext, cond: () => boolean, timeoutMs: number, what: string): void {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (cond()) return;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
	}
	assert.ok(cond(), `等待超时（${timeoutMs}ms）：${what}`);
}

interface LaunchFixture {
	root: string;
	stateDir: string;
	marker: string;
	run: () => { status: number | null; stdout: string; stderr: string };
}

/**
 * stub 启动环境：scripts/ 目录放真实 start.sh 副本 + 记录拉起事实的 stub boot-guard.sh；
 * MINIPIBOT_COMPILED_EXECUTABLE 指向 stub 可执行文件（exitNow=true 立即退出走启动失败
 * 线 66，false 存活 4s 走启动成功线 79 并自行退出）。
 */
function makeFixture(t: TestContext, { exitNow }: { exitNow: boolean }): LaunchFixture {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-startsh-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const scriptsDir = path.join(root, "scripts");
	const stateDir = path.join(root, "state");
	mkdirSync(scriptsDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	copyFileSync(START_SH, path.join(scriptsDir, "start.sh"));

	const marker = path.join(root, "boot-guard-invoked.marker");
	writeFileSync(path.join(scriptsDir, "boot-guard.sh"), [
		"#!/bin/sh",
		`printf 'invoked fast_fail=%s launch_mode=%s\\n' "\${MINIPIBOT_BOOT_FAILED_FAST:-0}" "\${MINIPIBOT_LAUNCH_MODE:-}" >> "$MINIPIBOT_STUB_MARKER"`,
		"exit 0",
		"",
	].join("\n"));
	chmodSync(path.join(scriptsDir, "boot-guard.sh"), 0o755);

	const bin = path.join(root, exitNow ? "stub-exit.bin" : "stub-live.bin");
	writeFileSync(bin, exitNow ? "#!/bin/sh\nexit 1\n" : "#!/bin/sh\nsleep 4\n");
	chmodSync(bin, 0o755);

	const run = () => {
		const res = spawnSync("/bin/sh", [path.join(scriptsDir, "start.sh"), "start"], {
			cwd: root,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				MINIPIBOT_STATE_DIR: stateDir,
				MINIPIBOT_COMPILED_EXECUTABLE: bin,
				MINIPIBOT_STUB_MARKER: marker,
			},
		});
		return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
	};
	return { root, stateDir, marker, run };
}

function writeActive(stateDir: string, body: string): void {
	mkdirSync(path.join(stateDir, "self-repair"), { recursive: true });
	writeFileSync(path.join(stateDir, "self-repair", "active.json"), body);
}

test("F2：紧凑格式 active.json + 启动失败（线 66）→ 仍拉起看门狗（field 提取不再依赖序列化空格）", {
	...skipUnless(hasUnixShell && !isWindows, "start.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t, { exitNow: true });
	// 缺陷形态：写入端紧凑序列化（无 `"phase": ` 空格）——现行 grep 固定串静默不中。
	writeActive(fx.stateDir, '{"project":"self","phase":"restarting","repairId":"rep-compact-fail"}\n');
	const res = fx.run();
	assert.equal(res.status, 1, `启动应判失败，stderr: ${res.stderr}`);
	assert.ok(res.stderr.includes("启动失败"), "应走启动失败分支");
	waitFor(t, () => existsSync(fx.marker), 5000, "看门狗未被拉起（grep 固定串解析漂移即静默失效）");
	const markerBody = readMarker(fx.marker);
	assert.ok(markerBody.includes("fast_fail=1"), `快失败信号应传递给看门狗，实际：${markerBody}`);
});

test("F2：带空格 pretty 格式（现行写入端格式）+ 启动失败 → 拉起行为不回归（放行面不扩大）", {
	...skipUnless(hasUnixShell && !isWindows, "start.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t, { exitNow: true });
	// 现行 durable-write 格式（JSON.stringify(x, null, 2)）——修复前后都必须拉起。
	writeActive(fx.stateDir, [
		"{",
		'  "repairId": "rep-pretty-fail",',
		'  "project": "self",',
		'  "phase": "restarting",',
		'  "updatedAt": 1766600000000',
		"}",
		"",
	].join("\n"));
	const res = fx.run();
	assert.equal(res.status, 1, `启动应判失败，stderr: ${res.stderr}`);
	waitFor(t, () => existsSync(fx.marker), 5000, "看门狗未被拉起（现行格式放行面回归）");
	assert.ok(readMarker(fx.marker).includes("fast_fail=1"), "快失败信号应传递");
});

test("F2：紧凑格式 active.json + 启动成功（线 79）→ 仍拉起看门狗（无 MINIPIBOT_BOOT_FAILED_FAST）", {
	...skipUnless(hasUnixShell && !isWindows, "start.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t, { exitNow: false });
	writeActive(fx.stateDir, '{"project":"self","phase":"restarting","repairId":"rep-compact-ok"}\n');
	const res = fx.run();
	assert.equal(res.status, 0, `启动应判成功，stderr: ${res.stderr}`);
	assert.ok(res.stdout.includes("已在后台启动"), "应走启动成功分支");
	waitFor(t, () => existsSync(fx.marker), 10000, "启动成功线看门狗未被拉起");
	const markerBody = readMarker(fx.marker);
	assert.ok(markerBody.includes("fast_fail=0"), `成功线不应带快失败信号，实际：${markerBody}`);
	assert.ok(markerBody.includes("launch_mode=launcher"), "成功线应带 launcher 模式");
});

test("F2：phase 非 restarting（现行 pretty 格式）→ 仍不拉起看门狗（门禁语义保持）", {
	...skipUnless(hasUnixShell && !isWindows, "start.sh 需 POSIX /bin/sh（非 Windows）"),
}, (t) => {
	const fx = makeFixture(t, { exitNow: true });
	writeActive(fx.stateDir, [
		"{",
		'  "repairId": "rep-verified",',
		'  "project": "self",',
		'  "phase": "verified"',
		"}",
		"",
	].join("\n"));
	const res = fx.run();
	assert.equal(res.status, 1, `启动应判失败，stderr: ${res.stderr}`);
	// 给后台轮询留出余量后确认看门狗确实未被拉起。
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
	assert.ok(!existsSync(fx.marker), "phase 非 restarting 不应拉起看门狗");
});

function readMarker(marker: string): string {
	return existsSync(marker) ? readFileSync(marker, "utf8") : "";
}
