@echo off
setlocal
chcp 65001 >nul
set PYTHONUTF8=1
node "%~dp0start-mobile-web.mjs" %*
exit /b %ERRORLEVEL%
