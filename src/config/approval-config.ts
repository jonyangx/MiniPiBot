import { updateConfigJson } from "./runtime-config.ts";

/** Serialize approval mutations from the live service and local CLI. */
export function updateApprovalConfig<T>(stateDir: string, update: (section: Record<string, unknown>) => T): T {
	return updateConfigJson(stateDir, (doc, save) => {
		const current = doc.approval;
		const section = current && typeof current === "object" && !Array.isArray(current) ? { ...current } : {};
		const result = update(section);
		doc.approval = section;
		save();
		return result;
	});
}
