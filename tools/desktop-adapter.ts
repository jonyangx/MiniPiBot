import { readRuntimeSection } from "../src/config/runtime-config.ts";

/**
 * BRD-008 C（FR-2/C2）：桌面适配器接口与受控实现（02 §4.2）。
 * Pi 侧零 GUI 进程（BR-001）——桌面服务运行在授权测试机/远端；Pi 只持有客户端连接。
 */

export interface DesktopConfig {
	enabled: boolean;
	endpoint: string;
	tokenEnv: string;
	sessionTimeoutMs: number;
	allowedWindows: string[];
}

export function readDesktopConfig(stateDir: string): DesktopConfig {
	const section = readRuntimeSection<Record<string, unknown>>(stateDir, "desktop", {});
	const endpoint = typeof section.endpoint === "string" && /^https?:\/\//.test(section.endpoint) ? section.endpoint : "";
	return {
		enabled: section.enabled === true && endpoint !== "",
		endpoint,
		tokenEnv: typeof section.tokenEnv === "string" ? section.tokenEnv : "",
		sessionTimeoutMs: typeof section.sessionTimeoutMs === "number" ? (section.sessionTimeoutMs as number) : 600_000,
		allowedWindows: Array.isArray(section.allowedWindows) ? (section.allowedWindows as string[]) : [],
	};
}

export function desktopReadiness(config: DesktopConfig): { ready: boolean; reason?: string } {
	if (!config.enabled) return { ready: false, reason: "未启用（desktop.enabled=false，缺省）——零连接零进程" };
	if (!config.endpoint) return { ready: false, reason: "endpoint 缺失" };
	if (config.tokenEnv && !process.env[config.tokenEnv]) return { ready: false, reason: `凭据缺失（${config.tokenEnv}）` };
	return { ready: true };
}

export interface DesktopWindow {
	windowId: string;
	title: string;
}

export interface DesktopSession {
	listAuthorizedWindows(): Promise<DesktopWindow[]>;
	screenshot(windowId: string): Promise<{ bytes: Buffer }>;
	input(windowId: string, action: "click" | "type" | "key" | "scroll", payload?: string): Promise<void>;
	openPreview(target: string): Promise<{ previewId: string }>;
	closePreview(previewId: string): Promise<void>;
	dispose(): Promise<void>;
}

export interface DesktopAdapter {
	readonly kind: string;
	probe(): Promise<{ available: boolean; reason?: string }>;
	connect(profileRef: string): Promise<DesktopSession>;
	dispose(): Promise<void>;
}

/** 受控桌面适配器：全动作内存录制 + allowedWindows fail-closed 校验 + detached 注入。 */
export class ControlledDesktopAdapter implements DesktopAdapter {
	readonly kind = "controlled";
	readonly log: Array<{ action: string; detail?: string }> = [];
	private detached = false;
	private readonly allowedWindows: string[];
	private now: () => number;

	constructor(opts?: { allowedWindows?: string[]; now?: () => number }) {
		this.allowedWindows = opts?.allowedWindows ?? [];
		this.now = opts?.now ?? Date.now;
	}

	/** 注入断连/失焦（下一次输入拒绝——fail-closed）。 */
	injectDetach(): void {
		this.detached = true;
	}

	async probe(): Promise<{ available: boolean; reason?: string }> {
		if (this.detached) return { available: false, reason: "适配器连接已断开（detached）" };
		return { available: true };
	}

	async connect(profileRef: string): Promise<DesktopSession> {
		if (this.detached) throw new Error("桌面适配器连接已断开——请重新探测。");
		void profileRef;
		return {
			listAuthorizedWindows: async () => {
				this.log.push({ action: "list_windows" });
				return this.allowedWindows.map((title, index) => ({ windowId: `win-${index}`, title }));
			},
			screenshot: async (windowId) => {
				if (this.detached) throw new Error("桌面连接已断开（detached）——下一次输入拒绝。");
				if (!this.allowedWindows.some((title, index) => `win-${index}` === windowId)) {
					throw new Error(`窗口 ${windowId} 不在授权清单内（allowedWindows fail-closed）。`);
				}
				this.log.push({ action: "screenshot", detail: windowId });
				return { bytes: Buffer.from("fake-desktop-screenshot") };
			},
			input: async (windowId, action, payload) => {
				if (this.detached) throw new Error("桌面连接已断开（detached）——下一次输入拒绝（0 副作用）。");
				if (!this.allowedWindows.some((title, index) => `win-${index}` === windowId)) {
					throw new Error(`窗口 ${windowId} 不在授权清单内。`);
				}
				this.log.push({ action: `input:${action}`, detail: `${windowId} ${payload ?? ""}` });
			},
			openPreview: async (target) => {
				this.log.push({ action: "preview_open", detail: target });
				return { previewId: `preview-${Date.now()}` };
			},
			closePreview: async (previewId) => {
				this.log.push({ action: "preview_close", detail: previewId });
			},
			dispose: async () => {
				this.log.push({ action: "dispose" });
			},
		};
	}

	async dispose(): Promise<void> {
		this.log.push({ action: "adapter_dispose" });
	}
}
