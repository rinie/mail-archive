const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const config = require('../configLoader');
const { loadJmapStore } = require('./jmapStore');
const { runIngest } = require('../ingest/runIngest');
const { runFetchers } = require('../fetch/runFetch');
const archiveStore = require('../ingest/archiveStore');
const { withArchiveLock } = require('../ingest/archiveLock');
const draftStore = require('./draftStore');
const { sendingSources } = require('./submission');
const { jmapPassword } = require('../fetch/secrets');

// The login password, read once at startup (jmapPasswordSecret from the
// system password store, or a plain jmapPassword).
let loginPassword = null;
const {
  ACCOUNT_ID, MethodError, METHODS, resolveBlob,
} = require('./jmapMethods');

// Minimal JMAP server for the Bulwark spike (see CONTEXT.md). Serves:
//   GET  /.well-known/jmap            session (Basic auth)
//   POST /jmap/api                    method calls, with back-references
//   GET  /jmap/download/{acc}/{blob}/{name}?accept=type
//   POST /jmap/upload/{acc}/           attachments for drafts (drafts/uploads)
//   GET  /jmap/eventsource            push channel (pings only)
//   GET  /config.json                 Bulwark Lite runtime config
//   GET  /*                           Bulwark Lite static files (config.bulwarkDir)
// It also runs ingest itself (at startup, then every ingestIntervalSeconds):
// DuckDB locks mail.duckdb across processes, so ingest has to live in the
// same process as the server that reads the index. New mail then shows up
// in the client by itself (EventSource push after each run).
// Bound to 127.0.0.1 only. Every method call is logged to jmap_calls.log
// and tallied in jmap_methods_seen.json under config.jmapLogDir.
//
//   node backend/jmap/jmapServer.js        (npm run jmap)

const MAX_CALLS_IN_REQUEST = 64;
// Uploads are attachments for mail sent over SMTP; Cloud86 takes 25 MB.
const MAX_UPLOAD_BYTES = 25000000;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const logDir = config.jmapLogDir || path.join(config.archiveDir, '..');
const callLogPath = path.join(logDir, 'jmap_calls.log');
const tallyPath = path.join(logDir, 'jmap_methods_seen.json');
const tally = fs.existsSync(tallyPath)
  ? JSON.parse(fs.readFileSync(tallyPath, 'utf8')) : { ok: {}, error: {} };

function logCall(name, args, outcome) {
  const summary = {
    t: new Date().toISOString(),
    method: name,
    args: Object.keys(args || {}).filter((key) => key !== 'accountId'),
    ...(args && args.properties ? { properties: args.properties } : {}),
    ...(args && args.filter ? { filter: args.filter } : {}),
    outcome,
  };
  fs.appendFileSync(callLogPath, `${JSON.stringify(summary)}\n`);
  const bucket = outcome === 'ok' ? tally.ok : tally.error;
  const key = outcome === 'ok' ? name : `${name} -> ${outcome}`;
  bucket[key] = (bucket[key] || 0) + 1;
  fs.writeFileSync(tallyPath, `${JSON.stringify(tally, null, 2)}\n`);
  if (outcome !== 'ok') console.log(`  ${name}: ${outcome}`);
}

function send(res, status, body, headers = {}) {
  const isBuffer = Buffer.isBuffer(body);
  const payload = isBuffer || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuffer || typeof body === 'string'
      ? 'text/plain; charset=utf-8' : 'application/json',
    ...headers,
  });
  res.end(payload);
}

function corsHeaders(req) {
  return {
    'Access-Control-Allow-Origin': req.headers.origin || '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Expose-Headers': 'Retry-After, Content-Type',
    Vary: 'Origin',
  };
}

function isAuthorized(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return decoded.slice(0, colon) === config.jmapUser
    && loginPassword !== null && decoded.slice(colon + 1) === loginPassword;
}

function baseUrl(req) {
  return `http://${req.headers.host}`;
}

const SUBMISSION = 'urn:ietf:params:jmap:submission';

