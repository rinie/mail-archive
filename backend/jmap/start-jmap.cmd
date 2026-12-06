@echo off
rem Started by the "mail-archive JMAP server" logon task (npm run autostart).
rem Runs the JMAP server from the repo root, appending output to jmap-server.log.
cd /d "%~dp0..\.."
node backend\jmap\jmapServer.js >> jmap-server.log 2>&1
