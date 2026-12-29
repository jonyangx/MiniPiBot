import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../../src/config/config-files.ts";
import { readConfigJson } from "../../src/config/runtime-config.ts";
import { test } from "node:test";
import { ensureGlobalHome, loadConfig } from "../../src/config/config.ts";
import {
	addJob,
	copyModelsJson,
	enableModel,
	ensureModel,
	expandEnvRef,
	listJobs,
	listModels,
	modelInputCapabilities,
	parseChannelsJson,
	parseInterval,
	parseModelsJson,
	providerModelIds,
	readChannelsJson,
	readEnabledModels,
	readModelsJson,
	removeJob,
	removeProvider,
	resolveChannelEnv,
	setChannel,
	setModel,
	setRoleModel,
	clearRoleModel,
	showChannel,
	validateSelection,
} from "../../src/config/setup.ts";

const GLOBAL_SAMPLE = JSON.stringify({
	providers: {
		magpie: {
			baseUrl: "http://127.0.0.1:3425/v1",
			api: "openai-completions",
			apiKey: "sk-test",
			models: [{ id: "group/free" }, { id: "zhipu/glm-5.3-flash" }],
		},
		ollama: { baseUrl: "http://localhost:11434/v1", models: ["qwen2.5-coder:7b"] },
	},
});

function tmpDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-setup-"));
}

/** 读 config.json models 段（角色键写入断言用）。 */
function readModelsSection(stateDir: string): Record<string, unknown> {
	const doc = readConfigJson(stateDir);
	return (doc.models ?? {}) as Record<string, unknown>;
}

function envIn(kv: Record<string, string>): string {
	return Object.entries(kv).map(([k, v]) => `${k}=${v}`).join("\n");
}

/** 解析测试用 jobs.json（listJobs/addJob/removeJob 的文件格式）。 */
function readJobsJson(p: string): { jobs: Array<{ name: string; intervalMs: number; prompt: string }> } {
	const doc = JSON.parse(fs.readFileSync(p, "utf8")) as { jobs?: Array<{ name: string; intervalMs: number; prompt: string }> };
	return { jobs: doc.jobs ?? [] };
}

test("parseModelsJson: 合法/非法/缺 providers", () => {
	assert.ok(parseModelsJson(GLOBAL_SAMPLE));
	assert.equal(parseModelsJson("not json"), null);
	assert.equal(parseModelsJson("{}"), null);
	assert.equal(parseModelsJson('{"providers": []}'), null);
});

test("providerModelIds: 支持 {id} 与字符串两种形态", () => {
	const models = parseModelsJson(GLOBAL_SAMPLE)!;
	assert.deepEqual(providerModelIds(models.providers.magpie), ["group/free", "zhipu/glm-5.3-flash"]);
	assert.deepEqual(providerModelIds(models.providers.ollama), ["qwen2.5-coder:7b"]);
	assert.deepEqual(providerModelIds(undefined), []);
});

test("validateSelection: provider/model 缺失报错，存在通过", () => {
	const models = parseModelsJson(GLOBAL_SAMPLE)!;
	assert.equal(validateSelection(models, "magpie", "group/free"), null);
	assert.match(validateSelection(models, "magpie", "nope")!, /不在 provider/);
	assert.match(validateSelection(models, "ghost", "x")!, /不存在/);
});

test("setModel: 已存在的组合写入 env 文件，models.json 不变", () => {
	const dir = tmpDir();
	const modelsPath = path.join(dir, "models.json");
	const envFile = path.join(dir, ".env");
	fs.writeFileSync(modelsPath, GLOBAL_SAMPLE);

	const r = setModel(modelsPath, envFile, "magpie", "zhipu/glm-5.3-flash");
	assert.equal(r.action, "set");
	assert.equal(r.provider, "magpie");

	const envRaw = fs.readFileSync(envFile, "utf8");
	assert.match(envRaw, /MINIPIBOT_MODEL_PROVIDER=magpie/);
	assert.match(envRaw, /MINIPIBOT_MODEL_ID=zhipu\/glm-5.3-flash/);
	// models.json 内容未被破坏
	assert.deepEqual(providerModelIds(readModelsJson(modelsPath)!.providers.magpie), ["group/free", "zhipu/glm-5.3-flash"]);
	// env 文件权限 600（不校验具体值时至少存在）
	assert.ok(fs.existsSync(envFile));
});

