import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_LOG_BYTES, DEFAULT_LOG_FILES, MAX_LOG_BYTES, MAX_LOG_FILES, RotatingLogger } from "../../src/infra/logger.ts";

/** 记录布局：24(ISO) + 1(空格) + 6("[INFO]") + 1(空格) + message + 1(\n)。 */
const HEADER_LEN = 32;
const pad = (i: number): string => String(i).padStart(3, "0");

function newDir(sub = "logs"): string {
	return path.join(mkdtempSync(path.join(tmpdir(), "mpb-log-")), sub);
}

function listLogs(dir: string, fileName = "bot.log"): string[] {
	return readdirSync(dir)
		.filter((f) => f.startsWith(fileName))
		.sort();
}

function readLog(dir: string, fileName: string): string {
	return readFileSync(path.join(dir, fileName), "utf8");
}

function logMessages(content: string): string[] {
	return content
		.trimEnd()
		.split("\n")
		.map((l) => l.slice(-4));
}

interface ConsoleCapture {
	lines: string[];
	restore(): void;
}

function captureAll(): ConsoleCapture {
	const lines: string[] = [];
	const originals = { log: console.log, warn: console.warn, error: console.error };
	for (const m of ["log", "warn", "error"] as const) {
		console[m] = (...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		};
	}
	return {
		lines,
		restore(): void {
			Object.assign(console, originals);
		},
	};
}

test("defaults: 100 MiB per file, 10 files max (3 by default)", () => {
	assert.equal(MAX_LOG_BYTES, 100 * 1024 * 1024);
	assert.equal(DEFAULT_LOG_BYTES, MAX_LOG_BYTES);
	assert.equal(MAX_LOG_FILES, 10);
	assert.equal(DEFAULT_LOG_FILES, 3);
});

test("init validates maxFiles integer 1..10 and maxBytes (0, 100MiB]", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	const bad: Array<Parameters<RotatingLogger["init"]>[0]> = [
		{ dir, maxFiles: 0 },
		{ dir, maxFiles: 11 },
		{ dir, maxFiles: 2.5 },
		{ dir, maxBytes: 0 },
		{ dir, maxBytes: -1 },
		{ dir, maxBytes: 0.5 }, // 非整数：换行/编码都可能越过上限，必须拒绝
		{ dir, maxBytes: 1.5 },
		{ dir, maxBytes: MAX_LOG_BYTES + 1 },
		{ dir, maxBytes: Number.NaN },
		{ dir, level: "verbose" as never },
	];
	for (const opts of bad) {
		assert.throws(() => logger.init(opts), RangeError, `should reject ${JSON.stringify(opts)}`);
	}
	// 校验失败发生在副作用（mkdir/落盘）之前
	assert.ok(!existsSync(dir), "no directory created on validation failure");

	// 边界值接受：100 MiB 顶格、极小值（供测试）、整数边界 1 与 10
	const edge = new RotatingLogger();
	edge.init({ dir, fileName: "bot.log", maxBytes: MAX_LOG_BYTES, maxFiles: MAX_LOG_FILES, mirrorStdout: false });
	edge.close();
	const tiny = new RotatingLogger();
	tiny.init({ dir, fileName: "tiny.log", maxBytes: 64, maxFiles: 1, mirrorStdout: false });
	tiny.info("m001");
	tiny.close();
	assert.deepEqual(logMessages(readLog(dir, "tiny.log")), ["m001"]);
});

test("pre-init calls fall back to stdout only, no dir/file is created", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	const cap = captureAll();
	try {
		logger.info("pre-init hello");
		logger.debug("pre-init debug"); // 默认级别 info，过滤
		logger.error("pre-init boom");
	} finally {
		cap.restore();
	}
	assert.ok(cap.lines.some((l) => l.includes("[INFO] pre-init hello")), "info mirrored to stdout");
	assert.ok(cap.lines.some((l) => l.includes("[ERROR] pre-init boom")), "error mirrored to stdout");
	assert.ok(!cap.lines.some((l) => l.includes("pre-init debug")), "debug dropped at default level");
	assert.ok(!existsSync(dir), "no file logging before init");
});

test("level filter drops records below threshold", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 500, maxFiles: 3, level: "warn", mirrorStdout: false });
	try {
		logger.debug("msg-debug");
		logger.info("msg-info");
		logger.warn("msg-warn");
		logger.error("msg-error");
		const content = readLog(dir, "bot.log");
		assert.ok(content.includes("[WARN] msg-warn"));
		assert.ok(content.includes("[ERROR] msg-error"));
		assert.ok(!content.includes("msg-debug"));
		assert.ok(!content.includes("msg-info"));
	} finally {
		logger.close();
	}
});

