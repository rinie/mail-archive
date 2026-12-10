@echo off
rem Started by the "mail-archive JMAP server" logon task (npm run autostart).
rem Runs the server supervisor from the repo root: it starts the JMAP server,
rem logs every exit (code and time) to jmap-server.log and restarts it after
rem a minute. It writes the log itself: a cmd redirect would lock the file.
rem The loop lives in Node, not here, because after a Ctrl+C a batch file
rem stops at "Terminate batch job (Y/N)?" in a hidden window.
cd /d "%~dp0..\.."
node backend\jmap\superviseJmap.js
