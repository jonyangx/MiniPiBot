import type { ApprovalGate } from "../chat/approval.ts";
import type { ClarifyService } from "../chat/clarify.ts";
import type { AppConfig } from "../config/config.ts";
import { redactText } from "../infra/redact.ts";
import { orcaActionId, readBridgeState } from "./orca-bridge.ts";
import { IssueStore } from "./self-repair-store.ts";
import { scrubTaskText } from "./task-notify.ts";

export interface InboxStatus {
	count: number;
	render(): Promise<string>;
}

interface InboxDeps {
	config: AppConfig;
	chatKey: string;
	approvalGate?: ApprovalGate;
	clarify?: ClarifyService;
	memoryCandidates?: { pendingCount(key: string): number };
	skillEvolution?: { reviewCount(key: string): Promise<number> };
	router?: { pendingExperienceCount(key: string): Promise<number> };
}

export function inboxStatus(deps: InboxDeps, now = Date.now()): InboxStatus {
	const { config, chatKey } = deps;
	const actions: { expires: number; line: string }[] = [];
	const summary = (text: string) => scrubTaskText(redactText(text), config.stateDir).replace(/\s+/g, " ").slice(0, 70);
	const ttl = (expires: number) => `剩余 ${Math.ceil((expires - now) / 1000)} 秒`;
	for (const p of deps.approvalGate?.pendingActions(chatKey) ?? []) {
		actions.push({ expires: p.expires, line: `#${p.seq} ${p.kind} · ${p.risk ?? "待核对"} · ${summary(p.title)} · ${ttl(p.expires)}
/approve ${p.seq} · /deny ${p.seq} <意见>` });
	}
	for (const c of deps.clarify?.pendingActions(chatKey) ?? []) {
		const id = c.id.slice(0, 8);
		actions.push({ expires: c.expiresAt, line: `澄清 ${id} · ${summary(c.question)} · ${c.choices.length} 项 · ${ttl(c.expiresAt)}
/clarify ${id} ${c.choices.length ? "<序号>" : "其他：<答复>"}` });
	}
	if (config.orca.bridgeEnabled && !chatKey.startsWith("local:")) {
		const state = readBridgeState(config.stateDir);
		const waits = new Set<string>();
		for (const a of state.pendingAsks ?? []) {
			if (a.originChatKey && a.originChatKey !== chatKey) continue;
			const id = orcaActionId(a.msgId);
			if (a.type === "agentWait") waits.add(a.msgId.slice(5));
			const command = a.type === "agentWait" ? "/orca status" : /escalat/i.test(a.type)
				? `/orca allow ${id} · /orca deny ${id}` : `/orca reply ${id} <答复>`;
			actions.push({ expires: Infinity, line: `Orca · ${summary(a.title)}\n${command}` });
		}
		for (const t of state.tracked ?? []) {
			if ((t.lastAgentWait || t.waitedNotified) && !waits.has(t.dispatchId) && (!t.originChatKey || t.originChatKey === chatKey)) {
				actions.push({ expires: Infinity, line: `Orca · ${summary(t.title ?? t.dispatchId)} 等待输入 · /orca status` });
			}
		}
	}
	actions.sort((a,b) => a.expires - b.expires);
	return {
		count: actions.length,
		async render() {
			const reviews: string[] = [];
			const add = (name: string, count: number, command: string) => {
				if (count) reviews.push(`${name} ${count} · ${command}`);
			};
			add("记忆", deps.memoryCandidates?.pendingCount(chatKey) ?? 0, "/memory");
			add("编码经验", await deps.router?.pendingExperienceCount(chatKey) ?? 0, "/experience");
			add("Skill", await deps.skillEvolution?.reviewCount(chatKey) ?? 0, "/skill versions · /skill review");
			if (config.selfRepair.enabled) add("自修", new IssueStore(config.stateDir).list().filter(i => ["open", "pending-release"].includes(i.status)).length, "/reflect");
			if (!actions.length && !reviews.length) return "当前没有任何待你裁决或审阅的事项。";
			return [
				...(actions.length ? ["待你裁决", ...actions.map(a => a.line)] : []),
				...(reviews.length ? ["待审阅", ...reviews] : []),
			].join("\n");
		},
	};
}
