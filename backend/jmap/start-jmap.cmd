@echo off
rem Started by the "mail-archive JMAP server" logon task (npm run autostart).
rem Runs the JMAP server from the repo root, appending output to jmap-server.log.
rem When the server exits by itself, the exit code and time are logged and it
rem is started again after a minute (Task Scheduler's restart setting only
rem covers a task that fails to start, not a server that stops later).
rem npm run autostart -- stop ends this cmd too, so stopping still works.
cd /d "%~dp0..\.."
:run
node backend\jmap\jmapServer.js >> jmap-server.log 2>&1
echo [autostart] server exited with code %ERRORLEVEL% on %DATE% %TIME%; restarting in 60 s>> jmap-server.log
ping -n 61 127.0.0.1 >nul
goto run
