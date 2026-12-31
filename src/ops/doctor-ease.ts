import type { AppConfig } from "../config/config.ts";
import { runEaseCli } from "./ease-bridge.ts";
import { resolveEaseBin } from "./ease-cli-resolve.ts";
import { log } from "../infra/logger.ts";
import type { DoctorCheck } from "./doctor-types.ts";

/**
 * BRD-052 R8：doctor ease 体检组（CLI 存在且可执行、-V 自检、服务端可达、登录态分型）。
 *
 * - 未启用桥（ease.bridgeEnabled=false）→ info 单行（零打扰；不探测）。
 * - CLI 候选探测（resolveEaseBin 单点）：全部失败 → error + 候选清单 + 可照抄修复命令
 *   （/usr/local/bin 软链或 MINIPIBOT_EASE_BIN）。
 * - -V 自检：显式调用解析出的候选（fail-open；超时 10s），非零退出/无输出 → warn
 *   （ease-cli 全局选项 -V, --version）。
 * - 服务端可达与登录态：`status --json` 结构化状态（0.9.0 实测口径）——healthy ok /
 *   recovering warn（服务可达但未登录——引导 /login 审批链，登录态单源 <stateDir>/.ease）/
 *   unreachable warn（serve 未运行是常态静默，与 orca 桥口径同——不当 error）。
 */
export async function easeDoctorChecks(config: AppConfig, opts: { probeCli?: boolean; cliRunner?: typeof runEaseCli; fallbackBins?: readonly string[] } = {}): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	if (!config.ease.bridgeEnabled) {
		return [{ id: "ease-bridge", label: "Ease 桥", status: "info", detail: "未启用（ease.bridgeEnabled=true / MINIPIBOT_EASE_BRIDGE=1 开启）" }];
	}
	// ---- CLI 候选探测（与桥/固化入口同源 resolveEaseBin；测试注入 fallbackBins 保障确定性）----
	const resolution = resolveEaseBin({ bin: config.ease.bin, noCache: true, ...(opts.fallbackBins ? { fallbackBins: opts.fallbackBins } : {}) });
	if (!resolution.bin) {
		const probed = resolution.probed.slice(0, 3).map((p) => `${p.candidate}=${p.error ?? "?"}`).join("、");
		checks.push({
			id: "ease-cli", label: "Ease CLI", status: "error",
			detail: `候选探测全失败（${resolution.probed.length} 个：${probed}${resolution.probed.length > 3 ? "…" : ""}）`,
			suggestion: "sudo ln -sf <真实 ease-cli> /usr/local/bin/ease-cli，或设 env MINIPIBOT_EASE_BIN 指向绝对路径（ease-cli 随 ease-lynes 桌面应用安装）",
		});
		return checks; // CLI 缺失即全断：后续检查无意义
	}
	const viaLabel = resolution.source === "fallback" ? "（安装位置回退命中）" : resolution.source === "env-bin" ? "（env MINIPIBOT_EASE_BIN 命中）" : "";
	checks.push({
		id: "ease-cli", label: "Ease CLI", status: "ok",
		detail: `可执行：${resolution.bin}${viaLabel}（config ease.bin=${config.ease.bin}）`,
	});

	// ---- -V 自检（显式调用；fail-open warn）----
	if (opts.probeCli !== false) {
		const runner = opts.cliRunner ?? runEaseCli;
		try {
			const ver = await runner({ bin: resolution.bin, timeoutMs: 10_000 }, ["-V"]);
			if (ver.ok && (ver.stdout.trim() || ver.stderr.trim())) {
				checks.push({ id: "ease-cli-version", label: "Ease CLI 自检", status: "ok", detail: `-V 输出：${(ver.stdout || ver.stderr).trim().slice(0, 60)}` });
			} else {
				checks.push({
					id: "ease-cli-version", label: "Ease CLI 自检", status: "warn",
					detail: `-V 未成功（exit=${ver.exitCode ?? "spawn-error"}${ver.error ? `：${ver.error.slice(0, 80)}` : ver.stderr ? `：${ver.stderr.trim().slice(0, 80)}` : ""}）`,
					suggestion: "二进制存在但无法执行——检查架构/动态库依赖；必要时重装 ease-lynes 或更新 MINIPIBOT_EASE_BIN",
				});
			}
		} catch (err) {
			log.debug("[doctor-ease] -V probe failed:", (err as Error).message);
			checks.push({ id: "ease-cli-version", label: "Ease CLI 自检", status: "warn", detail: `探测异常：${(err as Error).message.slice(0, 100)}` });
		}
	}

	// ---- 服务端可达 + 登录态分型（status --json 结构化状态；recovering=未登录 warn）----
	if (opts.probeCli !== false) {
		const runner = opts.cliRunner ?? runEaseCli;
		const status = await runner({ bin: resolution.bin, timeoutMs: 10_000 }, ["status", "--json"]);
		if (status.ok) {
			let state = "";
			let message = "";
			try {
				const doc = JSON.parse(status.stdout) as { state?: unknown; message?: unknown };
				state = typeof doc.state === "string" ? doc.state : "";
				message = typeof doc.message === "string" ? doc.message : "";
			} catch { /* 形态宽容：解析失败按未知态处理 */ }
			if (state === "healthy") {
				checks.push({ id: "ease-server", label: "Ease 服务端", status: "ok", detail: "可达且已登录（status=healthy）" });
			} else if (state === "recovering") {
				checks.push({
					id: "ease-server", label: "Ease 服务端", status: "warn",
					detail: `服务可达但未登录（status=recovering${message ? `：${message.slice(0, 80)}` : ""}）`,
					suggestion: "登录态单源 <stateDir>/.ease——在对话中让 bot 执行「ease-cli /login」扫码（凭据动作走审批链，登录态持久）；勿 export HOME（互踢）",
				});
			} else {
				checks.push({
					id: "ease-server", label: "Ease 服务端", status: "warn",
					detail: `状态异常（status=${state || "未知"}${message ? `：${message.slice(0, 80)}` : ""}）`,
					suggestion: "serve 未运行是常态静默（桥自动待恢复）；需要时启动 ease 服务端（默认端口 13521）",
				});
			}
		} else {
			checks.push({
				id: "ease-server", label: "Ease 服务端", status: "warn",
				detail: `不可达：${status.error ?? ((status.stderr || status.stdout).trim().slice(0, 80) || `exit ${status.exitCode}`)}`,
				suggestion: "serve 未运行是常态静默（桥自动待恢复）；需要时启动 ease 服务端（默认端口 13521）",
			});
		}
	}
	return checks;
}
