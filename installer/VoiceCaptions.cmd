@echo off
rem Starts the installed version of VoiceCaptions (named in current.txt).
title VoiceCaptions
setlocal
set "ROOT=%~dp0"
set /p VER=<"%ROOT%current.txt"
set "APP=%ROOT%versions\%VER%"
if not exist "%APP%\app.mjs" (
    echo VoiceCaptions %VER% is missing from "%APP%".
    echo Run the installer again to repair it.
    pause
    exit /b 1
)
"%APP%\node\node.exe" "%APP%\app.mjs" %*
if errorlevel 1 pause
