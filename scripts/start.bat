@echo off
setlocal
rem MiniPiBot Windows service control (start/stop/restart). Windows counterpart of scripts/start.sh.
rem Engine logic lives in start.ps1 next to this file. Prefer pwsh if installed, fallback to Windows PowerShell 5.1.
rem Usage: start.bat [start|stop|restart]  (default: start)
where pwsh >nul 2>&1
if %ERRORLEVEL%==0 (
	pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
) else (
	powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
)
exit /b %ERRORLEVEL%
