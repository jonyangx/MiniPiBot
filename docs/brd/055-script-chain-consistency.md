# BRD-055 固化脚本执行链一致性收口

| 项 | 内容 |
|---|---|
| 编号 | 055 |
| 状态 | 已实现（2026-12-31） |
| 类型 | 加固（加强已有功能） |
| 依赖 | BRD-028（shell_task）、BRD-030（skill 版本）、BRD-042/2026-12-22（固化包装改道）、ease 技能 |
| 来源 | BRD-054 收尾对抗性评审（xhigh 六角度，2026-12-31）确认的 4 条真实缺陷，同属「固化脚本执行链」信任域，统一收口 |

## 1. 背景与根因

固化脚本执行链（模型提交脚本 → 门禁 → 免审批改道/审批执行 → 结构化结果 → 验收判定）由多次迭代拼装，各环节对「结果与文档形态」的口径出现漂移。本次评审确认 4 处：

- **RC1 验收输入破口**：`ShellScriptResult.output` 的类型契约写明「验收只匹配进程输出，排除宿主回执和运行编号」，但只有 `status==="ok"` 路径设置 `output`；失败/超时/中止路径把进程输出嵌进 `text`（带「脚本执行失败（退出码 N）：」等前缀回执）。`shell-task.ts` 脚本步验收用裸 `result.text`——前缀词（「完成」「超时」）可被 `output-contains` 检查误命中，「退出码 N」数字可被 `numeric-*` 检查的 label 行定位扫到。skill-evolution 两处用 `result.output ?? result.text` 回退，失败路径同样落进带前缀的 `text`。
- **RC2 展开无视 bash 转义**：`expandKnownVars` 作用于原始条款文本（含引号与反斜杠），`"\$VAR"`（bash 字面量，不展开）与 `"$VAR"`（展开）被同视展开——包装改道的候选发现/cd 识别会对 bash 下必然失败的脚本发出免审批 redirect（改道后绕过了原脚本必死的语义，fail-open 方向错误）。
- **RC3 反思修订静默携带旧脚本**：反思驱动的最小修订 prompt 明确「只输出修订后的完整 Markdown 正文」，`stage({...old, draft})` 原样携带旧 scripts——脚本型 skill 的修订永远改不了可执行文件。问题不在冻结本身（宪法：进化产物全部是提示层/数据层；自动回路不应获得可执行代码的写权限），而在**冻结不披露**：通知文案与 prompt 都不说，用户对「修订了什么」的认知与事实不符；若失败根因在脚本，新版试跑会以相同方式失败并空耗审批。
- **RC4 免审批快车道漏文档化形态**：`easeQueryArgs` 的 idQuery 三兄弟（`session get` / `session messages` / `task messages`）只映射 `--session-id <id>` 旗标形态，而 SKILL.md 命令参考表文档化的位置形态（`session get <session_id>`，SKILL.md 80/81/93 行）落回审批卡——模型照抄文档即吃卡，快车道对文档承诺失信。

## 2. 方案（R1–R4）

### R1 验收输入口径统一

- `tools/script-shell.ts`：失败/超时/中止（有进程输出）路径补结构化 `output` 字段（与 `text` 内嵌内容同源：折叠重复行 + 截断口径一致）；pre-exec 中止与 rejected 路径无进程输出，`output` 保持 undefined。
- `src/chat/shell-task.ts` 脚本步验收改 `result.output ?? result.text`（对齐 skill-evolution 既有回退口径）——ok 路径纯输出；失败路径经新增 `output` 拿到无前缀原文；rejected 路径本就不进 evaluateCheck。
- 验收：AC-1 前缀词不再可命中 contains 检查；失败路径的原始输出仍可被检查匹配。

### R2 expandKnownVars 尊重 bash 转义

- `expandKnownVars` 跳过反斜杠转义的 `\$VAR` / `\${VAR}`（负向后行断言）——bash 字面量语义。
- 验收：AC-2 含 `\$VAR` 入口引用的包装不再误发 redirect（落回审批链，fail-closed 方向）；未转义 `"$VAR"` 展开行为逐字节不变。

### R3 反思修订脚本冻结显式化

- 修订 prompt：版本带 scripts 时追加「scripts 为已冻结的只读参考，不在修订范围；正文与脚本不一致时如实指出，不虚构脚本行为」。
- `revisionText` 通知：版本带 scripts 时追加「脚本冻结：可执行文件保持 v<N> 原样；脚本缺陷请走 /skill install 或新提案」一行。
- 不让自动修订回路改写脚本（宪法红线：进化产物全部是提示层/数据层；脚本变更走显式审批通道）。
- 验收：AC-3 prompt 与通知双向披露；纯 prompt 版修订（无 scripts）文案与现状逐字节一致。

### R4 ease 免审批快车道补位置形态

- `easeQueryArgs`：idQuery 三兄弟首个非 flag 参数即 id，映射 `[group-sub, id, ...rest.slice(1)]`（与 cli.py `_build_id_query` 位置形态、SKILL.md 参考表一致）；旗标形态保留。
- `repo find` 不收位置形态（SKILL.md 文档化 bash 形态即 `--system <名>` 旗标，映射层 `cli.py repo-find <系统名>` 位置形态是映射后的形态，不混淆两层）。
- 验收：AC-4 位置形态 `session get <uuid>` 直达免审批；无 id / 纯 flag 参数仍落审批卡（fail-closed）。

## 3. 配置

无新增配置键、无 env 变更、无迁移。全部为行为修正，缺省生效（修复的是与文档/类型契约不符的缺陷，不存在「关掉回旧 bug」的合法状态）。

## 4. 已知边界

- `parseEntryInvocation` 的 entry-token 匹配（line 631）作用于 tokenizer 产物——tokenizer 值与 bash argv 保真（`\$VAR` → `$VAR`），转义信息已丢失，该点的转义感知展开不可兼得。影响面：入口路径本身写成 `"\$VAR/..."` 且 VAR 为脚本内赋值的极 corner；候选发现在 R2 后已不展开（到不了该点），残留风险可忽略。
- `\\$VAR`（双反斜杠 + `$`，bash 内层 `\\`→`\` 后 `$VAR` 展开）lookbehind 不区分——极 corner，从简不处理。
- R1 的 `text` 字段仍含前缀（面向人的回执不变）；只改验收判定面。

## 5. 不做（明确排除）

- PSI / memory.stat 内核执法量对齐：BRD-054 已记录为后续增强候选，另期评估。
- 反思修订放开脚本写权限：违反宪法红线（见 R3）。
- tokenizer 契约变更：argv 保真优先，转义感知展开不做。
