@echo off
rem Starts the installed version of VoiceCaptions (named in current.txt).
rem If that version fails to start (right after an update, say), goes back to the
rem last version that worked (named in good.txt) and remembers the bad one.
title VoiceCaptions
setlocal
set "ROOT=%~dp0"
set "VER="
set "GOOD="
set /p VER=<"%ROOT%current.txt"
if exist "%ROOT%good.txt" set /p GOOD=<"%ROOT%good.txt"

call :run "%VER%" %*
rem 0: running (or already was). 2: couldn't start for a reason a rollback won't fix.
if not errorlevel 1 exit /b 0
if errorlevel 2 goto failed
if "%GOOD%"=="" goto failed
if "%GOOD%"=="%VER%" goto failed
if not exist "%ROOT%versions\%GOOD%\app.mjs" goto failed

echo VoiceCaptions %VER% didn't start. Going back to %GOOD%.
>"%ROOT%bad.txt" echo %VER%
>"%ROOT%current.txt" echo %GOOD%
call :run "%GOOD%" %*
if not errorlevel 1 exit /b 0

:failed
echo.
echo VoiceCaptions didn't start. The log is in %APPDATA%\VoiceCaptions\logs.
rem Started without a window (VoiceCaptions.exe, the plugin, a restart): nothing to keep open.
if not defined VC_CAPTIONS_HIDDEN pause
exit /b 1

:run
set "APP=%ROOT%versions\%~1"
if not exist "%APP%\app.mjs" exit /b 1
rem --detach: start in the background with a tray icon, then this window closes.
"%APP%\node\node.exe" "%APP%\app.mjs" --detach %2 %3 %4 %5 %6 %7 %8 %9
exit /b %errorlevel%
