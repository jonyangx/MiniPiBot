/** 取 `--flag value` 形式的参数值。 */
function flagValueSafe(args: string[], name: string): string {
	const i = args.indexOf(name);
	return i >= 0 ? (args[i + 1] ?? "") : "";
}
import {
	loadProjects, saveProjects, validateProjectRepo, PROJECT_NAME_RE,
	type ProjectConfig,
} from "../ops/self-repair-store.ts";
import type { AppConfig } from "./config.ts";

/**
 * BRD-012 R2/R8：`minipibot setup project` —— 外部源代码项目注册表管理。
 * add|list|show|remove；schema 校验 fail-closed；路径校验复用 workspaces 规则
 * （realpath、git 仓库、不覆盖 HOME/stateDir）。模型不可改写此注册表（仅本机运营者）。
 */

export function setupProject(config: AppConfig, rest: string[]): { summary: string } {
	const sub = (rest[0] ?? "list").toLowerCase();
	const args = rest.slice(1);
	switch (sub) {
		case "add": return addProject(config, args);
		case "list": return listProjects(config);
		case "show": return showProject(config, args[0]);
		case "remove": return removeProject(config, args[0]);
		default:
			return { summary: [
				"用法：minipibot setup project <add|list|show|remove>",
				"  add <name> --repo <目录> [--branch-base <分支>] [--build-cmd <命令>]",
				"      [--test-cmd <命令>] [--install-cmd <命令>] [--restart-cmd <命令>]",
				"      [--verify-cmd <命令>] [--rollback-cmd <命令>]",
				"      [--protected <逗号分隔路径>] [--apply-mode full|patch-only] [--engine pi|claude|agy|codex]",
				"  list / show <name> / remove <name>",
			].join("\n") };
	}
}

function addProject(config: AppConfig, args: string[]): { summary: string } {
	const name = args.find((a) => !a.startsWith("--"));
	const repoDir = flagValueSafe(args, "--repo");
	if (!name || !repoDir) throw new Error("用法：minipibot setup project add <name> --repo <目录> [...]");
	if (name === "self") throw new Error("保留名 self 不可注册（内置项目自动可用）。");
	if (!PROJECT_NAME_RE.test(name)) throw new Error(`项目名须 kebab-case（${PROJECT_NAME_RE}）：${name}`);
	const real = validateProjectRepo(repoDir, config.stateDir);
	const projects = loadProjects(config.stateDir);
	if (projects.some((p) => p.name === name)) throw new Error(`项目已存在：${name}（先 remove 再 add）`);
	for (const key of ["--build-cmd", "--test-cmd", "--install-cmd", "--restart-cmd", "--verify-cmd", "--rollback-cmd"]) {
		const v = flagValueSafe(args, key);
		if (v && /[;&|<>()\\`]/.test(v)) throw new Error(`${key} 含 shell 元字符，拒绝（项目命令按空白切分直跑 argv，不经 shell）`);
	}
	const applyMode = flagValueSafe(args, "--apply-mode");
	if (applyMode && applyMode !== "full" && applyMode !== "patch-only") throw new Error(`--apply-mode 仅支持 full|patch-only：${applyMode}`);
	const engine = flagValueSafe(args, "--engine");
	if (engine && engine !== "pi" && engine !== "claude" && engine !== "agy" && engine !== "codex") throw new Error(`--engine 仅支持 pi|claude|agy|codex：${engine}`);
	const protectedList = flagValueSafe(args, "--protected").split(",").map((s) => s.trim()).filter(Boolean);
	const project: ProjectConfig = {
		name,
		repoDir: real,
		branchBase: flagValueSafe(args, "--branch-base") || undefined,
		buildCmd: flagValueSafe(args, "--build-cmd") || undefined,
		testCmd: flagValueSafe(args, "--test-cmd") || undefined,
		installCmd: flagValueSafe(args, "--install-cmd") || undefined,
		restartCmd: flagValueSafe(args, "--restart-cmd") || undefined,
		verifyCmd: flagValueSafe(args, "--verify-cmd") || undefined,
		rollbackCmd: flagValueSafe(args, "--rollback-cmd") || undefined,
		protectedPaths: protectedList.length ? protectedList : undefined,
		applyMode: (applyMode as ProjectConfig["applyMode"]) || "full",
		repairEngine: (engine as ProjectConfig["repairEngine"]) || undefined,
	};
	projects.push(project);
	saveProjects(config.stateDir, projects);
	return { summary: [
		`已注册项目 ${name}：`,
		`  repoDir: ${real}`,
		project.branchBase ? `  branchBase: ${project.branchBase}` : "",
		project.testCmd ? `  testCmd: ${project.testCmd}` : "  testCmd: （未配置——修复卡片将提示无自动测试）",
		project.verifyCmd ? `  verifyCmd: ${project.verifyCmd}` : "",
		`  applyMode: ${project.applyMode}`,
		`  /reflect fix <issueId> --project ${name} 即可对其发起受控修复。`,
	].filter(Boolean).join("\n") };
}

function listProjects(config: AppConfig): { summary: string } {
	const projects = loadProjects(config.stateDir);
	const lines = ["已注册源代码项目：", "  self（内置：MiniPiBot 自身；/reflect fix 默认目标）"];
	for (const p of projects) {
		lines.push(`  ${p.name} → ${p.repoDir}${p.applyMode === "patch-only" ? "（patch-only）" : ""}`);
	}
	if (!projects.length) lines.push("  （无外部项目；setup project add <name> --repo <目录> 注册）");
	return { summary: lines.join("\n") };
}

function showProject(config: AppConfig, name?: string): { summary: string } {
	if (!name || name === "self") {
		return { summary: `self（内置）：repoDir = ${config.repoDir}；deployMode = ${process.env.MINIPIBOT_COMPILED_EXECUTABLE ? "binary" : "source"}；/reflect fix 的默认目标。` };
	}
	const project = loadProjects(config.stateDir).find((p) => p.name === name);
	if (!project) throw new Error(`未注册的项目：${name}`);
	return { summary: JSON.stringify(project, null, 2) };
}

function removeProject(config: AppConfig, name?: string): { summary: string } {
	if (!name) throw new Error("用法：minipibot setup project remove <name>");
	const projects = loadProjects(config.stateDir);
	const idx = projects.findIndex((p) => p.name === name);
	if (idx === -1) throw new Error(`未注册的项目：${name}`);
	const removed = projects.splice(idx, 1)[0];
	// 防御守卫：idx !== -1 已保证 splice 必切出一个元素，此处不可达；错误形态与上方未注册路径一致。
	if (removed === undefined) throw new Error(`未注册的项目：${name}`);
	saveProjects(config.stateDir, projects);
	return { summary: `已移除项目 ${removed.name}（${removed.repoDir}）；目录本身不受影响。` };
}
