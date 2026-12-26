import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonDurable } from "../config/durable-write.ts";
import { log } from "../infra/logger.ts";
import { redactText } from "../infra/redact.ts";
import { fetchPublicText, probePublicStatus, validateUrlTarget, type FetchUrlOptions } from "../../tools/fetch-url.ts";

const MAX_WATCHES = 32;
const MAX_PER_OWNER = 8;
const MAX_URL = 1024;
const USAGE = [
	"/watch add <公网URL> [分钟] · 正文变化",
	"/watch status <公网URL> [分钟] · 连续两次失败和恢复",
	"/watch threshold <公网URL> <数值> [分钟] · 纯数字页面达到阈值或回落",
	"/watch list · /watch pause|resume|remove <ID>",
	"检查间隔 5–1440 分钟，默认 60。首次成功建立基线，正文只比较前 20000 字符。",
].join("\n");

interface Watch {
	id: string;
	botId: string;
	owner: string;
	url: string;
	mode: "add" | "status" | "threshold";
	threshold?: number;
	minutes: number;
	nextAt: number;
	paused: boolean;
	failures: number;
	baseline?: string;
	missed?: boolean;
}

interface WatchOptions {
	stateDir: string;
	botId: string;
	isAdmin: (owner: string) => boolean;
	notify: (owner: string, text: string) => Promise<void>;
	fetchOptions?: FetchUrlOptions;
	now?: () => number;
}

function publicUrl(raw: string): string {
	const url = new URL(raw);
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.href.length > MAX_URL) {
		throw new Error("invalid public URL");
	}
	return url.href;
}

function valid(value: unknown): value is Watch {
	if (!value || typeof value !== "object") return false;
	const w = value as Watch;
	return typeof w.id === "string" && /^[0-9a-f]{8}$/.test(w.id) &&
		typeof w.owner === "string" && !!w.owner && w.owner.length <= 128 && typeof w.botId === "string" && w.botId.length <= 128 &&
		typeof w.url === "string" && publicUrl(w.url) === w.url &&
		["add", "status", "threshold"].includes(w.mode) && (w.mode === "threshold" ? Number.isFinite(w.threshold) : w.threshold === undefined) &&
		Number.isInteger(w.minutes) && w.minutes >= 5 && w.minutes <= 1440 &&
		Number.isSafeInteger(w.nextAt) && typeof w.paused === "boolean" && [0, 1, 2].includes(w.failures) &&
		(w.baseline === undefined || (typeof w.baseline === "string" && /^[a-f0-9]{64}$|^(?:true|false|ok)$/.test(w.baseline))) &&
		(w.missed === undefined || typeof w.missed === "boolean");
}

function load(file: string): Watch[] {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return [];
	if (!stat.isFile() || stat.size > 128 * 1024) throw new Error("invalid watches file");
	const doc = JSON.parse(fs.readFileSync(file, "utf8"));
	if (doc.schemaVersion !== 1 || !Array.isArray(doc.watches) || doc.watches.length > MAX_WATCHES || !doc.watches.every(valid)) {
		throw new Error("invalid watches");
	}
	if (new Set(doc.watches.map((w: Watch) => w.id)).size !== doc.watches.length) throw new Error("duplicate watch id");
	return doc.watches;
}

function label(w: Watch): string {
	return redactText(w.url).replace(/[<>\x60*]/g, "").slice(0, 120);
}

/** 只持久化比较基线。网页正文不进入模型、日志和订阅文件。 */
export class ChangeWatch {
	private readonly opts: WatchOptions;
	private readonly file: string;
	private readonly controller = new AbortController();
	private watches: Watch[] = [];
	private unavailable = false;
	private active?: Promise<void>;

	constructor(opts: WatchOptions) {
		this.opts = opts;
		this.file = path.join(opts.stateDir, "watches.json");
		try { this.watches = load(this.file); }
		catch {
			this.unavailable = true;
			log.warn("[watch] 订阅文件无法读取，已暂停检查。");
		}
	}

	private now(): number {
		return this.opts.now?.() ?? Date.now();
	}

	private save(next: Watch[]): boolean {
		const result = writeJsonDurable(this.file, { schemaVersion: 1, watches: next });
		if (result.kind === "uncertain") this.unavailable = true;
		if (result.kind !== "committed") return false;
		this.watches = next;
		return true;
	}

