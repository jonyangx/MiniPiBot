# BRD-006 运行期体验优化：审批降噪、技能热发现、临时目录与结果落盘、配置收敛

| | |
|---|---|
| 状态 | **R1–R6 全部已实现**（2026-12-03：R1–R5 单测 9 例 + e2e 更新；R6 单测 10 例 + 迁移/热加载/setup config/doctor）；D7' 拆出 BRD-007 存档（五个 setup 专属文件暂不合并） |
| 日期 | 2026-12-02 |
| 对标 | Hermes Agent 的一次真实 AIHOT 查询复盘（技能重扫签名、approvals.mode=smart 审查链、spillover/pruned/scratch 三层落盘） |
| 范围 | `tools/coding-exec.ts`（只读免审 + reviewer 权限约束）、`src/chat/refresh.ts`（skills 目录变更检测）、`tools/bash.ts` + 编码工具（结果溢出落盘）、`src/agent/session.ts`（TMPDIR 引导）、`src/config/runtime-config.ts`（新增：config.json 加载/合并/迁移/运行段读写）、`src/config/config.ts`（分层合并）、`src/config/pairing.ts`/`src/chat/skill-reflection.ts`/`src/chat/approval.ts`/`src/config/setup.ts`（状态文件改写 config.json 运行段）、`src/cli/setup-cli.ts`（setup config 子命令） |
| 需求一句话 | 把「每次命令都问人」「装完 skill 要重启/发 /new」「大输出只能截断丢数据」「配置散落在 40+ 环境变量」四件事，按 Hermes 已验证的走法收敛成**可解释的降噪 + 热生效 + 有界落盘 + 单文件配置**。 |
| 不做 | 不引入 Hermes 的 `state.db` 消息存储；不做 compaction 前工具结果归档（见 §7 边界）；不改门禁链顺序（敏感/硬拒 → 审查 → 审批，BRD-001/003/004 不变量） |

## 1. 背景：一次 Hermes 真实调用的四个观察

Hermes 完成「AIHOT 过去 24 小时」查询全程**零审批打扰**、**无需重启**、**无临时文件**。四段机制值得逐条对照：

| Hermes 机制 | 关键实现 | 我们的现状 |
|---|---|---|
| 技能发现不靠记忆 | `skills_tool.py` 的 `_skills_scan_signature()` 对每个扫描目录做 `stat` 签名，`_SKILLS_CACHE_TTL_SECONDS = 30.0`；目录变 → 签名变 → 缓存失效 → 会话中途注入 `Now available: aihot` | `src/chat/refresh.ts` 只 watch `SOUL.md` + `corrections/*.md`；**`<stateDir>/skills` 不在 watch 列表** → 新装 skill 对已有会话不可见（要 `/new` 或等 15min TTL） |
| 加载正文 | `skill_view(name)` 返回 frontmatter + 正文（端点表、`curl --compressed`、只 GET aihot.news 的规则） | 已有两层：SDK 原生 skill 段 + `skillWorkflowPrompt` 宿主注入（BRD-005 方案一）。**不缺** |
| 审批为什么没弹 | `approvals.mode: smart`：`check_execute_code_guard()` 对整脚本走 `_smart_gate()` → 辅助模型判 APPROVE 直接放行；shell 侧 `_command_findings()` 只在命中 `DANGEROUS_PATTERNS` 时产生待批项，`curl -sSL --compressed`（GET）不在清单 → findings 为空 → 连辅助模型都不过 | 编码链是**全量**过 reviewer（每条 workspace 外命令一次 LLM 调用），只读命令（`curl -sSL`、`git status`、`ls`）同样付调用；chat 侧 bash 已有 `matchesReadOnly` 免审（BRD-001 R5），**但编码链没有** |
| 临时文件 | 三层：spillover（>100K 字符落 `cache/spillover/`，返回 `<persisted-output>` 桩 + 提示分页 read）、pruned（压缩前 byte-exact 归档 + 逐字节回读校验，对话里留短桩）、scratch（`TMPDIR` 指向 `cache/scratch`，24h 空闲清理） | `check_workspace`/`runProcess` 输出**硬截断 128KB 直接丢弃**；chat bash 截断 2 万字符；PDF 20 万；无落盘桩、无归档；编码会话**没有 TMPDIR 引导**（模型会写系统 `/tmp`，`tmp-cleanup` 只管 `<stateDir>/tmp`） |

## 2. 现状复盘（已实现，勿重复建设）

