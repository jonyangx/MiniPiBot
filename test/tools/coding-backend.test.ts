import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createWslCodingBackend,
	localCodingBackend,
	windowsCodingFaceGate,
	wslCommandArgs,
	resolveCodingBackend,
	resetCodingBackendCache,
	type BackendCliRunner,
} from "../../tools/coding-backend.ts";
import { runCodingCommand } from "../../tools/coding-exec.ts";
import { fakeConfig, isWindows } from "../helpers.ts";

test("local 后端回归：runCodingCommand 门禁链 + local 执行（平台 shell 真实执行）", async (t) => {
	const fs = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-local-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	// POSIX 管道命令真实执行；win32 经 cmd.exe 批处理执行 cmd 方言命令。
	const command = isWindows ? "echo a && echo b" : "printf 'a\\nb\\nc' | sort | head -1";
	const result = await runCodingCommand(command, { cwd: dir, timeoutMs: 10_000 });
	assert.equal(result.exitCode, 0, "命令经 local 后端照常执行");
});

test("local 后端 win32：真实 cmd.exe 批处理执行（echo hi / cmd 方言命令）", async (t) => {
	if (!isWindows) return; // 平台专属：仅 win32 验证真实 cmd 执行
	const fs = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-local-win-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const backend = localCodingBackend();
	const r1 = await backend.run("echo hi", { cwd: dir, timeoutMs: 10_000 });
	assert.equal(r1.exitCode, 0, "echo hi 经 cmd.exe 批处理 exitCode 0");
	const r2 = await backend.run("echo a && echo b", { cwd: dir, timeoutMs: 10_000 });
	assert.equal(r2.exitCode, 0, "cmd 方言命令 echo a && echo b exitCode 0");
});

/* ---------------- BRD-013 R5.3/R5：WSL2 后端 + Windows 原生编码面闸门 ---------------- */

test("R5.3: wslCommandArgs——distro 与默认发行版两种形态 pin", () => {
	assert.deepEqual(
		wslCommandArgs("Ubuntu-24.04", "/mnt/c/wk", "echo hi"),
		["-d", "Ubuntu-24.04", "--cd", "/mnt/c/wk", "--", "/bin/bash", "--noprofile", "--norc", "-c", "echo hi"],
	);
	assert.deepEqual(
		wslCommandArgs(undefined, "/wk", "pwd"),
		["--cd", "/wk", "--", "/bin/bash", "--noprofile", "--norc", "-c", "pwd"],
	);
});

test("R5.3: WSL 后端 fail-closed——wsl 探测失败明确报错，不回退 local", async () => {
	const calls: string[][] = [];
	const runner: BackendCliRunner = async (args) => { calls.push(args); return { code: 1, stdout: "", stderr: "no distro" }; };
	const backend = createWslCodingBackend({ runner });
	await assert.rejects(
		() => backend.run("echo hi", { cwd: "C:\\wk", timeoutMs: 5000 }),
		/WSL 编码后端不可用.*绝不回退 local/s,
	);
	assert.deepEqual(calls, [["--status"]], "探测失败后不执行命令");
	// 失败缓存：后续调用不再重复探测
	await assert.rejects(() => backend.run("echo hi", { cwd: "C:\\wk", timeoutMs: 5000 }), /不可用/);
	assert.equal(calls.length, 1);
});

test("R5.3: WSL 后端命令路由——--cd 经路径互转、退出码透传、onData 流式", async () => {
	const calls: string[][] = [];
	const chunks: Buffer[] = [];
	const runner: BackendCliRunner = async (args, opts) => {
		calls.push(args);
		opts?.onData?.(Buffer.from("out"));
		return { code: 0, stdout: "out", stderr: "" };
	};
	const backend = createWslCodingBackend({ distro: "Ubuntu-24.04", runner });
	const result = await backend.run("echo hi", { cwd: "C:\\Users\\x\\wk", timeoutMs: 5000, onData: (c) => chunks.push(c) });
	assert.equal(result.exitCode, 0);
	// 首次调用含 --status 探测，随后命令路由（--cd 经 Windows→WSL 路径互转）。
	assert.deepEqual(calls, [
		["--status"],
		["-d", "Ubuntu-24.04", "--cd", "/mnt/c/Users/x/wk", "--", "/bin/bash", "--noprofile", "--norc", "-c", "echo hi"],
	]);
	assert.equal(chunks.length, 1);
	// 发行版内路径（\\wsl.localhost\…）不经 /mnt 直达
	const routed: string[][] = [];
	const runnerWrap: BackendCliRunner = async (args) => { routed.push(args); return { code: 0, stdout: "", stderr: "" }; };
	const inner = createWslCodingBackend({ distro: "U", runner: runnerWrap });
	await inner.run("pwd", { cwd: "\\\\wsl.localhost\\Ubuntu-24.04\\home\\x", timeoutMs: 5000 });
	assert.equal(routed[1]?.[routed[1].indexOf("--cd") + 1], "/home/x", "发行版内路径直达（不经 /mnt）");
});

