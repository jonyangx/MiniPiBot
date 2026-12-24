# 手动升级私有运行时（pi update --manifest，不经 /update 全链）

场景：只把 bot 私有运行时（`<stateDir>/runtime`）升到指定版本组合，不动应用代码/二进制（那是 `/update` 的活）。适合 pi 发新版后先行实装运行时、或 `/update` 的应用侧 npm ci 被内网镜像滞后卡住时（如 2026-12-24 eslint@10.17.0 / pi-shared@0.1.48 E404）先升运行时过渡。

## 命令（2026-12-24 实证）

```bash
MINIPIBOT_RUNTIME_REGISTRY=http://wnpm.weoa.com:8001/ \
  dist/minipibot pi update --manifest ~/.minipibot/tmp/runtime-manifest-wnpm.json --yes
```

清单文件就是 `deploy/pi-runtime.json` 的形态（包名 → 精确版本），一次性放 tmp 即可：

```json
{
  "@earendil-works/pi-coding-agent": "1.11.0",
  "@amaster.ai/pi-memory": "0.1.47",
  "@anthropic-ai/claude-agent-sdk": "0.3.353"
}
```

`--yes` 是 CLI 全局确认旗标（非 TTY 免交互）；`--in-update` 仅供 /update 自投递子进程使用，手动场景不加。

## 机制澄清（重要——勿被 env 名误导）

- **`MINIPIBOT_RUNTIME_REGISTRY` 不是本仓库代码读取的配置键**（repo 内无此名，命令里写了也是 no-op，可省略）。命令成功不依赖它。
- 实际生效机制（`src/ops/pi-runtime.ts` `installRuntime`，单点）：安装 stage 写 `.npmrc` 把 `@amaster.ai` / `@anthropic-ai` / `@earendil-works` 三个 scope **钉死 `registry.npmjs.org`** 直连，叠加 `NPM_CONFIG_REPLACE_REGISTRY_HOST=never`——因此**运行时安装不受内网镜像（wnpm）同步滞后影响**，镜像缺包也照装（scope 钉死的 registry 取包属 registry 型获取，不触发 `allow-remote=none`）。
- 对照边界：**应用依赖**（`npm ci --include=dev`，开发机与 /update 应用步骤）才受镜像约束——锁文件 npmjs 源 URL 被改写到 wnpm 取包，镜像缺新版本即 E404（修复口径：钉镜像已有版本，见 `AGENTS.md` 复用清单与 `wnpm` 相关记忆）。

## 验证

```bash
dist/minipibot pi list                       # 当前 release 与包版本报告
readlink ~/.minipibot/runtime/current        # 指向 releases/release-*
python3 -c "import json; print(json.load(open('$HOME/.minipibot/runtime/' + __import__('os').readlink('$HOME/.minipibot/runtime/current').removeprefix('releases/') + '/package.json'))['dependencies'])"
```

实证记录：2026-12-24 用本命令实装 pi-coding-agent 1.11.0 + claude-agent-sdk 0.3.353 + pi-memory 0.1.47（release-29mng6），当时 wnpm 镜像尚无 pi-shared@0.1.48——印证运行时路径不依赖镜像。

## 边界与后续

- 本命令**只更新运行时**；`/update` 仍会按 `deploy/pi-runtime.json` 在更新链里刷新运行时（两处清单版本应保持一致，升级时同步改）。
- bot 进程需重启才会用新运行时（`dist/minipibot restart` 或 `/restart`）。
