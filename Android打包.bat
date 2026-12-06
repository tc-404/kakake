@echo off
setlocal EnableExtensions
cd /d "%~dp0"
chcp 65001 >nul 2>&1
title Kakake Android APK Build

REM ============================================================
REM  Kakake Android APK build script
REM  ASCII ONLY in this file: cmd.exe misparses UTF-8 literals
REM  under CJK code pages. All Chinese output comes from Node.
REM  Separate from pack-portable.mjs (desktop win/linux packages).
REM  Toolchain: ..\Android-build-tools\ (never C:).
REM  Output:    dist\kakake-android-arm64.apk
REM ============================================================

echo.
echo  ==========================================================
echo   KAKAKE  ^|  ANDROID APK BUILDER
echo  ==========================================================
echo.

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
echo  [STEP 1/2] Installing toolchain (JDK / SDK / libnode.so)
echo  ----------------------------------------------------------
node scripts\android-tools-setup.mjs
if errorlevel 1 goto fail

echo.
echo  [STEP 2/2] Initializing Gradle Wrapper
echo  ----------------------------------------------------------
node scripts\android-gradle-init.mjs
if errorlevel 1 goto fail

echo.
echo  Toolchain ready. Next: Android_build.bat apk
pause
exit /b 0

:build_apk
echo  [STEP 1/2] Checking toolchain
echo  ----------------------------------------------------------
node scripts\android-ensure-tools.mjs
if errorlevel 1 goto fail

echo.
echo  [STEP 2/2] Building APK
echo  ----------------------------------------------------------
node scripts\android-build.mjs
if errorlevel 1 goto fail

echo.
echo  ==========================================================
echo   BUILD COMPLETE
echo  ==========================================================
pause
exit /b 0

:no_node
echo  [ERROR] Node.js 20+ is required but not found in PATH.
goto fail

:fail
echo.
echo  ==========================================================
echo   BUILD FAILED - see error above
echo  ==========================================================
pause
exit /b 1