test("R5.3: WSL 后端——UNC 工作区 fail-closed 拒绝、POSIX 宿主未注入 runner 拒绝", async () => {
	const backend = createWslCodingBackend({ runner: async () => ({ code: 0, stdout: "", stderr: "" }) });
	await assert.rejects(
		() => backend.run("echo hi", { cwd: "\\\\server\\share\\wk", timeoutMs: 5000 }),
		/UNC/,
	);
	// 当前测试宿主非 Windows（macOS/linux CI）——未注入 runner 即配置错误。
	const real = createWslCodingBackend();
	await assert.rejects(() => real.run("echo hi", { cwd: "C:\\wk", timeoutMs: 5000 }), /仅支持 Windows 宿主/);
});

test("R5: windowsCodingFaceGate 矩阵——非 win32 恒允许；win32 需 wsl 后端或显式确认", () => {
	assert.deepEqual(windowsCodingFaceGate({ platform: "linux" }), { allowed: true });
	assert.deepEqual(windowsCodingFaceGate({ platform: "darwin" }), { allowed: true });
	const denied = windowsCodingFaceGate({ platform: "win32", backend: "local" });
	assert.equal(denied.allowed, false);
	assert.match(denied.reason ?? "", /默认关闭/);
	assert.match(denied.reason ?? "", /NATIVE_CONFIRM/);
	assert.deepEqual(windowsCodingFaceGate({ platform: "win32", backend: "wsl" }), { allowed: true });
	assert.deepEqual(windowsCodingFaceGate({ platform: "win32", backend: "local", confirm: "1" }), { allowed: true });
});

test("R5.3: resolveCodingBackend——local 默认 / wsl 单例（key 含 distro）", () => {
	resetCodingBackendCache();
	const local = resolveCodingBackend(fakeConfig("/tmp/x"));
	assert.equal((local as { name?: string }).name, "local", "缺省配置 → local 后端");
	const wsl = resolveCodingBackend({ codingBackend: "wsl", wslDistro: "Ubuntu-24.04" });
	assert.equal((wsl as { name?: string }).name, "wsl");
	const again = resolveCodingBackend({ codingBackend: "wsl", wslDistro: "Ubuntu-24.04" });
	assert.equal(wsl, again);
	const other = resolveCodingBackend({ codingBackend: "wsl", wslDistro: "Debian" });
	assert.notEqual(wsl, other, "distro 变更 → 新后端实例");
	resetCodingBackendCache();
});

/* ---------------- BRD-008 B（FR-8）：能力披露与运行时探测 ---------------- */

test("backendCapabilities：local/wsl 五维披露（执行/持久化/进程/网络/状态）", async () => {
	const { backendCapabilities } = await import("../../tools/coding-backend.ts");
	const local = backendCapabilities("local");
	assert.match(local.filePersistence, /宿主工作区卷/);
	assert.match(local.processLifecycle, /SIGKILL 进程组/);
	const wsl = backendCapabilities("wsl");
	assert.match(wsl.commandExecution, /wsl\.exe/);
	assert.match(wsl.stateSemantics, /环境即状态/);
});

