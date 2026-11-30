/**
 * 二进制构建入口：直接调用 CLI main，无 import.meta.url 守卫。
 * 仅用于打包，不参与正常运行（正常入口 bin/minipibot.js 保留守卫）。
 */
import { main } from "./cli.ts";

main(process.argv.slice(2))
	.then((code) => process.exit(code))
	.catch((err: unknown) => {
		console.error("[minipibot]", err);
		process.exit(1);
	});
