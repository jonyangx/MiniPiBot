/**
 * 二进制构建入口：直接调用 CLI main，无 import.meta.url 守卫。
 * 仅用于打包，不参与正常运行（正常入口 bin/minipibot.js 保留守卫）。
 * BRD-015 D3：`gateway mcp-stdio` 先于 main 分派——动态 import 纯转发薄壳，
 * 绝不创建 Pi SDK 运行时/ModelRuntime（静态 main import 只加载模块，不触发 SDK 动态装配）。
 */
async function bootstrap(): Promise<void> {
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
