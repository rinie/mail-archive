const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Starts the JMAP server (and with it ingest + fetching) when you log in to
// Windows, via a Task Scheduler task for the current user:
//
//   npm run autostart -- install   create or update the task and start it now
//   npm run autostart -- remove    stop and delete the task
//   npm run autostart -- status    show whether the task exists and runs
//
// It runs as you, only while you are logged in, because the mail passwords
// are encrypted for your Windows user (DPAPI). conhost --headless keeps the
// console window hidden and runs start-jmap.cmd (conhost mangles quoted
// arguments, so the command line has none); output is appended to
// jmap-server.log in the repo. Needs node on the PATH.
// No time limit (Task Scheduler stops tasks after 72 h by default), and a
// crashed server is restarted every minute, up to 10 times.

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

const REMOVE = `
$t = Get-ScheduledTask -TaskName $env:MA_TASK -ErrorAction SilentlyContinue;
if (-not $t) { 'not installed' } else {
  Stop-ScheduledTask -TaskName $env:MA_TASK;
  Unregister-ScheduledTask -TaskName $env:MA_TASK -Confirm:$false;
  'removed' }`;

const STATUS = `
$t = Get-ScheduledTask -TaskName $env:MA_TASK -ErrorAction SilentlyContinue;
if (-not $t) { 'not installed' } else {
  $i = Get-ScheduledTaskInfo -TaskName $env:MA_TASK;
  "installed, state: $($t.State), last run: $($i.LastRunTime), " +
  "last result: $($i.LastTaskResult)" }`;

if (require.main === module) {
  const command = process.argv[2];
  const scripts = { install: INSTALL, remove: REMOVE, status: STATUS };
  if (!scripts[command]) {
    console.log('Usage: npm run autostart -- install | remove | status');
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
