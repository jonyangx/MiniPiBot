import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/config/config.ts";
import { MAX_LOG_BYTES } from "../../src/infra/logger.ts";

const KNOBS = [
	"MINIPIBOT_STATE_DIR",
	"MINIPIBOT_LOG_MAX_BYTES",
	"MINIPIBOT_LOG_FILES",
	"MINIPIBOT_TMP_CLEANUP",
	"MINIPIBOT_TMP_CLEANUP_DAYS",
	"MINIPIBOT_TMP_CLEANUP_HOUR",
];

test("log rotation and temp cleanup knobs parse, clamp, and validate", (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "mpb-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const saved = Object.fromEntries(KNOBS.map((k) => [k, process.env[k]]));
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});
	for (const knob of KNOBS) delete process.env[knob];
	process.env.MINIPIBOT_STATE_DIR = dir;

	const defaults = loadConfig();
	assert.equal(defaults.logMaxBytes, MAX_LOG_BYTES);
	assert.equal(defaults.logFiles, 3);
	assert.deepEqual(defaults.tmpCleanup, { enabled: true, olderThanDays: 3, hour: 4 });

	process.env.MINIPIBOT_LOG_MAX_BYTES = String(MAX_LOG_BYTES + 1);
	assert.equal(loadConfig().logMaxBytes, MAX_LOG_BYTES, "超过硬顶回落 100 MiB");
	process.env.MINIPIBOT_LOG_MAX_BYTES = "1048576";
	assert.equal(loadConfig().logMaxBytes, 1048576);
	process.env.MINIPIBOT_LOG_FILES = "7";
	assert.equal(loadConfig().logFiles, 7);
	process.env.MINIPIBOT_LOG_FILES = "11";
	assert.throws(() => loadConfig(), /MINIPIBOT_LOG_FILES/);
	process.env.MINIPIBOT_LOG_FILES = "3";
	process.env.MINIPIBOT_TMP_CLEANUP = "0";
	assert.equal(loadConfig().tmpCleanup.enabled, false);
	delete process.env.MINIPIBOT_TMP_CLEANUP;
	process.env.MINIPIBOT_TMP_CLEANUP_DAYS = "0";
	assert.throws(() => loadConfig(), /MINIPIBOT_TMP_CLEANUP_DAYS/);
	delete process.env.MINIPIBOT_TMP_CLEANUP_DAYS;
	process.env.MINIPIBOT_TMP_CLEANUP_HOUR = "24";
	assert.throws(() => loadConfig(), /MINIPIBOT_TMP_CLEANUP_HOUR/);
	process.env.MINIPIBOT_TMP_CLEANUP_HOUR = "23";
	assert.equal(loadConfig().tmpCleanup.hour, 23);
});
