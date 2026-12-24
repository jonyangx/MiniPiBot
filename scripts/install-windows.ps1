#Requires -Version 5.1
# MiniPiBot Windows 一键部署脚本（Tier 3：任务计划程序常驻 + ACL 收紧；BRD-032 R5/D3 硬化版）。
#
# 用法（PowerShell 5.1+ / PowerShell 7）:
#   powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 [-Ref main] [-Dir "$HOME\minipibot"] [-RepoUrl "git@github.com:jonyangx/MiniPiBot.git"] [-SkipNode]
#
# 行为:
#   1. 检查 Windows 11 / Server 2022+（Tier 3）
#   2. Node >= 22.19（推荐 24 LTS，winget 自动安装）
#   3. git clone / 更新 + npm ci --omit=dev
#   4. 状态目录 ACL 收紧为仅当前用户（尊重 MINIPIBOT_STATE_DIR，默认 $HOME\.minipibot）
#   5. `minipibot pi install`（安装私有 Pi 运行时）
#   6. `minipibot service install`（任务计划程序：登录/开机自启、失败重启 x3）
#   7. `minipibot doctor` 冒烟体检
#
# 推荐路线：WSL2 内按 Tier 1 运行（Linux 语义 + bwrap 沙箱），本脚本用于 Windows 原生轻量形态
# （聊天/记忆/定时任务/白名单命令）。原生形态编码执行面默认关闭（无沙箱兜底）——
# MINIPIBOT_CODING_BACKEND=wsl 或 MINIPIBOT_CODING_NATIVE_CONFIRM=1 显式开放。
param(
    [string]$Ref = "main",
    [string]$Dir = "$HOME\minipibot",
    [string]$RepoUrl = "git@github.com:jonyangx/MiniPiBot.git",
    [switch]$SkipNode
)
$ErrorActionPreference = "Stop"

function Log($msg) { Write-Host "[install-windows] $msg" }

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [string]$Label = $FilePath
    )
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "[install-windows] $Label 失败（exit $LASTEXITCODE）"
    }
}

function Test-NodeReady {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
    $ver = (& node -p "process.versions.node").Trim()
    if ($LASTEXITCODE -ne 0 -or -not $ver) { return $false }
    $parts = $ver -split '\.'
    if ($parts.Count -lt 2) { return $false }
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    return ($major -gt 22) -or ($major -eq 22 -and $minor -ge 19)
}

$build = [System.Environment]::OSVersion.Version.Build
if ($build -lt 22000) { Log "警告: Windows Build $build < 22000（Win 11），未承诺级别（Tier 3 要求 Win 11 / Server 2022+）" }

