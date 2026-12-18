import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { safeOpenAsyncNoFollow } from "../src/infra/platform.ts";
import type { ProjectScan } from "./project-inspection.ts";

const execute = promisify(execFile);
const MAX_GIT_BYTES = 256 * 1024;
type Row = Record<string, unknown>;

async function git(scan: ProjectScan, args: string[], optional = false): Promise<string> {
	if (!scan.withinBudget()) return "";
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
	try {
		const { stdout } = await execute("git", [
			"--no-pager", "--no-optional-locks", "--literal-pathspecs",
			"-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
			"-c", "log.showSignature=false", "-c", "core.quotePath=false",
			...args,
		], {
			cwd: scan.root, env: {
				...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
				GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull,
			},
			signal: scan.signal, timeout: Math.max(1, Math.ceil(scan.deadline - performance.now())),
			maxBuffer: MAX_GIT_BYTES, windowsHide: true,
		});
		return stdout;
	} catch (error) {
		scan.signal?.throwIfAborted();
		const failure = error as { code?: string | number; killed?: boolean; stdout?: string };
		if (failure.code === "ENOENT") scan.notes.add("Git 不可用");
		else if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
			scan.notes.add("达到 Git 输出上限");
			return (failure.stdout ?? "").replace(/[^\0\n]*$/, "");
		} else if (failure.killed) scan.notes.add("Git 查询超时");
		else if (!optional) scan.notes.add("部分 Git 信息不可用");
		return "";
	}
}

async function metadataText(file: string): Promise<string> {
	const handle = await safeOpenAsyncNoFollow(file, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error();
		const buffer = Buffer.allocUnsafe(stat.size + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead !== stat.size) throw new Error();
		return buffer.subarray(0, bytesRead).toString("utf8").trim();
	} finally {
		await handle.close();
	}
}

async function localGitMetadata(root: string): Promise<string | undefined> {
	try {
		const marker = path.join(root, ".git");
		const stat = await lstat(marker);
		if (stat.isDirectory()) return marker;
		// A linked worktree has a .git file and a reciprocal gitdir record.
		const match = /^gitdir: (.+)$/.exec(await metadataText(marker));
		if (!match) return;
		const target = await realpath(path.resolve(root, match[1]!));
		if (path.basename(path.dirname(target)) !== "worktrees") return;
		const backlink = await metadataText(path.join(target, "gitdir"));
		if (await realpath(path.resolve(target, backlink)) === await realpath(marker)) return target;
	} catch {
		return;
	}
}

function records(output: string): string[] {
	return output.split("\0").slice(0, -1);
}

