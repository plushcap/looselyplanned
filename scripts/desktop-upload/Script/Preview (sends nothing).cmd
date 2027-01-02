@echo off
title Upload to Loosely Planned - preview
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0upload-to-loosely-planned.ps1" -Preview
echo.
pause
