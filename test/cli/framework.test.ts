import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { AppConfig } from "../../src/config/config.ts";
import {
	confirmDestructive,
	EXIT,
	matchCommand,
	parseGlobalFlags,
	renderHelp,
	type CliCommand,
	type CliContext,
	type CliFlags,
} from "../../src/cli/framework.ts";

const ok = async () => EXIT.ok;

/** 最小命令表：setup（嵌套 job，带 alias）/ memory（usage 自带命令名）/ run（叶子）。 */
const table: CliCommand[] = [
	{
		name: "setup",
		summary: "配置向导",
		run: ok,
		subcommands: [
			{
				name: "job",
				aliases: ["j"],
				summary: "定时任务",
				run: ok,
				subcommands: [
					{ name: "add", summary: "添加任务", run: ok },
					{ name: "list", summary: "列出任务", run: ok },
				],
			},
		],
	},
	{ name: "memory", summary: "记忆管理", usage: "memory <status | list | search>", run: ok },
	{ name: "run", summary: "运行", run: ok },
];

function baseFlags(overrides: Partial<CliFlags> = {}): CliFlags {
	return { help: false, version: false, json: false, quiet: false, yes: false, unknown: [], ...overrides };
}

/** 收集流输出的探针（内存断言用，不落真实 stdout/stderr）。 */
function collect(stream: PassThrough): { text: () => string } {
	const chunks: Buffer[] = [];
	stream.on("data", (c: Buffer) => chunks.push(c));
	return { text: () => Buffer.concat(chunks).toString("utf8") };
}

function makeCtx(opts: { flags?: Partial<CliFlags>; isTTY?: boolean; stdin?: PassThrough }): {
	ctx: CliContext;
	out: () => string;
	err: () => string;
} {
	const stdin = opts.stdin ?? new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const ctx: CliContext = {
		io: { stdin, stdout, stderr, isTTY: opts.isTTY ?? false },
		args: [],
		flags: baseFlags(opts.flags),
		config: {} as AppConfig,
		path: [],
	};
	return { ctx, out: collect(stdout).text, err: collect(stderr).text };
}

test("EXIT 退出码契约：0 成功 / 1 错误 / 2 用法 / 3 未运行", () => {
	assert.deepEqual({ ...EXIT }, { ok: 0, error: 1, usage: 2, notRunning: 3 });
});

test("parseGlobalFlags：长短双形态布尔 flag 全部识别", () => {
	const { flags, rest } = parseGlobalFlags(["-h", "--version", "--json", "-q", "--yes", "cmd"]);
	assert.equal(flags.help, true);
	assert.equal(flags.version, true);
	assert.equal(flags.json, true);
	assert.equal(flags.quiet, true);
	assert.equal(flags.yes, true);
	assert.deepEqual(flags.unknown, []);
	assert.deepEqual(rest, ["cmd"]);
});

test("parseGlobalFlags：--state-dir 空格与等号两种形态；末尾缺值回落空串", () => {
	assert.equal(parseGlobalFlags(["--state-dir", "/tmp/a", "status"]).flags.stateDir, "/tmp/a");
	assert.equal(parseGlobalFlags(["--state-dir=/tmp/b", "status"]).flags.stateDir, "/tmp/b");
	assert.equal(parseGlobalFlags(["--state-dir"]).flags.stateDir, "");
});

test("parseGlobalFlags：首个位置参数之后停止解析，flag 原样落 rest", () => {
	const { flags, rest } = parseGlobalFlags(["chat", "--state-dir", "/tmp/c", "--json"]);
	assert.equal(flags.stateDir, undefined);
	assert.equal(flags.json, false);
	assert.deepEqual(rest, ["chat", "--state-dir", "/tmp/c", "--json"]);
});

test("parseGlobalFlags：未知 - 开头项归 unknown；裸 - 是位置参数", () => {
	const a = parseGlobalFlags(["--bogus", "-x", "status"]);
	assert.deepEqual(a.flags.unknown, ["--bogus", "-x"]);
	assert.deepEqual(a.rest, ["status"]);
	const b = parseGlobalFlags(["-", "cmd"]);
	assert.deepEqual(b.flags.unknown, []);
	assert.deepEqual(b.rest, ["-", "cmd"]);
});

test("matchCommand：name/alias 大小写不敏感，trail 记录规范名", () => {
	const hit = matchCommand(table, ["SETUP", "J"]);
	assert.ok(hit);
	assert.equal(hit.command.name, "job");
	assert.deepEqual(hit.trail, ["setup", "job"]);
	assert.deepEqual(hit.rest, []);
});

test("matchCommand：嵌套子命令逐级匹配；叶子命令剩余 token 全进 rest", () => {
	const hit = matchCommand(table, ["setup", "job", "add", "--every", "1h"]);
	assert.ok(hit);
	assert.equal(hit.command.name, "add");
	assert.deepEqual(hit.trail, ["setup", "job", "add"]);
	assert.deepEqual(hit.rest, ["--every", "1h"]);
	const leaf = matchCommand(table, ["run", "--all", "extra"]);
	assert.ok(leaf);
	assert.equal(leaf.command.name, "run");
	assert.deepEqual(leaf.rest, ["--all", "extra"]);
});

