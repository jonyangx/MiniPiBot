# BRD-020 主模型故障转移（Failover）

| 项 | 内容 |
|---|---|
| 状态 | **已实现（2026-12 补录；本文档为追溯性需求记录，实现先于文档）** |
| 对标 | AGENTS.md「多模型角色与故障转移」段；实现 `src/agent/model-failover.ts` + `src/chat/model-roles.ts` |
| 动机 | 主模型（云端 API）单点不可用（限流/网络/宕机）时，Bot 不应整轮失败——企微对话需要可用性优先的降级路径 |
| 决策点 | 黏贴语义（用户定则）：轮内黏 previous、轮间黏 fallback；恢复探测冷却 5min（代价 = 每 5min 最多一次失败请求） |

## 1. 需求（追溯）

| 编号 | 优先级 | 需求 |
|---|---|---|
| R1 | P0 | 配置 `models.fallback`（config.json / env `MINIPIBOT_FALLBACK_MODEL`，角色键 `provider/id`）时，注册 `minipibot/failover` 虚拟模型并设为默认——主模型请求失败自动转 fallback，用户侧不感知单次失败。 |
| R2 | P0 | 转移条件 = SDK retry 理由的请求失败；aborted（用户中止/超时）与上下文溢出不转移（中止是用户意图，溢出换模型无法解决且会重复计费）。 |
| R3 | P0 | **黏贴语义**：轮内（continuation）黏本轮已在处理的模型（previous）——prompt cache 与 thinking 连续性；轮间黏 fallback——避免每次请求都在主模型上撞墙。路由状态持久化在会话分支（跨 TTL dispose / 重启随 JSONL 恢复）。 |
| R4 | P0 | 自愈：fallback 黏贴超过 5min 冷却后的下一个用户轮探测主模型；失败则再次黏贴 fallback。显式 `/model` 切物理模型即绕过虚拟模型（人工接管优先）。 |
| R5 | P0 | fallback 自己失败 → 单级链继续黏贴（不级联多级）；未配置 / 目录无此模型 / 与主模型同键 → 不注册（行为与历史一致，fail-open 装配）。 |

## 2. 验收

- 主模型不可用（retry 理由失败）→ 同轮内不向用户抛错，fallback 产出回答；路由状态随会话持久化。
- aborted / 上下文溢出不转移；fallback 失败单级黏贴；5min 冷却后下一用户轮恢复探测。
- 未配置 fallback 时零行为差异（不注册虚拟模型）；模型目录加载异常为致命错误（`createBotRuntime` throw，不静默降级）。

## 3. 实现落点

- `src/chat/model-roles.ts`：`models.fallback` 角色键解析（配置期 fail-closed、运行期 fail-open）；`minipibot model set-fallback|clear-fallback` 写 config.json。
- `src/agent/model-failover.ts`：`registerVirtualModel` 路由缝（每次请求前执行 route()）；`setModel persist:false` + 会话分支状态。
- 可观测：`/status` Model-Roles 行；doctor `model-roles` 体检。
