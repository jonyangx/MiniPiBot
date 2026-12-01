# BRD-004 编码沙箱外部目录授权：bwrap 三层挂载模型（Hermes 式）

| | |
|---|---|
| 状态 | 已实现（R1–R6 全部落地；D1 share-net 默认开、D2 fail-open 降级 + /status 明示、D3 sandbox.json 配置载体；审批架构反思同步落地：reviewer 判决缓存 + 审计日志，见 AGENTS.md「编码 bash 门禁」段） |
| 日期 | 2026-12-01 |
| 范围 | `tools/coding-exec.ts`（执行后端单点）、`tools/pi-coding.ts`、`tools/external-coding.ts`、`src/chat/approval.ts`（授权卡复用）、`src/config/config.ts`、`src/infra/workspaces.ts`、`src/ops/serve.ts`（/status 后端形态） |
| 需求一句话 | 编码执行（pi_code_agent 的 bash 与外部引擎）重新收进 bwrap 挂载沙箱，外部目录按「基础只读层 → 只读授权 → 读写授权 → 敏感遮蔽」四层显式授权，动态授权走既有审批卡三级作用域——门禁链保持第一道不变，沙箱补上「审批放行之后」的文件系统视图围栏 |

## 1. 需求背景与去沙箱决策的反思

2026-12 用户拍板去沙箱（`b5df7e4`）：pi SDK 无沙箱、自研 bwrap 薄层维护成本高、且与 claude_code 工具「不经沙箱」形成信任双轨——于是统一为门禁链直跑宿主。这个决策在**命令准入**维度是正确的，本 BRD 不回滚它：敏感/硬拒 → auto-reviewer → 审批卡链条原样保留，且仍是编码执行的第一道门。

但复盘暴露出门禁链的盲区——它是**文本级**审查，防线止于命令文本：

- **审批防意外不防盲批**（OpenClaw 原话，AGENTS.md 已引）：`/approve always` 放行过的命令模式，其后每次执行都是全宿主文件系统视图；一次盲批 = 永久全盘可达；
- **敏感目标是子串扫描不是隔离**：`secrets.yaml`、`credentials.json` 等不在默认 pattern 集里的凭据文件，命令文本不提及即可直接读——扫描靠「命令里写了路径」这个前提，`cat ~/$(echo …)` 类构造与误漏都在这个缝里；
- **工作区外的目录不可达**：参考外部仓库、协同修改外部配置目录，唯一手段是配成 workspace（全 RW、进 workspaces.json）——为了一次只读参考付出全读写，粒度过粗。

用户提供的 Hermes agent 沙箱模式（bwrap 外部目录授权，三层目录权限模型 + 动态提权）恰好补这一层：**Mount Namespace 重构进程可见的文件系统视图**，命令放行之后能摸到什么由挂载表决定，不由命令文本决定。本 BRD 把该方案映射到 MiniPiBot 的既有机制上（审批卡三级作用域、sensitive union 语义、config-files JSON 惯例），并按本仓库信任模型修正其边界。

## 2. 现状复盘（已实现，勿重复建设）

| 能力 | 现状 | 代码位置 |
|---|---|---|
| 编码执行单点 | BRD-003 R2 方案 A 已落：`pi_code_agent(task)` 委派 → inMemory 子会话 → workspace bash 经 `runCodingCommand` | `src/chat/coding-agent.ts`、`tools/coding-exec.ts:40` |
| 门禁链（第一道，不变） | 敏感/硬拒文本扫描（`classifyScript`）→ auto-reviewer（allow/deny/ask）→ 审批卡（本次/会话/永久）；无审批通道 fail-closed 拒 | `tools/coding-exec.ts:40-79` |
| 进程管理内核 | detached 进程组、超时 SIGKILL 必杀、128KB 截断、onData 流式——去沙箱时从旧沙箱层平移保留 | `tools/coding-exec.ts:117-165` |
| 外部引擎 | `/code --engine claude\|agy` 直跑宿主：独立 HOME 凭据种子、cwd=工作区、超时 SIGKILL | `tools/coding-exec.ts:91-105` |
| 旧 bwrap 层（git 考古） | `linuxInvocation` 曾实现：`--unshare-user/pid/ipc/uts --cap-drop ALL`（bash 另 `--unshare-net`）、系统目录 ro-bind、workspace bind、`/obsidian` RO + `/scratch` RW 固定挂载（用户确认形态）、外部引擎 `/engine-home` + `/engine` | `b5df7e4^:tools/coding-sandbox.ts`（已删，可考古恢复） |
| macOS 沙箱 | sandbox-exec 已被 Apple 弃用，Darwin 24+ 实测对文件创建返回 EPERM——**macOS 沙箱不可行是实测结论，不是猜测** | 同上，`hasCodingSandbox` 注释 |
| 工作区 | `/work` 选择或 scratch 默认（`<stateDir>/tmp/coding/<chatKey>`）；workspaces.json 项目目录禁覆盖 home/state、禁互相嵌套、锁串行 | `src/infra/workspaces.ts` |
| 文件工具边界 | pi 原生 read/write/edit/ls/find/grep 工作区内自由，路径钉死（拒符号链接/硬链接/越界）——**进程内执行，不经 bwrap** | `tools/pi-coding.ts` |

