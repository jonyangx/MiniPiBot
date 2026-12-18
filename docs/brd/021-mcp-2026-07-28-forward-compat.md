# BRD-021 MCP 前向兼容：2026-07-28 协议准备（Phase 1 宿主层 + Phase 2 SDK 升级）

| 项目 | 内容 |
|---|---|
| 状态 | **Phase 1 已实现（2026-12-09，macOS 全绿；详见 §7 验证状态）；Phase 2 待上游 SDK 发行** |
| 日期 | 2026-12-09 |
| 来源 | 用户需求：按「MCP 协议合规性评审（BRD-015 复核）」的中期方案构建 BRD 并实施——跟进官方协议 2026-07-28 版的前向兼容 |
| 目标用户 | 现代 MCP 客户端（逐请求声明协议版本、调 `server/discover` 的 client）；经 mcp-stdio 接入 Claude Desktop / Cursor 的运营者；MiniPiBot 运营者（超时调优） |
| 需求一句话 | 在官方 SDK 尚未发行 2026-07-28 支持的窗口期，宿主层先落三件事：① `/mcp` 识别逐请求 `_meta` 版本声明并按新协议语义应答（不支持版本 → -32022、`server/discover` → 能力清单、现代请求响应补 `resultType`/`ttlMs`/`cacheScope` 缓存提示）；② stdio 转发薄壳不再硬编码协议版本，改协商跟踪；③ Gateway 独立请求超时（与聊天轮超时解耦）+ zod 显式声明 + SDK 升级就绪探针脚本 |
| 架构边界 | **Phase 1 全部在宿主层**（`src/gateway/protocols/mcp.ts` + `mcp-stdio.ts` + config），SDK 1.32.2 原样使用——既有 legacy（initialize 握手）行为**逐字节不变**（既有 7 用例零改动全绿是验收线）；现代语义只在「请求显式声明 2026-07-28」时激活（双时代并存，规范许可）；Phase 2（SDK 升级）gated on 上游发行，由探针脚本监测 |
| 关联 | [src/gateway/protocols/mcp.ts](../../src/gateway/protocols/mcp.ts)、[src/gateway/mcp-stdio.ts](../../src/gateway/mcp-stdio.ts)、[scripts/check-mcp-sdk.mjs](../../scripts/check-mcp-sdk.mjs)、AGENTS.md「Gateway 对外服务网关」、BRD-015（Gateway）、docs/brd/015-gateway-module.md |

## 1. 背景与需求澄清

### 1.1 官方协议演进事实（2026-07-28 版，已从官方规范页逐字核对）

MCP 规范 2026-07-28 版对协议生命周期做了结构性调整：

1. **告别协商握手（现代时代）**：`initialize` 握手不再是版本协商机制——**每个请求自行声明协议版本**，位置在 `params._meta["io.modelcontextprotocol/protocolVersion"]`（HTTP 上同时以 `MCP-Protocol-Version` 头携带）。服务端对每个请求独立接受或拒绝，不再有会话级「协商结果」。
2. **`server/discover`**：取代 initialize 成为服务端能力发现入口，返回 `{ supportedVersions, capabilities, _meta["io.modelcontextprotocol/serverInfo"], instructions? }`。**服务端 MUST 实现**；stdio 上它是向后兼容探测（无握手时代的 initialize 替身）。
3. **不支持版本错误码 -32022**（规范原文形态）：`{"jsonrpc":"2.0","id":1,"error":{"code":-32022,"message":"Unsupported protocol version","data":{"supported":["2026-07-28","2025-11-25"],"requested":"1900-01-01"}}}`——客户端 SHOULD 从 `supported` 列表选一个重试。
4. **缓存提示（Cacheable 模型）**：对 `server/discover`、`tools/list`、`prompts/list`、`resources/list`、`resources/templates/list`、`resources/read` 的 `resultType: "complete"` 结果，服务端 **MUST** 附缓存提示：`ttlMs`（整数毫秒，语义同 HTTP max-age；缺省=客户端按 0 处理；服务端 MUST 给 ≥0）与 `cacheScope`（`"public"`=跨认证上下文可共享 / `"private"`=按认证上下文隔离）。字段在**结果顶层**（规范示例 `{ tools: [...], ttlMs: 300000 }`）。**`tools/call` 不在 MUST 清单**（只要求 `resultType`）。同一分页列表的所有页 MUST 同 cacheScope。
5. **双时代并存**：携带现代逐请求 `_meta` 的请求按 2026-07-28 无状态语义服务；`initialize` 请求选择 legacy 语义；服务端 MAY 在同一端点并发服务两个时代。legacy 客户端打到 modern-only 服务端按校验失败处理（400）；modern-only 服务端对 `initialize` 的任何错误 SHOULD 指名支持的版本。