# --- 1. Node >= 22.19（推荐 24 LTS，经 winget 安装；nvm 不适合计划任务常驻） ---
if (-not $SkipNode) {
    if (Test-NodeReady) {
        Log "Node 已就绪: $(& node --version)"
    } else {
        if (Get-Command winget -ErrorAction SilentlyContinue) {
            Log "经 winget 安装 Node 24 LTS"
            Invoke-Native -FilePath "winget" -Arguments @("install", "--id", "OpenJS.NodeJS.LTS", "--accept-source-agreements", "--accept-package-agreements") -Label "winget install Node LTS"
            # 当前会话 PATH 刷新（winget 装完 node 不立即可见）
            $env:PATH = [System.Environment]::GetEnvironmentVariable("PATH", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("PATH", "User")
        } else {
            throw "缺少 winget 与合格 Node（需 >=22.19）——请手动安装 Node 24 LTS: https://nodejs.org"
        }
    }
}
if (-not (Test-NodeReady)) {
    $currentVer = if (Get-Command node -ErrorAction SilentlyContinue) { (& node --version) } else { "未安装" }
    throw "Node 版本不满足 >=22.19.0（当前: $currentVer）"
}
Log "确认 Node: $(& node --version)"

# --- 2. 源码（D3：默认保持 SSH 地址，支持 -RepoUrl 参数覆盖） ---
if (Test-Path -LiteralPath (Join-Path $Dir ".git")) {
    # F4（BRD-047）：更新既有仓库前先查脏树（对齐 install-pi.sh 口径：porcelain 非空即拒绝、
    # 不自动 stash），避免 reset --hard 静默丢弃本地改动。
    $gitStatus = & git -C $Dir status --porcelain
    if ($LASTEXITCODE -ne 0) { throw "[install-windows] git status 失败（exit $LASTEXITCODE）" }
    if ($gitStatus) { throw "[install-windows] 工作树有未提交改动，停止安装。" }
    Log "更新既有仓库 $Dir（fetch + reset --hard origin/$Ref）"
    Invoke-Native -FilePath "git" -Arguments @("-C", $Dir, "fetch", "origin", $Ref) -Label "git fetch"
    Invoke-Native -FilePath "git" -Arguments @("-C", $Dir, "reset", "--hard", "origin/$Ref") -Label "git reset"
} else {
    Log "克隆仓库 $RepoUrl 到 $Dir"
    Invoke-Native -FilePath "git" -Arguments @("clone", "--depth", "1", "-b", $Ref, $RepoUrl, $Dir) -Label "git clone"
}
Set-Location -LiteralPath $Dir
Log "安装依赖（npm ci --omit=dev）"
Invoke-Native -FilePath "npm" -Arguments @("ci", "--omit=dev", "--no-audit", "--no-fund") -Label "npm ci"

# --- 3. 状态目录 ACL 收紧（尊重 MINIPIBOT_STATE_DIR，仅当前用户；icacls 切断继承） ---
$stateDir = if ($env:MINIPIBOT_STATE_DIR) { $env:MINIPIBOT_STATE_DIR } else { Join-Path $HOME ".minipibot" }
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$whoamiOut = (& whoami /user /fo csv /nh)
if ($LASTEXITCODE -ne 0 -or $whoamiOut -notmatch '"(S-1-5-[\d-]+)"') {
    throw "无法解析当前用户 SID（whoami 输出: $whoamiOut）"
}
$sid = $Matches[1]
Log "收紧 ACL: $stateDir（仅当前用户 $sid）"
# 先 grant 后切继承（空 DACL 事故定案）：grant 失败时文件仍可访问，不会留空 DACL。
Invoke-Native -FilePath "icacls" -Arguments @($stateDir, "/grant:r", "*${sid}:(OI)(CI)F") -Label "icacls grant stateDir"
Invoke-Native -FilePath "icacls" -Arguments @($stateDir, "/inheritance:r") -Label "icacls inheritance"
$envFile = Join-Path $stateDir ".env"
if (Test-Path -LiteralPath $envFile) {
    Invoke-Native -FilePath "icacls" -Arguments @($envFile, "/grant:r", "*${sid}:F") -Label "icacls .env grant"
    Invoke-Native -FilePath "icacls" -Arguments @($envFile, "/inheritance:r") -Label "icacls .env inheritance"
}

# --- 4. 安装私有 Pi 运行时 ---
Log "安装私有 Pi 运行时（minipibot pi install）"
Invoke-Native -FilePath "node" -Arguments @("bin\minipibot.js", "pi", "install") -Label "minipibot pi install"

# --- 5. 计划任务常驻 ---
Log "注册计划任务（minipibot service install）"
Invoke-Native -FilePath "node" -Arguments @("bin\minipibot.js", "service", "install") -Label "minipibot service install"

# --- 6. 体检冒烟（允许缺凭据退出码 3，提示下一步配置） ---
Log "执行基础体检（minipibot doctor）"
& node bin\minipibot.js doctor
if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 3) {
    Write-Warning "minipibot doctor 返回异常退出码 $LASTEXITCODE，请查看上方输出。"
}

Write-Host @"

[install-windows] 完成。下一步：
  1. 配置凭据:   $stateDir\.env（WECOM_BOT_ID / WECOM_BOT_SECRET / ANTHROPIC_API_KEY 等）
  2. 启动服务:   node $Dir\bin\minipibot.js service start
  3. 复检:       node $Dir\bin\minipibot.js doctor
  编码执行面：默认关闭（无沙箱兜底）。推荐 WSL2 路线（wsl --install 后 MINIPIBOT_CODING_BACKEND=wsl），
  或显式 MINIPIBOT_CODING_NATIVE_CONFIRM=1 确认原生风险。
"@