function sessionObject(req, store) {
  const base = baseUrl(req);
  // Sending is offered only when an account has identity + smtp settings.
  const canSend = sendingSources().length > 0;
  return {
    capabilities: {
      'urn:ietf:params:jmap:core': {
        maxSizeUpload: MAX_UPLOAD_BYTES,
        maxConcurrentUpload: 1,
        maxSizeRequest: 10000000,
        maxConcurrentRequests: 8,
        maxCallsInRequest: MAX_CALLS_IN_REQUEST,
        maxObjectsInGet: 500,
        maxObjectsInSet: 500,
        collationAlgorithms: ['i;ascii-casemap', 'i;unicode-casemap'],
      },
      'urn:ietf:params:jmap:mail': {},
      ...(canSend ? { [SUBMISSION]: {} } : {}),
    },
    accounts: {
      [ACCOUNT_ID]: {
        name: config.jmapUser,
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities: {
          'urn:ietf:params:jmap:mail': {
            maxMailboxesPerEmail: null,
            maxMailboxDepth: 10,
            maxSizeMailboxName: 255,
            maxSizeAttachmentsPerEmail: 50000000,
            emailQuerySortOptions: ['receivedAt', 'sentAt', 'size', 'from', 'to', 'subject'],
            mayCreateTopLevelMailbox: false,
          },
          ...(canSend ? {
            [SUBMISSION]: { maxDelayedSend: 0, submissionExtensions: {} },
          } : {}),
        },
      },
    },
    primaryAccounts: {
      'urn:ietf:params:jmap:core': ACCOUNT_ID,
      'urn:ietf:params:jmap:mail': ACCOUNT_ID,
      ...(canSend ? { [SUBMISSION]: ACCOUNT_ID } : {}),
    },
    username: config.jmapUser,
    apiUrl: `${base}/jmap/api`,
    downloadUrl: `${base}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
    uploadUrl: `${base}/jmap/upload/{accountId}/`,
    eventSourceUrl: `${base}/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
    state: store.state,
  };
}

// RFC 6901 pointer with JMAP's "*" extension (RFC 8620 section 3.7).
function evaluatePointer(value, pointer) {
  const tokens = pointer.split('/').slice(1).map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
  const walk = (current, rest) => {
    if (rest.length === 0) return current;
    const [token, ...tail] = rest;
    if (token === '*') {
      if (!Array.isArray(current)) throw new MethodError('invalidResultReference');
      return current.flatMap((item) => {
        const result = walk(item, tail);
        return Array.isArray(result) ? result : [result];
      });
    }
    if (current === null || typeof current !== 'object' || !(token in current)) {
      throw new MethodError('invalidResultReference', `No ${token} in result`);
    }
    return walk(current[token], tail);
  };
  return walk(value, tokens);
}

function resolveReferences(args, responses) {
  const resolved = {};
  Object.entries(args || {}).forEach(([key, value]) => {
    if (!key.startsWith('#')) {
      resolved[key] = value;
      return;
    }
    const source = responses
      .find(([name, , callId]) => callId === value.resultOf && name === value.name);
    if (!source) throw new MethodError('invalidResultReference', `No result for ${value.resultOf}`);
    resolved[key.slice(1)] = evaluatePointer(source[1], value.path);
  });
  return resolved;
}

async function handleApi(req, res, store) {
  let body = '';
  // eslint-disable-next-line no-restricted-syntax
  for await (const chunk of req) body += chunk;
  let request;
  try {
    request = JSON.parse(body);
  } catch {
    send(res, 400, { type: 'urn:ietf:params:jmap:error:notJSON', status: 400 }, corsHeaders(req));
    return;
  }
  if (!Array.isArray(request.methodCalls) || request.methodCalls.length > MAX_CALLS_IN_REQUEST) {
    const error = { type: 'urn:ietf:params:jmap:error:notRequest', status: 400 };
    send(res, 400, error, corsHeaders(req));
    return;
  }

  // Label changes ingest made since the last request (Thunderbird moves or
  // deletions while the server runs) become visible here.
  store.refreshLabelsIfChanged();

  const responses = [];
  // Creation ids ("#draft") shared by the calls of one request, and extra
  // responses a method adds (EmailSubmission/set's implicit Email/set).
  const ctx = { createdIds: {}, extraResponses: [], methods: METHODS };
  // eslint-disable-next-line no-restricted-syntax
  for (const [name, args, callId] of request.methodCalls) {
    const method = METHODS[name];
    try {
      if (!method) throw new MethodError('unknownMethod', `${name} is not implemented`);
      const resolved = resolveReferences(args, responses);
      ctx.extraResponses = [];
      // eslint-disable-next-line no-await-in-loop
      const result = await method(store, resolved, ctx);
      responses.push([name, result, callId]);
      ctx.extraResponses.forEach(([extraName, extra]) => {
        responses.push([extraName, extra, callId]);
      });
      logCall(name, resolved, 'ok');
    } catch (err) {
      const type = err instanceof MethodError ? err.type : 'serverFail';
      responses.push(['error', { type, description: err.message }, callId]);
      logCall(name, args, type);
      if (!(err instanceof MethodError)) console.error(err);
    }
  }
  send(res, 200, { methodResponses: responses, sessionState: store.state }, corsHeaders(req));
}

