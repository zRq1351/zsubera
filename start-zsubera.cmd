@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
cd /d "%~dp0"
if exist "zsubera\release\Zsubera-win32-x64\Zsubera.exe" (
  start "" "zsubera\release\Zsubera-win32-x64\Zsubera.exe"
) else (
  echo Zsubera portable build not found.
  echo Build it with: cd zsubera ^&^& npm run pack
  exit /b 1
)
