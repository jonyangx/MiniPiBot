# BRD-022：Claude 接入从 CLI 子进程迁移到官方 Agent SDK（TypeScript）

| 项 | 内容 |
|---|---|
| 项目 | MiniPiBot |
| 状态 | 已实现（2026-12-09，macOS 全绿；Pi 上机项见 §8 待办） |
| 日期 | 2026-12-09 |
| 来源 | 用户需求：「不再通过 cli 方式调用 claude，通过 claude typescript sdk 接入 claude（代码读取 ~/.claude/settings.json 配置）」 |
| 目标用户 | 运营者（部署与配置）、管理员（claude_code 工具与 /code claude 的终端用户） |
| 需求一句话 | 把两处手工 spawn `claude` CLI 的接入点（`claude_code` 工具、`/code claude` 外部引擎）切换为官方 `@anthropic-ai/claude-agent-sdk` TypeScript SDK 进程内调用，配置读取 `~/.claude/settings.json` 的现状保持不变。 |
| 架构边界 | 仅替换「宿主 ↔ Claude Code」的调用缝；不改变信任矩阵（工具注入范围）、不改变工作区/门禁链/审批体系、不影响 `agy` 引擎（保持 CLI）、不引入第二个常驻进程 |
| 关联 | BRD-003（编码委派与外部引擎）、BRD-006（config.json）、BRD-013（跨平台）、BRD-016（CLI 模块化）、BRD-015（懒加载 SDK 先例） |

---

## 1. 背景与需求澄清

### 1.1 用户需求的准确含义

1. **「不再通过 CLI 方式调用」**：当前宿主用 `execFile("claude", ["-p", ...])` 手工拼命令行、手工解析 `--output-format json` 的 stdout。迁移后改为经官方 TypeScript SDK 的 `query()` API 调用——SDK 自己负责子进程生命周期、协议握手、流式消息、结果结构。
2. **「代码读取 ~/.claude/settings.json 配置」**：现有行为必须保持——用户的代理网关地址与令牌就写在 `~/.claude/settings.json` 的 `env` 块里（种子复制注释：「外部引擎凭据：种子用户 claude 配置（代理网关地址与令牌在 settings.json env 块）」）。SDK 接入后必须显式声明加载该文件（`settingSources` 含 `"user"`），不得因 SDK 默认值变化而静默丢失配置。
3. **交付物为本 BRD**（本文档），实施另行安排。

### 1.2 范围界定（两个接入点，第三处不动）

| 接入点 | 文件 | 现状 | BRD-022 处置 |
|---|---|---|---|
| ① `claude_code` 工具（管理员单聊/终端注入） | `tools/agent-calls.ts` `createClaudeCodeTool` | `execFile` spawn 真实 HOME 下的 claude CLI | **迁移到 SDK** |
| ② `/code claude` 外部编码引擎 | `tools/external-coding.ts` | `runExternalEngine` spawn 隔离 HOME 下的 claude CLI（种子复制 settings.json） | **迁移到 SDK**（隔离态保持） |
| ③ `/code agy` 外部引擎 | `tools/external-coding.ts` | CLI spawn | **不动**（非 Claude 生态，无 SDK 可换） |

### 1.3 非目标

- 不引入 SDK 的会话续接 / fork / prewarm / SpareProcess 能力（现有用法全部是一次性任务，`query()` 单轮迭代到 `SDKResultMessage` 即止）。
- 不改变 `MINIPIBOT_CLAUDE_WORKDIRS` / `MINIPIBOT_CLAUDE_ALLOWED_TOOLS` 配置键的含义与信任矩阵（`claude_code` 仍只注入管理员单聊/终端操作员，绝不进 `TOOLS_FOR_ALL_USERS`）。
- 不做 Claude Code 的 TUI/交互面。

---

## 2. 现状盘点

### 2.1 接入点 ①：`claude_code` 工具（`tools/agent-calls.ts`）

