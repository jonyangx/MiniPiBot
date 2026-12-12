import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mutants } from "./session-mutants.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function runTest(sandbox, { file, name }) {
	const stateDir = mkdtempSync(path.join(sandbox, "state-"));
	const result = spawnSync(process.execPath, [
		"--experimental-strip-types", "--test", "--test-reporter=tap",
		`--test-name-pattern=^${escapePattern(name)}$`, file,
	], {
		cwd: sandbox,
		encoding: "utf8",
		env: { ...process.env, MINIPIBOT_TEST_SDK: "1", MINIPIBOT_STATE_DIR: stateDir },
		timeout: 30_000,
	});
	const output = (result.stdout ?? "").replaceAll("\r\n", "\n");
	const singleTest = /^# tests 1$/m.test(output) && /^# cancelled 0$/m.test(output)
		&& /^# skipped 0$/m.test(output) && /^# todo 0$/m.test(output);
	const testLine = new RegExp(`^ok \\d+ - ${escapePattern(name)}$`, "m");
	const diagnostics = [result.error?.message, output, result.stderr].filter(Boolean).join("\n");
	if (!result.error && !result.signal && singleTest) {
		if (result.status === 0 && testLine.test(output) && /^# pass 1$/m.test(output)) {
			return { status: "passed", diagnostics };
		}
		const failedLine = new RegExp(`^not ok \\d+ - ${escapePattern(name)}$`, "m");
		if (result.status === 1 && failedLine.test(output) && /^# fail 1$/m.test(output)
			&& /^\s+code: ['"]?ERR_ASSERTION['"]?$/m.test(output)) {
			return { status: "assertion failed", diagnostics };
		}
	}
	return { status: "invalid run", diagnostics };
}

function runMutationSuite(sandbox) {
	for (const entry of ["package.json", "deploy", "skills", "src", "test", "tools"]) {
		cpSync(path.join(root, entry), path.join(sandbox, entry), { recursive: true });
	}
	// A junction also works on Windows without developer mode.
	symlinkSync(path.join(root, "node_modules"), path.join(sandbox, "node_modules"), "junction");

	const tests = new Map(mutants.map(({ test }) => [`${test.file}:${test.name}`, test]));
	for (const test of tests.values()) {
		const result = runTest(sandbox, test);
		if (result.status !== "passed") throw new Error(`Baseline failed for ${test.name}\n${result.diagnostics}`);
	}
	console.log(`Baseline: ${tests.size} tests passed`);

	let killed = 0;
	let survived = 0;
	let invalid = 0;
	for (const mutant of mutants) {
		const file = path.join(sandbox, mutant.file);
		const source = readFileSync(file, "utf8");
		const first = source.indexOf(mutant.original);
		if (first === -1 || first !== source.lastIndexOf(mutant.original)) {
			console.error(`INVALID ${mutant.id} (${mutant.file} must contain exactly one match)`);
			invalid++;
			continue;
		}
		writeFileSync(file, source.replace(mutant.original, () => mutant.replacement));
		try {
			const result = runTest(sandbox, mutant.test);
			if (result.status === "assertion failed") {
				console.log(`KILLED ${mutant.id}`);
				killed++;
			} else if (result.status === "passed") {
				console.error(`SURVIVED ${mutant.id} (${mutant.test.name})`);
				survived++;
			} else {
				console.error(`INVALID ${mutant.id}\n${result.diagnostics}`);
				invalid++;
			}
		} finally {
			writeFileSync(file, source);
		}
	}
	console.log(`Mutants: ${killed} killed, ${survived} survived, ${invalid} invalid (${mutants.length} total)`);
	if (survived || invalid) process.exitCode = 1;
}

const sandbox = mkdtempSync(path.join(tmpdir(), "mpb-mutation-"));
try {
	runMutationSuite(sandbox);
} finally {
	rmSync(sandbox, { recursive: true, force: true });
}
