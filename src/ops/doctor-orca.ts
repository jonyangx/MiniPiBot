import path from "node:path";
import fs from "node:fs";
import type { AppConfig } from "../config/config.ts";
import { runOrcaCli } from "./orca-bridge.ts";
import { ORCA_FALLBACK_BINS, orcaBinRepairHint, resolveOrcaBin } from "./orca-cli-resolve.ts";
import { log } from "../infra/logger.ts";
import type { DoctorCheck } from "./doctor-types.ts";

/**
 * BRD-043 R1：doctor orca 体检组（CLI 存在且可执行、--version 可跑、数据根可写、serve 可达）。
 *
 * - 未启用桥（orca.bridgeEnabled=false）→ info 单行（零打扰；不探测）。
 * - CLI 候选探测（resolveOrcaBin 单点）：全部失败 → error + 候选清单 + 可照抄修复命令
 *   （对照 skills/orca/references/sandbox-setup.md 配置清单）。
 * - --version 自检：显式调用解析出的候选（fail-open；超时 10s），非零退出/无输出 → warn。
 * - 数据根可写：userDataPath 配置时检查目录存在可写（未配置跳过——默认 profile 不在 bot 职责内）。
 * - serve 可达：沿用桥的静默判定口径（runOrcaCli status --json；不可达 → warn，不当 error——
 *   serve 未运行是常态静默，与桥 isQuietError 同语义）。
 */
export async function orcaDoctorChecks(config: AppConfig, opts: { probeCli?: boolean; cliRunner?: typeof runOrcaCli; fallbackBins?: readonly string[] } = {}): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	if (!config.orca.bridgeEnabled) {
		return [{ id: "orca-bridge", label: "Orca 编排桥", status: "info", detail: "未启用（orca.bridgeEnabled=true / MINIPIBOT_ORCA_BRIDGE=1 开启）" }];
	}
	// ---- CLI 候选探测（含 PATH 双名与常见安装位置回退；fallbackBins 注入缝 = 测试确定性）----
	const resolution = resolveOrcaBin({ bin: config.orca.bin, noCache: true, ...(opts.fallbackBins ? { fallbackBins: opts.fallbackBins } : {}) });
	if (!resolution.bin) {
		const hints = orcaBinRepairHint(resolution.probed);
		checks.push({
			id: "orca-cli", label: "Orca CLI", status: "error",
			detail: `候选探测全失败（${resolution.probed.length} 个：${resolution.probed.slice(0, 3).map((p) => `${path.basename(p.candidate)}=${p.error ?? "?"}`).join("、")}…）`,
			suggestion: hints.join("\n"),
		});
		return checks; // CLI 缺失即全断：后续检查无意义
	}
	const viaLabel = resolution.source === "fallback" ? "（候选回退命中）" : resolution.source === "path" && config.orca.bin !== resolution.bin ? "（PATH 双名回退命中）" : "";
	checks.push({
		id: "orca-cli", label: "Orca CLI", status: "ok",
		detail: `可执行：${resolution.bin}${viaLabel}（config orca.bin=${config.orca.bin}）`,
	});

	// ---- --version 自检（显式调用；fail-open warn）----
	if (opts.probeCli !== false) {
		const runner = opts.cliRunner ?? runOrcaCli;
		try {
			const ver = await runner({ bin: resolution.bin, timeoutMs: 10_000 }, ["--version"]);
			if (ver.ok && (ver.stdout.trim() || ver.stderr.trim())) {
				checks.push({ id: "orca-cli-version", label: "Orca CLI 自检", status: "ok", detail: `--version 输出：${(ver.stdout || ver.stderr).trim().slice(0, 60)}` });
			} else if (ver.error && (ver.error.includes("未找到") || ver.error.includes("候选探测"))) {
				checks.push({ id: "orca-cli-version", label: "Orca CLI 自检", status: "error", detail: `执行失败：${ver.error.slice(0, 120)}` });
			} else {
				checks.push({
					id: "orca-cli-version", label: "Orca CLI 自检", status: "warn",
					detail: `--version 未成功（exit=${ver.exitCode ?? "spawn-error"}${ver.error ? `：${ver.error.slice(0, 80)}` : ver.stderr ? `：${ver.stderr.trim().slice(0, 80)}` : ""}）`,
					suggestion: "二进制存在但无法执行——检查架构/动态库依赖；必要时重新安装 Orca 或更新 MINIPIBOT_ORCA_BIN",
				});
			}
		} catch (err) {
			log.debug("[doctor-orca] --version probe failed:", (err as Error).message);
			checks.push({ id: "orca-cli-version", label: "Orca CLI 自检", status: "warn", detail: `探测异常：${(err as Error).message.slice(0, 100)}` });
		}
	}

	// ---- 数据根可写（配置了 userDataPath 才检查）----
	if (config.orca.userDataPath) {
		try {
			const probe = path.join(config.orca.userDataPath, ".mpb-doctor-write-probe");
			fs.mkdirSync(config.orca.userDataPath, { recursive: true });
			fs.writeFileSync(probe, "1");
			fs.rmSync(probe, { force: true });
			checks.push({ id: "orca-data-root", label: "Orca 数据根", status: "ok", detail: `可写：${config.orca.userDataPath}` });
		} catch (err) {
			checks.push({
				id: "orca-data-root", label: "Orca 数据根", status: "error",
				detail: `不可写：${config.orca.userDataPath}（${(err as Error).message.slice(0, 80)}）`,
				suggestion: "检查目录权限与属主（无头 serve 以该路径为 ORCA_USER_DATA_PATH 运行）",
			});
		}
	}

	// ---- serve 可达（静默判定口径：warn 不 error——serve 未运行是常态）----
	if (opts.probeCli !== false) {
		const runner = opts.cliRunner ?? runOrcaCli;
		const env: Record<string, string> = {};
		if (config.orca.userDataPath) env.ORCA_USER_DATA_PATH = config.orca.userDataPath;
		const status = await runner({ bin: resolution.bin, userDataPath: config.orca.userDataPath, timeoutMs: 10_000 }, ["status", "--json"]);
		if (status.ok) {
			checks.push({ id: "orca-serve", label: "Orca serve 运行时", status: "ok", detail: `可达（status exit 0）` });
		} else {
			checks.push({
				id: "orca-serve", label: "Orca serve 运行时", status: "warn",
				detail: `不可达：${status.error ?? ((status.stderr || status.stdout).trim().slice(0, 80) || `exit ${status.exitCode}`)}`,
				suggestion: "serve 未运行是常态静默（桥自动重试）；需要启动时按 orca skill「启动无头运行时」口径（HOME 必须为真实用户家目录）",
			});
		}
	}
	return checks;
}

/** 供对账/测试导出的候选清单（与 resolve 模块单源）。 */
export { ORCA_FALLBACK_BINS };
