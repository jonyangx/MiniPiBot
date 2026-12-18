# BRD-002 `minipibot pi install` 本地扩包

| | |
|---|---|
| 状态 | 已实现（2026-12-01，R1–R6 全量落地） |
| 日期 | 2026-12-01 |
| 范围 | 私有 Pi 运行时与扩展安装链路（`src/ops/pi-runtime.ts`、`src/infra/sdk.ts`、`src/agent/session.ts` 扩展发现、`src/ops/ops.ts` /update 联动） |
| 需求一句话 | `minipibot pi install` 支持从**本地**安装扩展包（npm tarball / 源码目录），不依赖 npm registry 可达 |

## 1. 背景与动机

私有 Pi 运行时设计为 `<stateDir>/runtime/` 下的自包含安装：`minipibot pi install` 按仓库清单 `deploy/pi-runtime.json`（SDK + pi-memory 钉版本）安装基线，可追加 `npm:<包>@<版本>` 安装 npm 扩展。但扩展来源**只有 npm registry 一条路**。树莓派长期运行场景下，运营者真实需要的是本地来源：

1. **未发布 npm 的自研扩展**——公司内部扩展、实验性扩展，没有发布渠道或不愿公开；
2. **离线/弱网安装**——Pi 在家庭内网，npm registry 直连慢或不可达；在开发机下载好包拷到 Pi 安装；
3. **供应链控制**——扩展是进程内任意代码（见 §4 信任模型），运营者希望只装「本地审计过这一份」的包，而不是 update 时从 registry 重新拉一个盲盒。

## 2. 现状复盘（已实现，勿重复建设）

| 能力 | 现状 | 代码位置 |
|---|---|---|
| 基线安装 | 按 `deploy/pi-runtime.json` 钉版本安装 SDK + pi-memory；清单缺一即拒 | `src/ops/pi-runtime.ts:121-122` |
| npm 扩展追加 | `pi install 'npm:<包>@<版本>'`，无版本默认 latest；SDK/memory 由清单管理、用户指定即拒 | `src/ops/pi-runtime.ts:32-43` |
| 安装原子性 | releases/ 下 mkdtemp stage → npm install（600s 超时 SIGKILL、cache 隔离）→ verifyRuntime 冒烟（子进程 import 校验 SDK/memory 导出）→ symlink pointer rename 到 current；失败整 stage 删除 | `src/ops/pi-runtime.ts:113-158` |
| 并发互斥 | `.pi-runtime.lock` wx 互斥；/update 与 CLI 安装共用（进程内语义，服务进程与终端进程互不可见——已知边界） | `src/ops/pi-runtime.ts:45-61` |
| 幂等 | 依赖无变化跳过重装；package-lock 相同且旧 release 可验证时直接复用 | `src/ops/pi-runtime.ts:124-127,142-146` |
| 活跃保护/旧版清理 | 每进程 lease 文件（`.minipibot-users/<pid>.<uuid>`）；服务加载 SDK 后 prune 无 lease 的旧 release；current 必须指向 releases/ 下、包目录 realpath 必须在 node_modules 内（防逃逸） | `src/infra/sdk.ts:15-75` |
| 运行中会话不受影响 | 构建通过才换 current 指针，运行中会话继续用旧 release（lease 保护不被清） | `src/infra/sdk.ts:85-110` |
| 本地文件扩展（unmanaged） | `<stateDir>/extensions/` 下运营者手动放置：.ts/.js 单文件或含根级 index.ts/index.js 的子目录，与会话启动时经 `additionalExtensionPaths` 显式加载（自动发现全关） | `src/agent/session.ts:125-147,191-194` |
| npm 扩展加载（managed） | release 的 package.json dependencies 中非 SDK/memory 项，其包目录作为 `managedExtensionPaths()` 注入会话 | `src/infra/sdk.ts:136-143` |
| /update 联动 | 管理员 /update 时以仓库清单为基线、**合并保留**用户已装扩展，update 语义强制重装 | `src/ops/ops.ts:178-193`、`src/ops/pi-runtime.ts:123` |

## 3. 缺口分析

**G1：本地来源不支持（本 BRD 主诉）。** `pi install` 的包名正则（`src/ops/pi-runtime.ts:12-13`）只接受 npm 包名+版本，`./foo.tgz`、`/path/to/pkg`、`file:` 协议一律被拒。唯一的「本地」路径是手动放 `<stateDir>/extensions/`，但该通道只认**根级** index.ts/index.js——npm 包形态（入口在 `dist/index.js`、由 package.json `main` 声明）放进去**不会加载**，且其 npm dependencies 不会解析安装。

