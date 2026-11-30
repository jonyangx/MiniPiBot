import fs from "node:fs";
import path from "node:path";

declare const MINIPIBOT_FETCH_URL_SKILL: string | undefined;

export function installBundledSkills(stateDir: string): void {
	const dir = path.join(stateDir, "skills", "fetch-url");
	const file = path.join(dir, "SKILL.md");
	const template = typeof MINIPIBOT_FETCH_URL_SKILL === "string"
		? MINIPIBOT_FETCH_URL_SKILL
		: fs.readFileSync(new URL("../../skills/fetch-url/SKILL.md", import.meta.url), "utf8");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.writeFileSync(file, template, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}
