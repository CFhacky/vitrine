@echo off
setlocal
cd /d "%~dp0" || goto failed
if not exist node_modules\vite\bin\vite.js (
  call npm.cmd ci
  if errorlevel 1 goto failed
)
echo Vitrine preview opens at http://127.0.0.1:18264/ . Close this window to stop.
node node_modules\vite\bin\vite.js dev --host 127.0.0.1 --port 18264 --strictPort --open
if not errorlevel 1 exit /b 0
:failed
echo Could not start preview. Check Node.js and the port above.
pause
exit /b 1
