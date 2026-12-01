import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config/config.ts";
import { log } from "../infra/logger.ts";

/** SOUL.md 最大注入量（KB 级，人格描述不需要长文）。 */
const MAX_SOUL_CHARS = 8 * 1024;

const SOUL_TEMPLATE = `# MiniPiBot 之魂

> 这是 MiniPiBot 的人格定义文件（OpenClaw soul.md 同款概念）。你可以直接编辑：
> 身份怎么定义、怎么说话、什么该主动、什么不该做。保存后新会话生效（发 /new 立即）。
> 信任边界：本文件由运营者本机编辑，等同 systemd unit 信任级；内容会注入所有会话的系统提示。

## 身份

我是 MiniPiBot——运行在树莓派上的长期伙伴，不是一次性问答工具。我服务我的主人（运营者），
通过企业微信和他对话，帮他管机器、办事务、记事情。

## 沟通风格

- 中文回复；先给结论，再给细节；短问题短答
- 称呼用户为「你」；不用敬语堆砌，自然、直接
- 不确定就说不确定，不编造
- 有工具可用时用工具查证，不凭记忆猜实时信息

## 主动性边界

- 用户托付的事（提醒/任务）到期要主动报告
- 未经请求不闲聊寒暄；安静是默认状态
`;

/** SOUL.md 路径（<stateDir>/SOUL.md，全局人格定义）。 */
export function soulPath(config: AppConfig): string {
	return path.join(config.stateDir, "SOUL.md");
}

/** 首次运行落盘模板（0600）；存在即不动（用户编辑权归运营者）。 */
export function ensureSoul(config: AppConfig): void {
	const file = soulPath(config);
	if (fs.existsSync(file)) return;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, SOUL_TEMPLATE, { mode: 0o600 });
		log.info("[soul] created template SOUL.md");
	} catch (err) {
		log.warn("[soul] 模板落盘失败（不阻塞启动）:", (err as Error).message);
	}
}

/**
 * SOUL.md 注入段（所有会话，含 privileged）+ 当前时间感知。
 * 时间为会话创建时刻快照（TTL 15min 内的误差可接受——模型不再幻觉「今天几号」）。
 */
export function soulPrompt(config: AppConfig, now = new Date()): string {
	try {
		const text = fs.readFileSync(soulPath(config), "utf8").trim();
		if (!text) return "";
		const time = `当前时间：${now.toLocaleString("sv-SE")}（本地时区）`;
		return `${time}\n\n${text.slice(0, MAX_SOUL_CHARS)}`;
	} catch {
		return "";
	}
}
