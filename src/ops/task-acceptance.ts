export type ResultCheck =
	| { kind: "contains"; text: string }
	| { kind: "line-count"; min?: number; max?: number }
	| { kind: "section"; title: string }
	| { kind: "shenzhen-weather" }
	| { kind: "bbc-learning" };

export type TaskResultCategory = "timeout" | "source-unavailable" | "output-missing" | "execution-error";

export class TaskResultError extends Error {
	readonly category: TaskResultCategory;
	readonly partialOutput?: string;

	constructor(category: TaskResultCategory, message: string, partialOutput?: string) {
		super(message);
		this.name = "TaskResultError";
		this.category = category;
		this.partialOutput = partialOutput;
	}
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validateLineCount(rule: Record<string, unknown>): ResultCheck | undefined {
	if (Object.keys(rule).some((key) => !["kind", "min", "max"].includes(key))) return;
	const { min, max } = rule;
	if (min === undefined && max === undefined) return;
	if (min !== undefined && !isCount(min)) return;
	if (max !== undefined && !isCount(max)) return;
	if ((min ?? 0) > (max ?? Infinity)) return;
	const check: ResultCheck = { kind: "line-count" };
	if (min !== undefined) check.min = min;
	if (max !== undefined) check.max = max;
	return check;
}

export function validateResultChecks(value: unknown): ResultCheck[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error("验收规则必须为数组。");
	const entries: unknown[] = value;
	return Array.from(entries, (entry, index) => {
		if (entry && typeof entry === "object" && !Array.isArray(entry)) {
			const rule: Record<string, unknown> = { ...entry };
			const { kind, text, title } = rule;
			const keyCount = Object.keys(rule).length;
			switch (kind) {
				case "contains":
					if (keyCount === 2 && typeof text === "string" && text.trim()) return { kind, text };
					break;
				case "section":
					if (keyCount === 2 && typeof title === "string" && title.trim() && !/[\r\n]/.test(title)) return { kind, title: title.trim() };
					break;
				case "line-count": {
					const check = validateLineCount(rule);
					if (check) return check;
					break;
				}
				case "shenzhen-weather":
				case "bbc-learning":
					if (keyCount === 1) return { kind };
					break;
				default: break;
			}
		}
		throw new Error(`第 ${index + 1} 条验收规则无效。`);
	});
}

function heading(line: string): { level: number; title: string } | undefined {
	const match = /^(#{1,6})[\t ]+(.+?)\s*$/.exec(line.trim());
	// 两个捕获组均必参与（# 个数与标题正文），非空匹配时恒有定义；undefined 回落与无标题路径一致（return undefined）。
	if (match && match[1] !== undefined && match[2] !== undefined) return { level: match[1].length, title: match[2].replace(/\s+#+$/, "") };
	return undefined;
}

function sectionBody(lines: string[], start: number, level: number, limit = lines.length): string[] {
	let end = start + 1;
	// 不变量：end < limit ≤ lines.length，lines[end] 不可能 undefined；?? "" 仅 satisfy noUncheckedIndexedAccess（heading("") 同样回落 Infinity）。
	while (end < limit && (heading(lines[end] ?? "")?.level ?? Infinity) > level) end++;
	return lines.slice(start + 1, end);
}

function fields(lines: string[]): Map<string, string[]> {
	const values = new Map<string, string[]>();
	const bold = /^(?:\*\*|__)|(?:\*\*|__)$/g;
	for (const line of lines) {
		const match = /^([^:：]+)[:：](.*)$/.exec(line.trim().replace(/^[-+*]\s+/, ""));
		if (!match) continue;
		// 两个捕获组均必参与（冒号前标签与冒号后正文），非空匹配时恒有定义；?? "" 回落值 falsy，走下方既有 if (!value) continue 路径。
		const label = (match[1] ?? "").trim().replace(bold, "").trim().toLowerCase();
		const value = (match[2] ?? "").trim().replace(bold, "").trim();
		if (!value) continue;
		const existing = values.get(label);
		if (existing) existing.push(value);
		else values.set(label, [value]);
	}
	return values;
}

function hasField(values: Map<string, string[]>, labels: string[], test: (value: string) => boolean): boolean {
	return labels.some((label) => values.get(label)?.some(test));
}

function validDate(value: string): boolean {
	const date = /^(\d{4}-\d{2}-\d{2})(?:$|[\s（(])/.exec(value)?.[1];
	if (!date) return false;
	const parsed = new Date(`${date}T00:00:00Z`);
	return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

function isOpenMeteoLink(value: string): boolean {
	const url = URL.parse(value.match(/https:\/\/[^\s<>()，。]+/i)?.[0] ?? "");
	return url?.hostname === "api.open-meteo.com" && !url.username && !url.password && !url.port;
}

function checkWeather(lines: string[]): string[] {
	const values = fields(lines);
	const missing: string[] = [];
	if (!hasField(values, ["城市"], (value) => /^(?:深圳市?|Shenzhen)$/i.test(value))) missing.push("填写城市「深圳」");
	if (!hasField(values, ["日期"], validDate)) missing.push("填写有效日期（YYYY-MM-DD）");
	if (!hasField(values, ["气温", "当前气温", "温度"], (value) => /[+-]?\d+(?:\.\d+)?\s*(?:°\s*C\b|℃)/i.test(value))) missing.push("填写气温数值并注明 °C");
	if (!hasField(values, ["来源"], isOpenMeteoLink)) missing.push("添加 Open-Meteo 的 HTTPS 来源链接");
	return missing;
}

const BBC_FIELDS = [
	{ labels: ["english", "英文", "英语"], name: "英文正文", hasContent: (value: string) => (value.match(/\b[a-zA-Z]+\b/g)?.length ?? 0) >= 2 },
	{ labels: ["中文", "chinese", "中文对照"], name: "中文对照", hasContent: (value: string) => /\p{Script=Han}/u.test(value) },
	{ labels: ["词汇", "vocabulary"], name: "词汇", hasContent: (value: string) => /\b[a-zA-Z]{2,}\b/.test(value) },
	{ labels: ["短语", "phrases"], name: "短语", hasContent: (value: string) => /\b[a-zA-Z]{2,}\b/.test(value) },
	{ labels: ["句子联想", "sentence association"], name: "句子联想", hasContent: (value: string) => /\p{Script=Han}|\b[a-zA-Z]{2,}\b/u.test(value) },
];

function checkBbc(lines: string[]): string[] {
	const sections = lines.flatMap((line, index) => {
		const parsed = heading(line);
		const number = parsed?.title.match(/^(?:新闻|News)\s*([0-9]+)(?:$|[：:\s.、])/i)?.[1];
		return parsed && number ? [{ index, number, level: parsed.level }] : [];
	});
	const missing: string[] = [];
	if (sections.length !== 3) missing.push("使用恰好 3 个新闻小节，标题依次为「## 新闻 1」「## 新闻 2」「## 新闻 3」");
	else if (sections.map(({ number }) => number).join(",") !== "1,2,3") missing.push("将新闻小节依次编号为 1、2、3");
	for (const [position, { index, number, level }] of sections.entries()) {
		const values = fields(sectionBody(lines, index, level, sections[position + 1]?.index));
		for (const { labels, name, hasContent } of BBC_FIELDS) {
			if (!hasField(values, labels, (value) => hasContent(value) && !/^(?:无|暂无|暂缺|没有|未知|未提供|不详|待补充|略|同上|见上|N\/?A|none|unknown)[。.!！]?$/i.test(value))) {
				missing.push(`新闻 ${number}：补充${name}`);
			}
		}
	}
	return missing;
}

export function checkTaskResult(output: string, checks: readonly ResultCheck[]): string[] {
	const lines = output.split(/\r\n?|\n/);
	const missing = checks.flatMap((check): string[] => {
		switch (check.kind) {
			case "contains": return output.includes(check.text) ? [] : [`包含文字 ${JSON.stringify(check.text)}`];
			case "line-count": {
				const count = lines.filter((line) => line.trim()).length;
				if (check.min !== undefined && count < check.min) return [`至少输出 ${check.min} 行非空内容（实际 ${count} 行）`];
				if (check.max !== undefined && count > check.max) return [`最多输出 ${check.max} 行非空内容（实际 ${count} 行）`];
				return [];
			}
			case "section": {
				const hasSection = lines.some((line, index) => {
					const parsed = heading(line);
					return parsed?.title === check.title && sectionBody(lines, index, parsed.level).some((body) => body.trim() && !heading(body));
				});
				return hasSection ? [] : [`添加带正文的 Markdown 小节「${check.title}」`];
			}
			case "shenzhen-weather": return checkWeather(lines);
			case "bbc-learning": return checkBbc(lines);
			default: check satisfies never; throw new Error("验收规则类型无效。");
		}
	});
	return [...new Set(missing)];
}

/** The same rule list controls the model's output format and the host's validation. */
export function describeResultChecks(checks: readonly ResultCheck[]): string[] {
	return checks.map((check) => {
		switch (check.kind) {
			case "contains": return `结果必须包含原样文字 ${JSON.stringify(check.text)}。`;
			case "line-count": {
				const limits: string[] = [];
				if (check.min !== undefined) limits.push(`至少 ${check.min} 行`);
				if (check.max !== undefined) limits.push(`最多 ${check.max} 行`);
				return `结果的非空行数：${limits.join("，")}。`;
			}
			case "section": return `用 Markdown 标题「## ${check.title}」添加小节，标题下写正文。`;
			case "shenzhen-weather": return "深圳天气：分别输出「城市：深圳」「日期：YYYY-MM-DD」（用资料中的当地日期）、「气温：数值 °C」「来源：https://api.open-meteo.com/…」（用提供的实际来源链接）。";
			case "bbc-learning": return "BBC 新闻精读：选取不同的 3 条新闻，依次使用 Markdown 标题「## 新闻 1」「## 新闻 2」「## 新闻 3」。每节内分别输出「English: 英文正文」「中文：中文对照」「词汇：相关英语词汇和释义」「短语：相关英语短语和释义」「句子联想：与本节意思或用法相关的例句或联想」。每行填写对应正文。";
			default: check satisfies never; throw new Error("验收规则类型无效。");
		}
	});
}
