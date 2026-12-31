/**
 * ease-cli skill 固定入口（skills/ease/scripts/cli.py）行为测试（schema 4 校准＋1.1.2/1.1.3 实装面＋1.1.9 候选面〔EM-120/119-S1/121-S1〕）：
 * 经 EASE_CLI_BIN 注入 fake ease-cli，验证——
 * ① 派发精确性：子命令 → ease-cli argv 构造正确（命令词来自派发表、参数只填值位、
 *    schema 3 语义：task detail/progress/watch 位置参数直传、task messages --session-id + --since
 *    差量游标、team 族回归只读面、task pending/delegation/cleanup 只读新增、
 *    task-locate/self-heal-audit 1.1.3 增量＋locate id 口径 fail-closed）＋ EASE_DIR
 *    单源注入（setdefault，显式优先）；
 * ② task-list 三要素裁剪（用户定则）：默认输出「序号 | 标题 | 状态」行，--full 原始 JSON，
 *    解析不出数组形态 fail-open 原样透传；
 * ③ fail-closed 边界：变更类命令不可路由、退役词（chat/session/dpms/ask）不可路由、
 *    未知 flag 拒、--limit/--days/--since 钳位、值校验；
 * ④ 退出码透传与二进制解析回退（EASE_CLI_BIN 死链 → PATH 回退；全候选失败报探测清单）。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../../skills/ease/scripts/cli.py");
const REPO = path.resolve(import.meta.dirname, "../..");

let python3: string | null = null;
for (const cmd of ["python3", "python"]) {
	try {
		execFileSync(cmd, ["-c", "print(1)"], { stdio: "ignore" });
		python3 = cmd;
		break;
	} catch { /* 下一个候选 */ }
}
// 绝对路径解析：PATH 被测例清空时 spawn 程序仍可定位（libuv 用子进程 PATH 解析程序名）。
const PYTHON_ABS = python3
	? spawnSync(python3, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim()
	: null;

/** fake ease-cli：FAKE_JSON=1 时输出 FAKE_JSON_FILE 内容；否则逐行回显 argv（首行 ARGV 标记）。 */
function makeFakeEaseCli(dir: string): string {
	const bin = path.join(dir, "fake-ease-cli");
	writeFileSync(bin, `#!/bin/sh
if [ "\${FAKE_JSON:-0}" = "1" ]; then
  cat "\${FAKE_JSON_FILE}"
  exit "\${FAKE_EXIT:-0}"
fi
printf 'ARGV\\n'
for arg in "$@"; do printf '%s\\n' "$arg"; done
exit "\${FAKE_EXIT:-0}"
`, { mode: 0o755 });
	return bin;
}

function runScript(args: string[], env: Record<string, string>): { stdout: string; stderr: string; code: number } {
	// spawnSync 而非 execFileSync：成功时后者丢弃 stderr，而 exit 0 也可能带 warn。
	const r = spawnSync(PYTHON_ABS!, [SCRIPT, ...args], {
		cwd: REPO, encoding: "utf8", timeout: 30_000,
		env: { ...process.env, ...env },
	});
	return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1 };
}

