#Requires -Version 5.1
<#
.SYNOPSIS
MiniPiBot Windows 运维脚本（scripts/start.sh 的 Windows 对应物；BRD-032 R5 硬化版）。

用法:
  start.ps1            后台启动（默认动作）
  start.ps1 stop       优雅停止（优先经本机命名管道控制通道，超时再 taskkill /F /T）
  start.ps1 restart    重启（先停后起）

约定与 POSIX 版一致:
  二进制        %USERPROFILE%\.minipibot\bin\minipibot.mjs（或 MINIPIBOT_COMPILED_EXECUTABLE；
                node shebang JS 产物，经 node 运行，需 Node >=22.19 在 PATH）
  状态目录      MINIPIBOT_STATE_DIR（缺省 %USERPROFILE%\.minipibot）
  PID 文件      <stateDir>\launcher.pid（内容: pid 起始Ticks 进程名——起始时间用于 PID 复用防护）
  控制台镜像    <stateDir>\logs\launcher.out.log / launcher.err.log（启动前轮换保留一代 .old）
  串行化        <stateDir>\.launcher.lock（操作期间独占，防并发启动/停止）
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

New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

# 串行化三种操作，避免并发启动或在重启时覆盖 PID（对应 start.sh 的 mkdir 锁目录）。
try {
	New-Item -ItemType Directory -Path $lockDir -ErrorAction Stop | Out-Null
} catch {
	Write-Error "无法锁定 $lockDir，请检查是否已有启动或停止操作；若确认无其他操作，可手动删除该空目录后重试。"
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

function Invoke-BootGuardIfNeeded {
	# BRD-032 R4/R5：若存在 self-repair active.json（phase=restarting），拉起跨平台 boot-guard.mjs 看门狗。
	if ($null -eq $nodeExe) { return }
	$activeFile = Join-Path $stateDir "self-repair\active.json"
	if (-not (Test-Path -LiteralPath $activeFile)) { return }
	try {
		$active = Get-Content -LiteralPath $activeFile -Raw | ConvertFrom-Json
		if ($active.phase -ne "restarting") { return }
	} catch { return }
	$guardCandidates = @(
		(Join-Path $PSScriptRoot "boot-guard.mjs"),
		(Join-Path (Split-Path -Parent $bin) "boot-guard.mjs")
	)
	$guard = $guardCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
	if ($guard) {
		$env:MINIPIBOT_LAUNCH_MODE = "launcher"
		Start-Process -FilePath $nodeExe -ArgumentList @($guard) -WindowStyle Hidden | Out-Null
	}
}

function Request-GracefulStop {
	# BRD-032 R5：优先经控制通道优雅关停（run-state.json 记 clean）；通道不可用返回 $false 交强杀兜底。
	$tokenPath = Join-Path $stateDir "ctrl-token"
	if (-not (Test-Path -LiteralPath $tokenPath)) { return $false }
	$token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
	if (-not $token) { return $false }
	try {
		$sha = [System.Security.Cryptography.SHA256]::Create()
		$bytes = [System.Text.Encoding]::UTF8.GetBytes($stateDir)
		$hash = ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") }) -join ""
		$pipeName = "minipibot-ctrl-" + $hash.Substring(0, 8)
		$pipe = New-Object System.IO.Pipes.NamedPipeClientStream(".", $pipeName, [System.IO.Pipes.PipeDirection]::InOut)
		try {
			$pipe.Connect(3000)
			$payload = (@{ token = $token; cmd = "shutdown"; reason = "start.ps1 stop" } | ConvertTo-Json -Compress) + "`n"
			$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
			$writer = New-Object System.IO.StreamWriter($pipe, $utf8NoBom, 1024, $true)
			$writer.Write($payload)
			$writer.Flush()
			$reader = New-Object System.IO.StreamReader($pipe, $utf8NoBom, $false, 1024, $true)
			$reply = $reader.ReadLine()
			return [bool]($reply -and $reply -match '"ok"\s*:\s*true')
		} finally {
			$pipe.Dispose()
		}
	} catch {
		return $false
	}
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
	Invoke-BootGuardIfNeeded
	$quotedBin = '"' + ($bin -replace '"', '\"') + '"'
	$proc = Start-Process -FilePath $nodeExe -ArgumentList "$quotedBin run" -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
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
	# 1) 优先经本机控制通道优雅关停（run-state.json 记 clean，与 POSIX SIGTERM 语义一致）。
	$graceful = Request-GracefulStop
	if ($graceful) {
		$waitGrace = 15
		while ($waitGrace -gt 0 -and $null -ne (Get-RunningLauncher)) {
			Start-Sleep -Seconds 1
			$waitGrace--
		}
		if ($null -eq (Get-RunningLauncher)) {
			Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
			Write-Output "MiniPiBot 已优雅停止（PID $target）。"
			return $true
		}
		Write-Warning "控制通道优雅关停超时（15s），转为强制终止进程树（PID $target）。"
	}
	# 2) 控制通道不可用或超时：taskkill /F /T 强杀整棵进程树兜底。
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
