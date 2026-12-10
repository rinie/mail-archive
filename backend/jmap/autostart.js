const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Starts the JMAP server (and with it ingest + fetching) when you log in to
// Windows, via a Task Scheduler task for the current user:
//
//   npm run autostart -- install   create or update the task and start it now
//   npm run autostart -- stop      stop the server (until restart or next logon)
//   npm run autostart -- restart   stop it and start it again
//   npm run autostart -- remove    stop the server and delete the task
//   npm run autostart -- status    show the task and whether the server runs
//
// It runs as you, only while you are logged in, because the mail passwords
// are encrypted for your Windows user (DPAPI). conhost --headless keeps the
// console window hidden and runs start-jmap.cmd (conhost mangles quoted
// arguments, so the command line has none); output is appended to
// jmap-server.log in the repo. Needs node on the PATH.
// No time limit (Task Scheduler stops tasks after 72 h by default). The
// task's restart setting only covers a task that fails to start; a server
// that exits later is restarted after a minute by superviseJmap.js (run by
// start-jmap.cmd), which logs the exit code and time and ignores Ctrl+C.
//
// Stop-ScheduledTask alone only ends conhost: the cmd and node processes
// below it keep running (and keep mail.duckdb locked). So stopping also
// ends the server processes, recognised by the backslashed path
// backendjmapjmapServer.js that only start-jmap.cmd uses (a manual
// `npm run jmap` runs backend/jmap/jmapServer.js and is left alone).

const TASK_NAME = 'mail-archive JMAP server';
const repoDir = path.resolve(__dirname, '..', '..');

function powershell(script, env = {}) {
  const args = ['-NoProfile', '-NonInteractive', '-Command', script];
  const result = spawnSync('powershell.exe', args, {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'PowerShell failed').trim());
  }
  return result.stdout.trim();
}

// Values travel as environment variables, never spliced into the script.
const env = {
  MA_TASK: TASK_NAME,
  MA_REPO: repoDir,
};

const INSTALL = `
$me = "$env:USERDOMAIN\\$env:USERNAME";
$arg = '--headless cmd.exe /d /c backend\\jmap\\start-jmap.cmd';
$a = @{ Execute = 'conhost.exe'; Argument = $arg; WorkingDirectory = $env:MA_REPO };
$action = New-ScheduledTaskAction @a;
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me;
$s = @{ ExecutionTimeLimit = [TimeSpan]::Zero; RestartCount = 10;
  RestartInterval = (New-TimeSpan -Minutes 1); MultipleInstances = 'IgnoreNew';
  AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true };
$settings = New-ScheduledTaskSettingsSet @s;
$p = @{ UserId = $me; LogonType = 'Interactive'; RunLevel = 'Limited' };
$principal = New-ScheduledTaskPrincipal @p;
$r = @{ TaskName = $env:MA_TASK; Action = $action; Trigger = $trigger;
  Settings = $settings; Principal = $principal; Force = $true };
Register-ScheduledTask @r | Out-Null;
Start-ScheduledTask -TaskName $env:MA_TASK;
'installed and started'`;

// Defines Stop-Server: ends the task and the server processes it started.
const STOP_FN = `
function Stop-Server {
  Stop-ScheduledTask -TaskName $env:MA_TASK -ErrorAction SilentlyContinue;
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*backend\\jmap\\jmapServer.js*' });
  foreach ($p in $procs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue;
    Stop-Process -Id $p.ParentProcessId -Force -ErrorAction SilentlyContinue }
  $procs.Count }`;

const RUNNING_FN = `
function Get-ServerPids {
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*backend\\jmap\\jmapServer.js*' } |
    ForEach-Object { $_.ProcessId }) }`;

const STOP = `${STOP_FN}
$n = Stop-Server; "stopped ($n server process(es) ended)"`;

const RESTART = `${STOP_FN}
$n = Stop-Server; Start-Sleep -Seconds 2;
Start-ScheduledTask -TaskName $env:MA_TASK;
"restarted ($n old server process(es) ended)"`;

const REMOVE = `${STOP_FN}
$t = Get-ScheduledTask -TaskName $env:MA_TASK -ErrorAction SilentlyContinue;
if (-not $t) { 'not installed' } else {
  Stop-Server | Out-Null;
  Unregister-ScheduledTask -TaskName $env:MA_TASK -Confirm:$false;
  'removed' }`;

const STATUS = `${RUNNING_FN}
$t = Get-ScheduledTask -TaskName $env:MA_TASK -ErrorAction SilentlyContinue;
if (-not $t) { 'not installed' } else {
  $i = Get-ScheduledTaskInfo -TaskName $env:MA_TASK;
  $pids = Get-ServerPids;
  $srv = if ($pids.Count) { "running (pid $($pids -join ', '))" } else { 'not running' };
  "installed; server $srv; last started: $($i.LastRunTime)" }`;

if (require.main === module) {
  const command = process.argv[2];
  const scripts = {
    install: INSTALL, stop: STOP, restart: RESTART, remove: REMOVE, status: STATUS,
  };
  if (!scripts[command]) {
    console.log('Usage: npm run autostart -- install | stop | restart | remove | status');
    process.exitCode = 1;
  } else {
    try {
      console.log(`${TASK_NAME}: ${powershell(scripts[command], env)}`);
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
  }
}

module.exports = { TASK_NAME };