	async handleText(meta: { isGroup: boolean; fromUserid: string; text: string }): Promise<string | null> {
		const text = meta.text.trim();
		if (!/^\/watch(?:\s|$)/i.test(text)) return null;
		const owner = meta.fromUserid;
		if (meta.isGroup || !owner || owner.length > 128 || !this.opts.isAdmin(owner)) return "仅管理员单聊可管理变化订阅。";
		if (this.unavailable || this.controller.signal.aborted) return "订阅暂不可用，请检查 watches.json 和服务状态。";
		const [verb = "list", ...args] = text.split(/\s+/).slice(1);
		const mine = () => this.watches.filter(w => w.owner === owner && w.botId === this.opts.botId);
		if (verb === "list" && !args.length) {
			return mine().map(w => {
				const mode = w.mode === "threshold" ? "阈值 " + w.threshold : w.mode === "status" ? "可用性" : "正文";
				const status = w.paused ? "已暂停" : w.failures ? "检查失败 " + w.failures + " 次" : w.baseline ? "正常" : "等待首次检查";
				return [w.id, mode, label(w), w.minutes + " 分钟", status, w.missed ? "上次通知发送失败" : ""].filter(Boolean).join(" · ");
			}).join("\n") || "暂无订阅。\n" + USAGE;
		}
		if (["pause", "resume", "remove"].includes(verb) && args.length === 1) {
			const watch = mine().find(w => w.id === args[0]);
			if (!watch) return "未找到订阅。";
			const next = verb === "remove" ? this.watches.filter(w => w !== watch)
				: this.watches.map(w => w === watch ? { ...w, paused: verb === "pause", nextAt: this.now() } : w);
			return this.save(next) ? "订阅已" + ({ pause: "暂停", resume: "恢复", remove: "移除" } as Record<string, string>)[verb] : "订阅保存失败。";
		}
		if (verb !== "add" && verb !== "status" && verb !== "threshold") return USAGE;
		const raw = args.shift();
		const threshold = verb === "threshold" ? Number(args.shift()) : undefined;
		const minutes = Number(args.shift() ?? 60);
		if (!raw || raw.length > MAX_URL || args.length || !Number.isInteger(minutes) || minutes < 5 || minutes > 1440 ||
			(verb === "threshold" && !Number.isFinite(threshold))) return USAGE;
		let url: string;
		try {
			url = publicUrl(raw);
			const opts = this.opts.fetchOptions;
			await validateUrlTarget(url, opts?.resolveHost, opts?.fallbackResolveHost,
				AbortSignal.any([this.controller.signal, AbortSignal.timeout(10_000)]));
		} catch { return "请提供可解析的公网 HTTP(S) 链接，去掉凭据、查询参数和片段。"; }
		if (this.controller.signal.aborted || this.unavailable || !this.opts.isAdmin(owner)) return "当前无法创建订阅。";
		if (this.watches.length >= MAX_WATCHES || mine().length >= MAX_PER_OWNER) return "订阅已达上限，请先移除旧订阅。";
		if (mine().some(w => w.url === url && w.mode === verb && w.threshold === threshold)) return "已有相同订阅，请查看 /watch list。";
		const id = randomBytes(4).toString("hex");
		if (this.watches.some(w => w.id === id)) return "订阅编号冲突，请重试。";
		const watch: Watch = { id, owner, botId: this.opts.botId, mode: verb, url, threshold, minutes, nextAt: this.now(), paused: false, failures: 0 };
		return this.save([...this.watches, watch]) ? "已订阅 " + id + "，下轮巡检建立基线。\n" + label(watch) : "订阅保存失败。";
	}

	private async sample(w: Watch): Promise<{ baseline: string; change: string }> {
		const options = this.opts.fetchOptions ?? {};
		const signal = this.controller.signal;
		if (w.mode === "status") {
			await probePublicStatus(w.url, options, signal);
			return { baseline: "ok", change: "" };
		}
		const page = await fetchPublicText(w.url, options, signal, 20_000);
		const text = page.text.replace(/\s+/g, " ").trim();
		if (w.mode === "threshold") {
			const value = Number(text);
			if (!text || page.truncated || !Number.isFinite(value)) throw new Error("invalid numeric response");
			const above = value >= w.threshold!;
			return { baseline: String(above), change: "数值 " + value + (above ? " 达到或超过 " : " 回落至低于 ") + w.threshold };
		}
		const baseline = createHash("sha256").update(text).digest("hex");
		const change = (page.truncated ? "正文前 20000 字符" : "正文") + "有变化 · 当前摘要 " + baseline.slice(0, 12);
		return { baseline, change };
	}

	private async check(w: Watch): Promise<void> {
		const allowed = () => !this.controller.signal.aborted && !this.unavailable && this.opts.isAdmin(w.owner);
		if (!allowed() || !this.watches.includes(w)) return;
		const next = { ...w, nextAt: this.now() + w.minutes * 60_000 };
		let message = "";
		try {
			const sample = await this.sample(w);
			next.failures = 0;
			next.baseline = sample.baseline;
			if (w.failures === 2) message = "检查已恢复";
			if (w.baseline !== undefined && w.baseline !== sample.baseline) message = [message, sample.change].filter(Boolean).join(" · ");
		} catch {
			next.failures = Math.min(2, w.failures + 1);
			if (w.failures === 1) message = "连续两次检查失败";
		}
		// 移除、暂停和撤权可能发生在网络请求期间，提交和投递前再次核实。
		if (!allowed() || !this.watches.includes(w)) return;
		const replace = (before: Watch, after: Watch) => this.watches.map(entry => entry === before ? after : entry);
		if (!this.save(replace(w, next)) || !message || !allowed()) return;
		try {
			await this.opts.notify(w.owner, "[watch] " + w.id + " · " + message + "\n" + label(w));
			if (next.missed && this.watches.includes(next)) this.save(replace(next, { ...next, missed: false }));
		} catch {
			if (this.watches.includes(next)) this.save(replace(next, { ...next, missed: true }));
			log.warn("[watch] 推送失败", { id: w.id });
		}
	}

	async tick(): Promise<void> {
		if (this.active || this.unavailable || this.controller.signal.aborted) return;
		const due = this.watches.filter(w => w.botId === this.opts.botId && !w.paused && w.nextAt <= this.now());
		if (!due.length) return;
		this.active = (async () => {
			for (const watch of due) await this.check(watch);
		})();
		try { await this.active; }
		finally { this.active = undefined; }
	}

	async close(): Promise<void> {
		this.controller.abort();
		await this.active;
	}
}