### 1.2 现状盘点（SDK 1.32.2 窗口期）

- npm 上 `@modelcontextprotocol/sdk` 最新仍为 **1.32.2**（84 个版本、dist-tags 仅 `latest`），**尚无支持 2026-07-28 协议的发行版**；`LATEST_PROTOCOL_VERSION = '2025-11-25'`、`SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']`（dist/cjs/types.js 实测）。
- 现实现（BRD-015）：无状态 JSON 模式，每请求新建 McpServer + transport；仅认 initialize 握手流；`tools/list`/`prompts/list`/`tools/call` 响应**无任何缓存提示字段**；`server/discover` 不存在（SDK handler 报 method not found）。
- mcp-stdio 薄壳硬编码 `PROTOCOL_VERSION = "2025-06-18"`，无论服务端协商结果为何都以此头转发——客户端与服务端协商到 2025-11-25 时头部声明错误（现状下 SDK 宽容不校验，但语义上是错的）。
- Gateway 请求超时复用 `config.turnTimeoutMs`（120s 默认）——prompt skill 一次 LLM 会话可能超 120s，BRD-015 时已有 30min 转发兜底的对偶缺口：**入站侧无独立调参**。

### 1.3 需求澄清

1. **Phase 1 能做什么？** 宿主层可以先行实现现代语义的**门禁与应答形状**：版本门禁（-32022）、discover 应答、缓存提示注入——这三件事不依赖 SDK 内部支持，纯宿主侧 JSON-RPC 形状问题。SDK 升级（Phase 2）后这些宿主层护栏与 SDK 原生实现共存（SDK 接管 handler 主体，宿主层保留门禁）。
2. **什么触发现代语义？** 严格按声明：请求 `params._meta["io.modelcontextprotocol/protocolVersion"]` 存在且等于 `2026-07-28` 才激活（supportedVersions 由 SDK 导出 + 现代版本合成）。`_meta` 缺失 = legacy 请求，行为逐字节不变。**不做日期解析**（唯一现代版本精确匹配）。
3. **TTL 与 cacheScope 取值？** TTL 30s（不是规范示例的 5min）——catalog 每次 resolve 都读盘（名单内 skill 更新免重启生效是 BRD-015 的承诺），5min TTL 会让客户端缓存 5min 内看不到 skill 变更，30s 保持新鲜度承诺与实现一致。cacheScope 取 `"private"`——保守正确（规范安全注：MUST 反映数据可见性；private 永不出错，暴露面演进时无需重估）。
4. **stdio 薄壳怎么跟？** 薄壳是 HTTP 客户端，按 JSON-RPC 语义跟踪：解析 initialize 响应的 `result.protocolVersion`，协商完成前不发 `mcp-protocol-version` 头，之后发协商值。客户端请求什么、服务端答什么就转发什么——薄壳不做版本裁决。
5. **Phase 2 何时做？** gated on 上游发行。`scripts/check-mcp-sdk.mjs` 探针脚本监测 unpkg 最新版的 `SUPPORTED_PROTOCOL_VERSIONS` 是否含 `2026-07-28`；包含即触发 Phase 2（SDK 升级 + 测试基线按新语义重写——评审已指出 `test/gateway/mcp.test.ts` 7 用例钉在 initialize 握手流上，新协议移除握手，届时需按新语义重写）。

## 2. 现状盘点