test("probeBackend：local 恒可用（macOS bwrap 缺席 → gate-only 降级附注）", async () => {
	const { probeBackend } = await import("../../tools/coding-backend.ts");
	const local = await probeBackend({ codingBackend: "local", stateDir: "/tmp" });
	assert.equal(local.available, true);
	// sandboxMode=off（显式关闭）→ gate-only 降级原因可辨（不依赖沙箱探测）。
	const off = await probeBackend({ codingBackend: "local", sandboxMode: "off" } as never);
	assert.equal(off.available, true);
	assert.ok(off.degradations.some((entry) => entry.code === "sandbox_gate_only"), "sandbox off → gate-only 降级可解释");
	// 完整 config（macOS 开发机 bwrap 不可用 / Linux 沙箱激活均如实披露）。
	const { fakeConfig } = await import("../helpers.ts");
	const fs = await import("node:fs");
	const path = await import("node:path");
	const os = await import("node:os");
	const fullPath = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-probe-"));
	const full = await probeBackend(fakeConfig(fullPath));
	assert.equal(full.available, true);
	if (process.platform !== "linux") {
		assert.ok(full.degradations.some((entry) => entry.code === "sandbox_gate_only"), "bwrap 缺席 → gate-only 降级可解释");
	}
	fs.rmSync(fullPath, { recursive: true, force: true });
});

test("backendStatusLine：local 行带生效标注与降级附注", async () => {
	const { backendStatusLine } = await import("../../tools/coding-backend.ts");
	const localLine = await backendStatusLine({ codingBackend: "local", stateDir: "/tmp" });
	assert.match(localLine, /local（生效/);
});

test("WSL approval pins the selected default and uses explicit distro argv", async () => {
	let defaultDistro = "Ubuntu Dev";
	const calls: string[][] = [];
	const backend = createWslCodingBackend({
		runner: async (args) => {
			calls.push(args);
			if (args[0] === "--list") {
				return { code: 0, stdout: `  NAME          STATE           VERSION\r\n* ${defaultDistro}    Stopped         2\r\n`, stderr: "" };
			}
			return { code: 0, stdout: "", stderr: "" };
		},
	});
	assert.equal(typeof backend.bindApprovalTarget, "function");
	const cwd = "C:\\wk";
	const requested = await backend.bindApprovalTarget!(cwd);
	assert.equal(requested.approvalTargetLabel, "Ubuntu Dev");
	assert.ok(requested.approvalTarget);

	defaultDistro = "Debian";
	const atApproval = await backend.bindApprovalTarget!(cwd);
	assert.equal(atApproval.approvalTargetLabel, "Debian");
	assert.notEqual(atApproval.approvalTarget, requested.approvalTarget);
	assert.equal(calls.filter((args) => args[0] === "--list").length, 2);
	await requested.run("pwd", { cwd, timeoutMs: 1000 });
	assert.deepEqual(calls.at(-1)?.slice(0, 2), ["-d", "Ubuntu Dev"]);
});

test("WSL approval rejects a missing or ambiguous default without starting a command", async () => {
	for (const stdout of ["  Debian    Running         2\r\n", "* Ubuntu    Running         2\r\n* Debian    Stopped         2\r\n"]) {
		const calls: string[][] = [];
		const backend = createWslCodingBackend({
			runner: async (args) => {
				calls.push(args);
				return { code: 0, stdout, stderr: "" };
			},
		});
		assert.equal(typeof backend.bindApprovalTarget, "function");
		await assert.rejects(() => backend.bindApprovalTarget!("C:\\wk"), /默认发行版/);
		assert.deepEqual(calls, [["--list", "--verbose"]]);
	}
});

test("WSL approval attaches the distro to the snapshot and keeps it through dispatch", async () => {
	let defaultDistro = "Ubuntu";
	const calls: string[][] = [];
	const backend = createWslCodingBackend({
		runner: async (args) => {
			calls.push(args);
			return { code: 0, stdout: args[0] === "--list" ? `* ${defaultDistro}    Running         2\r\n` : "", stderr: "" };
		},
	});
	const cwd = "C:\\wk";
	const result = await runCodingCommand("fixture-command", {
		cwd, timeoutMs: 1000, backend,
		requestApprovalAndWait: async (_command, _why, snapshot) => {
			assert.equal(snapshot?.workspaceRoot, cwd);
			assert.equal(snapshot?.backendTargetLabel, "Ubuntu");
			assert.ok(snapshot?.backendTarget);
			defaultDistro = "Debian";
			return { status: "granted" };
		},
	});
	assert.equal(result.exitCode, 0);
	assert.deepEqual(calls.at(-1)?.slice(0, 2), ["-d", "Ubuntu"]);
});