test("setModel: 幂等（重复设置不产生重复条目），覆盖旧选择", () => {
	const dir = tmpDir();
	const modelsPath = path.join(dir, "models.json");
	const envFile = path.join(dir, ".env");
	fs.writeFileSync(modelsPath, GLOBAL_SAMPLE);
	setModel(modelsPath, envFile, "magpie", "group/free");
	setModel(modelsPath, envFile, "magpie", "zhipu/glm-5.3-flash");
	const envRaw = fs.readFileSync(envFile, "utf8");
	assert.equal(envRaw.match(/MINIPIBOT_MODEL_PROVIDER=/g)?.length, 1);
	assert.equal(envRaw.match(/MINIPIBOT_MODEL_ID=/g)?.length, 1);
	assert.match(envRaw, /zhipu\/glm-5.3-flash/);
});

test("setModel: 不存在的组合报错；新 provider 附 baseUrl 时创建条目", () => {
	const dir = tmpDir();
	const modelsPath = path.join(dir, "models.json");
	const envFile = path.join(dir, ".env");
	fs.writeFileSync(modelsPath, GLOBAL_SAMPLE);

	assert.throws(() => setModel(modelsPath, envFile, "magpie", "nonexistent"), /不在 provider/);
	assert.throws(() => setModel(modelsPath, envFile, "newprov", "m1"), /base-url/);

	const r = setModel(modelsPath, envFile, "newprov", "m1", { baseUrl: "http://x/v1", apiKey: "k" });
	assert.equal(r.action, "set");
	const m = readModelsJson(modelsPath)!;
	assert.equal(m.providers.newprov.baseUrl, "http://x/v1");
	assert.equal(m.providers.newprov.api, "openai-completions");
	assert.deepEqual(providerModelIds(m.providers.newprov), ["m1"]);
	assert.match(fs.readFileSync(envFile, "utf8"), /MINIPIBOT_MODEL_PROVIDER=newprov/);
});

test("setModel: 保留 env 文件中其他变量", () => {
	const dir = tmpDir();
	const envFile = path.join(dir, ".env");
	const modelsPath = path.join(dir, "models.json");
	fs.writeFileSync(modelsPath, GLOBAL_SAMPLE);
	fs.writeFileSync(envFile, envIn({ WECOM_NOTIFY_CHATID: "abc", MINIPIBOT_MODEL_PROVIDER: "old" }) + "\n");
	setModel(modelsPath, envFile, "magpie", "group/free");
	const envRaw = fs.readFileSync(envFile, "utf8");
	assert.match(envRaw, /WECOM_NOTIFY_CHATID=abc/);
	assert.match(envRaw, /MINIPIBOT_MODEL_PROVIDER=magpie/);
	assert.ok(!envRaw.includes("old"));
});

test("copyModelsJson: 原样复制（含未知字段），目标已存在需 overwrite，源无效报错", () => {
	const dir = tmpDir();
	const src = path.join(dir, "global.json");
	const target = path.join(dir, "models.json");
	fs.writeFileSync(src, GLOBAL_SAMPLE);

	const r = copyModelsJson(src, target);
	assert.equal(r.action, "copy");
	assert.equal(Object.keys(readModelsJson(target)!.providers).length, 2);

	assert.throws(() => copyModelsJson(src, target), /--overwrite/);
	copyModelsJson(src, target, { overwrite: true });

	const bad = path.join(dir, "bad.json");
	fs.writeFileSync(bad, "{}");
	assert.throws(() => copyModelsJson(bad, path.join(dir, "x.json")), /不是有效的 models.json/);
	assert.throws(() => copyModelsJson(path.join(dir, "missing.json"), path.join(dir, "y.json")), /不存在/);
});

test("copyModelsJson: 保留未知顶层字段与 provider 字段", () => {
	const dir = tmpDir();
	const src = path.join(dir, "g.json");
	fs.writeFileSync(src, JSON.stringify({
		$schema: "https://x/schema.json",
		providers: { a: { baseUrl: "u", customField: 1, models: [] } },
	}));
	const target = path.join(dir, "m.json");
	copyModelsJson(src, target);
	const raw = JSON.parse(fs.readFileSync(target, "utf8")) as Record<string, unknown>;
	assert.equal(raw.$schema, "https://x/schema.json");
	const a = (raw.providers as Record<string, Record<string, unknown>>).a;
	assert.equal(a.customField, 1);
});