| 面 | 现状（BRD-015 已实现） | 2026-07-28 缺口 |
|---|---|---|
| 版本声明 | 仅 initialize `params.protocolVersion`（SDK 内部处理） | 逐请求 `params._meta["io.modelcontextprotocol/protocolVersion"]` + `MCP-Protocol-Version` 头无人识别 |
| 能力发现 | initialize → tools/list | `server/discover` MUST 实现（现报 method not found） |
| 版本拒绝 | 无（SDK 报 -32602/-32601 类） | -32022 + `data: { supported, requested }` 形状 |
| 缓存提示 | 无任何字段 | list 类结果 MUST `resultType`/`ttlMs`/`cacheScope`；call 结果 MUST `resultType` |
| stdio 转发 | 硬编码 `2025-06-18` 头 | 应转发协商后的版本 |
| 请求超时 | 复用 `turnTimeoutMs`（120s） | 入站无独立调参（prompt skill 长会话风险） |

## 3. 缺口分析

- **识别缝缺失**：SDK 1.32.2 的 transport/handler 不认识 `_meta` 版本声明——门禁只能在宿主 handle() 层前置（读 body 后、SDK handler 前判断）。
- **应答形状缺口**：discover 应答与缓存提示都要改 JSON-RPC 响应体——SDK 生成响应后、写回前需要一个序列化缝（transport.send 包装；不可行则 res 代理兜底）。
- **测试基线风险**：既有 7 用例全钉 legacy 流（initialize 握手），Phase 1 必须**只增不改**——legacy 用例零改动全绿 + 新增现代语义用例，两套并存正是双时代语义的测试表达。

## 4. 需求（R）

### R1 `/mcp` 现代语义门禁与应答（Phase 1 核心）

- **R1.1 版本门禁**：POST 体解析后、SDK 加载/构建前读 `params._meta["io.modelcontextprotocol/protocolVersion"]`；存在且不在 supportedVersions → HTTP 200 JSON-RPC error `-32022`，`data: { supported, requested }`（supportedVersions = `["2026-07-28", ...sdk.SUPPORTED_PROTOCOL_VERSIONS]`，SDK 导出注入——升级自动拓宽）；声明了不支持版本的 **notification** → 202 空回执（fail-closed 吞掉，绝不执行）；`_meta` 缺失 → legacy 直通，行为不变。
- **R1.2 `server/discover`**：在构建 McpServer 前宿主直答：`{ supportedVersions, capabilities: { tools: {}, ...(exposePrompts ? { prompts: {} } : {}) }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "minipibot", version } }, resultType: "complete", ttlMs, cacheScope }`；discover notification → 202。带现代 `_meta` 版本声明时才拦（legacy 请求打 discover 仍走 SDK 报 method not found——不引诱 legacy 客户端用新方法）。
- **R1.3 响应缓存提示注入**：声明版本精确等于 `2026-07-28` 的请求，成功响应注入 `resultType: "complete"`（全部方法）+ `ttlMs`/`cacheScope`（仅 `tools/list`/`prompts/list`）；error 响应与 legacy 请求原样透传。注入经**实例级 transport.send 包装**（SDK Protocol 每次发消息走 `this._transport.send`——单点序列化缝；实现时验证 dist，不可行则 res write/end 代理兜底），导出纯函数 `augmentResultFor2026(method, result)` 供单测。
- **R1.4 门禁轻量前置**：声明提取与 fast-path 判断（缺失 → legacy 直通、= 现代版本 → 现代路径）只用字符串常量；其余声明值经 SDK 导出支持列表判断（懒加载缓存后零边际）——JSON 解析仍在 SDK 加载前完成（坏 JSON 不触发 SDK）。

### R2 mcp-stdio 协商版本跟踪

- 导出纯函数 `negotiatedVersionFrom(text)`：解析 stdout 行，`result.protocolVersion` 为非空字符串则返回之，否则 null。
- 桥接状态跟踪协商版本：协商前（首个 initialize 请求）**不发** `mcp-protocol-version` 头；解析到 initialize 响应后记录协商值，后续请求携带协商值。纯转发语义不变（响应体原样写回 stdout）。

### R3 打包卫生与升级就绪探针

