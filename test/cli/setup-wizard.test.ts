/**
 * setup 分步配置向导（src/cli/setup-wizard.ts）：TTY 交互（内存 PassThrough 流模拟）下的
 * 添加 provider / 添加模型 / 设默认模型 / vision / imageGen 角色键 / media 计费门 / 移除 provider
 * 全链断言；非 TTY 与 --json 保持旧一次性命令行为（回归）。
 * 输入脚本整段预写入 PassThrough（readline 缓冲逐行消费），不 fork 子进程。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import type { CliIo } from "../../src/cli/framework.ts";
import { main } from "../../src/cli/index.ts";

interface WizardIo {
	io: CliIo;
	stdin: PassThrough;
	stdoutText: () => string;
	stderrText: () => string;
}

function makeWizardIo(t: TestContext): WizardIo {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const chunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	stdout.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
	stderr.on("data", (chunk: Buffer | string) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
	t.after(() => {
		stdin.destroy();
		stdout.destroy();
		stderr.destroy();
	});
	return {
		io: { stdin, stdout, stderr, isTTY: true },
		stdin,
		stdoutText: () => Buffer.concat(chunks).toString("utf8"),
		stderrText: () => Buffer.concat(errChunks).toString("utf8"),
	};
}

interface Harness {
	stateDir: string;
	runWizard: (answers: string) => Promise<{ code: number; stdout: string }>;
	runPlain: (args: string[], isTTY?: boolean) => Promise<{ code: number; stdout: string; stderr: string }>;
	modelsPath: string;
	readModelsJson: () => { providers: Record<string, { baseUrl?: string; api?: string; apiKey?: string; models?: unknown[] }> };
	readEnv: () => Map<string, string>;
	readConfigJson: () => Record<string, unknown>;
}

function createHarness(t: TestContext): Harness {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-wizard-"));
	const savedEnv = new Map<string, string | undefined>();
	for (const key of ["MINIPIBOT_STATE_DIR", "MINIPIBOT_MODEL_PROVIDER", "MINIPIBOT_MODEL_ID", "MINIPIBOT_VISION_MODEL", "MINIPIBOT_IMAGEGEN_MODEL"]) {
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
	t.after(() => {
		for (const [key, val] of savedEnv.entries()) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
		fs.rmSync(stateDir, { recursive: true, force: true });
	});
	const modelsPath = path.join(stateDir, "models.json");
	return {
		stateDir,
		modelsPath,
		runWizard: async (answers: string) => {
			const { io, stdin, stdoutText } = makeWizardIo(t);
			stdin.write(answers);
			const code = await main(["--state-dir", stateDir, "setup"], io);
			return { code, stdout: stdoutText() };
		},
		runPlain: async (args: string[], isTTY = false) => {
			const { io, stdin, stdoutText, stderrText } = makeWizardIo(t);
			stdin.end();
			io.isTTY = isTTY;
			const code = await main(["--state-dir", stateDir, ...args], io);
			return { code, stdout: stdoutText(), stderr: stderrText() };
		},
		readModelsJson: () => JSON.parse(fs.readFileSync(modelsPath, "utf8")),
		readEnv: () => {
			const map = new Map<string, string>();
			const envPath = path.join(stateDir, ".env");
			if (!fs.existsSync(envPath)) return map;
			for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
				const eq = line.indexOf("=");
				if (eq > 0) map.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
			}
			return map;
		},
		readConfigJson: () => {
			const p = path.join(stateDir, "config.json");
			return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
		},
	};
}

/* ---------------- 非交互回归 ---------------- */

test("非 TTY 裸 setup 保持 list 行为（脚本兼容，不进向导）", async (t) => {
	const h = createHarness(t);
	fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { p1: { baseUrl: "http://x/v1", models: [{ id: "m1" }] } } }));
	const res = await h.runPlain(["setup"]);
	assert.equal(res.code, 0);
	assert.ok(res.stdout.startsWith("models.json:"));
	assert.ok(res.stdout.includes("p1"));
});

