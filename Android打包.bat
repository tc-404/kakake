@echo off
setlocal EnableExtensions
cd /d "%~dp0"

REM ============================================================
REM  Kakake Android APK build script
REM  ASCII ONLY: cmd.exe misparses UTF-8 under CJK code pages.
REM  Separate from pack-portable.mjs (desktop win/linux packages).
REM  All toolchain data goes to ..\Android-build-tools\ (never C:).
REM  Output: dist\kakake-android-arm64.apk
REM ============================================================

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js 20+ required
  pause
  exit /b 1
)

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
echo [1/2] Installing toolchain (JDK / Android SDK / libnode.so) to %ANDROID_TOOLS%
node scripts\android-tools-setup.mjs
if errorlevel 1 goto fail

echo [2/2] Initializing Gradle Wrapper
node scripts\android-gradle-init.mjs
if errorlevel 1 goto fail

echo.
echo Toolchain ready. Next: Android_build.bat apk
pause
exit /b 0

:build_apk
echo [1/2] Checking toolchain (download/repair if missing) ...
node scripts\android-ensure-tools.mjs
if errorlevel 1 goto fail

echo [2/2] Building APK ...
node scripts\android-build.mjs
if errorlevel 1 goto fail

echo.
echo Done: dist\kakake-android-arm64.apk
pause
exit /b 0

:fail
echo.
echo [ERROR] Build failed, see log above
pause
exit /b 1
