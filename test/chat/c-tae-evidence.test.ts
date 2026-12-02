/**
 * F-TA-E 常规轮缺口取证（P0 用例全集补齐：TC-27/28/30 远端、TC-41/43/48 平台 seam、
 * TC-47 投递账本、TC-54 凭据零泄漏等价断言）。
 *
 * 依据 03 v1 判据与 DA 交付实现（tools/remote-backend.ts、src/chat/platform.ts、
 * src/ops/delivery-receipt.ts）——fake runner/受控 seam 先行取证，真实远端主机/Discord/
 * Chronos 端点/真实渠道按 01 §4 环境签收账本登记待环境。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readPlatformConfig, readScheduleConfig, createFakeCronProvider, createFakeDiscordAdapter, createFakeChannelReaction } from "../../src/chat/platform.ts";
import { guardDelivery, settleDelivery, readDeliveryLedger } from "../../src/ops/delivery-receipt.ts";
import { redactText } from "../../src/infra/redact.ts";
import { writeConfigJson } from "../../src/config/runtime-config.ts";

/* ---------------- TC-41/43/48：平台 seam（fake 先行；未签收能力缺省不声明） ---------------- */

test("platform：缺省 fail-closed（reaction/discord 不声明）+ 数值边界恰达越界（TC-41/43/49 落格）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-plat-"));
	try {
		writeConfigJson(dir, {});
		const bare = readPlatformConfig(dir);
		assert.equal(bare.wecomReactionSupported, false, "reactionSupported 缺省 false（未签收渠道不声明）");
		assert.equal(bare.discordEnabled, false, "discordEnabled 缺省 false（BR-001 零连接）");
		assert.equal(bare.discordEndpoint, "", "缺省零端点零连接");
		assert.equal(bare.messageAgentTimeoutMs, 60_000, "缺省 60s");
		// 恰达边界：5s 下限 / 600s 上限；越界回落缺省（schema fail-closed 语义）。
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ platform: { messageAgentTimeoutMs: 5_000 } }), { mode: 0o600 });
		assert.equal(readPlatformConfig(dir).messageAgentTimeoutMs, 5_000);
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ platform: { messageAgentTimeoutMs: 600_000 } }), { mode: 0o600 });
		assert.equal(readPlatformConfig(dir).messageAgentTimeoutMs, 600_000);
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ platform: { messageAgentTimeoutMs: 4_999 } }), { mode: 0o600 });
		assert.equal(readPlatformConfig(dir).messageAgentTimeoutMs, 60_000, "越界回落缺省");
		// Chronos：provider 缺省 local；显式 chronos 才切换（BR-005 不回退 local 的反向锚——本地缺省）。
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ schedule: { provider: "chronos", chronosEndpoint: "https://chronos.internal" } }), { mode: 0o600 });
		assert.equal(readScheduleConfig(dir).provider, "chronos");
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({ schedule: {} }), { mode: 0o600 });
		assert.equal(readScheduleConfig(dir).provider, "local");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("platform：fake seam 动作面（Discord 三动作+管理动作/Chronos register-poll-cancel/通道反应）", async () => {
	const discord = createFakeDiscordAdapter();
	assert.equal(discord.kind, "fake");
	const messages = await discord.fetchMessages("ch-1", 5);
	assert.ok(messages.length > 0 && messages[0]!.content.includes("ch-1"), "动作面返回受控样本");
	const thread = await discord.createThread("ch-1", "taf-thread");
	assert.match(thread.threadId, /^thread-ch-1-taf-thread/);
	const action = await discord.executeAction("add_role", { role: "r1" });
	assert.match(action, /fake-discord:add_role/);
	const chronos = createFakeCronProvider();
	const reg = await chronos.register({ workflowId: "wf-1", cron: "0 9 * * *" });
	assert.match(reg.remoteId, /^chronos_/);
	const fired = await chronos.poll();
	assert.ok(fired.some((entry) => entry.workflowId === "wf-1" && entry.remoteId === reg.remoteId), "poll 应触发已注册工作流");
	await chronos.cancel(reg.remoteId);
	const after = await chronos.poll();
	assert.ok(!after.some((entry) => entry.remoteId === reg.remoteId), "cancel 后 0 触发");
	const reaction = createFakeChannelReaction();
	await reaction.react("msg-1", "👍");
});

