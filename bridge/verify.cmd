@echo off
setlocal
set "REPO_ROOT=%~dp0"

py -3.11 -c "import sys" >nul 2>nul
if errorlevel 1 goto use_python
py -3.11 "%REPO_ROOT%scripts\bootstrap.py"
if errorlevel 1 exit /b %errorlevel%
"%REPO_ROOT%.venv\Scripts\python.exe" "%REPO_ROOT%scripts\verify.py"
exit /b %errorlevel%

:use_python
where python >nul 2>nul
if errorlevel 1 (
  echo Python 3.11 or newer was not found. 1>&2
  exit /b 1
)
python "%REPO_ROOT%scripts\bootstrap.py"
if errorlevel 1 exit /b %errorlevel%
"%REPO_ROOT%.venv\Scripts\python.exe" "%REPO_ROOT%scripts\verify.py"
exit /b %errorlevel%

