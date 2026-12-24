import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, statSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { copyOpsScripts, parseSystemCommand, readAppVersion, runRestart, runUpdate, sourceUpdateDeps, systemCommandReply, type OpsDeps } from "../../src/ops/ops.ts";
import { loadConfig } from "../../src/config/config.ts";
import {
	beginPendingUpdateBoot, confirmPendingUpdateBoot, fileStamp, newUpdateTransaction, readPendingUpdateBoot,
	recoverInterruptedUpdate, updateBinStage, updateRepoStage, writeUpdateTransaction,
} from "../../src/ops/update-recovery.ts";
import { currentRuntime } from "../../src/infra/sdk.ts";
import { activateRuntimePointer, stageRuntimePointer } from "../../src/ops/pi-runtime.ts";
import { runUpdateWorker } from "../../src/ops/update-worker.ts";

/** 计数型依赖构造：restart 调用计数 + 临时目录清理。 */
function makeDeps(overrides: Partial<OpsDeps> = {}): { deps: OpsDeps; state: { restarts: number }; cleanup: () => void } {
	const state = { restarts: 0 };
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ops-"));
	const deps: OpsDeps = {
		repoDir: dir,
		updateRef: "main",
		restart: () => {
			state.restarts++;
		},
		...overrides,
	};
	return { deps, state, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** git/npm 命令 fake：按子命令分发，记录全部调用。 */
function fakeRun(opts: {
	gitStatus?: string;
	head?: string;
	remote?: string;
	npmError?: Error;
	calls?: Array<{ cmd: string; args: string[] }>;
}) {
	return async (cmd: string, args: string[], _timeoutMs: number): Promise<{ stdout: string; stderr: string }> => {
		opts.calls?.push({ cmd, args });
		if (cmd === "git") {
			if (args.includes("status")) return { stdout: opts.gitStatus ?? "", stderr: "" };
			if (args.includes("rev-parse")) {
				const target = args[args.length - 1];
				if (target === "HEAD") return { stdout: `${opts.head ?? "aaa"}\n`, stderr: "" };
				return { stdout: `${opts.remote ?? "aaa"}\n`, stderr: "" };
			}
			return { stdout: "", stderr: "" }; // fetch / reset
		}
		if (cmd === "npm") {
			if (opts.npmError) throw opts.npmError;
			return { stdout: "added 1 package\n", stderr: "" };
		}
		throw new Error(`unexpected cmd: ${cmd}`);
	};
}

test("parseSystemCommand: 全等匹配（trim + 小写），带参数/普通文本返回 null", () => {
	assert.equal(parseSystemCommand("/update"), "update");
	assert.equal(parseSystemCommand("  /restart "), "restart");
	assert.equal(parseSystemCommand("/Restart"), "restart");
	assert.equal(parseSystemCommand("/restart now"), null);
	assert.equal(parseSystemCommand("hello"), null);
	assert.equal(parseSystemCommand("/models"), null);
	assert.equal(parseSystemCommand(""), null);
});

test("systemCommandReply 门禁：群聊穿透、非管理员拒绝、管理员放行", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		// 群聊：穿透（null）
		assert.equal(await systemCommandReply("/restart", { userid: "admin1", isGroup: true }, ["admin1"], deps), null);
		// 非命令文本：穿透
		assert.equal(await systemCommandReply("帮我看看天气", { userid: "admin1", isGroup: false }, ["admin1"], deps), null);
		// 单聊非管理员：固定权限文案，不触发 restart
		const denied = await systemCommandReply("/restart", { userid: "guest", isGroup: false }, ["admin1"], deps);
		assert.match(denied ?? "", /仅管理员/);
		assert.equal(state.restarts, 0);
		// 管理员：ack + restart 触发一次
		const ack = await systemCommandReply("/restart", { userid: "admin1", isGroup: false }, ["admin1"], deps);
		assert.match(ack ?? "", /重启/);
		assert.equal(state.restarts, 1);
	} finally {
		cleanup();
	}
});

test("runRestart: 返回 ack 并触发注入的 restart", () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		const reply = runRestart(deps);
		assert.match(reply, /重启指令已接受，服务将在数秒内重启/);
		assert.equal(state.restarts, 1);
	} finally {
		cleanup();
	}
});

test("runRestart: 注入 restartLabel 时 ack 如实说明重启方式", () => {
	const { deps, state, cleanup } = makeDeps({ restartLabel: "将执行 restart.sh" });
	try {
		const reply = runRestart(deps);
		assert.match(reply, /将执行 restart\.sh/);
		assert.equal(state.restarts, 1);
	} finally {
		cleanup();
	}
});

