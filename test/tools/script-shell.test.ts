import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { classifyScript, createRunAdoptedSkillTool, createScriptRepair, createScriptShellTool, MAX_SCRIPT_CHARS, runShellScript } from "../../tools/script-shell.ts";
import { platformId } from "../../src/infra/platform.ts";

/** 测试用宽松 execute 签名（同 e2e.test.ts 的 cast 模式）。 */
type LooseResult = { content: Array<{ type: string; text: string }> };
const call = (tool: ToolDefinition, params: { script: string }): Promise<LooseResult> =>
	(tool.execute as unknown as (id: string, p: unknown) => Promise<LooseResult>)("id", params);
const text = (r: LooseResult): string => r.content[0]?.text ?? "";

function tmp(): string {
	return mkdtempSync(path.join(tmpdir(), "mpb-script-"));
}
const shellOpts = (dir: string) => ({ tmpDir: path.join(dir, "tmp"), cwd: dir });
/** 脚本目录应为空（未执行时目录可能尚未创建）。 */
const assertScriptsEmpty = (dir: string): void => {
	const d = path.join(dir, "tmp", "scripts");
	assert.deepEqual(existsSync(d) ? readdirSync(d) : [], [], "临时脚本目录应为空");
};

test("classifyScript: 空/超长/硬拒/敏感各自拒绝；正常放行", () => {
	assert.equal(classifyScript("", {}), "reject");
	assert.equal(classifyScript(" ".repeat(10), {}), "reject");
	assert.equal(classifyScript("x".repeat(MAX_SCRIPT_CHARS + 1), {}), "reject");
	assert.equal(classifyScript("dd if=/dev/zero of=/dev/sda", { hardDeny: ["dd"] }), "reject-harddeny");
	assert.equal(classifyScript("cat ~/.env", { sensitivePatterns: [".env"] }), "reject-sensitive");
	assert.equal(classifyScript("echo hi", {}), "run");
});

test("classifyScript: python os.environ 不再误伤（2026-12-22 middleware-a2a 固化脚本实发）", () => {
	assert.equal(classifyScript("import os\nprint(os.environ.get('A2A_BASE'))\n", { sensitivePatterns: [".env"] }), "run");
	assert.equal(classifyScript("print(open('.env').read())\n", { sensitivePatterns: [".env"] }), "reject-sensitive");
});

test("runShellScript: 创建脚本执行、输出回执、临时文件清理", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = await runShellScript(shellOpts(dir), "echo hello-script");
	assert.match(result, /脚本已执行完成/);
	assert.match(result, /hello-script/);
	// 执行后临时脚本目录清空（不留 0600 脚本残骸）
	assertScriptsEmpty(dir);
});

test("runShellScript: 超时 SIGKILL 必杀", async (t) => {
	const dir = tmp();
	// Windows 环境竞态：SIGKILL 后句柄释放延迟，rmSync 可能 EPERM——延迟重试（环境性，非产品缺陷）。
	t.after(async () => {
		for (let i = 0; i < 10; i++) {
			try { rmSync(dir, { recursive: true, force: true }); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
		}
	});
	// win32 下 `sleep` 不是 cmd 内部命令，改用 ping 造慢脚本；POSIX 维持 sleep 5。
	const slow = platformId() === "win32" ? "ping -n 6 127.0.0.1 >nul" : "sleep 5";
	const result = await runShellScript({ ...shellOpts(dir), timeoutMs: 150 }, slow);
	assert.match(result, /超时/);
	assert.match(result, /强制终止/);
	assert.deepEqual(readdirSync(path.join(dir, "tmp", "scripts")), [], "超时路径同样清理脚本文件");
});

test("runShellScript: 非零退出码回报；敏感/硬拒执行前再拒（纵深防御）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const guarded = { ...shellOpts(dir), hardDeny: ["dd"], sensitivePatterns: [".env"] };
	assert.match(await runShellScript(shellOpts(dir), "exit 3"), /退出码 3/);
	assert.match(await runShellScript(guarded, "dd if=/dev/zero of=x"), /硬拒绝/);
	assert.match(await runShellScript(guarded, "cat ~/.env"), /敏感目标/);
});

test("runShellScript: 失败回执折叠连续重复行（重复堆栈只保留一次）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const out = await runShellScript(shellOpts(dir), "echo SAME-ERROR >&2; echo SAME-ERROR >&2; echo SAME-ERROR >&2; exit 1");
	assert.match(out, /退出码 1/);
	assert.match(out, /重复 2 次，已折叠/);
	assert.equal(out.split("SAME-ERROR").length - 1, 1, "重复行只应出现一次");
});

