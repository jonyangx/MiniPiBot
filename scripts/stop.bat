@echo off
setlocal
rem Stop the MiniPiBot background instance (Windows counterpart of scripts/stop.sh).
where pwsh >nul 2>&1
if %ERRORLEVEL%==0 (
	pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" stop
) else (
	powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" stop
)
exit /b %ERRORLEVEL%
