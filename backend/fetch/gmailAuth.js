const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const config = require('../configLoader');
const { getSecret, setSecret } = require('./secrets');

// Google login for the Gmail import (gmailImport.js). Separate from the
// IMAP app password: it can add mail and labels, not read or delete mail.
//
//   npm run gmail:login -- <credentials.json>
//
// <credentials.json>: an OAuth client of type "Desktop app" from the Google
// Cloud console (Gmail API enabled). Prints a link; the user approves in the
// browser, which returns to a temporary server on 127.0.0.1. The client and
// the refresh token are kept together in the system password store, so the
// file isn't needed afterwards. The Google project must not be in "Testing"
// status: its refresh tokens expire after 7 days. A changed Google password
// also ends the login; then run the command again.

const SECRET_NAME = 'gmail-import';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.insert',
  'https://www.googleapis.com/auth/gmail.labels',
];
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const LOGIN_HINT = 'run `npm run gmail:login -- <credentials.json>`';

// The Gmail account mail is imported into: the one the archive fetches.
function gmailAccount() {
  const source = (config.sources || []).find((s) => s.gmail);
  if (!source) throw new Error('No Gmail source in the config');
  return source.user.toLowerCase();
}

async function requestToken(params, tokenUrl = TOKEN_URL) {
  const response = await fetch(tokenUrl, {
    method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(30000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const hint = body.error === 'invalid_grant' ? `; the login has expired, ${LOGIN_HINT}` : '';
    throw new Error(`Google login failed: ${body.error || response.status}${hint}`);
  }
  return body;
}

async function accessToken() {
  let stored;
  try {
    stored = JSON.parse(getSecret(SECRET_NAME));
  } catch {
    throw new Error(`No Google login for the Gmail import: ${LOGIN_HINT}`);
  }
  const body = await requestToken({
    grant_type: 'refresh_token',
    client_id: stored.clientId,
    client_secret: stored.clientSecret,
    refresh_token: stored.refreshToken,
  });
  return body.access_token;
}

// Waits for Google's redirect to the temporary server; resolves to the code.
function waitForCode(server, state) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Login timed out')), LOGIN_TIMEOUT_MS);
    server.on('request', (req, res) => {
      const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
      if (pathname !== '/' || searchParams.get('state') !== state) {
        res.writeHead(404).end();
        return;
      }
      clearTimeout(timer);
      const code = searchParams.get('code');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('Done. You can close this tab; the result is in the terminal.');
      if (code) resolve(code);
      else reject(new Error(`Google refused the login: ${searchParams.get('error')}`));
    });
  });
}

async function login(credentialsFile) {
  const client = JSON.parse(fs.readFileSync(credentialsFile, 'utf8')).installed;
  if (!client) throw new Error('Not an OAuth client of type "Desktop app"');
  const account = gmailAccount();
  const state = crypto.randomBytes(16).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const server = http.createServer();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const redirectUri = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: ['openid', 'email', ...GMAIL_SCOPES].join(' '),
      access_type: 'offline',
      prompt: 'consent',
      login_hint: account,
      state,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    console.log(`Open this link and approve access for ${account}:\n\n${url}\n`);
    const code = await waitForCode(server, state);
    const token = await requestToken({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    });
    // Straight from Google over TLS, so the ID token needs no signature check.
    const { email } = JSON.parse(Buffer.from(token.id_token.split('.')[1], 'base64url'));
    if (email.toLowerCase() !== account) {
      throw new Error(`Logged in as ${email}, but the archive's Gmail account is ${account}`);
    }
    const granted = token.scope.split(' ');
    if (!GMAIL_SCOPES.every((scope) => granted.includes(scope))) {
      throw new Error('Not every permission was ticked; run the login again');
    }
    if (!token.refresh_token) throw new Error('Google sent no refresh token');
    setSecret(SECRET_NAME, JSON.stringify({
      clientId: client.client_id,
      clientSecret: client.client_secret,
      refreshToken: token.refresh_token,
    }));
    console.log('Login stored in the system password store.');
  } finally {
    server.close();
  }
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.log('Usage: npm run gmail:login -- <credentials.json>');
    process.exitCode = 1;
  } else {
    login(file).catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { accessToken, requestToken };