test("copyOpsScripts: 存在的脚本复制到安装目录并保持 755，缺失的跳过", (t) => {
	const repo = mkdtempSync(path.join(tmpdir(), "mpb-ops-repo-"));
	const install = mkdtempSync(path.join(tmpdir(), "mpb-ops-install-"));
	t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(install, { recursive: true, force: true }); });
	const scripts = path.join(repo, "scripts");
	mkdirSync(scripts, { recursive: true });
	for (const name of ["start.sh", "stop.sh", "restart.sh"]) writeFileSync(path.join(scripts, name), "#!/bin/sh\nexit 0\n");
	// boot-guard.sh 故意不创建：缺失跳过不算失败
	const { copied, failed } = copyOpsScripts(repo, install);
	assert.deepEqual(copied.sort(), ["restart.sh", "start.sh", "stop.sh"]);
	assert.deepEqual(failed, []);
	for (const name of ["start.sh", "stop.sh", "restart.sh"]) {
		const dest = path.join(install, name);
		assert.equal(existsSync(dest), true, `${name} 应落位安装目录`);
		assert.equal(statSync(dest).mode & 0o777, 0o755, `${name} 权限应为 755`);
	}
	assert.equal(existsSync(path.join(install, "boot-guard.sh")), false);
});

test("copyOpsScripts: 单文件复制失败 best-effort——计入 failed 不抛出", (t) => {	const repo = mkdtempSync(path.join(tmpdir(), "mpb-ops-repo-"));
	const install = mkdtempSync(path.join(tmpdir(), "mpb-ops-install-"));
	t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(install, { recursive: true, force: true }); });
	const scripts = path.join(repo, "scripts");
	mkdirSync(scripts, { recursive: true });
	writeFileSync(path.join(scripts, "restart.sh"), "#!/bin/sh\nexit 0\n");
	writeFileSync(path.join(scripts, "stop.sh"), "#!/bin/sh\nexit 0\n");
	mkdirSync(path.join(install, "restart.sh")); // 目标位置被目录占用 → copyFileSync 失败
	const { copied, failed } = copyOpsScripts(repo, install);
	assert.deepEqual(copied, ["stop.sh"]);
	assert.deepEqual(failed, ["restart.sh"]);
});

test("runUpdate: 注入 restartLabel 时完成回复带重启方式说明", async (t) => {
	const calls: string[] = [];
	const { deps, cleanup } = makeDeps({
		run: fakeRun({ head: "aaa", remote: "aaa" }),
		restartLabel: "将执行 restart.sh",
		refreshRuntime: async () => { calls.push("runtime"); return "Pi 1.6.1"; },
		restart: () => { calls.push("restart"); },
	});
	t.after(cleanup);
	mkdirSync(path.join(deps.repoDir, ".git"));
	const reply = await runUpdate(deps);
	assert.match(reply, /更新完成/);
	assert.match(reply, /将执行 restart\.sh/);
	assert.deepEqual(calls, ["runtime", "restart"]);
});

test("runUpdate: 非 git 仓库直接拒绝", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		const reply = await runUpdate(deps); // mkdtemp 目录没有 .git
		assert.match(reply, /不是 git 仓库/);
		assert.equal(state.restarts, 0);
	} finally {
		cleanup();
	}
});

test("runUpdate: 脏工作树拒绝且不重启", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(path.join(deps.repoDir, ".git"));
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const reply = await runUpdate({ ...deps, run: fakeRun({ gitStatus: " M src/x.ts\n?? tmp.txt", calls }) });
		assert.match(reply, /未提交改动/);
		assert.match(reply, /src\/x\.ts/);
		assert.equal(state.restarts, 0);
		// 只跑了 status，未到 fetch/reset/npm
		assert.equal(calls.filter((c) => c.cmd === "npm").length, 0);
	} finally {
		cleanup();
	}
});

test("runUpdate: 已是最新则不重启", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(path.join(deps.repoDir, ".git"));
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const reply = await runUpdate({ ...deps, run: fakeRun({ head: "aaa1234", remote: "aaa1234", calls }) });
		assert.match(reply, /已是最新/);
		assert.match(reply, /aaa1234/);
		assert.equal(state.restarts, 0);
		// 不应跑 npm ci / reset
		assert.equal(calls.some((c) => c.cmd === "npm"), false);
		assert.equal(calls.some((c) => c.args.includes("reset")), false);
	} finally {
		cleanup();
	}
});

test("runUpdate: 即使应用已是最新也刷新私有 runtime，并在刷新后重启", async (t) => {
	const calls: string[] = [];
	const { deps, cleanup } = makeDeps({
		run: fakeRun({ head: "aaa", remote: "aaa" }),
		refreshRuntime: async () => { calls.push("runtime"); return "Pi 1.6.1"; },
		restart: () => { calls.push("restart"); },
	});
	t.after(cleanup);
	const { mkdirSync } = await import("node:fs");
	mkdirSync(path.join(deps.repoDir, ".git"));
	assert.match(await runUpdate(deps), /Pi 1\.6\.1/);
	assert.deepEqual(calls, ["runtime", "restart"]);
});

