# BRD（业务需求文档）闭环

每日定时反思 → 生成 BRD 草稿并提问 → 运营者批准 → 用 claude 实现 → 验收回写。

## 闭环六步

| 步 | 动作 | 产出 | 谁做 |
|---|---|---|---|
| 1 采集 | 扫描日志/进化账本/git 状态/记忆变更 | `_digest/<date>.md` | timer 自动 |
| 2 反思 | 归纳问题、重复失败、待改进点 | 同上 | timer + LLM |
| 3 成文 | 落 BRD 草稿 + 向运营者提问 | `BRD-<date>-<slug>.md`（status: draft） | timer 自动 |
| 4 批准 | 运营者审阅并批准 | status: approved | 运营者 |
| 5 实现 | `claude` 按 BRD 改代码 | 代码 + 测试 | 外部引擎 |
| 6 验收 | 跑测试、看 diff、回写 | status: done / rejected | 运营者 + bot |

## 状态机

`draft` → `approved` → `in-progress` → `done`｜`rejected`｜`superseded`

只有 `approved` 才允许进入实现。闸门不可跳过（`policy.json` 的 `autoImplement` 恒为 false 时）。

## 命名

- 反思摘要：`_digest/YYYY-MM-DD.md`
- 需求：`BRD-YYYYMMDD-<slug>.md`，slug 小写短横线
- 归档：完成后移入 `archive/`
- 总览：`INDEX.md`（每份 BRD 一行）

## 与既自我进化机制的关系

本闭环**不替代** `src/chat/postmortem.ts`（失败复盘）与 `skill-reflection.ts`（技能反思）。
它们产生的是**提示层/数据层**物件；BRD 产生的是**代码变更需求**，走人工闸门与外部引擎。
所有 BRD 事件的触发与结果也写入 `evolution.jsonl`，保持可查可回滚。

## 频率

默认每天 `03:30`（Asia/Shanghai），见 `policy.json.schedule`。
改 `freq` 为 `weekly` 并调整 `at` 即可；改完重装 timer（`scripts/install-reflect-timer.sh`）。
