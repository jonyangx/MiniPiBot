import { constants } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { safeOpenAsyncNoFollow } from "../src/infra/platform.ts";
import { redactText } from "../src/infra/redact.ts";
import { containsPath } from "../src/infra/workspaces.ts";
import { inspectGit } from "./project-git.ts";
import { isSensitivePath } from "./workspace-state.ts";

export const PROJECT_TOOL_NAMES = ["project_inspect", "git_inspect", "repo_map", "symbol_search"] as const;
const MAX_ENTRIES = 1800;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_READ_FILES = 400;
const MAX_ROWS = 1500;
const MAX_RESULT_BYTES = 16 * 1024;
const SKIP = new Set([".git", ".svn", "node_modules", "vendor", ".venv", "venv", "__pycache__", "dist", "build", "target", "coverage", ".next", ".cache", "out", ".gradle", ".turbo"]);
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs|cpp|cc|c|h|hpp|vue|svelte)$/i;
const TEST = /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)|(?:^|[._/-])(?:test|spec)(?:[._/-]|$)/i;
const ENTRY = /(?:^|\/)(?:index|main|app|server|mod|lib|__main__)\.[\w]+$/i;
const MANIFEST = /^(?:package\.json|pyproject\.toml|requirements[^/]*\.txt|go\.mod|Cargo\.toml|pom\.xml|(?:settings|build)\.gradle(?:\.kts)?|Makefile|CMakeLists\.txt|deno\.jsonc?|tsconfig\.json|pnpm-workspace\.yaml|Package\.swift)$/i;
const LOCKS: Record<string, string> = {
	"package-lock.json": "npm", "npm-shrinkwrap.json": "npm", "pnpm-lock.yaml": "pnpm",
	"yarn.lock": "yarn", "bun.lock": "bun", "bun.lockb": "bun", "uv.lock": "uv",
	"poetry.lock": "Poetry", "Pipfile.lock": "Pipenv", "Cargo.lock": "Cargo", "go.sum": "Go modules",
};
const DOC = /^(?:readme(?:\.[\w-]+)?|contributing(?:\.[\w-]+)?)$/i;
type Row = Record<string, unknown>;
type Inputs = { path?: string; offset?: number; limit?: number; symbol?: string; view?: string; base?: string };

export function projectPathAllowed(relative: string, patterns: readonly string[]): boolean {
	return relative.length <= 512 && !/[\x00-\x1f\x7f\\:]/u.test(relative)
		&& !relative.split("/").some((part) => part === ".." || SKIP.has(part.toLowerCase()))
		&& !isSensitivePath(relative, patterns);
}

export class ProjectScan {
	readonly notes = new Set<string>();
	readonly root: string;
	readonly patterns: readonly string[];
	readonly signal?: AbortSignal;
	readonly deadline = performance.now() + 2500;
	entries = 0;
	filesRead = 0;
	bytesRead = 0;

	constructor(root: string, patterns: readonly string[], signal?: AbortSignal) {
		this.root = root;
		this.patterns = patterns;
		this.signal = signal;
	}

	withinBudget(): boolean {
		this.signal?.throwIfAborted();
		if (performance.now() <= this.deadline) return true;
		this.notes.add("达到扫描时间上限");
		return false;
	}

	allows(relative: string): boolean {
		return projectPathAllowed(relative, this.patterns);
	}

	async path(relative: string): Promise<string> {
		if (!this.allows(relative)) throw new Error("路径不在可检索范围内");
		const full = path.resolve(this.root, relative);
		if (!containsPath(this.root, full)) throw new Error("路径不在可检索范围内");
		let current = this.root;
		for (const part of relative.split("/").filter((item) => item && item !== ".")) {
			current = path.join(current, part);
			if ((await lstat(current)).isSymbolicLink()) throw new Error("不检索符号链接");
		}
		const canonical = await realpath(full);
		if (!containsPath(this.root, canonical) || !this.allows(path.relative(this.root, canonical).split(path.sep).join("/"))) {
			throw new Error("路径不在可检索范围内");
		}
		return full;
	}

