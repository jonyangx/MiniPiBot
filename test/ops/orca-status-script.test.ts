/**
 * BRD-044 B1：orca skill 全景查询脚本（skills/orca/scripts/orca-status）行为测试。
 * 经 ORCA_BIN 注入 fake orca CLI（固定 JSON 分发 + 调用日志），验证：
 * - 一条命令输出全景：runs 概要 + 当日/在途 tasks + workers 全景 + 桥状态；
 * - 头部「活跃 worker：N 个」判定行（非终态 worker 行数，agentWait 等待态算在途）；
 * - 全程只读：fake CLI 调用日志只含 run-list/task-list/worker-list（零变更命令调用）；
 * - 桥状态文件缺失降级明示可用部分（fail-open）；
 * - --json 形态程序消费；legacy 伪 run 默认跳过；用法错误/CLI 失败退出码。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isWindows, skipUnless } from "../helpers.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../../skills/orca/scripts/orca-status");
const REPO = path.resolve(import.meta.dirname, "../..");

let python3: string | null = null;
for (const cmd of ["python3", "python"]) {
	try {
		execFileSync(cmd, ["-c", "print(1)"], { stdio: "ignore" });
		python3 = cmd;
		break;
	} catch { /* 下一个候选 */ }
}

/** fake orca CLI：run-list/task-list/worker-list 固定分发；全部调用记入日志文件（零变更断言）。 */
function makeFakeOrca(dir: string): { bin: string; log: string } {
	const bin = path.join(dir, "fake-orca");
	const log = path.join(dir, "calls.log");
	const body = `#!/bin/sh
echo "$*" >> "${log}"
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
  TODAY=$(date +%Y-%m-%d)
  YESTERDAY=$(date -d yesterday +%Y-%m-%d 2>/dev/null || date -v-1d +%Y-%m-%d)
  case "$*" in
    *run_a*)
      cat <<JSON
{"ok":true,"result":{"tasks":[
  {"id":"t_run","status":"dispatched","created_at":"\${TODAY} 10:00:00","completed_at":null,"task_title":"A running task","spec":"spec R","result":null},
  {"id":"t_done","status":"completed","created_at":"\${TODAY} 02:51:27","completed_at":"\${TODAY}T03:05:59.308Z","task_title":"A done task","spec":"spec A","result":"result A"}]}}
JSON
      exit 0 ;;
    *run_b*)
      cat <<JSON
{"ok":true,"result":{"tasks":[
  {"id":"t_other_day","status":"completed","created_at":"\${YESTERDAY} 09:00:00","completed_at":"\${YESTERDAY}T02:00:00.000Z","task_title":"B done task","spec":"s","result":"r"}]}}
JSON
      exit 0 ;;
  esac
  echo '{"ok":false,"error":{"code":"unexpected","message":"no fake task-list"}}'
  exit 1
fi
if [ "$1" = "orchestration" ] && [ "$2" = "worker-list" ]; then
  cat <<'JSON'
{"ok":true,"result":{"workers":[
  {"dispatchId":"ctx_active","runId":"run_a","taskId":"t_run","workerState":"ready","dispatchStatus":"dispatched","terminalState":"active"},
  {"dispatchId":"ctx_agentwait","runId":"run_a","taskId":"t_run","workerState":"ready","dispatchStatus":"dispatched","terminalState":"active"},
  {"dispatchId":"ctx_done","runId":"run_b","taskId":"t_other_day","workerState":"succeeded","dispatchStatus":"succeeded","terminalState":"closed"}]}}
JSON
  exit 0
fi
echo '{"ok":false,"error":{"code":"unexpected","message":"no fake"}}'
exit 1
`;
	writeFileSync(bin, body, { mode: 0o755 });
	return { bin, log };
}

interface StatusJson {
	activeWorkers: number;
	runs: Array<{ id: string; objective: string }>;
	tasks: Array<{ id: string; status: string }>;
	workers: Array<{ dispatchId: string; active: boolean }>;
	bridge: Record<string, unknown>;
}

function runScript(args: string[], env: Record<string, string>): { stdout: string; stderr: string; code: number } {
	const r = spawnSync(python3!, [SCRIPT, ...args], {
		cwd: REPO, encoding: "utf8", timeout: 30_000,
		env: { ...process.env, TZ: "Asia/Shanghai", ...env },
	});
	return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.status ?? -1 };
}

