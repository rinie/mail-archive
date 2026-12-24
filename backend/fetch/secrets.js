const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Entry } = require('@napi-rs/keyring');
const config = require('../configLoader');

// Passwords live in the operating system's own password store, never in a
// config file: Windows Credential Manager, the macOS Keychain, or the Linux
// Secret Service (GNOME Keyring / KWallet), through @napi-rs/keyring. Each
// one is an entry with service config.secretsService ('mail-archive') and
// the secret's name as account, readable only by the user who stored it.
//
//   npm run secret -- set <name>      asks for the password (hidden input)
//   npm run secret -- check <name>    says whether it is stored and readable
//   npm run secret -- delete <name>   removes it from the password store
//   npm run secret -- migrate         moves the old DPAPI files (secrets/*.dpapi)
//                                     into the password store, without showing them
//
// A source in the config names its secret with `passwordSecret`; the JMAP
// login can use `jmapPasswordSecret` instead of a plain `jmapPassword`.
//
// Before the password store, secrets were Windows DPAPI files in
// config.secretsDir; those are still read as a fallback until migrated.

const NAME_RE = /^[A-Za-z0-9._-]+$/;

function service() {
  return config.secretsService || 'mail-archive';
}

function checkName(name) {
  if (!NAME_RE.test(name)) {
    throw new Error(`Invalid secret name "${name}" (letters, digits, . _ - only)`);
  }
}

function entry(name) {
  checkName(name);
  return new Entry(service(), name);
}

// ---- legacy DPAPI files (Windows only) ----

function secretsDir() {
  return config.secretsDir || path.join(__dirname, '..', '..', 'secrets');
}

function dpapiPath(name) {
  checkName(name);
  return path.join(secretsDir(), `${name}.dpapi`);
}

// Set-Content ends the file with a newline, which ConvertTo-SecureString
// rejects ("input string was not in a correct format"), so trim it.
const DPAPI_READ_SCRIPT = '$s = (Get-Content -Raw -LiteralPath $env:MAIL_ARCHIVE_SECRET_FILE)'
  + '.Trim() | ConvertTo-SecureString; '
  + '[Runtime.InteropServices.Marshal]::PtrToStringBSTR('
  + '[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))';

function readDpapi(file) {
  const args = ['-NoProfile', '-NonInteractive', '-Command', DPAPI_READ_SCRIPT];
  return execFileSync('powershell.exe', args, {
    env: { ...process.env, MAIL_ARCHIVE_SECRET_FILE: file },
    encoding: 'utf8',
    windowsHide: true,
  }).replace(/\r?\n$/, '');
}

// ---- secrets ----

function getSecret(name) {
  const stored = entry(name).getPassword();
  if (stored !== null && stored !== undefined) return stored;
  const legacy = process.platform === 'win32' ? dpapiPath(name) : null;
  if (legacy && fs.existsSync(legacy)) return readDpapi(legacy);
  throw new Error(`No stored password "${name}": run \`npm run secret -- set ${name}\``);
}

// Password for a source: `passwordSecret` (the normal case) or a plain
// `password` (only for local test servers with test credentials).
function sourcePassword(source) {
  if (source.passwordSecret) return getSecret(source.passwordSecret);
  if (typeof source.password === 'string') return source.password;
  throw new Error(`Source ${source.id} has no passwordSecret`);
}

// The JMAP login password: config.jmapPasswordSecret, else config.jmapPassword.
function jmapPassword() {
  if (config.jmapPasswordSecret) return getSecret(config.jmapPasswordSecret);
  return config.jmapPassword;
}

// Reads a line without echoing it (stars instead) on a terminal; a plain
// line when stdin is piped.
function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    stdout.write(prompt);
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk) => {
        data += chunk;
      });
      stdin.on('end', () => resolve(data.split(/\r?\n/)[0]));
      return;
    }
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk) => {
      Array.from(chunk).forEach((ch) => {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          resolve(value);
        } else if (ch === '\u0003') { // Ctrl+C
          stdin.setRawMode(false);
          stdout.write('\n');
          reject(new Error('Cancelled'));
        } else if (ch === '\u0008' || ch === '\u007f') { // Backspace
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
        } else if (ch >= ' ') {
          value += ch;
          stdout.write('*');
        }
      });
    };
    stdin.on('data', onData);
  });
}

function setSecret(name, value) {
  entry(name).setPassword(value);
}

async function setSecretInteractively(name) {
  const password = await readHidden(`Password for ${name}: `);
  if (!password) throw new Error('Empty password; nothing stored');
  setSecret(name, password);
  console.log(`Stored "${name}" in the system password store (service "${service()}").`);
}

// Moves every secrets/<name>.dpapi into the password store; a file is
// renamed to .dpapi.migrated once the stored copy reads back identically.
function migrateDpapi() {
  if (process.platform !== 'win32') throw new Error('DPAPI files only exist on Windows');
  const dir = secretsDir();
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.dpapi')) : [];
  if (files.length === 0) {
    console.log(`No DPAPI files in ${dir}; nothing to migrate.`);
    return;
  }
  files.forEach((file) => {
    const name = file.slice(0, -'.dpapi'.length);
    const full = path.join(dir, file);
    const password = readDpapi(full);
    entry(name).setPassword(password);
    if (entry(name).getPassword() !== password) {
      throw new Error(`"${name}": the stored copy doesn't match; the DPAPI file is kept`);
    }
    fs.renameSync(full, `${full}.migrated`);
    console.log(`"${name}": moved to the system password store (old file: ${file}.migrated)`);
  });
}

async function main() {
  const [command, name] = process.argv.slice(2);
  if (command === 'set' && name) {
    await setSecretInteractively(name);
  } else if (command === 'check' && name) {
    const where = entry(name).getPassword() !== null ? 'the system password store' : 'a DPAPI file';
    const ok = getSecret(name).length > 0;
    console.log(ok ? `"${name}" is stored (in ${where}) and readable.` : `"${name}" is empty.`);
  } else if (command === 'delete' && name) {
    const removed = entry(name).deletePassword();
    console.log(removed ? `Removed "${name}".` : `"${name}" was not in the password store.`);
  } else if (command === 'migrate') {
    migrateDpapi();
  } else {
    console.log('Usage: npm run secret -- set <name> | check <name> | delete <name> | migrate');
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  getSecret, setSecret, sourcePassword, jmapPassword, dpapiPath,
};
