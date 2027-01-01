@echo off
REM Full Track 01 rehearsal: Omega kill/resume + evals (+ optional novel check if JAR is up)
cd /d "%~dp0.."
call Start-Omega-Demo.cmd
if errorlevel 1 exit /b 1
echo.
echo Optional: start LogPulse then run:
echo   node tools\novel-task-check.mjs
echo   node tools\hackathon-judge-evaluator.mjs
exit /b 0