test("runUpdate: 完整流程 fetch → reset → npm ci → 重启", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(path.join(deps.repoDir, ".git"));
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const reply = await runUpdate({ ...deps, run: fakeRun({ head: "aaa", remote: "bbb5678", calls }) });
		assert.match(reply, /更新完成/);
		assert.match(reply, /bbb5678|bbb/);
		assert.match(reply, /重启/);
		assert.equal(state.restarts, 1);
		// 固定 argv：fetch、reset --keep <已解析提交>、npm ci --omit=dev
		assert.ok(calls.some((c) => c.cmd === "git" && c.args.includes("fetch") && c.args.includes("+refs/heads/main:refs/remotes/origin/main")));
		assert.ok(calls.some((c) => c.cmd === "git" && c.args.slice(-3).join(" ") === "reset --keep bbb5678"));
		const npm = calls.find((c) => c.cmd === "npm");
		assert.ok(npm, "应有 npm ci 步骤");
		assert.ok(npm.args.includes("ci") && npm.args.includes("--omit=dev"));
	} finally {
		cleanup();
	}
});

test("runUpdate BRD-042 R5：dev 依赖形态开关——config.json 键/env 开启 → npm ci --include=dev；缺省 --omit=dev 不变", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-ops-devdeps-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const repoDir = path.join(root, "repo");
	mkdirSync(path.join(repoDir, ".git"), { recursive: true });
	// loadConfig 读真实 env（含 MINIPIBOT_STATE_DIR）——快照/还原；场景态显式指向临时目录，绝不触真实 ~/.minipibot。
	const envKeys = ["MINIPIBOT_STATE_DIR", "MINIPIBOT_UPDATE_PRESERVE_DEV", "MINIPIBOT_SELF_REPAIR"];
	const saved: Record<string, string | undefined> = {};
	for (const k of envKeys) saved[k] = process.env[k];
	t.after(() => {
		for (const k of envKeys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k]!;
		}
	});
	let seq = 0;
	/** 场景执行：真实 loadConfig → sourceUpdateDeps（并集单点）→ runUpdate，返回 npm ci argv。 */
	const npmArgsFor = async (configDoc: Record<string, unknown> | undefined, env: Record<string, string>): Promise<{ preserve: boolean | undefined; args: string[] }> => {
		const stateDir = path.join(root, `state-${++seq}`);
		mkdirSync(stateDir, { recursive: true });
		if (configDoc) writeFileSync(path.join(stateDir, "config.json"), JSON.stringify(configDoc));
		delete process.env.MINIPIBOT_UPDATE_PRESERVE_DEV;
		delete process.env.MINIPIBOT_SELF_REPAIR;
		process.env.MINIPIBOT_STATE_DIR = stateDir;
		for (const [k, v] of Object.entries(env)) process.env[k] = v;
		const deps = sourceUpdateDeps({ ...loadConfig(), repoDir }, undefined);
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const reply = await runUpdate({
			...deps,
			run: fakeRun({ head: "aaa", remote: "bbb", calls }),
			installRuntime: async () => "Pi 1.6.1",
			restart: () => {},
		});
		assert.match(reply, /更新完成/);
		const npm = calls.find((c) => c.cmd === "npm");
		assert.ok(npm, "npm ci 已执行");
		return { preserve: deps.preserveDevDependencies, args: npm.args };
	};
	// 缺省：部署口径 --omit=dev 不变（无 config.json 键、无 env）
	const byDefault = await npmArgsFor(undefined, {});
	assert.equal(byDefault.preserve, false);
	assert.ok(byDefault.args.includes("--omit=dev"), "缺省 npm ci --omit=dev");
	assert.ok(!byDefault.args.includes("--include=dev"));
	// config.json 新键开启 → --include=dev（含 schema 放行：带新键的 config.json 不拒启）
	const viaConfig = await npmArgsFor({ update: { preserveDevDependencies: true } }, {});
	assert.equal(viaConfig.preserve, true);
	assert.ok(viaConfig.args.includes("--include=dev"), "新键开启 npm ci --include=dev");
	assert.ok(!viaConfig.args.includes("--omit=dev"));
	// env=1 同效（config.json 无该键）
	const viaEnv = await npmArgsFor(undefined, { MINIPIBOT_UPDATE_PRESERVE_DEV: "1" });
	assert.equal(viaEnv.preserve, true);
	assert.ok(viaEnv.args.includes("--include=dev"), "env=1 同效 npm ci --include=dev");
	// 既有行为回归钉：selfRepair.enabled 单独开启仍保留 dev（并集语义不回退）
	const viaSelfRepair = await npmArgsFor({ selfRepair: { enabled: true } }, {});
	assert.equal(viaSelfRepair.preserve, true);
	assert.ok(viaSelfRepair.args.includes("--include=dev"), "selfRepair 启用仍保留 dev（既有口径）");
});