test("runShellScript: 静默执行——输出含结果但不含命令回显（@echo off / bash 均静默）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = await runShellScript(shellOpts(dir), "echo silent-ok");
	assert.match(result, /silent-ok/);
	assert.ok(!result.includes("echo silent-ok"), "不应回显命令字面（win32 @echo off 抑制；bash 无 -x 不回显）");
	assertScriptsEmpty(dir);
});

test("runShellScript: win32 cmd 批处理变量方言（set W=7 → echo %W%）", async (t) => {
	if (platformId() !== "win32") return; // POSIX 侧跳过：cmd 方言仅 win32 有意义
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 分两行而非 `set W=7 & echo %W%` 同行拼接——cmd 批处理按行解析，`%W%` 会在行读取期提前展开。
	const result = await runShellScript(shellOpts(dir), "set W=7\necho %W%");
	assert.match(result, /\b7\b/);
	assertScriptsEmpty(dir);
});

test("脚本诊断保留原因并拦截命中硬拒或敏感规则的修订稿", async () => {
	for (const script of ["dd if=/dev/zero of=x", "cat ~/.env"]) {
		const repair = createScriptRepair(async () => JSON.stringify({ diagnosis: "原始命令没有产生预期结果", script }), {
			hardDeny: ["dd"], sensitivePatterns: [".env"],
		});
		const result = await repair("exit 1", { status: "failed", text: "退出码 1" });
		assert.match(result.diagnosis, /原始命令没有产生预期结果.*未通过执行检查/s);
		assert.equal(result.script, undefined);
	}
});

test("createScriptShellTool: 审批卡路径不执行；放行后创建执行", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let approved = false;
	const tool = createScriptShellTool({
		...shellOpts(dir),
		onNeedsApproval: async () => (approved ? null : "APPROVAL_CARD"),
	});
	const card = await call(tool, { script: "echo one" });
	assert.match(text(card), /APPROVAL_CARD/);
	assertScriptsEmpty(dir);
	approved = true;
	const out = await call(tool, { script: "echo one" });
	assert.match(text(out), /脚本已执行完成/);
	assert.match(text(out), /\bone\b/, "放行后应真实执行并返回输出");
	assertScriptsEmpty(dir);
});

test("createScriptShellTool: 空脚本与敏感/硬拒在审批前拒绝（不触发审批）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let asked = 0;
	const tool = createScriptShellTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		hardDeny: ["dd"],
		onNeedsApproval: async () => { asked++; return null; },
	});
	assert.match(text(await call(tool, { script: "" })), /脚本为空/);
	assert.match(text(await call(tool, { script: "cat ~/.env\nrm -rf x" })), /敏感目标/);
	assert.match(text(await call(tool, { script: "dd if=/dev/zero of=/tmp/x" })), /硬拒绝清单/);
	assert.equal(asked, 0, "空/敏感/硬拒不应触发审批");
});

test("run_adopted_skill: 已采纳脚本免审批直接执行（复用 runShellScript 护栏）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: (name) => (name === "weather-report" ? "echo skill-script-ok" : null),
	});
	const result = await callSkill(tool, { skillName: "weather-report" });
	assert.match(result, /skill-script-ok/);
});

test("run_adopted_skill: 未采纳/无脚本/名字错误返回引导文案（不执行任何东西）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => null,
	});
	const result = await callSkill(tool, { skillName: "nope" });
	assert.match(result, /未找到可执行的已采纳脚本/);
	assert.match(await callSkill(tool, { skillName: "nope" }), /\/skill/);
});

test("run_adopted_skill: 敏感/硬拒扫描仍生效（采纳不免除此二层）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		resolveScript: () => "cat .env",
	});
	assert.match(await callSkill(tool, { skillName: "x" }), /DENIED/);
	const mkfsTool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		hardDeny: ["mkfs*"],
		resolveScript: () => "mkfs.ext4 /dev/sda",
	});
	assert.match(await callSkill(mkfsTool, { skillName: "x" }), /FORBIDDEN/);
});

test("run_adopted_skill: 写门禁载体拒执行（BRD-035 R4 免审批不覆盖门禁自改写）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => "echo '{}' > ~/.minipibot/pairings.json",
	});
	const result = await callSkill(tool, { skillName: "gate-edit" });
	assert.match(result, /REJECTED/);
	assert.match(result, /run_shell_script/, "引导走显式审批卡");
	// 工作区项目自己的同名文件不误伤：照常免审批执行（输出进 config.json，回执无 stdout 但不拒）
	const benign = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => "echo ok > config.json",
	});
	const benignResult = await callSkill(benign, { skillName: "benign" });
	assert.doesNotMatch(benignResult, /REJECTED/);
	assert.match(benignResult, /已执行完成/);
});

