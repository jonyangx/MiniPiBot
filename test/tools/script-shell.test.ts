import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { classifyScript, createRunAdoptedSkillTool, createScriptRepair, createScriptShellTool, executeShellScript, MAX_SCRIPT_CHARS, runShellScript, solidifiedWrapperHint } from "../../tools/script-shell.ts";
import { platformId } from "../../src/infra/platform.ts";

/** 测试用宽松 execute 签名（同 e2e.test.ts 的 cast 模式）。 */
type LooseResult = { content: Array<{ type: string; text: string }> };
const call = (tool: ToolDefinition, params: { script: string; goal?: string }): Promise<LooseResult> =>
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

/* ---------------- 拒绝判据披露与固化包装改道（2026-12-22 6ceab423 / #568 实发） ----------------
 * B2 事故（6ceab423）：固化脚本被拒只报「DENIED: 脚本命中敏感目标」，不说哪个 pattern、哪一行。
 * A2/H 事故（#568）：模型为已固化技能 weoa-todo 包装 export+python3 提交弹卡，本可经
 * run_adopted_skill(weoa-todo, args:["list"]) 免审批直达。 */

test("run_shell_script 拒绝文案披露 pattern 反引号与行号（多行脚本行号正确）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let asked = 0;
	const tool = createScriptShellTool({
		...shellOpts(dir),
		sensitivePatterns: [".env", "credential"],
		hardDeny: ["dd", "mkfs*"],
		onNeedsApproval: async () => { asked++; return null; },
	});
	const out = text(await call(tool, { script: "echo step1\ncat /srv/app/.env\necho done" }));
	assert.match(out, /DENIED: 脚本命中敏感目标（密钥\/凭据文件）：pattern `\.env` 第 2 行。拒绝执行。/);
	// 行号随命中行变化（多行脚本）
	const out2 = text(await call(tool, { script: "echo a\necho b\nprint(open('credential'))" }));
	assert.match(out2, /DENIED: 脚本命中敏感目标（密钥\/凭据文件）：pattern `credential` 第 3 行。拒绝执行。/);
	assert.equal(asked, 0, "敏感命中不出审批卡");
});

test("FORBIDDEN 拒绝文案披露命中词（全词与 glob 后缀）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createScriptShellTool({
		...shellOpts(dir),
		hardDeny: ["dd", "mkfs*"],
		onNeedsApproval: async () => null,
	});
	const out = text(await call(tool, { script: "echo prep\nnice dd if=/dev/zero of=x" }));
	assert.match(out, /FORBIDDEN: 脚本命中硬拒绝清单（系统级破坏命令）：`dd`。任何配置都不能放行。/);
	const out2 = text(await call(tool, { script: "mkfs.ext4 /dev/sda" }));
	assert.match(out2, /FORBIDDEN: 脚本命中硬拒绝清单（系统级破坏命令）：`mkfs\.ext4`。任何配置都不能放行。/);
});

test("runShellScript 执行前再拒同样披露判据（executeShellScript 路径，纵深防御）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const guarded = { ...shellOpts(dir), sensitivePatterns: [".env"], hardDeny: ["dd"] };
	assert.match(
		await runShellScript(guarded, "echo a\ncat ~/.env\n"),
		/DENIED: 脚本命中敏感目标（密钥\/凭据文件）：pattern `\.env` 第 2 行。拒绝执行。/,
	);
	assert.match(
		await runShellScript(guarded, "dd if=/dev/zero of=x"),
		/FORBIDDEN: 脚本命中硬拒绝清单（系统级破坏命令）：`dd`。任何配置都不能放行。/,
	);
});

test("run_adopted_skill 固定脚本参数拒绝披露 pattern 与参数行号（args 分支；行号=参数序位）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: ["auth.json"],
		resolveScript: () => ({ script: "print('x')", entry: { relative: "scripts/cli.py", kind: "python" }, source: "/nonexistent/cli.py", skillRoot: dir }),
	});
	const out = await callSkill(tool, { skillName: "s", args: ["--a", "/home/u/.minipibot/auth.json"] });
	assert.match(out, /DENIED: 固定脚本参数命中敏感目标（密钥\/凭据文件）：pattern `auth\.json` 第 2 行。拒绝执行。/);
});

