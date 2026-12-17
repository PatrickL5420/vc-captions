@echo off
title VoiceCaptions helper
cd /d "%~dp0"

rem The Windows release bundles Node.js in the "node" folder.
if exist "%~dp0node\node.exe" (
    "%~dp0node\node.exe" app.mjs
    goto done
)

rem Running from source: needs Node.js installed.
where node >nul 2>nul
if errorlevel 1 (
    echo Node.js isn't installed.
    echo Download the Windows release of the VoiceCaptions helper instead, or install Node.js from nodejs.org.
    pause
    exit /b 1
)
if not exist node_modules (
    echo Installing dependencies, this happens once...
    call npm install
)
node app.mjs

:done
if errorlevel 1 pause
