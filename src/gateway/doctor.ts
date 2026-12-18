/**
 * Gateway 体检项（BRD-015 R6）：非 loopback 绑定是否已配 token、端口配置是否冲突、
 * 暴露名单中的 skill 是否存在且哈希未漂移。纯配置/读盘检查（不探测网络、不起监听）。
 */
import fs from "node:fs";
import path from "node:path";
import { hasAdoptedScriptPin, readAdoptedScript, stripFrontmatter } from "../chat/skill-reflection.ts";
import type { AppConfig } from "../config/config.ts";
import type { DoctorCheck } from "../ops/doctor.ts";
import { bindsOverlap } from "./index.ts";
import { isLoopback } from "./middleware.ts";
import { scriptFileExt } from "../infra/platform.ts";

/** 名单内 skill 的本地健康：SKILL.md 缺失 / 采纳脚本哈希漂移 → 坏 skill（两个协议都会命中）。 */
function skillHealth(config: AppConfig, name: string): { ok: boolean; detail: string } {
	const dir = path.join(config.stateDir, "skills", name);
	const skillMd = path.join(dir, "SKILL.md");
	// 平台化脚本文件名（win32 = script.cmd / script.ps1；POSIX = script.sh）；legacy script.sh 兼容。
	const scriptLabel = `script.${scriptFileExt()}`;
	const scriptSh = path.join(dir, "script.sh");
	let hasBody = false;
	try {
		hasBody = stripFrontmatter(fs.readFileSync(skillMd, "utf8").trim()).length > 0;
	} catch { /* 缺失 */ }
	const hasScript = fs.existsSync(path.join(dir, scriptLabel)) || fs.existsSync(scriptSh);
	const pinned = hasAdoptedScriptPin(config, name);
	if (!hasBody && !hasScript) return { ok: false, detail: `SKILL.md 缺失（${dir}）` };
	if (hasScript || pinned) {
		const adopted = readAdoptedScript(config, name);
		if (adopted === null) {
			if (pinned) return { ok: false, detail: `${scriptLabel} 已采纳哈希漂移或缺失——fail-closed 拒绝调用` };
			if (hasBody) return { ok: true, detail: `${scriptLabel} 未采纳（无哈希绑定，按 prompt 形态执行）` };
			return { ok: false, detail: `${scriptLabel} 未采纳且 SKILL.md 无正文——本地不可解析（调用一律拒绝）` };
		}
		return { ok: true, detail: "script skill（哈希校验通过）" };
	}
	return { ok: true, detail: "prompt skill" };
}

export function gatewayDoctorChecks(config: AppConfig): DoctorCheck[] {
	const checks: DoctorCheck[] = [];
	const a2aOn = config.a2aServerPort > 0;
	const mcpOn = config.mcpServerPort > 0;
	if (!a2aOn && !mcpOn) {
		checks.push({ id: "gateway", label: "Gateway 网关", status: "info", detail: "未启用（MINIPIBOT_A2A_SERVER_PORT / MINIPIBOT_MCP_SERVER_PORT 均为 0）" });
		return checks;
	}
	// 端口冲突 fail-fast 前置呈现（start 阶段也会拒绝，这里给运营者可读提示）。
	if (a2aOn && mcpOn && config.a2aServerPort === config.mcpServerPort && bindsOverlap(config.a2aServerBind, config.mcpServerBind)) {
		checks.push({
			id: "gateway-port-conflict", label: "Gateway 端口冲突", status: "error",
			detail: `A2A 与 MCP 均监听 ${config.mcpServerBind}:${config.mcpServerPort}（绑定重叠）`,
			suggestion: "为各协议分配独立端口（BRD-015 D1 分端口隔离）",
		});
	}
	for (const [name, cfg, tokenEnv, skillsEnv] of [
		["a2a", { port: config.a2aServerPort, bind: config.a2aServerBind, token: config.a2aServerToken || config.gatewayToken, skills: config.a2aSkills }, "MINIPIBOT_A2A_SERVER_TOKEN", "MINIPIBOT_A2A_SKILLS"],
		["mcp", { port: config.mcpServerPort, bind: config.mcpServerBind, token: config.mcpServerToken || config.gatewayToken, skills: config.mcpSkills }, "MINIPIBOT_MCP_SERVER_TOKEN", "MINIPIBOT_MCP_SKILLS"],
	] as const) {
		if (cfg.port <= 0) continue;
		if (!isLoopback(cfg.bind) && !cfg.token) {
			checks.push({
				id: `gateway-${name}-auth`, label: `Gateway ${name} 认证`, status: "error",
				detail: `${name} 绑定 ${cfg.bind}:${cfg.port}（非 loopback）且无 token——启动将 fail-closed 拒绝`,
				suggestion: `配置 ${tokenEnv}（或公共 MINIPIBOT_GATEWAY_TOKEN）；局域网/公网暴露建议前置反代（Caddy/Nginx/Tailscale）`,
			});
		}
		if (!cfg.skills.length) {
			checks.push({
				id: `gateway-${name}-skills`, label: `Gateway ${name} 暴露名单`, status: "warn",
				detail: "名单为空——Gateway 启动但一切调用拒绝（fail-closed 默认）",
				suggestion: `按需配置暴露名单（${skillsEnv} 或 MINIPIBOT_GATEWAY_SKILLS）`,
			});
		}
		const bad: string[] = [];
		const drifting: string[] = [];
		for (const skill of cfg.skills) {
			const health = skillHealth(config, skill);
			if (!health.ok) bad.push(`${skill}（${health.detail}）`);
			else if (health.detail.includes("漂移")) drifting.push(`${skill}（${health.detail}）`);
		}
		if (bad.length) {
			checks.push({
				id: `gateway-${name}-bad-skills`, label: `Gateway ${name} 坏 skill`, status: "error",
				detail: `名单内 ${bad.length} 项本地不可解析：${bad.join("；")}`,
				suggestion: "修复 SKILL.md / 重新采纳脚本，或从名单移除",
			});
		}
		if (drifting.length) {
			checks.push({
				id: `gateway-${name}-drift`, label: `Gateway ${name} 脚本漂移`, status: "warn",
				detail: drifting.join("；"),
				suggestion: "脚本文件内容与采纳哈希不一致——重新采纳或回滚脚本文件",
			});
		}
	}
	return checks;
}
