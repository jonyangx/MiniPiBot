import path from "node:path";
import { randomUUID } from "node:crypto";
import { acquireExclusiveLock } from "../infra/tool-audit.ts";
import { readConfigJson, writeConfigJson } from "./runtime-config.ts";

/** Serialize approval mutations from the live service and local CLI. */
export function updateApprovalConfig<T>(stateDir: string, update: (section: Record<string, unknown>) => T): T {
	const release = acquireExclusiveLock(path.join(stateDir, ".approval-config.lock"), randomUUID());
	if (!release) throw new Error("审批配置正在更新或不可写，请稍后重试。");
	try {
		const doc = readConfigJson(stateDir);
		const current = doc.approval;
		const section = current && typeof current === "object" && !Array.isArray(current) ? { ...current } : {};
		const result = update(section);
		doc.approval = section;
		writeConfigJson(stateDir, doc);
		return result;
	} finally {
		release();
	}
}
