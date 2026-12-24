import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicReplace, restrictToOwner } from "../infra/platform.ts";

/**
 * 配置文件统一读写：JSON 为唯一权威格式（与 pi agent 配置一致）。
 * 迁移期：JSON 缺失时读同名旧 .yaml（parseLegacyYamlObject，极简解析），
 * 写入一律回 JSON；写回后可用 removeLegacyYaml 清理旧文件。
 */

/** 原子写单点内核：调用方保证目录已建（writeJsonAtomic / writeJsonAtomicDeferred 共用）。 */
function writeJsonAtomicPrepared(file: string, value: unknown): void {
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		atomicReplace(temporary, file);
		try { restrictToOwner(file); } catch { /* ACL 收紧失败不阻塞写入 */ }
	} finally {
		if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
	}
}

/** 原子写私有 JSON 文件（600）；写入失败保留原文件。Windows 上目标被占用时有界重试（BRD-013 R4 atomicReplace）。
 * BRD-013 R4：写回后收紧为仅属主（POSIX 与临时文件 0600 模式一致，幂等；win32 mode 位无效——icacls 切继承+仅当前用户），
 * 失败吞错不阻塞（doctor permissions 项会呈现过宽）。 */
export function writeJsonAtomic(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeJsonAtomicPrepared(file, value);
}

/** F30（BRD-048）：延迟求值原子写——载荷由 compute() 在写盘点内最后时刻求值（mkdir 之后、写暂存之前）。
 * 读-改-写调用方借此把「重读最新值」收敛到写盘序内，跨进程并发丢更新窗口从「读 → rename 全程」
 * 缩到「重读 → rename」；完全消除需跨进程文件锁，超该批微修面。 */
export function writeJsonAtomicDeferred(file: string, compute: () => unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeJsonAtomicPrepared(file, compute());
}

/**
 * 每日任务跨进程认领：`wx` 独占创建 `<dir>/<prefix>-<day>.token`（O_EXCL 语义，与
 * workspace 锁同款原子性），成功返回 true；token 已存在 = 本进程或其他进程已认领当日，
 * 返回 false。崩溃安全（无需释放，文件名内嵌日期，自动清理 8 天前旧 token——有界磁盘纪律）。
 * 用于每日低峰单次车道（反思 / 复盘）防止重启窗口双进程并存或状态文件写丢失时的同日双跑重复推送。
 * 目录不可写等异常原样抛出，由调用方决定回退策略。
 */
export function claimDailyRun(dir: string, prefix: string, day: string): boolean {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, `${prefix}-${day}.token`);
	try {
		fs.writeFileSync(file, `${JSON.stringify({ day, claimedAt: new Date().toISOString() })}\n`, { mode: 0o600, flag: "wx" });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw err;
	}
	// 清理 8 天前的旧 token（YYYY-MM-DD 字典序即时间序；失败不阻塞认领）
	try {
		const cutoff = new Date(`${day}T00:00:00`);
		cutoff.setDate(cutoff.getDate() - 8);
		const cutoffDay = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;
		for (const name of fs.readdirSync(dir)) {
			const m = /^(\d{4}-\d{2}-\d{2})\.token$/.exec(name.slice(prefix.length + 1));
			if (!m || m[1]! >= cutoffDay) continue;
			fs.rmSync(path.join(dir, name), { force: true });
		}
	} catch { /* 清理失败不影响本次认领 */ }
	return true;
}

/** 同名旧 yaml 路径（迁移期）；非 .json 文件返回 null。 */
export function legacyYamlPath(file: string): string | null {
	return file.endsWith(".json") ? `${file.slice(0, -".json".length)}.yaml` : null;
}

/** 旧同名 yaml 存在则删除（JSON 写回后调用）；错误忽略。 */
export function removeLegacyYaml(file: string): void {
	const legacy = legacyYamlPath(file);
	if (!legacy) return;
	try {
		if (fs.existsSync(legacy)) fs.unlinkSync(legacy);
	} catch {
		/* 旧文件删除失败不致命 */
	}
}

/**
 * 读配置对象：JSON 权威；缺失时回退同名旧 .yaml。
 * 文件缺失（含 yaml 也缺失）返回 null；JSON 非法（非对象）抛错。
 */