- `createClaudeCodeTool(opts)`：`execFile(bin, ["-p", "--output-format", "json", "--permission-mode", opts.permissionMode ?? "acceptEdits", "--max-turns", "30", ...(opts.allowedTools?.length ? ["--allowedTools", ...opts.allowedTools] : [])])`，任务文本经 `child.stdin.end(params.task)` 传入（防选项注入）。
- **真实 HOME** 运行：claude CLI 自己加载 `~/.claude/settings.json`（代理网关 + 令牌在 env 块）、`~/.claude/` 下的 skills/commands/memory——宿主零干预。
- 既有护栏：busy 锁（进程级单并发）；cwd 白名单校验（`workdirs` 成员 + realpath/symlink 守卫 + 根目录禁用，`taskWorkspace` 模式自动建 `task-<ts>-<rand>` 子目录）；`timeout: opts.timeoutMs ?? 120_000, killSignal: "SIGKILL", maxBuffer: 2MB`；JSON 解析失败回退原始文本 ≤2000 字符。
- 结果形状：`JSON.stringify({ result, workdir, permissionDenials, isError })`。

### 2.2 接入点 ②：`/code claude` 外部引擎（`tools/external-coding.ts`）

- `engineArgs`（claude 分支）与 ① 同族：`-p --output-format json --permission-mode acceptEdits --max-turns 30 --allowedTools ...`。
- **隔离 HOME**：`<stateDir>/coding-homes/claude/`（0700，realpath symlink 守卫）；凭据种子复制 `~/.claude/settings.json` → `<home>/.claude/settings.json`——隔离的是会话状态与凭据面，配置本体仍是用户的 settings.json。
- 前置条件：`config.codingCli.claude`（`MINIPIBOT_CODING_CLAUDE_BIN`）必填，未配置直接报错。
- 结果处理：JSON 解析 stdout → `is_error` 检查 → `result/response/message/text` 逐级提取 → `spillResult`（BRD-006 R4 溢出落盘）。

### 2.3 已知安全边界（评审在案，BRD-022 有机会改善）

> AGENTS.md：「claude_code 子 claude 的 Bash 不经门禁（`--allowedTools` 预授权），属白名单外任意执行面，绝不全员放开」

CLI 形态下 `--allowedTools Bash` 是命令行开关，子 claude 的 Bash 执行**结构性**绕过宿主门禁链（敏感/硬拒/白名单/审批）。SDK 的 `canUseTool` 回调提供了把它变成**可关闭**边界的缝（见 R4）。

---

## 3. 缺口分析

| # | 缺口 | 说明 |
|---|---|---|
| G1 | 命令行拼装与 JSON 手工解析 | `--output-format json` 的 stdout 解析、`result/response/message/text` 多级兜底、maxBuffer 2MB 截断——SDK 以强类型 `SDKMessage` 迭代器与 `SDKResultMessage` 替代 |
| G2 | 版本漂移风险 | CLI flag（`--permission-mode acceptEdits` / `--allowedTools` / `--max-turns`）随 Claude Code 升级可能变更语义；SDK 以带类型的 Options 承接，破坏性变更在编译期可见 |
| G3 | 子 claude Bash 门禁缺口 | CLI `--allowedTools` 预授权无法接宿主门禁；SDK `canUseTool` 可接 |
| G4 | 配置加载隐式化 | 现状靠「子进程默认加载行为」读到 settings.json——迁移后若不显式传 `settingSources`，配置是否加载取决于 SDK 版本默认值（现行文档默认 all sources，**旧版默认不加载任何文件系统设置**）——必须显式化钉死 |
| G5 | 二进制部署形态 | SDK 依赖平台原生二进制 optionalDependencies（`@anthropic-ai/claude-agent-sdk-linux-arm64` 等）；bun `build:bin` 不得内联，Pi（linux-arm64）部署需装载路径 |

---

## 4. SDK 事实基线（2026-12-09 钉定，实施时以包内 d.ts 为准复核）

来源：npm `@anthropic-ai/claude-agent-sdk@0.3.337` 包信息 + 官方文档 `code.claude.com/docs/en/agent-sdk`（TypeScript reference 页）。

