import path from "node:path";
import { EXIT, type CliCommand } from "../framework.ts";
import { Out } from "../output.ts";
import { createBackup, listBackups, restoreBackup } from "../../ops/backup.ts";
import { isPidAlive, readPidEntry } from "../../ops/service.ts";
import { readRecoveryStatus } from "../../ops/recovery.ts";

const usage = "backup <create [--sessions] [--include-credentials] | list | verify ID | restore ID [--dry-run | --to DIR --yes]> [--dir DIR]";

export const command: CliCommand = {
	name: "backup",
	summary: "备份状态、校验完整性并恢复到新目录",
	usage,
	async run(ctx) {
		const out = new Out(ctx.io, ctx.flags);
		const [verb, ...args] = ctx.args;
		let directory = path.join(ctx.config.stateDir, "backups");
		let target: string | undefined;
		let id: string | undefined;
		let sessions = false;
		let credentials = false;
		let dryRun = false;
		for (let i = 0; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--dir" || (verb === "restore" && arg === "--to")) {
				const value = args[++i];
				if (!value || value.startsWith("-")) return out.error(usage, EXIT.usage);
				if (arg === "--dir") directory = path.resolve(value);
				else target = path.resolve(value);
			} else if (verb === "create" && arg === "--sessions") sessions = true;
			else if (verb === "create" && arg === "--include-credentials") credentials = true;
			else if (verb === "restore" && arg === "--dry-run") dryRun = true;
			else if ((verb === "verify" || verb === "restore") && !id && !arg.startsWith("-")) id = arg;
			else return out.error(usage, EXIT.usage);
		}
		if (verb === "list") {
			const rows = listBackups(directory);
			return out.json(rows, rows.map(row => "invalid" in row ? row.id + " · 清单无效" :
				row.id + " · " + row.files + " 个文件 · " + row.bytes + " 字节" + (row.encrypted ? " · 含加密凭据" : "")).join("\n") || "暂无备份");
		}
		if (verb === "create") {
			const pid = readPidEntry(ctx.config)?.pid;
			if ((pid && isPidAlive(pid)) || readRecoveryStatus(ctx.config)?.lastRun?.kind === "live") {
				return out.error("请先停止服务，再创建一致的备份。");
			}
			const result = createBackup(ctx.config.stateDir, directory, { sessions, credentials });
			return out.json(result, "已创建 " + path.join(directory, result.id) + " · " + result.files + " 个文件 · " + result.bytes + " 字节");
		}
		if (!id || (verb === "restore" && ctx.flags.yes && !dryRun && !target)) return out.error(usage, EXIT.usage);
		const destination = verb === "restore" && ctx.flags.yes && !dryRun ? target : undefined;
		const result = restoreBackup(directory, id, destination);
		const action = destination ? "已恢复到 " + destination : verb === "restore" ? "预演通过，实际恢复请加 --to 新目录 --yes" : "校验通过";
		return out.json({ ...result, restored: !!destination, target: destination }, action + " · " + result.files + " 个文件 · " + result.bytes + " 字节");
	},
};
