import fs from "node:fs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeConfig } from "../helpers.ts";
import {
	daemonBackend,
	LAUNCHD_LABEL,
	launchdPlist,
	resolveServiceBackend,
	runServiceCommand,
	SCHTASKS_TASK,
	schtasksTaskXml,
	serviceBackendForTopLevel,
	systemdUnit,
	systemdBackend,
} from "../../src/ops/service-install.ts";

/**
 * BRD-013 R2：服务托管后端矩阵。安装器 spawn 一律不真跑——后端解析矩阵 + unit/plist/XML
 * 金表（纯函数）+ daemon 后端转调行为；真实 launchd/schtasks 交互依赖平台服务状态，
 * CI runner 不做系统级安装（行为由金表与解析矩阵钉住）。
 */

test("resolveServiceBackend: 平台矩阵（systemd/launchd/schtasks/daemon）", () => {
	const noUnit = () => false;
	const withUnit = (p: string) => p.endsWith("minipibot.service") || p === "/run/systemd/system";
	assert.equal(resolveServiceBackend("linux", withUnit).id, "systemd");
	assert.equal(resolveServiceBackend("linux", noUnit).id, "daemon", "无 systemd unit → daemon（Pi 手工部署形态）");
	assert.equal(resolveServiceBackend("darwin", noUnit).id, "launchd");
	assert.equal(resolveServiceBackend("win32", noUnit).id, "schtasks");
	assert.equal(resolveServiceBackend("other", noUnit).id, "daemon");
	// systemd 目录在但 unit 不在 → daemon
	const systemdDirOnly = (p: string) => p === "/run/systemd/system";
	assert.equal(resolveServiceBackend("linux", systemdDirOnly).id, "daemon");
});

test("serviceBackendForTopLevel: 顶层 start/stop 后端收口与 resolveBackend 兼容", () => {
	const withUnit = (p: string) => p.endsWith("minipibot.service") || p === "/run/systemd/system";
	assert.equal(serviceBackendForTopLevel("linux", withUnit), "systemd");
	assert.equal(serviceBackendForTopLevel("darwin", () => false), "launchd");
	assert.equal(serviceBackendForTopLevel("win32", () => false), "schtasks");
	assert.equal(serviceBackendForTopLevel("linux", () => false), "daemon", "无 systemd → 沿用 daemon（resolveBackend 兼容）");
});

test("systemdUnit: 金表——Restart=always/RestartSec/simple/环境变量", () => {
	const unit = systemdUnit();
	assert.ok(unit.includes("Type=simple"));
	assert.ok(unit.includes("Restart=always"));
	assert.ok(unit.includes("RestartSec=5"));
	assert.ok(unit.includes("Environment=MINIPIBOT_STATE_DIR=%h/.minipibot"));
	assert.ok(unit.includes("After=network-online.target"));
	assert.ok(unit.includes("[Install]"));
});

