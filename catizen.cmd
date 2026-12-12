@echo off
rem CATIZEN launcher (Windows):  catizen demo | catizen d --fast | catizen (interactive shell, type / for commands)
setlocal
set "ROOT=%~dp0"
set "PY=%ROOT%.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=python"
set "PYTHONPATH=%ROOT%;%PYTHONPATH%"
"%PY%" -m catizen %*
exit /b %ERRORLEVEL%