const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export async function inspectGit(scan: ProjectScan, scope: string, view: string, base?: string): Promise<Row[]> {
	if (!["summary", "status", "history", "diff", "conflicts"].includes(view)) throw new Error("Git 查询类型无效");
	if (base !== undefined && (view !== "diff" || typeof base !== "string" || !/^[\w][\w./~^-]{0,159}$/.test(base))) {
		throw new Error("base 仅用于 diff，必须是提交或引用名称");
	}
	for (let current = scope; current !== "."; current = path.posix.dirname(current)) {
		try {
			await scan.path(current);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const metadata = await localGitMetadata(scan.root);
	if (!metadata) {
		scan.notes.add("工作区根没有可识别的 Git 元数据");
		return [];
	}
	const top = (await git(scan, ["rev-parse", "--show-toplevel"])).trim();
	if (!top || await realpath(top).catch(() => "") !== scan.root) {
		if (view === "summary" && scan.notes.has("Git 不可用")) {
			const head = await metadataText(path.join(metadata, "HEAD")).catch(() => "");
			const branch = /^ref: refs\/heads\/([^\r\n]+)$/.exec(head)?.[1];
			const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ? head : null;
			if (branch || commit) return [{ kind: "branch", branch: branch ?? null, head: commit, source: ".git/HEAD" }];
		}
		scan.notes.add("Git 工作树与授权工作区根不一致或不可用");
		return [];
	}
	const rows: Row[] = [];
	const args = ["--", ...(scope === "." ? [] : [scope])];
	const allowed = (file: string) => scan.allows(file);
	if (view === "summary") {
		const branch = (await git(scan, ["symbolic-ref", "--quiet", "--short", "HEAD"], true)).trim();
		const head = (await git(scan, ["rev-parse", "--verify", "HEAD"], true)).trim();
		rows.push({ kind: "branch", branch: branch || null, head: head || null, source: "git symbolic-ref / rev-parse" });
	}
	if (view === "history") {
		const logged = await git(scan, ["log", "--max-count=500", "--format=%H%x09%aI", ...args], true);
		for (const line of logged.trim().split("\n").filter(Boolean)) {
			const [commit, date] = line.split("\t");
			rows.push({ kind: "commit", commit, date, source: "git log", scope });
		}
		if (!logged && !(await git(scan, ["rev-parse", "--verify", "HEAD"], true)).trim()) scan.notes.add("没有可查询的提交或历史不可用");
		if (rows.length === 500) scan.notes.add("Git 历史最多覆盖最近 500 条提交");
		return rows;
	}
	const conflicts = new Map<string, number[]>();
	const list = await git(scan, ["ls-files", "--stage", "-z", ...args]);
	const tracked: { mode: string; object: string; file: string }[] = [];
	for (const record of records(list)) {
		const match = /^(\d+) ([a-f0-9]+) ([0-3])\t([\s\S]+)$/.exec(record);
		if (!match) continue;
		const [, mode, object, stage, file] = match as unknown as [string, string, string, string, string];
		if (!allowed(file)) continue;
		if (stage === "0") tracked.push({ mode, object, file });
		else {
			const stages = conflicts.get(file) ?? [];
			stages.push(Number(stage));
			conflicts.set(file, stages);
		}
	}
	for (const [file, stages] of conflicts) rows.push({ kind: "conflict", file, stages, source: "git ls-files --stage" });
	if (view === "conflicts") return rows;

	const revision = (await git(scan, ["rev-parse", "--verify", "--end-of-options", `${base ?? "HEAD"}^{tree}`], true)).trim();
	if (base && !/^[a-f0-9]{40,64}$/.test(revision)) throw new Error("无法解析指定的 Git 基线");
	const tree = revision || ((await git(scan, ["rev-parse", "--show-object-format"])).trim() === "sha256"
		? createHash("sha256").update("tree 0\0").digest("hex") : emptyTree);
	const staged = records(await git(scan, ["diff-index", "--cached", "--name-status", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", tree, ...args]));
	for (let index = 0; index + 1 < staged.length; index += 2) {
		const [status, file] = [staged[index]!, staged[index + 1]!];
		if (allowed(file)) rows.push({ kind: base ? "baselineToIndex" : "staged", status, file, source: "git diff-index --cached" });
	}

	// Compare worktree bytes directly to indexed blobs. This avoids running repository-defined clean filters.
	const fileMode = (await git(scan, ["config", "--type=bool", "--get", "core.filemode"], true)).trim() === "true";
	let unknown = 0;
	for (const { file, mode, object } of tracked) {
		if (!scan.withinBudget()) { unknown++; break; }
		if (mode !== "100644" && mode !== "100755") { unknown++; continue; }
		let missing = false;
		const snapshot = await scan.read(file, () => { missing = true; });
		if (missing) {
			rows.push({ kind: "worktree", status: "D", file, source: "Git index + filesystem" });
			continue;
		}
		if (!snapshot) { unknown++; continue; }
		const { bytes } = snapshot;
		const hash = createHash(object.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
		const modeChanged = fileMode && Boolean(snapshot.mode & 0o100) !== (mode === "100755");
		if (hash !== object || modeChanged) {
			rows.push({ kind: "worktree", status: hash !== object ? "bytes_differ" : "mode_changed", file, modeChanged, source: "Git index + filesystem" });
		}
	}
	if (unknown) scan.notes.add("部分工作树文件未比较，可能包括过大文件、链接、子模块或超出预算");
	const others = records(await git(scan, ["ls-files", "--others", "--exclude-standard", "-z", ...args]));
	for (const file of others) if (allowed(file)) rows.push({ kind: "untracked", file, source: "git ls-files --others" });
	if (rows.some((row) => row.status === "bytes_differ")) scan.notes.add("工作树按原始字节比较，换行转换或 Git clean filter 可能导致差异");
	return rows;
}