test("runUpdate: npm ci 失败则报错不重启", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(path.join(deps.repoDir, ".git"));
		const reply = await runUpdate({
			...deps,
			run: fakeRun({ head: "aaa", remote: "bbb", npmError: new Error("npm ci boom") }),
		});
		assert.match(reply, /失败/);
		assert.match(reply, /未重启/);
		assert.equal(state.restarts, 0);
	} finally {
		cleanup();
	}
});

test("runUpdate 互斥：进行中再次 /update 直接拒绝（评审 #4）", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(path.join(deps.repoDir, ".git"));
		// gate run 挂起：模拟 npm ci 进行中
		let release!: () => void;
		const blocked = new Promise<{ stdout: string; stderr: string }>((resolve) => { release = () => resolve({ stdout: "", stderr: "" }); });
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const run = async (cmd: string, args: string[], _t: number): Promise<{ stdout: string; stderr: string }> => {
			calls.push({ cmd, args });
			if (cmd === "npm") return blocked;
			if (cmd === "git") {
				if (args.includes("status")) return { stdout: "", stderr: "" };
				if (args.includes("rev-parse")) return { stdout: args.includes("HEAD") ? "aaa\n" : "bbb\n", stderr: "" };
				return { stdout: "", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		};
		const first = runUpdate({ ...deps, run });
		await new Promise((r) => setTimeout(r, 10));
		const second = await runUpdate({ ...deps, run });
		assert.match(second, /已在进行中/);
		assert.match(await systemCommandReply("/restart", { userid: "admin", isGroup: false }, ["admin"], deps) ?? "", /暂不能重启/);
		assert.equal(state.restarts, 0);
		release();
		const firstReply = await first;
		assert.match(firstReply, /更新完成/);
		assert.equal(state.restarts, 1);
		// 完成后互斥释放，可再次执行
		const third = await runUpdate({ ...deps, run: fakeRun({ head: "aaa", remote: "aaa", calls }) });
		assert.match(third, /已是最新/);
	} finally {
		cleanup();
	}
});

test("runUpdate: BRD-012 D2——检测到未推送本地提交（含自修分支）时警告且不阻止更新", async (t) => {
	const calls: Array<{ cmd: string; args: string[] }> = [];
	const { deps, state, cleanup } = makeDeps();
	try {
		const { mkdirSync } = await import("node:fs");
		mkdirSync(path.join(deps.repoDir, ".git"));
		const run = async (cmd: string, args: string[], _timeoutMs: number): Promise<{ stdout: string; stderr: string }> => {
			calls.push({ cmd, args });
			if (cmd === "git") {
				if (args.includes("status")) return { stdout: "", stderr: "" };
				if (args.includes("rev-list")) return { stdout: "2\n", stderr: "" };
				if (args.includes("rev-parse")) {
					return args[args.length - 1] === "HEAD"
						? { stdout: "local111\n", stderr: "" }
						: { stdout: "remote222\n", stderr: "" };
				}
				return { stdout: "", stderr: "" }; // fetch / reset
			}
			if (cmd === "npm") return { stdout: "ok\n", stderr: "" };
			throw new Error(`unexpected cmd: ${cmd}`);
		};
		const reply = await runUpdate({ ...deps, run });
		assert.match(reply, /检测到 2 个未推送的本地提交/);
		assert.match(reply, /更新完成/);
		assert.equal(state.restarts, 1);
		assert.ok(calls.some((c) => c.cmd === "git" && c.args.includes("rev-list")), "fetch 后核对未推送计数");
	} finally {
		cleanup();
	}
});

test("runUpdate refuses edits that arrived during fetch", async (t) => {
	const { deps, cleanup } = makeDeps();
	t.after(cleanup);
	mkdirSync(path.join(deps.repoDir, ".git"));
	let fetched = false;
	const run = fakeRun({ head: "aaa", remote: "bbb" });
	const reply = await runUpdate({
		...deps,
		run: async (cmd, args, timeout) => {
			if (args.includes("fetch")) fetched = true;
			if (fetched && args.includes("status")) return { stdout: " M tracked.txt", stderr: "" };
			assert.ok(!args.includes("reset") && cmd !== "npm");
			return run(cmd, args, timeout);
		},
	});
	assert.match(reply, /未提交改动[\s\S]*tracked.txt/);
});

