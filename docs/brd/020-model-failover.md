# BRD-020 模型故障转移：主模型失败转 fallback 与会话黏贴（Model Failover）

> **补录说明**：BRD-020 随提交 c3dd4e9 实现（2026-12-08），原文档未落盘。本文为澄清整理时依据该提交说明与 AGENTS.md「多模型角色与故障转移」段补录的决策档案；现行行为契约以 AGENTS.md 为准。

| 项目 | 内容 |
|---|---|
| 状态 | 已实现（2026-12-08，c3dd4e9；macOS 全绿——单测 12 例含真 SDK 全链路） |
| 日期 | 2026-12-08（补录整理 2026-12-10） |
| 范围 | `src/agent/model-failover.ts`（纯路由）、`src/agent/session.ts`（registerFailoverModel）、`src/chat/model-roles.ts`（角色键解析）、CLI `model set-fallback\|clear-fallback`、setup 向导、`/status`、doctor |
| 动机 | 主模型（云端 API）单点不可用（限流/网络/宕机）时，Bot 不应整轮失败——企微对话需要可用性优先的降级路径 |
| 需求一句话 | 主模型请求失败时自动转移到配置的 fallback 模型，并按「轮内黏 previous、轮间黏 fallback」语义黏贴路由状态，5min 冷却后探测恢复；未配置时不注册任何东西，行为与历史完全一致 |
| 决策点 | 黏贴语义（用户定则）：轮内黏 previous、轮间黏 fallback；恢复探测冷却 5min（代价 = 每 5min 最多一次失败请求） |
| 复用原则 | 走 pi SDK 原生 virtual model 路由缝——宿主零自建会话表、零自建重试策略 |

## 1. 背景与目标

云端模型偶发不可用（5xx / 限流 / 网络抖动）时，会话直接失败并把错误回给用户。配置 fallback 角色键后，Bot 应在不换会话、不丢上下文的前提下自动转移到备用模型，主模型恢复后自动回归——全程对用户无感；未配置时零开销（不注册虚拟模型、不进入路由）。

## 2. 需求（追溯）

| 编号 | 优先级 | 需求 |
|---|---|---|
| R1 | P0 | 配置 `models.fallback`（config.json / env `MINIPIBOT_FALLBACK_MODEL`，角色键 `provider/id`）**且**模型目录存在该模型**且**不与主模型同键时，注册 `minipibot/failover` 虚拟模型并设为默认——thinkingLevels 全档，contextWindow/maxTokens 取主/fallback 两者最小值；主模型请求失败自动转 fallback，用户侧不感知单次失败。 |
| R2 | P0 | 转移条件 = SDK retry 理由的请求失败；aborted（用户中止/超时）与上下文溢出不转移（中止是用户意图；溢出归 compaction 车道，换模型无法解决且会重复计费）。 |
| R3 | P0 | **黏贴语义**：轮内（continuation）黏本轮已在处理的模型（previous）——prompt cache 与 thinking 签名不失效；轮间黏 fallback（路由状态 `{active, fallbackSince}` 持久化在会话分支，跨 TTL dispose / 重启随 JSONL 恢复）——避免每次请求都在主模型上撞墙。 |
| R4 | P0 | 自愈：fallback 黏贴超过 5min 冷却后的下一个用户轮探测主模型；失败则再次黏贴 fallback。显式 `/model` 切物理模型即绕过虚拟模型（人工接管优先）。 |
| R5 | P0 | fallback 自己失败 → 单级链继续黏贴（不级联多级）；损坏路由 state 纯函数 fail-open。未配置 / 目录无此模型 / 与主模型同键 → 不注册（行为与历史一致，fail-open 装配，仅 doctor 体检 warn）。 |

## 3. 配置与可观测

- CLI `minipibot model set-fallback|clear-fallback` 写 config.json；setup 向导菜单「设故障转移」（provider 顺延后移）。
- engage 转移 warn / 恢复探测 info；`/status` Model-Roles 行增 fallback 三态；doctor `model-roles` 增 fallback 体检（无效 / 同主模型 warn）。
- 虚拟模型注册后进 `/models` 列表，可 `/model` 显式切回。

## 4. 验收

- 主模型不可用（retry 理由失败）→ 同轮内不向用户抛错，fallback 产出回答；路由状态随会话持久化。
- aborted / 上下文溢出不转移；fallback 失败单级黏贴；5min 冷却后下一用户轮恢复探测。
- 未配置 fallback 时零行为差异（不注册虚拟模型）；模型目录加载异常为致命错误（`createBotRuntime` throw，不静默降级）。

## 5. 实现落点

- `src/chat/model-roles.ts`：`models.fallback` 角色键解析（配置期 fail-closed、运行期 fail-open）；`minipibot model set-fallback|clear-fallback` 写 config.json。
- `src/agent/model-failover.ts`：`registerVirtualModel` 路由缝（每次请求前执行 route()；`isFailoverableError` / `routeFailover` 纯函数）；`setModel persist:false` + 会话分支状态。
- `src/agent/session.ts`：`registerFailoverModel` 装配入口。
- 可观测：`/status` Model-Roles 行；doctor `model-roles` 体检。

## 6. 非目标

- 不做多级 fallback 链（单级）；不做按错误类别分车道路由（上下文溢出明确归 compaction）；不改 retry 次数策略（仍为 SDK 默认 3 次，装配不变量）。

## 7. 验证状态

- macOS：`test/agent/model-failover.test.ts` 12 例全绿——isFailoverableError 矩阵 / routeFailover 纯路由矩阵 / registerFailoverModel fail-open 矩阵 / 真 SDK 全链路（503 engage → fallback 作答 → 第二轮黏贴不探测主模型）。
- 测试驱出的已知坑（备档）：faux provider 凭据必须先于 registerNativeProvider 注入，否则注册触发的目录刷新会覆盖凭据快照，致 resolveModel fail-closed 拒路由。
- 未在 Pi 实测（与全项目口径一致）。