async function handleDownload(req, res, store, url) {
  const [, , , accountId, blobId, name] = url.pathname.split('/').map(decodeURIComponent);
  const blob = accountId === ACCOUNT_ID ? await resolveBlob(store, blobId) : null;
  if (!blob) {
    send(res, 404, 'Blob not found', corsHeaders(req));
    return;
  }
  const accept = url.searchParams.get('accept') || 'application/octet-stream';
  const data = blob.content;
  send(res, 200, data, {
    ...corsHeaders(req),
    'Content-Type': accept,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name || 'download')}`,
    'Cache-Control': 'private, immutable, max-age=31536000',
  });
}

async function handleUpload(req, res, url) {
  const accountId = decodeURIComponent(url.pathname.split('/')[3] || '');
  if (accountId !== ACCOUNT_ID) {
    send(res, 404, { type: 'urn:ietf:params:jmap:error:notFound', status: 404 }, corsHeaders(req));
    return;
  }
  const chunks = [];
  let size = 0;
  // eslint-disable-next-line no-restricted-syntax
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_UPLOAD_BYTES) {
      const error = { type: 'urn:ietf:params:jmap:error:limit', limit: 'maxSizeUpload' };
      send(res, 413, error, corsHeaders(req));
      return;
    }
    chunks.push(chunk);
  }
  const type = (req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
  const saved = draftStore.saveUpload(Buffer.concat(chunks), type);
  send(res, 201, { accountId, ...saved }, corsHeaders(req));
}

function handleEventSource(req, res, url, store) {
  const ping = Math.max(Number(url.searchParams.get('ping')) || 0, 0);
  res.writeHead(200, {
    ...corsHeaders(req),
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const pushState = () => {
    const { state } = store;
    const changed = { [ACCOUNT_ID]: { Email: state, Mailbox: state, Thread: state } };
    res.write(`event: state\ndata: ${JSON.stringify({ '@type': 'StateChange', changed })}\n\n`);
  };
  pushState();
  let lastVersion = store.version;
  const timer = setInterval(() => {
    if (store.version !== lastVersion) {
      lastVersion = store.version;
      pushState();
    } else if (ping > 0) {
      res.write(`event: ping\ndata: ${JSON.stringify({ interval: ping })}\n\n`);
    }
  }, Math.max(ping, 5) * 1000);
  req.on('close', () => clearInterval(timer));
}

function liteConfig(req) {
  const bundled = path.join(config.bulwarkDir || '', 'config.json');
  const base = config.bulwarkDir && fs.existsSync(bundled)
    ? JSON.parse(fs.readFileSync(bundled, 'utf8')) : {};
  return {
    ...base,
    jmapServerUrl: baseUrl(req),
    appName: 'Mail archive',
    allowCustomJmapEndpoint: false,
    rememberMeEnabled: false,
    // true hard-blocks remote images in mail (no "show" button). Default
    // false: Bulwark still blocks them until you load them per message or
    // trust the sender. Push relays and plugins are not used here anyway.
    noThirdPartyTraffic: config.bulwarkNoThirdPartyTraffic === true,
    demoMode: false,
  };
}

// Static files of the Bulwark Lite export, never outside bulwarkDir.
function serveStatic(req, res, url) {
  const root = config.bulwarkDir ? path.resolve(config.bulwarkDir) : null;
  if (!root || !fs.existsSync(root)) {
    send(res, 404, 'Bulwark Lite is not installed (set bulwarkDir in the config).');
    return;
  }
  // Same routing as the bundle's Caddyfile.example: the path itself, its
  // index.html, then the shell of a /<locale>/<surface>/... deep link,
  // otherwise 404.html (which replays parked deep links) with status 404.
  const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const surface = /^([a-zA-Z-]+)\/(mail|calendar|contacts|files|settings)(\/.*)?$/.exec(relative);
  const candidates = [relative, path.join(relative, 'index.html')];
  if (surface) candidates.push(path.join(surface[1], surface[2], 'index.html'));
  const isServable = (file) => file.startsWith(root + path.sep)
    && fs.existsSync(file) && fs.statSync(file).isFile();
  const found = candidates.map((candidate) => path.resolve(root, candidate)).find(isServable);
  const notFoundPage = path.join(root, '404.html');
  const file = found || (fs.existsSync(notFoundPage) ? notFoundPage : null);
  if (!file) {
    send(res, 404, 'Not found');
    return;
  }
  res.writeHead(found ? 200 : 404, {
    'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
  });
  fs.createReadStream(file).pipe(res);
}

const DEFAULT_INGEST_INTERVAL_SECONDS = 300;

// Periodic ingest inside the server: Thunderbird's folders -> index +
// archive, then the configured fetch sources (POP3/IMAP accounts), then the
// JMAP view catches up. Runs never overlap.
function startIngestLoop(store) {
  const intervalSeconds = config.ingestIntervalSeconds ?? DEFAULT_INGEST_INTERVAL_SECONDS;
  if (intervalSeconds <= 0) {
    console.log('Ingest inside the server is off (ingestIntervalSeconds <= 0).');
    return;
  }
  if (!archiveStore.isInitialized()) {
    console.log('Archive not initialized (npm run archive:init); ingest inside the server is off.');
    return;
  }
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    const started = Date.now();
    try {
      // Under the archive lock: sending archives the sent copy the same way.
      const { totals, fetched, added } = await withArchiveLock(async () => {
        const ingested = await runIngest({ quiet: true });
        // Then the accounts this project fetches itself (config.sources).
        const fetchTotals = await runFetchers({
          quiet: true,
          applyKeywords: (changes) => store.applySourceKeywords(changes),
          onArchiveRewrite: () => store.syncLocations(),
        });
        return { totals: ingested, fetched: fetchTotals, added: await store.syncFromArchive() };
      });
      if (totals.parsed > 0 || added > 0 || totals.changes.length > 0 || totals.deferred > 0
        || fetched.fetched > 0) {
        console.log(
          `[ingest] ${totals.parsed} parsed, ${totals.archived} archived, `
          + `${added} new in the client, `
          + `${totals.changes.length} Thunderbird change(s), ${totals.deferred} deferred `
          + `(${((Date.now() - started) / 1000).toFixed(1)} s)`,
        );
      }
    } catch (err) {
      console.error('[ingest] failed:', err);
    } finally {
      running = false;
    }
  };
  tick();
  setInterval(tick, intervalSeconds * 1000);
  console.log(`Ingest runs inside the server every ${intervalSeconds} s.`);
}

async function main() {
  loginPassword = jmapPassword() || null;
  if (!config.jmapUser || !loginPassword) {
    throw new Error('Set jmapUser and jmapPasswordSecret (or jmapPassword) in the config '
      + 'before starting the JMAP server.');
  }
  console.log('Loading archive, labels and index metadata...');
  const store = await loadJmapStore();
  console.log(`  ${store.emailList.length} email(s), ${store.mailboxes.size} mailbox(es)`);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, baseUrl(req));
    const isJmap = url.pathname === '/.well-known/jmap' || url.pathname.startsWith('/jmap/');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }
    if (isJmap && !isAuthorized(req)) {
      send(res, 401, { type: 'about:blank', status: 401, detail: 'Authentication required' }, {
        ...corsHeaders(req),
        'WWW-Authenticate': 'Basic realm="mail-archive"',
      });
      return;
    }
    const handle = async () => {
      if (url.pathname === '/.well-known/jmap' || url.pathname === '/jmap/session') {
        send(res, 200, sessionObject(req, store), corsHeaders(req));
      } else if (url.pathname === '/jmap/api' && req.method === 'POST') {
        await handleApi(req, res, store);
      } else if (url.pathname.startsWith('/jmap/download/')) {
        await handleDownload(req, res, store, url);
      } else if (url.pathname.startsWith('/jmap/upload/') && req.method === 'POST') {
        await handleUpload(req, res, url);
      } else if (url.pathname === '/jmap/eventsource') {
        handleEventSource(req, res, url, store);
      } else if (url.pathname.startsWith('/jmap/')) {
        logCall(`HTTP ${req.method} ${url.pathname}`, {}, 'notImplemented');
        send(res, 404, 'Not implemented', corsHeaders(req));
      } else if (url.pathname === '/config.json') {
        send(res, 200, liteConfig(req), { 'Cache-Control': 'no-store' });
      } else if (url.pathname === '/api/auth' && req.method === 'POST') {
        // Bulwark tries Stalwart's token login at every sign-in; a 404 makes
        // it report "endpoint_missing" and use Basic auth instead, which is
        // what this server wants. Expected, so not logged.
        send(res, 404, { type: 'about:blank', status: 404 });
      } else if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) {
        // Stalwart's token login endpoints: absent here, so Lite falls
        // back to Basic auth. Logged to see whether it tries them.
        logCall(`HTTP ${req.method} ${url.pathname}`, {}, 'notImplemented');
        send(res, 404, { type: 'about:blank', status: 404 });
      } else {
        serveStatic(req, res, url);
      }
    };
    handle().catch((err) => {
      console.error(err);
      if (!res.headersSent) send(res, 500, { type: 'serverFail', detail: err.message });
    });
  });

  const port = config.jmapPort || 8790;
  server.listen(port, '127.0.0.1', () => {
    console.log(`JMAP spike listening on http://localhost:${port}/ (call log: ${callLogPath})`);
    startIngestLoop(store);
  });
}

if (require.main === module) {
  // Leave a trace in jmap-server.log when the server stops, so an unexpected
  // exit (start-jmap.cmd restarts it) shows when and with which code.
  process.on('exit', (code) => {
    console.error(`[server] exiting with code ${code} at ${new Date().toISOString()}`);
  });
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main, evaluatePointer, resolveReferences };