test("matchCommand：空路径/未命中返回 null；父级下 token 未命中回落父级", () => {
	assert.equal(matchCommand(table, []), null);
	assert.equal(matchCommand(table, ["nosuch"]), null);
	const partial = matchCommand(table, ["setup", "nosuch", "x"]);
	assert.ok(partial);
	assert.equal(partial.command.name, "setup");
	assert.deepEqual(partial.trail, ["setup"]);
	assert.deepEqual(partial.rest, ["nosuch", "x"]);
});

test("renderHelp(null)：全局帮助含 --state-dir 与 --yes 行", () => {
	const help = renderHelp(null);
	assert.match(help, /MiniPiBot CLI/);
	assert.match(help, /--state-dir <path>/);
	assert.match(help, /--yes/);
});

test("renderHelp：无 usage 模板时自动生成（含 trail 与 <子命令> 占位）", () => {
	const leaf = renderHelp({ name: "add", summary: "添加", run: ok }, ["setup", "job"]);
	assert.match(leaf, /用法: minipibot setup job add \[选项\]/);
	const parent = renderHelp(table[0]!, []);
	assert.match(parent, /用法: minipibot setup <子命令> \[选项\]/);
});

test("renderHelp usageLine 回归：模板不带命令名自动加 name 前缀，自带名字不重复", () => {
	// 模板不自带命令名：{name:"job", usage:"[list | add ...]"} → 渲染为 `minipibot job [list | ...]`
	const job = renderHelp({ name: "job", usage: "[list | add <name>]", summary: "定时任务", run: ok }, []);
	assert.equal(job.split("\n")[0], "用法: minipibot job [list | add <name>]");
	// 模板已自带命令名：不重复渲染
	const memory = renderHelp({ name: "memory", usage: "memory <status | list>", summary: "记忆", run: ok }, []);
	assert.equal(memory.split("\n")[0], "用法: minipibot memory <status | list>");
	assert.ok(!memory.split("\n")[0]!.includes("memory memory"));
});

test("renderHelp：子命令列表含 alias 拼接；选项区合并命令级与全局选项", () => {
	const cmd: CliCommand = {
		name: "job",
		summary: "定时任务",
		description: "管理本机定时任务。",
		usage: "[list | add <name> | remove <name>]",
		options: [{ name: "--every <间隔>", description: "运行间隔" }],
		run: ok,
		subcommands: [
			{ name: "add", aliases: ["new"], summary: "添加任务", run: ok },
			{ name: "list", summary: "列出任务", run: ok },
		],
	};
	const help = renderHelp(cmd, ["setup"]);
	assert.match(help, /用法: minipibot setup job \[list \| add <name> \| remove <name>\]/);
	assert.ok(help.includes("子命令:"));
	assert.match(help, /add\|new\s{2,}添加任务/);
	assert.match(help, /--every <间隔>\s{2,}运行间隔/);
	assert.match(help, /--json\s{2,}机器可读 JSON 输出/);
	assert.ok(help.includes("管理本机定时任务。"));
	assert.match(help, /通用: -h, --help/);
});

test("confirmDestructive：--yes 短路放行且不产生任何输出", async () => {
	const { ctx, out, err } = makeCtx({ flags: { yes: true }, isTTY: true });
	assert.equal(await confirmDestructive(ctx, "清空所有会话"), true);
	assert.equal(out(), "");
	assert.equal(err(), "");
});

test("confirmDestructive：非 TTY 且无 --yes → 拒绝，stderr 含 refusal 与操作名", async () => {
	const { ctx, out, err } = makeCtx({ isTTY: false });
	assert.equal(await confirmDestructive(ctx, "清空所有会话"), false);
	assert.match(err(), /refusal/);
	assert.ok(err().includes("清空所有会话"));
	assert.equal(out(), "");
});

test("confirmDestructive：TTY 输入 y/yes（大小写不敏感）→ 放行并带确认提示", async () => {
	for (const answer of ["y\n", "yes\n", "YES\n"]) {
		const stdin = new PassThrough();
		const { ctx, out } = makeCtx({ isTTY: true, stdin });
		const pending = confirmDestructive(ctx, "删除会话");
		stdin.end(answer);
		assert.equal(await pending, true, `answer=${JSON.stringify(answer)}`);
		assert.ok(out().includes("删除会话"));
	}
});

test("confirmDestructive：TTY 输入其他任意值 → 默认拒绝", async () => {
	for (const answer of ["n\n", "\n", "no\n"]) {
		const stdin = new PassThrough();
		const { ctx } = makeCtx({ isTTY: true, stdin });
		const pending = confirmDestructive(ctx, "删除会话");
		stdin.end(answer);
		assert.equal(await pending, false, `answer=${JSON.stringify(answer)}`);
	}
});
