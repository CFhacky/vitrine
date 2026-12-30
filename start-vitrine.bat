@echo off
setlocal
cd /d "%~dp0" || goto failed

node scripts\start-check.mjs 8080
if "%errorlevel%"=="0" goto ready
if not "%errorlevel%"=="2" goto failed

if not exist node_modules\ (
  call npm.cmd ci
  if errorlevel 1 goto failed
)
if not exist node_modules\vite\bin\vite.js goto failed
start "Vitrine Server" cmd /d /k "npm.cmd run dev"
if errorlevel 1 goto failed
node scripts\start-check.mjs 8080 --wait
if not "%errorlevel%"=="0" goto failed

:ready
start "" "http://localhost:8080/"
if errorlevel 1 goto failed
exit /b 0

:failed
echo Vitrine did not open. Check Node.js, dependencies and port 8080 above.
pause
exit /b 1
