@echo off
setlocal
cd /d "%~dp0omega-agent"
if not exist node_modules (
  echo Installing omega-agent dependencies...
  call npm install
)

REM Prefer live LogPulse when health is UP; mock only as fallback unless LP_MOCK=1.
if "%LP_MOCK%"=="" set LP_MOCK=
if "%LP_BASE_URL%"=="" set LP_BASE_URL=http://127.0.0.1:8787

echo.
echo === Track 01 kill/resume (auto live if %LP_BASE_URL% is UP) ===
call npm run kill-demo
if errorlevel 1 exit /b 1
echo.
echo === Workflow evals ===
call npm run evals
if errorlevel 1 exit /b 1
echo.
echo Proof written under ..\docs\proof\
exit /b 0