test("ease-cli cli.py：派发精确性（命令词钉死派发表，参数只填值位，schema 3 语义）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3（ease-cli skill 脚本为 python3）") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ease-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = makeFakeEaseCli(dir);
	const base = { EASE_CLI_BIN: fake };

	const easeArgv = (args: string[]): string[] => {
		const r = runScript(args, { ...base });
		assert.equal(r.code, 0, `脚本应 exit 0:${r.stderr}`);
		const lines = r.stdout.split("\n").filter(Boolean);
		assert.equal(lines[0], "ARGV");
		return lines.slice(1);
	};

	// 每个子命令 → 精确 ease-cli argv（flag 顺序：命令词 + bools + 值 flag）
	assert.deepEqual(easeArgv(["status"]), ["status"]);
	assert.deepEqual(easeArgv(["status", "--json"]), ["status", "--json"]);
	assert.deepEqual(easeArgv(["whoami"]), ["whoami"]);
	assert.deepEqual(easeArgv(["project-list"]), ["project", "list"]);
	assert.deepEqual(easeArgv(["project-list", "--project", "支付", "--json"]), ["project", "list", "--json", "--project", "支付"]);
	assert.deepEqual(easeArgv(["task-detail", "ct-7", "--json"]), ["task", "detail", "ct-7", "--json"]);
	assert.deepEqual(easeArgv(["task-progress", "9"]), ["task", "progress", "9"]);
	assert.deepEqual(easeArgv(["task-messages", "9", "--limit", "5", "--json"]), ["task", "messages", "--session-id", "9", "--json", "--limit", "5"]);
	// task-messages --since 差量游标（session messages --since 退役后的承接形态）
	assert.deepEqual(easeArgv(["task-messages", "42", "--since", "22"]), ["task", "messages", "--session-id", "42", "--since", "22"]);
	// 0.9.2 沿革面：task-watch 有界等待（位置参数 + --timeout）、task tree
	assert.deepEqual(easeArgv(["task-watch", "42", "--timeout", "5"]), ["task", "watch", "42", "--timeout", "5"]);
	assert.deepEqual(easeArgv(["task-tree", "--session-id", "7"]), ["task", "tree", "--session-id", "7"]);
	assert.deepEqual(easeArgv(["task-tree", "--session-id", "7", "--json"]), ["task", "tree", "--session-id", "7", "--json"]);
	// task-summary：--project/--full；CLI 未收录 --json，传了 fail-closed 拒
	assert.deepEqual(easeArgv(["task-summary"]), ["task", "summary"]);
	assert.deepEqual(easeArgv(["task-summary", "--project", "ease-mono"]), ["task", "summary", "--project", "ease-mono"]);
	assert.deepEqual(easeArgv(["task-summary", "--full"]), ["task", "summary", "--full"]);
	assert.equal(runScript(["task-summary", "--json"], base).code, 2);
	// 1.1.3 增量（a35f52a）：task locate（旁路定位，id=远端任务编号）＋ self-heal audit
	assert.deepEqual(easeArgv(["task-locate", "task_227f575b9c21"]), ["task", "locate", "task_227f575b9c21"]);
	assert.deepEqual(
		easeArgv(["task-locate", "12345", "--domain", "local", "--json"]),
		["task", "locate", "12345", "--json", "--domain", "local"]);
	assert.deepEqual(easeArgv(["task-locate", "12345", "--domain", "remote"]), ["task", "locate", "12345", "--domain", "remote"]);
	assert.equal(runScript(["task-locate"], base).code, 2); // 缺 id
	assert.match(runScript(["task-locate", "A:b9b73a"], base).stderr, /远端任务编号/); // A:短引用串口径 fail-closed 拒
	assert.equal(runScript(["task-locate", "T-DPMS-01"], base).code, 2); // T-code 同样不受理
	assert.equal(runScript(["task-locate", "12345", "--domain", "staging"], base).code, 2); // domain 枚举
	assert.deepEqual(easeArgv(["self-heal-audit"]), ["self-heal", "audit"]);
	assert.deepEqual(easeArgv(["self-heal-audit", "--limit", "20", "--json"]), ["self-heal", "audit", "--json", "--limit", "20"]);
	assert.equal(runScript(["self-heal-audit", "--limit", "0"], base).code, 2);
	assert.equal(runScript(["self-heal-audit", "--limit", "abc"], base).code, 2);
	assert.equal(runScript(["self-heal-audit", "extra"], base).code, 2); // 不吃位置参数
	// 1.1.2 新面：task pending / delegation status / cleanup 只读两步
	assert.deepEqual(easeArgv(["task-pending"]), ["task", "pending"]);
	assert.deepEqual(easeArgv(["task-pending", "--json"]), ["task", "pending", "--json"]);
	assert.deepEqual(easeArgv(["task-delegation-status", "d-1"]), ["task", "delegation", "status", "d-1"]);
	assert.deepEqual(easeArgv(["task-delegation-status", "d-1", "--session-id", "7"]), ["task", "delegation", "status", "d-1", "--session-id", "7"]);
	assert.deepEqual(easeArgv(["cleanup-preview", "--json"]), ["cleanup", "preview", "--json"]);
	assert.deepEqual(easeArgv(["cleanup-report"]), ["cleanup", "report"]);
	// 1.1.2 组织域回归：team 族只读面
	assert.deepEqual(easeArgv(["team-list"]), ["team", "list"]);
	assert.deepEqual(easeArgv(["team-list", "--agent", "ease-tiangong", "--json"]), ["team", "list", "--agent", "ease-tiangong", "--json"]);
	assert.deepEqual(easeArgv(["team-get", "--team-id", "9", "--json"]), ["team", "get", "--team-id", "9", "--json"]);
	assert.deepEqual(easeArgv(["team-sessions", "--team-id", "9", "--include-archived"]), ["team", "sessions", "--team-id", "9", "--include-archived"]);
	assert.equal(runScript(["team-get"], base).code, 2); // --team-id 必填
	assert.equal(runScript(["team-sessions"], base).code, 2);
	assert.deepEqual(easeArgv(["project-members"]), ["project", "members"]);
	assert.deepEqual(
		easeArgv(["project-members", "--project", "ease-mono", "--json"]),
		["project", "members", "--json", "--project", "ease-mono"]);
	assert.deepEqual(easeArgv(["project-sessions"]), ["project", "sessions"]);
	assert.deepEqual(easeArgv(["repo-find", "omnisight"]), ["repo", "find", "--system", "omnisight"]);
	assert.deepEqual(
		easeArgv(["issue-recent", "--assignee", "zhangsan", "--days", "14"]),
		["issue", "recent", "--assignee", "zhangsan", "--days", "14"]);
	// task-list：恒 --json 透传；--full 是入口本地 flag，不透传；--page/--pick 翻页面
	assert.deepEqual(easeArgv(["task-list"]), ["task", "list", "--json"]);
	assert.deepEqual(easeArgv(["task-list", "--full"]), ["task", "list", "--json"]);
	assert.deepEqual(
		easeArgv(["task-list", "--session-id", "7", "--project", "支付"]),
		["task", "list", "--json", "--session-id", "7", "--project", "支付"]);
	assert.deepEqual(easeArgv(["task-list", "--page", "2", "--pick", "42"]), ["task", "list", "--json", "--page", "2", "--pick", "42"]);
	assert.equal(runScript(["task-list", "--page", "0"], base).code, 2);

	// EASE_DIR 单源注入（2026-12-29 修复）：登录态目录缺省 <stateDir>/.ease，显式 env 优先（setdefault）
	assert.equal(process.env.EASE_DIR, undefined, "测试环境不应预置 EASE_DIR（会污染注入断言）");
	const echoEnvDir = path.join(dir, "fake-ease-env");
	writeFileSync(echoEnvDir, `#!/bin/sh
printf 'EASE_DIR=%s\\n' "\${EASE_DIR:-}"
`, { mode: 0o755 });
	const easeEnv = (extra: Record<string, string>): string =>
		runScript(["status"], { EASE_CLI_BIN: echoEnvDir, ...extra }).stdout.trim();
	assert.equal(easeEnv({ MINIPIBOT_STATE_DIR: "/tmp/mpb-state" }), "EASE_DIR=/tmp/mpb-state/.ease");
	assert.equal(easeEnv({ EASE_DIR: "/tmp/explicit-ease" }), "EASE_DIR=/tmp/explicit-ease");
});

