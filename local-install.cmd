@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto NONODE
node "tools\local-install.js"
if errorlevel 1 pause
exit /b 0
:NONODE
echo [install] node.exe not found. Install Node.js first.
pause
exit /b 1