test("removeProvider: 删除生效，不存在报错", () => {
	const dir = tmpDir();
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, GLOBAL_SAMPLE);
	const r = removeProvider(target, "ollama");
	assert.equal(r.action, "remove");
	const m = readModelsJson(target)!;
	assert.ok(!m.providers.ollama);
	assert.ok(m.providers.magpie);
	assert.throws(() => removeProvider(target, "ollama"), /不存在/);
});

test("listModels: 概览只读取 MiniPiBot 的模型文件", () => {
	const dir = tmpDir();
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, GLOBAL_SAMPLE);
	const r = listModels(target);
	assert.match(r.summary, /magpie/);
	assert.doesNotMatch(r.summary, /全局 pi 配置/);

	fs.unlinkSync(target);
	const empty = listModels(target);
	assert.match(empty.summary, /不存在或无效/);
});

test("setChannel/showChannel: 双写 channels.json + env，掩码/来源显示，部分更新保留", () => {
	const dir = tmpDir();
	const envFile = path.join(dir, ".env");
	const channelsPath = path.join(dir, "channels.json");
	fs.writeFileSync(envFile, envIn({
		MINIPIBOT_MODEL_PROVIDER: "magpie",
		WECOM_NOTIFY_CHATID: "old-chat",
	}) + "\n");

	const r = setChannel(channelsPath, envFile, "wecom", {
		botId: "bot-123",
		secret: "supersecretvalue",
		enabled: true,
	});
	assert.equal(r.action, "channel");
	const raw = fs.readFileSync(envFile, "utf8");
	assert.match(raw, /WECOM_BOT_ID=bot-123/);
	assert.match(raw, /WECOM_BOT_SECRET=supersecretvalue/);
	assert.match(raw, /MINIPIBOT_WECOM_ENABLED=1/);
	assert.match(raw, /MINIPIBOT_MODEL_PROVIDER=magpie/, "原有模型配置应保留");
	assert.match(raw, /WECOM_NOTIFY_CHATID=old-chat/, "未传的字段保持原值");

	const json = readChannelsJson(channelsPath)!;
	assert.equal(json.channels.wecom.botId, "bot-123");
	assert.equal(json.channels.wecom.secret, "supersecretvalue");
	assert.equal(json.channels.wecom.enabled, true);
	assert.equal(json.channels.wecom.notifyChatid, undefined, "未传入字段不应写入 channels.json");

	const shown = showChannel(channelsPath, envFile, "wecom").summary;
	assert.match(shown, /bot-123/);
	assert.match(shown, /\*\*\*/, "secret 必须掩码");
	assert.ok(!shown.includes("supersecretvalue"));
	assert.match(shown, /enabled:\s+true/);
	assert.match(shown, /来源: channels.json/);

	setChannel(channelsPath, envFile, "wecom", { enabled: false, notifyChatid: "chat-9" });
	assert.match(showChannel(channelsPath, envFile, "wecom").summary, /enabled:\s+false/);
	const yaml2 = readChannelsJson(channelsPath)!;
	assert.equal(yaml2.channels.wecom.botId, "bot-123", "部分更新不清除已有字段");
	assert.equal(yaml2.channels.wecom.notifyChatid, "chat-9");
});

test("setChannel: 不支持的通道与空字段报错", () => {
	const dir = tmpDir();
	const channelsPath = path.join(dir, "channels.json");
	assert.throws(() => setChannel(channelsPath, path.join(dir, ".env"), "telegram", { botId: "x" }), /不支持的通道/);
	assert.throws(() => setChannel(channelsPath, path.join(dir, ".env"), "wecom", {}), /未给出任何字段/);
	assert.throws(() => showChannel(channelsPath, path.join(dir, ".env"), "telegram"), /不支持的通道/);
});