| 能力 | 现状 | 位置 |
|---|---|---|
| 审批三级作用域 + 直推卡 + 结局回注 + 落空解释 | BRD-001 R1–R6 全落地 | `src/chat/approval.ts` |
| 只读免审（chat 侧） | `matchesReadOnly` 三层清单（简单只读 / 子命令白名单 / token 守卫），白名单与 reviewer 之前直接放行 | `tools/bash.ts`（R5） |
| reviewer 缓存 + 判决审计 | canonical 键 10min TTL 缓存；verdict/command/reason 留痕 | `tools/exec-reviewer.ts` |
| 技能正文宿主注入 | 任务引用已安装 skill → 剥 frontmatter 注入委派提示 | `src/chat/coding-agent.ts` |
| 记忆/人格热刷新 | 60s sweeper 检测 → retire 空闲会话重建 | `src/chat/refresh.ts`、`src/chat/router.ts` |
| tmp 每日清理 | `<stateDir>/tmp` 下超 N 天条目递归删除 | `src/ops/tmp-cleanup.ts` |
| 配置 | `loadConfig()` 40+ env + 专用 JSON（channels/jobs/models/models.enabled/hooks/sandbox/approvals/workspaces/pairings/skill-proposals/tasks） | `src/config/config.ts` |

**结论**：缺口集中在四处——编码链只读免审、reviewer 的 allow 边界、skills 热发现、输出落盘与 TMPDIR；配置收敛是长期可维护性项。

## 3. 缺口分析

**G1 编码链没有只读免审**：`/task`、`pi_code_agent`、`/code pi` 里每条 `git status`/`ls`/`grep` 都过一次 reviewer LLM（有缓存，但首见即付费 + 延迟）。Hermes 靠 DANGEROUS_PATTERNS 反向过滤（清单外不审）做到了零打扰。
**G2 reviewer 的 `allow` 没有副作用约束**：prompt 层要求删除/覆盖类必须 ask/deny，但裁决结果是模型自由输出——「联网外发」「装包」「改系统文件」这类没被硬编码约束。Hermes 复盘原文点破了同型盲区：*辅助模型判 APPROVE 就等于无人值守地跑任意 Python*。
**G3 skill 安装不热生效**：`<stateDir>/skills` 无变更检测，`/skill install` 或 `/skill adopt` 后既有会话技能段是启动快照 —— 用户必须记得 `/new`。
**G4 大输出只能截断**：编码命令 >128KB、chat bash >20K、PDF >200K 一律 slice，模型看不到尾部（真实故障：日志尾部才是错误）。无落盘桩 → 无法「先看头再看尾」。
**G5 编码会话临时文件无归属**：gate-only（macOS/Windows/docker 外的 local）时模型写 `/tmp`，不在 `tmp-cleanup` 范围，长期堆积；沙箱内 `/tmp` 是 tmpfs（随进程消失，反而是对的）。
**G6 配置不可声明**：审批模式、reviewer 开关、白名单、tmp 清理天数、反思周期全是 env；运营者改动要编辑 `.env` + 重启，且无法与 `channels.json` 等放在一起审计。

## 4. 需求条目

### R1 编码链只读免审（P0）

**需求**：`tools/coding-exec.ts` 在 auto-reviewer 之前插入与 chat 侧同源的只读判定（复用 `tools/bash.ts` 的 `matchesReadOnly` 清单，抽为共享纯函数）：命中即直接放行并记审计（`verdict=allow, reason=readonly`），不付 reviewer 调用、不出卡。判定口径保持 fail-closed：敏感目标 / 硬拒清单 / `..` 穿越 / 元字符含重定向（`>`/`|` 写操作）**先行拒绝**，不进只读分支；`sort -o`、`find -delete`、`date -s` 这类"参数可产生副作用"的命令维持不在清单内（与 chat 侧同一份清单，避免两套口径漂移）。

**验收**：单测——`git status`/`ls -la`/`cat x`/`grep -n`/`curl -sS URL`（GET 无重定向）不出卡不调 reviewer；`cat x > y`、`find . -delete`、`cat .env` 仍走原链。e2e——真编码会话 `pi_code_agent` 阶段内只读命令零审批卡。

### R2 reviewer 的 allow 受副作用约束（P0）

