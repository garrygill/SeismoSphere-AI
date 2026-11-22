@echo off
rem Starts Feura and opens it in your browser. Extra arguments are passed through,
rem for example:  run.bat --workspace C:\Users\you\projects\myrepo
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo Run scripts\setup.ps1 first.
  exit /b 1
)
".venv\Scripts\python.exe" -m feura serve %*
