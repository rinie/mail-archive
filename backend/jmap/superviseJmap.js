const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Keeps the JMAP server running. start-jmap.cmd (the logon task) runs this
// instead of the server itself: it starts backend\jmap\jmapServer.js, logs
// every exit with its code and time to jmap-server.log, and starts the
// server again a minute later.
//
// Why not a loop in the batch file: after a Ctrl+C (Windows sent one to the
// hidden console on 2026-12-09 at 18:58) cmd stops at "Terminate batch job
// (Y/N)?", which nobody can answer, so the server stayed down. This process
// ignores Ctrl+C and Ctrl+Break; the server still gets them, exits, and is
// restarted.
//
// npm run autostart -- stop finds the server by its backslashed path
// backend\jmap\jmapServer.js and ends it and its parent, this supervisor.

const repoDir = path.resolve(__dirname, '..', '..');
const logPath = path.join(repoDir, 'jmap-server.log');
const RESTART_MS = 60 * 1000;

function note(text) {
  fs.appendFileSync(logPath, `[autostart] ${text}\n`);
}

function start() {
  const out = fs.openSync(logPath, 'a');
  const child = spawn(process.execPath, ['backend\\jmap\\jmapServer.js'], {
    cwd: repoDir, stdio: ['ignore', out, out], windowsHide: true,
  });
  fs.closeSync(out);
  let done = false;
  const restart = (why) => {
    if (done) return;
    done = true;
    note(`${why} at ${new Date().toISOString()}; restarting in 60 s`);
    setTimeout(start, RESTART_MS);
  };
  child.on('error', (err) => restart(`server failed to start (${err.message})`));
  child.on('exit', (code, signal) => restart(`server exited with code ${code ?? signal}`));
}

if (require.main === module) {
  process.on('SIGINT', () => note(`Ctrl+C received at ${new Date().toISOString()}`));
  process.on('SIGBREAK', () => note(`Ctrl+Break received at ${new Date().toISOString()}`));
  // Its own output goes nowhere (hidden console): put a crash in the log.
  process.on('uncaughtException', (err) => {
    note(`supervisor crashed at ${new Date().toISOString()}: ${err.stack || err}`);
    process.exitCode = 1;
    throw err;
  });
  note(`supervisor started at ${new Date().toISOString()}`);
  start();
}
