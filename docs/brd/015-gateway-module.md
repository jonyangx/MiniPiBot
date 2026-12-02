# BRD-015 Gateway 模块：统一对外服务网关（迁移 A2A、新增 MCP Server 与协议扩展层）

| 项目 | 内容 |
|---|---|
| 状态 | 需求草案，待评审 |
| 日期 | 2026-12-03 |
| 目标用户 | MiniPiBot 运营者、外部 AI Agent（A2A 调用方）、本地/局域网 IDE 与 MCP 客户端（Claude Desktop / Cursor / 其他 Agent）、自动化集成方 |
| 需求一句话 | 新建独立的 `src/gateway/` 模块，统一承接 MiniPiBot **作为服务提供方对外暴露能力**的全部协议与基础设施：迁移现有 `src/channel/a2a-server.ts`，新增 MCP Server（Streamable HTTP + 轻量 stdio 桥接），以单 HTTP 端口、统一认证/限流/审计、跨协议共享并发槽与统一能力目录（`CapabilityCatalog`）收口全部入站暴露面 |
| 明确边界 | **只管「对外提供服务（Inbound Serving）」**。人类 IM 通道（企微 WebSocket、附件）留在 `src/channel/`；MiniPiBot 调用外部 A2A / MCP 的出站客户端工具留在 `tools/`（见 BRD-008）；不改变单 Node 进程 + 唯一 `ModelRuntime` 的资源不变量 |
| 关联 | [src/channel/a2a-server.ts](../../src/channel/a2a-server.ts)、[src/ops/serve.ts](../../src/ops/serve.ts#L302-L332)、BRD-006 R6（`config.json`）、BRD-008（出站 MCP/A2A 客户端工具） |

## 1. 背景与架构动因

当前 MiniPiBot 已实现 A2A 0.3 入站服务端（[a2a-server.ts](../../src/channel/a2a-server.ts#L1-L334)），允许外部 Agent 经 JSON-RPC over HTTP 调用白名单内的 skill。随着生态演进，MiniPiBot 还需要以 **MCP Server** 等协议向外部 IDE、工作流引擎和其他 Agent 暴露受控能力（以及未来的只读健康探针、入站 Webhook 触发等）。

继续把对外服务端塞在 `src/channel/` 或在 `src/ops/serve.ts` 里逐个拼装，会暴露四个结构性问题：

1. **职责错位**：`src/channel/` 面向的是**人类 IM 对话通道**（出站长连接、单聊/群聊、`ChatRouter` 持久会话、流式气泡、附件收件箱）；而 A2A / MCP Server 是**面向机器/外部系统的入站服务网关**，不走 `ChatRouter`、不带私有对话记忆，生命周期、鉴权和并发模型截然不同。
2. **基础设施重复与安全漂移**：当前 `a2a-server.ts` 将 HTTP 监听、非 loopback 校验、Bearer 认证、256KB body 截断、单并发锁、skill 解析与 JSON-RPC 协议揉在同一个文件，且认证直接使用普通字符串 `!==`（[a2a-server.ts:254](../../src/channel/a2a-server.ts#L254)）而非恒定时间比较。若 MCP Server 再复制一套 HTTP server，端口碎片化、关停兜底、限流、审计和认证策略都会分叉。
3. **跨协议并发失控（Pi 4 内存风险）**：现状 `let busy = false` 是 A2A 文件私有变量（[a2a-server.ts:143](../../src/channel/a2a-server.ts#L143)）。若新增 MCP Server 各自维护并发锁，A2A 与 MCP 同时打入两个一次性 LLM 会话或脚本执行，会直接突破树莓派 2GB 档的单并发保护。
4. **能力暴露面不统一**：哪些 skill 允许对外暴露、`script.sh` 的 SHA-256 防漂移校验、`SKILL.md` frontmatter 剥离、无工具一次性 LLM 提示模板，目前散落在 `a2a-server.ts` 与 `serve.ts:304-328`。多协议共用同一套能力边界，必须抽象出单一的「能力暴露目录与执行桥」。

## 2. 现状盘点与边界划分

### 2.1 现有相关实现

| 现状部件 | 位置 | 当前职责 | 迁移/处置策略 |
|---|---|---|---|
| A2A 入站 Server | [src/channel/a2a-server.ts](../../src/channel/a2a-server.ts) | HTTP 监听、agent-card GET、JSON-RPC `message/send` & `tasks/get`、skill 解析、单并发 | 拆分为 Gateway 公共层 + `src/gateway/protocols/a2a.ts`，对外协议 100% 兼容 |
| A2A 启动与关停接线 | [src/ops/serve.ts](../../src/ops/serve.ts#L302-L332)、[L472](../../src/ops/serve.ts#L472) | 内联拼装 `runScript`/`runPrompt`、`createA2aServer`、`a2aClose` | 收敛为 `serve.ts` 调用单一 `createGateway(deps)` 与 `gatewayClose()` |
| A2A 配置项 | [src/config/config.ts](../../src/config/config.ts#L111-L118)、[L409-L412](../../src/config/config.ts#L409-L412) | `MINIPIBOT_A2A_SERVER_{PORT,BIND,TOKEN}` + `MINIPIBOT_A2A_SKILLS` | 纳入 `gateway` 配置段，保留旧环境变量向后兼容映射 |
| 出站 A2A 工具 | [tools/agent-calls.ts](../../tools/agent-calls.ts) | `a2a_call` 工具（Bot 调用外部 Agent） | **不迁移**，留在 `tools/`（方向相反：出站客户端） |
| 企微 IM 通道 | [src/channel/wecom.ts](../../src/channel/wecom.ts)、[attachments.ts](../../src/channel/attachments.ts) | 人类聊天通道、WebSocket 长连接、附件收件箱 | **不迁移**，留在 `src/channel/` |
| 出站 MCP 客户端（规划） | [BRD-008](008-tools-module.md) | Bot 连接并消费外部 MCP Server | **不迁移**，属 `tools/`（方向相反） |

### 2.2 模块边界图

```mermaid
flowchart LR
    subgraph External["外部调用方（机器 / Agent / IDE）"]
        A2AClient["远端 Agent<br/>(A2A JSON-RPC)"]
        MCPHttp["MCP 客户端<br/>(Streamable HTTP)"]
        MCPStdio["本机 IDE / CLI<br/>(mcp-stdio 桥接薄壳)"]
        Probe["反代 / 监控<br/>(/healthz)"]
    end

    subgraph Gateway["src/gateway/（统一对外服务网关）"]
        HTTP["server.ts<br/>单 HTTP 监听与路由"]
        MW["middleware.ts<br/>认证 / Origin / 限流 / 审计"]
        Gate["concurrency.ts<br/>跨协议共享并发槽"]
        A2A["protocols/a2a.ts"]
        MCP["protocols/mcp.ts"]
        Cat["catalog.ts<br/>统一能力目录与执行桥"]
    end

    subgraph Core["MiniPiBot 核心执行层（进程内复用）"]
        Script["tools/script-shell.ts<br/>runShellScript + SHA-256 校验"]
        OneShot["agent/session.ts<br/>createOneShotAsk（无工具）"]
        Skills["&lt;stateDir&gt;/skills/<br/>已采纳 / 已安装 Skill"]
    end

    A2AClient --> HTTP
    MCPHttp --> HTTP
    MCPStdio -- "loopback HTTP /mcp" --> HTTP
    Probe --> HTTP

    HTTP --> MW --> A2A & MCP
    A2A & MCP --> Gate --> Cat
    Cat --> Script & OneShot & Skills
```

## 3. 缺口分析

| 编号 | 缺口 | 影响 | 对应需求 |
|---|---|---|---|
| G1 | 无独立 `src/gateway/` 模块与协议插槽 | 新协议（MCP、Webhook）只能继续堆进 `channel/` 和 `serve.ts`，代码耦合且多端口难运维 | R1、R7 |
| G2 | 公共安全治理薄弱且不可复用 | Bearer 比较未恒定时间；无 `Origin`/DNS Rebinding 防护；无限流；无统一请求 ID 与审计日志 | R2 |
| G3 | 并发保护按协议割裂 | A2A 与 MCP 并行执行时可能同时拉起多个 LLM/脚本任务，冲击 Pi 4 2GB 预算 | R2 |
| G4 | 能力解析与执行耦合在 A2A 实现中 | 新增 MCP 无法直接复用已校验的 skill 目录、哈希校验与无工具执行沙箱，容易产生权限口径漂移 | R3 |
| G5 | 缺少 MCP Server 能力 | 外部 MCP 生态（Claude Desktop、Cursor、OpenClaw 等）无法直接发现和调用 MiniPiBot 已沉淀的 skills | R5 |
| G6 | 本机 stdio 客户端与单进程内存约束冲突 | 若 `mcp-stdio` 子进程各自加载完整 Pi SDK，会多占 ~120–150MB 内存，违背进程级唯一 `ModelRuntime` 原则 | R5 |
| G7 | Gateway 缺少统一配置、体检与状态可见性 | 无法通过 `/status`、`doctor`、`setup` 统一审计对外暴露面与坏 skill | R6 |

## 4. 需求条目与验收标准

### R1 统一 Gateway 宿主与协议适配器抽象（P0，治 G1）

**需求。**

1. **目录结构**：新建 `src/gateway/` 模块，采用以下清晰分层：
   - `index.ts`：统一工厂 `createGateway(deps)`，返回 `{ port, bind, protocols, status(), close() }`；
   - `server.ts`：基于 `node:http` 的单一共享 HTTP 宿主，负责路由分发、body 字节上限（默认 256 KiB）、请求/响应超时、keep-alive 连接管理与优雅关停（`server.close()` + `closeAllConnections()`，接入 `serve.ts` 关停链路）；
   - `middleware.ts`：统一安全中间件；
   - `concurrency.ts`：跨协议共享并发槽；
   - `catalog.ts`：统一能力暴露目录与执行桥；
   - `protocols/types.ts`：`GatewayProtocolAdapter` 接口（声明协议名、路由匹配、认证例外列表如 `agent-card`、请求处理与状态摘要）；
   - `protocols/a2a.ts`、`protocols/mcp.ts`：各协议独立适配器。
2. **内置健康探针**：Gateway 启用时提供只读 `GET /healthz`，免认证、仅返回固定最小载荷 `{"status":"ok","version":"<appVersion>"}`（不泄露技能名单、模型配置、用户或运行态细节）。
3. **按需启用**：未启用任何协议且未配置端口时，Gateway 不监听端口、零额外句柄与内存开销。

**验收。** 单测验证单端口同时挂载 `/healthz` + A2A + MCP 路由互不冲突；验证超 256 KiB 请求体返回 HTTP 413 并断开连接；验证 `close()` 在存在 keep-alive 连接时能在关停截止前完成退出。

### R2 统一安全中间件与跨协议并发护栏（P0，治 G2、G3）

**需求。**

1. **非 loopback 强制认证（fail-closed）**：绑定地址不是 `127.0.0.1` / `localhost` / `::1` 且未配置有效认证 token 时，`gateway.start()` 直接拒绝启动并报错。
2. **恒定时间 Bearer 认证**：统一使用 `crypto.timingSafeEqual`（先比较 UTF-8 字节长度或统一哈希后再比较，消除长度与字符时序泄漏）校验 `Authorization: Bearer <token>`；支持公开只读白名单路由（仅 `/healthz` 与 A2A `/.well-known/agent-card.json` / `/.well-known/agent.json`）。
3. **Origin / DNS Rebinding 防护**：对 HTTP 协议端点（尤其 MCP `/mcp`）检查 `Origin` 头——未携带 `Origin`（非浏览器客户端）放行；携带 `Origin` 时必须在配置的允许列表中，否则返回 HTTP 403，防止本地 loopback 监听遭恶意网页 DNS Rebinding 攻击。
4. **跨协议共享并发槽**：A2A、MCP 等所有执行类请求共用同一个并发控制器（默认最大并发 `1`，`MINIPIBOT_GATEWAY_MAX_CONCURRENCY` 可调，范围 `1..4`）；槽满时立即拒绝不排队堆积，由各协议映射为各自规范错误码（A2A `-32000` busy、MCP JSON-RPC error + 清晰提示），并支持单请求超时（沿用 `MINIPIBOT_TURN_TIMEOUT_MS`）与客户端断连 abort 透传。
5. **轻量限流与结构化审计**：
   - 基于固定窗口/令牌桶的进程内限流（默认每分钟 60 次请求，可调；超限返回 HTTP 429）；
   - 每个请求生成 `requestId`，审计日志统一输出 `{ requestId, protocol, method, capability, callerId, status, durationMs }`；`callerId` 仅记 token 摘要前 8 位或 `anonymous`，严禁记录 token 原文与敏感请求参数。

**验收。** 单测覆盖：非 loopback 无 token 拒启；错误 token 返回 401 且走恒定时间比对；非法 `Origin` 返回 403；并发发送 1 个 A2A 请求 + 1 个 MCP 请求（默认并发 1）验证后者被共享并发槽拒绝；超限触发 429；日志断言不含明文 token。

### R3 统一能力目录与执行桥 `CapabilityCatalog`（P0，治 G4）

**需求。**

1. **单一真相源**：抽出 `CapabilityCatalog`，统一负责从 `<stateDir>/skills/` 解析、描述与执行对外暴露的能力，消除协议间口径漂移：
   - **白名单门禁**：只暴露运营者显式声明的 skill 名单（支持全局名单 + 按协议裁剪子集；名单为空则拒绝一切调用，fail-closed）；
   - **两类执行形态（保持既有信任模型）**：
     - `script`：经 `readAdoptedScript` 做 SHA-256 哈希绑定校验（文件被篡改即拒绝走脚本分支）→ 经 `runShellScript` 全套护栏（敏感/硬拒扫描、0600 临时文件、超时 SIGKILL、20K 输出截断）无参执行；
     - `prompt`：读 `SKILL.md` 剥离 frontmatter（16 KiB 截断）→ 经 `createOneShotAsk` 一次性无工具 LLM 会话（无 bash、无 memory、无扩展）执行，入参明确标记为引用资料，越权指令无效。
   - **描述与元数据**：统一提取 `SKILL.md` frontmatter `description` 或正文首行（≤200 字符），供 A2A AgentCard 与 MCP `tools/list`、`prompts/list` 共用。
   - **变更感知**：每次解析按需读盘或 mtime 校验，已暴露名单内 skill 更新后无需重启进程即可生效（但新增/移除暴露名单仍受配置边界控制）。
2. **禁止默认暴露的高危面**：私有单聊 memory、历史对话检索、自由 bash、编码委派（`pi_code_agent`）、审批管理、系统命令（`/update`、`/restart`、`/clear`）、凭据文件——**均不在 Gateway 能力目录内**。

**验收。** 单测验证同一 skill 在 A2A 与 MCP 下解析结果、描述与哈希漂移拒绝行为完全一致；未列入白名单的 skill 两个协议均拒绝；`script` 与 `prompt` 分别触发对应执行器且不泄露工具/记忆。

### R4 A2A Server 迁移与零破坏兼容（P0，治 G1、G4）

**需求。**

1. 将 `src/channel/a2a-server.ts` 迁移重构为 `src/gateway/protocols/a2a.ts`（协议层只负责 A2A AgentCard 构造、JSON-RPC `message/send` & `tasks/get` 编解码、64 条/1h LRU 任务表），复用 R1–R3 全部公共能力；移除 `src/channel/a2a-server.ts` 并迁移测试至 `test/gateway/a2a.test.ts`。
2. **路由与协议完全兼容**：
   - `GET /.well-known/agent-card.json` 与 `GET /.well-known/agent.json` 同卡返回，card 的 `url` 指向 A2A 端点；
   - `POST /a2a` 为规范端点，同时兼容 `POST /`（仅当 A2A 启用时承接根路径 JSON-RPC 请求，保证存量 A2A 客户端零改动升级）；
   - `skill <name> <指令>` 格式、`message/send`、`tasks/get` 与所有 JSON-RPC 错误码保持逐项一致。
3. **配置向后兼容**：继续识别 `MINIPIBOT_A2A_SERVER_PORT`、`MINIPIBOT_A2A_SERVER_BIND`、`MINIPIBOT_A2A_SERVER_TOKEN`、`MINIPIBOT_A2A_SKILLS`——当未配置新 `MINIPIBOT_GATEWAY_*` 键时自动平滑映射到 Gateway，存量部署升级零破坏。

**验收。** 现有 `test/channel/a2a-server.test.ts` 全部用例迁移后零修改断言通过（加上新 `/a2a` 路径断言与旧环境变量兼容映射测试）；与 `tools/agent-calls.ts` 客户端做真实 loopback 端到端联调通过。

### R5 MCP Server 协议适配器与 stdio 轻量桥接（P0 Streamable HTTP / P1 stdio，治 G5、G6）

**需求。**

1. **Streamable HTTP 传输（P0）**：在统一 Gateway 挂载 `/mcp` 端点，实现 MCP（JSON-RPC 2.0）核心方法：
   - `initialize` & `notifications/initialized`：协议版本协商，返回服务端名称（`minipibot`）、版本号与 `capabilities`（`tools`，及可选 `prompts`）；
   - `ping`：存活探测；
   - `tools/list`：将 MCP 白名单中的每个 skill 投影为标准 MCP Tool（命名 `skill_<name>`，描述取自 `CapabilityCatalog`；`script` 类 `inputSchema` 为空对象 `{}`、`prompt` 类为 `{ instruction: string }` 必填，并附标准工具注解如 `readOnlyHint`/`destructiveHint` 谨慎标注）；
   - `tools/call`：严格校验入参类型与长度上限（如 `instruction` ≤ 16 KiB），经共享并发槽调用 `CapabilityCatalog` 执行，返回 `{ content: [{ type: "text", text }], isError }`；
   - 响应规范：首期采用标准无状态 JSON 响应（`application/json`），校验 `Accept` 与 `Origin` 头，拒绝非法 JSON-RPC 请求。
2. **MCP Prompts 投影（P1）**：开启 `exposePrompts` 时，实现 `prompts/list` 与 `prompts/get`，将白名单内 `prompt` 类 skill 的 `SKILL.md` 正文作为只读模板提供给外部客户端（不消耗 MiniPiBot LLM 额度）。
3. **本机 stdio 轻量桥接入口（P1，解 G6 单进程约束）**：
   - 新增 CLI 子命令 `minipibot gateway mcp-stdio`，供本机 Claude Desktop、Cursor 等只支持 stdio 的 MCP 客户端直接拉起；
   - **架构硬约束**：`mcp-stdio` **绝不加载 Pi SDK 或创建第二个 `ModelRuntime`**——它是一个纯协议转发薄壳，从 `stdin` 逐行读取 JSON-RPC 请求，转发到本机常驻 MiniPiBot Gateway 的 loopback `/mcp` 端点（自动读取本机 token），再把响应写回 `stdout`；常驻服务未运行时返回清晰的 JSON-RPC error 提示先启动 `minipibot start`。
4. **依赖轻量原则**：核心 MCP JSON-RPC 2.0 分发与 Schema 投影优先零外部依赖实现（~300–400 行 TypeScript，同 A2A 风格），避免引入重型服务端框架；若后续需要完整 SSE / OAuth 等高级特性，再经内存实测评估是否引入 `@modelcontextprotocol/sdk`（见 D2）。

**验收。**
- 集成测试：真实启动 Gateway，使用标准 MCP JSON-RPC 请求依次验证 `initialize` → `tools/list` → `tools/call`（`script` skill 与 `prompt` skill 各一例）→ 白名单外 tool 拒绝 → 非法参数拒绝 → 非法 `Origin` 403 → Bearer 401；
- P1 验证：`minipibot gateway mcp-stdio` 子进程端到端连通测试，并断言该子进程不导入 `@earendil-works/pi-coding-agent`（RSS 低开销验证）。

### R6 配置模型、CLI 管理与可观测（P1，治 G7）

**需求。**

1. **配置收敛（对齐 BRD-006 R6）**：在 `<stateDir>/config.json` 新增 `gateway` 段，优先级遵循 `真实 env > .env > config.json > 默认`；敏感 token **仅允许经环境变量或 `$ENV` 引用提供**，拒绝明文写入 `config.json`：
   - `MINIPIBOT_GATEWAY_PORT`（默认 `0` = 关闭；若未设但设置了旧 `MINIPIBOT_A2A_SERVER_PORT` 则继承）；
   - `MINIPIBOT_GATEWAY_BIND`（默认 `127.0.0.1`）；
   - `MINIPIBOT_GATEWAY_TOKEN`（默认空；兼容回落 `MINIPIBOT_A2A_SERVER_TOKEN`）；
   - `MINIPIBOT_GATEWAY_MAX_CONCURRENCY`（默认 `1`，范围 `1..4`）；
   - `MINIPIBOT_GATEWAY_RATE_LIMIT`（默认 `60`/min）；
   - `MINIPIBOT_GATEWAY_SKILLS`（全局默认暴露 skill 名单，A2A/MCP 未单独指定时继承）；
   - `MINIPIBOT_A2A_ENABLED` / `MINIPIBOT_A2A_SKILLS`（A2A 开关与专属名单）；
   - `MINIPIBOT_MCP_ENABLED` / `MINIPIBOT_MCP_SKILLS` / `MINIPIBOT_MCP_ALLOWED_ORIGINS`（MCP 开关、专属名单与允许 Origin）。
2. **CLI 与命令**：
   - `minipibot setup gateway`：查看当前 Gateway 状态、监听地址、已启用协议、暴露能力列表与各协议接入示例（含 Claude Desktop / Cursor MCP 配置片段与 A2A card URL）；
   - `/status` 增加 `Gateway` 行（关闭显示「未启用」；开启显示监听地址、启用的协议列表如 `a2a, mcp`、暴露 skill 数、当前并发状态）；
   - `minipibot doctor` 新增 Gateway 体检项：检测非 loopback 绑定是否已配 token、暴露名单中的 skill 是否存在且哈希未漂移、是否使用了已弃用的旧 `MINIPIBOT_A2A_*` 变量名。

**验收。** 单测验证三层配置优先级、旧环境变量平滑兼容、`config.json` 拒写明文 token；`/status` 与 `doctor` 准确反映 Gateway 状态与坏 skill 告警。

### R7 扩展能力预留：多凭据作用域与后续协议插槽（P2）

**需求。**

1. **多凭据与细粒度 Scope（P2）**：支持为不同外部调用方签发独立 token（经独立凭据文件或 `$ENV` 列表），按调用方限定允许访问的协议（如仅 MCP 或仅 A2A）与允许调用的 skill 子集，审计日志按 `callerId` 区分归属。
2. **后续协议插槽（P2，仅预留接口不首期实现）**：
   - **Webhook 入站触发器**（如监控告警调用固定白名单 skill 并推送到管理员企微）；
   - **本地控制通道**（与 BRD-013 Windows 优雅关停控制通道同源考虑，但严禁暴露到非 loopback）；
   - **MCP SSE 流式进度推送**：当外部调用执行长耗时 skill 时，支持经 Streamable HTTP SSE 推送进度通知。

## 5. 核心用例

| 用例 | 主流程与结果 | 追溯 |
|---|---|---|
| UC-001 存量 A2A 用户零改动升级 | ① 运营者原配置仅设置 `MINIPIBOT_A2A_SERVER_PORT=41241`、`MINIPIBOT_A2A_SERVER_TOKEN`、`MINIPIBOT_A2A_SKILLS=daily-brief`。② 升级后 Gateway 自动监听 `127.0.0.1:41241` 并挂载 A2A。③ 原远端 Agent 探测 `/.well-known/agent-card.json` 并 `POST /` 调用 `message/send`，全部无缝成功。 | R1、R4、R6 |
| UC-002 外部 IDE 通过 MCP 调用 MiniPiBot Skill | ① 管理员在 MiniPiBot 采纳了固定巡检脚本 skill `pi-health` 与总结 skill `log-digest`，并加入 MCP 暴露名单。② 在 Cursor / Claude Desktop 配置 MiniPiBot MCP 端点（Streamable HTTP `/mcp` + Bearer token，或本机 `minipibot gateway mcp-stdio`）。③ IDE 自动发现 `skill_pi-health` 与 `skill_log-digest` 工具并直接调用，返回结果并写审计日志。 | R2、R3、R5 |
| UC-003 树莓派上 A2A 与 MCP 并发防过载 | ① 远端 Agent 正经 A2A 执行耗时的 `prompt` skill。② 同时本机 IDE 经 MCP 发起另一个工具调用。③ Gateway 共享并发槽拦截第二个请求并立即返回 busy 错误，树莓派 RSS 与 CPU 保持平稳不抖动。 | R2 |
| UC-004 非法暴露面与安全配置拦截 | ① 运营者将 `MINIPIBOT_GATEWAY_BIND=0.0.0.0` 但漏配 token → 服务启动 fail-closed 拒绝并明确报错。② 已采纳脚本 `script.sh` 被意外改写 → 无论经 A2A 还是 MCP 调用，均因 SHA-256 哈希漂移被 `CapabilityCatalog` 统一拦截。③ 恶意网页向 `http://127.0.0.1:<port>/mcp` 发起跨域请求 → `Origin` 中间件返回 403。 | R2、R3 |

## 6. 低资源与安全验收

| 维度 | 验收口径 |
|---|---|
| 内存与依赖 | 首期 Gateway 核心 + A2A + MCP Streamable HTTP 保持零重型框架依赖（仅 `node:http`、`node:crypto`、`node:fs`）；未启用时零内存增量；启用后稳态额外 RSS 目标 ≤ 5 MiB（Pi 4 实测确认）。`mcp-stdio` 桥接进程绝不加载 Pi SDK。 |
| 网络安全 | 默认仅监听 `127.0.0.1`；非 loopback 无 token 启动即拒（fail-closed）；Bearer 使用恒定时间比较；`Origin` 校验防 DNS Rebinding；`/healthz` 与 `agent-card` 不泄露任何敏感字段；如需公网或局域网 HTTPS，明确推荐前置反向代理（Caddy / Nginx / Tailscale），Gateway 不内置证书管理。 |
| 权限隔离 | Gateway 严禁访问单聊私有记忆、会话 JSONL、编码工作区写工具与审批系统；暴露能力严格遵循显式白名单，默认空名单即全拒。 |
| 优雅关停 | `gateway.close()` 纳入 `serve.ts` 统一关停编排，在途请求通过 `AbortSignal` 取消，keep-alive 连接即时释放，不拖延关停截止线。 |

## 7. 评审待决项（决策点）

| 编号 | 问题 | 选项与建议 |
|---|---|---|
| **D1** | **单端口共享 vs 按协议分端口** | **推荐单端口共享（`/a2a`、`/mcp`、`/.well-known/*`、`/healthz` 共用同一端口）**：配置、防火墙、反代与关停都最简洁；存量 A2A 客户端兼容 `POST /`。若确有物理网络隔离需求（如 A2A 对局域网、MCP 仅本机），后续再按需评估多监听器，首期不做。 |
| **D2** | **MCP Server 实现方式：零依赖自研 vs 引入 `@modelcontextprotocol/sdk`** | **推荐首期零依赖轻量实现（覆盖 Streamable HTTP 无状态 JSON-RPC：`initialize`/`ping`/`tools/*`/`prompts/*`）**：代码量约 300–400 行，无依赖树与内存膨胀，与现有 `a2a-server.ts` 风格高度一致；若未来引入复杂特性（双向 sampling、OAuth、SSE 断线重放），再评估引入官方 SDK 并做 Pi 4 RSS 实测。 |
| **D3** | **本机 `mcp-stdio` 的运行形态** | **推荐纯 HTTP 转发薄壳（stdio ↔ 本机 loopback `/mcp`）**：避免再起一个带 Pi SDK 的 Node 进程吃掉 ~150MB 内存，同时天然复用常驻服务的单并发槽与审计日志。代价是依赖常驻服务先启动（对 Pi/Mac mini 常驻形态完全契合）。 |
| **D4** | **MCP 是否允许暴露除 Skill 外的只读工具（如 `read_document`、`fetch_url`）** | **推荐首期仅暴露白名单内的 Skill（与 A2A 同口径，安全边界最清晰）**；白名单内置只读工具作为独立显式 opt-in 留待 P2 评审，避免无意扩大攻击面（如 SSRF、路径遍历）。 |
| **D5** | **`src/channel/a2a-server.ts` 迁移清理方式** | **推荐直接迁至 `src/gateway/protocols/a2a.ts` 并删除旧文件**（本仓库无外部 npm 消费者依赖内部路径，干净收口避免两套代码并存）。 |

## 8. 建议分期实施路径

| 阶段 | 范围 | 交付物与里程碑 |
|---|---|---|
| **Phase 1（P0 骨架与 A2A 迁移）** | R1（`src/gateway/` 宿主、路由、`/healthz`）、R2（安全中间件、恒定时间认证、Origin 防护、共享并发槽、审计）、R3（`CapabilityCatalog`）、R4（A2A 迁移与旧环境变量兼容） | `src/channel/a2a-server.ts` 迁出并删旧；`serve.ts` 仅保留单点 `createGateway` 接线；A2A 全量单测与 e2e 零回归 |
| **Phase 2（P0/P1 MCP Server 落地）** | R5（MCP Streamable HTTP `/mcp`、`tools/list`、`tools/call`、`prompts/*` + 本机 `mcp-stdio` 转发薄壳）、R6（`config.json` `gateway` 段、`setup gateway`、`/status` Gateway 行、`doctor` 体检） | Cursor / Claude Desktop 等 MCP 客户端可直连发现并调用 MiniPiBot 白名单 skill；A2A 与 MCP 共享单并发保护经集成测试验证 |
| **Phase 3（P2 治理与协议扩展）** | R7（多 Caller Token 与细粒度 Scope、MCP SSE 流式进度、Webhook 入站触发器插槽） | 完整的多调用方权限隔离与可扩展外部服务网关 |
