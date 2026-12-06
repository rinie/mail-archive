const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const config = require('../configLoader');

// Mail account passwords, encrypted with Windows DPAPI for the current
// Windows user (PowerShell's ConvertFrom-SecureString without a key), one
// file per name in config.secretsDir. Only this Windows account on this
// computer can decrypt them; no password ever sits in a config file.
//
//   npm run secret -- set <name>     asks for the password (hidden input)
//   npm run secret -- check <name>   says whether it is stored and readable
//
// A source in the config names its secret with `passwordSecret`.

const NAME_RE = /^[A-Za-z0-9._-]+$/;

function secretsDir() {
  return config.secretsDir || path.join(__dirname, '..', '..', 'secrets');
}

function secretPath(name) {
  if (!NAME_RE.test(name)) {
    throw new Error(`Invalid secret name "${name}" (letters, digits, . _ - only)`);
  }
  return path.join(secretsDir(), `${name}.dpapi`);
}

// Set-Content ends the file with a newline, which ConvertTo-SecureString
// rejects ("input string was not in a correct format"), so trim it.
const READ_SCRIPT = '$s = (Get-Content -Raw -LiteralPath $env:MAIL_ARCHIVE_SECRET_FILE).Trim() '
  + '| ConvertTo-SecureString; '
  + '[Runtime.InteropServices.Marshal]::PtrToStringBSTR('
  + '[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))';

function getSecret(name) {
  const file = secretPath(name);
  if (!fs.existsSync(file)) {
    throw new Error(`No stored password "${name}": run \`npm run secret -- set ${name}\``);
  }
  const args = ['-NoProfile', '-NonInteractive', '-Command', READ_SCRIPT];
  return execFileSync('powershell.exe', args, {
    env: { ...process.env, MAIL_ARCHIVE_SECRET_FILE: file },
    encoding: 'utf8',
    windowsHide: true,
  }).replace(/\r?\n$/, '');
}

// Password for a source: `passwordSecret` (DPAPI, the normal case) or a
// plain `password` (only for local test servers with test credentials).
function sourcePassword(source) {
  if (source.passwordSecret) return getSecret(source.passwordSecret);
  if (typeof source.password === 'string') return source.password;
  throw new Error(`Source ${source.id} has no passwordSecret`);
}

function setSecretInteractively(name) {
  const file = secretPath(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const script = `$s = Read-Host -AsSecureString 'Password for ${name}'; `
    + 'ConvertFrom-SecureString $s | Set-Content -LiteralPath $env:MAIL_ARCHIVE_SECRET_FILE';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    env: { ...process.env, MAIL_ARCHIVE_SECRET_FILE: file },
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error('Storing the password failed');
  console.log(`Stored "${name}" (encrypted for this Windows user) in ${file}`);
}

if (require.main === module) {
  const [command, name] = process.argv.slice(2);
  try {
    if (command === 'set' && name) {
      setSecretInteractively(name);
    } else if (command === 'check' && name) {
      const ok = getSecret(name).length > 0;
      console.log(ok ? `"${name}" is stored and readable.` : `"${name}" is empty.`);
    } else {
      console.log('Usage: npm run secret -- set <name> | check <name>');
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = { getSecret, sourcePassword, secretPath };
