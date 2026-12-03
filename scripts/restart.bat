@echo off
rem Restart MiniPiBot: stop, then start (Windows counterpart of scripts/restart.sh).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" restart
exit /b %ERRORLEVEL%