## 3. 缺口分析

**G1：审批放行后无文件系统围栏（本 BRD 主诉）。** 门禁链通过 → `bash -c` 直跑宿主，进程视图 = 全盘。盲批、reviewer 误判 allow、未来 pattern 漏配的凭据路径，全部直达。防御需要从「命令文本审查」下沉到「执行视图收敛」：即使命令被放行，它在沙箱里也看不到未授权的宿主路径。

**G2：外部目录协作不可达或粒度过粗。** 参考只读仓库、修改外部配置目录，现只能配成 workspace（全 RW）。需要 RO/RW 分级 + 统一虚拟前缀（`/ext/<alias>`）——不向模型暴露宿主真实目录结构，也避免提示注入从路径猜宿主布局。

**G3：敏感遮蔽只存在于文本层。** `classifyScript` 扫描命令文本，对「不提及路径的读取」（通配、变量拼接）与「非默认 pattern 的凭据文件名」都无能为力。文件系统层的遮蔽（`--ro-bind /dev/null`、`--tmpfs`）让敏感文件在沙箱内**不存在或不可读**，与文本扫描互补。

**G4：无声明式授权与动态授权模型。** 授权现在散落在每次命令审批里，没有目录级、可持久化、可审计的授权面。Hermes 式方案的两套机制（静态 policy + 动态 Human-in-the-Loop）分别对应本仓库的 config-files 惯例与 approvalGate 三级作用域——接缝都是现成的。

## 4. 需求澄清

### 4.1 信任模型（先钉死）

- **门禁链在前，沙箱在后，两道独立**：命令先过敏感/硬拒 → reviewer → 审批（准入判断，不变）；通过后才进 bwrap 执行（视图判断，新增）。沙箱**不是**审批的替代，也**不能**成为放行敏感命令的理由——敏感/硬拒命中在文本层直接拒，不进沙箱；
- **敏感遮蔽 union 语义、不可经授权豁免**：mask 集合与 `MINIPIBOT_SENSITIVE_PATTERNS` 同源（单点），env 追加只增不减；任何 RO/RW 授权目录内的敏感路径自动遮蔽——授权扩大视图，遮蔽在授权之后追加挂载（bwrap 后挂载覆盖先挂载，顺序即语义）；
- **硬拒清单照旧**：任何配置不可越过，沙箱不改变它；
- **作用域一致**：沙箱只包 `runCodingCommand` 执行后端与外部引擎两条路径——BRD-003 之后这两条是编码执行的唯二入口，双轨不重新裂开；`claude_code` 工具仍不经沙箱（既有已知边界，workdir 约束，`MINIPIBOT_CLAUDE_ALLOWED_TOOLS` 收紧手段不变）；
- **文件工具不进沙箱**：pi 原生 read/write/edit 进程内执行、工作区钉死，已有自己的路径边界；沙箱管的是 bash/引擎**子进程**的视图。外部目录**永不**通过文件工具可达（只能经 bash + 授权），授权面天然只有一条。

### 4.2 目标

Pi（Linux）上编码执行收进 bwrap：默认只见基础只读系统层 + 工作区 + 显式授权的外部目录；敏感文件在授权目录内被遮蔽；未授权路径 ENOENT，按需经授权卡动态扩权。macOS 开发机按既有实测结论降级（见 D2）。

### 4.3 非目标

- 不做 macOS 沙箱（sandbox-exec 已死；Lima/OrbStack 虚拟机方案另行评估，Pi 是部署目标，开发机降级即可）；
- 不做持久沙箱会话/守护进程——bwrap 毫秒级启动，保持**每次命令独立拉起**（旧架构即如此，与 mount namespace 无法热插挂载的约束天然匹配：动态授权改的是宿主侧挂载参数列表，下一次 spawn 自动生效）；
- 不给普通用户/群聊引入任何变化（编码执行面本就只在 privileged 会话）；
- 不动 `/update`、定时任务、终端 chat 的宿主直跑路径（运营者本机信任域，非聊天输入面）。

## 5. 需求条目

### R1 声明式静态授权（P0）