- **形态**：「A library that runs the Claude Code binary」——SDK 进程内仍会拉起一个 Claude Code 子进程（原生二进制经平台 optionalDependencies 分发：`@anthropic-ai/claude-agent-sdk-{darwin-arm64,darwin-x64,linux-x64,linux-arm64,linux-x64-musl,linux-arm64-musl,win32-x64,win32-arm64}`，与主包同版本号）。**内存含义**：SDK 库本体 unpacked ~5.35MB、engines node>=18.14.0；子进程与今天 spawn 的 claude CLI 同量级——Pi 2GB 预算不变。
- **二进制缺失语义**：包管理器跳过 optional deps 时 SDK 抛 `Native CLI binary for <platform>-<arch> not found`；逃生舱 = `pathToClaudeCodeExecutable` 指向独立安装的 `claude`。
- **Bun 专坑（官方文档明示）**：bun 打包时平台二进制不进 BUNFS 虚拟路径——官方 workaround 为「平台二进制作为 file asset 嵌入，启动时 `extractFromBunfs()` 解到真实路径，再把路径传给 `pathToClaudeCodeExecutable`」。本项目 `build:bin` 采取更简单的策略：SDK 整体 external 不进 bundle（见 D6）。
- **Options（与本 BRD 相关的钉定项）**：
  - `settingSources: ("user"|"project"|"local")[]`：控制加载哪些文件系统设置；`[]` = 全不加载。**现行文档默认 all sources，但旧版默认不加载**——必须显式传，不依赖默认值。
  - `allowedTools: string[]`（默认 `[]`）：**语义是「免提示自动放行」，不是白名单限制**——未列出的工具落到 `permissionMode` 与 `canUseTool`；与现 CLI `--allowedTools` 同义。
  - `disallowedTools: string[]`：裸名（`"Bash"`）= 从上下文移除该工具；作用域规则（`"Bash(rm *)"`）= **所有权限模式（含 bypassPermissions）下按命令原文拒绝**。
  - `canUseTool`：自定义权限回调，**仅当权限流落到 prompt 时被调用**；被 `allowedTools`/allow 规则/`permissionMode` 自动放行的调用不会触发它。
  - `permissionMode`：`default` / `plan` / `acceptEdits` / `bypassPermissions`（后者需 `allowDangerouslySkipPermissions`）。
  - `maxTurns`：最大 agent 轮数（映射现有 `--max-turns 30`）。
  - `cwd`：**必填**。
  - `env: Record<string, string|undefined>`：**默认 `process.env`；设置后是整体替换而非合并**——要保留 PATH 等必须 `{ ...process.env, 自定义 }`。隔离 HOME 经此传递。
  - `abortController`：取消操作（映射现有超时/SIGKILL 语义；SDK 关子进程 stdin 约 2s 优雅退出后才 abort 信号——急停需监听自己的 controller signal）。
  - `pathToClaudeCodeExecutable`：默认自动解析捆绑二进制；仅 optional deps 缺失或平台不支持时需要。
- **结果与观测**：`query()` 返回 `AsyncIterable<SDKMessage>`，一次性任务迭代到 `SDKResultMessage`（含 `result` 文本、`total_cost_usd` 估算、`modelUsage`）；init `SDKSystemMessage` 带 `apiKeySource`（`"ANTHROPIC_API_KEY"` 等）——鉴权来源可观测。成本字段是本地估算，非账单。
- **鉴权面**：SDK 子进程同 CLI 一样加载 settings.json（含 env 块的网关地址/令牌）——现有代理网关部署无需改动凭据流。

---

## 5. 需求（R）

### R1 `claude_code` 工具 SDK 化（接入点 ①）

