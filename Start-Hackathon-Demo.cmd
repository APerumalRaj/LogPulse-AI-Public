@echo off
setlocal EnableExtensions
cd /d "%~dp0" || (echo BLOCKED ^| Cannot access work directory.& exit /b 2)
echo ========================================================================
echo  LogPulse AI - Future AGI Hacks - Deterministic Sample Mode
echo  Problem 02 Engineering at enterprise scale - Track 01 Omega
echo  Synthetic logs + H2 recon - no VPN or live Oracle required
echo ========================================================================
if not exist "logpulse-connected\target\logpulse-connected-1.0.0.jar" (
  echo Building LogPulse JAR...
  pushd logpulse-connected
  call mvn -q package -DskipTests || exit /b 1
  popd
)
echo Launching sample/replay mode on http://127.0.0.1:8787/
set "LP_SYNTHETIC_SITE=ALPHA"
set "JAVA_BIN=java"
if exist "%USERPROFILE%\jdk-21.0.11\bin\java.exe" set "JAVA_BIN=%USERPROFILE%\jdk-21.0.11\bin\java.exe"
"%JAVA_BIN%" -jar "logpulse-connected\target\logpulse-connected-1.0.0.jar" ^
  --server.port=8787 ^
  --logpulse.mode=SYNTHETIC
exit /b %ERRORLEVEL%
