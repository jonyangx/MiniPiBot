import { configuredStateDir } from "../config/config.ts";
import { readTransaction } from "./self-repair-store.ts";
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
		const repair = readTransaction(stateDir);
		if (repair?.phase === "rollback-failed") {
			if (repair.project === "self") throw new Error(repair.rollbackReason ?? "自修回滚失败，需要恢复事务。");
			console.warn("[minipibot] 外部项目回滚失败，保留恢复事务", repair.repairId);
		}
		if (repair?.phase === "installing" || repair?.phase === "rolling-back") {
			const { runBootRollbackCli } = await import("./self-repair-install.ts");
			const status = await runBootRollbackCli(stateDir, repair.repoDir, "恢复中断的自修事务", repair.repairId);
			if (repair.project === "self") {
				throw new Error(status === 0 ? "自修中断，已恢复基线。请由服务管理器重新加载基线。" : "自修中断后的恢复失败，请检查保留的事务。");
			}
			if (status !== 0) console.warn("[minipibot] 外部项目恢复失败，保留恢复事务", repair.repairId);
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