function updateFixture(root: string) {
	const stateDir = path.join(root, "state");
	const repoDir = path.join(root, "repo");
	const installDir = path.join(root, "bin");
	const executable = path.join(installDir, "minipibot");
	const modules = path.join(repoDir, "node_modules");
	mkdirSync(stateDir);
	mkdirSync(path.join(repoDir, ".git"), { recursive: true });
	mkdirSync(path.join(repoDir, "scripts"));
	mkdirSync(installDir);
	writeFileSync(executable, "previous");
	mkdirSync(modules);
	writeFileSync(path.join(modules, "previous"), "previous");
	let installs = 0;
	let builds = 0;
	const git = fakeRun({});
	const run: NonNullable<OpsDeps["run"]> = async (cmd, args, timeout) => {
		if (cmd === "git") return git(cmd, args, timeout);
		if (cmd === "npm") {
			assert.ok(args.includes("--include=dev"));
			assert.ok(!args.includes("--omit=dev"));
			mkdirSync(modules);
			writeFileSync(path.join(modules, ".package-lock.json"), "{}");
			installs++;
		} else if (cmd === process.execPath) {
			if (/scripts[\\/]build-bin\.mjs$/.test(String(args[0]))) {
				const output = args[1]!.slice("--outfile=".length);
				writeFileSync(output, "candidate");
				builds++;
			} else if (args[1] === "pi") {
				// 运行时安装经新产物子进程（自投递缺口收口）：经 node 执行产物 pi update
				assert.equal(args[2], "update");
				assert.equal(args[3], "--manifest");
				assert.match(String(args[4]), /deploy[\\/]pi-runtime\.json$/);
				assert.equal(args[5], "--in-update");
				assert.match(String(args[0]), /minipibot(\.mjs)?$/);
			} else {
				// 冒烟：经 node 执行产物 help（产物是 node shebang JS，node 忽略 shebang）
				assert.equal(args[1], "help");
				assert.match(String(args[0]), /minipibot(\.mjs)?$/);
			}
		} else assert.deepEqual(args, ["help"]);
		return { stdout: "", stderr: "" };
	};
	const deps: OpsDeps = {
		stateDir, repoDir, compiledExecutable: executable, updateRef: "main", preserveDevDependencies: true,
		run,
		installRuntime: async (_dir, options) => {
			await options?.beforeActivate?.();
			return "runtime ok";
		},
	};
	return { deps, stateDir, repoDir, installDir, executable, modules, counters: () => ({ installs, builds }) };
}

test("runUpdate onStep 步骤播报：进入每个步骤即触发，长步骤不再全程静默（2026-12-22 实发：/update 2 分钟零反馈被误判未生效）", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-steps-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const { deps, executable } = updateFixture(root);
	const seen: string[] = [];
	deps.onStep = (s) => seen.push(s);
	assert.match(await runUpdate(deps), /更新完成|等待服务启动验证/);
	assert.equal(readFileSync(executable, "utf8"), "candidate");
	// 装配级断言：重步骤必须被播报（首帧由 serve-inbound 经 onProgress 秒回，此处钉 ops 侧信号源）
	assert.ok(seen.includes("git fetch"), seen.join(" → "));
	assert.ok(seen.includes("npm ci"), seen.join(" → "));
	assert.ok(seen.includes("构建 MiniPiBot 二进制"), seen.join(" → "));
	assert.ok(seen.includes("Pi 运行时与扩展"), seen.join(" → "));
	// 首个播报必须在 git fetch（网络最重步骤）之前——保证秒回
	assert.equal(seen[0], "git status");
});

