# E2E 接入技术需求（待规划）

<!-- ease:e2e-onboarding-reminder -->

- 状态：待规划，尚未启动
- 项目：MiniPiBot
- 服务范围：项目根（单 Node 进程服务，MiniPiBot Bot 主服务）；无多服务拆分，范围明确
- 发现依据：检查范围内未发现所属 `e2e/` 目录（项目根无 `e2e/`，含空目录检查；按目录清单判断，未扫描源码内容）
- 来源：`.eases/001-trash-mechanism/flow-1-analyze/`（BRD-045 Flow 1，需求 `docs/brd/045-reversible-delete-trash.md`）

## 背景与目标

当前范围尚无 E2E 接入资产，需要后续建立可重复运行、能验证关键业务结果并保留证据的系统级测试能力。本需求仅作接入提醒，不阻断当前业务交付。

## 已知条件与待确认事项

已知事实（来自仓库文档，未做源码扫描）：

- 技术栈：Node.js + TypeScript（erasable 语法），`npm run build`（tsc --noEmit）+ `npm test`（node --test）。
- 既有测试资产：仓库存在**装配级集成测试**（`test/e2e*.test.ts`，真实 Pi SDK 装配、无网络），由 AGENTS.md「集成 e2e」纪律约束——这是进程内装配级断言，不等同于系统级 E2E 接入资产；二者边界待未来 TRD 明确。
- 构建产物：`dist/minipibot` 单文件（`npm run build:bin`）；服务编排 `minipibot start/stop/restart`。

待确认事项：

- 执行平台与环境（macOS 开发机 / 树莓派目标机）待确认。
- E2E runner 选型、隔离数据方案、真实企微通道替身边界、负责人与排期：待确认。
- 离线模式（`MINIPIBOT_WECOM_ENABLED=0`）可作为无外部依赖运行形态的候选，可行性待评估。

## 后续工作范围

确认执行环境与 runner；准备隔离数据和必要依赖；建立关键场景、有效业务断言、清理机制及报告归档。复用届时已有资产，按批准范围实施。

## 验收标准

- 已批准的关键场景可重复运行，数据相互隔离并可清理。
- 业务断言失败会产生失败结果；零案例和环境失败不会被报告为通过。
- 测试结果可关联到需求、TC、当前构建与可定位的运行证据。
- 明确真实依赖与 Mock 边界，不夸大链路覆盖。

## 启动方式

待安排后，以本文作为 `/ease:flow-1-analyze-trd` 输入，完成风险评估和方案设计后再实施。当前不自动创建实现任务、脚本或测试代码。
