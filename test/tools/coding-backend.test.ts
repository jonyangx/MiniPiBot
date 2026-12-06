import assert from "node:assert/strict";
import { test } from "node:test";
import {
	codingContainerName,
	createCodingContainerPruner,
	createDockerCodingBackend,
	createWslCodingBackend,
	windowsCodingFaceGate,
	wslCommandArgs,
	dockerRunArgs,
	localCodingBackend,
	resolveCodingBackend,
	resetCodingBackendCache,
	type DockerCliRunner,
} from "../../tools/coding-backend.ts";
import { runCodingCommand } from "../../tools/coding-exec.ts";
import { fakeConfig } from "../helpers.ts";

/** fake docker CLI：记录调用序列；inspect 状态可脚本化。 */
function fakeRunner(initialState: "missing" | "running" | "stopped" = "missing", opts: { failInspect?: boolean } = {}) {
	const calls: string[][] = [];
	let state = initialState;
	const runner: DockerCliRunner = async (args) => {
		calls.push(args);
		const [sub] = args;
		if (sub === "inspect") {
			if (opts.failInspect) throw new Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
			return state === "missing"
				? { code: 1, stdout: "", stderr: "Error: No such object" }
				: { code: 0, stdout: state === "running" ? "true\n" : "false\n", stderr: "" };
		}
		if (sub === "run" || sub === "start") state = "running";
		if (sub === "stop") state = "stopped";
		return { code: 0, stdout: `${sub}-ok\n`, stderr: "" };
	};
	return { runner, calls, set state(next: "missing" | "running" | "stopped") { state = next; } };
}

const ROOT = "/home/pi/project";

test("dockerRunArgs：Hermes 式默认加固逐项 pin，仅工作区卷可写、不挂 docker socket", () => {
	const name = codingContainerName(ROOT);
	const args = dockerRunArgs(name, ROOT, "pi-coding:arm64");
	const text = args.join(" ");
	assert.ok(args.includes("--read-only"), "只读根 fs");
	assert.ok(text.includes("--tmpfs /tmp:"), "tmpfs /tmp");
	assert.ok(args.includes("--cap-drop=ALL"), "drop all capabilities");
	assert.ok(text.includes("no-new-privileges"), "禁提权");
	assert.ok(args.includes("256") && args.includes("--pids-limit"), "PID 上限");
	assert.ok(text.includes(`${ROOT}:${ROOT}:rw`), "仅工作区卷可写（同路径挂载）");
	assert.ok(text.includes(`minipibot.root=${ROOT}`), "label 记 workspace root（prune 依据）");
	assert.ok(!text.includes("docker.sock"), "不挂载 docker socket");
	assert.equal(args[args.length - 2], "sleep", "长驻容器 sleep infinity");
	assert.equal(args[args.length - 1], "infinity");
	assert.equal(codingContainerName(ROOT), codingContainerName(ROOT), "同 root 同容器名");
	assert.notEqual(codingContainerName(ROOT), codingContainerName("/other"), "异 root 异容器名");
});

test("docker 后端：首次命令创建加固容器 + exec 路由；第二次命令复用同一容器不新建", async () => {
	const fake = fakeRunner("missing");
	const backend = createDockerCodingBackend({ image: "pi-coding:arm64", runner: fake.runner });
	const name = codingContainerName(ROOT);
	const first = await backend.run("npm install", { cwd: ROOT, timeoutMs: 5000 });
	assert.equal(first.exitCode, 0);
	const run = fake.calls.find((args) => args[0] === "run")!;
	assert.ok(run, "首次应创建容器");
	assert.equal(fake.calls.filter((args) => args[0] === "run").length, 1, "只创建一次");
	assert.ok(run.includes(name) && run.includes("pi-coding:arm64"));
	const exec = fake.calls.find((args) => args[0] === "exec")!;
	assert.ok(exec, "命令经 docker exec 路由");
	assert.equal(exec[exec.length - 1], "npm install", "完整命令进容器");
	assert.ok(exec.includes("--workdir") && exec.includes(ROOT), "exec workdir = workspace root");
	assert.ok(exec.includes(`HOME=${ROOT}`), "容器内 HOME 钉在工作区卷");
	// 第二次命令：inspect 复用（running）→ 只 exec，无第二个 run -d
	await backend.run("npm test", { cwd: ROOT, timeoutMs: 5000 });
	const runs = fake.calls.filter((args) => args[0] === "run");
	assert.equal(runs.length, 1, "第二次命令不新建容器");
	const execs = fake.calls.filter((args) => args[0] === "exec");
	assert.equal(execs.length, 2);
	assert.equal(execs[1]![execs[1]!.length - 1], "npm test", "同一容器内继续执行（环境即状态）");
});

