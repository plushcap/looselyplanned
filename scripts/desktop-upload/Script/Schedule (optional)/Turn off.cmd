@echo off
title Upload to Loosely Planned
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\upload-to-loosely-planned.ps1" -Schedule Off
echo.
pause