**需求**：`<stateDir>/sandbox.json`（config-files JSON 惯例，600 权限）声明三层挂载，启动加载、可 `/sandbox reload`（或重启生效，对齐 models.json 先例）：

```json
{
  "ro":   [{ "host": "/data/projects/shared-lib", "sandbox": "/ext/shared-lib" }],
  "rw":   [{ "host": "/data/configs/staging", "sandbox": "/ext/staging-cfg" }],
  "mask": ["secrets.yaml"]
}
```

加载时逐条校验（fail-closed，非法条目拒启并指明条目）：`host` 经 `realpath` 解析（防符号链接逃逸——**解析后**再校验，不是解析前）；命中黑名单即拒：`/etc/shadow`、`~/.ssh`、`/var/run/docker.sock`、`<stateDir>` 自身（含 sessions/memories/.env）、`MINIPIBOT_REPO_DIR`；host 不得与 workspace、其他挂载互相嵌套（对齐 workspaces.json 既有规则）；`sandbox` 路径必须绝对、不含 `..`。`mask` 是每授权目录内的文件名 glob 追加项，与默认敏感集 union。

**验收**：单测——realpath 逃逸拒（软链指向 ~/.ssh）、嵌套拒、stateDir 拒、合法配置生成正确挂载参数；`\.\./` 注入拒。

### R2 bwrap 挂载构造与遮蔽顺序（P0）

**需求**：从 `b5df7e4^` 考古恢复 `linuxInvocation` 并按四层重排（顺序即语义，后挂载覆盖先挂载）：

1. **基础只读层**：`/usr /bin /lib /lib64 /etc/ssl/certs /etc/resolv.conf …`（旧清单复用）+ `--proc --dev --tmpfs /tmp`；**绝不挂 `/home`**；
2. **workspace**：`--bind <root> /workspace --chdir /workspace`；
3. **外部授权**：R1 静态 + R3 动态，RO `--ro-bind` / RW `--bind`，统一 `/ext/<alias>` 前缀；
4. **敏感遮蔽**（必须最后）：文件命中 → `--ro-bind /dev/null <路径>`；目录命中（如 `.git/hooks`）→ `--tmpfs`。

挂载点内枚举遮蔽目标按敏感 pattern 匹配（**存在才遮**：`--ro-bind /dev/null` 要求宿主文件已存在——不存在的文件没有可泄内容，不存在即无需遮蔽，这是对 Hermes 方案「需工具层配合拦写」的简化：本仓库文件工具出不了工作区，外部目录没有进程内写路径）。RW 授权目录含 `.git/` 时默认 `--tmpfs .git/hooks`（防植入宿主后续执行的钩子）；**workspace 自身的 `.git/hooks` 不遮**（项目自有 pre-commit 是合法工作流，风险记入已知边界）。

**验收**：Pi 上冒烟——沙箱内读 `/etc/shadow`、宿主 `~/.ssh`、未授权路径均 ENOENT/EACCES；授权 RO 目录写返回 EROFS；遮蔽文件读为空；`/etc/resolv.conf` 可读（net 开时 DNS 正常）。

### R3 动态按需授权：授权卡三级作用域（P1）

**需求**：`request_workspace_mount(path, mode)` 自定义工具（注入范围 = 编码工具集同款：workspace 会话）——不靠 ENOENT 探测（模型无法区分「不存在」与「未授权」，失败探测不可靠），由模型显式请求。宿主校验同 R1（realpath/黑名单/嵌套），通过后复用 approvalGate 出**授权卡**：目标路径 + 请求权限（RO/RW）+ why（模型给的理由）+ 三级作用域（`/approve` 本次、`/approve session` 当前 chatKey 会话、`/approve always` 永久）；`/deny` 拒绝并带原因回给模型。永久授权持久化 `<stateDir>/sandbox-grants.json`（对齐 approvals.json 惯例），进程启动加载；会话作用域随会话淘汰。**敏感遮蔽不因授权失效**（4.1 union 语义）；黑名单路径直接拒、不出卡（不可经审批放行，同命令门禁先例）。

**验收**：e2e——沙箱内 bash 读未授权路径 ENOENT → 模型调 `request_workspace_mount` → 授权卡含路径/权限/why → `/approve` 后同目录可达；`/approve always` 写入 grants.json 重启仍在；黑名单路径请求直接拒且无卡。

### R4 网络与缓存策略（P1，决策点 D1/D3）