- 以 `query()` 替换 `execFile` spawn；一次性形态：迭代消息至 `SDKResultMessage`（`subtype: success` 取 `result` 文本；异常 subtype 归为 `isError`）。
- **保留全部既有护栏语义**：busy 锁（进程级单并发）、cwd 白名单校验（realpath/symlink/根目录守卫、taskWorkspace 自动子目录）、任务文本经 prompt 传入（不再有 argv 拼装面，选项注入面消失）、超时中止（`abortController` + 定时器映射 execFile `timeout` 语义）。
- Options 映射：`permissionMode` ← `opts.permissionMode ?? "acceptEdits"`；`maxTurns: 30`；`allowedTools` ← `MINIPIBOT_CLAUDE_ALLOWED_TOOLS`（默认 `["Bash"]`，语义=预授权非限制，与现状一致）；`cwd` 必填校验沿用。
- 结果形状对外不变：`{ result, workdir, permissionDenials, isError }`（`permission_denials` 的 SDK 对应字段实施时以 d.ts 核对；若 SDK 未透出，由 R4 的 canUseTool deny 记录补齐并如实降级）。
- `opts.bin`（`MINIPIBOT_CODING_CLAUDE_BIN`）语义收编为 `pathToClaudeCodeExecutable` 逃生舱：SDK 正常自动解析捆绑二进制，显式配置时覆盖（应急路径）。

### R2 `/code claude` 外部引擎 SDK 化（接入点 ②，`agy` 不动）

- claude 引擎从 `runExternalEngine` 的 CLI 分支切到 SDK `query()`；`agy` 保持 CLI 路径不动（`engineArgs` agy 分支原样）。
- **隔离态保持**：`<stateDir>/coding-homes/claude/`（0700 + realpath symlink 守卫）继续作为 HOME；经 `env: { ...process.env, HOME: home, ... }` 传递（注意 `env` 是整体替换语义，必须展开基础环境——PATH 丢失会连 bash 都找不到）。
- **凭据种子复制保持**：`~/.claude/settings.json` → `<home>/.claude/settings.json`——SDK `settingSources` 含 `"user"` 时读到的是种子副本（与现状逐字节一致）；代理网关/令牌流不变。
- 前置条件语义调整：不再要求 `MINIPIBOT_CODING_CLAUDE_BIN` 必填（SDK 自带二进制）；该 env 转为可选逃生舱（R1 同语义）。未装 SDK 依赖时引擎报清晰错误（见 R6 fail-open）。
- 结果处理：`SDKResultMessage` 直接取 `result`；`spillResult` 溢出落盘链路保持；`is_error` 判定改用 SDK 结果 subtype。

### R3 `~/.claude/settings.json` 显式加载（迁移陷阱钉死）

- 两个接入点的 `settingSources` **必须显式传**，绝不依赖 SDK 默认值（默认值跨版本漂移：现行文档 all sources，旧版不加载）。
- 显式矩阵（与 CLI 现状行为对齐）：**两处均为 `["user", "project", "local"]`**——① 真实 HOME：user=用户全局配置、project=工作区 `.claude/`；② 隔离 HOME：user=种子副本、project=编码工作区 `.claude/`。项目/本地层是用户自己的工作区自己的设置，CLI 现状本就加载——SDK 化不缩小加载面。
- 宿主**不读、不解析、不复制** settings.json 的任何字段到自己的配置面（config.json/channels.json 体系完全不感知 claude 配置内容）——配置读取始终是 Claude Code 子进程自己的行为，宿主只负责「让它的 `user` 层指向正确的文件」。

### R4 `canUseTool` 门禁缝（默认行为不变，可选关闭已知边界）

- **默认（不配置）**：`allowedTools` 预授权语义保持（`MINIPIBOT_CLAUDE_ALLOWED_TOOLS` 默认 `["Bash"]`）——行为与现状一致，信任模型不变。
- **可选 `MINIPIBOT_CLAUDE_GATE=1`**：claude 接入点不传 `allowedTools` 的 Bash 预授权，改为注入 `canUseTool` 回调把 Bash 调用接入宿主门禁链（敏感/硬拒先行且不可经回调放行 → 只读免审 → reviewer → 审批卡/作用域放行，复用 `ApprovalGate` 既有单点）；deny 返回带理由的 PermissionResult。**这是把 AGENTS.md 已知边界「子 claude 的 Bash 不经门禁」从结构性不可关变为可关闭的运营者开关**——仍绝不随 `TOOLS_FOR_ALL_USERS` 放开（开关只影响 admin/终端会话已注入的工具）。
- 审批语义约束：canUseTool 是异步回调——同步等待审批（BRD-014 R2 requestAndWait 形态）在实施时评估可行性；不可行则门禁链在回调内 fail-closed（敏感/硬拒/reviewer deny 拒、ask 类直接 deny 并注明「SDK 门禁模式不支持转人工，请改用更安全命令或关闭 MINIPIBOT_CLAUDE_GATE」），不得静默放行。