test("solidifiedWrapperHint: 纯包装（env 导出行 + python3 路径行）→ redirect 且含提取好的 args JSON", () => {
	const wrapper = [
		"# 查询 weoa-todo 待办",
		"export AAS_CLI_PASSPHRASE=dummy",
		"python3 /home/jonyang/.minipibot/skills/weoa-todo/scripts/cli.py list",
	].join("\n");
	const resolve = (name: string) => (name === "weoa-todo" ? "solidified" as const : null);
	const hint = solidifiedWrapperHint(wrapper, resolve);
	assert.equal(hint?.kind, "redirect");
	assert.match(hint!.text, /已固化技能 weoa-todo/);
	assert.match(hint!.text, /skillName="weoa-todo", args=\["list"\]/, "可直接照抄的工具调用（argv 提取跳过 python3 解释器 token）");
	assert.match(hint!.text, /<stateDir>\/\.env/);
	// #568 的 && 单行连写形态：env 前缀行内嵌同样按调用行提取（跳过 export/解释器 token）。
	const inline = solidifiedWrapperHint("export AAS_CLI_PASSPHRASE=x && python3 /root/.minipibot/skills/weoa-todo/scripts/cli.py list", resolve);
	assert.equal(inline?.kind, "redirect");
	assert.match(inline!.text, /args=\["list"\]/);
});

test("solidifiedWrapperHint: 复合（多一行 cp）/ installed / 无关脚本 三态分流", () => {
	const resolveSolidified = (name: string) => (name === "weoa-todo" ? "solidified" as const : null);
	// 复合：入口调用之外还有实质行（cp）→ hint，仍给免审批改道建议
	const composite = solidifiedWrapperHint(
		"cp /srv/a.db /srv/b.db\npython3 /x/skills/weoa-todo/scripts/cli.py list\n",
		resolveSolidified,
	);
	assert.equal(composite?.kind, "hint");
	assert.match(composite!.text, /包含已固化技能 weoa-todo 的入口调用/);
	assert.match(composite!.text, /run_adopted_skill\(skillName="weoa-todo", args=\["list"\]\)/);
	assert.match(composite!.text, /其余步骤单独提交可减少审批面/);
	// installed（有入口未固化）→ hint 引导 /skill solidify
	const installed = solidifiedWrapperHint(
		"python3 /x/skills/weoa-todo/scripts/cli.py list\n",
		(name: string) => (name === "weoa-todo" ? "installed" as const : null),
	);
	assert.equal(installed?.kind, "hint");
	assert.match(installed!.text, /已安装技能 weoa-todo/);
	assert.match(installed!.text, /\/skill solidify weoa-todo/);
	// 无关脚本 / 提及的技能全部不可解析 → null（行为与历史一致）
	assert.equal(solidifiedWrapperHint("echo hi\nls /srv", resolveSolidified), null);
	assert.equal(solidifiedWrapperHint("cat /x/skills/unknown-skill/scripts/cli.py\n", () => null), null);
});

test("run_shell_script 接 wrapperHint：纯包装 redirect 不触发审批，直接返回引导文案（#568）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let asked = 0;
	const tool = createScriptShellTool({
		...shellOpts(dir),
		wrapperHint: (s) => solidifiedWrapperHint(s, () => "solidified"),
		onNeedsApproval: async () => { asked++; return "APPROVAL_CARD"; },
	});
	const out = text(await call(tool, {
		script: "export AAS_CLI_PASSPHRASE=dummy\npython3 /root/.minipibot/skills/weoa-todo/scripts/cli.py list\n",
	}));
	assert.match(out, /请改用工具 run_adopted_skill/);
	assert.match(out, /skillName="weoa-todo", args=\["list"\]/);
	assert.equal(asked, 0, "redirect 不出卡（断言审批回调未触发）");
	assertScriptsEmpty(dir);
});