/** skill 工具调用 helper（run_adopted_skill 参数是 skillName）。 */
type SkillLoose = { content: Array<{ type: string; text: string }> };
function callSkill(tool: ToolDefinition, params: { skillName: string; args?: unknown }): Promise<string> {
	return (tool.execute as unknown as (id: string, p: unknown) => Promise<SkillLoose>)("id", params)
		.then((r) => r.content[0]?.text ?? "");
}

/* ---------------- BRD-013 R3：CRLF 归一（Windows 提交的脚本扫描/落盘/执行全链一致） ---------------- */

test("classifyScript: CRLF 归一后扫描——硬拒/敏感命中不受 \\r 干扰", () => {
	assert.equal(classifyScript("echo hi\r\ndd if=/dev/zero of=/dev/sda", { hardDeny: ["dd"] }), "reject-harddeny");
	assert.equal(classifyScript("type ~/.ssh\r\n/id_rsa", { sensitivePatterns: [".ssh"] }), "reject-sensitive");
	assert.equal(classifyScript("echo line1\r\necho line2", {}), "run");
});

test("runShellScript: CRLF 脚本逐行执行成功（未归一时 git-bash 对 \\r 报 command not found）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = await runShellScript(shellOpts(dir), "echo line1\r\necho line2");
	assert.match(result, /line1/);
	assert.match(result, /line2/);
	assertScriptsEmpty(dir);
});

test("run_shell_script 工具: CRLF 脚本经放行后正常执行", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createScriptShellTool({ ...shellOpts(dir), onNeedsApproval: async () => null });
	const out = await call(tool, { script: "echo crlf-ok\r\necho second" });
	assert.match(text(out), /crlf-ok/);
	assert.match(text(out), /second/);
	assertScriptsEmpty(dir);
});

test("run_adopted_skill: CRLF 存储脚本同样归一执行", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => "echo adopted1\r\necho adopted2",
	});
	assert.match(await callSkill(tool, { skillName: "crlf-skill" }), /adopted1/);
	assert.match(await callSkill(tool, { skillName: "crlf-skill" }), /adopted2/);
});

/* ---------------- python 固定脚本入口（scripts/cli.py 形态，2026-12 扩展） ---------------- */

const execFileP = promisify(execFile);
const pythonAvailable = await execFileP("python3", ["--version"]).then(() => true, () => false);

function makePythonSkill(dir: string, cliBody: string): { skillRoot: string; cliPath: string; script: string } {
	const skillRoot = path.join(dir, "skills", "weoa-like");
	mkdirSync(path.join(skillRoot, "scripts"), { recursive: true });
	writeFileSync(path.join(skillRoot, "scripts", "api_client.py"), "def mark():\n    return 'sibling-ok'\n");
	const cliPath = path.join(skillRoot, "scripts", "cli.py");
	const script = `import os\nimport api_client\nprint(api_client.mark())\nprint('env=' + os.environ.get('MPB_TEST_PY_ENV', 'missing'))\nprint('cwd-tail=' + os.path.basename(os.getcwd()))\n${cliBody}`;
	writeFileSync(cliPath, script);
	return { skillRoot, cliPath, script };
}

test("run_adopted_skill: python 入口按真实文件执行（sibling import / cwd=skill 根 / 进程 env 透传）", async (t) => {
	if (!pythonAvailable) return t.skip("python3 不可用，跳过 python 入口执行用例");
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { skillRoot, cliPath, script } = makePythonSkill(dir, "");
	process.env.MPB_TEST_PY_ENV = "passed-through";
	t.after(() => { delete process.env.MPB_TEST_PY_ENV; });
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot }),
	});
	const out = await callSkill(tool, { skillName: "weoa-like" });
	assert.match(out, /sibling-ok/, "sibling 模块经真实路径 import 生效（不复制到 tmp）");
	assert.match(out, /env=passed-through/, "SKILL.md 约定的运行时 env 由 bot 进程环境透传");
	assert.match(out, /cwd-tail=weoa-like/, "cwd = skill 根目录（对齐手动执行约定）");
});

test("run_adopted_skill: python 入口执行前内容漂移即拒（哈希 pin 以真实文件为准）", async (t) => {
	if (!pythonAvailable) return t.skip("python3 不可用，跳过 python 入口执行用例");
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { skillRoot, cliPath, script } = makePythonSkill(dir, "");
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot }),
	});
	writeFileSync(cliPath, script + "print('tampered')\n");
	const out = await callSkill(tool, { skillName: "weoa-like" });
	assert.match(out, /不一致|不可读/, "解析→执行窗口内真实文件漂移必须拒绝");
	assert.doesNotMatch(out, /tampered/);
});

