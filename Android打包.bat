@echo off
setlocal EnableExtensions
cd /d "%~dp0"
chcp 65001 >nul 2>&1
title Kakake Android APK Build

REM ============================================================
REM  Kakake Android APK build script
REM
REM  ASCII ONLY in this file: cmd.exe misparses UTF-8 literals under
REM  CJK code pages. All Chinese progress output comes from Node,
REM  which also owns step numbering, timings and warning summaries.
REM
REM  Toolchain: ..\Android-build-tools\ (never C:).
REM  Output:    dist\kakake-android-arm64.apk
REM
REM  Usage:
REM    double-click / no args : verify toolchain + build APK
REM    pass "tools" argument  : install / repair toolchain only
REM ============================================================

where node >nul 2>&1
if errorlevel 1 goto no_node

REM ---- Force toolchain env vars to MK15 folder, override any C: paths ----
set "ANDROID_TOOLS=%~dp0..\Android-build-tools"
set "JAVA_HOME=%ANDROID_TOOLS%\jdk-17"
set "ANDROID_HOME=%ANDROID_TOOLS%\android-sdk"
set "ANDROID_SDK_ROOT=%ANDROID_HOME%"
set "GRADLE_USER_HOME=%ANDROID_TOOLS%\gradle-home"

REM Double-click with no args = build APK directly (the common case).
REM Pass "tools" only when installing/updating the toolchain.
if "%~1"=="tools" goto install_tools
goto build_apk

:install_tools
echo.
echo  Installing / repairing Android toolchain (JDK / SDK / Gradle / libnode)
echo  -------------------------------------------------------------------
node scripts\android-tools-setup.mjs
if errorlevel 1 goto fail

echo.
echo  -------------------------------------------------------------------
node scripts\android-gradle-init.mjs
if errorlevel 1 goto fail

echo.
echo  Toolchain ready. Run this script again with no arguments to build the APK.
echo.
pause
exit /b 0

:build_apk
echo.
echo  Kakake Android APK build
echo  Steps: [1/4] toolchain  [2/4] resources  [3/4] APK  [4/4] signature
echo  Every line is prefixed with elapsed time. Current step also shows a live timer.
echo.
node scripts\android-build.mjs
if errorlevel 1 goto fail

echo.
echo  ==========================================================
echo   BUILD COMPLETE
echo  ==========================================================
echo   Output: dist\kakake-android-arm64.apk
echo.
pause
exit /b 0

:no_node
echo  [ERROR] Node.js 20+ was not found in PATH. Install Node and reopen this window.
goto fail

:fail
echo.
echo  ==========================================================
echo   BUILD FAILED - see the error message above
echo  ==========================================================
echo.
pause
exit /b 1
