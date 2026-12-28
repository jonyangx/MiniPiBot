/**
 * BRD-053 R8 (M3)：`doctor` swarm 体检组。
 * 未启用 → 单行 info（零打扰）；启用时检查 url/tokenEnv/tlsPin/skills 固化状态/hub 连通性。
 * 绝不打印 token 原值。
 */
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { skillAuthorizationIssue } from "../chat/skill-reflection.ts";
import { swarmHttpBaseUrl, verifySwarmTofuPin } from "./swarm-bridge.ts";
import type { DoctorCheck } from "./doctor-types.ts";

export interface SwarmDoctorOptions {
	fetchImpl?: typeof fetch;
	verifyPin?: typeof verifySwarmTofuPin;
	skipProbe?: boolean;
}

export async function swarmDoctorChecks(config: AppConfig, opts: SwarmDoctorOptions = {}): Promise<DoctorCheck[]> {
	const cfg = config.swarm;
	if (!cfg.enabled) {
		return [{
			id: "swarm",
			label: "Swarm 出站桥",
			status: "info",
			detail: "未启用（设 swarm.enabled=true 或 MINIPIBOT_SWARM_ENABLED=1 开启）",
		}];
	}

	const checks: DoctorCheck[] = [];

	// 0) 信任档提示（agent-session 档明示工具面边界）
	if (cfg.trustMode === "agent-session") {
		checks.push({
			id: "swarm-trust",
			label: "Swarm 信任档",
			status: "info",
			detail: "agent-session：远端任务经 Claude Agent SDK 会话（工具/权限按 ~/.claude/settings.json，无 memory/无管理员面/无编码委派）",
		});
	}

	// 1) URL
	let httpBase = "";
	try {
		httpBase = swarmHttpBaseUrl(cfg.url);
		const isWss = cfg.url.startsWith("wss://");
		checks.push({
			id: "swarm-url",
			label: "Swarm 网关地址",
			status: isWss ? "ok" : "warn",
			detail: isWss ? cfg.url : `${cfg.url}（明文 ws://，仅限本机回环测试）`,
		});
	} catch (err) {
		checks.push({
			id: "swarm-url",
			label: "Swarm 网关地址",
			status: "error",
			detail: `地址非法：${(err as Error).message}`,
		});
	}

	// 2) Token env (never print value)
	checks.push(cfg.token
		? { id: "swarm-token", label: "Swarm 配对凭据", status: "ok", detail: `环境变量 ${cfg.tokenEnv} 已配置（长度 ${cfg.token.length}）` }
		: {
			id: "swarm-token",
			label: "Swarm 配对凭据",
			status: "error",
			detail: `环境变量 ${cfg.tokenEnv} 未配置`,
			suggestion: `将配对 token 写入 <stateDir>/.env 的 ${cfg.tokenEnv}=...`,
		});

	// 3) TLS pin / CA file (isolated inside stateDir)
	if (cfg.tlsPinFile) {
		const exists = fs.existsSync(cfg.tlsPinFile);
		checks.push({
			id: "swarm-tls-pin",
			label: "Swarm TOFU 指纹库",
			status: exists ? "ok" : "info",
			detail: exists
				? `已钉扎（${path.relative(config.stateDir, cfg.tlsPinFile)}）`
				: `首次连接时自动建档（${path.relative(config.stateDir, cfg.tlsPinFile)}）`,
		});
	}
	if (cfg.caFile) {
		const exists = fs.existsSync(cfg.caFile);
		checks.push({
			id: "swarm-ca",
			label: "Swarm CA 证书",
			status: exists ? "ok" : "error",
			detail: exists ? path.relative(config.stateDir, cfg.caFile) : `文件不存在：${cfg.caFile}`,
		});
	}

	// 4) Exposed skills solidification / drift status
	if (!cfg.skills.length) {
		checks.push({
			id: "swarm-skills",
			label: "Swarm 暴露技能",
			status: "info",
			detail: "白名单为空（fail-closed：仅允许受限 prompt / 只读模式）",
		});
	} else {
		const drifted: string[] = [];
		const archived: string[] = [];
		for (const name of cfg.skills) {
			const issue = skillAuthorizationIssue(config, name);
			if (issue === "package-drift" || issue === "entry-drift") drifted.push(`${name}(${issue})`);
			else if (issue === "archived") archived.push(name);
		}
		if (drifted.length || archived.length) {
			checks.push({
				id: "swarm-skills",
				label: "Swarm 暴露技能",
				status: "warn",
				detail: `共 ${cfg.skills.length} 项；异常：${[...drifted, ...archived.map((s) => `${s}(archived)`)].join("、")}`,
				suggestion: "漂移技能请执行 /skill solidify <name> <SHA-256> --refresh",
			});
		} else {
			checks.push({
				id: "swarm-skills",
				label: "Swarm 暴露技能",
				status: "ok",
				detail: `共 ${cfg.skills.length} 项（${cfg.skills.join("、")}），无漂移/归档`,
			});
		}
	}

	// 5) Hub reachability probe (/api/health + /api/capabilities)
	if (!opts.skipProbe && httpBase) {
		const fetchImpl = opts.fetchImpl ?? fetch;
		try {
			const healthRes = await fetchImpl(`${httpBase}/api/health`, { signal: AbortSignal.timeout(5_000) });
			if (!healthRes.ok) {
				checks.push({
					id: "swarm-hub",
					label: "Swarm 中心连通",
					status: "warn",
					detail: `${httpBase}/api/health 返回 HTTP ${healthRes.status}`,
				});
			} else {
				const capRes = await fetchImpl(`${httpBase}/api/capabilities`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
				let protoNote = "";
				if (capRes?.ok) {
					const cap = await capRes.json().catch(() => ({})) as { protocolVersion?: string; supportedProtocolVersions?: string[] };
					const sup = Array.isArray(cap.supportedProtocolVersions) ? cap.supportedProtocolVersions.join("/") : "";
					protoNote = ` · 协议 ${cap.protocolVersion ?? "?"}${sup ? `（支持 ${sup}）` : ""}`;
				}
				checks.push({
					id: "swarm-hub",
					label: "Swarm 中心连通",
					status: "ok",
					detail: `${httpBase} 可达${protoNote}`,
				});
			}
		} catch (err) {
			checks.push({
				id: "swarm-hub",
				label: "Swarm 中心连通",
				status: "warn",
				detail: `${httpBase} 不可达：${(err as Error).message}`,
				suggestion: "确认 bot-swarm-dsh 网关已启动且网络/防火墙放行出站连接",
			});
		}
	}

	return checks;
}
