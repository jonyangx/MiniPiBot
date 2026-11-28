import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import {
	copyModelsJson,
	listModels,
	parseModelsJson,
	providerModelIds,
	readModelsJson,
	removeProvider,
	setChannel,
	setModel,
	showChannel,
	validateSelection,
} from "../src/setup.ts";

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

function envIn(kv: Record<string, string>): string {
	return Object.entries(kv).map(([k, v]) => `${k}=${v}`).join("\n");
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
	const envFile = path.join(dir, "env");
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
	const envFile = path.join(dir, "env");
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
	const envFile = path.join(dir, "env");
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
	const envFile = path.join(dir, "env");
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

test("listModels: 概览含 provider 与复制源提示", () => {
	const dir = tmpDir();
	const target = path.join(dir, "models.json");
	fs.writeFileSync(target, GLOBAL_SAMPLE);
	const r = listModels(target);
	assert.match(r.summary, /magpie/);
	assert.match(r.summary, /全局 pi 配置/);

	fs.unlinkSync(target);
	const empty = listModels(target);
	assert.match(empty.summary, /不存在或无效/);
});

test("setChannel/showChannel: 写入 wecom 凭据，掩码显示，未给出的字段保留", () => {
	const dir = tmpDir();
	const envFile = path.join(dir, "env");
	fs.writeFileSync(envFile, envIn({
		MINIPIBOT_MODEL_PROVIDER: "magpie",
		WECOM_NOTIFY_CHATID: "old-chat",
	}) + "\n");

	const r = setChannel(envFile, "wecom", {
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

	const shown = showChannel(envFile, "wecom").summary;
	assert.match(shown, /bot-123/);
	assert.match(shown, /\*\*\*/, "secret 必须掩码");
	assert.ok(!shown.includes("supersecretvalue"));
	assert.match(shown, /enabled:\s+true/);

	setChannel(envFile, "wecom", { enabled: false });
	assert.match(showChannel(envFile, "wecom").summary, /enabled:\s+false/);
	assert.match(fs.readFileSync(envFile, "utf8"), /WECOM_BOT_ID=bot-123/, "部分更新不清除已有字段");
});

test("setChannel: 不支持的通道与空字段报错", () => {
	const dir = tmpDir();
	const envFile = path.join(dir, "env");
	assert.throws(() => setChannel(envFile, "telegram", { botId: "x" }), /不支持的通道/);
	assert.throws(() => setChannel(envFile, "wecom", {}), /未给出任何字段/);
	assert.throws(() => showChannel(envFile, "telegram"), /不支持的通道/);
});

test("loadConfig: <stateDir>/env 提供默认值，真实环境变量优先", () => {
	const dir = tmpDir();
	fs.writeFileSync(path.join(dir, "env"), envIn({
		MINIPIBOT_MODEL_PROVIDER: "magpie",
		MINIPIBOT_MODEL_ID: "zhipu/glm-5.3-flash",
		WECOM_NOTIFY_CHATID: "chat-123",
	}) + "\n");
	fs.mkdirSync(path.join(dir, ".pi"), { recursive: true });

	const prev = { provider: process.env.MINIPIBOT_MODEL_PROVIDER, id: process.env.MINIPIBOT_MODEL_ID };
	delete process.env.MINIPIBOT_MODEL_PROVIDER;
	delete process.env.MINIPIBOT_MODEL_ID;
	try {
		process.env.MINIPIBOT_STATE_DIR = dir;
		const c = loadConfig();
		assert.equal(c.modelProvider, "magpie");
		assert.equal(c.modelId, "zhipu/glm-5.3-flash");
		assert.equal(c.modelsJsonPath, path.join(dir, "models.json"));

		process.env.MINIPIBOT_MODEL_ID = "override/model";
		assert.equal(loadConfig().modelId, "override/model", "真实环境变量应优先于 env 文件");
	} finally {
		if (prev.provider !== undefined) process.env.MINIPIBOT_MODEL_PROVIDER = prev.provider;
		else delete process.env.MINIPIBOT_MODEL_PROVIDER;
		if (prev.id !== undefined) process.env.MINIPIBOT_MODEL_ID = prev.id;
		else delete process.env.MINIPIBOT_MODEL_ID;
		delete process.env.MINIPIBOT_STATE_DIR;
	}
});
