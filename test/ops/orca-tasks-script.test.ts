/**
 * orca skill 查询脚本（skills/orca/scripts/orca-tasks）行为测试：
 * 经 ORCA_BIN 注入 fake orca CLI（固定 JSON 分发），验证日期过滤（naive 本地 created_at）、
 * 状态别名映射（running/done/异常/cancelled）、多 run 遍历、legacy 跳过、默认今天、用法错误退出码。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../../skills/orca/scripts/orca-tasks");
const REPO = path.resolve(import.meta.dirname, "../..");

let python3: string | null = null;
for (const cmd of ["python3", "python"]) {
	try {
		execFileSync(cmd, ["-c", "print(1)"], { stdio: "ignore" });
		python3 = cmd;
		break;
	} catch { /* 下一个候选 */ }
}

/** fake orca CLI：run-list 固定三 run（含 legacy）；task-list 按 --run id 分发固定任务行。 */
function makeFakeOrca(dir: string): string {
	const bin = path.join(dir, "fake-orca");
	const body = `#!/bin/sh
if [ "$1" = "orchestration" ] && [ "$2" = "run-list" ]; then
  cat <<'JSON'
{"ok":true,"result":{"runs":[
  {"id":"run_a","objective":"run A objective"},
  {"id":"run_legacy_local","objective":"legacy orchestration state"},
  {"id":"run_b","objective":"run B objective"}]}}
JSON
  exit 0
fi
if [ "$1" = "orchestration" ] && [ "$2" = "task-list" ]; then
  case "$*" in
    *run_a*)
      cat <<'JSON'
{"ok":true,"result":{"tasks":[
  {"id":"t_done","status":"completed","created_at":"2026-11-26 02:51:27","completed_at":"2026-11-26T03:05:59.308Z","task_title":"A done task","spec":"spec A","result":"result A"},
  {"id":"t_run","status":"dispatched","created_at":"2026-11-26 10:00:00","completed_at":null,"task_title":"A running task","spec":"spec R","result":null},
  {"id":"t_fail","status":"failed","created_at":"2026-11-26 12:00:00","completed_at":"2026-11-26T04:30:00.000Z","task_title":"A failed task","spec":"spec F","result":"boom"}]}}
JSON
      exit 0 ;;
    *run_b*)
      cat <<'JSON'
{"ok":true,"result":{"tasks":[
  {"id":"t_other_day","status":"completed","created_at":"2026-12-25 09:00:00","completed_at":"2026-12-25T02:00:00.000Z","task_title":"B done task","spec":"s","result":"r"},
  {"id":"t_cancel","status":"cancelled","created_at":"2026-11-26 08:00:00","completed_at":null,"task_title":"B cancelled task","spec":"s","result":null},
  {"id":"t_utcnight","status":"dispatched","created_at":"2026-11-26 18:30:00","completed_at":null,"task_title":"B late-UTC task","spec":"s","result":null}]}}
JSON
      exit 0 ;;
  esac
  echo '{"ok":false,"error":{"code":"unexpected","message":"no fake task-list"}}'
  exit 1
fi
echo '{"ok":false,"error":{"code":"unexpected","message":"no fake"}}'
exit 1
`;
	writeFileSync(bin, body, { mode: 0o755 });
	return bin;
}

interface JsonDoc { date: string; status: string; runs: Array<{ id: string; tasks: Array<{ id: string; status: string; created_at?: string; completed_at?: string }> }> }

function runScript(args: string[], env: Record<string, string>): { stdout: string; stderr: string; code: number } {
	// spawnSync 而非 execFileSync：后者成功时丢弃 stderr，而脚本 exit 0 也可能带 warn。
	// TZ 钉 Asia/Shanghai：created_at naive 为 UTC（2026-12-21 对抗评审 M1），本地日过滤
	// 依赖机器时区，测试期望值必须时区确定。
	const r = spawnSync(python3!, [SCRIPT, ...args], {
		cwd: REPO, encoding: "utf8", timeout: 30_000,
		env: { ...process.env, TZ: "Asia/Shanghai", ...env },
	});
	return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1 };
}

