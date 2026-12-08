@echo off
rem Backs up the mail archive to a USB drive (or any folder) with robocopy.
rem
rem   backup.cmd                       to D:\rinie\mail-archive
rem   backup.cmd E:\rinie\mail-archive to another drive or folder
rem
rem The backup drive holds the backups of several family laptops, each
rem under its own folder: this laptop's is D:\rinie\.
rem
rem Copies archive\ (mirrored), backend\config.js and drafts\. The JMAP
rem server is stopped while robocopy runs, so a year file or recent.mbox
rem and its catalog are copied as one consistent state, and started again
rem afterwards, also when the copy fails. The passwords are not in these
rem folders: they are in Windows Credential Manager.
rem
rem /MIR makes the copy match exactly: mail deleted for good (recent.mbox)
rem is gone from the backup after the next run too. The backup keeps only
rem the latest state.

setlocal
set "REPO=%~dp0"
if "%REPO:~-1%"=="\" set "REPO=%REPO:~0,-1%"
set "TARGET=%~1"
if "%TARGET%"=="" set "TARGET=D:\rinie\mail-archive"
set "LOG=%TARGET%\backup.log"
set "RC=0"

rem Safety checks before anything is stopped or copied.
for %%D in ("%TARGET%") do set "DRIVE=%%~dD"
if not exist "%DRIVE%\" (
  echo Backup drive %DRIVE% not found: plug in the USB drive or pass a folder.
  exit /b 2
)
if not exist "%REPO%\archive\catalog.csv" (
  echo %REPO%\archive\catalog.csv is missing: refusing to mirror an empty archive.
  exit /b 2
)
for %%F in ("%REPO%\archive\catalog.csv") do if %%~zF LSS 1000000 (
  echo %REPO%\archive\catalog.csv is suspiciously small: refusing to mirror.
  exit /b 2
)
if not exist "%TARGET%" mkdir "%TARGET%"

echo === Mail archive backup to %TARGET% ===
echo %DATE% %TIME% backup to %TARGET% >> "%LOG%"

echo Stopping the mail-archive server...
pushd "%REPO%"
node backend\jmap\autostart.js stop
popd

set "OPTS=/R:1 /W:1 /NP /NDL /XF *.tmp recent.swap /LOG+:"%LOG%" /TEE"

echo Copying archive\ ...
robocopy "%REPO%\archive" "%TARGET%\archive" /MIR %OPTS%
if %ERRORLEVEL% GEQ 8 set "RC=1"

echo Copying backend\config.js ...
robocopy "%REPO%\backend" "%TARGET%\backend" config.js %OPTS%
if %ERRORLEVEL% GEQ 8 set "RC=1"

echo Copying drafts\ ...
if exist "%REPO%\drafts" (
  robocopy "%REPO%\drafts" "%TARGET%\drafts" /MIR %OPTS%
  if errorlevel 8 set "RC=1"
)

echo Starting the mail-archive server again...
pushd "%REPO%"
node backend\jmap\autostart.js restart
popd

if "%RC%"=="0" (
  echo Backup finished without errors. Log: %LOG%
  echo %DATE% %TIME% OK >> "%LOG%"
) else (
  echo BACKUP HAD ERRORS: see %LOG%
  echo %DATE% %TIME% FAILED >> "%LOG%"
)
exit /b %RC%
