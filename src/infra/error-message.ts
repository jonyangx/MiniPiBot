import { maskSecretsInText, redactText } from "./redact.ts";

/** 只在展示边界补充解释；不改变异常类型、重试策略或错误码。无新增外部依赖。 */
const hints: Record<string, string> = {
	ENOSPC: "磁盘已满或可用 inode 已耗尽。请检查磁盘空间和 inode，清理不需要的日志、临时文件或扩容后再试。",
	EIO: "存储读写失败。请检查磁盘或 SD 卡健康、文件系统和系统日志，确认存储正常后再试。",
	EBUSY: "目标资源正在被占用。请等待相关任务结束，检查占用它的进程后再试。",
	ENOTEMPTY: "目标目录不是空目录。请先检查并备份目录内容，再决定是否清理或改用其他目录。",
	ENAMETOOLONG: "文件名或路径过长。请缩短文件名或减少目录层级后再试。",
	EPIPE: "通信管道已关闭。请检查对端进程是否退出；重试前先确认原操作是否已完成。",
	UND_ERR_CONNECT_TIMEOUT: "连接目标服务超时。请检查网络、代理和服务地址，稍后再试。",
	UND_ERR_HEADERS_TIMEOUT: "等待服务响应头超时。请检查服务负载及代理状态；重试前先确认原操作是否已完成。",
	UND_ERR_BODY_TIMEOUT: "接收服务响应超时。请检查网络和目标服务状态；重试前先确认原操作是否已完成。",
	EDQUOT: "磁盘配额已用尽。请清理当前用户的文件，或联系管理员增加存储配额后再试。",
	EACCES: "权限不足，无法访问目标资源。请检查运行用户和目标文件、目录的访问权限。",
	EPERM: "系统拒绝了此操作。请检查文件权限、沙箱限制和系统策略，再申请所需授权。",
	EROFS: "目标文件系统为只读。请改用可写目录，或请管理员检查挂载状态。",
	ENOENT: "找不到所需文件、目录或程序。请检查路径、文件是否存在，以及所需程序是否已安装。",
	ENOTDIR: "路径中的某一项不是目录。请检查路径，并改用正确的目录。",
	EISDIR: "目标是目录，无法按普通文件操作。请指定目录内的具体文件。",
	EEXIST: "目标文件或目录已存在。请核对已有内容，或选择新的名称后再试。",
	EMFILE: "当前进程打开的文件过多。请减少并发任务，检查未关闭的文件或连接；持续出现时再由管理员调整文件句柄上限。",
	ENFILE: "系统打开的文件过多。请减少系统并发负载，并请管理员检查文件句柄使用情况。",
	ENOMEM: "可用内存不足。请减少并发任务、关闭不需要的进程，或增加内存后再试。",
	EADDRINUSE: "监听端口或地址已被占用。请检查占用它的服务，或修改配置使用其他端口。",
	ECONNREFUSED: "目标服务拒绝连接。请检查服务是否启动，以及地址和端口配置是否正确。",
	ECONNRESET: "连接被对端中断。请检查网络和目标服务状态；涉及写入或付费操作时，先确认是否已完成再重试。",
	ETIMEDOUT: "连接或操作超时。请检查网络和目标服务负载；涉及写入或付费操作时，先确认是否已完成再重试。",
	ENOTFOUND: "无法解析目标主机名。请检查地址拼写、DNS 配置和网络连接。",
	EAI_AGAIN: "DNS 暂时无法解析目标主机。请检查网络和 DNS 服务，稍后再试。",
	ENETUNREACH: "无法到达目标网络。请检查网络连接、路由和代理配置。",
	EHOSTUNREACH: "无法到达目标主机。请检查目标地址、网络连接和防火墙配置。",
};

// 只识别错误码语法，避免将文件名 /tmp/ENOSPC.txt 当作磁盘故障。
const systemCodePattern = new RegExp(`(?:^|[\\s(（:：])(${Object.keys(hints).join("|")})(?=\\s*[:：]|[)）]|$)`);

/** HTTP 状态由调用方传入，避免把业务编号误判为状态码。 */
export function readableHttpError(status: number, detail: string): string {
	const advice: Record<number, string> = {
		401: "身份验证失败。请检查 API key 或登录凭据是否配置正确、是否已过期。",
		403: "目标服务拒绝访问。请检查账号权限、服务开通状态及访问策略。",
		404: "目标资源不存在。请检查链接、接口地址或模型名称。",
		408: "服务等待请求超时。请检查网络；重试前先确认原操作是否已完成。",
		413: "请求内容超过服务大小限制。请缩小文件或减少本次提交的内容后再试。",
		429: "请求受到限流或配额限制。请查看服务商的限额与用量，按服务返回的等待时间稍后再试。",
		500: "目标服务内部异常。请查看服务状态；重试前先确认原操作是否已完成。",
		502: "目标服务的网关响应异常。请检查服务及代理状态，稍后再试；重试写入或付费请求前先确认结果。",
		503: "目标服务暂时不可用。请查看服务状态，稍后再试；重试写入或付费请求前先确认结果。",
		504: "目标服务的网关等待超时。请检查服务及代理状态；重试前先确认原操作是否已完成。",
	};
	const original = readableError(detail);
	return advice[status] ? `${advice[status]}\n原始错误：HTTP ${status}：${original}` : `HTTP ${status}：${original}`;
}

/** 支持 Node code、fetch 的 cause 和已经字符串化的系统错误。未知错误保持原文。 */
export function readableError(error: unknown): string {
	const messages: string[] = [];
	const seen = new Set<unknown>();
	let current = error;
	let hint: string | undefined;
	for (let depth = 0; depth < 5 && current != null && !seen.has(current); depth++) {
		seen.add(current);
		const item = typeof current === "object" ? current as { message?: unknown; code?: unknown; cause?: unknown } : undefined;
		const message = typeof item?.message === "string" ? item.message : String(current);
		const code = typeof item?.code === "string" ? item.code : undefined;
		const detail = code && !message.includes(code) ? `${code}: ${message}` : message;
		if (!messages.includes(detail)) messages.push(detail);
		hint ??= code && Object.hasOwn(hints, code) ? hints[code] : undefined;
		if (!hint) {
			const match = message.match(systemCodePattern);
			// match[1] 来自 hints 键集构造的捕获组，非空匹配时恒有定义；undefined 分支回落与原 hints[undefined]→undefined 等价。
			if (match && match[1] !== undefined) hint = hints[match[1]];
		}
		current = item?.cause;
	}
	const detail = redactText(maskSecretsInText(messages.join("；原因：") || "未知错误"));
	// 避免经过多个展示边界时重复添加建议。
	return hint && !detail.includes(hint) ? `${hint}\n原始错误：${detail}` : detail;
}