test("--json 裸 setup 在 TTY 下也不进向导（机器可读输出）", async (t) => {
	const h = createHarness(t);
	const res = await h.runPlain(["--json", "setup"], true);
	assert.equal(res.code, 0);
	const parsed = JSON.parse(res.stdout) as { ok: boolean; data?: { summary?: string } };
	assert.equal(parsed.ok, true);
	assert.ok((parsed.data?.summary ?? "").includes("models.json:"));
});

test("非 TTY 显式 wizard 子命令给出清晰错误（退出码 2）", async (t) => {
	const h = createHarness(t);
	const res = await h.runPlain(["setup", "wizard"]);
	assert.equal(res.code, 2);
	assert.ok(res.stderr.includes("TTY"));
});

/* ---------------- 向导主流程 ---------------- */

test("添加 provider 全流程：目录条目（含视觉 input）+ 默认模型 env + 生效列表 + vision/imageGen 角色键 + media 计费门", async (t) => {
	const h = createHarness(t);
	const answers = [
		"1", // 菜单：添加 provider
		"myprov", // provider 名称
		"https://api.example.com/v1", // baseUrl
		"$T_KEY", // apiKey（$ENV 引用）
		"", // api 协议（回车 = openai-completions）
		"m-a,m-b", // 模型 id
		"y", // m-a 支持图片输入
		"n", // m-b 不支持
		"y", // 设为默认模型
		"1", // 选择 m-a
		"y", // 设为视觉模型（候选 m-a）
		"1",
		"y", // 设为图片生成模型
		"1", // 选择 m-a
		"y", // 开启 media.enabled
		"q", // 退出
	].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	const providers = h.readModelsJson().providers;
	assert.deepEqual(providers["myprov"], {
		baseUrl: "https://api.example.com/v1",
		apiKey: "$T_KEY",
		api: "openai-completions",
		models: [{ id: "m-a", input: ["text", "image"] }, { id: "m-b" }],
	});
	const env = h.readEnv();
	assert.equal(env.get("MINIPIBOT_MODEL_PROVIDER"), "myprov");
	assert.equal(env.get("MINIPIBOT_MODEL_ID"), "m-a");
	const cfg = h.readConfigJson();
	const models = cfg.models as { enabled?: string[]; vision?: string; imageGen?: string };
	assert.ok(models.enabled!.includes("myprov/m-a"));
	assert.ok(models.enabled!.includes("myprov/m-b"));
	assert.equal(models.vision, "myprov/m-a");
	assert.equal(models.imageGen, "myprov/m-a");
	const media = cfg.media as { enabled?: boolean };
	assert.equal(media.enabled, true);
	assert.ok(res.stdout.includes("provider \"myprov\" 已添加"));
	assert.ok(res.stdout.includes("向导结束"));
});

test("非法 provider 名与非法 baseUrl 逐字段重问（不中止向导）", async (t) => {
	const h = createHarness(t);
	const answers = [
		"1",
		"bad name!", // 非法 → 重问
		"goodprov",
		"ftp://nope", // 非法 baseUrl → 重问
		"https://api.example.com/v1",
		"", // apiKey 跳过
		"", // api 默认
		"m1",
		"n", // 视觉？否
		"n", // 默认模型？否
		"q",
	].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	assert.ok(res.stdout.includes("provider 名非法"));
	assert.ok(res.stdout.includes("baseUrl 非法"));
	assert.ok(h.readModelsJson().providers["goodprov"]);
});

test("菜单 2 为已有 provider 添加模型：目录条目 + 生效列表，重复添加不报错（ensureModel）", async (t) => {
	const h = createHarness(t);
	fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { p1: { baseUrl: "http://x/v1", models: [{ id: "m1" }] } } }));
	const answers = ["2", "1", "m2,m1", "n", "n", "n", "q"].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	const models = h.readModelsJson().providers["p1"].models as Array<{ id: string }>;
	assert.deepEqual(models.map((m) => m.id), ["m1", "m2"]);
	const cfg = h.readConfigJson();
	assert.deepEqual((cfg.models as { enabled?: string[] }).enabled, ["p1/m1", "p1/m2"]);
});