**G2：安装不验证扩展可用。** verifyRuntime 只冒烟 SDK 与 pi-memory（`src/ops/pi-runtime.ts:82-99`）；npm install 成功 ≠ 扩展可用（缺 peer dep、入口声明错、导出非扩展形态）。坏扩展进入 current 后，SDK loader 对坏路径的行为未文档化——最坏情况是所有会话创建失败（服务级故障），而此时服务进程已经退出旧 release 的运行。

**G3：无法移除单个扩展。** installRuntime 的 merge 语义（currentDeps ∪ baseline ∪ sources，`src/ops/pi-runtime.ts:123`）使已装扩展**永远保留**——没有 `pi remove`；想移除只能 `pi uninstall` 全清重来（连基线一起）。

**G4：uninstall 误伤运营者手放文件。** `pi uninstall` 连 `<stateDir>/extensions/` 一起删（`src/ops/pi-runtime.ts:161-164`）——unmanaged 本地扩展是运营者手工资产，静默删除无备份无提示。

**G5：npm cache 无界。** `<stateDir>/runtime/cache` 只增不减：日常 tmp 清理只作用于 `<stateDir>/tmp`，releases 旧版有 prune，cache 没人管——Pi SD 卡长期运行写满风险。

**G6：range 扩展的供应链漂移无提示。** `npm:foo@^1.2` 或无版本 latest 在每次 update 重新解析（INSTALL.md:135 已声明此语义）；扩展是进程内任意代码，作者发新版 = 下次 /update 静默换代码。安装报告不显示**实际解析到的精确版本**，运营者无从固化。

## 4. 需求澄清

### 4.1 信任模型（先钉死，防评审歧义）

pi 官方文档定义：**扩展运行在 Pi 进程内、与服务同操作系统权限，可检视提示词、工具调用、文件、凭据与会话历史**。因此：

- 扩展安装是**运营者本机信任操作**，信任级等同编辑 systemd unit——与 `minipibot setup`、hooks 配置同一档；
- **绝不提供聊天侧安装入口**：`/skill install`（`src/chat/skill-install.ts`）的对象是声明式 SKILL.md 文件、无执行面，所以能进聊天门禁；npm 扩展是进程内任意代码，两者信任级不同，不可类比放行。模型/聊天用户对扩包**不可达**；
- 本地来源（tarball/目录）与 registry 来源**同信任级**——都是运营者主动安装的任意代码，不因来源本地而降低门槛，也不因来源 registry 而提高；
- 运行期扩展与宿主工具门禁**无关**：扩展代码不经 bash 白名单/审批/熔断（它在进程内，不是工具调用）。

### 4.2 目标

`minipibot pi install` 成为扩展的**唯一管理入口**：本地来源可装、装前可验、装后可查、单个可移除、误操作可防护、磁盘有界。

### 4.3 非目标

- 不做私有 registry / npm mirror 搭建（npm `--cache` 隔离 + 本地 tarball 已覆盖离线场景）；
- 不做扩展依赖锁定文件（沿用 npm package-lock 现机制）;
- 不做聊天侧任何扩包触达（见 4.1）；
- 不做扩展热更新/热卸载（SDK 无运行时 reload；装完重启服务生效，与现状一致）。

## 5. 需求条目

### R1 本地 tarball / 目录安装（P0）

**需求**：`minipibot pi install <本地路径>` 支持两类本地来源，进 managed release 生命周期（与 npm 扩展同套 releases/verify/原子切换/lease/清理，/update 合并保留）：
- `*.tgz` npm tarball（`npm install <file.tgz>` 语义，依赖照常解析）；
- 含 package.json 的源码目录（`npm install <file:dir>` 语义）。

**约束**：路径必须是本机显式路径（拒绝 URL/协议前缀）；安装进 release 时以**固定别名**登记（tarball 取包名、目录取 package.json name），后续 /update 合并、`pi list`、R3 移除按该名管理；包名与已装 registry 包冲突时 fail-closed 拒绝（同名不同源，以显式移除为先）。

**验收**：本机目录形态 npm 包（入口 dist/index.js）安装后重启服务，会话可加载该扩展；tarball 同；`pi list` 显示来源标记（registry / local）；/update 后本地扩展保留且不重新解析版本。

### R2 安装时扩展冒烟验证（P0）

**需求**：stage 激活前，对**每个非 SDK/memory 依赖**（含 registry 与本地来源）做与 verifyRuntime 同法的子进程 import 冒烟（入口可加载、无立即抛错）；任一失败 → 整 stage 回滚、current 不动、错误信息指名坏包。

