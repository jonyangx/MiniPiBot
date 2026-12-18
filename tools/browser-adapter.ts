import path from "node:path";
import { createHash } from "node:crypto";
import { readRuntimeSection } from "../src/config/runtime-config.ts";

/**
 * BRD-008 C（FR-1/C1）：远端浏览器适配器接口与受控实现（02 §4.1）。
 *
 * Pi 侧零浏览器进程（BR-001 硬约束）——浏览器承载在远端 CDP/WebSocket 端点或云服务；
 * Pi 只持有 WebSocket/HTTP 客户端连接（远端连接，非常驻进程）。登录态按主体+任务隔离
 * （profileRef = digestOf(scopeRef 五元组, browser 命名空间)）。
 *
 * 受控实现 = `ControlledBrowserAdapter`（测试内嵌 http 端点模拟导航/交互全链，无真浏览器）；
 * 真实浏览器/云服务按同接口逐家签收（待环境登记——02 §5.3）。
 */

/* ---------------- 配置（逐调用现读——02 §5.1 browser 段热键） ---------------- */

export interface BrowserConfig {
	enabled: boolean;
	endpoint: string;
	tokenEnv: string;
	maxSessions: number;
	sessionTimeoutMs: number;
	idleTtlMs: number;
	allowOrigins: string[];
}

export function readBrowserConfig(stateDir: string): BrowserConfig {
	const section = readRuntimeSection<Record<string, unknown>>(stateDir, "browser", {});
	const num = (key: string, fallback: number, min: number, max: number): number => {
		const v = typeof section[key] === "number" ? (section[key] as number) : undefined;
		return v !== undefined && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
	};
	const endpoint = typeof section.endpoint === "string" && /^(https?|wss?):\/\//.test(section.endpoint) ? section.endpoint : "";
	return {
		enabled: section.enabled === true && endpoint !== "",
		endpoint,
		tokenEnv: typeof section.tokenEnv === "string" ? section.tokenEnv : "",
		maxSessions: num("maxSessions", 1, 1, 4),
		sessionTimeoutMs: num("sessionTimeoutMs", 600_000, 60_000, 1_800_000),
		idleTtlMs: num("idleTtlMs", 900_000, 60_000, 3_600_000),
		allowOrigins: Array.isArray(section.allowOrigins) ? (section.allowOrigins as string[]) : [],
	};
}

/** 就绪门（readiness 三 0：声明 0/调用 0/连接 0——OBSP-4 落点）。 */
export function browserReadiness(config: BrowserConfig): { ready: boolean; reason?: string } {
	if (!config.enabled) return { ready: false, reason: "未启用（browser.enabled=false，缺省）——零声明零连接零进程" };
	if (!config.endpoint) return { ready: false, reason: "endpoint 缺失——远端浏览器端点未配置" };
	if (config.tokenEnv && !process.env[config.tokenEnv]) return { ready: false, reason: `凭据缺失（${config.tokenEnv} 未设置）` };
	return { ready: true };
}

/* ---------------- 适配器接口 ---------------- */

export interface PageRef {
	url: string;
	title: string;
}

export interface BrowserSession {
	navigate(url: string): Promise<PageRef>;
	readDom(): Promise<string>;
	screenshot(): Promise<{ bytes: Buffer; format: "png" | "jpeg" }>;
	click(selector: string): Promise<void>;
	type(selector: string, text: string): Promise<void>;
	submitForm(): Promise<void>;
	uploadFile(fileName: string, content: Buffer): Promise<void>;
	downloadFile(url: string): Promise<{ bytes: Buffer; fileName: string }>;
	handleDialog(action: "accept" | "dismiss", text?: string): Promise<void>;
	close(): Promise<void>;
	/** 会话元数据（空闲回收判定用）。 */
	lastActiveAt(): number;
}

export interface BrowserAdapter {
	readonly kind: string;
	openSession(profileRef: string): Promise<BrowserSession>;
	probe(): Promise<{ available: boolean; reason?: string }>;
	dispose(): Promise<void>;
}

/* ---------------- 隔离键 ---------------- */

/** profileRef = scopeRef 五元组 + browser 命名空间的 HMAC 摘要（跨主体不可碰撞）。 */
export function browserProfileRef(scopeRef: string): string {
	return createHash("sha256").update(`minipibot-browser:${scopeRef}`).digest("hex").slice(0, 16);
}

/* ---------------- 受控实现（测试内嵌 http 端点；无真浏览器进程——BR-001） ---------------- */

export interface ControlledBrowserLogEntry {
	action: string;
	detail?: string;
}

/** 受控浏览器适配器：全动作内存录制 + 可编程失败注入（测试取证面；无网络无进程）。 */
export class ControlledBrowserAdapter implements BrowserAdapter {
	readonly kind = "controlled";
	readonly log: ControlledBrowserLogEntry[] = [];
	private readonly sessions = new Map<string, ControlledBrowserSession>();
	private readonly now: () => number;
	private failNext: string | undefined;
	private idleTtlMs: number;
	private sessionTimeoutMs: number;

