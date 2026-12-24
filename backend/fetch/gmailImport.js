const crypto = require('node:crypto');
const path = require('node:path');
const { ImapFlow } = require('imapflow');
const config = require('../configLoader');
const archiveStore = require('../ingest/archiveStore');
const labelStore = require('../ingest/labelStore');
const { unwrapEnvelope, MOZILLA_STATE_HEADER_RE } = require('../ingest/mboxParser');
const { readCsv, appendCsvRows } = require('../ingest/csvUtil');
const { sourceDir } = require('./sourceState');
const { accessToken } = require('./gmailAuth');
const { sourcePassword } = require('./secrets');

// Puts mail the archive fetched over POP3 (KuK, xs4all) into Gmail when it
// didn't get there by itself (Gmailify). OFF unless config.gmailImport.enabled is true. It only
// adds mail and labels to Gmail; it never changes or deletes any.
//
// Runs after the fetchers. A message is imported when all of these hold:
// - it came in through a source in config.gmailImport.labels: a POP3 account
//   (its seen.csv) or 'thunderbird' (which downloads xs4all when it is open;
//   not from its Sent, Drafts, Templates, Junk or Trash); and it was
//   delivered on or after config.gmailImport.since (top Received header;
//   so switching on never pushes old mail into Gmail);
// - it was delivered at least config.gmailImport.minAgeHours ago, which gives
//   Gmailify the time to bring it to Gmail first;
// - it is in the archive, not in Trash or deleted for good there, and not
//   deleted in Thunderbird;
// - the archive has no Gmail copy of it (content hash or Message-ID), and
//   neither has Gmail itself, Spam and Trash included (looked up over IMAP,
//   read-only, right before the import; logged as `present`);
// - archive/gmail_import.csv doesn't have it (content hash or Message-ID).
// users.messages.import keeps the message as it is (minus the state headers
// Thunderbird adds to its own copies) and runs Gmail's spam
// filter (without an SPF check). Gmail's copy then comes back through the
// Gmail fetch like any other mail.
//
// archive/gmail_import.csv is written after each message. A crash between
// Gmail's answer and that row imports the message twice: better than never.
// A message Gmail rejects (HTTP 400/413) is logged there too and not retried;
// it stays in the client's Inbox. Any other error stops the run; the next
// fetch run tries again.
//
//   npm run gmail:import                    lists what would be imported
//   npm run gmail:import -- --message <id>  imports that one Message-ID, also
//                                           while the import is switched off

const API = 'https://gmail.googleapis.com';
const COLUMNS = [
  'imported_utc', 'content_hash', 'message_id', 'source', 'status', 'gmail_id', 'gmail_labels',
];
const DEFAULT_PER_RUN = 100;
const REJECTED = new Set([400, 413]);
const HOUR_MS = 60 * 60 * 1000;
const THUNDERBIRD = 'thunderbird';
const NOT_RECEIVED = new Set([
  'Sent', 'Drafts', 'Templates', 'Unsent Messages', 'Junk', 'Trash',
]);

function logPath() {
  return path.join(config.archiveDir, 'gmail_import.csv');
}

function settings() {
  const { labels = {}, since, ...rest } = config.gmailImport || {};
  const sinceDate = new Date(since);
  if (!since || Number.isNaN(sinceDate.valueOf())) {
    throw new Error('config.gmailImport.since must be a date, e.g. \'2027-01-01\'');
  }
  const minAgeHours = rest.minAgeHours ?? 0;
  if (!(minAgeHours >= 0)) throw new Error('config.gmailImport.minAgeHours must be a number');
  return {
    ...rest, labels, since: sinceDate, minAgeHours,
  };
}

// When the account's own mail server took the message in.
function deliveredAt(rfc822, fallback) {
  const text = rfc822.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const headers = (end === -1 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ');
  const received = /^Received:.*;([^;\r\n]+)$/im.exec(headers);
  const date = received ? new Date(received[1].replace(/\([^)]*\)/g, '').trim()) : null;
  return date && !Number.isNaN(date.valueOf()) ? date : new Date(fallback);
}

function readMessage(entry) {
  const rfc822 = unwrapEnvelope(archiveStore.readRange(
    archiveStore.archiveFilePath(entry.archiveFile),
    entry.byteOffset,
    entry.byteLength,
  ));
  if (entry.source !== THUNDERBIRD) return rfc822;
  const text = rfc822.toString('latin1');
  const end = text.search(/\n\r?\n/) + 1;
  const headers = text.slice(0, end).replace(MOZILLA_STATE_HEADER_RE, '');
  return Buffer.from(headers + text.slice(end), 'latin1');
}

