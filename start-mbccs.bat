@echo off
cd /d "C:\Users\User\Desktop\Real Time Report - Copy"
if not exist logs mkdir logs
echo [%date% %time%] Starting MBCCS Dashboard on port 3001 >> logs\mbccs.log
echo.
echo ┌─────────────────────────────────────────────────┐
echo │  MBCCS Dashboard starting on port 3001         │
echo │  http://localhost:3001                          │
echo │  Close this window to stop the server           │
echo └─────────────────────────────────────────────────┘
echo.
node mbccs-server.js
pause