test("runUpdate R7.4：预构建产物命中跳过本地编译；fallback 回退编译（两种来源都过冒烟）", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-pre-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	// 产物源 gate 是 env 驱动（未配置 = 行为不变，既有用例已覆盖）——注入 fake 也需配置非空值。
	const envKey = "MINIPIBOT_UPDATE_ARTIFACT_URL";
	const prevBase = process.env[envKey];
	process.env[envKey] = "https://artifacts.example.com/minipibot";
	t.after(() => {
		if (prevBase === undefined) delete process.env[envKey];
		else process.env[envKey] = prevBase;
	});
	// 命中路径：fetchPrebuilt 落盘产物 → builds === 0、部署位为预构建内容
	const hit = updateFixture(root);
	hit.deps.verifyRestart = true;
	hit.deps.restart = async () => {
		assert.equal(await beginPendingUpdateBoot(hit.stateDir), "candidate");
		assert.equal(await confirmPendingUpdateBoot(hit.stateDir), true);
	};
	hit.deps.fetchPrebuilt = async (opts) => {
		const candidate = path.join(opts.stageDir, "minipibot");
		writeFileSync(candidate, "prebuilt-bin");
		return { candidate };
	};
	assert.match(await runUpdate(hit.deps), /服务已通过启动验证/);
	assert.equal(readFileSync(hit.executable, "utf8"), "prebuilt-bin", "部署位应为预构建产物");
	assert.deepEqual(hit.counters(), { installs: 1, builds: 0 }, "命中预构建——零本地编译");

	// fallback 路径：产物源不可用 → warn 回退本地编译（能力零回退）
	const root2 = mkdtempSync(path.join(tmpdir(), "mpb-update-pre2-"));
	t.after(() => rmSync(root2, { recursive: true, force: true }));
	const miss = updateFixture(root2);
	miss.deps.verifyRestart = true;
	miss.deps.restart = async () => {
		assert.equal(await beginPendingUpdateBoot(miss.stateDir), "candidate");
		assert.equal(await confirmPendingUpdateBoot(miss.stateDir), true);
	};
	miss.deps.fetchPrebuilt = async () => ({ fallback: "产物源不可用（minipibot 非 2xx）" });
	const reply = await runUpdate(miss.deps);
	assert.match(reply, /预构建产物不可用/);
	assert.equal(readFileSync(miss.executable, "utf8"), "candidate", "回退后部署位为本地编译产物");
	assert.deepEqual(miss.counters(), { installs: 1, builds: 1 }, "fallback 走原编译路径");
});

test("runUpdate repairs an unverified same-HEAD install and releases its lock before boot", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const { deps, stateDir, executable, counters } = updateFixture(root);
	deps.verifyRestart = true;
	deps.restart = async (reason) => {
		assert.equal(reason, "update");
		assert.equal(readPendingUpdateBoot(stateDir)?.status, "awaiting_boot");
		assert.equal(await beginPendingUpdateBoot(stateDir), "candidate");
		assert.equal(await confirmPendingUpdateBoot(stateDir), true);
	};
	assert.match(await runUpdate(deps), /服务已通过启动验证/);
	assert.equal(readFileSync(executable, "utf8"), "candidate");
	assert.deepEqual(counters(), { installs: 1, builds: 1 });
	assert.match(await runUpdate(deps), /服务已通过启动验证/);
	assert.deepEqual(counters(), { installs: 1, builds: 1 });
});

test("runUpdate rolls back binaries, scripts, modules and runtime if restart dispatch fails", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const { deps, stateDir, repoDir, installDir, executable, modules } = updateFixture(root);
	const runtime = path.join(stateDir, "runtime");
	const releaseOne = path.join(runtime, "releases", "old");
	const releaseTwo = path.join(runtime, "releases", "new");
	mkdirSync(releaseOne, { recursive: true });
	mkdirSync(releaseTwo);
	const switchRuntime = (release: string) => {
		const next = path.join(runtime, ".test-current");
		stageRuntimePointer(runtime, release, next);
		activateRuntimePointer(runtime, next);
	};
	switchRuntime(releaseOne);
	writeFileSync(path.join(installDir, "start.sh"), "old start");
	writeFileSync(path.join(repoDir, "scripts", "start.sh"), "new start");
	writeFileSync(path.join(repoDir, "scripts", "restart.sh"), "new restart");
	// 运行时安装走新产物子进程（fake 即子进程）：指针切换在子进程内完成
	const baseRun = deps.run!;
	deps.run = async (cmd, args, timeout, cwd) => {
		if (cmd === process.execPath && args[1] === "pi") {
			switchRuntime(releaseTwo);
			return { stdout: "runtime ok", stderr: "" };
		}
		return baseRun(cmd, args, timeout, cwd);
	};
	deps.verifyRestart = true;
	deps.restart = async () => { throw new Error("failed dispatch"); };
	assert.match(await runUpdate(deps), /^❌.*failed dispatch/);
	assert.equal(readPendingUpdateBoot(stateDir)?.status, "rolled_back");
	assert.equal(currentRuntime(stateDir), realpathSync(releaseOne));
	assert.equal(readFileSync(executable, "utf8"), "previous");
	assert.equal(readFileSync(path.join(installDir, "start.sh"), "utf8"), "old start");
	assert.equal(existsSync(path.join(installDir, "restart.sh")), false);
	assert.equal(readFileSync(path.join(modules, "previous"), "utf8"), "previous");
});

