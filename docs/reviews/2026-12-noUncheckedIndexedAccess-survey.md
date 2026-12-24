# noUncheckedIndexedAccess 暴露面普查与决策（BRD-048 基建层，2026-12-24）

> 调查方式：`tsconfig.json` 临时开启 `noUncheckedIndexedAccess` 跑 `npm run build`（tsc 7.1.2，include=src/test/scripts，tools/ 经 import 传递入 program），统计后开关已还原、`npm run build` 复验 exit 0。本文件只记录数字与决策，未改动任何业务代码。

## 暴露面数字

| 面 | 文件数 | error 数 | 占比 |
|---|---|---|---|
| src/ | 40 | 114 | 22% |
| tools/ | 7 | 40 | 8% |
| test/ | 45 | 376 | 71% |
| scripts/ | 0 | 0 | — |
| **合计** | **92** | **530** | |

src/ 分模块（文件数 / error 数）：chat 13/42（最大单点 `src/chat/router.ts` 11 条）、ops 12/36（`workflow-scheduler.ts` 10 条）、channel 3/13（`attachment-document.ts` 10 条）、agent 3/8、infra 6/7（每文件 1–2 条）、cli 2/6、config 1/2。

tools/ 明细：fetch-url 12、pdf-text 11、archives 8、ooxml 5、workspace-state 2、workspace-patch 1、agent-calls 1。

error 类型分布：TS2532「对象可能 undefined」272、TS2345「X \| undefined 实参不可赋给 X 形参」135、TS18048「可能 undefined」67、TS2322/TS2538/TS2769/TS2464 合计 56。形态高度单一：数组/记录索引访问结果未判空，多数可机械修（显式守卫或 `at()` + undefined 分支）。

## 决策：不开开关（92 文件 > 50 阈值）

BRD-048 §2 约束：>50 文件需修则缩窄为分模块渐进。**本批 tsconfig 恢复原样，开关保持关闭**，按下表序列分批消化后一次性开启。

## 渐进序列建议（先 src 生产面、后 tools 解析面、test 收尾）

| 批次 | 范围 | 文件/error | 备注 |
|---|---|---|---|
| P1 | src/infra + src/config + src/cli | 9 / 15 | 叶子工具与配置层，风险最低，先行验证修复模式 |
| P2 | src/agent + src/channel | 6 / 21 | channel 的 attachment-document 是字节解析热点 |
| P3 | src/ops | 12 / 36 | workflow-scheduler 单文件 10 条 |
| P4 | tools/ | 7 / 40 | fetch-url / pdf-text / archives 三座大山，索引访问是解析代码惯用法，须逐处守卫不可一揽子非空断言 |
| P5 | src/chat | 13 / 42 | router.ts 单文件 11 条，收生产面之尾 |
| P6 | test/ | 45 / 376 | 机制性最强（fixture 数组索引），放最后不阻塞生产面 |
| 收官 | tsconfig 开启 noUncheckedIndexedAccess + 全量 build/test | — | 生产面（src+tools）清零即可先行开启、test 尾巴可随后并行 |

- 开启门槛锚点：**src+tools 生产面 47 文件 / 154 条清零**即满足开启条件（test 376 条允许留尾同批收）。
- 修复纪律：用显式 undefined 守卫 / `at()` 分支，不用 `!` 非空断言刷绿；每批跑 `npm run build` + `npm test` 相关面子集。
- 与并行批协同：src/ops/scheduler.ts、tools/job-process.ts 属 BRD-047/048 并行修复面，P3/P4 轮到时先 rebase 对齐避免同文件冲突。