**需求**：`tools/exec-reviewer.ts` 增加宿主侧**判定后置校验**（不信任模型输出）：`verdict=allow` 若命令文本命中副作用类模式（写文件重定向、`rm`/`mv`/`dd`/`chmod`/`chown`/`apt`/`npm i`/`pip install`/`git push`/`git reset --hard`/`curl -o`/`-T`/`--data`/`ssh`/`scp`/`nc` 等，宿主维护清单），自动升级为 `ask` 并附「模型判 allow 但命令具副作用，转人工确认」。清单可经 `MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS` 追加（union 只增不减，同 `SENSITIVE_PATTERNS` 语义）。治 G2：allow 退化为"只读/幂等放行"，副作用面永远有人。

**验收**：单测——reviewer 桩返回 allow + `rm -rf build` → 实际 ask；allow + `npm install` → ask；allow + `git status` → allow（但 R1 已免审）。审计日志记录 `downgraded` 原因。

### R3 skills 目录热发现（P0）

**需求**：`createGlobalMemoryWatch`（`src/chat/refresh.ts`）扩展为 watch `<stateDir>/skills/**/SKILL.md`（mtime+size 签名，与现有 SOUL/corrections 同一基线机制）；变更 → 60s sweeper 内 retire 全部空闲会话 → 下一条消息重建注入新技能段。在途轮不动（既有语义）。`/skill install`、`/skill adopt`、手工放文件均覆盖。**不改** SD 卡扫描成本：只 stat 目录项 + SKILL.md，不读正文。

**验收**：e2e——装新 skill → sweeper 触发 → 既有会话下一条消息的系统提示含新技能名（免 /new）。单测——签名变化只触发一次 retire。

### R4 工具结果溢出落盘（P1）

**需求**：新增 `src/infra/spillover.ts`：工具结果超过阈值（默认 100_000 字符，`MINIPIBOT_TOOL_RESULT_MAX_CHARS` 可调）时写入 `<stateDir>/tmp/spillover/<tool>-<UTC戳>-<hash8>.txt`（0600、原子写），工具返回 `<persisted-output>` 桩：`Full output saved to: <path>` + 首尾各 2KB 预览 + 「用 read 工具分页读取」提示。接入点：编码 bash（`runProcess` 捕获段）、chat `run_whitelisted_command`、`/fetch` 正文、`pack_archive` 列表。落盘文件纳入既有 `tmp-cleanup`（默认 3 天）。阈值内行为完全不变（避免无谓写 SD）。

**验收**：单测——120K 输出 → 文件存在、桩含路径与首尾预览、字节数一致；99K 输出 → 内联无文件。`tmp-cleanup` 过期删除。

### R5 编码会话临时目录归属（P1）

**需求**：编码子会话 env 注入 `TMPDIR=<workspace>/.tmp`（沙箱内已是 `/tmp` tmpfs，无需改）并在 `CODING_AGENT_PROMPT` 增加一条：临时/中间文件写在 `$TMPDIR`（工作区 `.tmp/`），不要写系统临时目录。`.tmp/` 纳入工作区 `.gitignore` 建议（安装报告提示，不强制改用户仓库）。gate-only 形态下模型临时文件因此落在工作区内，随工作区生命周期管理。

**验收**：e2e——编码会话 env 含 TMPDIR；系统提示含临时文件指引。

### R6 `<stateDir>/config.json`：声明式配置 + 状态文件合并（P2，两轮范围追加）

**需求**：新增 `<stateDir>/config.json`（JSON 惯例同 channels.json，600 权限），**单一文件承载运营配置与既有状态文件**，结构分两段：

```
{
  "approval": { "mode", "ttlMs", "reviewer", "sideEffects": [...], "always": [...] },   // always ← approvals.json
  "bash":     { "allowlist": [], "sensitivePatterns": [], "hardDeny": [] },             // union 语义不变
  "models":   { "providers": {...}, "enabled": ["provider/id"] },                       // ← models.json + models.enabled.json
  "session":  { "idleTtlMs", "turnTimeoutMs", "codingTimeoutMs", "queueMax" },
  "tmp":      { "cleanup": true, "days": 3, "hour": 4 },
  "limits":   { "toolCallLimit": 20, "toolResultMaxChars": 100000 },
  "reflection": { "enabled": true, "turns": 10, "state": { "chats": {...} } },          // state ← skill-proposals.json
  "pairing":  { "admins": [...], "pending": [...] }                                     // ← pairings.json
}
```