- **R3.1 zod 显式声明**：`mcp.ts` 直接 import zod（懒加载），但 package.json 未声明——补 `"zod": "^3.25 || ^4.0"`（SDK 1.32.2 peer 范围实测兼容，4.6.7 hoisted 在范围内）。
- **R3.2 `scripts/check-mcp-sdk.mjs`**：零依赖探针——取 unpkg 最新 `dist/cjs/types.js`，正则提取 `SUPPORTED_PROTOCOL_VERSIONS` 与 `LATEST_PROTOCOL_VERSION`；含 `2026-07-28` → exit 0（Phase 2 触发）；不含 → exit 1（继续等待）；网络失败 → exit 2。`AbortSignal.timeout(15000)`。npm script `check:mcp-sdk`。

### R4 Gateway 独立请求超时

- config 新键 `gatewayRequestTimeoutMs`（env `MINIPIBOT_GATEWAY_REQUEST_TIMEOUT_MS` > config.json `gateway.requestTimeoutMs` > 默认 **600000**）——入站 HTTP 请求处理预算与聊天轮超时（120s）解耦，覆盖 prompt skill 长 LLM 会话；serve 接线改传 `config.gatewayRequestTimeoutMs`。schema `requestTimeoutMs: POSITIVE_INT` fail-closed。

## 5. 设计定案

- **D1 门禁先行**：handle() 顺序 = body 解析 → loadSdk（懒加载缓存，supportedVersions 需 SDK 导出）→ 版本门禁 → discover 拦截 → McpServer 构建 → transport.handleRequest。门禁与 discover 都在 McpServer 构建/注册之前（不执行任何 skill）。
- **D2 双时代并存**：supportedVersions 合成 `[现代版本, ...SDK 导出]`；声明版本精确匹配 `2026-07-28` 才激活现代语义（无日期解析）；`initialize` 请求不拦不注入（legacy 语义由 SDK 全权处理）。规范依据：双时代服务端 MAY 并发服务两时代。
- **D3 注入缝**：实例级 `transport.send` 包装（每次 `Protocol.send` 最终走 `_transport.send`，包装层 transform 持 `result` 键的 outgoing 消息）；实现时以 dist 验证为准，不可行则退 res write/end 代理。不 monkey-patch 类、不依赖 SDK handler 返回值透传。**实现验证**：dist 实测 Protocol 层唯一出站口即 `_transport.send`，enableJsonResponse 的 JSON 序列化在其下游（`stream.resolveJson(new Response(JSON.stringify(...)))`）——包装可行，已按此实现。
- **D4 TTL=30s / cacheScope="private"**：catalog 每 resolve 读盘 → 30s 保新鲜度承诺；private 保守正确、暴露面演进免重估（规范安全注：MUST 反映可见性——private 永不违反）。
- **D5 stdio 不裁决**：薄壳只跟踪转发（客户端版本 → 服务端协商结果 → 后续请求头），不做版本兼容判断——客户端与服务端的时代适配是它们各自的事。
- **D6 fail-closed 边界**：不支持版本的 notification 202 吞掉不执行；discover 只对声明现代版本的请求直答；`_meta` 非法形态（非对象/值非字符串）按缺失处理走 legacy。
- **D7 版本头改写（实现期发现）**：SDK 1.32.2 的 transport 对不在自身 `SUPPORTED_PROTOCOL_VERSIONS` 的 `MCP-Protocol-Version` 头**直接 400**（`webStandardStreamableHttp.js` validateProtocolVersion）——现代客户端（头声明 2026-07-28）会被 SDK 打死。宿主对现代请求统一把头改写为 SDK 支持的最新版（`LATEST_PROTOCOL_VERSION`）；**`req.headers` 与 `req.rawHeaders` 都要写**——@hono/node-server 的 Web Request 转换读 `rawHeaders` 快照（`incoming.rawHeaders.slice()`），只改 `req.headers` 无效（测试驱出）。响应不回显版本头，改写对客户端不可见。

## 6. 测试计划