test("orca-tasks：fake CLI 注入全链路（日期/状态/多 run/legacy/默认今天）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3（orca skill 脚本为 python3）") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-tasks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.ok(existsSync(SCRIPT), "skill 脚本应在仓库 skills/orca/scripts/ 下");
	const fake = makeFakeOrca(dir);

	const jsonRun = (args: string[]): JsonDoc => {
		const r = runScript(args, { ORCA_BIN: fake });
		assert.equal(r.code, 0, `脚本应 exit 0:${r.stderr}`);
		return JSON.parse(r.stdout) as JsonDoc;
	};

	// 指定日期 + running：只有 run_a 的在途任务（11-26 10:00 UTC → 本地 18:00，仍在 11-26）
	const running = jsonRun(["--date", "2026-11-26", "--status", "running", "--json"]);
	assert.deepEqual(running.runs.map((r) => r.id), ["run_a"]);
	assert.deepEqual(running.runs[0]!.tasks.map((x) => x.id), ["t_run"]);

	// done 别名：completed 命中、cancelled 不混入、他日任务（12-25）被日期滤掉
	const done = jsonRun(["--date", "2026-11-26", "--status", "done", "--json"]);
	assert.deepEqual(done.runs[0]!.tasks.map((x) => x.id), ["t_done"]);

	// 「异常」别名 → failed
	const failed = jsonRun(["--date", "2026-11-26", "--status", "异常", "--json"]);
	assert.deepEqual(failed.runs[0]!.tasks.map((x) => x.id), ["t_fail"]);

	// --date all 跨 run 遍历（run_b 命中）且 legacy 伪 run 默认跳过
	const cancelled = jsonRun(["--date", "all", "--status", "cancelled", "--json"]);
	assert.deepEqual(cancelled.runs.map((r) => r.id), ["run_b"]);

	// M1 回归（对抗评审 2026-12-21）：naive created_at 是 UTC 无标记——UTC 深夜
	// 18:30（本地 11-27 02:30）必须归次一本地日，且不落在 11-26。
	const utcNight = jsonRun(["--date", "2026-11-27", "--status", "running", "--json"]);
	assert.deepEqual(utcNight.runs.map((r) => r.id), ["run_b"]);
	assert.deepEqual(utcNight.runs[0]!.tasks.map((x) => x.id), ["t_utcnight"]);
	const notOnPrevDay = jsonRun(["--date", "2026-11-26", "--status", "running", "--json"]);
	assert.ok(!notOnPrevDay.runs.some((r) => r.tasks.some((x) => x.id === "t_utcnight")), "UTC 深夜任务不得误归前一本地日");

	// M1 渲染回归：created naive 显示转本地（02:51 UTC → 本地 10:51），与
	// completed 同钟——单行时长不再虚增一个时差。
	const rendered = runScript(["--date", "2026-11-26", "--status", "done"], { ORCA_BIN: fake });
	assert.ok(rendered.stdout.includes("11-26 10:51 → 完成 11-26 11:05"), `created/completed 应同钟渲染:${rendered.stdout}`);

	// 默认 --date today：固定数据全为旧日期 → 零匹配（人类可读提示）
	const today = runScript(["--status", "all"], { ORCA_BIN: fake });
	assert.equal(today.code, 0);
	assert.match(today.stdout, /无匹配任务/);

	// legacy run 只有 --include-legacy 才进查询（其 task-list 在 fake 中报错 → stderr 跳过说明）
	const legacy = runScript(["--date", "all", "--status", "all", "--include-legacy"], { ORCA_BIN: fake });
	assert.match(legacy.stderr, /run_legacy_local/);
	const noLegacy = runScript(["--date", "all", "--status", "all"], { ORCA_BIN: fake });
	assert.ok(!noLegacy.stderr.includes("run_legacy_local"), "默认不查 legacy run");

	// 用法错误 → exit 2 且给可读原因
	const bad = runScript(["--date", "2026/1/1"], { ORCA_BIN: fake });
	assert.equal(bad.code, 2);
	assert.match(bad.stderr, /--date 仅接受/);
});

test("orca-tasks：bash 直调 polyglot 守护 + -h 走 USAGE 常量（对抗评审 M5 回归 2026-12-21）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-tasks-pg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = makeFakeOrca(dir);
	const baseEnv = { ...process.env, TZ: "Asia/Shanghai", ORCA_BIN: fake };

	// bash 直调（不经 shebang）：line 2 polyglot exec 重跑 python3，行为与直跑一致。
	// 修复前 bash 把 docstring 当命令执行、以用法错退出码收场（撞 exit 2 语义）。
	const sh = spawnSync("bash", [SCRIPT, "--date", "2026-11-27", "--status", "running", "--json"], {
		cwd: REPO, encoding: "utf8", timeout: 30_000, env: baseEnv,
	});
	assert.equal(sh.status, 0, `bash 直调应 exit 0:${sh.stderr}`);
	const doc = JSON.parse(sh.stdout) as JsonDoc;
	assert.deepEqual(doc.runs[0]?.tasks.map((x) => x.id), ["t_utcnight"]);

	// -h 打印用法文档而非 polyglot 残片——polyglot 行是模块首个语句（__doc__ 被它
	// 占据），print(__doc__) 只会打出 'exec …（orca-help 修复前实况），用法文本必须
	// 走显式 USAGE 常量。
	for (const argv of [[python3!, SCRIPT, "--help"], ["bash", SCRIPT, "--help"]]) {
		const h = spawnSync(argv[0]!, argv.slice(1), {
			cwd: REPO, encoding: "utf8", timeout: 30_000, env: baseEnv,
		});
		assert.equal(h.status, 0, `${argv[0]} --help 应 exit 0:${h.stderr}`);
		assert.match(h.stdout, /用法:\n {2}orca-tasks \[--date/);
		assert.ok(!h.stdout.includes("'exec python3"), "-h 不得打出 polyglot 残片");
	}
});

test("orca-tasks：CLI 全失败给可读原因并 exit 1", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-tasks-err-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = path.join(dir, "fake-orca-dead");
	writeFileSync(bin, "#!/bin/sh\necho '{\"ok\":false,\"error\":{\"code\":\"runtime_unavailable\",\"message\":\"Orca 未运行\"}}'\nexit 1\n", { mode: 0o755 });
	const r = runScript([], { ORCA_BIN: bin });
	assert.equal(r.code, 1);
	assert.match(r.stderr, /查询失败/);
	assert.match(r.stderr, /runtime_unavailable/);
});
