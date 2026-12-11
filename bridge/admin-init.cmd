@echo off
setlocal
set "PYTHONUTF8=1"
chcp 65001 >nul
call "%~dp0start.cmd" admin-init %*
set "ADMIN_INIT_EXIT=%errorlevel%"
echo.
pause
exit /b %ADMIN_INIT_EXIT%
