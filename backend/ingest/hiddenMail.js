const path = require('node:path');
const { simpleParser } = require('mailparser');
const archiveStore = require('./archiveStore');
const labelStore = require('./labelStore');
const { readCsv } = require('./csvUtil');
const { unwrapEnvelope } = require('./mboxParser');

// Mail hidden by emptying Trash (or permanently deleting) in a client: it is
// gone from every client view but still in its year file. (Mail still in a
// recent.mbox is deleted for good by the next fetch run instead, so it can
// be brought back only until then.) List it, or bring a
// message back by removing its HIDDEN_LABEL (a running JMAP server picks the
// change up on its next request).
//
//   node backend/ingest/hiddenMail.js list
//   node backend/ingest/hiddenMail.js unhide <Message-ID | content hash prefix | JMAP email id>
//
// (npm run hidden -- list)

const HEADER_BYTES = 16384;

function hiddenEntries(labels) {
  return archiveStore.loadCatalogEntries()
    .filter((entry) => labels.has(entry.contentHash, labelStore.HIDDEN_LABEL));
}

function hiddenAt() {
  const at = new Map();
  readCsv(labelStore.labelEventsPath())
    .filter((event) => event.label === labelStore.HIDDEN_LABEL && event.op === 'add')
    .forEach((event) => at.set(event.content_hash, event.at));
  return at;
}

async function summary(entry) {
  const raw = archiveStore.readRange(
    path.join(archiveStore.archiveDir(), entry.archiveFile),
    entry.byteOffset,
    Math.min(entry.byteLength, HEADER_BYTES),
  );
  const text = unwrapEnvelope(raw).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const headers = end === -1 ? text : text.slice(0, end + 1);
  const parsed = await simpleParser(Buffer.from(headers, 'latin1'));
  return {
    date: parsed.date ? parsed.date.toISOString().slice(0, 10) : '????-??-??',
    from: parsed.from ? parsed.from.text : '',
    subject: parsed.subject || '(no subject)',
  };
}

async function list() {
  const labels = labelStore.loadLabels('cli');
  const entries = hiddenEntries(labels);
  const at = hiddenAt();
  if (entries.length === 0) {
    console.log('No hidden mail.');
    return;
  }
  console.log(`${entries.length} hidden message(s):`);
  // eslint-disable-next-line no-restricted-syntax
  for (const entry of entries) {
    // eslint-disable-next-line no-await-in-loop
    const info = await summary(entry);
    const others = labels.labelsOf(entry.contentHash).filter((l) => !l.startsWith(':'));
    console.log(`  ${entry.contentHash.slice(0, 12)}  hidden ${at.get(entry.contentHash) || '?'}`);
    console.log(`      ${info.date}  ${info.from}  ${info.subject}`);
    console.log(`      ${entry.messageId}  labels: ${others.join(', ') || '-'}`);
  }
}

function unhide(key) {
  if (!key) {
    throw new Error('Usage: hiddenMail.js unhide <Message-ID | content hash prefix | email id>');
  }
  const labels = labelStore.loadLabels('cli');
  const hash = key.replace(/^e(?=[0-9a-f]{40}$)/, '');
  const matches = hiddenEntries(labels).filter((entry) => entry.messageId === key
    || entry.messageId === `<${key}>`
    || (/^[0-9a-f]{8,64}$/.test(hash) && entry.contentHash.startsWith(hash)));
  if (matches.length === 0) throw new Error(`No hidden message matches ${key}`);
  if (matches.length > 1) {
    throw new Error(`${key} matches ${matches.length} hidden messages; use a longer hash prefix`);
  }
  labels.remove(matches[0].contentHash, labelStore.HIDDEN_LABEL);
  labels.save();
  const visible = labels.labelsOf(matches[0].contentHash).filter((l) => !l.startsWith(':'));
  console.log(`Un-hid ${matches[0].messageId}; it shows up again in: ${visible.join(', ') || '-'}`);
}

if (require.main === module) {
  const [command, key] = process.argv.slice(2);
  const run = command === 'unhide' ? async () => unhide(key) : list;
  run().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { list, unhide };
