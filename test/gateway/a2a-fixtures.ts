import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import net from "node:net";

export function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

export function makeMessageSend(text: string, id: string | number | undefined = 1) {
	const req: Record<string, unknown> = {
		jsonrpc: "2.0",
		method: "message/send",
		params: {
			configuration: { blocking: true },
			message: { kind: "message", role: "user", messageId: randomUUID(), parts: [{ kind: "text", text }] },
		},
	};
	if (id !== undefined) req.id = id;
	return req;
}