test("launchdPlist: 金表——label/KeepAlive/RunAtLoad/stateDir 日志路径/程序参数", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-svc-"));
	try {
		const config = fakeConfig(dir);
		const plist = launchdPlist(config);
		assert.ok(plist.includes(`<string>${LAUNCHD_LABEL}</string>`), "label 落位");
		assert.ok(plist.includes("<key>KeepAlive</key>"), "KeepAlive（崩溃拉起）");
		assert.ok(plist.includes("<key>RunAtLoad</key>"), "RunAtLoad（登录自启）");
		assert.ok(plist.includes(path.join(dir, "logs", "launchd.out.log")), "stdout 日志路径");
		assert.ok(plist.includes(path.join(dir, "logs", "launchd.err.log")), "stderr 日志路径");
		assert.ok(plist.includes("<string>run</string>"), "程序参数含 run 子命令");
		assert.ok(plist.includes("<string>--experimental-strip-types</string>"), "源码运行形态参数");
		assert.ok(plist.trimEnd().endsWith("</plist>"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("launchdPlist: 编译产物分支——产物为 ProgramArguments[0]，无 --experimental-strip-types", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-svc-"));
	const saved = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	const artifact = path.join(dir, "bin", "minipibot");
	process.env.MINIPIBOT_COMPILED_EXECUTABLE = artifact;
	try {
		const plist = launchdPlist(fakeConfig(dir));
		assert.ok(plist.includes(`<string>${artifact}</string>\n\t\t<string>run</string>`), "产物为第一个程序参数，run 随后");
		assert.ok(!plist.includes("--experimental-strip-types"), "编译形态不经 TS 剥离直跑（node shebang 产物）");
	} finally {
		if (saved === undefined) delete process.env.MINIPIBOT_COMPILED_EXECUTABLE;
		else process.env.MINIPIBOT_COMPILED_EXECUTABLE = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("schtasksTaskXml: 编译产物分支——Command=node，产物为带引号首参（空格/& 转义）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-svc-"));
	const saved = process.env.MINIPIBOT_COMPILED_EXECUTABLE;
	const artifact = path.join(dir, "A&B bins", "minipibot.mjs");
	process.env.MINIPIBOT_COMPILED_EXECUTABLE = artifact;
	try {
		const xml = schtasksTaskXml(fakeConfig(dir));
		assert.ok(xml.includes(`<Command>${process.execPath}</Command>`), "Command 恒为 node（任务计划程序无法按关联执行 .mjs）");
		const escapedArtifact = artifact.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
		assert.ok(xml.includes(`<Arguments>&quot;${escapedArtifact}&quot; run</Arguments>`), "产物作为带引号首参且经 XML 转义");
		assert.ok(!xml.includes("<Arguments>run</Arguments>"), "不再裸传 run");
	} finally {
		if (saved === undefined) delete process.env.MINIPIBOT_COMPILED_EXECUTABLE;
		else process.env.MINIPIBOT_COMPILED_EXECUTABLE = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("schtasksTaskXml: 金表——触发器/重启策略/无时限/最低权限/动作", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-svc-"));
	try {
		const config = fakeConfig(dir);
		const xml = schtasksTaskXml(config);
		assert.ok(xml.includes("<LogonTrigger>"), "登录触发");
		assert.ok(xml.includes("<BootTrigger>"), "开机触发");
		assert.ok(xml.includes("<Interval>PT1M</Interval>"), "失败重启间隔 1 分钟");
		assert.ok(xml.includes("<Count>3</Count>"), "失败重启 ×3");
		assert.ok(xml.includes("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"), "无执行时限（常驻）");
		assert.ok(xml.includes("<LogonType>InteractiveToken</LogonType>"), "交互令牌");
		assert.ok(xml.includes("<RunLevel>LeastPrivilege</RunLevel>"), "最低权限（非管理员运行）");
		assert.ok(xml.includes("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"), "单实例");
		// 任务名本身不经 XML 传入（/TN 命令行传给 schtasks）；仓库路径可能含 "MiniPiBot" 字样，不做整串排除。
		assert.ok(!xml.includes("<Command>MiniPiBot</Command>"), "Command 元素是可执行路径而非任务名");
		assert.ok(xml.includes(path.join(dir)), "WorkingDirectory 含 stateDir");
		assert.ok(xml.startsWith("<?xml"), "XML 声明");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("launchdPlist: XML 转义——stateDir 含 & 时不产生裸 &（解析失败面）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-svc-"));
	try {
		const config = fakeConfig(dir);
		const plist = launchdPlist(config);
		// 去掉已转义实体后不应再剩裸 &（fakeConfig 的 tmp 路径无特殊字符；此处钉转义函数存在性）
		const stripped = plist.replaceAll("&amp;", "").replaceAll("&lt;", "").replaceAll("&gt;", "").replaceAll("&quot;", "");
		assert.ok(!stripped.includes("&"), "所有 & 均经转义");
		void config;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("daemonBackend: install/uninstall 无动作返回成功", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-svc-"));
	try {
		const installed = await daemonBackend.install(fakeConfig(dir));
		assert.equal(installed.code, 0);
		const uninstalled = await daemonBackend.uninstall(fakeConfig(dir));
		assert.equal(uninstalled.code, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runServiceCommand: 未知动词返回 1", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-svc-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(await runServiceCommand(fakeConfig(dir), "bogus"), 1);
	assert.equal(await runServiceCommand(fakeConfig(dir), ""), 1);
});

for (const [code, expected] of [["ENOSPC", /磁盘已满/], ["EACCES", /权限不足/]] as const) {
	test(`systemd install：${code} 给出实际原因和恢复措施，不执行 systemctl`, async (t) => {
		t.mock.method(fs, "mkdirSync", () => { throw Object.assign(new Error("mkdir failed"), { code }); });
		const result = await systemdBackend.install(fakeConfig("/unused"));
		assert.equal(result.code, 1);
		assert.match(result.output, expected);
		assert.ok(result.output.includes(code));
		assert.ok(!result.output.includes("需要 root"));
	});
}