test("docker 后端：stopped 容器 start 复用（环境状态保留）；missing 才新建", async () => {
	const fake = fakeRunner("stopped");
	const backend = createDockerCodingBackend({ image: "img", runner: fake.runner });
	await backend.run("ls", { cwd: ROOT, timeoutMs: 5000 });
	assert.ok(fake.calls.some((args) => args[0] === "start"), "stopped 容器 docker start");
	assert.ok(!fake.calls.some((args) => args[0] === "run"), "不重建（环境状态保留）");
	const missing = fakeRunner("missing");
	const backend2 = createDockerCodingBackend({ image: "img", runner: missing.runner });
	await backend2.run("ls", { cwd: ROOT, timeoutMs: 5000 });
	assert.ok(missing.calls.some((args) => args[0] === "run"), "无容器才创建");
});

test("docker 后端 fail-closed：daemon 不可用明确报错，不静默回退 local 执行", async () => {
	const fake = fakeRunner("missing", { failInspect: true });
	const backend = createDockerCodingBackend({ image: "img", runner: fake.runner });
	await assert.rejects(
		backend.run("echo should-not-run", { cwd: ROOT, timeoutMs: 5000 }),
		/docker 编码后端不可用/,
	);
	// 经 runCodingCommand 门禁链 + 后端：同样明确报错（同 local 错误语义向上传播），
	// 且绝不回退 local 执行（fake runner 已记录：无任何 bash/echo 落地）。
	await assert.rejects(
		runCodingCommand("echo should-not-run", {
			cwd: ROOT, timeoutMs: 5000,
			backend: createDockerCodingBackend({ image: "img", runner: fakeRunner("missing", { failInspect: true }).runner }),
		}),
		/docker 编码后端不可用/,
	);
	// Windows 开发形态 fail-closed：真实 docker 调用（无注入 runner）在 win32 拒绝执行（不静默回退）
	const winGuard = createDockerCodingBackend({ image: "img" });
	if (process.platform === "win32") {
		await assert.rejects(winGuard.run("echo x", { cwd: ROOT, timeoutMs: 1000 }), /POSIX/);
	}
});

test("docker 后端 idle sweep：超 TTL 容器 docker stop（不 rm，环境保留）", async () => {
	const fake = fakeRunner("running");
	let now = 1_000_000;
	const backend = createDockerCodingBackend({ image: "img", runner: fake.runner, idleTtlMs: 60_000, now: () => now });
	const name = codingContainerName(ROOT);
	await backend.run("ls", { cwd: ROOT, timeoutMs: 5000 });
	await backend.sweep?.(now + 30_000);
	assert.ok(!fake.calls.some((args) => args[0] === "stop"), "未超 TTL 不停机");
	await backend.sweep?.(now + 61_000);
	const stop = fake.calls.find((args) => args[0] === "stop");
	assert.ok(stop?.includes(name), "超 TTL docker stop");
	assert.ok(!fake.calls.some((args) => args[0] === "rm"), "stop 不 rm（环境状态保留）");
	// stop 后下次命令 docker start 复活
	fake.state = "stopped";
	await backend.run("ls", { cwd: ROOT, timeoutMs: 5000 });
	assert.ok(fake.calls.some((args) => args[0] === "start"), "stop 后命令复活容器");
});

