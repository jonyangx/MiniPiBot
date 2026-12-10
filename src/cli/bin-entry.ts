/**
 * 二进制构建入口：直接调用 CLI main，无 import.meta.url 守卫。
 * 仅用于打包，不参与正常运行（正常入口 bin/minipibot.js 保留守卫）。
 * 产物自声明部署路径：index.ts 模块作用域守卫以 MINIPIBOT_COMPILED_EXECUTABLE
 * 区分「已被入口驱动」，bundle 内 import.meta.url === argv[1]（包文件本身），
 * 必须先设 env 再动态 import，否则守卫触发导致 main 双跑。
 * BRD-015 D3：`gateway mcp-stdio` 先于 main 分派——动态 import 纯转发薄壳，
 * 绝不创建 Pi SDK 运行时/ModelRuntime（静态 main import 只加载模块，不触发 SDK 动态装配）。
 */
import path from "node:path";

async function bootstrap(): Promise<void> {
	if (!process.env.MINIPIBOT_COMPILED_EXECUTABLE && process.argv[1]) {
		process.env.MINIPIBOT_COMPILED_EXECUTABLE = path.resolve(process.argv[1]);
	}
	const argv = process.argv.slice(2);
	if (argv[0] === "gateway" && argv[1] === "mcp-stdio") {
		const { runMcpStdioBridge } = await import("../gateway/mcp-stdio.ts");
		const code = await runMcpStdioBridge(argv.slice(2));
		process.exit(code);
	}
	const { main } = await import("./index.ts");
	main(argv)
		.then((code) => process.exit(code))
		.catch((err: unknown) => {
			console.error("[minipibot]", err);
			process.exit(1);
		});
}

void bootstrap();