test("rotation order: newest in base, .1/.2 hold successively older, oldest overwritten, cap total 3", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	// 记录 37B/条，maxBytes=148 恰好 4 条/文件，轮转位置完全确定
	logger.init({ dir, fileName: "bot.log", maxBytes: 148, maxFiles: 3, mirrorStdout: false });
	try {
		for (let i = 1; i <= 20; i++) logger.info(`m${pad(i)}`);
		const files = listLogs(dir);
		assert.deepEqual(files, ["bot.log", "bot.log.1", "bot.log.2"], "exactly maxFiles files kept");
		assert.deepEqual(logMessages(readLog(dir, "bot.log")), ["m017", "m018", "m019", "m020"]);
		assert.deepEqual(logMessages(readLog(dir, "bot.log.1")), ["m013", "m014", "m015", "m016"]);
		assert.deepEqual(logMessages(readLog(dir, "bot.log.2")), ["m009", "m010", "m011", "m012"]);
		// m001..m008 已被最旧位删除覆盖；每个文件不越上限（恰好顶满）
		for (const f of files) {
			assert.equal(statSync(path.join(dir, f)).size, 148, `${f} within cap`);
			assert.ok(!readLog(dir, f).includes("m008"));
		}
	} finally {
		logger.close();
	}
});

test("maxFiles=1 keeps a single file and never spawns .1", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 74, maxFiles: 1, mirrorStdout: false });
	try {
		for (let i = 1; i <= 7; i++) logger.info(`m${pad(i)}`);
		assert.deepEqual(listLogs(dir), ["bot.log"], "no .1 ever");
		assert.deepEqual(logMessages(readLog(dir, "bot.log")), ["m007"], "only newest retained (full file rotated before write)");
		assert.ok(statSync(path.join(dir, "bot.log")).size <= 74);
	} finally {
		logger.close();
	}
});

test("init prunes stale numbered files beyond maxFiles from a previous run", () => {
	const dir = newDir();
	mkdirSync(dir, { recursive: true }); // 模拟上一进程留下的目录与遗留编号文件
	writeFileSync(path.join(dir, "bot.log.2"), "stale-2\n");
	writeFileSync(path.join(dir, "bot.log.5"), "stale-5\n");
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 148, maxFiles: 1, mirrorStdout: false });
	try {
		logger.info("fresh");
		assert.deepEqual(listLogs(dir), ["bot.log"], "stale .2/.5 pruned");
		const content = readLog(dir, "bot.log");
		assert.ok(content.includes("fresh"));
		assert.ok(!content.includes("stale"));
	} finally {
		logger.close();
	}
});

test("restart appends to existing log and continues rotation seamlessly", () => {
	const dir = newDir();
	const a = new RotatingLogger();
	a.init({ dir, fileName: "bot.log", maxBytes: 148, maxFiles: 3, mirrorStdout: false });
	for (let i = 1; i <= 6; i++) a.info(`m${pad(i)}`); // base=m5..6, .1=m1..4
	a.close();

	const b = new RotatingLogger();
	b.init({ dir, fileName: "bot.log", maxBytes: 148, maxFiles: 3, mirrorStdout: false });
	try {
		assert.deepEqual(logMessages(readLog(dir, "bot.log")), ["m005", "m006"], "restart appends, no truncate");
		for (let i = 7; i <= 20; i++) b.info(`m${pad(i)}`);
		const files = listLogs(dir);
		assert.deepEqual(files, ["bot.log", "bot.log.1", "bot.log.2"]);
		assert.deepEqual(logMessages(readLog(dir, "bot.log")), ["m017", "m018", "m019", "m020"]);
		assert.deepEqual(logMessages(readLog(dir, "bot.log.1")), ["m013", "m014", "m015", "m016"]);
		assert.deepEqual(logMessages(readLog(dir, "bot.log.2")), ["m009", "m010", "m011", "m012"]);
		for (const f of files) assert.ok(statSync(path.join(dir, f)).size <= 148);
	} finally {
		b.close();
	}
});

test("oversized unicode record is truncated at codepoint boundary with explicit marker, file stays under cap", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 200, maxFiles: 3, mirrorStdout: false });
	try {
		logger.info("🎉".repeat(300)); // 每个 emoji 4 字节 → 1200B ≫ 200B
		const buf = readFileSync(path.join(dir, "bot.log"));
		assert.ok(buf.length > 150 && buf.length <= 200, `near-cap but bounded, got ${buf.length}`);
		const text = buf.toString("utf8");
		assert.ok(text.includes("[INFO]"));
		assert.match(text, / …\[truncated \d+ bytes\]\n$/, "explicit truncation marker at end of record");
		assert.ok(!text.includes("�"), "cut landed on a codepoint boundary, no replacement chars");

		// 后续写入继续受限：超限轮转后新记录落到全新 base
		logger.info("after");
		const buf2 = readFileSync(path.join(dir, "bot.log"));
		assert.ok(buf2.length <= 200);
		assert.ok(buf2.toString("utf8").includes("after"));
		assert.ok(listLogs(dir).length <= 3);
	} finally {
		logger.close();
	}
});

