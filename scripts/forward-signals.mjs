/**
 * 信号转发共用件（F10，BRD-048 单一逻辑源）：bin/minipibot.js shim 与 scripts/dev.mjs
 * 的终止类信号转发 + 退出码映射收敛于此。
 *
 * 语法纪律：bin shim 须在旧 Node 可解析（F5/BRD-047 版本守卫的 friendly 报错不得因
 * 依赖模块语法在守卫前炸掉）——本模块只用 ES2015 基础语法（const/函数声明/for-of/
 * 默认参数/三元），禁 ??、?.、class fields 等新语法。
 *
 * 两面语义差异（有意保留，勿"统一"）：
 *   - bin shim：child 被信号杀死 → 先摘除转发处理器再对自身 re-raise 同一信号——shim
 *     生命周期复刻 CLI（父进程/shell 见 WIFSIGNALED 的信号死法）；re-raise 被吞时按
 *     signalExitCode 兜底退出。
 *   - dev.mjs：child 被信号杀死 → 以 signalExitCode 的 128+n 码正常退出——dev 是开发
 *     便利 wrapper，父进程见普通退出码即可，不 re-raise。
 * 两面共用的部分：FORWARDED_SIGNALS 信号集、child.kill(sig) 转发注册/摘除、128+n
 * 退出码全表（此前 shim 130/129/149/143、dev 仅 130/143 两类——dev 对齐全表是
 * F10 的行为修正）。
 */
const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGBREAK", "SIGHUP"];

/** 注册转发处理器：收到 sig 转投 child（child 对重复投递幂等；child 已退出时 kill 抛错吞掉）。 */
function forwardSignals(child, signals, target = process) {
	for (const sig of signals) {
		target.on(sig, () => {
			try { child.kill(sig); } catch (err) { /* child 已退出 */ }
		});
	}
}

/** 摘除转发处理器（shim 复刻 child 信号死法前必须先做，否则 re-raise 会被处理器再转投给已死 child）。 */
function removeSignalForwarding(signals, target = process) {
	for (const sig of signals) {
		target.removeAllListeners(sig);
	}
}

/** child 被信号杀死时的退出码（128+n 约定；SIGBREAK 无 POSIX 常量号，按 Windows 模拟值收 149）。 */
function signalExitCode(signal) {
	return signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : signal === "SIGBREAK" ? 149 : 143;
}

export { FORWARDED_SIGNALS, forwardSignals, removeSignalForwarding, signalExitCode };