**需求**：旧沙箱 bash `--unshare-net`（下载走宿主通道）对纯沙箱内编码是致残的（npm ci/go mod 不可用）。D1 定夺：**推荐 `--share-net` 默认开**（`MINIPIBOT_SANDBOX_NET=0` 关）——BRD-003 后编码主路径在沙箱内，断网编码在 Pi 实用场景不成立；门禁链仍拦命令，网络外泄面与直跑宿主等价不放大。包管理缓存：宿主 `~/.npm`、`~/.cache/pip` 以独立 `--bind`（RW，沙箱内路径固定 `/ext/cache/npm` 等）挂入，屏蔽 `$HOME` 后保住安装速度；Pi SD 寿命考量下不额外 ro-bind 复用（缓存本就高频写）。

**验收**：沙箱内 `npm ci` 成功且缓存落宿主缓存目录；`MINIPIBOT_SANDBOX_NET=0` 时网络命令失败、DNS 解析不启用。

### R5 外部引擎同轨（P1）

**需求**：`runExternalEngine` 同样包 bwrap（恢复旧 `/engine-home` + `/engine` 形态）——这把「引擎内部 Bash 不经门禁」的已知边界从**全宿主**收窄到**沙箱视图**：引擎的内部 Bash 看到的仍是基础层 + workspace + 授权目录，盲批面同步收敛。引擎凭据种子 HOME 绑定为沙箱内 `/engine-home`（RW），引擎静态授权与 bash 共用同一挂载表（同一 workspace 的授权一致性）。

**验收**：`/code --engine claude` 在沙箱内完成（引擎可访问 workspace 与已授权目录、不可访问未授权宿主路径）；凭据仍从种子 HOME 读到。

### R6 平台降级与可观测（P2，决策点 D2）

**需求**：`MINIPIBOT_SANDBOX=auto|on|off`（默认 auto：Linux + bwrap 可用 → 开；否则降级）。bwrap 可用性探测一次、失败记 error 日志。降级（macOS/无 bwrap）= 现状门禁链直跑，**/status 增加执行后端行**（`sandbox: bwrap (grants: n) / gate-only (degraded)`），降级原因可见——不静默。Pi 部署前置：`apt install bubblewrap`，非特权 userns 可用性写入 `docs/INSTALL.md` 与 doctor 体检项。

**验收**：doctor 报告 bwrap 可用性与 userns 状态；macOS 上 /status 显示 degraded 且原因（sandbox-exec 弃用实测）；off 时行为与现状逐字节一致。

## 6. 决策点（评审定夺）

| | 问题 | 选项与推荐 |
|---|---|---|
| D1 | 沙箱网络策略 | **推荐 share-net 默认开**（编码需要包安装；门禁链照旧）vs unshare-net 纯隔离（下载全走宿主通道，编码实用性大损） |
| D2 | macOS 降级语义 | **推荐 fail-open 门禁直跑**（开发机用户在场，与上一版一致，/status 明示）vs fail-closed 拒执行（开发机编码不可用，不符合「macOS 是开发形态」定位） |
| D3 | 配置载体 | **推荐 sandbox.json**（挂载是结构化 host:sandbox 列表，env 串接难表达；对齐 channels.json 惯例，env 只留 `MINIPIBOT_SANDBOX*` 开关类）vs 全 env |

## 7. 已知边界与不做的事

- **bwrap 依赖内核 userns**：Pi OS Bookworm 非特权 userns 默认可用，老系统需 `kernel.unprivileged_userns_clone=1`；systemd `MemoryMax=450M` 下 bwrap 进程开销可忽略（毫秒级启动、随命令退出 `--die-with-parent`）——部署前置进 INSTALL/doctor；
- **workspace `.git/hooks` 不遮**（R4 折衷）：项目自有钩子是合法工作流；模型可在 workspace 内写钩子并在沙箱内触发——沙箱内触发无额外危害，宿主侧触发需要用户自己 `git commit`（用户在场动作）；RW 授权的外部目录钩子默认遮蔽；
- **遮蔽枚举是浅层 glob 匹配**：挂载构造时对授权目录做存在性枚举（敏感 pattern 命中即遮），不做深递归——深层新文件在沙箱内可被创建（无宿主秘密可泄），已存在的深层敏感文件理论上可漏（记入边界，`mask` 显式条目可精确补）；
- **门禁链的文本盲区不因沙箱消失**：变量拼接、构造读取在沙箱内仍可能摸到**已授权**目录内的非遮蔽文件——这是授权语义本身，不是缺陷；
- **claude_code 工具仍不经沙箱**（workdir 约束，既有边界）；本 BRD 收窄的是 coding-exec 与外部引擎两条主路径；
- **优先级依据**：R1+R2 是最小闭环（静态授权 + 遮蔽，纯 Linux 执行后端改造）；R3 是 Hermes 式体验核心（动态授权复用审批卡，边际成本低）；R4/R5 补实用性与同轨；R6 是可运维性。全部建立在 BRD-003 R2 已落地的执行单点（`coding-exec.ts`）之上，无新的执行入口。