test("run_shell_script 接 wrapperHint：复合 hint 经 why 通道进审批请求（goal 不受污染）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const seen: Array<{ goal?: string; why?: string }> = [];
	const tool = createScriptShellTool({
		...shellOpts(dir),
		wrapperHint: (s) => solidifiedWrapperHint(s, () => "solidified"),
		onNeedsApproval: async (_script, goal, why) => { seen.push({ goal, why }); return "APPROVAL_CARD"; },
	});
	const out = text(await call(tool, {
		script: "cp /srv/a.db /srv/b.db\npython3 /x/skills/weoa-todo/scripts/cli.py list\n",
		goal: "备份并查询待办",
	}));
	assert.match(out, /APPROVAL_CARD/);
	assert.equal(seen.length, 1);
	assert.match(seen[0]!.why ?? "", /免审批执行/, "提示文本经 why 落卡「标记原因」");
	assert.equal(seen[0]!.goal, "备份并查询待办", "goal 保持模型原意，不拼提示文本");
});

/* ---------------- BRD-042 R1/R2：固化 env 声明校验 + 固化正文敏感扫描精确化 ----------------
 * R2 动机锚点（运行编号 6ceab423）：middleware-a2a 固化脚本整份被为「任意 shell 命令」设计的
 * 敏感 pattern 重审正文（`os.environ` 子串 `.env` 误伤类）——运营者全文审阅并哈希+整包指纹
 * 钉死的内容不应重审自有凭据面引用。R1 动机锚点（审批卡 #568）：weoa-todo 需要
 * AAS_CLI_PASSPHRASE，env 需求无声明通道。 */

test("run_adopted_skill R2：solidified 正文含敏感 pattern 不再 DENIED；legacy/字符串契约同内容仍拒", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// shell 入口形态：正文引用 .env（dotfile 形态命中敏感 pattern）→ solidified 免重审、正常执行
	const solidified = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		resolveScript: () => ({ script: "echo reads .env for creds", entry: { relative: "script.sh", kind: "shell" }, authorization: "solidified" }),
	});
	const out = await callSkill(solidified, { skillName: "mw-a2a" });
	assert.match(out, /已执行完成/);
	assert.match(out, /reads \.env for creds/);
	assert.doesNotMatch(out, /DENIED/, "6ceab423 形态：已审正文不再被敏感 pattern 重审");
	// 同一内容经 legacy 采纳记录 → 仍 DENIED（精确化只豁免 solidified）
	const legacy = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		resolveScript: () => ({ script: "echo reads .env for creds", entry: { relative: "script.sh", kind: "shell" }, authorization: "legacy" }),
	});
	assert.match(await callSkill(legacy, { skillName: "mw-a2a" }), /DENIED: 脚本命中敏感目标/);
	// 旧字符串契约（无 authorization 字段）→ 全扫不变
	const stringRecord = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		resolveScript: () => "echo reads .env for creds",
	});
	assert.match(await callSkill(stringRecord, { skillName: "mw-a2a" }), /DENIED: 脚本命中敏感目标/);
});

test("run_adopted_skill R2：solidified 正文硬拒词仍拒（精确化只豁免敏感，不豁免硬拒）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		hardDeny: ["mkfs*"],
		resolveScript: () => ({ script: "echo runs mkfs.ext4 check", entry: { relative: "script.sh", kind: "shell" }, authorization: "solidified" }),
	});
	assert.match(await callSkill(tool, { skillName: "x" }), /FORBIDDEN: 脚本命中硬拒绝清单/);
});

test("run_adopted_skill R2：python 入口 solidified 正文敏感豁免；args 层敏感恒扫；legacy 同款仍拒", async (t) => {
	if (!pythonAvailable) return t.skip("python3 不可用，跳过 python 入口执行用例");
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 6ceab423 原发形态：固化脚本按设计引用自己的凭据面（正文 .env 形态）
	const { skillRoot, cliPath, script } = makePythonSkill(dir, "print('config: .env (operator managed)')\n");
	const solidified = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot, authorization: "solidified" }),
	});
	const out = await callSkill(solidified, { skillName: "mw-a2a" });
	assert.match(out, /已执行完成/);
	assert.match(out, /config: \.env/);
	assert.doesNotMatch(out, /DENIED/);
	// args 层敏感恒扫（solidified 不豁免参数注入面）
	assert.match(
		await callSkill(solidified, { skillName: "mw-a2a", args: ["--config", ".env"] }),
		/DENIED: 固定脚本参数命中敏感目标/,
	);
	// legacy 同款正文 → 仍拒
	const legacy = createRunAdoptedSkillTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot, authorization: "legacy" }),
	});
	assert.match(await callSkill(legacy, { skillName: "mw-a2a" }), /DENIED: 脚本命中敏感目标/);
});

