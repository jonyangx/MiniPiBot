import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicReplace, restrictToOwner } from "../infra/platform.ts";

/** 原子安全写入文本文件（独立 UUID 暂存文件、0600 权限先行、atomicReplace 替换 + 属主收紧）。 */
export function writeTextAtomic(p: string, content: string): void {
	fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
	const tmp = `${p}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
		atomicReplace(tmp, p);
		try {
			restrictToOwner(p);
		} catch {
			/* 权限收紧失败不致命 */
		}
	} catch (err) {
		try { fs.rmSync(tmp, { force: true }); } catch { /* 清理尽力而为 */ }
		throw err;
	}
}

export function readEnvFile(p: string): Map<string, string> {
	const map = new Map<string, string>();
	try {
		if (!fs.existsSync(p)) return map;
		for (const line of fs.readFileSync(p, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const eq = trimmed.indexOf("=");
			if (eq <= 0) continue;
			map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
		}
	} catch {
		/* 读取失败按空处理 */
	}
	return map;
}

/** 启动和诊断共用解析。编辑时保留原始引号，读取有效值时解开成对引号。 */
export function readDotenv(p: string): Record<string, string> {
	const values = readEnvFile(p);
	for (const [key, value] of values) {
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			values.set(key, value.slice(1, -1));
		}
	}
	return Object.fromEntries(values);
}

/** 写 env 文件（拒绝键值中的换行符防注入，0600 原子写盘）。 */
export function writeEnvFile(p: string, map: Map<string, string>): void {
	const lines: string[] = [];
	for (const [k, v] of map.entries()) {
		if (/[\r\n=]/.test(k) || !k.trim()) throw new Error(`env 键非法：${JSON.stringify(k)}`);
		if (/[\r\n]/.test(v)) throw new Error(`env 键 ${k} 的值不能包含换行符`);
		lines.push(`${k}=${v}`);
	}
	writeTextAtomic(p, `${lines.join("\n")}\n`);
}
