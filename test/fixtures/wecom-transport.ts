import { EventEmitter } from "node:events";
import type { TransportLike } from "../../src/channel/wecom.ts";

export class FakeWeComTransport extends EventEmitter implements TransportLike {
	connects = 0;
	disconnects = 0;
	replies: { frame: unknown; id: string; content: string; finish?: boolean }[] = [];
	pushes: { chatid: string; body: Record<string, unknown> }[] = [];
	welcomes: unknown[] = [];
	connect() { this.connects++; }
	disconnect() { this.disconnects++; }
	async replyStream(frame: unknown, id: string, content: string, finish?: boolean) {
		const reply = { frame, id, content, finish };
		this.replies.push(reply);
		if (finish) this.emit("final-reply", reply);
	}
	async sendMessage(chatid: string, body: Record<string, unknown>) { this.pushes.push({ chatid, body }); }
	async replyWelcome(frame: unknown, body: Record<string, unknown>) { this.welcomes.push({ frame, body }); }
}