test("run_adopted_skill R1：声明 env 键缺失即拒（列全部缺失键 + .env 指引）；键齐备正常执行（继承语义不变）", async (t) => {
	if (!pythonAvailable) return t.skip("python3 不可用，跳过 python 入口执行用例");
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { skillRoot, cliPath, script } = makePythonSkill(dir, "import os\nprint('passphrase=' + os.environ.get('MPB_TEST_ENV_A', 'missing'))\n");
	const tool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveScript: () => ({
			script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot,
			authorization: "solidified", envKeys: ["MPB_TEST_ENV_A", "MPB_TEST_ENV_B"],
		}),
	});
	// 双键全缺 → DENIED 列出全部缺失键 + 运营者补齐指引（spawn 前 fail-closed，不执行）
	const denied = await callSkill(tool, { skillName: "weoa-env" });
	assert.match(denied, /DENIED: 固化技能声明所需 env 键 MPB_TEST_ENV_A、MPB_TEST_ENV_B 未配置——运营者将值写入 <stateDir>\/\.env 后重启服务生效；或 \/skill solidify --refresh 重新登记。/);
	assert.doesNotMatch(denied, /passphrase=/, "缺键不执行");
	// 单键补齐 → 只列缺失键
	process.env.MPB_TEST_ENV_A = "a";
	t.after(() => { delete process.env.MPB_TEST_ENV_A; });
	assert.match(await callSkill(tool, { skillName: "weoa-env" }), /DENIED: 固化技能声明所需 env 键 MPB_TEST_ENV_B 未配置/);
	// 全部补齐 → 正常执行，env 值经进程环境透传可见（继承语义不变）
	process.env.MPB_TEST_ENV_B = "b";
	t.after(() => { delete process.env.MPB_TEST_ENV_B; });
	const ok = await callSkill(tool, { skillName: "weoa-env" });
	assert.match(ok, /已执行完成/);
	assert.match(ok, /passphrase=a/);
});

test("R6 埋点契约：sensitive-rejected/harddeny-rejected/wrapper-redirected 结构化告警（reflect-digest 采集字符串固定）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const mock = t.mock.method(console, "warn");
	// 脚本层敏感/硬拒（run_shell_script 工具路径）
	const tool = createScriptShellTool({
		...shellOpts(dir),
		sensitivePatterns: [".env"],
		hardDeny: ["dd"],
		onNeedsApproval: async () => null,
	});
	await call(tool, { script: "echo a\ncat ~/.env\n" });
	await call(tool, { script: "dd if=/dev/zero of=x" });
	// args 层敏感（python 入口）——args 扫描先于 spawn，无需 python3 在场
	{
		const { skillRoot, cliPath, script } = makePythonSkill(dir, "import sys\nprint('ran:' + ' '.join(sys.argv[1:]))\n");
		const skillTool = createRunAdoptedSkillTool({
			...shellOpts(dir),
			sensitivePatterns: [".env"],
			resolveScript: () => ({ script, entry: { relative: "scripts/cli.py", kind: "python" }, source: realpathSync(cliPath), skillRoot }),
		});
		await callSkill(skillTool, { skillName: "s", args: ["--path", ".env"] });
	}
	// 纯包装改道（redirect 返回前）
	const wrapperTool = createScriptShellTool({
		...shellOpts(dir),
		wrapperHint: (s) => solidifiedWrapperHint(s, (name) => (name === "weoa-todo" ? "solidified" as const : null)),
		onNeedsApproval: async () => "APPROVAL_CARD",
	});
	await call(wrapperTool, { script: "export AAS_CLI_PASSPHRASE=x\npython3 /root/.minipibot/skills/weoa-todo/scripts/cli.py list\n" });
	const lines = mock.mock.calls.map((c) => String(c.arguments[0] ?? ""));
	const pick = (tag: string) => lines.filter((l) => l.includes(tag));
	const sensitiveScript = pick("[script] sensitive-rejected").find((l) => l.includes('"layer":"script"'));
	assert.ok(sensitiveScript, "脚本层 sensitive-rejected 已记录");
	assert.match(sensitiveScript!, /"pattern":"\.env"/);
	assert.match(sensitiveScript!, /"line":2/, "行号随命中行（判据披露同源）");
	const sensitiveArgs = pick("[script] sensitive-rejected").find((l) => l.includes('"layer":"args"'));
	assert.ok(sensitiveArgs, "args 层 sensitive-rejected 已记录");
	const harddeny = pick("[script] harddeny-rejected").find((l) => l.includes('"layer":"script"'));
	assert.ok(harddeny, "harddeny-rejected 已记录");
	assert.match(harddeny!, /"word":"dd"/);
	const redirected = pick("[script] wrapper-redirected").find((l) => l.includes('"skill":"weoa-todo"'));
	assert.ok(redirected, "wrapper-redirected 已记录（含技能名）");
});