test("recoverInterruptedUpdate restores a dead writer's checkout and dependency backup", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const { stateDir, repoDir, modules } = updateFixture(root);
	const git = (args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git(["init"]);
	try { git(["symbolic-ref", "HEAD", "refs/heads/main"]); } catch {} // 兼容 git < 2.28
	writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n");
	const tracked = path.join(repoDir, "tracked.txt");
	const commit = (version: string) => {
		writeFileSync(tracked, version);
		git(["add", ".gitignore", "tracked.txt"]);
		git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", version]);
		return git(["rev-parse", "HEAD"]);
	};
	const base = commit("previous");
	const revision = commit("candidate");
	const tx = newUpdateTransaction(stateDir, repoDir, base, revision);
	tx.owner = { pid: 2_147_483_647, identity: null };
	tx.resetStarted = true;
	tx.modulesExisted = true;
	writeUpdateTransaction(stateDir, tx);
	const stage = updateRepoStage(tx);
	mkdirSync(stage);
	renameSync(modules, path.join(stage, "node_modules"));
	assert.equal(await beginPendingUpdateBoot(stateDir), "busy");
	assert.equal(await recoverInterruptedUpdate(stateDir), true);
	assert.equal(git(["rev-parse", "HEAD"]), base);
	assert.equal(readFileSync(tracked, "utf8"), "previous");
	assert.equal(readFileSync(path.join(modules, "previous"), "utf8"), "previous");
	assert.equal(existsSync(stage), false);
	assert.equal(await recoverInterruptedUpdate(stateDir), false);
});

test("recoverInterruptedUpdate rolls back a dead boot candidate so updates are not blocked", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const { stateDir, repoDir, executable, installDir } = updateFixture(root);
	// 真实安装完成形态：旧二进制先取戳（executableBefore），新二进制已落位、bin 暂存保留
	// previous 备份与旧脚本，事务停在 awaiting_boot 等待启动验证。
	const executableBefore = (() => {
		writeFileSync(executable, "previous");
		return fileStamp(executable);
	})();
	writeFileSync(executable, "candidate");
	const tx = newUpdateTransaction(stateDir, repoDir, "base", "rev", executable);
	tx.phase = "awaiting_boot";
	tx.executableBefore = executableBefore;
	tx.executableBackedUp = true;
	tx.scripts = { "start.sh": true };
	const stage = updateBinStage(tx);
	mkdirSync(path.join(stage, "scripts"), { recursive: true });
	writeFileSync(path.join(stage, "previous"), "previous");
	writeFileSync(path.join(stage, "scripts", "start.sh"), "old start");
	writeFileSync(path.join(installDir, "start.sh"), "new start");
	// candidate 已死亡（监督重启器随之消亡）→ 恢复旧二进制与旧脚本，事务落 rolled_back。
	tx.candidate = { pid: 2_147_483_647, identity: null };
	writeUpdateTransaction(stateDir, tx);
	assert.equal(await recoverInterruptedUpdate(stateDir), true);
	assert.equal(readPendingUpdateBoot(stateDir)?.status, "rolled_back");
	assert.equal(readFileSync(executable, "utf8"), "previous");
	assert.equal(readFileSync(path.join(installDir, "start.sh"), "utf8"), "old start");
	assert.equal(existsSync(stage), false);
	// candidate 存活（正在启动验证）与尚未登记（重启器可能正要拉起）一律让位，不回滚。
	for (const candidate of [{ pid: process.pid, identity: null }, undefined]) {
		const pending = newUpdateTransaction(stateDir, repoDir, "base", "rev", executable);
		pending.phase = "awaiting_boot";
		if (candidate) pending.candidate = candidate;
		writeUpdateTransaction(stateDir, pending);
		assert.equal(await recoverInterruptedUpdate(stateDir), false);
		assert.equal(readPendingUpdateBoot(stateDir)?.status, "awaiting_boot");
	}
});

test("update worker requires a journal record before starting a command", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-worker-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, "marker");
	const args = ["--eval", "require('node:fs').writeFileSync(process.argv[1], 'ran')", file];
	await assert.rejects(runUpdateWorker(process.execPath, args, 5_000, root, () => {
		throw new Error("record failed");
	}), /record failed/);
	assert.equal(existsSync(file), false);
	assert.equal((await runUpdateWorker(process.execPath, args, 5_000, root, () => {})).stderr, "");
	assert.equal(readFileSync(file, "utf8"), "ran");
});