// What came in through a source: [{ hash, arrived }].
function arrivalsOf(source, entries) {
  if (source === THUNDERBIRD) {
    return entries.filter((entry) => entry.source === THUNDERBIRD)
      .map((entry) => ({ hash: entry.contentHash, arrived: entry.firstSeenUtc }));
  }
  return readCsv(path.join(sourceDir(source), 'seen.csv'))
    .map((row) => ({ hash: row.content_hash, arrived: row.fetched_at }));
}

// True if the message is in no Thunderbird folder that counts as received
// mail (deleted there, or never there).
function notInThunderbird(labels, hash) {
  const prefix = `${config.thunderbirdLabelPrefix ?? THUNDERBIRD}/`;
  return !labels.labelsOf(hash).some((label) => label.startsWith(prefix)
    && !NOT_RECEIVED.has(label.slice(prefix.length)));
}

// The messages to import, oldest fetch first: [{ entry, source, label }].
function pendingImports({ labels: labelFor, since, minAgeHours = 0 }, { now = new Date() } = {}) {
  const newest = new Date(now.getTime() - minAgeHours * HOUR_MS);
  const entries = archiveStore.loadCatalogEntries({ withShadowed: true });
  const byHash = new Map(entries.map((entry) => [entry.contentHash, entry]));
  const log = readCsv(logPath());
  const done = new Set(log.map((row) => row.content_hash));
  // Message-IDs in Gmail: imported or found there before, or fetched from it.
  const inGmail = new Set(log.filter((row) => row.status !== 'rejected')
    .map((row) => row.message_id));
  const gmailIds = (config.sources || []).filter((s) => s.gmail).map((s) => s.id);
  gmailIds.forEach((id) => {
    entries.filter((entry) => entry.source === id)
      .forEach((entry) => inGmail.add(entry.messageId));
    readCsv(path.join(sourceDir(id), 'seen.csv')).forEach((row) => done.add(row.content_hash));
  });
  const labels = labelStore.loadLabels();
  const tbInbox = `${config.thunderbirdLabelPrefix ?? THUNDERBIRD}/Inbox`;
  const pending = [];
  Object.entries(labelFor).forEach(([source, label]) => {
    arrivalsOf(source, entries).forEach(({ hash, arrived }) => {
      const entry = byHash.get(hash);
      if (!entry || done.has(hash) || inGmail.has(entry.messageId)) return;
      if (new Date(arrived) < since) return;
      if (labels.has(hash, 'Trash') || labels.has(hash, labelStore.HIDDEN_LABEL)) return;
      if ((source === THUNDERBIRD || labels.everHad(hash, tbInbox))
        && notInThunderbird(labels, hash)) return;
      const delivered = deliveredAt(readMessage(entry), arrived);
      if (delivered < since || delivered > newest) return;
      done.add(hash);
      inGmail.add(entry.messageId); // the same mail through both accounts: once
      pending.push({ entry, source, label });
    });
  });
  return pending;
}