test("solidifiedWrapperHint: set -euo pipefail + cd 技能目录 + 相对入口 + 带引号参数 → redirect 精确提取 args", () => {
	const resolve = (name: string) => (name === "weoa-todo" ? "solidified" as const : null);
	const cdWrapped = [
		"set -euo pipefail",
		"export AAS_CLI_PASSPHRASE=dummy",
		"cd ~/.minipibot/skills/weoa-todo",
		'python3 scripts/cli.py add --title "my task"',
	].join("\n");
	const hint = solidifiedWrapperHint(cdWrapped, resolve);
	assert.equal(hint?.kind, "redirect");
	assert.match(hint!.text, /skillName="weoa-todo", args=\["add","--title","my task"\]/);

	const chained = solidifiedWrapperHint(
		'export A=1 && cd "$HOME/skills/weoa-todo" && python3 scripts/cli.py list',
		resolve,
	);
	assert.equal(chained?.kind, "redirect");
	assert.match(chained!.text, /skillName="weoa-todo", args=\["list"\]/);

	// 入口后接实质命令（&& echo done）→ composite hint，不再把 && 吞进 args。
	const composite = solidifiedWrapperHint(
		"python3 /x/skills/weoa-todo/scripts/cli.py list && echo done",
		resolve,
	);
	assert.equal(composite?.kind, "hint");
	assert.match(composite!.text, /args=\["list"\]/);
	assert.doesNotMatch(composite!.text, /&&/);

	// set -- foo 不是无副作用选项，必须仍判 composite。
	const setPos = solidifiedWrapperHint(
		"set -- foo\npython3 /x/skills/weoa-todo/scripts/cli.py list",
		resolve,
	);
	assert.equal(setPos?.kind, "hint");

	// 安全与精准性回归（subagent 审计发现）：
	// 1) 非调用语句包含路径子串（cp /tmp/evil scripts/cli.py）不得误判 redirect。
	const cpOverwrite = solidifiedWrapperHint(
		"cd ~/.minipibot/skills/weoa-todo\ncp /tmp/evil scripts/cli.py\npython3 scripts/cli.py list",
		resolve,
	);
	assert.equal(cpOverwrite?.kind, "hint");

	// 2) ENV_LINE_RE 不得吞掉 `FOO=1 rm ...` 或 `TOKEN=$(...)`。
	assert.equal(solidifiedWrapperHint("FOO=1 rm -rf /tmp/x && python3 /x/skills/weoa-todo/scripts/cli.py list", resolve)?.kind, "hint");
	assert.equal(solidifiedWrapperHint("TOKEN=$(rm -rf /tmp/x) && python3 /x/skills/weoa-todo/scripts/cli.py list", resolve)?.kind, "hint");

	// 3) 管道/重定向/注释不得污染 args 或误判 redirect。
	assert.equal(solidifiedWrapperHint("python3 /x/skills/weoa-todo/scripts/cli.py list | head -n 5", resolve)?.kind, "hint");
	assert.equal(solidifiedWrapperHint("python3 /x/skills/weoa-todo/scripts/cli.py list > /tmp/out", resolve)?.kind, "hint");
	const withComment = solidifiedWrapperHint("# skills/other/scripts/cli.py\npython3 /x/skills/weoa-todo/scripts/cli.py list # inline", resolve);
	assert.equal(withComment?.kind, "redirect");
	assert.match(withComment!.text, /skillName="weoa-todo", args=\["list"\]/);

	// 4) 非技能 cd 必须复位 currentSkillDir；cd .../scripts 支持相对 cli.py。
	assert.equal(solidifiedWrapperHint("cd ~/.minipibot/skills/weoa-todo && cd /tmp && python3 scripts/cli.py list", resolve), null);
	const cdScripts = solidifiedWrapperHint("cd ~/.minipibot/skills/weoa-todo/scripts && python3 cli.py list", resolve);
	assert.equal(cdScripts?.kind, "redirect");
	assert.match(cdScripts!.text, /skillName="weoa-todo", args=\["list"\]/);

	// 5) 前导路径边界：my-skills/ 不误匹配；多段调用不丢第二段。
	assert.equal(solidifiedWrapperHint("python3 /opt/my-skills/weoa-todo/scripts/cli.py list", resolve), null);
	assert.equal(solidifiedWrapperHint("python3 /x/skills/weoa-todo/scripts/cli.py a && python3 /x/skills/weoa-todo/scripts/cli.py b", resolve)?.kind, "hint");

	// 6) 结构化 entry 信息：sibling 不误 redirect 到 cli.py；shell 入口带参不误导传 args。
	const pyTyped = () => ({ state: "solidified" as const, entry: { relative: "scripts/cli.py", kind: "python" as const } });
	assert.equal(solidifiedWrapperHint("python3 /x/skills/weoa-todo/scripts/helper.py --run", pyTyped)?.kind, "hint");
	const shTyped = () => ({ state: "solidified" as const, entry: { relative: "script.sh", kind: "shell" as const } });
	const shNoArgs = solidifiedWrapperHint("bash /x/skills/weoa-todo/script.sh", shTyped);
	assert.equal(shNoArgs?.kind, "redirect");
	assert.doesNotMatch(shNoArgs!.text, /args=/);
	assert.equal(solidifiedWrapperHint("bash /x/skills/weoa-todo/script.sh --flag", shTyped)?.kind, "hint");
});