### R5 依赖与装载策略

- **常规依赖**：`@anthropic-ai/claude-agent-sdk` 进 `package.json` dependencies（固定主版本 `^0.3.x`，升级走正常 npm 流程）。
- **懒加载**（BRD-015 MCP SDK 先例复用）：模块级 `sdkPromise` 单例缓存动态 import；未使用 claude 接入点的进程零加载零内存开销；导出 `claudeAgentSdkLoaded()` 测试观测点。
- **bun 二进制形态**：`build:bin` 的 externals 列表增补该 SDK（原生二进制 optionalDependencies 绝不进 bundle）；二进制部署的运行时解析经既有私有运行时机制——`deploy/pi-runtime.json` 追加 claude-agent-sdk 条目（复用 `pi install`/`/update` 刷新管线，与 pi SDK / pi-memory 同生命周期）。实施时按 pi SDK 的运行时 import 缝接入。
- **Pi 部署注意**：目标平台 linux-arm64 的 optional dep 必须被包管理器安装（`npm ci` 默认行为即装；doctor 增加「平台二进制在位」体检，见 R6）。
- 引擎隔离 HOME 的 0700/realpath 守卫逻辑不动。

### R6 可观测与故障语义

- **fail-open 装配**：SDK import 失败（依赖缺失）→ `claude_code` 工具不注入（同 factory_only 语义）+ doctor 披露；`/code claude` 报清晰错误指明缺什么——**绝不崩进程、绝不静默回退 CLI 路径**（迁移是单向切换，不存在「SDK 失败自动用回 CLI」的双轨）。
- doctor 新增 claude-sdk 体检项：SDK 依赖在位性、平台原生二进制匹配（`linux-arm64` 等）、`pathToClaudeCodeExecutable` 逃生舱配置态、`settingSources` 显式性（代码审计项）、`MINIPIBOT_CLAUDE_GATE` 开关态。
- `/status` 不新增行（claude 接入非进程常驻面）；工具结果里带 `total_cost_usd` 估算与 `apiKeySource`（一次性任务的成本/鉴权可见性）。
- 日志：SDK 迁移后两接入点的执行/失败日志保持现有 `log.info/error` 纪律；不打印消息全文（体积与脱敏）。

---

## 6. 设计定案（D）

- **D1 一次性 `query()` 形态**：不开流式交互、不用 prewarm/SpareProcess/会话续接——现有两处都是「提交任务 → 拿最终结果」，`maxTurns` + 超时中止已覆盖失控防护。消息迭代中仅消费 `SDKResultMessage`（辅助系统消息可用于日志，不入结果）。
- **D2 隔离经 `env` 传递 HOME**：不用 `CLAUDE_CONFIG_DIR`（其重定向整个配置目录树，影响面大于现状种子副本机制且未经我们实测）；`env: { ...process.env, HOME: <隔离home> }` 逐字节复刻 CLI 现状的 HOME 隔离。`env` 整体替换语义作为硬规则写入实现（丢 PATH = 连 bash 不可用，测试钉住）。
- **D3 `settingSources` 显式矩阵**：`["user","project","local"]` 两处一致（R3）；该常量单点定义（如 `tools/claude-sdk.ts`），禁止两处各写一份。
- **D4 结果提取单点**：新建 `tools/claude-sdk.ts` 承载 SDK 懒加载 + query 包装（超时/中止/结果提取/错误归一），`agent-calls.ts` 与 `external-coding.ts` 消费它——两接入点共享一份 SDK 语义，禁止各自复制迭代循环。
- **D5 门禁缝默认关**：`MINIPIBOT_CLAUDE_GATE` 缺省 `0`；开关语义 union 到 R4 描述的链序。该开关**不进** config.json schema（与敏感类 env 同级——执行面开关走环境变量，避免运营者误写到会同步的 config.json）。
- **D6 二进制外置**：`build:bin` externals + `deploy/pi-runtime.json` 追加（R5）；不采用官方 Bun `extractFromBunfs()` 方案（我们不需要把二进制嵌进 bundle——外置解析更贴近既有私有运行时机制）。
- **D7 超时与中止映射**：execFile `timeout` + SIGKILL → `AbortController` + `setTimeout`；/stop 信号贯通（signal → abort）。SDK 子进程退出语义（先关 stdin ≈2s 再 abort）接受——编码超时预算（`MINIPIBOT_CODING_TIMEOUT_MS`）本就以十秒计。
- **D8 并发模型不变**：`claude_code` busy 锁保留（SDK 化不改单并发）；引擎侧沿用 workspace.run 锁体系。

