import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";

export type CheckStatus = "ok" | "warn" | "error" | "info";

export interface DoctorCheck {
	id: string;
	label: string;
	status: CheckStatus;
	detail: string;
	suggestion?: string;
	/** --fix 时执行；返回修复说明。state-dirs 的 fix 会先于其余检查执行。 */
	fix?: () => string;
	/** 已执行的修复说明（仅 opts.fix 时出现）。 */
	fixedNote?: string;
}

export interface DoctorContext {
	env: Record<string, string | undefined>;
	platform: string;
	nodeVersion: string;
	now: Date;
	pidAlive: (pid: number) => boolean;
	exists: (p: string) => boolean;
	statfs: (p: string) => { bsize: number; bavail: number };
	readText: (p: string) => string;
	/** systemctl is-active 的结果；null = systemd 上没有该 unit。 */
	systemdActive: () => "active" | "inactive" | "failed" | null;
	/** BRD-013 R8：平台探测命令转发（launchctl/schtasks/wsl/reg/chcp；默认真实 spawnSync，测试注入）。 */
	run?: (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
	/** 深度模型探测（默认真实 createBotRuntime；测试注入 fake）。 */
	modelProbe: (config: AppConfig, apiKey?: string) => Promise<{ provider: string; id: string }>;
}

export function cmpVersion(version: string, minMajor: number, minMinor: number): number {
	const [major = 0, minor = 0] = version.split(".").map((n) => Number(n) || 0);
	return major !== minMajor ? major - minMajor : minor - minMinor;
}

export function dirSize(dir: string): number {
	let total = 0;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const e of entries) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) total += dirSize(p);
		else if (e.isFile()) {
			try {
				total += fs.statSync(p).size;
			} catch {
				/* raced delete */
			}
		}
	}
	return total;
}

export const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)}MB`;

export function doctorExitCode(checks: DoctorCheck[]): number {
	return checks.some((c) => c.status === "error") ? 1 : 0;
}
