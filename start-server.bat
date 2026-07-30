@echo off
title WO Dashboard Server
cd /d "C:\Users\User\Desktop\Real Time Report - Copy"
if not exist logs mkdir logs
echo Starting WO Dashboard Server...
echo Dashboard: http://localhost:3000
echo Close this window to stop the server.
echo.
node server.js
pause