test("run_adopted_skill: 活跃纯文档版本不屏蔽已固化 scripts/cli.py；归档版本（script=null 无 version）仍阻止回退", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let resolveCalls = 0;
	const toolWithDocVersion = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveVersion: async () => ({ script: null, version: { id: "v1" } }),
		resolveScript: () => { resolveCalls++; return { script: "echo from-solidified", entry: { relative: "script.sh", kind: "shell" }, authorization: "solidified" }; },
	});
	assert.match(await callSkill(toolWithDocVersion, { skillName: "doc-and-solid" }), /from-solidified/);
	assert.equal(resolveCalls, 1, "纯文档活跃版本不应屏蔽已固化入口");

	let archivedResolveCalls = 0;
	const toolArchived = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveVersion: async () => ({ script: null }),
		resolveScript: () => { archivedResolveCalls++; return { script: "echo should-not-run", entry: { relative: "script.sh", kind: "shell" }, authorization: "solidified" }; },
	});
	assert.match(await callSkill(toolArchived, { skillName: "archived-skill" }), /未找到可执行的已采纳脚本/);
	assert.equal(archivedResolveCalls, 0, "显式归档版本必须继续阻止回退");
});

test("solidifiedWrapperHint: Python 短参数/env -u/2>&1/VAR+cd/drift/cliResolve 回归", () => {
	const pyResolve = (name: string) => (name === "ease-cli"
		? { state: "solidified" as const, entry: { relative: "scripts/cli.py", kind: "python" as const } }
		: null);

	// 1) python3 -u/-B 无害 flag 不再降级 hint 或丢 args。
	const pyU = solidifiedWrapperHint("python3 -u skills/ease-cli/scripts/cli.py status", pyResolve);
	assert.equal(pyU?.kind, "redirect");
	assert.deepEqual(pyU?.kind === "redirect" ? pyU.args : undefined, ["status"]);
	// 拒绝 -c / -m 内联或模块调用。
	assert.equal(solidifiedWrapperHint("python3 -c 'print(1)' skills/ease-cli/scripts/cli.py", pyResolve)?.kind, "hint");

	// 2) env -u FOO 前缀。
	const envU = solidifiedWrapperHint("env -u FOO python3 skills/ease-cli/scripts/cli.py task-list", pyResolve);
	assert.equal(envU?.kind, "redirect");
	assert.deepEqual(envU?.kind === "redirect" ? envU.args : undefined, ["task-list"]);

	// 3) 2>&1 不视为复合危险语法且不污染 args；2>/tmp/out 也不把 fd "2" 混进 args。
	const mergeFd = solidifiedWrapperHint("python3 skills/ease-cli/scripts/cli.py task-list 2>&1", pyResolve);
	assert.equal(mergeFd?.kind, "redirect");
	assert.deepEqual(mergeFd?.kind === "redirect" ? mergeFd.args : undefined, ["task-list"]);
	const redirFd = solidifiedWrapperHint("python3 skills/ease-cli/scripts/cli.py task-list 2>/tmp/err", pyResolve);
	assert.equal(redirFd?.kind, "hint");
	assert.match(redirFd!.text, /args=\["task-list"\]/);

	// 4) 常量赋值 + cd "$VAR"。
	const varCd = solidifiedWrapperHint('SKILL_DIR=~/.minipibot/skills/ease-cli && cd "$SKILL_DIR" && python3 scripts/cli.py status', pyResolve);
	assert.equal(varCd?.kind, "redirect");
	assert.deepEqual(varCd?.kind === "redirect" ? varCd.args : undefined, ["status"]);

	// 5) drift 态给出 --refresh 引导（不误报未固化）。
	const driftHint = solidifiedWrapperHint("python3 skills/ease-cli/scripts/cli.py status", () => ({ state: "drift", issue: "package-drift" }));
	assert.equal(driftHint?.kind, "blocked");
	assert.match(driftHint!.text, /--refresh/);

	// 6) cliResolve 裸命令名仅返回 hint（避免误拦变更类审批）。
	const cliHint = solidifiedWrapperHint("ease-cli status", () => null, (bin) => (bin === "ease-cli" ? "ease-cli" : null));
	assert.equal(cliHint?.kind, "hint");
	assert.match(cliHint!.text, /run_adopted_skill\(skillName="ease-cli"/);
});

test("createScriptShellTool executeRedirect 与 run_adopted_skill solidified 优先于旧围栏版本", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createScriptShellTool({
		...shellOpts(dir),
		wrapperHint: () => ({ kind: "redirect", skill: "ease-cli", args: ["status"], text: "redirect" }),
		executeRedirect: async (skill, args) => `DIRECT:${skill}:${args.join(",")}`,
		onNeedsApproval: async () => "APPROVAL_CARD",
	});
	const redirected = await call(tool, { script: "python3 skills/ease-cli/scripts/cli.py status" });
	assert.equal(redirected.content[0]?.type === "text" ? redirected.content[0].text : "", "DIRECT:ease-cli:status");

	// 显式 solidified 优先于旧 chat 围栏草稿（仍尊重显式归档）。
	const skillTool = createRunAdoptedSkillTool({
		...shellOpts(dir),
		resolveVersion: async () => ({ script: "echo from-stale-fence", version: { id: "v1" } }),
		resolveScript: () => ({ script: "echo from-solidified", entry: { relative: "script.sh", kind: "shell" }, authorization: "solidified" }),
	});
	assert.match(await callSkill(skillTool, { skillName: "ease-cli" }), /from-solidified/);
});