test("channels.json: JSON 解析宽松、$ENV 插值、兼容读旧 channels.yaml", () => {
	const dir = tmpDir();
	const p = path.join(dir, "channels.json");
	assert.equal(parseChannelsJson("{}"), null);
	assert.equal(parseChannelsJson("not json"), null);
	assert.equal(readChannelsJson(p), null);

	fs.writeFileSync(p, JSON.stringify({
		$schema: "x",
		channels: {
			wecom: { enabled: false, botId: "bot-j", secret: "$MY_SECRET", notifyChatid: "chat-j", extra: 1 },
		},
	}));
	const parsed = readChannelsJson(p);
	assert.ok(parsed);
	assert.equal(parsed.channels.wecom.extra, 1, "未知字段保留");
	assert.equal(expandEnvRef("$MY_SECRET"), process.env.MY_SECRET ?? "");
	assert.equal(expandEnvRef("plain"), "plain");
	const resolved = resolveChannelEnv(p, "wecom");
	assert.equal(resolved.WECOM_BOT_ID, "bot-j");
	assert.equal(resolved.MINIPIBOT_WECOM_ENABLED, "0");
	assert.equal("WECOM_BOT_SECRET" in resolved, Boolean(process.env.MY_SECRET));
	assert.deepEqual(resolveChannelEnv(p, "telegram"), {});

	// 旧 channels.yaml 兼容：json 缺失时回退 yaml（用子目录隔离）
	const dir2 = tmpDir();
	fs.writeFileSync(path.join(dir2, "channels.yaml"), [
		"channels:",
		"  wecom:",
		"    botId: bot-legacy",
	].join("\n"));
	assert.equal(resolveChannelEnv(path.join(dir2, "channels.json"), "wecom").WECOM_BOT_ID, "bot-legacy", "json 缺失回退 yaml");
});

test("loadConfig: wecom 取值 .env 高于 channels.json，真实环境变量最高", () => {
	const dir = tmpDir();
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(dir, "channels.json"), JSON.stringify({
		channels: { wecom: { enabled: false, botId: "bot-cfg", secret: "sec-cfg", notifyChatid: "chat-cfg" } },
	}));
	fs.writeFileSync(path.join(dir, ".env"), envIn({ WECOM_BOT_ID: "bot-dotenv" }) + "\n");

	const prev = {
		state: process.env.MINIPIBOT_STATE_DIR,
		botId: process.env.WECOM_BOT_ID,
		secret: process.env.WECOM_BOT_SECRET,
	};
	delete process.env.WECOM_BOT_ID;
	delete process.env.WECOM_BOT_SECRET;
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		const c = loadConfig();
		assert.equal(c.wecom.enabled, false);
		assert.equal(c.wecom.botId, "bot-dotenv", ".env（启动并入进程环境）优先于 channels.json");
		assert.equal(c.wecom.secret, "sec-cfg", "channels.json 字段仅在 .env 无该键时生效");
		assert.equal(c.wecom.notifyChatid, "chat-cfg");

		process.env.WECOM_BOT_ID = "bot-process";
		assert.equal(loadConfig().wecom.botId, "bot-process", "真实环境变量优先于 .env");
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v !== undefined) process.env[k] = v;
			else delete process.env[k];
		}
	}
});

test("loadConfig: 旧 <stateDir>/env 一次性并入 .env（已有键不覆盖，旧文件改名 env.bak）", () => {
	const dir = tmpDir();
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(dir, "env"), envIn({
		MINIPIBOT_MODEL_PROVIDER: "magpie",
		MINIPIBOT_MODEL_ID: "zhipu/glm-5.3-flash",
		WECOM_NOTIFY_CHATID: "chat-env",
	}) + "\n");
	fs.writeFileSync(path.join(dir, ".env"), envIn({ WECOM_NOTIFY_CHATID: "chat-dot" }) + "\n");

	const prev = {
		provider: process.env.MINIPIBOT_MODEL_PROVIDER,
		id: process.env.MINIPIBOT_MODEL_ID,
		notify: process.env.WECOM_NOTIFY_CHATID,
	};
	for (const k of ["MINIPIBOT_MODEL_PROVIDER", "MINIPIBOT_MODEL_ID", "WECOM_NOTIFY_CHATID"]) delete process.env[k];
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		const c = loadConfig();
		assert.equal(c.modelProvider, "magpie", "旧 env 文件键迁入 .env 后生效");
		assert.equal(c.wecom.notifyChatid, "chat-dot", ".env 已有键不被迁移覆盖");
		assert.ok(!fs.existsSync(path.join(dir, "env")), "旧 env 文件应已改名");
		assert.ok(fs.existsSync(path.join(dir, "env.bak")), "env.bak 留作回滚副本");
		const dotRaw = fs.readFileSync(path.join(dir, ".env"), "utf8");
		assert.match(dotRaw, /MINIPIBOT_MODEL_PROVIDER=magpie/);
		assert.match(dotRaw, /WECOM_NOTIFY_CHATID=chat-dot/, "已有键保持原值");

		const before = fs.readFileSync(path.join(dir, ".env"), "utf8");
		loadConfig();
		assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), before, "迁移幂等：再次启动零改动");
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v !== undefined) process.env[k] = v;
			else delete process.env[k];
		}
	}
});

