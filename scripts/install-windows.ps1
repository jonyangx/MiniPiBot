# MiniPiBot Windows 一键部署脚本（Tier 3：任务计划程序常驻 + ACL 收紧）。
#
# 用法（PowerShell 5.1+ / PowerShell 7）:
#   powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 [-Ref main] [-Dir "$HOME\minipibot"]
#
# 行为:
#   1. 检查 Windows 11 / Server 2022+（Tier 3）
#   2. Node 24 LTS（winget；已装且 >=22.19 则跳过）
#   3. git clone + npm ci --omit=dev
#   4. `minipibot service install`（任务计划程序：登录/开机自启、失败重启 x3）
#   5. 状态目录 ACL 收紧为仅当前用户（icacls）
#
# 推荐路线：WSL2 内按 Tier 1 运行（Linux 语义 + bwrap 沙箱），本脚本用于 Windows 原生轻量形态
# （聊天/记忆/定时任务/白名单命令）。原生形态编码执行面默认关闭（无沙箱兜底）——
# MINIPIBOT_CODING_BACKEND=wsl 或 MINIPIBOT_CODING_NATIVE_CONFIRM=1 显式开放。
param(
    [string]$Ref = "main",
    [string]$Dir = "$HOME\minipibot",
    [switch]$SkipNode
)
$ErrorActionPreference = "Stop"

function Log($msg) { Write-Host "[install-windows] $msg" }

$build = [System.Environment]::OSVersion.Version.Build
if ($build -lt 22000) { Log "警告: Windows Build $build < 22000（Win 11），未承诺级别（Tier 3 要求 Win 11 / Server 2022+）" }

# --- 1. Node 24 LTS（winget；nvm 不适合计划任务常驻） ---
if (-not $SkipNode) {
    $needNode = $true
    if (Get-Command node -ErrorAction SilentlyContinue) {
        $major = [int](node -p "process.versions.node.split('.')[0]")
        if ($major -ge 22) { Log "Node 已就绪: $(node --version)"; $needNode = $false }
    }
    if ($needNode) {
        if (Get-Command winget -ErrorAction SilentlyContinue) {
            Log "经 winget 安装 Node 24 LTS"
            winget install --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
            # 当前会话 PATH 刷新（winget 装完 node 不立即可见）
            $env:PATH = [System.Environment]::GetEnvironmentVariable("PATH", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("PATH", "User")
        } else {
            Write-Error "缺少 winget 与 Node——请手动安装 Node 24 LTS: https://nodejs.org"
        }
    }
}
node --version

# --- 2. 源码 ---
if (Test-Path "$Dir\.git") {
    Log "更新既有仓库 $Dir（fetch + reset --hard origin/$Ref）"
    git -C $Dir fetch origin $Ref
    git -C $Dir reset --hard "origin/$Ref"
} else {
    Log "克隆仓库到 $Dir"
    git clone --depth 1 -b $Ref git@github.com:jonyangx/MiniPiBot.git $Dir
}
Set-Location $Dir
Log "安装依赖（npm ci --omit=dev）"
npm ci --omit=dev --no-audit --no-fund

# --- 3. 状态目录 ACL 收紧（仅当前用户；icacls 切断继承） ---
$stateDir = "$HOME\.minipibot"
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$sid = (& whoami /user /fo csv /nh) -replace '.*"(S-1-5-[\d-]+)".*', '$1'
Log "收紧 ACL: $stateDir（仅当前用户 $sid）"
icacls $stateDir /inheritance:r | Out-Null
icacls $stateDir /grant:r "*$sid:(OI)(CI)F" | Out-Null
$envFile = Join-Path $stateDir ".env"
if (Test-Path $envFile) { icacls $envFile /inheritance:r | Out-Null; icacls $envFile /grant:r "*$sid:F" | Out-Null }

# --- 4. 计划任务常驻 ---
Log "注册计划任务（minipibot service install）"
node bin\minipibot.js service install

Write-Host @"

[install-windows] 完成。下一步：
  1. 配置凭据:   $stateDir\.env（WECOM_BOT_ID / WECOM_BOT_SECRET / ANTHROPIC_API_KEY 等）
  2. 启动服务:   minipibot service start
  3. 体检:       minipibot doctor
  编码执行面：默认关闭（无沙箱兜底）。推荐 WSL2 路线（wsl --install 后 MINIPIBOT_CODING_BACKEND=wsl），
  或显式 MINIPIBOT_CODING_NATIVE_CONFIRM=1 确认原生风险。
"@
