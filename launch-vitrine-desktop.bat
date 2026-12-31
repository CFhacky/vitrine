@echo off
setlocal
cd /d "%~dp0" || goto failed
set "VITRINE_ELECTRON=%LOCALAPPDATA%\vitrine-tools\electron\node_modules\electron\dist\electron.exe"
if not exist "%VITRINE_ELECTRON%" (
  echo Electron executable not found at:
  echo   %VITRINE_ELECTRON%
  echo Set VITRINE_ELECTRON or install Electron there before running.
  pause
  exit /b 1
)
set "VITRINE_DESKTOP_OUT=%LOCALAPPDATA%\VitrineDesktopPreview\app"
set "VITRINE_DESKTOP_PROFILE=%LOCALAPPDATA%\VitrineDesktopPreview\profile"
echo Building and launching Vitrine Desktop Preview (isolated profile)...
node scripts\desktop-app.mjs --out "%VITRINE_DESKTOP_OUT%" --profile "%VITRINE_DESKTOP_PROFILE%" --electron "%VITRINE_ELECTRON%"
if not errorlevel 1 exit /b 0
:failed
echo Could not start Vitrine Desktop Preview.
pause
exit /b 1
