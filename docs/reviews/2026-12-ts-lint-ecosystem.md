# .ts lint 纳管生态调研（BRD-048 待裁定项③，2026-12-24）

## 结论

**解除条件未成熟，维持挂起**；重查锚点 = typescript-eslint 发布支持 TS 7.x 程序化 API 的版本。

## 现状（2026-12 时点）

| 事实 | 依据 |
|---|---|
| TypeScript 7.0（tsgo，Go 原生重写）2026-07-08 GA，**不带程序化 API** | [Microsoft devblog](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0)、[OpenReplay](https://blog.openreplay.com/upgrade-typescript-7) |
| typescript-eslint 依赖编译器库 API（ts.createSourceFile 等），须跑在 TS 6.x；本仓 typescript-eslint 8.77.0 peer 上限 <6.1.0 | [dev.to: Why Angular, Vue and ESLint Can't Upgrade](https://dev.to/the-modern-web/why-angular-vue-and-eslint-cant-upgrade-to-typescript-70-yet-and-why-ts-71-changes-441g) |
| typescript-eslint 的 TS 7.1 支持 WIP 且「increasingly stable」（TypeScript 团队协助） | [typescript-eslint#10940](https://github.com/typescript-eslint/typescript-eslint/issues/10940) |
| TS 7.1 目标 2026 秋季，恢复生态工具所需的 API 面（Angular/Vue/Svelte/ESLint 同船） | 同上 dev.to；[Astro 兼容追踪](https://github.com/withastro/roadmap/discussions/1321) |
| 本仓 typescript 7.1.2（原生 tsgo，npm 包仅暴露 typescript/{sync,async,ast}）——**API 恢复线已就位**，缺的只是 typescript-eslint 适配版 | BRD-048 基建层eslint.config.mjs 头注 |

## 行动

1. **不引入** oxlint/tsgolint 系原生替代（非 eslint 形态，双 lint 栈维护成本 > 收益；BRD-048 基建层已裁定）。
2. eslint.config.mjs 头注解除条件维持：「typescript-eslint 发布支持 TS7 原生 API 的版本后，追加 tseslint recommended 类型无关子集并声明 ts 扩展名 files」。
3. **重查时机**：typescript-eslint 大版本发布（8.x → 9.x 或 8.x minor 宣布 TS7 peer）或 issue #10940 关闭时重估；届时升级动作 = devDeps 升 typescript-eslint + config 追加 tseslint 段，工作量小（config 骨架已就位）。
4. 纳管首版仍按窄基线约束：仅 recommended 类型无关子集，风格规则不开。