// Which of these Message-IDs Gmail has in All Mail, Spam or Trash.
async function findInGmail(messageIds) {
  const source = config.sources.find((s) => s.gmail);
  const client = new ImapFlow({
    host: source.host,
    port: source.port ?? 993,
    secure: source.secure ?? true,
    auth: { user: source.user, pass: sourcePassword(source) },
    logger: false,
  });
  client.on('error', () => {}); // the pending command rejects as well
  const found = new Set();
  await client.connect();
  try {
    const boxes = (await client.list())
      .filter((box) => ['\\All', '\\Junk', '\\Trash'].includes(box.specialUse));
    // A mailbox hidden from IMAP in Gmail's settings can't be checked.
    if (boxes.length !== 3) {
      throw new Error('Gmail does not show All Mail, Spam and Trash over IMAP');
    }
    // eslint-disable-next-line no-restricted-syntax
    for (const box of boxes) {
      // eslint-disable-next-line no-await-in-loop
      const lock = await client.getMailboxLock(box.path, { readOnly: true });
      try {
        // eslint-disable-next-line no-restricted-syntax
        for (const id of messageIds) {
          const header = { 'message-id': id.replace(/^<|>$/g, '') };
          // eslint-disable-next-line no-await-in-loop
          const uids = await client.search({ header }, { uid: true });
          if (uids === false) throw new Error(`Gmail search failed in ${box.path}`);
          if (uids.length > 0) found.add(id);
        }
      } finally {
        lock.release();
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return found;
}

async function call(token, url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
    signal: AbortSignal.timeout(120000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = body.error && body.error.message ? body.error.message : response.statusText;
    const err = new Error(`Gmail answered ${response.status}: ${reason}`);
    err.status = response.status;
    throw err;
  }
  return body;
}

// Label name -> id in Gmail, creating labels that don't exist yet.
async function labelIds(token, names, api) {
  const url = `${api}/gmail/v1/users/me/labels`;
  const { labels = [] } = await call(token, url);
  const ids = new Map(labels.map((label) => [label.name, label.id]));
  // eslint-disable-next-line no-restricted-syntax
  for (const name of new Set(names)) {
    if (!ids.has(name)) {
      // eslint-disable-next-line no-await-in-loop
      const created = await call(token, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      ids.set(name, created.id);
    }
  }
  return ids;
}

function importMessage(token, rfc822, ids, api) {
  const boundary = `import-${crypto.randomBytes(16).toString('hex')}`;
  const query = 'uploadType=multipart&internalDateSource=dateHeader&neverMarkSpam=false';
  return call(token, `${api}/upload/gmail/v1/users/me/messages/import?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`
        + `${JSON.stringify({ labelIds: ids })}\r\n`
        + `--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
      rfc822,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  });
}

// Imports `pending`; returns { imported, rejected, present }. The options are
// for tests.
async function importMessages(allPending, {
  getToken = accessToken, api = API, lookup = findInGmail,
} = {}) {
  const result = { imported: 0, rejected: 0, present: 0 };
  if (allPending.length === 0) return result;
  const found = await lookup(allPending.map(({ entry }) => entry.messageId));
  const present = allPending.filter(({ entry }) => found.has(entry.messageId));
  appendCsvRows(logPath(), COLUMNS, present.map(({ entry, source }) => ({
    imported_utc: new Date().toISOString(),
    content_hash: entry.contentHash,
    message_id: entry.messageId,
    source,
    status: 'present',
  })));
  result.present = present.length;
  const pending = allPending.filter(({ entry }) => !found.has(entry.messageId));
  if (pending.length === 0) return result;
  const token = await getToken();
  const ids = await labelIds(token, pending.map((item) => item.label), api);
  // eslint-disable-next-line no-restricted-syntax
  for (const { entry, source, label } of pending) {
    const row = { content_hash: entry.contentHash, message_id: entry.messageId, source };
    try {
      const wanted = ['INBOX', 'UNREAD', ids.get(label)];
      // eslint-disable-next-line no-await-in-loop
      const message = await importMessage(token, readMessage(entry), wanted, api);
      row.status = 'imported';
      row.gmail_id = message.id;
      row.gmail_labels = (message.labelIds || []).join(' ');
      result.imported += 1;
    } catch (err) {
      if (!REJECTED.has(err.status)) throw err;
      console.error(`[gmail import] ${entry.messageId} not accepted: ${err.message}`);
      row.status = 'rejected';
      result.rejected += 1;
    }
    row.imported_utc = new Date().toISOString();
    appendCsvRows(logPath(), COLUMNS, [row]);
  }
  return result;
}

// For the fetch run: does nothing unless switched on.
async function runGmailImport(options) {
  if (!config.gmailImport || config.gmailImport.enabled !== true) return null;
  const current = settings();
  const pending = pendingImports(current).slice(0, current.perRun ?? DEFAULT_PER_RUN);
  return importMessages(pending, options);
}

async function main(args) {
  const pending = pendingImports(settings());
  if (args.length === 0) {
    pending.forEach(({ entry, source }) => console.log(`${source}  ${entry.messageId}`));
    console.log(`${pending.length} message(s) would be imported; nothing was sent.`);
    return;
  }
  if (args[0] !== '--message' || !args[1] || args.length > 2) {
    throw new Error('Usage: npm run gmail:import [-- --message <Message-ID>]');
  }
  const chosen = pending.filter(({ entry }) => entry.messageId === args[1]);
  if (chosen.length === 0) throw new Error('That message is not in the list of messages to import');
  const { imported, rejected, present } = await importMessages(chosen);
  console.log(`${imported} imported, ${rejected} rejected, ${present} already in Gmail; `
    + `see ${logPath()}`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  runGmailImport, pendingImports, importMessages, deliveredAt, settings, logPath,
};
