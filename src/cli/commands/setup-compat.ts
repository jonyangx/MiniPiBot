/**
 * BRD-016 R2：`runSetupCommand` 兼容出口（旧 src/config/setup-cli.ts 同语义）。
 * 既有 setup 测试与脚本可继续以函数形态调用 setup 分发；新代码请用 setupCommand
 * （CliCommand，支持 --json/--help/统一退出码）。
 */
import type { AppConfig } from "../../config/config.ts";
import { dispatchSetup } from "./config.ts";

/** 执行 setup 子命令，返回进程退出码（0 成功 / 1 失败）；摘要打印 stdout、错误打印 stderr。 */
export function runSetupCommand(config: AppConfig, argv: string[]): number {
	try {
		console.log(dispatchSetup(config, argv).summary);
		return 0;
	} catch (err) {
		console.error(`setup 失败: ${(err as Error).message}`);
		return 1;
	}
}