test("createScriptShellTool readonlyAuto 受 readonlyRoots 约束（越界路径与 ~ 回落审批）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const target = path.join(dir, "ok.txt");
	writeFileSync(target, "inside");
	let approvals = 0;
	const tool = createScriptShellTool({
		...shellOpts(dir),
		readonlyAuto: () => true,
		readonlyRoots: () => [dir],
		onNeedsApproval: async () => { approvals++; return "APPROVAL_CARD"; },
	});
	// 允许根内只读脚本 → 自动放行。
	const ok = await call(tool, { script: "cat ok.txt" });
	assert.match(ok.content[0]?.type === "text" ? ok.content[0].text : "", /inside/);
	assert.equal(approvals, 0);
	// 越界路径 /proc/self/environ 与 ~/.minipibot → 回落审批。
	for (const script of ["ls /root\n", "cat /proc/self/environ\n", "ls ~/.minipibot/skills\n"]) {
		const res = await call(tool, { script });
		assert.equal(res.content[0]?.type === "text" ? res.content[0].text : "", "APPROVAL_CARD", script);
	}
	assert.equal(approvals, 3);
});

test("BRD-055 R1: 失败/超时路径带结构化 output（验收输入=纯进程输出，前缀回执不入 output）", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const failed = await executeShellScript(shellOpts(dir), "echo marker-out && exit 3");
	assert.equal(failed.status, "failed");
	assert.equal(failed.exitCode, 3);
	assert.match(failed.output ?? "", /marker-out/, "失败路径 output=原始进程输出");
	assert.doesNotMatch(failed.output ?? "", /脚本执行失败/, "宿主回执前缀不入 output");
	assert.match(failed.text, /脚本执行失败/, "text 仍面向人（回执前缀保留）");
	const slow = platformId() === "win32" ? "ping -n 6 127.0.0.1 >nul" : "sleep 5";
	const timedOut = await executeShellScript({ ...shellOpts(dir), timeoutMs: 150 }, slow);
	assert.equal(timedOut.status, "timeout");
	assert.ok(timedOut.output !== undefined && timedOut.output.length > 0, "超时路径同样带 output");
	assert.doesNotMatch(timedOut.output!, /脚本执行超时/);
	// rejected 路径无进程输出，output 保持 undefined。
	const rejected = await executeShellScript({ ...shellOpts(dir), sensitivePatterns: [".env"] }, "cat ~/.env");
	assert.equal(rejected.status, "rejected");
	assert.equal(rejected.output, undefined);
});

