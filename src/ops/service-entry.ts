import { configuredStateDir } from "../config/config.ts";
import { readRecoveryStatus } from "./recovery.ts";
import { beginPendingUpdateBoot, recoverInterruptedUpdate, rollbackPendingUpdateBoot } from "./update-recovery.ts";

/** Register an update boot before loading the application so import failures also roll back. */
export async function startServiceProcess(): Promise<void> {
	const stateDir = configuredStateDir();
	let candidate = false;
	try {
		if (readRecoveryStatus({ stateDir })?.lastRun?.kind === "live") {
			throw new Error("另一个服务进程仍存活，请先检查 minipibot status");
		}
		if (await recoverInterruptedUpdate(stateDir)) throw new Error("上次更新中断，已恢复旧版本");
		const updateBoot = await beginPendingUpdateBoot(stateDir);
		if (updateBoot === "busy") throw new Error("另一个 MiniPiBot 进程仍在更新或启动");
		if (updateBoot === "rolled-back") throw new Error("上次更新启动中断，已恢复旧版本");
		candidate = updateBoot === "candidate";
		const { serveMain, serveFatal } = await import("./serve.ts");
		await serveMain(candidate ? stateDir : undefined).catch(serveFatal);
	} catch (error) {
		console.error("[minipibot] fatal:", error);
		if (candidate) {
			try { await rollbackPendingUpdateBoot(stateDir, { onlyCurrentCandidate: true }); }
			catch (rollbackError) { console.error("[ops] 更新后启动失败，回滚失败", rollbackError); }
		}
		process.exit(1);
	}
}