---

## 7. 测试计划（实施时展开）

| 层 | 内容 |
|---|---|
| 单测（无 SDK 依赖） | 参数映射矩阵（permissionMode/allowedTools/maxTurns/cwd/env 展开+HOME 隔离/settingSources 显式含 "user"——fake query 捕获 Options 断言）；结果提取矩阵（success/isError/非 success subtype/`result` 空回退）；超时中止映射；busy 锁与既有护栏回归 |
| 接缝探针 | `MINIPIBOT_TEST_SDK` 门控真 SDK 冒烟（小任务一次 query → result 非空 + cost 字段在位）——环境无 claude 凭据时 skip 带原因 |
| 装配级 e2e | `claude_code` 工具可见性不变（admin/终端注入、普通/群聊不注入）；`/code claude` 引擎路径经 claude-sdk 单点；`MINIPIBOT_CLAUDE_GATE=1` 时 canUseTool 接入门禁链（敏感命令 deny、白名单放行）——fake canUseTool 注入 |
| 构建探针 | `build:bin` 产物冒烟：SDK external 解析在位（跑一次工具构造，不真调模型）；`npm ci` 后平台二进制 optional dep 在位检查 |
| doctor | claude-sdk 体检项矩阵（依赖缺失/二进制不匹配/逃生舱态） |
| Pi 实测待办 | linux-arm64 原生二进制可用性；SDK 子进程 RSS 增量；隔离 HOME + 种子副本在 SDK 路径下的端到端联通（真实代理网关） |

---

## 8. 验证状态（2026-12-09，macOS 实机全绿）