test("parseInterval: 支持 s/m/h/ms/纯数字，非法返回 null", () => {
	assert.equal(parseInterval("90s"), 90_000);
	assert.equal(parseInterval("30m"), 1_800_000);
	assert.equal(parseInterval("1h"), 3_600_000);
	assert.equal(parseInterval("500ms"), 500);
	assert.equal(parseInterval(" 2 m "), 120_000);
	assert.equal(parseInterval("0"), null);
	assert.equal(parseInterval("-5m"), null);
	assert.equal(parseInterval("abc"), null);
	assert.equal(parseInterval("1x"), null);
});

test("addJob/listJobs/removeJob: 增查删与覆盖（JSON + 迁移旧 yaml），非法输入报错", () => {
	const dir = tmpDir();
	const jobsPath = path.join(dir, "jobs.json");

	assert.match(listJobs(jobsPath).summary, /无任务/);

	const r1 = addJob(jobsPath, "daily-report", 3_600_000, "汇总今天的日志");
	assert.equal(r1.action, "job");
	addJob(jobsPath, "health-check", 60_000, "检查磁盘");

	const listed = listJobs(jobsPath).summary;
	assert.match(listed, /daily-report/);
	assert.match(listed, /health-check/);

	// 覆盖同名任务，不产生重复
	addJob(jobsPath, "daily-report", 1_800_000, "新提示词");
	const raw = readJobsJson(jobsPath);
	assert.equal(raw.jobs.length, 2);
	assert.equal(raw.jobs.find((j) => j.name === "daily-report")?.intervalMs, 1_800_000);

	// 非法输入
	assert.throws(() => addJob(jobsPath, "bad name!", 1000, "p"), /任务名/);
	assert.throws(() => addJob(jobsPath, "ok", 1000, "  "), /prompt/);
	assert.throws(() => removeJob(jobsPath, "nonexistent"), /不存在/);

	const r = removeJob(jobsPath, "health-check");
	assert.equal(r.action, "job");
	assert.deepEqual(readJobsJson(jobsPath).jobs.map((j) => j.name), ["daily-report"]);
});

test("addJob: 旧 jobs.yaml 迁移到新 jobs.json（json 不存在时）", () => {
	const dir = tmpDir();
	const jobsPath = path.join(dir, "jobs.json");
	const legacy = path.join(dir, "jobs.yaml");
	fs.writeFileSync(legacy, "jobs:\n  - name: old-job\n    intervalMs: 5000\n    prompt: 旧任务\n");
	addJob(jobsPath, "new-job", 10_000, "新任务");
	assert.ok(!fs.existsSync(legacy), "旧 jobs.yaml 应被删除");
	const names = readJobsJson(jobsPath).jobs.map((j) => j.name);
	assert.ok(names.includes("old-job") && names.includes("new-job"), "旧任务并入 json");
});

test("addJob: 未知顶层字段保留（JSON），损坏文件重建", () => {
	const dir = tmpDir();
	const jobsPath = path.join(dir, "jobs.json");
	fs.writeFileSync(jobsPath, JSON.stringify({ _comment: "备注", jobs: [] }));
	addJob(jobsPath, "j1", 1000, "p");
	const raw = JSON.parse(fs.readFileSync(jobsPath, "utf8")) as Record<string, unknown>;
	assert.equal(raw._comment, "备注");

	fs.writeFileSync(jobsPath, "not json");
	addJob(jobsPath, "j2", 1000, "p"); // 损坏文件按空重建，不抛
	assert.deepEqual(readJobsJson(jobsPath).jobs.map((j) => j.name), ["j2"]);
});

test("ensureGlobalHome: 启动创建 skills/commands/logs/memories/tmp 与 .env 模板，已存在不覆盖", () => {
	const dir = tmpDir();
	ensureGlobalHome(dir);
	for (const sub of ["skills", "commands", "logs", "memories", "tmp"]) {
		assert.ok(fs.existsSync(path.join(dir, sub)), `${sub}/ 应存在`);
	}
	const dotenv = path.join(dir, ".env");
	assert.ok(fs.existsSync(dotenv), ".env 模板应存在");
	assert.match(fs.readFileSync(dotenv, "utf8"), /MiniPiBot 全局配置/);

	// 二次调用不覆盖已有 .env
	fs.writeFileSync(dotenv, "MY_KEY=v1\n");
	ensureGlobalHome(dir);
	assert.equal(fs.readFileSync(dotenv, "utf8"), "MY_KEY=v1\n");
});

