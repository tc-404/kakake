@echo off
setlocal EnableExtensions
cd /d "%~dp0"

REM ASCII-only: cmd.exe misparses UTF-8 comments under CJK code pages.
REM Build machine needs Node/npm. End users do NOT: the EXE bundles Node 24+.

set "NODE_BIN="
if exist "%~dp0runtime\node.exe" set "NODE_BIN=%~dp0runtime\node.exe"
if not defined NODE_BIN (
  where node >nul 2>&1
  if errorlevel 1 (
    echo [ERROR] Node.js 20+ is required to build the EXE package.
    echo         Install Node from https://nodejs.org/ then retry.
    pause
    exit /b 1
  )
  set "NODE_BIN=node"
)

set "PACKER=%~dp0scripts\pack-exe.mjs"
if not exist "%PACKER%" (
  echo [ERROR] Missing packer: %PACKER%
  pause
  exit /b 1
)

echo [Kakake] Building EXE desktop package...
if exist "%~dp0runtime\node.exe" (
  call "%NODE_BIN%" "%PACKER%" %*
) else (
  call node "%PACKER%" %*
)
set "ERR=%ERRORLEVEL%"
if not "%ERR%"=="0" (
  echo.
  echo [ERROR] EXE package build failed, code=%ERR%
  pause
)
exit /b %ERR%