export function readConfigObject(file: string): Record<string, unknown> | null {
	if (fs.existsSync(file)) {
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			throw new Error(`配置必须是 JSON 对象: ${file}`);
		}
		return value as Record<string, unknown>;
	}
	const legacy = legacyYamlPath(file);
	if (!legacy || !fs.existsSync(legacy)) return null;
	const value = parseLegacyYamlObject(fs.readFileSync(legacy, "utf8"));
	if (!value) return null;
	return value;
}

/** 读配置对象；缺失或非法一律按空对象处理（用于损坏文件重建）。 */
export function readConfigObjectSafe(file: string): Record<string, unknown> {
	try {
		return readConfigObject(file) ?? {};
	} catch {
		return {};
	}
}

/* ---------------- 迁移期极简 YAML 解析 ---------------- */

/** 迁移期解析值（旧 YAML 仅出现 bool/number/string、两层映射与对象列表）。 */
export type LegacyYamlValue =
	| LegacyYamlScalar
	| Record<string, LegacyYamlScalar>
	| Array<Record<string, LegacyYamlScalar>>;
type LegacyYamlScalar = boolean | number | string;

function parseLegacyScalar(v: string): LegacyYamlScalar {
	if (v === "true") return true;
	if (v === "false") return false;
	if (/^-?\d+$/.test(v)) return Number(v);
	return v;
}

/**
 * 极简 YAML 解析（仅限旧 minipibot 配置的两/三层结构：顶层 key、嵌套映射、对象列表）。
 * 不支持的语法（锚点/多行字符串/流式集合/深层嵌套）返回 null 按不可用处理。
 * 导出供 scheduler/doctor 的迁移期读取复用。
 */
export function parseLegacyYamlObject(raw: string): Record<string, LegacyYamlValue> | null {
	try {
		const lines = raw.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
		if (!lines.some((l) => !l.startsWith(" ") && l.includes(":"))) return null;
		const result: Record<string, LegacyYamlValue> = {};
		/** 当前顶层 key（缩进 0 的最近一行）；其值按后续行形态在映射/列表间确定 */
		let topKey: string | null = null;
		/** 当前二级嵌套映射（如 channels: 下的 wecom:） */
		let current: Record<string, LegacyYamlScalar> | null = null;
		/** 当前二级对象列表（jobs: 下的 - name: ...） */
		let list: Array<Record<string, LegacyYamlScalar>> | null = null;
		let listEntry: Record<string, LegacyYamlScalar> | null = null;
		for (const line of lines) {
			const text = line.trim();
			// 列表项（- key: value）：新条目
			if (text.startsWith("- ")) {
				if (!topKey || current) return null;
				const rest = text.slice(2);
				const eq = rest.indexOf(":");
				if (eq <= 0) return null;
				if (!list) {
					list = [];
					result[topKey] = list;
				}
				listEntry = {};
				list.push(listEntry);
				listEntry[rest.slice(0, eq).trim()] = parseLegacyScalar(rest.slice(eq + 1).trim());
				continue;
			}
			const indent = line.length - text.length;
			const eq = text.indexOf(":");
			if (eq <= 0) return null; // 不认识的行放弃解析
			const key = text.slice(0, eq).trim();
			const value = text.slice(eq + 1).trim();
			if (indent === 0) {
				topKey = key;
				current = null;
				listEntry = null;
				list = null;
				if (value === "") {
					// 值形态（映射/列表）由后续行决定；先置空映射占位
					if (!(key in result)) result[key] = {};
				} else {
					result[key] = parseLegacyScalar(value);
				}
			} else if (indent >= 2 && value === "" && !listEntry) {
				// 二级嵌套映射头（如 channels: 下的 wecom:）
				if (list) return null;
				if (!topKey || !(result[topKey] instanceof Object) || Array.isArray(result[topKey])) return null;
				current = {};
				(result[topKey] as Record<string, LegacyYamlValue>)[key] = current;
			} else if (listEntry && indent >= 4) {
				listEntry[key] = parseLegacyScalar(value);
			} else if (indent >= 2 && current) {
				current[key] = parseLegacyScalar(value);
			} else {
				return null;
			}
		}
		return result;
	} catch {
		return null;
	}
}
