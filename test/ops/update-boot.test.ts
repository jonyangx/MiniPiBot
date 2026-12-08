import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { currentRuntime } from "../../src/infra/sdk.ts";
import { activateRuntimePointer, stageRuntimePointer } from "../../src/ops/pi-runtime.ts";
import { newUpdateTransaction, readPendingUpdateBoot, writeUpdateTransaction } from "../../src/ops/update-recovery.ts";

test("the source service entry rolls back an update that fails before loading its runtime", (t) => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "minipibot-update-boot-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "runtime");
	const old = path.join(root, "releases", "release-before");
	const updated = path.join(root, "releases", "release-after");
	for (const release of [old, updated]) fs.mkdirSync(release, { recursive: true });
	const pointer = path.join(root, ".test-next");
	const activate = (release: string) => {
		stageRuntimePointer(root, release, pointer);
		activateRuntimePointer(root, pointer);
	};
	activate(old);
	const tx = newUpdateTransaction(dir, dir, "old", "new");
	activate(updated);
	writeUpdateTransaction(dir, { ...tx, phase: "awaiting_boot", runtimeMayHaveChanged: true });
	fs.writeFileSync(path.join(dir, "config.json"), "{ broken config");
	const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
	const env = { ...process.env, MINIPIBOT_STATE_DIR: dir, MINIPIBOT_REPO_DIR: dir, MINIPIBOT_WECOM_ENABLED: "0" };
	assert.throws(() => execFileSync(process.execPath, ["--experimental-strip-types", entry], {
		env, encoding: "utf8", stdio: "pipe", timeout: 10_000,
	}), (error) => (error as { status?: number }).status === 1);
	assert.equal(currentRuntime(dir), old);
	assert.deepEqual(readPendingUpdateBoot(dir), { id: tx.id, status: "rolled_back" });
});