test("ensureGlobalHome: tmp 文件跨启动保留且目录私有", (t) => {
	const dir = tmpDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	ensureGlobalHome(dir);
	const tmp = path.join(dir, "tmp");
	const file = path.join(tmp, "report.txt");
	fs.writeFileSync(file, "generated report");
	const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
	fs.utimesSync(file, stale, stale);
	ensureGlobalHome(dir);
	assert.equal(fs.readFileSync(file, "utf8"), "generated report");
	assert.equal(fs.statSync(tmp).mode & 0o777, 0o700);
});

test("loadConfig: tmpDir 跟随显式状态目录", (t) => {
	const dir = tmpDir();
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const previous = process.env.MINIPIBOT_STATE_DIR;
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		const config = loadConfig();
		assert.equal(config.tmpDir, path.join(dir, "tmp"));
		assert.ok(fs.statSync(config.tmpDir).isDirectory());
	} finally {
		if (previous === undefined) delete process.env.MINIPIBOT_STATE_DIR;
		else process.env.MINIPIBOT_STATE_DIR = previous;
	}
});

test("loadConfig: <stateDir>/.env 提供默认值，真实环境变量优先", () => {
	const dir = tmpDir();
	fs.writeFileSync(path.join(dir, ".env"), envIn({
		MINIPIBOT_MODEL_PROVIDER: "magpie",
		MINIPIBOT_MODEL_ID: "zhipu/glm-5.3-flash",
		WECOM_NOTIFY_CHATID: "chat-123",
	}) + "\n");
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });

	const prev = {
		provider: process.env.MINIPIBOT_MODEL_PROVIDER,
		id: process.env.MINIPIBOT_MODEL_ID,
		notify: process.env.WECOM_NOTIFY_CHATID,
	};
	for (const k of ["MINIPIBOT_MODEL_PROVIDER", "MINIPIBOT_MODEL_ID", "WECOM_NOTIFY_CHATID"]) delete process.env[k];
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		const c = loadConfig();
		assert.equal(c.modelProvider, "magpie");
		assert.equal(c.modelId, "zhipu/glm-5.3-flash");
		assert.equal(c.modelsJsonPath, path.join(dir, "models.json"));

		process.env.MINIPIBOT_MODEL_ID = "override/model";
		assert.equal(loadConfig().modelId, "override/model", "真实环境变量应优先于 .env 文件");
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v !== undefined) process.env[k] = v;
			else delete process.env[k];
		}
		delete process.env.MINIPIBOT_STATE_DIR;
	}
});

test("loadConfig: skill 反思提频治理默认阈值（2026-12：turns=20 / toolCalls=15 / 轨迹冷却 120min / 每日提案上限 2 / skip 冷却 24h）", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-setup-reflect-"));
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	const prev = process.env.MINIPIBOT_STATE_DIR;
	const reflectionEnv = ["MINIPIBOT_SKILL_REFLECTION_TURNS", "MINIPIBOT_SKILL_REFLECTION_TOOL_CALLS", "MINIPIBOT_SKILL_REFLECTION_TRACE_COOLDOWN_MIN", "MINIPIBOT_SKILL_REFLECTION_DAILY_PROPOSALS", "MINIPIBOT_SKILL_REFLECTION_SKIP_COOLDOWN_HOURS"];
	const saved = reflectionEnv.map((k) => process.env[k]);
	for (const k of reflectionEnv) delete process.env[k];
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		const c = loadConfig();
		assert.equal(c.skillReflectionTurns, 20);
		assert.equal(c.skillReflectionToolCalls, 15);
		assert.equal(c.skillReflectionTraceCooldownMin, 120);
		assert.equal(c.skillReflectionDailyProposals, 2);
		assert.equal(c.skillReflectionSkipCooldownHours, 24);
	} finally {
		if (prev === undefined) delete process.env.MINIPIBOT_STATE_DIR;
		else process.env.MINIPIBOT_STATE_DIR = prev;
		reflectionEnv.forEach((k, i) => {
			if (saved[i] === undefined) delete process.env[k];
			else process.env[k] = saved[i]!;
		});
	}
});