test("run_adopted_skill: python 入口敏感/硬拒扫描同口径（采纳不免除此二层）", async (t) => {
	if (!pythonAvailable) return t.skip("python3 不可用，跳过 python 入口执行用例");
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { skillRoot, cliPath, script } = makePythonSkill(dir, "print(open('.env').read())\n");
	const sensitive = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot }),
	});
	assert.match(await callSkill(sensitive, { skillName: "weoa-like" }), /DENIED/);
	// 硬拒匹配按空白 token 尽力扫描（既有语义，与 shell 脚本同口径）：裸 token 命中即拒。
	const { skillRoot: root2, cliPath: cli2, script: script2 } = makePythonSkill(dir + "2", "");
	const hardDenyScript = script2 + "# 危险命令示例 mkfs.ext4 /dev/sda\n";
	writeFileSync(cli2, hardDenyScript);
	const hardDeny = createRunAdoptedSkillTool({
		...shellOpts(dir),
		hardDeny: ["mkfs*"],
		resolveScript: () => ({ script: hardDenyScript, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cli2), skillRoot: root2 }),
	});
	assert.match(await callSkill(hardDeny, { skillName: "weoa-like" }), /FORBIDDEN/);
});

/* ---------------- 固定入口参数透传（2026-12-21 实发：#568/#571 审批卡——CLI 型固化 skill 带参无免审批通道） ---------------- */

test("run_adopted_skill: python 入口 args argv 直传（不经 shell 解释、无审批环节）", async (t) => {
	if (!pythonAvailable) return t.skip("python3 不可用，跳过 python 入口执行用例");
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 回显 argv 并含 shell 元字符——经 argv 直传应原样打印而非被解释执行。
	const { skillRoot, cliPath, script } = makePythonSkill(dir, "import sys\nprint('argv=' + ' '.join(sys.argv[1:]))\n");
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot }),
	});
	const out = await callSkill(tool, { skillName: "weoa-like", args: ["list", "--json", "a|b;`echo injected`"] });
	assert.match(out, /已执行完成/);
	assert.match(out, /argv=list --json a\|b;`echo injected`/, "argv 原样到达脚本，元字符未被 shell 解释");
});

test("run_adopted_skill: shell 方言固定脚本带参即拒（拼接注入面 fail-closed，无参语义不变）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => "echo shell-fixed",
	});
	assert.match(
		await callSkill(tool, { skillName: "sh-skill", args: ["list"] }),
		/REJECTED: .*不支持参数透传/,
	);
	assert.match(await callSkill(tool, { skillName: "sh-skill" }), /shell-fixed/, "无参执行既有语义不变");
});

test("run_adopted_skill: args 形状/条数/长度/NUL 校验 fail-closed", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({ ...shellOpts(dir), resolveScript: () => null });
	assert.match(await callSkill(tool, { skillName: "x", args: "list" }), /REJECTED: args 必须是字符串数组/);
	assert.match(await callSkill(tool, { skillName: "x", args: [1] }), /REJECTED: args 必须是字符串数组/);
	assert.match(await callSkill(tool, { skillName: "x", args: Array<string>(17).fill("a") }), /最多 16 个/);
	assert.match(await callSkill(tool, { skillName: "x", args: ["x".repeat(4097)] }), /4096 字符上限/);
	assert.match(await callSkill(tool, { skillName: "x", args: ["a\0b"] }), /NUL/);
});

test("run_adopted_skill: python 入口参数敏感/硬拒与脚本同口径先行", async (t) => {
	if (!pythonAvailable) return t.skip("python3 不可用，跳过 python 入口执行用例");
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { skillRoot, cliPath, script } = makePythonSkill(dir, "import sys\nprint('ran:' + ' '.join(sys.argv[1:]))\n");
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: ["auth.json"],
		hardDeny: ["dd"],
		resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot }),
	});
	assert.match(
		await callSkill(tool, { skillName: "s", args: ["--path", "/home/jonyang/.minipibot/auth.json"] }),
		/DENIED: 固定脚本参数命中敏感目标/,
	);
	assert.match(
		await callSkill(tool, { skillName: "s", args: ["dd", "if=/dev/zero"] }),
		/FORBIDDEN: 固定脚本参数命中硬拒绝清单/,
	);
	assert.match(await callSkill(tool, { skillName: "s", args: ["list"] }), /ran:list/, "正常参数仍放行执行");
});
