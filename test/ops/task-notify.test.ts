/**
 * BRD-049 R2：任务终态离线推送双通道——关闭态零推送（off=现状逐字节一致）、
 * 目标链解析、双通道去重、推送失败不阻塞、临时路径擦除（构造样例复现）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import { scrubTaskText, TaskNotify } from "../../src/ops/task-notify.ts";

function isolated(): { dir: string; cleanup(): void } {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-task-notify-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("R2 关闭态零推送（task.notifyEnabled=false → push 恒不被调用，off=现状逐字节一致）", async (t) => {
	const { dir, cleanup } = isolated();
	t.after(cleanup);
	const config = fakeConfig(dir);
	config.task.notifyEnabled = false;
	config.task.notifyChatid = "ops-chat";
	let pushed = 0;
	const notify = new TaskNotify({ config, push: async () => { pushed++; } });
	await notify.notify({ domain: "shell", key: "shell:st-1:verified", badge: "✅ [shell] 完成", label: "检查磁盘", keyline: "已验证 · 任务 st-1", originChatKey: "bot:u:admin" });
	assert.equal(pushed, 0, "关闭态必须零推送");
	assert.equal(notify.hasSeen("shell:st-1:verified"), false, "关闭态不标去重键（不消费账本）");
});

test("R2 目标链：发起单聊优先 → task.notifyChatid → wecom.notifyChatid", async (t) => {
	const { dir, cleanup } = isolated();
	t.after(cleanup);
	const config = fakeConfig(dir);
	config.task.notifyEnabled = true;
	config.wecom.notifyChatid = "wecom-fallback";
	const targets: string[] = [];
	const notify = new TaskNotify({ config, push: async (chatid) => { targets.push(chatid); } });
	// ① 发起单聊优先
	await notify.notify({ domain: "coding", key: "k1", badge: "✅", label: "重构", keyline: "完成", originChatKey: "bot:u:admin" });
	// ② 无发起 → task.notifyChatid
	config.task.notifyChatid = "ops-target";
	await notify.notify({ domain: "shell", key: "k2", badge: "✅", label: "检查", keyline: "完成" });
	// ③ 无 task.notifyChatid → wecom.notifyChatid
	config.task.notifyChatid = "";
	await notify.notify({ domain: "job", key: "k3", badge: "✅", label: "作业", keyline: "完成" });
	assert.deepEqual(targets, ["admin", "ops-target", "wecom-fallback"]);
});

test("R2 双通道去重：同一终态只推一次（同 key 二次触发零推送）", async (t) => {
	const { dir, cleanup } = isolated();
	t.after(cleanup);
	const config = fakeConfig(dir);
	config.task.notifyEnabled = true;
	config.task.notifyChatid = "ops";
	let pushed = 0;
	const notify = new TaskNotify({ config, push: async () => { pushed++; } });
	await notify.notify({ domain: "shell", key: "shell:st-9:verified", badge: "✅", label: "x", keyline: "y" });
	await notify.notify({ domain: "shell", key: "shell:st-9:verified", badge: "✅", label: "x", keyline: "y" });
	assert.equal(pushed, 1, "同终态去重键只推一次");
	assert.equal(notify.hasSeen("shell:st-9:verified"), true);
});

test("R2 推送失败不阻塞结算、不重试轰炸（单次尝试 + 去重键已标）", async (t) => {
	const { dir, cleanup } = isolated();
	t.after(cleanup);
	const config = fakeConfig(dir);
	config.task.notifyEnabled = true;
	config.task.notifyChatid = "ops";
	let attempts = 0;
	const notify = new TaskNotify({ config, push: async () => { attempts++; throw new Error("channel down"); } });
	await notify.notify({ domain: "coding", key: "coding:ct-1:completed", badge: "✅", label: "x", keyline: "y" });
	assert.equal(attempts, 1, "失败不重试轰炸");
	assert.equal(notify.hasSeen("coding:ct-1:completed"), true, "去重键已标——同终态绝不再推第二次");
});

test("R2 无目标/无通道：记日志跳过且不阻塞（notify 恒 resolve）", async (t) => {
	const { dir, cleanup } = isolated();
	t.after(cleanup);
	const config = fakeConfig(dir);
	config.task.notifyEnabled = true; // 无 notifyChatid、无 wecom.notifyChatid
	const notify = new TaskNotify({ config, push: undefined });
	await notify.notify({ domain: "job", key: "job:j1", badge: "✅", label: "x", keyline: "y" });
	assert.equal(notify.hasSeen("job:j1"), true);
});

test("scrubTaskText：临时路径擦除（构造样例复现——/tmp、<stateDir>/tmp、win32 tmp）", () => {
	const dir = "/srv/minipibot";
	// POSIX /tmp 段
	assert.equal(scrubTaskText("结果写入 /tmp/xyz/out.txt 完成", dir), "结果写入 tmp/[路径] 完成");
	// <stateDir>/tmp 归一
	assert.equal(scrubTaskText(`检查 ${dir}/tmp/jobs/job_1.out`, dir), "检查 tmp/[路径]");
	// stateDir 整体归一（含非 tmp 段）
	assert.equal(scrubTaskText(`来源 ${dir}/sessions/a`, dir), "来源 <stateDir>/sessions/a");
	// win32 反斜杠形态
	assert.equal(scrubTaskText("写入 C:\\Users\\x\\tmp\\out.txt 完成", dir), "写入 tmp/[路径] 完成");
	// 普通文本不受影响
	assert.equal(scrubTaskText("任务完成，无路径", dir), "任务完成，无路径");
});