test("ease-cli cli.py：1.1.9 候选面派发（EM-120 --events-only／EM-119 diagnose／EM-121 watch-stream）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ease-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = makeFakeEaseCli(dir);
	const base = { EASE_CLI_BIN: fake };

	const easeArgv = (args: string[]): string[] => {
		const r = runScript(args, base);
		assert.equal(r.code, 0, `脚本应 exit 0:${r.stderr}`);
		const lines = r.stdout.split("\n").filter(Boolean);
		assert.equal(lines[0], "ARGV");
		return lines.slice(1);
	};

	// task-messages --events-only（EM-120 schema 4）：事件面过滤（滤心跳与用户消息）
	assert.deepEqual(easeArgv(["task-messages", "42", "--events-only"]), ["task", "messages", "--session-id", "42", "--events-only"]);
	assert.deepEqual(
		easeArgv(["task-messages", "42", "--since", "22", "--events-only", "--json"]),
		["task", "messages", "--session-id", "42", "--json", "--events-only", "--since", "22"]);

	// task-diagnose（EM-119-S1）：旁路诊断六段；id 口径同 detail/watch（位置参数直传）
	assert.deepEqual(easeArgv(["task-diagnose", "ct-7"]), ["task", "diagnose", "ct-7"]);
	assert.deepEqual(
		easeArgv(["task-diagnose", "A:b9b73a", "--cursor", "1489", "--limit", "20"]),
		["task", "diagnose", "A:b9b73a", "--limit", "20", "--cursor", "1489"]);
	assert.equal(runScript(["task-diagnose"], base).code, 2); // 缺 id
	assert.equal(runScript(["task-diagnose", "42", "--cursor", "-1"], base).code, 2); // 游标钳位
	assert.equal(runScript(["task-diagnose", "42", "--limit", "0"], base).code, 2);

	// task-watch-stream（EM-121-S1）：SSE 长驻订阅——timeout 恒显式（缺省补 96），不吃位置参数
	assert.deepEqual(easeArgv(["task-watch-stream"]), ["task", "watch-stream", "--timeout", "96"]);
	assert.deepEqual(easeArgv(["task-watch-stream", "--json"]), ["task", "watch-stream", "--json", "--timeout", "96"]);
	assert.deepEqual(
		easeArgv(["task-watch-stream", "--json", "--cursor", "1489", "--timeout", "5", "--project", "ease-mono"]),
		["task", "watch-stream", "--json", "--timeout", "5", "--cursor", "1489", "--project", "ease-mono"]);
	assert.equal(runScript(["task-watch-stream", "42"], base).code, 2); // 位置参数拒（订阅当前范围）
	assert.equal(runScript(["task-watch-stream", "--timeout", "0"], base).code, 2); // timeout 钳位 1..110
	assert.equal(runScript(["task-watch-stream", "--timeout", "999"], base).code, 2);
	assert.equal(runScript(["task-watch-stream", "--cursor", "abc"], base).code, 2); // 游标整数校验
});