test("菜单 3 设置默认模型：写 env + 生效列表", async (t) => {
	const h = createHarness(t);
	fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { p1: { baseUrl: "http://x/v1", models: [{ id: "m1" }, { id: "m2" }] } } }));
	const answers = ["3", "1", "2", "q"].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	const env = h.readEnv();
	assert.equal(env.get("MINIPIBOT_MODEL_PROVIDER"), "p1");
	assert.equal(env.get("MINIPIBOT_MODEL_ID"), "m2");
});

test("菜单 5 设置图片生成模型：models.imageGen 写入；media.enabled 默认不开启（计费门缺省关）", async (t) => {
	const h = createHarness(t);
	fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { minimax: { baseUrl: "https://api.minimaxi.com/v1", apiKey: "$MINIMAX_API_KEY", models: [{ id: "MiniMax-H3-Image" }] } } }));
	const answers = ["5", "1", "1", "n", "q"].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	assert.equal((h.readConfigJson().models as { imageGen?: string }).imageGen, "minimax/MiniMax-H3-Image");
	assert.equal(h.readConfigJson().media, undefined);
});

test("菜单 4 设置视觉模型：条目声明无 image 时 setRoleModel 拒绝并回显原因（fail-closed 可见，向导不中断）", async (t) => {
	const h = createHarness(t);
	fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { p1: { baseUrl: "http://x/v1", models: [{ id: "m1", input: ["text"] }] } } }));
	const answers = ["4", "1", "1", "q"].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	assert.ok(res.stdout.includes("操作失败"));
	assert.ok(res.stdout.includes("image"));
	assert.equal((h.readConfigJson().models as { vision?: string } | undefined)?.vision, undefined);
});

test("菜单 7 移除 provider：确认后删除，取消不动", async (t) => {
	const h = createHarness(t);
	fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { p1: { baseUrl: "http://x/v1", models: [{ id: "m1" }] }, p2: { baseUrl: "http://y/v1", models: [{ id: "m2" }] } } }));
	const answers = ["7", "1", "y", "q"].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	assert.deepEqual(Object.keys(h.readModelsJson().providers), ["p2"]);
});

test("菜单 6 设置故障转移模型：models.fallback 写入（不要求 image 声明）", async (t) => {
	const h = createHarness(t);
	fs.writeFileSync(h.modelsPath, JSON.stringify({ providers: { p1: { baseUrl: "http://x/v1", models: [{ id: "m1" }, { id: "m2" }] } } }));
	const answers = ["6", "1", "2", "q"].join("\n") + "\n";
	const res = await h.runWizard(answers);
	assert.equal(res.code, 0);
	assert.equal((h.readConfigJson().models as { fallback?: string }).fallback, "p1/m2");
	assert.ok(res.stdout.includes("fallback"));
});

test("无效菜单序号重问、非法模型 id 重问；EOF（流关闭）优雅退出且退出码 0", async (t) => {
	const h = createHarness(t);
	const { io, stdin, stdoutText } = makeWizardIo(t);
	stdin.write([
		"9", // 无效菜单 → 重问
		"1", // 添加 provider
		"prov9", // 名称
		"https://x/v1", // baseUrl
		"", // apiKey 跳过
		"", // api 默认
		"bad id!", // 非法模型 id → 重问
		"m9", // 模型 id
		"n", // m9 视觉？否
		"n", // 默认模型？否
	].join("\n") + "\n");
	stdin.end(); // 未选 q，EOF 触发优雅退出
	const code = await main(["--state-dir", h.stateDir, "setup"], io);
	assert.equal(code, 0);
	const stdout = stdoutText();
	assert.ok(stdout.includes("无效选择"));
	assert.ok(stdout.includes("名非法"));
	assert.ok(stdout.includes("向导结束"));
	assert.deepEqual(Object.keys(h.readModelsJson().providers), ["prov9"]);
	assert.deepEqual((h.readConfigJson().models as { enabled?: string[] }).enabled, ["prov9/m9"]);
});