- **实现落地**：`tools/claude-sdk.ts`（D4 单点：懒加载 + `buildClaudeSdkOptions` + `summarizeClaudeResultMessage` + `runClaudeSdkTask`（超时/外部中止经 AbortController 归一为「Claude 任务中止（原因）」）+ `createClaudeSdkCanUseTool` 门禁缝）；`tools/agent-calls.ts` R1（execFile → SDK，全部既有护栏保留，`opts.bin` 前置校验 + 逃生舱语义）；`tools/external-coding.ts` R2（claude 引擎 SDK 路径 `runClaudeEngineSdk`——隔离 HOME（0700 + realpath 守卫）+ 凭据种子复制 + `codingEnv(root)` + `env.HOME`；agy 保持 CLI 不动）；`src/infra/sdk.ts` `CLAUDE_AGENT_SDK_PACKAGE` 常量 + `managedExtensionPaths` 排除（宿主直用依赖非 pi 扩展）；`deploy/pi-runtime.json` 追加 claude-agent-sdk@0.3.337；`scripts/build-bin.mjs` externals 增补（D6）；`src/ops/doctor-claude.ts` R6 体检三项（SDK+平台二进制在位 / 逃生舱配置态 / 门禁开关态）。
- **d.ts 复核（§4 基线按包内类型钉定）**：`SDKResultMessage = SDKResultSuccess | SDKResultError`——success 带 `result/is_error/num_turns/permission_denials/total_cost_usd/errors`；error 子类型（`error_during_execution/error_max_turns/error_max_budget_usd/error_max_structured_output_retries`）**无 `result` 字段**，结果提取按 subtype 分支处理（`summarizeClaudeResultMessage`）；`Options.permissionMode` 实测含 `'default'|'acceptEdits'|'bypassPermissions'|'plan'|'dontAsk'|'auto'`（实现仅透传 `plan/default/acceptEdits`）；`canUseTool` 返回 `{behavior:'allow', updatedInput?} | {behavior:'deny', message, interrupt?}`。
- **实现偏差（两处，均为收严或 sanctioned 分支，非放宽）**：
  - **D2 env 基座修正**：实现用 `codingEnv(root)`（platform.ts 编码子进程最小 env——PATH 白名单/HOME/TMPDIR/LANG/TERM，win32 不继承宿主密钥）+ `env.HOME = 隔离home`，替代 D2 字面的 `{ ...process.env, HOME: ... }`。意图（保 PATH 供 bash 可用）满足得更保守：**比旧 CLI 行为更小**的 env 面且与既有编码执行链一致；隔离语义逐字节不变（HOME 指向种子副本）。
  - **R4 实现为 fail-closed 分支**：canUseTool 门禁缝（`MINIPIBOT_CLAUDE_GATE=1`）接入了 classify 链序（元字符/硬拒/敏感先行不可放行 → 只读免审 → 白名单放行 → reviewer → 其余 fail-closed 拒并指明原因）；**reviewer deny/ask 与审批卡（ApprovalGate/requestAndWait）未接线**——两个调用点（agent-calls/external-coding）作用域内无 gate/runtime 实例，BRD-022 §5 R4 已预留此分支：ask 类直接 deny 并注明「不支持转人工」，绝不静默放行。后续若接审批通道属增量装配工作（把 ApprovalGate 传入工具构造），安全语义不变。
- **测试结果（2026-12-09）**：`npm run build`（tsc）干净；全量 `npm test` **1239 例 / 1232 pass / 0 fail / 7 skipped**（既有 skip）。新增 `test/tools/claude-sdk.test.ts` 8 例（Options 映射矩阵含 settingSources 显式钉死 / 结果提取矩阵含 error 子类型无 result / fake query 注入 + 运行级 Options 捕获 / 超时中止归一文案 / 外部 signal 贯通 / canUseTool 门禁矩阵：敏感·硬拒·元字符拒、只读与白名单放行、无 reviewer fail-closed / reviewer allow-deny-ask 矩阵 / `claudeGateEnabled` 环境开关）；`test/tools/agent-calls.test.ts` 9 例（含 bin 前置校验 + SDK spawn 失败归一 ERROR 文本 + 两个真 SDK 凭据冒烟，costUsd 0.12/0.126 观测在位）；e2e 29/29（`/code --engine claude` 走 SDK 路径经 fake query 断言 prompt 透传与产物落工作区）。
- **真机冒烟（macOS，真凭据）**：① `claude_code` 工具真 SDK 全链路（真实凭据、cost 观测）；② 引擎路径 `runExternalCoding(claude)` 真冒烟——隔离 HOME + 种子副本（settings.json 0600 / HOME 0700 落位）+ SDK 答「2+3=5」；③ doctor 离线冒烟渲染 `claude-sdk [ok]`（SDK + darwin-arm64 平台二进制在位）与 `claude-gate [ok]`（默认关状态描述）。
- **测试驱出的实现修复**：e2e 旧 fake-bin（shell 脚本 emit JSON）在 SDK 路径下协议不匹配悬挂 600s → 改 `setClaudeQueryImplForTests` 注入；`CLAUDE_SETTING_SOURCES` 类型从 `Options["settingSources"]`（可选）改为显式 `("user"|"project"|"local")[]`（TS2488）。
- **Pi 上机待办**：linux-arm64 原生二进制 optional dep 可用性（npm ci 默认安装）；SDK 子进程 RSS 增量（并入三点实测）；隔离 HOME + 种子副本在 SDK 路径下经真实代理网关的端到端联通（macOS 冒烟已覆盖机制，网关地址/令牌流未变）。