	async read(relative: string, onMissing?: () => void): Promise<{ bytes: Buffer; mode: number } | undefined> {
		if (!this.withinBudget()) return;
		if (this.filesRead >= MAX_READ_FILES || this.bytesRead >= MAX_READ_BYTES) {
			this.notes.add("达到文件读取预算");
			return;
		}
		try {
			const full = await this.path(relative);
			if (!(await lstat(full)).isFile()) return;
			const handle = await safeOpenAsyncNoFollow(full, constants.O_RDONLY | constants.O_NONBLOCK);
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.nlink !== 1) return;
				if (stat.size > MAX_FILE_BYTES || stat.size > MAX_READ_BYTES - this.bytesRead) {
					this.notes.add("跳过过大或超过剩余读取预算的文件");
					return;
				}
				const buffer = Buffer.allocUnsafe(stat.size);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
				this.filesRead++;
				this.bytesRead += bytesRead;
				const current = await handle.stat();
				if (bytesRead !== stat.size || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) {
					this.notes.add("跳过读取期间变化的文件");
					return;
				}
				return { bytes: buffer, mode: current.mode };
			} finally {
				await handle.close();
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") onMissing?.();
			else this.notes.add("部分文件不可读取");
		}
	}

	async files(scope: string): Promise<string[]> {
		const checked = await this.path(scope);
		const stat = await lstat(checked);
		if (stat.isFile() && stat.nlink === 1) return [scope];
		if (!stat.isDirectory()) throw new Error("请选择普通文件或目录");
		const queue = [scope];
		const files: string[] = [];
		for (let index = 0; index < queue.length && this.withinBudget(); index++) {
			try {
				const folder = queue[index]!;
				const dir = await opendir(await this.path(folder));
				const children: string[] = [];
				for await (const entry of dir) {
					if (this.entries === MAX_ENTRIES) {
						this.notes.add("达到目录项扫描上限");
						break;
					}
					this.entries++;
					if (!this.withinBudget()) break;
					const relative = folder === "." ? entry.name : folder + "/" + entry.name;
					if (!projectPathAllowed(relative, this.patterns)) continue;
					if (entry.isDirectory()) children.push(relative);
					if (entry.isFile()) files.push(relative);
				}
				queue.push(...children.sort());
			} catch {
				this.notes.add("部分目录不可读取");
			}
			if (this.notes.has("达到目录项扫描上限")) break;
		}
		return files.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b, "en"));
	}
}

function evidence(source: string, kind: string, value: unknown): Row {
	return { kind, directory: path.posix.dirname(source), source, value };
}

function strings(value: unknown, depth = 0): string[] {
	if (typeof value === "string") return [value.slice(0, 160)];
	if (!value || typeof value !== "object" || depth >= 3) return [];
	const found: string[] = [];
	for (const child of Object.values(value).slice(0, 20)) {
		found.push(...strings(child, depth + 1));
		if (found.length >= 20) break;
	}
	return found.slice(0, 20);
}

function packageRows(scan: ProjectScan, file: string, text: string): Row[] {
	try {
		const pkg = JSON.parse(text);
		if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error();
		const rows = [evidence(file, "stack", "Node.js")];
		if (typeof pkg.packageManager === "string") rows.push(evidence(file, "packageManager", pkg.packageManager.slice(0, 100)));
		for (const field of ["main", "module", "types", "bin", "exports"]) {
			for (const value of strings(pkg[field]).filter((item) => scan.allows(item) && !path.posix.isAbsolute(item))) {
				rows.push(evidence(file, "entryCandidate", { field, value }));
			}
		}
		if (pkg.workspaces) rows.push(evidence(file, "workspaces", strings(pkg.workspaces.packages ?? pkg.workspaces)));
		if (pkg.scripts && typeof pkg.scripts === "object") {
			for (const script of Object.keys(pkg.scripts).filter((key) => /^(?:build|test|lint|check|typecheck)(?:[:.-][\w:.-]+)?$/.test(key)).slice(0, 20)) {
				rows.push(evidence(file, "commandCandidate", {
					script, commands: ["npm", "pnpm", "yarn", "bun"].map((manager) => `${manager} run ${script}`),
					selectUsing: "同目录或上级工作区的包管理器证据",
				}));
			}
		}
		return rows;
	} catch {
		scan.notes.add("部分 package.json 无法解析");
		return [];
	}
}

