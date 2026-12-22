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
		// --in-update：/update 的运行时安装子进程专用——运行时锁与 pending 事务归父进程
		// （/update 编排进程）所有，子进程复验锁/门只会死锁或误拒；其余入口（含手工 CLI）
		// 仍走锁 + 门，防与应用更新互踩。
		const inUpdate = args.includes("--in-update");
		const piArgs = args.filter((a) => a !== "--in-update");
		let manifest: string | undefined;
		const mi = piArgs.indexOf("--manifest");
		if (mi >= 0) {
			manifest = piArgs[mi + 1];
			if (!manifest || manifest.startsWith("-")) throw new Error("用法: --manifest 需要清单文件路径");
			piArgs.splice(mi, 2);
		}
		const run = async (fn: () => Promise<string>) => {
			if (inUpdate) return fn();
			return withRuntimeLock(stateDir, async () => {
				if (hasPendingUpdate(stateDir)) throw new Error("应用更新尚未结束，暂不能修改 Pi 运行时。");
				return fn();
			});
		};
		const summary = await run(async () => {
			if (action === "install") return installRuntime(stateDir, { sources: piArgs });
			if (action === "remove" && piArgs.length) return installRuntime(stateDir, { remove: piArgs });
			if (action === "update") {
				if (manifest) {
					if (piArgs.length) throw new Error("用法: minipibot pi update --manifest <清单路径> [--in-update]");
					return installRuntime(stateDir, { update: true, manifest });
				}
				if (!piArgs.length || (piArgs.length === 1 && piArgs[0] === "--extensions")) {
					return installRuntime(stateDir, { update: true });
				}
			}
			if (action === "uninstall" && !piArgs.length) return uninstallRuntime(stateDir);
			throw new Error("用法: minipibot pi install [npm:<包>|<本地.tgz|目录>...] | pi remove <包名>... | pi update [--extensions] [--manifest <路径>] | pi uninstall | pi list");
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
	usage: "pi [list | install [npm:<包>|<本地.tgz|目录>...] | remove <包名>... | update [--extensions] [--manifest <路径>] | uninstall]",
	run: runPi,
};