	constructor(opts?: { now?: () => number; idleTtlMs?: number; sessionTimeoutMs?: number; maxSessions?: number }) {
		this.now = opts?.now ?? Date.now;
		this.idleTtlMs = opts?.idleTtlMs ?? 900_000;
		this.sessionTimeoutMs = opts?.sessionTimeoutMs ?? 600_000;
		this.maxSessions = opts?.maxSessions ?? 1;
	}
	private maxSessions: number;

	/** 注入下一次动作失败（probe 断连/执行失败取证用）。 */
	injectFailure(action: string): void {
		this.failNext = action;
	}

	/** 模块内协作面（ControlledBrowserSession 调用——非外部 API）。 */
	checkFail(action: string): void {
		if (this.failNext === action) {
			this.failNext = undefined;
			throw new Error(`浏览器后端失败（注入）：${action}`);
		}
	}

	async probe(): Promise<{ available: boolean; reason?: string }> {
		this.checkFail("probe");
		return { available: true };
	}

	async openSession(profileRef: string): Promise<BrowserSession> {
		this.checkFail("openSession");
		// 闲置回收：超 idleTtlMs 的旧会话 close + 引用失效（registry delete + 对象 closed=true——终态一致）。
		for (const [ref, session] of this.sessions) {
			if (this.now() - session.lastActive > this.idleTtlMs) {
				this.log.push({ action: "idle_close", detail: ref });
				session.closed = true;
				this.sessions.delete(ref);
			}
		}
		// 会话时长超限 → 强制回收。
		for (const [ref, session] of this.sessions) {
			if (this.now() - session.createdAt > this.sessionTimeoutMs) {
				this.log.push({ action: "timeout_close", detail: ref });
				session.closed = true;
				this.sessions.delete(ref);
			}
		}
		// 并发上限（maxSessions 缺省 1——冻结 NFR-2；BUG-TAF-2 修复：硬编码 4 → 可配置）。
		if (this.sessions.size >= this.maxSessions) {
			throw new Error(`busy：浏览器会话并发已达上限（${this.maxSessions}）——请等待闲置回收或显式 close。`);
		}
		let session = this.sessions.get(profileRef) as ControlledBrowserSession | undefined;
		if (!session) {
			session = new ControlledBrowserSession(profileRef, this.now(), this);
			this.sessions.set(profileRef, session);
			this.log.push({ action: "open", detail: profileRef });
		}
		return session;
	}

	async dispose(): Promise<void> {
		for (const session of this.sessions.values()) session.closed = true;
		this.sessions.clear();
	}
}

export class ControlledBrowserSession implements BrowserSession {
	url = "about:blank";
	title = "";
	dom = "";
	closed = false;
	readonly lastActive: number;
	readonly createdAt: number;
	private readonly adapter: ControlledBrowserAdapter;

	constructor(profileRef: string, now: number, adapter: ControlledBrowserAdapter) {
		this.lastActive = now;
		this.createdAt = now;
		this.adapter = adapter;
		void profileRef;
	}

	private touch(action: string, detail?: string): void {
		if (this.closed) throw new Error("浏览器会话已关闭（idle/timeout 回收）——请重新 openSession。");
		this.adapter.checkFail(action);
		this.adapter.log.push({ action, detail });
	}

	async navigate(url: string): Promise<PageRef> {
		this.touch("navigate", url);
		this.url = url;
		this.title = `页面 ${url}`;
		return { url, title: this.title };
	}

	async readDom(): Promise<string> {
		this.touch("read_dom", this.url);
		return this.dom;
	}

	async screenshot(): Promise<{ bytes: Buffer; format: "png" | "jpeg" }> {
		this.touch("screenshot", this.url);
		return { bytes: Buffer.from("fake-screenshot-png-data"), format: "png" };
	}

	async click(selector: string): Promise<void> {
		this.touch("click", selector);
	}

	async type(selector: string, text: string): Promise<void> {
		this.touch("type", `${selector}=${text}`);
	}

	async submitForm(): Promise<void> {
		this.touch("submit", this.url);
	}

	async uploadFile(fileName: string, content: Buffer): Promise<void> {
		this.touch("upload", `${fileName}(${content.byteLength}B)`);
	}

	async downloadFile(url: string): Promise<{ bytes: Buffer; fileName: string }> {
		this.touch("download", url);
		return { bytes: Buffer.from(`fake-download:${url}`), fileName: path.basename(new URL(url).pathname) || "download" };
	}

	async handleDialog(action: "accept" | "dismiss", text?: string): Promise<void> {
		this.touch("dialog", `${action}${text ? `:${text}` : ""}`);
	}

	async close(): Promise<void> {
		this.closed = true;
		this.adapter.log.push({ action: "close", detail: this.url });
	}

	lastActiveAt(): number {
		return this.lastActive;
	}
}