test("orca-status：fake CLI 注入全链路（全景字段 + 活跃 worker 判定 + 零变更调用 + 桥缺失降级）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3（orca skill 脚本为 python3）") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-status-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.ok(existsSync(SCRIPT), "skill 脚本应在仓库 skills/orca/scripts/ 下");
	const fake = makeFakeOrca(dir);

	// 人类可读形态。
	const human = runScript(["--limit", "10"], { ORCA_BIN: fake.bin });
	assert.equal(human.code, 0, `脚本应 exit 0:${human.stderr}`);
	assert.match(human.stdout, /Orca 全景（数据截至 /, "头部全景行");
	assert.match(human.stdout, /● 活跃 worker：2 个（在途非终态;含 agentWait 等待态）/, "活跃 worker 判定行（agentWait 等待态算在途）");
	assert.match(human.stdout, /runs（2 个）/, "runs 概要（legacy 默认跳过）");
	assert.match(human.stdout, /■ run_a/, "run 行含 objective");
	assert.match(human.stdout, /tasks（当日 \+ 在途，共 2 个）/);
	assert.match(human.stdout, /▶ \[dispatched\]/, "在途任务收录（跨日期）");
	assert.match(human.stdout, /✓ \[completed/, "当日终态任务收录");
	assert.match(human.stdout, /workers（共 3，在途 2）/, "workers 全景");
	assert.match(human.stdout, /桥状态：状态文件缺失/, "桥状态文件缺失降级明示（fail-open 不阻塞）");

	// 零变更命令调用：fake CLI 调用日志只含 run-list/task-list/worker-list。
	const calls = ((): string[] => {
		const raw = readFileSync(fake.log, "utf8").trim();
		return raw ? raw.split("\n") : [];
	})();
	assert.ok(calls.length >= 3, "应至少调用 run-list/task-list/worker-list 三类");
	for (const c of calls) {
		assert.match(c, /^orchestration (run-list|task-list|worker-list)\b/, `只读调用：${c}`);
	}
	assert.ok(calls.some((c) => c.startsWith("orchestration run-list")), "调用过 run-list");
	assert.ok(calls.some((c) => c.startsWith("orchestration worker-list")), "调用过 worker-list");

	// --json 形态。
	const js = runScript(["--json", "--limit", "10"], { ORCA_BIN: fake.bin });
	assert.equal(js.code, 0, `--json 应 exit 0:${js.stderr}`);
	const doc = JSON.parse(js.stdout) as StatusJson;
	assert.equal(doc.activeWorkers, 2, "activeWorkers = 非终态 worker 数");
	assert.deepEqual(doc.runs.map((r) => r.id), ["run_a", "run_b"], "legacy 伪 run 默认跳过");
	assert.deepEqual(doc.workers.map((w) => w.dispatchId), ["ctx_active", "ctx_agentwait", "ctx_done"]);
	assert.equal(doc.workers.filter((w) => w.active).length, 2);
	assert.equal(doc.bridge.missing, true, "桥缺失在 JSON 中同样明示");

	// 用法错误 → exit 2；CLI 全失败 → exit 1。
	const bad = runScript(["--no-such-flag"], { ORCA_BIN: fake.bin });
	assert.equal(bad.code, 2);
	assert.match(bad.stderr, /用法错误/);
	const dead = path.join(dir, "fake-orca-dead");
	writeFileSync(dead, "#!/bin/sh\necho '{\"ok\":false,\"error\":{\"code\":\"runtime_unavailable\",\"message\":\"Orca 未运行\"}}'\nexit 1\n", { mode: 0o755 });
	const fail = runScript([], { ORCA_BIN: dead });
	assert.equal(fail.code, 1);
	assert.match(fail.stderr, /查询失败/);
});

test("orca-status：桥状态文件存在时输出句柄/健康/跟踪/待答（缺省 stateDir 读 orca-bridge.json）", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-status-bridge-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fake = makeFakeOrca(dir);
	// 注入 MINIPIBOT_STATE_DIR 指向带 orca-bridge.json 的临时目录。
	const stateDir = path.join(dir, "state");
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(path.join(stateDir, "orca-bridge.json"), JSON.stringify({
		terminalHandle: "term_bridge", seen: [], baselined: true,
		tracked: [{ dispatchId: "ctx_active" }], pendingAsks: [{ msgId: "msg_1" }],
		diag: { health: "running" },
	}));
	const js = runScript(["--json"], { ORCA_BIN: fake.bin, MINIPIBOT_STATE_DIR: stateDir });
	assert.equal(js.code, 0, `--json 应 exit 0:${js.stderr}`);
	const doc = JSON.parse(js.stdout) as StatusJson;
	assert.equal(doc.bridge.missing, false, "桥状态文件在位");
	assert.equal(doc.bridge.terminalHandle, "term_bridge");
	assert.equal(doc.bridge.health, "running");
	assert.equal(doc.bridge.trackedCount, 1);
	assert.equal(doc.bridge.pendingAsks, 1);
	const human = runScript([], { ORCA_BIN: fake.bin, MINIPIBOT_STATE_DIR: stateDir });
	assert.match(human.stdout, /桥状态：句柄 term_bridge · 健康 running · 跟踪在途 1 · 待答澄清 1/, "桥状态行含全部字段");
});

test("orca-status：-h 走 USAGE 常量（polyglot 守护同 orca-tasks）；未知参数 exit 2", { ...skipUnless(python3 !== null && !isWindows, "需要 python3") }, (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-orca-status-h-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// --help 不触 CLI（fake 不存在也 exit 0 打印用法）。
	const h = runScript(["--help"], {});
	assert.equal(h.code, 0);
	assert.match(h.stdout, /orca-status — Orca 全景一键只读查询/);
	assert.ok(!h.stdout.includes("'exec python3"), "-h 不得打出 polyglot 残片");
	// bash 直调（polyglot exec 重跑）。
	const sh = spawnSync("bash", [SCRIPT, "--help"], { cwd: REPO, encoding: "utf8", timeout: 30_000, env: { ...process.env } });
	assert.equal(sh.status, 0, `bash 直调 --help 应 exit 0:${sh.stderr}`);
	assert.match(sh.stdout, /orca-status — Orca 全景一键只读查询/);
});
