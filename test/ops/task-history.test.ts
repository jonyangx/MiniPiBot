import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { TaskNotify } from "../../src/ops/task-notify.ts";
import { CodingTaskStore } from "../../src/chat/coding-task-store.ts";
import { ShellTaskStore, type ShellTaskRecord } from "../../src/chat/shell-task.ts";
import { parseTasksCommand } from "../../src/ops/tasks-status.ts";

const chatKey = "bot:u:alice";
function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpb-task-history-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return fakeConfig(dir);
}

test("终态推送失败后重启可查，按主体隔离并过滤失败、未送达记录", async t => {
	const config = fixture(t);
	config.task.notifyEnabled = true;
	const notify = new TaskNotify({ config, push: async () => { throw new Error("offline"); } });
	await notify.notify({
		domain: "shell", key: "shell:st-a-123456:failed", label: "检查 /tmp/secret.log sk-1234567890",
		keyline: "验收失败", badge: "失败", originChatKey: chatKey, failed: true,
	});
	config.task.notifyEnabled = false;
	await notify.notify({
		domain: "coding", key: "coding:ct-a-123456:completed", label: "重构",
		keyline: "已验证", badge: "完成", originChatKey: chatKey,
	});
	const restored = new TaskNotify({ config }).history;
	assert.match(restored.render(chatKey, "recent"), /重构/);
	assert.doesNotMatch(restored.render(chatKey, "failed"), /重构/);
	assert.match(restored.render(chatKey, "missed"), /推送失败/);
	assert.doesNotMatch(restored.render(chatKey, "missed"), /重构/);
	const details = restored.render(chatKey, "show", "st-a-123456");
	assert.match(details, /验收失败/);
	assert.doesNotMatch(details, /secret\.log|sk-1234567890/);
	assert.equal(restored.render("bot:u:bob", "show", "st-a-123456"), "未找到该任务。");
	assert.doesNotMatch(fs.readFileSync(path.join(config.stateDir, "task-history.json"), "utf8"), /alice|secret\.log|sk-1234567890/);
	const target = fixture(t);
	fs.copyFileSync(path.join(config.stateDir, "task-history.json"), path.join(target.stateDir, "task-history.json"));
	assert.match(new TaskNotify({ config: target }).history.render(chatKey, "missed"), /推送失败/);
});

test("重启后可查后台作业与工作流执行未知记录", t => {
	const config = fixture(t);
	const history = new TaskNotify({ config }).history;
	history.record(chatKey, { id: "job_1", domain: "job", failed: false, result: "执行中", label: "作业" });
	const restored = new TaskNotify({ config }).history;
	assert.match(restored.render(chatKey, "failed"), /进程中断/);
	const run = {
		id: "run-1", jobId: "workflow-1", owner: "alice", botId: "bot",
		startedAt: 1, finishedAt: 2, phase: "scheduled", execution: "unknown", stateVersion: 2,
		delivery: { state: "unconfirmed", attempt: "unknown" },
	} as const;
	assert.match(restored.render(chatKey, "missed", undefined, [run]), /执行结果未知/);
	assert.doesNotMatch(restored.render("bot:u:bob", "failed", undefined, [run]), /run-1/);
});

test("发送中重启保留未知送达状态，不重发，历史分页和指令解析", async t => {
	const config = fixture(t);
	config.task.notifyEnabled = true;
	let release!: () => void;
	const notify = new TaskNotify({ config, push: () => new Promise<void>(resolve => { release = resolve; }) });
	const pending = notify.notify({
		domain: "job", key: "job:job_1", label: "后台", keyline: "已结束", badge: "完成", originChatKey: chatKey,
	});
	const restored = new TaskNotify({ config }).history;
	assert.match(restored.render(chatKey, "missed"), /送达未知/);
	release();
	await pending;
	for (let i = 0; i < 11; i++) {
		notify.history.record(chatKey, { domain: "job", id: `j${i}`, label: "测试", failed: false, result: "成功", at: i + 1 });
	}
	assert.match(notify.history.render(chatKey, "recent"), /下一页/);
	assert.match(notify.history.render(chatKey, "recent", "2"), /j0/);
	assert.deepEqual(parseTasksCommand("/tasks show job_1"), { kind: "history", mode: "show", arg: "job_1" });
	assert.deepEqual(parseTasksCommand("/tasks failed 2"), { kind: "history", mode: "failed", arg: "2" });
	assert.deepEqual(parseTasksCommand("/tasks show ../x"), { kind: "help" });
});

test("服务启动恢复在途记录，跨会话写入同步更新索引，空查询不遍历历史", async t => {
	const config = fixture(t);
	const coding = new CodingTaskStore({ config });
	const shell = new ShellTaskStore(config.stateDir);
	const input = { chatKey, owner: "alice", goal: "编码", workspaceRoot: config.stateDir };
	const running = await coding.create(input);
	const lite = await coding.create({ ...input, trackMode: "lite" });
	const interrupted: ShellTaskRecord = {
		schema: 1, id: shell.newId(), chatKey, goal: "诊断", kind: "diagnosis", createdAt: Date.now(), updatedAt: Date.now(),
		steps: [{ id: "one", kind: "command", content: "ls", dependsOn: [], status: "running", attempts: [] }],
	};
	shell.save(interrupted);
	const recovered: string[] = [];
	const service = new CodingTaskStore({ config });
	service.startTracking(r => recovered.push(r.id));
	shell.startTracking(() => false, r => recovered.push(r.id));
	assert.equal(recovered.length, 3);
	assert.equal(coding.load(running.id, chatKey)?.unverifiedRuntime, true);
	assert.equal(coding.load(lite.id, chatKey)?.status, "failed");
	assert.equal(shell.get(interrupted.id, chatKey)?.outcome, "terminated");
	assert.deepEqual(service.listInFlight().map(r => r.id), [running.id]);
	coding.finish(running, { status: "cancelled" });
	const next = await coding.create(input);
	assert.deepEqual(service.listInFlight().map(r => r.id), [next.id]);
	coding.finish(next, { status: "completed" });
	const read = t.mock.method(fs, "readFileSync");
	const scan = t.mock.method(fs, "readdirSync");
	assert.deepEqual(service.listInFlight(), []);
	assert.deepEqual(shell.listInFlight(), []);
	assert.equal(read.mock.callCount(), 0);
	assert.equal(scan.mock.callCount(), 0);
});
