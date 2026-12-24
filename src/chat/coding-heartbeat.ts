/**
 * BRD-049 R3：pi 编码委派进度心跳（保底层，确定性宿主 timer）。
 *
 * - 委派在途每 N 分钟（缺省 2min）经 onProgress 通道播报「编码进行中：已 M 分钟
 *   （任务 <id>，/tasks 查看）」——复用 BRD-035 的企微流式气泡形态；
 * - 纯宿主 timer，不依赖 SDK 事件流（增强层 = SDK mid-turn 事件待 D4 上机评估，
 *   不可行时保底层为最终形态）；
 * - 过程播报绝不进主 transcript（走推送通道不走会话轮）；
 * - 无 onProgress 通道（终端离线形态/后台 --bg）时不启动任何 timer（零空转）。
 */
import { channelTag, ICON } from "./ui.ts";
import type { ProgressSink } from "./progress.ts";

export interface CodingHeartbeatOptions {
	onProgress?: ProgressSink;
	taskId?: string;
	/** 心跳间隔（毫秒；宿主按 task.heartbeatMinutes 换算）。 */
	intervalMs: number;
	/** 心跳下限（缺省 1000ms 防高频刷屏；测试注入小值走真实 timer）。 */
	minIntervalMs?: number;
	now?: () => number;
}

export interface CodingHeartbeatHandle {
	stop(): void;
}

/** 心跳文案（单点；格式「编码进行中：已 M 分钟（任务 <id>，/tasks 查看）」）。 */
export function heartbeatText(taskId: string | undefined, minutes: number): string {
	const id = taskId ? `任务 ${taskId}，` : "";
	return `${ICON.agent} ${channelTag("pi")} 编码进行中：已 ${minutes} 分钟（${id}/tasks 查看）`;
}

/** 启动心跳（intervalMs < 1s 或无可播报通道 → 零 timer 空操作句柄，完成即停由调用方 stop）。 */
export function startCodingHeartbeat(opts: CodingHeartbeatOptions): CodingHeartbeatHandle {
	const now = opts.now ?? Date.now;
	const startedAt = now();
	const minIntervalMs = opts.minIntervalMs ?? 1000;
	let timer: ReturnType<typeof setInterval> | undefined;
	if (opts.onProgress && opts.intervalMs >= minIntervalMs) {
		timer = setInterval(() => {
			const minutes = Math.max(1, Math.round((now() - startedAt) / 60_000));
			opts.onProgress?.(heartbeatText(opts.taskId, minutes));
		}, opts.intervalMs);
		timer.unref?.();
	}
	return {
		stop(): void {
			if (timer !== undefined) {
				clearInterval(timer);
				timer = undefined;
			}
		},
	};
}
