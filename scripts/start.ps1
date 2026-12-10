#Requires -Version 5.1
<#
.SYNOPSIS
MiniPiBot Windows 运维脚本（scripts/start.sh 的 Windows 对应物）。

用法:
  start.ps1            后台启动（默认动作）
  start.ps1 stop       停止
  start.ps1 restart    重启（先停后起）

约定与 POSIX 版一致:
  二进制        %USERPROFILE%\.minipibot\bin\minipibot.mjs（或 MINIPIBOT_COMPILED_EXECUTABLE；
                node shebang JS 产物，经 node 运行，需 Node >=22.19 在 PATH）
  状态目录      MINIPIBOT_STATE_DIR（缺省 %USERPROFILE%\.minipibot）
  PID 文件      <stateDir>\launcher.pid（内容: pid 起始Ticks 进程名——起始时间用于 PID 复用防护）
  控制台镜像    <stateDir>\logs\launcher.out.log / launcher.err.log（启动前轮换保留一代 .old）
  串行化        <stateDir>\.launcher.lock（操作期间独占，防并发启动/停止）

与 POSIX 版的差异:
  - Windows 无跨进程信号，stop 用 taskkill /F /T 强杀进程树（产物即应用 node 进程，
    无包装启动器）。应用按崩溃容忍设计（会话可从 JSONL 恢复），等价于一次崩溃退出。
  - Start-Process 分离进程（对应 nohup），退出终端后继续运行；重定向只支持覆写，
    故启动前把上一代日志轮换为 .old。
#>
[CmdletBinding()]
param([ValidateSet("start", "stop", "restart")][string]$Action = "start")

$ErrorActionPreference = "Stop"

# 产物是 node shebang 的 JS 文件，Start-Process 无法按文件关联执行——显式经 node 启动。
$bin = if ($env:MINIPIBOT_COMPILED_EXECUTABLE) { $env:MINIPIBOT_COMPILED_EXECUTABLE } else { Join-Path $env:USERPROFILE ".minipibot\bin\minipibot.mjs" }
$nodeExe = try { (Get-Command node -ErrorAction Stop).Source } catch { $null }
$stateDir = if ($env:MINIPIBOT_STATE_DIR) { $env:MINIPIBOT_STATE_DIR } else { Join-Path $env:USERPROFILE ".minipibot" }
$logsDir = Join-Path $stateDir "logs"
$pidFile = Join-Path $stateDir "launcher.pid"
$lockDir = Join-Path $stateDir ".launcher.lock"

# 串行化三种操作，避免并发启动或在重启时覆盖 PID（对应 start.sh 的 mkdir 锁目录）。
try {
	New-Item -ItemType Directory -Path $lockDir -ErrorAction Stop | Out-Null
} catch {
	Write-Error "无法锁定 $lockDir，请检查是否已有启动或停止操作。"
	exit 1
}

function Get-RunningLauncher {
	# 读 launcher.pid 并校验进程身份：PID 在且进程起始时间与记录一致才算运行中
	#（PID 复用防护，对应 start.sh 的 ps lstart 身份比对）。返回进程 Id，未运行返回 $null。
	if (-not (Test-Path -LiteralPath $pidFile)) { return $null }
	$parts = @((Get-Content -LiteralPath $pidFile -Raw) -split '\s+', 3)
	if ($parts.Count -lt 2) { return $null }
	$parsed = 0L
	if (-not [long]::TryParse($parts[0], [ref]$parsed) -or $parsed -le 0 -or $parsed -gt [int]::MaxValue) { return $null }
	try {
		$proc = Get-Process -Id ([int]$parsed) -ErrorAction Stop
		if ("$($proc.StartTime.Ticks)" -ne $parts[1]) { return $null }
		return $proc.Id
	} catch { return $null }
}

function Start-MiniPiBot {
	$running = Get-RunningLauncher
	if ($null -ne $running) {
		Write-Output "MiniPiBot 已在运行（PID $running）。"
		return $true
	}
	Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
	if (-not (Test-Path -LiteralPath $bin)) {
		Write-Error "找不到可执行文件 $bin。"
		return $false
	}
	if ($null -eq $nodeExe) {
		Write-Error "未找到 node——产物 $bin 是 JS 文件，需要 Node.js >=22.19 在 PATH。"
		return $false
	}
	New-Item -ItemType Directory -Force -Path $logsDir | Out-Null
	$outLog = Join-Path $logsDir "launcher.out.log"
	$errLog = Join-Path $logsDir "launcher.err.log"
	# Start-Process 重定向只覆写：启动前把上一代轮换为 .old（应用自身日志在 minipibot.log，轮转不受影响）。
	foreach ($log in @($outLog, $errLog)) {
		if (Test-Path -LiteralPath $log) { Move-Item -LiteralPath $log -Destination "$log.old" -Force }
	}
	$proc = Start-Process -FilePath $nodeExe -ArgumentList "`"$bin`" run" -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
	$startTicks = "$($proc.StartTime.Ticks)"
	Start-Sleep -Seconds 1
	if ($proc.HasExited) {
		Write-Error "MiniPiBot 启动失败（exit $($proc.ExitCode)），请查看 $errLog。"
		return $false
	}
	# 记录 pid + 起始时间（+ 进程名）——PID 被复用时身份校验失败，不会误判为运行中。
	Set-Content -LiteralPath $pidFile -Value "$($proc.Id) $startTicks $($proc.ProcessName)" -NoNewline -Encoding ascii
	Write-Output "MiniPiBot 已在后台启动（PID $($proc.Id)），日志目录 $logsDir。"
	return $true
}

function Stop-MiniPiBot {
	$target = Get-RunningLauncher
	if ($null -eq $target) {
		Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
		Write-Output "没有通过脚本运行的 MiniPiBot 进程。"
		return $true
	}
	# Windows 无跨进程信号（taskkill 无 /F 对控制台进程无效）：/F 强杀 + /T 连同
	# 启动器派生的 node 子进程整棵终止。应用按崩溃容忍设计，此路径等价于一次崩溃退出。
	$null = & "$env:SystemRoot\System32\taskkill.exe" /F /T /PID $target 2>&1
	$remaining = 15
	while ($null -ne (Get-RunningLauncher)) {
		if ($remaining -eq 0) {
			Write-Error "MiniPiBot（PID $target）仍在退出，请查看 $logsDir。"
			return $false
		}
		Start-Sleep -Seconds 1
		$remaining--
	}
	Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
	Write-Output "MiniPiBot 已停止（PID $target）。"
	return $true
}

$exitCode = 2
try {
	switch ($Action) {
		"start" { $exitCode = if (Start-MiniPiBot) { 0 } else { 1 } }
		"stop" { $exitCode = if (Stop-MiniPiBot) { 0 } else { 1 } }
		"restart" {
			if (Stop-MiniPiBot) { $exitCode = if (Start-MiniPiBot) { 0 } else { 1 } }
			else { $exitCode = 1 }
		}
	}
} finally {
	Remove-Item -LiteralPath $lockDir -Recurse -Force -ErrorAction SilentlyContinue
}
exit $exitCode