test("pathological tiny maxBytes still writes a bounded record with truncated marker", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 20, maxFiles: 1, mirrorStdout: false });
	try {
		logger.info("y".repeat(100)); // 头部 32B 已超过 20B → 退化最短记录
		const buf = readFileSync(path.join(dir, "bot.log"));
		assert.ok(buf.length <= 20, `degenerate record bounded, got ${buf.length}`);
		assert.ok(buf.toString("utf8").includes("[truncated]"));
	} finally {
		logger.close();
	}
});

test("record exactly maxBytes fits; the next record triggers rotation", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 40, maxFiles: 2, mirrorStdout: false });
	try {
		const exact = "x".repeat(40 - HEADER_LEN - 1); // +\n → 恰好 40B
		logger.info(exact);
		assert.equal(statSync(path.join(dir, "bot.log")).size, 40, "boundary record fits exactly");
		logger.info("y");
		assert.equal(statSync(path.join(dir, "bot.log")).size, HEADER_LEN + 1 + 1);
		assert.equal(statSync(path.join(dir, "bot.log.1")).size, 40);
	} finally {
		logger.close();
	}
});

test("init normalizes oversized managed files left by a previous run (restart regression)", () => {
	const dir = newDir();
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "bot.log"), "x".repeat(300)); // 超限的当前文件
	writeFileSync(path.join(dir, "bot.log.1"), "y".repeat(200)); // 超限的编号文件
	writeFileSync(path.join(dir, "bot.log.2"), "old-ok\n"); // 合规历史文件应保留
	const logger = new RotatingLogger();
	const cap = captureAll();
	logger.init({ dir, fileName: "bot.log", maxBytes: 148, maxFiles: 3, mirrorStdout: false });
	cap.restore();
	try {
		logger.info("m001");
		const files = listLogs(dir);
		for (const f of files) {
			assert.ok(statSync(path.join(dir, f)).size <= 148, `${f} within cap after restart, got ${statSync(path.join(dir, f)).size}`);
		}
		assert.ok(files.includes("bot.log.2"), "compliant history kept");
		assert.ok(!files.includes("bot.log.1"), "oversized numbered file dropped");
		assert.deepEqual(logMessages(readLog(dir, "bot.log")), ["m001"], "fresh current file, oversized one not rotated into .1");
		assert.ok(cap.lines.some((l) => l.includes("dropped oversized log")), "normalization reported to stderr");
	} finally {
		logger.close();
	}
});

test("close() stops file writes (stdout fallback), is idempotent, and init() can re-enable", () => {
	const dir = newDir();
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 500, maxFiles: 3, mirrorStdout: false });
	logger.info("before-close");
	const sizeBefore = statSync(path.join(dir, "bot.log")).size;
	logger.close();

	const cap = captureAll();
	try {
		logger.info("after-close"); // 不得抛错
	} finally {
		cap.restore();
	}
	assert.equal(statSync(path.join(dir, "bot.log")).size, sizeBefore, "no file growth after close");
	assert.ok(cap.lines.some((l) => l.includes("after-close")), "stdout fallback after close");
	logger.close(); // 幂等

	logger.init({ dir, fileName: "bot.log", maxBytes: 500, maxFiles: 3, mirrorStdout: false });
	try {
		logger.info("reopened");
		assert.ok(readLog(dir, "bot.log").includes("reopened"), "init after close re-enables file logging");
	} finally {
		logger.close();
	}
});

test("failed rotation truncates the current file instead of growing past the cap", (t) => {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		t.skip("read-only dir simulation is ineffective when running as root");
		return;
	}
	const dir = newDir();
	const logger = new RotatingLogger();
	logger.init({ dir, fileName: "bot.log", maxBytes: 74, maxFiles: 2, mirrorStdout: false });
	try {
		for (let i = 1; i <= 2; i++) logger.info(`m${pad(i)}`); // base 满 74B
		chmodSync(dir, 0o555); // rename/rm 需要目录写权限 → 轮转必败
		const cap = captureAll();
		try {
			logger.info("m003"); // 截断兜底后仍须落盘，且不越上限
		} finally {
			cap.restore();
			chmodSync(dir, 0o755);
		}
		assert.ok(cap.lines.some((l) => l.includes("[logger] rotate failed")), "rotation failure reported, not swallowed");
		const size = statSync(path.join(dir, "bot.log")).size;
		assert.ok(size <= 74, `bounded after failed rotation, got ${size}`);
		assert.ok(readLog(dir, "bot.log").includes("m003"), "record preserved via truncate fallback");
		assert.ok(listLogs(dir).length <= 2);
	} finally {
		try {
			chmodSync(dir, 0o755);
		} catch {
			/* ignore */
		}
		logger.close();
	}
});
