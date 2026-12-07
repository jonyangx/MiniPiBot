/**
 * BRD-016 R2.2：私有 Pi 运行时管理命令（install/remove/update/uninstall/list）。
 * CLI 参数解析与打印自 src/ops/pi-runtime.ts 迁入；pi-runtime.ts 回归纯安装库。
 * uninstall 属破坏性操作（R8.2）：非 TTY 必须显式 --yes。
 */
import { EXIT, confirmDestructive, type CliCommand, type CliContext } from "../framework.ts";
import { Out } from "../output.ts";
import { listRuntime, installRuntime, uninstallRuntime, withRuntimeLock } from "../../ops/pi-runtime.ts";
import { hasPendingUpdate } from "../../ops/update-recovery.ts";

export async function runPi(ctx: CliContext): Promise<number> {
	const out = new Out(ctx.io, ctx.flags);
	const [action, ...args] = ctx.args;
	const stateDir = ctx.config.stateDir;
	if (!action || action === "list") {
		return out.json({ runtime: listRuntime(stateDir) }, listRuntime(stateDir));
	}
	if (action === "uninstall") {
		if (!ctx.flags.yes && !(await confirmDestructive(ctx, "卸载私有 Pi 运行时（<stateDir>/extensions/ 保留）"))) return EXIT.usage;
	}
	try {
		const summary = await withRuntimeLock(stateDir, async () => {
			if (hasPendingUpdate(stateDir)) throw new Error("应用更新尚未结束，暂不能修改 Pi 运行时。");
			if (action === "install") return installRuntime(stateDir, { sources: args });
			if (action === "remove" && args.length) return installRuntime(stateDir, { remove: args });
			if (action === "update" && (!args.length || (args.length === 1 && args[0] === "--extensions"))) {
				return installRuntime(stateDir, { update: true });
			}
			if (action === "uninstall" && !args.length) return uninstallRuntime(stateDir);
			throw new Error("用法: minipibot pi install [npm:<包>|<本地.tgz|目录>...] | pi remove <包名>... | pi update [--extensions] | pi uninstall | pi list");
		});
		if (action !== "uninstall" && !ctx.flags.json) summarySuffix(out, "运行中的服务重启后使用新版本。");
		return out.json({ summary }, summary);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return out.error(`Pi 管理失败: ${message}`, message.startsWith("用法:") ? EXIT.usage : EXIT.error);
	}
}

function summarySuffix(out: Out, text: string): void {
	out.note(text);
}

export const command: CliCommand = {
	name: "pi",
	summary: "私有 Pi 运行时管理（SDK 与扩展安装/切换/卸载）",
	usage: "pi [list | install [npm:<包>|<本地.tgz|目录>...] | remove <包名>... | update [--extensions] | uninstall]",
	run: runPi,
};