- **合并清单（最终裁定：系统配置相关 JSON 合并；pi agent JSON 不合并）**：`approvals.json` → `approval.always`（永久放行与审批配置同处一个可审计文件）、`sandbox-grants.json` → `sandbox.grants`（与 approvals 同构：`/approve always` 挂载授权）、`pairings.json` → `pairing`、`models.enabled.json` → `models.enabled`（MiniPiBot 自有生效列表）、`skill-proposals.json` → `reflection.state`、`run-state.json` → `runtime.runState`（崩溃遥测；配置损坏时 loadConfig fail-closed 拒启，双实例风险反而先于守卫被拦截）。
- **不合并（pi agent 文件，用户裁定）**：`models.json`（pi 原生目录，SDK `modelsPath` 直读——保持独立文件与 `MINIPIBOT_MODELS_JSON` 机制不变）、`models-store.json`（pi-ai 私有缓存）、`.pi/` 全部（auth.json/settings.json）。`setup config --show` 对这三处提供只读可见性。
- **不合并（本轮明确非目标，见 D7'）**：`channels.json`/`jobs.json`/`hooks.json`/`workspaces.json`/`sandbox.json`（各有专属 setup 子命令、独立读写路径与语义——hooks 每触发重读、workspaces 每操作读、channels 含 `$ENV` secret 插值与 env 同步）；`tasks/`、`sessions/`、`memories/`、`logs/`、`tmp/`（数据类，量大且有独立生命周期管理）。
- **运行段写入安全**：配对码生成、`/approve always`、skill 采纳、models.enabled 修改均为服务进程写——统一经 `updateRuntimeConfig(stateDir, mutator)`：重读全文件 → 只改运行段 → 原子写回（运营者键不丢）。
- **优先级**：真实环境变量 > `.env` > config.json > 内置默认（同 channels.json；`MINIPIBOT_MODELS_JSON` 显式路径仍最高）。
- **热加载键集（D6 已确认）**：`bash.allowlist`、`tmp.*`、`limits.*`、`reflection.*` 挂 60s sweeper 重读（读点改为调用时取值）；`approval.mode`、`models.*`、通道凭据、会话超时需重启。
- **命令**：`minipibot setup config [--show | --set <k> <v> | --unset <k>]`（点路径键如 `bash.allowlist`）；`doctor` 校验 schema，非法键/类型 fail-closed。
- **迁移**：config.json 缺失且旧文件存在 → 一次性导入五段并写 config.json；**旧文件保留不删**（回滚安全；doctor 标注为陈旧副本），此后单一事实源是 config.json。
- **秘密永不进 config.json**（API key、bot secret、token 保持 env/.env/auth.json/channels.json）。

**验收**：单测——优先级链、schema fail-closed、`updateRuntimeConfig` 保留运营者键、五文件迁移导入、setup config 往返、热键生效/非热键需重启；e2e——config.json bash allowlist → 真会话放行；`/approve always` → config.json `approval.always` 落盘且重启后仍在；配对完成 → `pairing.admins` 写入且运营者键无损。

## 5. 决策点（2026-12-03 三轮后全部落定）

| | 问题 | 裁定 |
|---|---|---|
| D1 | 编码链只读免审清单来源 | ✅ 与 chat 侧共用 `matchesReadOnly` 单源（含写重定向的命令不进只读分支） |
| D2 | reviewer allow 约束强度 | ✅ 宿主后置校验升 ask（不信任模型输出；副作用清单 union 只增不减） |
| D3 | skills 热发现触发粒度 | ✅ 挂既有 60s sweeper retire 机制（无新增定时器） |
| D4 | 溢出落盘阈值/保留 | ✅ 100K 字符 / tmp-cleanup 3 天 |
| D5 | config.json 范围 | ✅ 运营级非秘密参数白名单 + 系统配置相关状态文件合并 |
| D6 | 热加载键集 | ✅ bash.allowlist / tmp.* / limits.* / reflection.* 热加载；approval.mode、通道凭据需重启 |
| D7 | pi agent 文件 | ✅ **不合并**（用户裁定）：models.json / models-store.json / `.pi/`——SDK 自有读写路径，合并即改写 pi 运行时行为 |
| D8 | sandbox-grants.json | ✅ 并入 `sandbox.grants`（与 approvals.json 同构对称） |
| D7' | channels/jobs/hooks/workspaces/sandbox.json | ✅ 用户裁定：**新建 BRD-007 存档、暂不实现**（docs/brd/007-config-consolidation.md） |

## 6. 已知边界与不做的事

