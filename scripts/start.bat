@echo off
rem MiniPiBot Windows service control (start/stop/restart). Windows counterpart of scripts/start.sh.
rem Engine logic lives in start.ps1 next to this file: plain batch cannot capture the PID of a
rem detached process nor verify process identity (wmic was removed in Windows 11 24H2+).
rem -ExecutionPolicy Bypass keeps the default policy from blocking the engine script.
rem Usage: start.bat [start|stop|restart]  (default: start)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
exit /b %ERRORLEVEL%
