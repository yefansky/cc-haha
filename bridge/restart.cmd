@echo off
setlocal
set "REPO_ROOT=%~dp0"
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul
if errorlevel 1 goto use_python
py -3 "%REPO_ROOT%scripts\manage_gateway.py" restart %*
exit /b %errorlevel%
:use_python
where python >nul 2>nul
if errorlevel 1 (
  echo Python 3.11 or newer was not found. 1>&2
  exit /b 1
)
python "%REPO_ROOT%scripts\manage_gateway.py" restart %*
exit /b %errorlevel%