- **不做 pruned 归档**：pi SDK 的 compaction 是内建黑盒，宿主截获不到"工具结果被修剪"的时刻；强行在 `runTurn` 后归档整段 transcript 只会放大 SD 写。BRD 只做 R4 的**主动溢出落盘**（可观测、有界），压缩归档留待 SDK 提供钩子。
- **不做 `state.db`**：会话仍以 JSONL 为唯一持久化（FRD 既有取舍，SD 卡友好）。
- **R1/R2 不改变"门禁链在先"**：只读免审只发生在敏感/硬拒/穿越判定**之后**；reviewer 升级 ask 只发生在判定**之后**。BRD-001/003/004 的分层不变量不动。
- **exec-reviewer 缓存与 R1 叠加**：只读命令不再产生缓存条目（缓存只服务真需要判决的命令）。
- **R3 的 60s 延迟**：安装后最坏 60 秒生效（sweeper 周期）；立即手段仍是 `/new`（既有文档口径不变）。
- **config.json 不做分层覆盖文件**（无 `config.local.json`），保持单文件可审计。

## 7. 术语

| 术语 | 含义 |
|---|---|
| 只读免审 | 宿主维护的判定清单（`matchesReadOnly`）：无副作用诊断命令不付 reviewer、不出卡 |
| 副作用后置校验 | reviewer 判 allow 后，宿主按命令文本再判是否具副作用；具副作用即升 ask |
| 溢出落盘（spillover） | 超阈值工具结果写 `<stateDir>/tmp/spillover/`，上下文只留桩 + 首尾预览 + 分页读取提示 |
| 热发现 | skills 目录变更经签名检测 → retire 空闲会话 → 下一条消息生效（免重启/免 /new） |

## 10. R1–R5 实现补录（2026-12-03）

- **R1**：`tools/coding-exec.ts` 新增 `isReadOnlyCommand`（敏感/硬拒判定之后、reviewer 之前；含重定向/管道/命令链接/子 shell 的命令一律不进只读分支——写副作用面回落原链）+ `readOnlyBypass` 开关（默认开，false 回退全量 reviewer 旧行为）+ 只读免审审计日志（`[coding-exec] readonly bypass`）。
- **R2**：`tools/exec-reviewer.ts` 新增 `hasSideEffectPattern`/`downgradeAllowIfSideEffect`（宿主维护约 40 条副作用模式：写/删/装包/提交/网络外发/服务管理/账户管理；行级拆分逐行判；`MINIPIBOT_EXEC_REVIEWER_SIDE_EFFECTS` union 只增不减）；reviewer 判 allow 且命令命中副作用 → 自动升 ask（原判理由保留在降级说明）+ 审计日志。
- **R3**：`src/chat/refresh.ts` 快照扩含 `<stateDir>/skills/*/SKILL.md`（只 stat 不读正文）；serve 既有 60s sweeper → retireAllIdle 接线零改动（装完 skill ≤60s 生效，免 /new）。
- **R4**：新增 `src/infra/spillover.ts`（`spillResult`：>100K 字符（`MINIPIBOT_TOOL_RESULT_MAX_CHARS`）落 `<stateDir>/tmp/spillover/<tool>-<UTC戳>-<hash8>.txt`，桩含路径+首尾 2KB 预览+「用 read 分页读取」；写盘失败回退纯截断；纳入 tmp-cleanup）；接入 chat bash（`createBashTool` stateDir/resultMaxChars）与外部引擎结果（`external-coding.ts`）。编码 bash 经 SDK 工具的 onData 流式上下文内联（SDK 侧截断，不在本层）。
- **R5**：`codingEnv` 既有 TMPDIR=工作区（local 后端）+ `CODING_AGENT_PROMPT` 增加临时目录指引（写 $TMPDIR，不写系统 /tmp）；沙箱内 /tmp 为 tmpfs（既有语义不变）。
- **测试**：`test/chat/brd006.test.ts` 9 例（spillover 落盘/失败回退、副作用模式/降级、exec-reviewer 全链 fake ask、只读判定矩阵、R1 链路 fake 注入、skills watch 触发矩阵、TMPDIR 提示）；e2e「去沙箱后编码 bash 门禁」按 R1 新预期更新（只读 echo 直接执行不出卡 + touch 出卡→/approve 执行）。
- **已知边界**：e2e 验证 `assert.deepEqual(arr, [])` 在 `@types/node` 的 `deepStrictEqual<T>(actual, expected): asserts actual is T` 下会把 arr 收窄为 never[]——空数组字面量期望值须显式标注（`[] as string[]`）。

