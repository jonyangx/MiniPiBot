const FORBIDDEN_SPECIFIER_PREFIXES = [
	"@earendil-works/",
	"@wecom/",
	"@modelcontextprotocol/",
];

const FORBIDDEN_URL_SUFFIXES = [
	"/src/agent/session.ts",
	"/src/ops/serve.ts",
	"/src/channel/wecom.ts",
	"/src/gateway/protocols/mcp.ts",
];

export async function resolve(specifier, context, nextResolve) {
	for (const prefix of FORBIDDEN_SPECIFIER_PREFIXES) {
		if (specifier.startsWith(prefix)) {
			throw new Error(`[cold-start] forbidden heavy module import: ${specifier}`);
		}
	}
	const result = await nextResolve(specifier, context);
	if (typeof result?.url === "string") {
		for (const suffix of FORBIDDEN_URL_SUFFIXES) {
			if (result.url.endsWith(suffix)) {
				throw new Error(`[cold-start] forbidden heavy module import: ${suffix} (${result.url})`);
			}
		}
	}
	return result;
}