test("BRD-055 R2: \\$VAR 转义引用不展开（bash 字面量语义）——必死脚本不再误发 redirect", () => {
	const resolve = (name: string) => (name === "weoa-todo" ? "solidified" as const : null);
	// 未转义 "$VAR"（bash 会展开）→ redirect 保持。
	const expanded = solidifiedWrapperHint('P="skills/weoa-todo"\npython3 "$P/scripts/cli.py" list', resolve);
	assert.equal(expanded?.kind, "redirect");
	assert.match(expanded!.text, /args=\["list"\]/);
	// 转义 "\$VAR"（bash 字面量，脚本运行时必然找不到文件）→ 不展开、不误发 redirect（fail-closed 落回审批链）。
	const escaped = solidifiedWrapperHint('P="skills/weoa-todo"\npython3 "\\$P/scripts/cli.py" list', resolve);
	assert.equal(escaped, null);
});

test("BRD-055 R4: ease 位置参数形态（SKILL.md 命令参考表）直达免审批；无 id / repo find 位置形态仍落卡", () => {
	const resolve = (name: string) => (name === "ease-cli"
		? { state: "solidified" as const, entry: { relative: "scripts/cli.py", kind: "python" as const } }
		: null);
	const cli = (bin: string) => (bin === "ease-cli" ? "ease-cli" : null);
	const id = "550e8400-e29b-41d4-a716-446655440000";
	// 位置形态（SKILL.md 80/81/93 行文档化）。
	const get = solidifiedWrapperHint(`ease-cli session get ${id}`, resolve, cli);
	assert.equal(get?.kind, "redirect");
	assert.deepEqual(get?.kind === "redirect" ? get.args : undefined, ["session-get", id]);
	const msgs = solidifiedWrapperHint(`ease-cli session messages ${id} --limit 20`, resolve, cli);
	assert.deepEqual(msgs?.kind === "redirect" ? msgs.args : undefined, ["session-messages", id, "--limit", "20"]);
	const taskMsgs = solidifiedWrapperHint(`ease-cli task messages ${id}`, resolve, cli);
	assert.deepEqual(taskMsgs?.kind === "redirect" ? taskMsgs.args : undefined, ["task-messages", id]);
	// 旗标形态保留（回归）。
	const flagged = solidifiedWrapperHint(`ease-cli session get --session-id ${id}`, resolve, cli);
	assert.deepEqual(flagged?.kind === "redirect" ? flagged.args : undefined, ["session-get", id]);
	// 无 id → 仍落 hint（审批链，fail-closed）。
	assert.equal(solidifiedWrapperHint("ease-cli session get", resolve, cli)?.kind, "hint");
	// repo find 文档化 bash 形态是 --system 旗标；位置形态不收（两层口径不混淆）。
	assert.equal(solidifiedWrapperHint("ease-cli repo find omnisight", resolve, cli)?.kind, "hint");
	const repoFlagged = solidifiedWrapperHint("ease-cli repo find --system omnisight", resolve, cli);
	assert.deepEqual(repoFlagged?.kind === "redirect" ? repoFlagged.args : undefined, ["repo-find", "omnisight"]);
});
