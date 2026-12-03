@echo off
rem Stop the MiniPiBot background instance (Windows counterpart of scripts/stop.sh).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" stop
exit /b %ERRORLEVEL%