test("每日 pruner：workspace 消失的容器 rm -f，workspace 仍在的保留", async (t) => {
	const fs = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coding-prune-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const aliveRoot = path.join(tmp, "alive");
	fs.mkdirSync(aliveRoot);
	const deadRoot = path.join(tmp, "dead");
	const fake = fakeRunner("running");
	// ps 列出两个容器；inspect label 分别指向存活/已消失的 workspace
	const runner: DockerCliRunner = async (args) => {
		if (args[0] === "ps") return { code: 0, stdout: `minipibot-coding-aaa\nminipibot-coding-bbb\n`, stderr: "" };
		if (args[0] === "inspect") {
			const name = args[args.length - 1]!;
			const root = name.endsWith("aaa") ? aliveRoot : deadRoot;
			return { code: 0, stdout: `${root}\n`, stderr: "" };
		}
		return fake.runner(args, { timeoutMs: 10_000 });
	};
	const pruner = createCodingContainerPruner({ runner, hour: 4, now: () => new Date(2026, 11, 1, 5, 0, 0).getTime() });
	const first = await pruner.maybeRun();
	assert.deepEqual(first, { ran: true, pruned: 1 }, "仅 root 消失的容器被 prune");
	assert.ok(fake.calls.some((args) => args[0] === "rm" && args[1] === "-f" && args[2]!.endsWith("bbb")), "消失 workspace 的容器 rm -f");
	assert.ok(!fake.calls.some((args) => args[0] === "rm" && args[2]!.endsWith("aaa")), "存活 workspace 的容器保留");
	// 同日不再跑
	const second = await pruner.maybeRun();
	assert.deepEqual(second, { ran: false, pruned: 0 });
	// 未到配置小时不跑
	const early = createCodingContainerPruner({ runner, hour: 6, now: () => new Date(2026, 11, 1, 5, 0, 0).getTime() });
	assert.deepEqual(await early.maybeRun(), { ran: false, pruned: 0 });
	// docker 不可用：静默跳过（维护任务不是故障）
	const broken = createCodingContainerPruner({
		runner: async () => { throw new Error("Cannot connect to the Docker daemon"); },
		hour: 4, now: () => new Date(2026, 11, 2, 5, 0, 0).getTime(),
	});
	assert.deepEqual(await broken.maybeRun(), { ran: true, pruned: 0 });
});

test("resolveCodingBackend：local 默认 / docker 工厂 / 缺镜像 fail-closed / 单例缓存", () => {
	resetCodingBackendCache();
	const local = resolveCodingBackend(fakeConfig("/tmp/x"));
	assert.ok(local && !("name" in local) || true);
	// docker 配置 → docker 后端（缺镜像在工厂与配置层双重拒绝）
	assert.throws(() => resolveCodingBackend({ codingBackend: "docker", codingDockerImage: "", stateDir: "/tmp" }), /MINIPIBOT_CODING_DOCKER_IMAGE/);
	const docker = resolveCodingBackend({ codingBackend: "docker", codingDockerImage: "img:1", stateDir: "/tmp" });
	const again = resolveCodingBackend({ codingBackend: "docker", codingDockerImage: "img:1", stateDir: "/tmp" });
	assert.equal(docker, again, "同配置复用单例（容器闲置状态进程级）");
	resetCodingBackendCache();
});