## 11. R6 实现补录（2026-12-03）

- **`src/config/runtime-config.ts`（新模块）**：`readConfigJson`（缺失=空；损坏 JSON/非对象抛错 fail-closed）、`readRuntimeSection`（容错读段）、`updateRuntimeSection`（重读全文件→只改目标段→原子写回，600；**运营者键永不丢失**——last-write-wins 但不吞噬对方段落）、`migrateLegacyConfig`（六旧文件一次性幂等导入；旧文件保留不删，`staleLegacyFiles` 供 doctor 标注陈旧副本）、`validateConfigJson`（运营段 schema：已知键类型错误 fail-closed 拒启，未知键前向兼容不报错）、`reloadHotConfig`（热键重读）。
- **loadConfig 分层**：`layeredInt/layeredBool/layeredIntInRange/layeredList`——真实环境变量 > .env > config.json > 内置默认（env 显式设置永远赢）。接入键：bash.allowlist、approval.{mode,ttlMs,reviewer}、session.{idleTtlMs,turnTimeoutMs,codingTimeoutMs,queueMax}、tmp.{cleanup,days,hour}、limits.{toolCallLimit,toolResultMaxChars}、reflection.{enabled,turns}、models.enabled（读点）。
- **六状态段改写**（读点直读 config.json，写点统一 `updateRuntimeSection`）：
  - `approval.always` ← approvals.json（ApprovalGate loadAlways/saveAlways）；
  - `sandbox.grants` ← sandbox-grants.json（MountAuthority loadPersistent/savePersistent）；
  - `pairing` ← pairings.json（readPairings/createPendingPairing/completePairing；配对完成即时生效语义不变——每次读取 config.json）；
  - `models.enabled` ← models.enabled.json（readEnabledModels/enableModel 改收 stateDir）；
  - `reflection.state` ← skill-proposals.json（chatState/mutateState/adoptedSkillNames/readAdoptedScript）；
  - `runtime.runState` ← run-state.json（readRecoveryFile/writeRecoveryFile；损坏 config.json 时 loadConfig 已 fail-closed 拒启，双实例守卫先于配置损坏被拦截）。
- **热加载（D6）**：serve 60s sweeper 调 `reloadHotConfig`——bash.allowlist / tmp.* / limits.* / reflection.* 原地更新 config 对象（env 显式设置不覆盖）+ 有变更即 `router.retireAllIdle()`（新会话按新值装配）；tmp-cleanup 读点改为调用时取值。approval.mode / models.* / 通道凭据 / session.* 不热加载（需重启，与改 models.json 需重启口径一致）。
- **`minipibot setup config`**：`--show`（全文+热键/重启键说明+优先级）、`--set <k> <v>`（点路径白名单 `SETTABLE_KEYS`，运行段不可经 setup 写）、`--unset <k>`；值解析 true/false/整数/JSON。
- **doctor**：config.json schema 校验（error→修正提示）+ 迁移陈旧副本提示（warn→可删除）。
- **测试**：`test/config/runtime-config.test.ts` 10 例（读写容错、运行段保留运营者键、六文件迁移幂等+已配置段优先、schema fail-closed、loadConfig 分层 env>config.json>默认、热加载含 env 保护、setup 往返）；既有测试更新至 config.json 断言（pairing/approval/coding-sandbox/recovery/skill-reflection/assembly/doctor/e2e 配对）。
- **排错记录**：`layeredBool` 初版在「无 env 无 config」时回落 `undefined ?? String(fallback)` 与 `raw === "true"` 的求值序 bug（默认 true 判成 false）——已被 config.test 钉住。

## 12. 变更记录（BRD-010 修正，2026-12-04）

- **runtime.runState 段退出 config.json**（用户复审裁定）：run-state.json 恢复独立文件——遥测 fail-open 与配置 fail-closed 的故障域分离、启停高频写与运营低频写错配、`setup config --show`/diff 审计噪声。合并清单由六状态段修订为**五状态段**（approval.always / sandbox.grants / pairing / models.enabled / reflection.state 不变）；存量段由 `migrateRunStateOut` 在 loadConfig 时一次性反向迁出（幂等，双写冲突以 run-state.json 为准）。裁定理由与实现见 `docs/brd/010-run-state-deconsolidation.md`。本文 §4 R6 / §5 / §11 中的六文件表述为历史记录，不再反映现状。