test("ease-cli cli.py：task-list 三要素裁剪（默认 序号|标题|状态；--full 原样；非数组形态 fail-open）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ease-cli-trim-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = makeFakeEaseCli(dir);
	const jsonFile = path.join(dir, "tasks.json");
	writeFileSync(jsonFile, JSON.stringify([
		{ session_id: "T-1", title: "登录页改造", status: "进行中" },
		{ session_id: "T-2", title: "报表导出", status: "已完成", extra: "多余字段应被丢弃" },
		// 实测形态：id=任务 UUID（→A:短引用）+ sessionTitle（非 title）+ sessionId（不可作序号）
		{ id: "1a6b1881-2425-4694-b883-99cb4fb9b73a", sessionTitle: "冒烟C", sessionId: "b2492fc7-5389-4b69-9c13-a2aeee839b1c", status: "blocked" },
	]));
	const base = { EASE_CLI_BIN: fake, FAKE_JSON: "1", FAKE_JSON_FILE: jsonFile };

	// 默认裁剪：只输出三要素行 + 头部指引
	const trimmed = runScript(["task-list"], base);
	assert.equal(trimmed.code, 0, trimmed.stderr);
	assert.match(trimmed.stdout, /共 3 条/);
	assert.match(trimmed.stdout, /task-watch <序号> 另查/);
	assert.match(trimmed.stdout, /T-1 \| 登录页改造 \| 进行中/);
	assert.match(trimmed.stdout, /T-2 \| 报表导出 \| 已完成/);
	// 实测形态：UUID 任务 id 压缩为 A:尾6 短引用；sessionTitle 命中标题列；sessionId 不外漏
	assert.match(trimmed.stdout, /A:b9b73a \| 冒烟C \| blocked/);
	assert.doesNotMatch(trimmed.stdout, /b2492fc7-5389-4b69-9c13-a2aeee839b1c/);
	assert.doesNotMatch(trimmed.stdout, /多余字段/);

	// --full：原始 JSON 透传
	const full = runScript(["task-list", "--full"], base);
	assert.equal(full.code, 0, full.stderr);
	assert.match(full.stdout, /多余字段/);

	// 非 JSON / 非对象数组形态 → fail-open 原样透传
	const jsonGarbage = path.join(dir, "garbage.txt");
	writeFileSync(jsonGarbage, "这不是 JSON");
	const garbage = runScript(["task-list"], { ...base, FAKE_JSON_FILE: jsonGarbage });
	assert.equal(garbage.code, 0, garbage.stderr);
	assert.match(garbage.stdout, /这不是 JSON/);

	const jsonDict = path.join(dir, "dict.json");
	writeFileSync(jsonDict, '{"foo": 1}');
	const dictOut = runScript(["task-list"], { ...base, FAKE_JSON_FILE: jsonDict });
	assert.equal(dictOut.code, 0, dictOut.stderr);
	assert.match(dictOut.stdout, /foo/);
});

