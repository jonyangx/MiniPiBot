/**
 * BUG-TAE-1 修复验收用例（F-TA-E 发现，HIGH）：tools/remote-backend.ts:1-2 导入路径错误
 * （"../infra/logger.ts"/"../config/runtime-config.ts" —— tools/ 下正确路径为 "../src/…"，
 * 同批 browser.ts/media.ts/connectors.ts 均正确使用 ../src/）→
 * ① `npm run build` exit=2（2×TS2307，本次实测）；
 * ② 模块运行时不可导入（ERR_MODULE_NOT_FOUND）→ 远端后端全链不可达（TC-27/28/30/31/32 全部受阻）。
 * DA 修复（两处 import 改 ../src/ 前缀）后本文件须转绿（readiness/argv/契约/取消传播全链断言）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readRemoteConfig, remoteReadiness, sshArgv, remoteCommand, createSshRemoteBackend } from "../../tools/remote-backend.ts";
import { writeConfigJson } from "../../src/config/runtime-config.ts";

test("remote-backend 可导入（BUG-TAE-1 验收：import 路径修复后转绿）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-remote-"));
	try {
		writeConfigJson(dir, {});
		const bare = readRemoteConfig(dir);
		const bareReady = remoteReadiness(bare);
		assert.equal(bareReady.ready, false);
		assert.match(bareReady.reason ?? "", /remote_disabled.*零连接/);
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({
			remote: { host: "host.example", port: 2202, user: "ops", authorizedDir: "/srv/ws", identityFileEnv: "MPB_TAE_MISSING_KEY", connectTimeoutMs: 10_000 },
		}), { mode: 0o600 });
		const config = readRemoteConfig(dir);
		const missing = remoteReadiness(config);
		assert.equal(missing.ready, false);
		assert.match(missing.reason ?? "", /凭据缺失.*MPB_TAE_MISSING_KEY/);
		const wrapped = remoteCommand(config, "echo hi", 6000);
		// BRD-047 F23：authorizedDir 与命令统一 shlex 单引号转义（目录名元字符不再断引号）。
		assert.match(wrapped, /^timeout 6 bash -c 'cd '\\''\/srv\/ws'\\'' && echo hi'$/, "远端命令应 timeout 包裹、shlex 转义后 cd 授权目录");
		const argv = sshArgv(config, wrapped);
		assert.equal(argv[0], "-p");
		assert.ok(argv.includes("BatchMode=yes"));
		let seenSignal = false;
		const backend = createSshRemoteBackend({
			config,
			runner: async (runnerArgv, opts) => {
				assert.equal(runnerArgv[0], "-p", "runner 应收到 ssh argv（结构性不回退 local）");
				if (opts.signal) seenSignal = true;
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		const controller = new AbortController();
		const outcome = await backend.run("echo hi", { cwd: "/srv/ws", timeoutMs: 6000, signal: controller.signal });
		assert.equal(outcome.exitCode, 0);
		assert.ok(seenSignal, "abort 信号应贯通 runner（取消传播）");
		const now = 1_000_000;
		await backend.sweep(now);
		await backend.sweep(now + config.idleTtlMs + 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("remote transport：readFile/writeFile/exec/list/stat 走授权目录（聚焦复验取证 TC-31）", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-remote-t-"));
	try {
		writeConfigJson(dir, { remote: { host: "host.example", user: "ops", authorizedDir: "/srv/ws" } });
		const config = readRemoteConfig(dir);
		const calls: string[] = [];
		const backend = createSshRemoteBackend({
			config,
			runner: async (argv) => {
				calls.push(argv.at(-1) ?? "");
				const cmd = argv.at(-1) ?? "";
				if (cmd.includes("cat ")) return { code: 0, stdout: "file-content", stderr: "" };
				if (cmd.includes("stat ")) return { code: 0, stdout: "42 1700000000\n", stderr: "" };
				if (cmd.includes("find ")) return { code: 0, stdout: "/srv/ws/a.ts\n/srv/ws/sub\n", stderr: "" };
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		const transport = backend.transport();
		await transport.writeFile("/srv/ws/new.txt", Buffer.from("data"));
		// BRD-047 F24：路径 shlex 单引号转义拼接（旧实现双引号可被 `"` 逃逸）。
		assert.ok(calls.some((cmd) => cmd.includes("tee '/srv/ws/new.txt' > /dev/null")), "writeFile 应 tee 到授权目录路径");
		const content = await transport.readFile("rel.txt");
		assert.equal(content.toString("utf8"), "file-content", "readFile 相对路径应解析到授权目录");
		assert.ok(calls.some((cmd) => cmd.includes("cat '/srv/ws/rel.txt'")), "相对路径应拼接 authorizedDir");
		const entries = await transport.list("/srv/ws");
		assert.deepEqual(entries.map((entry) => entry.name), ["a.ts", "sub"]);
		const stat = await transport.stat("/srv/ws/a.ts");
		assert.equal(stat?.size, 42);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