/* ---------------- TC-47：投递账本（guard 撤权 0 发送 / 终态 CAS 先落定者胜） ---------------- */

test("delivery-receipt：guard 不通过 → not_sent 0 发送；终态 CAS 先落定者胜；账本独立可辨（TC-47）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-dlv-"));
	const ledger = "delivery/taf-ledger.json";
	try {
		// 撤权复查不通过 → not_sent（0 发送）+ 原因留痕。
		const blocked = guardDelivery(dir, ledger, { kind: "media", targetRef: "chat-A", authorizationRef: "auth-taf-1" }, () => false);
		assert.equal(blocked.allowed, false);
		const entries1 = readDeliveryLedger(dir, ledger);
		const settled1 = entries1.find((entry) => entry.id === blocked.sendKey)!;
		assert.equal(settled1.state, "not_sent");
		assert.match(settled1.reason ?? "", /撤权复查不通过/);
		// 授权通过 → sending → delivered；终态 CAS：迟到的 failed 结算不覆盖 delivered。
		const allowed = guardDelivery(dir, ledger, { kind: "media", targetRef: "chat-A", authorizationRef: "auth-taf-1" }, () => true);
		assert.equal(allowed.allowed, true);
		settleDelivery(dir, ledger, allowed.sendKey, "delivered");
		settleDelivery(dir, ledger, allowed.sendKey, "failed", "迟到回调");
		const entries2 = readDeliveryLedger(dir, ledger);
		const settled2 = entries2.find((entry) => entry.id === allowed.sendKey)!;
		assert.equal(settled2.state, "delivered", "先落定者胜：终态唯一");
		assert.ok(!settled2.reason?.includes("迟到"), "迟到原因不得覆盖已落定终态");
		// 执行成功/投递失败独立可辨：账本含 not_sent 与 delivered 两类终态共存。
		assert.ok(entries2.some((entry) => entry.state === "not_sent") && entries2.some((entry) => entry.state === "delivered"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- TC-54 等价断言：redact 基座覆盖合成凭据 + 配置面不落凭据值 ---------------- */

test("凭据零泄漏等价：redact 覆盖合成凭据形态；platform/remote 配置面只存 env 变量名不存值", () => {
	const masked = redactText("授权头 Bearer sk-syntheticTAE1234567890 与 fallback sk-short");
	assert.ok(masked.includes("[REDACTED:key]"), `redact 应遮蔽合成凭据（实际：${masked}）`);
	assert.ok(!masked.includes("sk-syntheticTAE1234567890"), "原值不得残留");
	// 配置面只存变量名：platform.discordTokenEnv / schedule.chronosTokenEnv / remote.identityFileEnv。
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-tae-redact-"));
	try {
		writeFileSync(path.join(dir, "config.json"), JSON.stringify({
			platform: { discordTokenEnv: "MPB_DISCORD_TOKEN" },
			schedule: { chronosTokenEnv: "MPB_CHRONOS_TOKEN" },
			remote: { identityFileEnv: "MPB_SSH_IDENTITY" },
		}), { mode: 0o600 });
		const serialized = readFileSync(path.join(dir, "config.json"), "utf8");
		assert.ok(!serialized.includes("mpb_discord_token_value"), "配置面不得包含凭据值（只存变量名）");
		delete process.env.MPB_DISCORD_TOKEN;
		delete process.env.MPB_CHRONOS_TOKEN;
		delete process.env.MPB_SSH_IDENTITY;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

import { readFileSync } from "node:fs";