test("enabled 模型列表（BRD-006 R6 config.json 段）：enableModel 去重、readEnabledModels 跳过非法条目", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-setup-en-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	assert.deepEqual(readEnabledModels(dir), [], "缺失段返回空");

	enableModel(dir, "magpie", "zhipu/glm-5.3-flash");
	enableModel(dir, "magpie", "codex/gpt-6.2-sol");
	enableModel(dir, "magpie", "zhipu/glm-5.3-flash"); // 重复添加去重
	const list = readEnabledModels(dir);
	assert.deepEqual(list, ["magpie/codex/gpt-6.2-sol", "magpie/zhipu/glm-5.3-flash"]);
	// 运营者键保留：写入 enabled 不吞噬 config.json 其他段
	const { readConfigJson } = await import("../../src/config/runtime-config.ts");
	writeJsonAtomic(path.join(dir, "config.json"), { ...readConfigJson(dir), approval: { mode: "off" } });
	assert.deepEqual(readEnabledModels(dir), list, "运营者写回后列表仍在");

	// 非法条目读取时跳过（不抛错）
	fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ models: { enabled: ["ok/a", "no-slash", 42, null, "x/y/z"] } }));
	assert.deepEqual(readEnabledModels(dir), ["ok/a", "x/y/z"]);
});

test("loadConfig: DENY 类配置 union 语义——env 只增不减，不可缩小默认保护", () => {
	const dir = tmpDir();
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });
	const prev = {
		state: process.env.MINIPIBOT_STATE_DIR,
		deny: process.env.MINIPIBOT_SHELL_HARD_DENY,
		sens: process.env.MINIPIBOT_SENSITIVE_PATTERNS,
	};
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		// 「追加」意图：只写新词条，默认保护必须保留（replace 语义会静默丢掉 dd/mkfs 等）
		process.env.MINIPIBOT_SHELL_HARD_DENY = "nvram,extra_danger";
		process.env.MINIPIBOT_SENSITIVE_PATTERNS = "mysecret";
		const c = loadConfig();
		for (const d of ["mkfs*", "dd", "shutdown", "nvram", "extra_danger"]) {
			assert.ok(c.shellHardDeny.includes(d), `硬拒清单应含 ${d}`);
		}
		for (const s of [".env", "auth.json", "mysecret"]) {
			assert.ok(c.sensitivePatterns.includes(s), `敏感清单应含 ${s}`);
		}

		// 空值回落默认（不产生空保护）
		delete process.env.MINIPIBOT_SHELL_HARD_DENY;
		delete process.env.MINIPIBOT_SENSITIVE_PATTERNS;
		const c2 = loadConfig();
		assert.ok(c2.shellHardDeny.includes("dd"));
		assert.ok(c2.sensitivePatterns.includes(".env"));
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v !== undefined) process.env[k] = v;
			else delete process.env[k];
		}
	}
});

test("ensureModel: 目录已有条目不报错（--add-model = 确保存在 + 启用），无条目则新增", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-setup-en2-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const modelsPath = path.join(dir, "models.json");
	fs.writeFileSync(modelsPath, GLOBAL_SAMPLE);

	// copy-global 后的主路径：目录已有该模型 → 不报错，cli 侧紧随 enableModel（生效列表 = config.json models.enabled 段）
	const r1 = ensureModel(modelsPath, "magpie", "zhipu/glm-5.3-flash");
	assert.match(r1.summary, /已在目录中/);
	assert.deepEqual(providerModelIds(readModelsJson(modelsPath)!.providers.magpie), ["group/free", "zhipu/glm-5.3-flash"], "目录不被破坏");
	enableModel(dir, "magpie", "zhipu/glm-5.3-flash");
	assert.deepEqual(readEnabledModels(dir), ["magpie/zhipu/glm-5.3-flash"]);

	// 目录没有 → 正常新增
	const r2 = ensureModel(modelsPath, "magpie", "minimax-cn/MiniMax-M3.1-Flash");
	assert.match(r2.summary, /已加入/);
	assert.ok(providerModelIds(readModelsJson(modelsPath)!.providers.magpie).includes("minimax-cn/MiniMax-M3.1-Flash"));

	// 其他错误（provider 缺失等）照常抛出
	assert.throws(() => ensureModel(modelsPath, "ghost", "x"), /不存在或类型异常/);
});

/* ---------------- 角色化模型键（多模型自适应切换 2026-12） ---------------- */

