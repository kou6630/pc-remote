@echo off
chcp 65001 >nul
cd /d "%~dp0"
node server\server.mjs --set-password-interactive
pause
