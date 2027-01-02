import type { ImageContent } from "@earendil-works/pi-ai";
import type { BotModel, TurnSession } from "../agent/session.ts";
import type { CodingWorkspace } from "../infra/workspaces.ts";
import type { ExternalCodingEngine } from "../../tools/external-coding.ts";
import type { MemoryAdmin } from "./memory-admin.ts";
import type { ProgressSink } from "./progress.ts";

/** handle 的第 4 参（可选；兼容旧形态——直接传 onDelta 函数）。 */
export interface HandleOptions {
	onDelta?: (delta: string) => void;
	signal?: AbortSignal;
	/** 带图轮（多模型自适应切换）：图片随本轮/批次首条消息进入主会话，视觉模型可用时整轮切视觉模型。 */
	images?: ImageContent[];
}

export interface ChatMeta {
	isGroup: boolean;
	fromUserid: string;
	/** 轮次进度提示回调（思考中 / 检索中…）；由通道注入，router 只负责转发。 */
	onProgress?: ProgressSink;
	/** 工具收束回调（BRD-019 R5：终端状态行以状态族符号收束）；通道注入，router 只负责转发。 */
	onToolEnd?: (toolName: string, isError: boolean) => void;
}
/** /code pi 宿主直委派的进度/流式回调（透传 runTurn）。 */
export interface CodingPiHooks {
	signal?: AbortSignal;
	onDelta?: (delta: string) => void;
	onProgress?: ProgressSink;
	/** BRD-051 R2②：显式交互模式（/code --clarify）——子会话注入 ask_user。 */
	clarify?: boolean;
}
export interface CodingAccess {
	workspace: CodingWorkspace;
	executeExternal: (engine: ExternalCodingEngine, task: string, hooks?: { signal?: AbortSignal; onProgress?: ProgressSink; /** BRD-034：--spec 规格流（仅 claude 引擎生效）。 */ spec?: boolean }) => Promise<string>;
	/** BRD-034：交互澄清可用性（--spec 前置校验：企微单聊推送通道/终端在场）。 */
	clarifyAvailable?: () => boolean;
	/** 可用引擎列表（含内置 pi/claude/agy 及 config.json acp.engines 配置的 codex 等）。 */
	availableEngines?: () => string[];
	/** BRD-003 R2 方案 A：/code pi 不经主会话 LLM，宿主直接委派 pi_code_agent 子会话。 */
	runPi?: (task: string, hooks?: CodingPiHooks) => Promise<string>;
	/** BRD-040 R7：/code --bg 后台异步启动（秒回任务卡，完成后经 pushMarkdown 主动推达）。 */
	runBackground?: (engine: string, task: string, opts?: { spec?: boolean; /** BRD-051 R2②：显式交互模式（pi 引擎）。 */ clarify?: boolean }) => Promise<string>;
	/** BRD-026：独立代码评审（/review 直答与 code_review 工具共用；只读子会话 + 宿主采集差异）。 */
	review?: (target: string, hooks?: CodingPiHooks) => Promise<string>;
	/** BRD-025 编码任务持久化宿主命令（status/diff/checkpoints/resume/cancel/rollback 单点分派）。 */
	taskCommand?: (sub: string, arg: string, flags?: { confirm?: boolean; yes?: boolean }) => Promise<string>;
	/** BRD-027 编码经验（/experience 直答：候选确认 + 已接受条目维护；项目×主体隔离，root 由装配闭包解析）。 */
	experience?: {
		pendingCount?: () => number;
		overview(chatKey: string): string;
		accept(chatKey: string, idOrIndex: string, editedText?: string): string;
		reject(chatKey: string, idOrIndex: string): string;
		update?(chatKey: string, idOrIndex: string, editedText: string): string;
		forget(chatKey: string, idOrIndex: string): string;
	};
}
export interface WebAccess {
	read: (url: string) => Promise<string>;
	summarize: (page: string) => Promise<string>;
}
export interface DocsAccess {
	read: (path: string, member?: string) => Promise<string>;
	pack: (source: string, output?: string) => Promise<string>;
}
export interface OrcaCommandAccess {
	bridgeEnabled: boolean;
	help(): string;
	status(): string;
	tasks(arg: string): Promise<string>;
	/** BRD-043 R2：僵死 worker 一键清理（复合宏：检测→abandon/stop/close→复验，一张审批卡）。 */
	cleanup?(dispatchId: string): Promise<string>;
	/**
	 * BRD-043 R7①：读时对账（/orca status 与 tasks 渲染前触发桥轮询去抖——消灭「假在途 ≤1 拍」窗口；
	 * serve 注入桥 readSync；未注入/未开桥时命令直接渲染状态文件快照）。
	 */
	readSync?(): Promise<void>;
}
export interface ChatResource {
	session: TurnSession;
	/** 已固化的单一只读查询，未匹配时返回 undefined 交给模型。 */
	skillQuery?: (input: string, signal: AbortSignal) => Promise<string | undefined>;
	/** 会话 key（资源自描述：失败采集等按 key 归属）。 */
	key?: string;
	/** 本会话创建时的信任档位（admin/operator/all-users/none；/status 展示 + 配对升级诊断）。 */
	trust?: string;
	/** BRD-059 R7：本会话的 harness 四位一体指纹（纯记录；供 session-index 归因与灰度判定）。 */
	harness?: import("./harness-fingerprint.ts").HarnessFingerprint;
	web?: WebAccess;
	coding?: CodingAccess;
	docs?: DocsAccess;
	/** BRD-039 R3：`/orca` 只读宿主命令访问（privileged 会话注入）。 */
	orca?: OrcaCommandAccess;
	startNewSession?: (selected?: BotModel) => Promise<ChatResource>;
	detach?: () => void;
	shutdown?: () => void;
	/** BRD-008：/stop 整树终止该会话在途与排队的 delegate_task 子任务。 */
	stopDelegates?: () => number;
	/** 定时检查无法初始化的记忆提供方，允许空闲会话回收后重试。 */
	pollExternalMemory?: () => boolean | Promise<boolean>;
	/** BRD-011 R3：本会话私有记忆的管理入口。 */
	memoryAdmin?: () => MemoryAdmin | undefined;
	memoryRouterStatus?: () => string;
	/** 当前 transcript 文件路径（SDK 时间戳/UUID 文件名，动态查询）；供 sweep 检查增长。 */
	transcriptFile?: () => string | undefined;
}