test("update worker stops jobs when the owner exits abruptly", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "mpb-update-worker-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, "marker");
	const command = `
		const fs = require('node:fs');
		const beat = setInterval(() => fs.appendFileSync(process.argv[1], 'x'), 25);
		setTimeout(() => clearInterval(beat), 8000);
	`;
	const worker = new URL("../../src/ops/update-worker.ts", import.meta.url).href;
	const owner = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
		import { runUpdateWorker } from ${JSON.stringify(worker)};
		await runUpdateWorker(process.execPath, ["--eval", ${JSON.stringify(command)}, process.argv[1]], 10_000, undefined, () => {});
	`, file], { stdio: "ignore" });
	const ended = once(owner, "exit");
	t.after(() => { if (owner.exitCode === null && owner.signalCode === null) owner.kill(); });
	for (let attempt = 0; !existsSync(file) && attempt < 100; attempt++) await wait(50);
	assert.ok(existsSync(file), "command did not start");
	owner.kill("SIGKILL");
	await ended;
	let last = statSync(file).size;
	for (let attempt = 0; attempt < 12; attempt++) {
		await wait(250);
		const next = statSync(file).size;
		if (next === last) return;
		last = next;
	}
	assert.fail("the update command kept writing after its owner died");
});

test("readAppVersion: package.json 版本号为主，git 检出附短哈希；空目录回落「未知」", async (t) => {
	const { fileURLToPath } = await import("node:url");
	const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
	// 版本号不硬编码（随 package.json 升版漂移）；只断言「semver + git 短哈希」形状。
	assert.match(readAppVersion(repoRoot), /^\d+\.\d+\.\d+ \([0-9a-f]+\)$/);
	const empty = mkdtempSync(path.join(tmpdir(), "mpb-ver-"));
	t.after(() => rmSync(empty, { recursive: true, force: true }));
	assert.equal(readAppVersion(empty), "未知");
});

test("runUpdate: 二进制未解析时如实披露跳过构建（不静默成功）", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ops-src-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(path.join(dir, ".git"));
	mkdirSync(path.join(dir, "state"));
	const calls: Array<{ cmd: string; args: string[] }> = [];
	const reply = await runUpdate({
		repoDir: dir,
		stateDir: path.join(dir, "state"),
		updateRef: "main",
		run: fakeRun({ head: "aaa", remote: "bbb", calls }),
		installRuntime: async () => "Pi 1.6.1",
		restart: () => {},
	});
	assert.match(reply, /更新完成/);
	assert.match(reply, /未定位到已部署二进制/);
	// 依赖照常安装（源码形态），但绝不出现 build-bin 二进制构建调用
	assert.ok(calls.some((c) => c.cmd === "npm"));
	assert.ok(!calls.some((c) => c.args.some((a) => String(a).includes("build-bin"))), "不应出现二进制构建调用");
});

test("runUpdate：磁盘写满保留缓解措施和错误码，失败后不重启", async () => {
	const { deps, state, cleanup } = makeDeps();
	try {
		mkdirSync(path.join(deps.repoDir, ".git"));
		const reply = await runUpdate({ ...deps, run: fakeRun({ head: "aaa", remote: "bbb", npmError: Object.assign(new Error("write failed"), { code: "ENOSPC" }) }) });
		assert.match(reply, /磁盘已满/);
		assert.match(reply, /清理/);
		assert.match(reply, /ENOSPC/);
		assert.match(reply, /未重启/);
		assert.equal(state.restarts, 0);
	} finally { cleanup(); }
});

test("copyOpsScripts: stageDir 收敛——暂存建在指定 tmp 目录下，安装目录无 .minipibot-scripts-* 残留", (t) => {
	const repo = mkdtempSync(path.join(tmpdir(), "mpb-ops-repo-"));
	const install = mkdtempSync(path.join(tmpdir(), "mpb-ops-install-"));
	const stateDir = mkdtempSync(path.join(tmpdir(), "mpb-ops-state-"));
	t.after(() => {
		rmSync(repo, { recursive: true, force: true });
		rmSync(install, { recursive: true, force: true });
		rmSync(stateDir, { recursive: true, force: true });
	});
	const scripts = path.join(repo, "scripts");
	mkdirSync(scripts, { recursive: true });
	for (const name of ["start.sh", "restart.sh"]) writeFileSync(path.join(scripts, name), "#!/bin/sh\nexit 0\n");
	const tmpRoot = path.join(stateDir, "tmp");
	const { copied, failed } = copyOpsScripts(repo, install, ["start.sh", "restart.sh"], tmpRoot);
	assert.deepEqual(copied.sort(), ["restart.sh", "start.sh"]);
	assert.deepEqual(failed, []);
	// 安装目录只有落位脚本，无暂存残留
	assert.deepEqual(
		readdirSync(install).filter((n) => n.startsWith(".minipibot-scripts-")).sort(),
		[],
		"安装目录不应有暂存残留",
	);
	// 暂存目录建在指定 tmp 下且已清理
	assert.equal(existsSync(tmpRoot), true, "stageDir 应被惰性创建");
	assert.deepEqual(
		readdirSync(tmpRoot).filter((n) => n.startsWith(".minipibot-scripts-")),
		[],
		"tmp 下暂存目录使用后应清理",
	);
	for (const name of ["start.sh", "restart.sh"]) assert.equal(existsSync(path.join(install, name)), true);
});
