import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { HealthMonitor } from "../../src/ops/health.ts";
import { createBackup, listBackups, restoreBackup } from "../../src/ops/backup.ts";
import { fakeConfig } from "../helpers.ts";
import { command } from "../../src/cli/commands/backup.ts";
import { PassThrough } from "node:stream";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-backup-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const state = path.join(root, "state");
	fs.mkdirSync(state);
	return { root, state, directory: path.join(root, "archive") };
}

test("健康采样跨重启保留峰值、按小时聚合、七天有界，损坏历史可重新采样", t => {
	const { state } = fixture(t);
	let now = Date.now();
	let rss = 100 * 1024 ** 2;
	const options = { stateDir: state, now: () => now, rss: () => rss };
	const health = new HealthMonitor(options);
	rss *= 2;
	health.sample();
	now += 3_600_000;
	rss /= 2;
	health.sample();
	const next = new HealthMonitor(options);
	assert.match(next.render("离线", 1, 2), /峰值 200\.0 MiB · 3 次采样/);
	const file = path.join(state, "health.json");
	const rows = Array.from({ length: 168 }, (_, i) => ({ at: now - (167 - i) * 3_600_000, rss, peak: rss, count: 1 }));
	fs.writeFileSync(file, JSON.stringify(rows));
	now += 3_600_000;
	new HealthMonitor(options).flush();
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 168);
	fs.writeFileSync(file, "{");
	assert.match(new HealthMonitor(options).render("离线", 0, 0), /1 次采样/);
});

test("备份校验与恢复独立目录，默认排除凭据、会话和运行时，内容损坏不发布", t => {
	const { state, root, directory } = fixture(t);
	for (const name of ["memories/u", "skills/a", "sessions/u", ".pi", "tmp"]) fs.mkdirSync(path.join(state, name), { recursive: true });
	const included = ["config.json", "pairings.json", "watches.json", "task-history.json", "memories/u/USER.md", "skills/a/SKILL.md"];
	const excluded = [".pi/auth.json", "models.json", "sessions/u/chat.jsonl", "tmp/data.json", ".env", "skills/a/.env"];
	for (const name of [...included, ...excluded]) fs.writeFileSync(path.join(state, name), "{}");
	const result = createBackup(state, directory);
	assert.equal(result.files, included.length);
	assert.deepEqual(listBackups(directory), [result]);
	assert.deepEqual(restoreBackup(directory, result.id), result);
	const target = path.join(root, "restored");
	restoreBackup(directory, result.id, target);
	for (const name of included) assert.equal(fs.readFileSync(path.join(target, name), "utf8"), "{}");
	for (const name of excluded) assert.equal(fs.existsSync(path.join(target, name)), false);
	assert.throws(() => restoreBackup(directory, result.id, target), /已存在/);
	fs.writeFileSync(path.join(directory, result.id, "config.json"), "xx");
	const bad = path.join(root, "bad");
	assert.throws(() => restoreBackup(directory, result.id, bad), /校验失败/);
	assert.equal(fs.existsSync(bad), false);
	assert.throws(() => restoreBackup(directory, "../bad"), /编号无效/);
});

test("仅显式选择时备份模型凭据，密钥错误时拒绝恢复，明文不落入归档", t => {
	const { state, directory, root } = fixture(t);
	const key = "MINIPIBOT_BACKUP_PASSPHRASE";
	const previous = process.env[key];
	t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	process.env[key] = "example-test-passphrase";
	fs.writeFileSync(path.join(state, "models.json"), "example-secret");
	const result = createBackup(state, directory, { credentials: true });
	const vault = fs.readFileSync(path.join(directory, result.id, "credentials.enc"));
	assert.equal(vault.includes("example-secret"), false);
	const target = path.join(root, "new");
	process.env[key] = "incorrect";
	assert.throws(() => restoreBackup(directory, result.id, target));
	assert.equal(fs.existsSync(target), false);
	process.env[key] = "example-test-passphrase";
	restoreBackup(directory, result.id, target);
	assert.equal(fs.readFileSync(path.join(target, "models.json"), "utf8"), "example-secret");
});

test("CLI 预演优先于 --yes，恢复只写明确指定的目标", async t => {
	const { state, directory, root } = fixture(t);
	const config = fakeConfig(state);
	fs.writeFileSync(path.join(state, "config.json"), "{}");
	const target = path.join(root, "new");
	const run = async (args: string[]) => command.run({
		config, args: [...args, "--dir", directory], path: ["backup"],
		flags: { help: false, version: false, json: true, quiet: false, yes: true, unknown: [] },
		io: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), isTTY: false },
	});
	assert.equal(await run(["create"]), 0);
	const id = listBackups(directory)[0]!.id;
	assert.equal(await run(["restore", id, "--to", target, "--dry-run"]), 0);
	assert.equal(fs.existsSync(target), false);
	assert.equal(await run(["restore", id, "--to", target]), 0);
	assert.ok(fs.existsSync(path.join(target, "config.json")));
});