const VISION_SAMPLE = JSON.stringify({
	providers: {
		minimax: {
			baseUrl: "https://api.minimaxi.com/v1",
			api: "openai-completions",
			apiKey: "sk-mm",
			models: [
				{ id: "MiniMax-H3-Image", input: ["text", "image"] },
				{ id: "text-only", input: ["text"] },
				{ id: "undeclared" },
			],
		},
	},
});

test("modelInputCapabilities：对象条目读 input 声明；字符串条目/缺声明 → undefined", () => {
	const models = parseModelsJson(VISION_SAMPLE)!;
	assert.deepEqual(modelInputCapabilities(models, "minimax", "MiniMax-H3-Image"), ["text", "image"]);
	assert.deepEqual(modelInputCapabilities(models, "minimax", "text-only"), ["text"]);
	assert.equal(modelInputCapabilities(models, "minimax", "undeclared"), undefined, "未声明 input → undefined（提示语义而非硬拒）");
	assert.equal(modelInputCapabilities(models, "minimax", "missing"), undefined);
	// 字符串形态条目（ollama 样式）→ undefined
	const legacy = parseModelsJson(GLOBAL_SAMPLE)!;
	assert.equal(modelInputCapabilities(legacy, "ollama", "qwen2.5-coder:7b"), undefined);
});

test("setRoleModel vision：声明含 image 通过并写段；声明不含 image 硬拒；未声明放行带提示", () => {
	const dir = tmpDir();
	const modelsPath = path.join(dir, "models.json");
	fs.writeFileSync(modelsPath, VISION_SAMPLE);
	try {
		// 合法：声明含 image → 写入 config.json models.vision
		const ok = setRoleModel(dir, "vision", modelsPath, "minimax", "MiniMax-H3-Image");
		assert.equal(ok.action, "set");
		assert.match(ok.summary, /vision/);
		assert.equal(readModelsSection(dir).vision, "minimax/MiniMax-H3-Image");
		// 硬拒：声明为 ["text"] 不含 image
		assert.throws(() => setRoleModel(dir, "vision", modelsPath, "minimax", "text-only"), /不含 "image"/);
		// 未声明 → 放行但带提示（fail-open：pi 缺省 ["text"]，运营者可能漏配）
		const hinted = setRoleModel(dir, "vision", modelsPath, "minimax", "undeclared");
		assert.match(hinted.summary, /提示.*input|input.*\["text","image"\]/, "带补声明提示");
		// 目录不存在 / provider 或模型不存在 → 报错
		assert.throws(() => setRoleModel(dir, "vision", path.join(dir, "missing.json"), "minimax", "x"), /models\.json 不存在/);
		assert.throws(() => setRoleModel(dir, "vision", modelsPath, "ghost", "x"), /不存在/);
		assert.throws(() => setRoleModel(dir, "vision", modelsPath, "minimax", "missing"), /不在 provider/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("setRoleModel imageGen + clearRoleModel：写段/清段幂等；provider/id 覆盖旧值", () => {
	const dir = tmpDir();
	const modelsPath = path.join(dir, "models.json");
	fs.writeFileSync(modelsPath, VISION_SAMPLE);
	try {
		const r = setRoleModel(dir, "imageGen", modelsPath, "minimax", "undeclared");
		assert.equal(r.action, "set");
		assert.equal(readModelsSection(dir).imageGen, "minimax/undeclared");
		// 覆盖旧值
		setRoleModel(dir, "imageGen", modelsPath, "minimax", "MiniMax-H3-Image");
		assert.equal(readModelsSection(dir).imageGen, "minimax/MiniMax-H3-Image");
		// clear 幂等
		clearRoleModel(dir, "imageGen");
		assert.equal(readModelsSection(dir).imageGen, undefined);
		clearRoleModel(dir, "imageGen");
		assert.equal(readModelsSection(dir).imageGen, undefined, "重复清除不抛");
		// 清 vision 不动 imageGen 兄弟键
		setRoleModel(dir, "imageGen", modelsPath, "minimax", "MiniMax-H3-Image");
		setRoleModel(dir, "vision", modelsPath, "minimax", "MiniMax-H3-Image");
		clearRoleModel(dir, "vision");
		assert.equal(readModelsSection(dir).imageGen, "minimax/MiniMax-H3-Image", "兄弟键保留");
		assert.equal(readModelsSection(dir).vision, undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