**验收**：注入一个入口抛错的扩展包安装，激活被阻止、旧 release 继续服务、报错含包名；全部健康包安装不受影响。

### R3 单扩展移除（P1）

**需求**：`minipibot pi remove <包名>`——从 dependencies 删除后走既有重装管线（互斥锁 + 原子切换）；SDK/memory 不可移除（同 parseSources 的保护）；`pi install` 帮助文本同步。

**验收**：移除后 `pi list` 不再显示、重启后会话不再加载；/update 不复活已移除项；移除不存在的包报错列出当前可移除项。

### R4 uninstall 保护 unmanaged 本地扩展（P1）

**需求**：`pi uninstall` 不再删除 `<stateDir>/extensions/`（只删 runtime）；输出提示该目录已保留。运营者显式清空仍可手动删目录。

**验收**：uninstall 后手放扩展文件仍在盘上；重装 runtime 后这些扩展直接恢复加载。

### R5 npm cache 有界（P2）

**需求**：安装成功激活后清理 npm cache（或设上限 LRU）；至少保证 cache 不随安装次数无界增长。

**验收**：连续 N 次安装后 `<stateDir>/runtime/cache` 体积有界（可断言 < 固定阈值或等于基线）。

### R6 安装报告显示解析版本（P2）

**需求**：install/update 报告对每个扩展显示**实际解析到的精确版本**（读 node_modules 内 package.json，与 installedVersions 同源）；range/latest 来源的条目标记「（范围，更新时可能漂移）」，提示可改用精确版本钉住。

**验收**：`pi install 'npm:foo@^1'` 报告显示 `foo@1.2.3（范围，更新时可能漂移）`；本地来源显示本地路径来源标记。

## 6. 已知边界与不做的事

- **release 磁盘占用**：每次安装整个 node_modules 树（release 隔离是原子切换的基础），prune 旧版已缓解；不追求硬链接/共享 node_modules（npm 布局复杂度不值）；
- **/update 与终端 `pi install` 并发**：锁是进程内的（已知边界，评审在案）——两者同时进行理论可双装；单 Pi 单运营者场景风险可接受，不本期解决；
- **R1 的目录安装不复制源码进 stateDir**：以 npm `file:` + `--install-links` 语义装进 release（npm 把目录打包**解出真实副本**进 stage 的 node_modules——不加该开关 npm 对 file: 目录依赖默认建符号链接，realpath 越出 node_modules 会触发 `runtimePackageDir` 防逃逸拒绝；实现时实测修正），`<stateDir>/extensions/` 保持「运营者手工单文件」定位不变——两条本地通道并存、语义不同（extensions/ = 无依赖解析的原始文件；pi install = 完整 npm 包生命周期）；
- 优先级依据：R1 是需求主诉；R2 防「装完挂全场」（Pi 上服务级故障恢复成本高）；R3/R4 是管理闭环；R5/R6 是 Pi 长期运行打磨。
- **与官方 pi 的模型差异（2026-12-01 实证 + 用户拍板）**：官方 `pi install ./pkg` 是**声明式**——只在 settings.json 写路径声明，代码留在源目录、会话启动直接从源路径加载（Node 类型剥离只禁 node_modules 之下，源目录不受限），天然支持裸 TS 包；本 BRD 的 managed 通道是**快照式**（复制进 release node_modules → 冒烟 → 原子切换），Node 无条件拒绝对 node_modules 下 `.ts` 做类型剥离（无 flag 可解）→ 裸 TS 包（如 pi-ease-harness，入口 `main` 直指 .ts、无 JS 构建）在快照通道装了也无法加载，R2 冒烟拦截是按设计工作。**决策：不立项声明式通道**——此类包走 `<stateDir>/extensions/` 手放通道（符号链接子目录，`statSync` 跟随链接、根级 index.ts 入场、realpath 留在源目录、真会话验证工具注册可见）；手放通道只加载扩展入口（工具/命令/钩子随代码生效），包级技能发现不在其装配内，需实际会话验证。

## 7. 术语

| 术语 | 含义 |
|---|---|
| managed 扩展 | 经 `pi install` 进入 release dependencies 的包，随 release 原子切换、/update 合并保留 |
| unmanaged 扩展 | 运营者手放 `<stateDir>/extensions/` 的单文件/目录，无依赖解析，无版本管理 |
| release | `<stateDir>/runtime/releases/release-XXXXXX/` 一次完整安装的 node_modules 树；current symlink 指向激活版 |
| stage | 激活前的临时安装目录，构建+验证通过才 rename 为 release 并切换 current |
| 冒烟验证 | 子进程 import 包入口并校验导出（verifyRuntime 同法） |
