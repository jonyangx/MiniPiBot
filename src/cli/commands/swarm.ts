/**
 * BRD-053 R8 (M3)：`minipibot swarm status|test` CLI 子命令（轻命令，零重 SDK 依赖）。
 */
import fs from "node:fs";
import path from "node:path";
import { EXIT, type CliCommand } from "../framework.ts";
import { Out } from "../output.ts";
import { exportSwarmCapabilities } from "../../gateway/catalog.ts";
import { readAppVersion } from "../../ops/ops.ts";
import { readSwarmBridgeState, swarmHttpBaseUrl, verifySwarmTofuPin } from "../../ops/swarm-bridge.ts";
import { swarmDoctorChecks } from "../../ops/doctor-swarm.ts";

export interface SwarmStatusPayload {
	enabled: boolean;
	url: string;
	botName: string;
	tokenEnv: string;
	tokenConfigured: boolean;
	trustMode: string;
	maxConcurrent: number;
	namespaces: string[];
	skills: string[];
	exportedSkills: number;
	tlsPinFile?: string;
	tlsPinExists?: boolean;
	ledger: { total: number; running: number; done: number; interrupted: number };
}

export function buildSwarmStatusPayload(config: Parameters<typeof exportSwarmCapabilities>[0], appVersion: string): SwarmStatusPayload {
	const cfg = config.swarm;
	const state = readSwarmBridgeState(config.stateDir);
	let running = 0;
	let done = 0;
	let interrupted = 0;
	for (const entry of state.ledger) {
		if (entry.status === "running") running += 1;
		else if (entry.status === "done") done += 1;
		else if (entry.status === "interrupted") interrupted += 1;
	}
	const caps = exportSwarmCapabilities(config, {
		skills: cfg.skills,
		agentVersion: appVersion,
		maxConcurrent: cfg.maxConcurrent,
		trustMode: cfg.trustMode,
		includeReadonlyDiag: cfg.trustMode !== "solidified-only",
	});
	return {
		enabled: cfg.enabled,
		url: cfg.url,
		botName: cfg.botName,
		tokenEnv: cfg.tokenEnv,
		tokenConfigured: Boolean(cfg.token),
		trustMode: cfg.trustMode,
		maxConcurrent: cfg.maxConcurrent,
		namespaces: cfg.namespaces,
		skills: cfg.skills,
		exportedSkills: caps.skills.length,
		...(cfg.tlsPinFile ? {
			tlsPinFile: path.relative(config.stateDir, cfg.tlsPinFile),
			tlsPinExists: fs.existsSync(cfg.tlsPinFile),
		} : {}),
		ledger: { total: state.ledger.length, running, done, interrupted },
	};
}

export const command: CliCommand = {
	name: "swarm",
	summary: "bot-swarm-dsh 出站协同桥状态与连通测试（BRD-053）",
	usage: "<status|test> [--json]",
	options: [{ name: "--json", boolean: true, description: "输出结构化 JSON" }],
	run: async (ctx) => {
		const out = new Out(ctx.io, ctx.flags);
		const sub = (ctx.args[0] ?? "status").toLowerCase();
		const appVersion = readAppVersion(ctx.config.repoDir);
		if (sub === "status") {
			const payload = buildSwarmStatusPayload(ctx.config, appVersion);
			if (ctx.flags.json) return out.json(payload, JSON.stringify(payload));
			const lines = [
				`Swarm 出站桥：${payload.enabled ? "已启用" : "未启用"}`,
				`地址：${payload.url || "(未配置)"} · 节点：${payload.botName || "(未配置)"}`,
				`凭据：${payload.tokenEnv}（${payload.tokenConfigured ? "已配置" : "未配置"}）`,
				`信任档：${payload.trustMode} · 并发：${payload.maxConcurrent}`,
				`技能白名单：${payload.skills.length ? `${payload.skills.join("、")}（有效导出 ${payload.exportedSkills}）` : "空（fail-closed）"}`,
				`幂等账本：共 ${payload.ledger.total} 条（done=${payload.ledger.done}, running=${payload.ledger.running}, interrupted=${payload.ledger.interrupted}）`,
			];
			if (payload.tlsPinFile) {
				lines.push(`TOFU 指纹库：${payload.tlsPinFile}（${payload.tlsPinExists ? "已建档" : "待首次建档"}）`);
			}
			ctx.io.stdout.write(`${lines.join("\n")}\n`);
			return EXIT.ok;
		}
		if (sub === "test") {
			const checks = await swarmDoctorChecks(ctx.config);
			let pinOk = true;
			let pinDetail = "";
			if (ctx.config.swarm.enabled && ctx.config.swarm.url.startsWith("wss://") && ctx.config.swarm.tlsPinFile) {
				try {
					const fp = await verifySwarmTofuPin({
						url: ctx.config.swarm.url,
						pinFile: ctx.config.swarm.tlsPinFile,
						caFile: ctx.config.swarm.caFile,
					});
					pinDetail = `TLS TOFU 指纹校验通过（${fp}）`;
				} catch (err) {
					pinOk = false;
					pinDetail = `TLS TOFU 指纹校验失败：${(err as Error).message}`;
				}
			}
			const hasErr = checks.some((c) => c.status === "error") || !pinOk;
			const base = ctx.config.swarm.url ? (() => { try { return swarmHttpBaseUrl(ctx.config.swarm.url); } catch { return ""; } })() : "";
			const lines = checks.map((c) => `[${c.status.toUpperCase()}] ${c.label}: ${c.detail}`);
			if (pinDetail) lines.push(`[${pinOk ? "OK" : "ERROR"}] ${pinDetail}`);
			const text = lines.join("\n");
			if (ctx.flags.json) {
				out.json({ ok: !hasErr, httpBase: base, ...(pinDetail ? { tlsPin: { ok: pinOk, detail: pinDetail } } : {}), checks }, text);
				return hasErr ? EXIT.error : EXIT.ok;
			}
			ctx.io.stdout.write(`${text}\n`);
			return hasErr ? EXIT.error : EXIT.ok;
		}
		return out.error(`未知子命令：${sub}（用法：minipibot swarm <status|test> [--json]）`, EXIT.usage);
	},
};