test("ease-cli cli.py：fail-closed 边界（变更类不可路由 / 退役词不可路由 / 未知 flag / 钳位与值校验）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ease-cli-bound-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = makeFakeEaseCli(dir);
	const base = { EASE_CLI_BIN: fake };

	// 变更/凭据/退役类命令词不在派发表 → 一律 exit 2（结构保证：命令词只来自 BUILDERS）
	// self-heal 裸词不可路由（只有 self-heal-audit 只读面入表）
	for (const sub of ["create", "task-create", "answer", "pause", "resume", "cancel", "retry", "terminate", "choose", "ask", "init", "logout", "login", "/login", "/logout", "cleanup-run", "team-create", "project-create", "delegation", "issue", "task", "project", "team", "chat", "session", "dpms", "self-heal", "locate"]) {
		const r = runScript([sub], base);
		assert.equal(r.code, 2, `子命令 ${sub} 应不可路由（exit 2）`);
		assert.match(r.stderr, /未知子命令/);
	}
	// 旧 --wait 内置轮询已废除
	const oldWait = runScript(["task-messages", "123", "--wait", "90"], base);
	assert.equal(oldWait.code, 2);
	assert.match(oldWait.stderr, /未知 flag --wait/);

	// 未知 flag / 位置参数错位 / 缺参数
	assert.equal(runScript(["task-list", "--evil", "x"], base).code, 2);
	assert.match(runScript(["task-list", "--evil", "x"], base).stderr, /未知 flag --evil/);
	assert.equal(runScript(["status", "create"], base).code, 2); // 位置参数不能充当命令词
	assert.match(runScript(["status", "create"], base).stderr, /不接受位置参数/);
	assert.equal(runScript(["task-detail"], base).code, 2); // 任务 id 缺失
	assert.equal(runScript(["task-detail", "a", "b"], base).code, 2);
	assert.equal(runScript(["task-delegation-status"], base).code, 2); // delegationId 缺失
	assert.equal(runScript(["task-pending", "extra"], base).code, 2);
	assert.equal(runScript(["issue-recent"], base).code, 2); // --assignee 必填
	assert.match(runScript(["issue-recent"], base).stderr, /--assignee/);
	assert.equal(runScript(["repo-find"], base).code, 2);

	// --limit / --days / --since 钳位与非整数拒
	assert.equal(runScript(["task-messages", "1", "--limit", "0"], base).code, 2);
	assert.equal(runScript(["task-messages", "1", "--limit", "201"], base).code, 2);
	assert.equal(runScript(["task-messages", "1", "--limit", "abc"], base).code, 2);
	assert.equal(runScript(["task-messages", "1", "--limit"], base).code, 2); // 缺值
	assert.equal(runScript(["task-messages", "1", "--since", "-1"], base).code, 2);
	assert.equal(runScript(["task-messages", "1", "--since", "abc"], base).code, 2);
	assert.equal(runScript(["issue-recent", "--assignee", "z", "--days", "0"], base).code, 2);
	assert.equal(runScript(["issue-recent", "--assignee", "z", "--days", "366"], base).code, 2);

	// 值校验：空值 / 控制字符（argv 直传无注入面，此处防异常输入）
	assert.equal(runScript(["repo-find", ""], base).code, 2);
	assert.equal(runScript(["task-detail", "ab\ncd"], base).code, 2);
	assert.match(runScript(["task-detail", "ab\ncd"], base).stderr, /控制字符/);

	// help 族 → exit 0 打用法
	for (const args of [[], ["--help"], ["help"]]) {
		const r = runScript(args, base);
		assert.equal(r.code, 0, `args=${JSON.stringify(args)} 应 exit 0:${r.stderr}`);
		assert.match(r.stdout, /用法:/);
		assert.match(r.stdout, /只读查询/);
	}
});

test("ease-cli cli.py：退出码透传 + 二进制解析回退链", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-ease-cli-bin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = makeFakeEaseCli(dir);
	const pathDir = mkdtempSync(path.join(tmpdir(), "mpb-ease-cli-path-"));
	t.after(() => rmSync(pathDir, { recursive: true, force: true }));
	// PATH 候选：目录内放名为 ease-cli 的 fake（shutil.which 命中）
	const pathFake = path.join(pathDir, "ease-cli");
	writeFileSync(pathFake, "#!/bin/sh\necho PATH-HIT\nexit 0\n", { mode: 0o755 });
	const dead = path.join(dir, "dead-ease-cli"); // 不存在

	// 退出码透传（fake FAKE_EXIT=7 → 7）
	assert.equal(runScript(["status"], { EASE_CLI_BIN: fake, FAKE_EXIT: "7" }).code, 7);

	// EASE_CLI_BIN 死链 → 跳过 → PATH 命中（回退顺序：显式 → PATH → 候选清单）
	const viaPath = runScript(["status"], { EASE_CLI_BIN: dead, PATH: pathDir });
	assert.equal(viaPath.code, 0, `死链应跳过走 PATH:${viaPath.stderr}`);
	assert.match(viaPath.stdout, /PATH-HIT/);

	// 全候选失败：显式死链 + PATH 空 + EASE_CLI_FALLBACK 覆盖为死路径 → exit 1 + 探测清单
	const allDead = runScript(["status"], {
		EASE_CLI_BIN: dead,
		PATH: path.join(dir, "no-such-path-dir"),
		EASE_CLI_FALLBACK: dead,
	});
	assert.equal(allDead.code, 1);
	assert.match(allDead.stderr, /二进制未找到/);
	assert.match(allDead.stderr, /探测清单/);
	assert.match(allDead.stderr, /dead-ease-cli/);
});
