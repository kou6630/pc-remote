@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PCリモート ホストサーバー
echo ==========================================
echo   PCリモート ホストサーバーを起動します
echo   (このウィンドウを閉じると接続が切断されます)
echo ==========================================
node server\server.mjs
pause
