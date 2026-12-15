@echo off
setlocal
rem Restart MiniPiBot: stop, then start (Windows counterpart of scripts/restart.sh).
where pwsh >nul 2>&1
if %ERRORLEVEL%==0 (
	pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" restart
) else (
	powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" restart
)
exit /b %ERRORLEVEL%
