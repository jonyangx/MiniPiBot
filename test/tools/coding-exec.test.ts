import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { engineSpawnSpec, runCodingCommand } from "../../tools/coding-exec.ts";

function tmp(): string {
	return mkdtempSync(path.join(tmpdir(), "mpb-codingexec-"));
}

/** 收集 onData 输出（拒绝/审批卡文本即此通道）。 */
function collect(): { chunks: string[]; onData: (b: Buffer) => void } {
	const chunks: string[] = [];
	return { chunks, onData: (b) => { chunks.push(b.toString()); } };
}

type Review = (command: string) => Promise<{ verdict: "allow" | "deny" | "ask"; reason: string }>;
const reviewOf = (verdict: "allow" | "deny" | "ask", reason = ""): Review => async () => ({ verdict, reason });

test("runCodingCommand: 硬拒/敏感文本扫描先于一切（reviewer 不可放行硬拒）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let reviewed = 0;
	const review: Review = async () => { reviewed += 1; return { verdict: "allow", reason: "" }; };
	const hard = collect();
	const r1 = await runCodingCommand("mkfs.ext4 /dev/sda", { cwd: dir, timeoutMs: 3000, hardDeny: ["mkfs*"], review, onData: hard.onData });
	assert.equal(r1.exitCode, 1);
	assert.match(hard.chunks.join(""), /FORBIDDEN/);
	const sensitive = collect();
	const r2 = await runCodingCommand("cat .env", { cwd: dir, timeoutMs: 3000, sensitivePatterns: [".env"], review, onData: sensitive.onData });
	assert.equal(r2.exitCode, 1);
	assert.match(sensitive.chunks.join(""), /DENIED/);
	assert.equal(reviewed, 0, "三层硬墙先于审查");
});

test("runCodingCommand: reviewer allow 放行执行（bash -c 直跑、流式 onData）；deny 带理由拒", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const allowOut = collect();
	const ok = await runCodingCommand("echo coding-gate-ok", {
		cwd: dir, timeoutMs: 3000, onData: allowOut.onData, review: reviewOf("allow"),
	});
	assert.equal(ok.exitCode, 0);
	assert.match(allowOut.chunks.join(""), /coding-gate-ok/, "命令输出经 onData 流式返回");
	const denyOut = collect();
	const denied = await runCodingCommand("rm -rf data", {
		cwd: dir, timeoutMs: 3000, onData: denyOut.onData, review: reviewOf("deny", "删除类命令需人工确认"),
	});
	assert.equal(denied.exitCode, 1);
	assert.match(denyOut.chunks.join(""), /DENY: 自动审查拒绝/);
	assert.match(denyOut.chunks.join(""), /删除类命令需人工确认/);
});

test("runCodingCommand: reviewer ask → 审批卡（本轮不执行）；null（已放行）→ 执行；无审批通道 → fail-closed 拒", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 1) ask + 审批钩子出卡文本，命令未执行
	const card = collect();
	const r1 = await runCodingCommand("npm install left-pad", {
		cwd: dir, timeoutMs: 3000, onData: card.onData, review: reviewOf("ask"),
		requestApproval: async () => "审批卡: 等待批准 npm install left-pad",
	});
	assert.equal(r1.exitCode, 1);
	assert.match(card.chunks.join(""), /审批卡: 等待批准/);
	// 2) ask + 审批钩子返回 null（session/always 已放行）→ 执行
	const released = collect();
	const r2 = await runCodingCommand("echo approved-path", {
		cwd: dir, timeoutMs: 3000, onData: released.onData, review: reviewOf("ask"),
		requestApproval: async () => null,
	});
	assert.equal(r2.exitCode, 0);
	assert.match(released.chunks.join(""), /approved-path/);
	// 3) ask 但无审批通道（终端 operator / 审批模式关闭）→ fail-closed 拒
	const noChannel = collect();
	const r3 = await runCodingCommand("rm -rf build", {
		cwd: dir, timeoutMs: 3000, onData: noChannel.onData, review: reviewOf("ask"),
	});
	assert.equal(r3.exitCode, 1);
	assert.match(noChannel.chunks.join(""), /无审批通道/);
});

test("runCodingCommand: 无 reviewer（execReviewer 关闭）时审批链独立生效；shell 语法合法（管道可执行）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 管道命令：编码场景合法（不适用白名单 bash 的元字符拒绝）
	const out = collect();
	const r = await runCodingCommand("printf 'a\\nb\\nc' | sort | head -1", {
		cwd: dir, timeoutMs: 3000, onData: out.onData,
		requestApproval: async () => null,
	});
	assert.equal(r.exitCode, 0);
	assert.match(out.chunks.join(""), /a/);
	// 无 reviewer + 审批出卡
	const card = collect();
	const r2 = await runCodingCommand("npm run build", {
		cwd: dir, timeoutMs: 3000, onData: card.onData,
		requestApproval: async () => "审批卡: 等待批准 npm run build",
	});
	assert.equal(r2.exitCode, 1);
	assert.match(card.chunks.join(""), /审批卡/);
});

test("runCodingCommand: 超时 SIGKILL 必杀（进程组）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await assert.rejects(runCodingCommand("sleep 20 & wait", { cwd: dir, timeoutMs: 150 }), /超时/);
});

/* ---------------- BRD-013 R5.5：引擎 spawn 规格（win32 .cmd 包装） ---------------- */

test("R5.5: engineSpawnSpec——POSIX 原样直跑；win32 .cmd 经 cmd.exe 引号行 + verbatim", () => {
	// POSIX：程序与 argv 原样（现行为不变）
	const posix = engineSpawnSpec("/usr/local/bin/claude", ["-p", "hi"], { platform: "darwin" });
	assert.deepEqual(posix, { program: "/usr/local/bin/claude", args: ["-p", "hi"], windowsVerbatimArguments: false });
	// win32 .cmd → cmd.exe /d /s /c + windowsVerbatimArguments（Node 禁止无 shell 直启 .cmd）
	const cmd = engineSpawnSpec("C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd", ["-p", "hi there"], { platform: "win32" });
	assert.equal(cmd.program, "C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd");
	assert.equal(cmd.windowsVerbatimArguments, true);
	assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
	// 单条已引号命令行（windowsVerbatimArguments 直传，Node 不再二次转义）
	assert.match(cmd.args[3] ?? "", /^".*claude\.cmd.*"$/);
	assert.ok((cmd.args[3] ?? "").includes('"hi there"'));
	// win32 .exe → 解析后原样 argv 直跑（无 cmd.exe 包装）
	const exe = engineSpawnSpec("C:\\tools\\agy.exe", ["--print"], { platform: "win32" });
	assert.deepEqual(exe, { program: "C:\\tools\\agy.exe", args: ["--print"], windowsVerbatimArguments: false });
});