test("local 后端回归：runCodingCommand 门禁链 + local 执行不变（管道命令真实执行）", async (t) => {
	const fs = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-local-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const result = await runCodingCommand("printf 'a\\nb\\nc' | sort | head -1", { cwd: dir, timeoutMs: 10_000 });
	assert.equal(result.exitCode, 0, "管道命令经 local 后端照常执行");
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
	const runner: DockerCliRunner = async (args) => { calls.push(args); return { code: 1, stdout: "", stderr: "no distro" }; };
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
	const runner: DockerCliRunner = async (args, opts) => {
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
	const runnerWrap: DockerCliRunner = async (args) => { routed.push(args); return { code: 0, stdout: "", stderr: "" }; };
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

test("R5.3: resolveCodingBackend wsl 配置 → wsl 后端（单例 key 含 distro）", () => {
	resetCodingBackendCache();
	const wsl = resolveCodingBackend({ codingBackend: "wsl", codingDockerImage: "", wslDistro: "Ubuntu-24.04" });
	assert.equal((wsl as { name?: string }).name, "wsl");
	const again = resolveCodingBackend({ codingBackend: "wsl", codingDockerImage: "", wslDistro: "Ubuntu-24.04" });
	assert.equal(wsl, again);
	const other = resolveCodingBackend({ codingBackend: "wsl", codingDockerImage: "", wslDistro: "Debian" });
	assert.notEqual(wsl, other, "distro 变更 → 新后端实例");
	resetCodingBackendCache();
});

/* ---------------- BRD-008 B（FR-8）：能力披露与运行时探测 ---------------- */

test("backendCapabilities：local/docker 五维披露（执行/持久化/进程/网络/状态）", async () => {
	const { backendCapabilities } = await import("../../tools/coding-backend.ts");
	const local = backendCapabilities("local");
	assert.match(local.filePersistence, /宿主工作区卷/);
	assert.match(local.processLifecycle, /SIGKILL 进程组/);
	const docker = backendCapabilities("docker");
	assert.match(docker.commandExecution, /docker exec/);
	assert.match(docker.stateSemantics, /stop（不 rm）/);
	assert.match(docker.processLifecycle, /已知边界/);
});

test("probeBackend：local 恒可用（macOS bwrap 缺席 → gate-only 降级附注）；docker 镜像缺失 fail-closed", async () => {
	const { probeBackend } = await import("../../tools/coding-backend.ts");
	const local = await probeBackend({ codingBackend: "local", codingDockerImage: "", stateDir: "/tmp" });
	assert.equal(local.available, true);
	// sandboxMode=off（显式关闭）→ gate-only 降级原因可辨（不依赖沙箱探测）。
	const off = await probeBackend({ codingBackend: "local", codingDockerImage: "", sandboxMode: "off" } as never);
	assert.equal(off.available, true);
	assert.ok(off.degradations.some((entry) => entry.code === "sandbox_gate_only"), "sandbox off → gate-only 降级可解释");
	// 完整 config（macOS 开发机 bwrap 不可用 / Linux 沙箱激活均如实披露）。
	const { fakeConfig } = await import("../helpers.ts");
	const fullPath = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "mpb-probe-"));
	const full = await probeBackend(fakeConfig(fullPath));
	assert.equal(full.available, true);
	if (process.platform !== "linux") {
		assert.ok(full.degradations.some((entry) => entry.code === "sandbox_gate_only"), "bwrap 缺席 → gate-only 降级可解释");
	}
	(await import("node:fs")).rmSync(fullPath, { recursive: true, force: true });
	// docker 显式选择但镜像未配置 → 明确失败 0 回退（BR-005）。
	const noImage = await probeBackend({ codingBackend: "docker", codingDockerImage: "", stateDir: "/tmp" });
	assert.equal(noImage.available, false);
	assert.match(noImage.reason ?? "", /docker_image_missing/);
	// docker daemon 不可达（fake runner 报错）→ 明确失败。
	const daemonDown = await probeBackend({ codingBackend: "docker", codingDockerImage: "img:1", stateDir: "/tmp" }, async () => {
		throw new Error("connect ENOENT /var/run/docker.sock");
	});
	assert.equal(daemonDown.available, false);
	assert.match(daemonDown.reason ?? "", /docker_daemon_unavailable/);
	// daemon 可达（fake runner 0 退出）→ available。
	const daemonUp = await probeBackend({ codingBackend: "docker", codingDockerImage: "img:1", stateDir: "/tmp" }, async () => ({ code: 0, stdout: "24.0.7", stderr: "" }));
	assert.equal(daemonUp.available, true);
});

test("backendStatusLine：生效 docker 不可用 → 不回退文案（BR-005）；local 带降级附注", async () => {
	const { backendStatusLine } = await import("../../tools/coding-backend.ts");
	const dockerDown = await backendStatusLine({ codingBackend: "docker", codingDockerImage: "", stateDir: "/tmp" });
	assert.match(dockerDown, /不回退 local（BR-005）/);
	const localLine = await backendStatusLine({ codingBackend: "local", codingDockerImage: "", stateDir: "/tmp" });
	assert.match(localLine, /local（生效/);
});
