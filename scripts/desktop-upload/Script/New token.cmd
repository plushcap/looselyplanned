@echo off
title Upload to Loosely Planned
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0upload-to-loosely-planned.ps1" -NewToken
echo.
pause
