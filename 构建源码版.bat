@echo off
call "%~dp0scripts\launch-deepseek-audit.cmd" -BuildOnly %*
exit /b %errorlevel%
