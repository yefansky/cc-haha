@echo off
setlocal
rem Keep this console visible: initial credentials and startup errors appear here.
set "GATEWAY_EXE=%~dp0cc-haha-gateway.exe"
if not exist "%GATEWAY_EXE%" (
  echo Gateway executable is missing. Extract the complete release directory,
  echo including _internal, and keep start.cmd beside cc-haha-gateway.exe.
  pause
  exit /b 1
)
"%GATEWAY_EXE%" %*
set "GATEWAY_EXIT=%ERRORLEVEL%"
if not "%GATEWAY_EXIT%"=="0" (
  echo Gateway could not start. Review the error above; no Python installation is required.
  pause
)
exit /b %GATEWAY_EXIT%