const STACKS: Record<string, [string, string, string[]]> = {
	"pyproject.toml": ["Python", "pyproject.toml", ["python -m build"]],
	"requirements.txt": ["Python", "pip", []],
	"go.mod": ["Go", "Go modules", ["go build ./...", "go test ./..."]],
	"Cargo.toml": ["Rust", "Cargo", ["cargo build", "cargo test"]],
	"pom.xml": ["JVM", "Maven", ["mvn package", "mvn test"]],
	"build.gradle": ["JVM", "Gradle", ["gradle build", "gradle test"]],
	"build.gradle.kts": ["JVM", "Gradle", ["gradle build", "gradle test"]],
	"Package.swift": ["Swift", "SwiftPM", ["swift build", "swift test"]],
	"tsconfig.json": ["TypeScript", "", []],
	"pnpm-workspace.yaml": ["Node.js", "pnpm", []],
	"deno.json": ["TypeScript/JavaScript", "Deno", ["deno test"]],
	"deno.jsonc": ["TypeScript/JavaScript", "Deno", ["deno test"]],
	"CMakeLists.txt": ["C/C++", "CMake", []],
};

async function inspect(scan: ProjectScan, files: string[], scope: string): Promise<Row[]> {
	const rules = new Set<string>();
	const rows: Row[] = [];
	for (let directory = path.posix.dirname(scope); directory !== "."; directory = path.posix.dirname(directory)) {
		rules.add(directory + "/AGENTS.md");
	}
	rules.add("AGENTS.md");
	for (const file of files) if (path.posix.basename(file) === "AGENTS.md") rules.add(file);
	for (const file of rules) {
		if (projectPathAllowed(file, scan.patterns) && await scan.read(file)) {
			rows.push(evidence(file, "instructions", { scope: path.posix.dirname(file), appliesTo: "该目录及其子目录" }));
		}
	}
	const candidates = new Set(files);
	if (scope !== ".") {
		const contextFiles = ["package.json", "pyproject.toml", "go.mod", "Cargo.toml", "pom.xml", "Makefile",
			"build.gradle", "build.gradle.kts", "pnpm-workspace.yaml", "README.md", ...Object.keys(LOCKS)];
		const start = (await lstat(await scan.path(scope))).isDirectory() ? scope : path.posix.dirname(scope);
		for (let directory = start; scan.withinBudget(); directory = path.posix.dirname(directory)) {
			for (const name of contextFiles) {
				const file = path.posix.join(directory, name);
				if (candidates.has(file) || !scan.allows(file)) continue;
				try {
					if ((await lstat(await scan.path(file))).isFile()) candidates.add(file);
				} catch { /* Missing optional ancestor evidence. */ }
			}
			if (directory === ".") break;
		}
	}
	for (const file of candidates) {
		if (!scan.withinBudget() || rows.length >= MAX_ROWS) {
			if (rows.length >= MAX_ROWS) scan.notes.add("达到摘要条数上限");
			break;
		}
		const name = path.posix.basename(file);
		if (Object.hasOwn(LOCKS, name)) {
			// Verify that the evidence still exists and does not resolve through a link.
			try {
				const stat = await lstat(await scan.path(file));
				if (stat.isFile() && stat.nlink === 1) rows.push(evidence(file, "packageManager", LOCKS[name]));
			} catch { scan.notes.add("部分锁文件不可读取"); }
			continue;
		}
		if (!MANIFEST.test(name) && !DOC.test(name)) continue;
		const body = (await scan.read(file))?.bytes.toString("utf8");
		if (body === undefined) continue;
		if (name === "package.json") rows.push(...packageRows(scan, file, body));
		else if (DOC.test(name)) {
			rows.push(evidence(file, "projectDocument", body.split("\n").flatMap((line, index) =>
				/^#{1,4}\s+/.test(line) ? [{ line: index + 1, heading: line.slice(0, 140) }] : []).slice(0, 8)));
		} else if (Object.hasOwn(STACKS, name)) {
			const [stack, manager, commands] = STACKS[name]!;
			rows.push(evidence(file, "stack", stack));
			if (manager) rows.push(evidence(file, "packageManager", manager));
			for (const command of commands) rows.push(evidence(file, "commandCandidate", command));
			if (name === "pyproject.toml" && /^\[tool\.pytest(?:\.[\w.]+)?\]/m.test(body)) {
				rows.push(evidence(file, "commandCandidate", "python -m pytest"));
			}
		} else if (name === "Makefile") {
			for (const target of ["build", "test", "check"]) {
				if (body.split("\n").some((line) => line.startsWith(target + ":"))) rows.push(evidence(file, "commandCandidate", "make " + target));
			}
		} else rows.push(evidence(file, "manifest", name));
	}
	return rows;
}

async function repoMap(scan: ProjectScan, files: string[]): Promise<Row[]> {
	const directories = new Set<string>();
	const structure: Row[] = [];
	const dependencies: Row[] = [];
	for (const file of files) {
		if (!scan.withinBudget()) break;
		if (!SOURCE.test(file)) continue;
		const directory = path.posix.dirname(file);
		const isTest = TEST.test(file);
		if (!directories.has(directory)) {
			directories.add(directory);
			structure.push(evidence(file, "directoryRoleCandidate", isTest ? "测试" : "源码"));
		}
		if (isTest || ENTRY.test(file)) structure.push(evidence(file, isTest ? "testLocation" : "entryCandidate", file));
		const text = (await scan.read(file))?.bytes.toString("utf8");
		if (!text || text.includes("\0")) continue;
		for (const [index, line] of text.split("\n").entries()) {
			const dependency = /(?:^\s*import\s+['"]|\bfrom\s+['"]|\b(?:require|import)\(\s*['"])([\w.@/+-]{1,160})['"]/.exec(line)?.[1]
				?? /^\s*(?:from\s+([.\w]+)\s+import\b|import\s+([\w.]+)\s*(?:$|,|as\b))/.exec(line)?.slice(1).find(Boolean);
			if (dependency && !isSensitivePath(dependency, scan.patterns)) {
				dependencies.push(evidence(file, "dependencyTextMatch", { line: index + 1, dependency }));
			}
			if (dependencies.length >= MAX_ROWS) break;
		}
		if (dependencies.length >= MAX_ROWS) {
			scan.notes.add("达到依赖匹配数上限");
			break;
		}
	}
	return [...structure, ...dependencies];
}

async function symbolSearch(scan: ProjectScan, files: string[], symbol: string): Promise<Row[]> {
	if (!/^[\p{L}\p{N}_$]{1,100}$/u.test(symbol)) throw new Error("symbol 必须是单个标识符");
	const escaped = symbol.replaceAll("$", "\\$");
	const match = new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, "u");
	const declaration = new RegExp(`\\b(?:function|class|interface|type|enum|const|let|var|def|fn|struct|func|trait|mod)\\s+${escaped}(?![\\p{L}\\p{N}_$])`, "u");
	const definitions: Row[] = [];
	const references: Row[] = [];
	const tests: Row[] = [];
	for (const file of files) {
		if (!scan.withinBudget()) break;
		if (!SOURCE.test(file)) continue;
		const text = (await scan.read(file))?.bytes.toString("utf8");
		if (!text || text.includes("\0")) continue;
		for (const [index, line] of text.split("\n").entries()) {
			if (!match.test(line)) continue;
			const isDefinition = declaration.test(line);
			const isTest = TEST.test(file);
			const row = evidence(file, isDefinition ? "definitionCandidate" : isTest ? "relatedTestCandidate" : "referenceCandidate",
				{ line: index + 1, evidence: "文本匹配", ...(isTest ? { testPath: file } : {}) });
			(isDefinition ? definitions : isTest ? tests : references).push(row);
			if (definitions.length + tests.length + references.length >= MAX_ROWS) {
				scan.notes.add("达到匹配数上限");
				return [...definitions, ...tests, ...references];
			}
		}
	}
	return [...definitions, ...tests, ...references];
}

function scopeOf(requested: string): string {
	if (typeof requested !== "string" || path.posix.isAbsolute(requested) || /^[a-z]:/i.test(requested)
		|| requested.startsWith("~") || !projectPathAllowed(requested, [])) throw new Error("请使用工作区内的相对路径");
	return path.posix.normalize(requested || ".").replace(/\/$/, "") || ".";
}

export function createProjectTools(rootFor: () => string, patterns: readonly string[], authorize?: () => boolean): ToolDefinition[] {
	const summaries = [
		"Inspect manifests, lockfiles, documentation and scoped AGENTS.md. Returns sourced entry points, stacks and build/test candidates. Commands are evidence only.",
		"Inspect local Git branch, status, history, changes or conflicts. Use view=summary|status|history|diff|conflicts, optional relative path and base (diff only). Change output lists paths and change kinds.",
		"Map repository directories, likely entry points, tests and textual import dependencies.",
		"Find textual symbol definitions, references and related test candidates with file and line evidence. Text matches are not semantic confirmation.",
	];
	return PROJECT_TOOL_NAMES.map((name, index): ToolDefinition => ({
		name, label: name, description: summaries[index]!, exposure: "deferred", executionMode: "sequential",
		parameters: {
			type: "object", additionalProperties: false,
			properties: {
				path: { type: "string", description: "Workspace-relative file or directory, default ." },
				offset: { type: "integer", minimum: 0, maximum: MAX_ROWS },
				limit: { type: "integer", minimum: 1, maximum: 50 },
				...(name === "symbol_search" ? { symbol: { type: "string", maxLength: 100 } } : {}),
				...(name === "git_inspect" ? {
					view: { enum: ["summary", "status", "history", "diff", "conflicts"] },
					base: { type: "string", maxLength: 160, description: "Commit or ref for diff, default HEAD" },
				} : {}),
			},
			...(name === "symbol_search" ? { required: ["symbol"] } : {}),
		} as never,
		async execute(_id, input, signal) {
			try {
				if (authorize?.() === false) throw new Error("当前会话已无编码权限");
				signal?.throwIfAborted();
				const args = (input ?? {}) as Inputs;
				const relative = scopeOf(args.path ?? ".");
				if (!projectPathAllowed(relative, patterns)) throw new Error("路径不在可检索范围内");
				const offset = args.offset ?? 0;
				const limit = args.limit ?? 25;
				if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_ROWS
					|| !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("分页参数无效");
				const scan = new ProjectScan(await realpath(rootFor()), patterns, signal);
				let rows: Row[];
				if (name === "git_inspect") rows = await inspectGit(scan, relative, args.view ?? "summary", args.base);
				else {
					const files = await scan.files(relative);
					rows = name === "project_inspect" ? await inspect(scan, files, relative)
						: name === "repo_map" ? await repoMap(scan, files)
							: await symbolSearch(scan, files, args.symbol ?? "");
				}
				signal?.throwIfAborted();
				if (authorize?.() === false) throw new Error("当前会话已无编码权限");
				if (rows.length >= MAX_ROWS) scan.notes.add("达到结果总数上限");
				const total = Math.min(rows.length, MAX_ROWS);
				const page: string[] = [];
				let bytes = 0;
				for (const row of rows.slice(offset, Math.min(offset + limit, total))) {
					const output = JSON.stringify(row, (_key, value: unknown) => typeof value === "string" ? redactText(value) : value);
					bytes += Buffer.byteLength(output) + 2;
					if (page.length && bytes > MAX_RESULT_BYTES - 2048) break;
					page.push(output);
				}
				const nextOffset = offset + page.length < total ? offset + page.length : null;
				const header = JSON.stringify({ scope: redactText(relative), nextOffset, total,
					coverage: { entries: scan.entries, filesRead: scan.filesRead, bytesRead: scan.bytesRead, partial: scan.notes.size > 0, notes: [...scan.notes] },
					evidence: "仅供检索与验证计划参考。执行测试或构建仍须通过现有执行门禁，明确执行范围与结果。" });
				return { content: [{ type: "text", text: header.slice(0, -1) + ',"results":[' + page.join(",") + "]}" }], details: { nextOffset } };
			} catch (error) {
				const message = signal?.aborted ? "查询已取消" : error instanceof Error ? error.message : "查询失败";
				return { content: [{ type: "text", text: redactText(message) }], details: undefined, isError: true };
			}
		},
	}));
}
