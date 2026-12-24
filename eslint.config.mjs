/**
 * BRD-048 基建层：eslint flat config 窄基线（首版，2026-12-24）。
 *
 * 范围裁定（窄基线约束）：
 * - 仅正确性规则：@eslint/js 10 的 recommended 全集（64 条，eslint 10 代已无风格规则——
 *   引号/缩进/分号等全部剥离，遗留条目均为正确性/健壮性向：no-unused-vars、
 *   no-async-promise-executor、no-dupe-keys、no-fallthrough 等）。风格规则一律不开。
 *   注意：eslint 10 起 @eslint/js 不再是 eslint 硬依赖，须显式 devDep 安装。
 * - lint 面：bin/ 下 .js 与 scripts/ 下 .mjs（纯 JS 面）。
 * - src/、tools/、test/ 下 .ts 暂不在 lint 面：@typescript-eslint（8.77.0，现行 latest）
 *   peer 上限 typescript 6.1.0 以下且依赖传统 JS API（ts.createSourceFile 等），
 *   而本仓 devDeps 锁定 typescript 7.1.2（原生 tsgo，npm 包仅暴露 typescript/sync、
 *   typescript/async、typescript/ast 原生 API 面，无传统 lib/typescript.js）。
 *   .ts 纳管解除条件：typescript-eslint 发布支持 TS7 原生 API 的版本后，
 *   在此追加 tseslint recommended 的类型无关子集并声明 ts 扩展名 files。
 * - test/ 暂缓（fixtures/helpers 多为 stub 环境，放宽面另行裁定）。
 *
 * 白名单纪律：存量违规若多于 30 条按文件级/规则级降档为 warn 登记（不阻塞 exit 0），
 * 注明「BRD-048 基建首版登记，后续批次清零」；30 条以内直接修复，error 零容忍。
 */

import js from "@eslint/js";

export default [
	{
		ignores: [
			"dist/**",
			"node_modules/**",
			"memory/**",
			"logs/**",
			"docs/**",
			"deploy/**",
			"skills/**",
			"test/**", // BRD-048 基建首版暂缓，后续批次裁定纳入面
			// .ts 不在默认遍历扩展名内（无 TS 解析器可用，见头部说明），无需显式 ignore
		],
	},
	{
		files: ["bin/**/*.js", "scripts/**/*.mjs"],
		...js.configs.recommended,
		rules: {
			// 吞错 catch 是仓内惯例（错误变量按需命名留调试缝，不强制 void 化）；
			// 且 scripts 面受 ES2015 语法纪律约束（bin shim 旧 Node 可解析，F10/BRD-048）
			// 不可用 optional catch binding（ES2019），错误变量必须保留命名。
			"no-unused-vars": ["error", { caughtErrors: "none" }],
		},
		languageOptions: {
			ecmaVersion: 2024,
			sourceType: "module",
			globals: {
				// Node 运行时全局（脚本面直跑，非浏览器）
				console: "readonly",
				process: "readonly",
				Buffer: "readonly",
				URL: "readonly",
				fetch: "readonly",
				AbortSignal: "readonly",
				// Node 18+ Web 全局（scripts/bench-attachments.mjs 构造 mock fetchImpl 用）
				ReadableStream: "readonly",
				Response: "readonly",
				setTimeout: "readonly",
				clearTimeout: "readonly",
				setInterval: "readonly",
				clearInterval: "readonly",
				performance: "readonly",
			},
		},
	},
	{
		// BRD-048 基建首版登记，后续批次清零：boot-guard.mjs 属并行批修复面（047-F6 同文件，
		// 本批禁触碰），存量 no-unused-vars 违规降档 warn 不阻塞；该文件归属批次收编时删此 override。
		files: ["scripts/boot-guard.mjs"],
		rules: {
			"no-unused-vars": "warn",
		},
	},
];
