@echo off
setlocal
cd /d "%~dp0"

powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:8080/ | Out-Null); exit 0 } catch { exit 1 }"
if %errorlevel%==0 (
  start "" "http://localhost:8080/"
  exit /b 0
)

start "Vitrine Server" cmd /k "npm run dev"
powershell -NoProfile -Command "for ($i = 0; $i -lt 30; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:8080/ | Out-Null; break } catch { Start-Sleep -Milliseconds 500 } }"
start "" "http://localhost:8080/"