1. `test/gateway/mcp.test.ts` 新增：discover 形状（supportedVersions/capabilities/serverInfo/ttlMs/cacheScope + 202 notification）；-32022 矩阵（supported/requested 字段、notification → 202）；注入矩阵（现代 tools/call 有 resultType 无 ttlMs、现代 tools/list 三字段齐、legacy 全部无注入）；既有 7 用例零改动。
2. `test/gateway/mcp-stdio.test.ts` 新增：`negotiatedVersionFrom` 单测矩阵；e2e 原生 http 服务捕获 `mcp-protocol-version` 头——首个请求无头、协商后有头且值等于服务端响应的 protocolVersion。
3. `augmentResultFor2026` 纯函数单测（error 透传、list 注入、call 只注 resultType、未知 method 不注入）。
4. config 分层/schema：`gateway.requestTimeoutMs` POSITIVE_INT 拒非法；env 覆盖生效。
5. `npm run build` + 全量 `npm test`（既有用例全绿为 legacy 不变量验收线）。

## 7. 验证状态

- **Phase 1（2026-12-09，macOS 全绿）**：`npm run build` 干净；全量 `npm test` 1231 例 0 fail（7 既有 skip）——既有 gateway 用例零改动全绿（legacy 行为不变量）；新增 mcp 现代语义 4 例（discover 形状/-32022 矩阵/注入矩阵/纯函数）+ stdio 协商跟踪 2 例（纯函数矩阵/e2e raw http 服务头捕获）+ config 分层扩展（env > config.json > 默认 600000 + schema fail-closed）。`npm run check:mcp-sdk` 实跑验证（exit 1 = 未支持，提取含 `exports.LATEST_PROTOCOL_VERSION` 引用解析加固）。**测试驱出的实现修正**：SDK 对现代版本头 400 → 宿主头改写需同时写 `req.headers` 与 `rawHeaders`（@hono/node-server 读 rawHeaders 快照——只改前者被 R1.3 注入测试当场抓出）。
- **Phase 2（待上游）**：`npm run check:mcp-sdk` exit 0 即触发——升级 SDK → 补齐 `server/discover` 原生、分页语义、`extensions` 声明 → `test/gateway/mcp.test.ts` 按新协议语义重写（initialize 握手流用例迁移为 discover 流）。
- **未在树莓派实测**：MCP SDK 懒加载后增量 RSS 待上机三点实测一并记录（沿 BRD-015 待办）。

## 8. 实现记录（Phase 1）

- `src/gateway/protocols/mcp.ts`：`MODERN_PROTOCOL_VERSION`/`LIST_TTL_MS`/`MCP_VERSION_META_KEY`/`MCP_SERVER_INFO_META_KEY` 常量；`declaredProtocolVersionOf`/`methodOf`/`isNotificationBody`/`supportedVersionsOf` 辅助；`augmentResultFor2026` 导出；lazy load 增 `SUPPORTED_PROTOCOL_VERSIONS`/`LATEST_PROTOCOL_VERSION` 注入；handle() 门禁（-32022 + 202 吞通知）→ discover 拦截 → 头改写（headers + rawHeaders 双写，D7）→ McpServer 构建 → transport.send 实例包装注入（单请求 requestShape 捕获 method/id）。
- `src/gateway/mcp-stdio.ts`：`negotiatedVersionFrom` 导出；`PROTOCOL_VERSION` 硬编码删除；`forward()` 增 negotiated 参数（协商前不发版本头）；`runMcpStdioBridge` write() 内协商状态跟踪。
- `src/config/config.ts`：`gatewayRequestTimeoutMs` 分层键（env `MINIPIBOT_GATEWAY_REQUEST_TIMEOUT_MS` > config.json `gateway.requestTimeoutMs` > 600000）；`src/config/runtime-config.ts`：`gateway.requestTimeoutMs: POSITIVE_INT`；`src/ops/serve-background.ts`：`requestTimeoutMs: config.gatewayRequestTimeoutMs`（原 `config.turnTimeoutMs`）；`test/helpers.ts` fakeConfig 补键。
- `package.json`：zod 依赖（`^3.25 || ^4.0`）+ `check:mcp-sdk`；`scripts/check-mcp-sdk.mjs` 探针（unpkg 最新 dist、`exports.LATEST_PROTOCOL_VERSION` 引用解析加固、三态退出码）。
- `test/gateway/mcp.test.ts`：+4 例；`test/gateway/mcp-stdio.test.ts`：+2 例；`test/gateway/a2a.test.ts`：配置兼容用例扩展。
- AGENTS.md：Gateway 段新增 BRD-021 bullet + R6 config 键列表 + env 表行。
