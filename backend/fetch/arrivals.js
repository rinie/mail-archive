const path = require('node:path');
const config = require('../configLoader');
const archiveStore = require('../ingest/archiveStore');
const { parseMboxMessage } = require('../ingest/mboxParser');
const { insertMessage, insertAttachment } = require('../ingest/runIngest');
const { appendCsvRows, readCsv } = require('../ingest/csvUtil');
const { toMboxEntry } = require('./mboxWrap');

// Stores a batch of messages a fetcher downloaded (IMAP or POP3) the same
// way ingest stores Thunderbird's: one mbox entry each, indexed in
// mail.duckdb, appended to the archive (deduplicated by content hash,
// append + fsync + hash check before the catalog row), labelled.
//
// Placement: during a source's first full download (backfill) each message
// goes into the year of its Date header, in the source's own directory
// (archive/gmail/2009.mbox); after that, everything goes into the current
// year's file, so closed years are never reopened -- by way of
// <source>/recent.mbox, where new mail spends its recent period first
// (recentMail.js).
//
// Server-side read/flag state at fetch time is recorded in
// archive/source_flags.csv, from which the JMAP view takes each message's
// starting keywords.

const SOURCE_FLAG_COLUMNS = ['content_hash', 'keywords'];

function sourceFlagsPath() {
  return path.join(config.archiveDir, 'source_flags.csv');
}

function loadSourceFlags() {
  const map = new Map();
  readCsv(sourceFlagsPath()).forEach((row) => {
    map.set(row.content_hash, row.keywords.split(' ').filter(Boolean));
  });
  return map;
}

// Recipient rules from config.recipientLabels, e.g.
//   [{ address: 'krachtuitkwetsbaarheid.nl', label: 'kuk/Inbox' }]
// so mail for an address gets that label whichever source fetched it.
const RECIPIENT_HEADERS = 'To|Cc|Delivered-To|X-Original-To|Envelope-To|X-Envelope-To';
const RECIPIENT_HEADER_RE = new RegExp(
  `^(?:${RECIPIENT_HEADERS}):[^\\n]*(?:\\n[ \\t][^\\n]*)*`,
  'gim',
);

function recipientLabels(raw) {
  const rules = config.recipientLabels || [];
  if (rules.length === 0) return [];
  const text = raw.toString('latin1');
  const headerEnd = text.search(/\r?\n\r?\n/);
  const headers = (headerEnd === -1 ? text : text.slice(0, headerEnd)).toLowerCase();
  const recipients = (headers.match(RECIPIENT_HEADER_RE) || []).join('\n');
  return rules
    .filter((rule) => recipients.includes(String(rule.address).toLowerCase()))
    .map((rule) => rule.label);
}

function placementFile(source, year, backfillDone, now) {
  if (backfillDone) return archiveStore.recentFileName(source.id);
  let useYear;
  if (year === null || year === undefined) {
    useYear = null; // backfill, no usable Date: <source>/undated.mbox
  } else {
    useYear = Math.min(year, now.getFullYear()); // backfill: by date (future-dated -> this year)
  }
  return `${source.id}/${archiveStore.archiveFileName(useYear)}`;
}

// `fetched`: [{ rfc822: Buffer, date: Date|null, folder, labels: [], keywords: [], key }]
// (key = the source's own id for the message, recorded in seen.csv).
// Returns { archived, rows: [{ key, contentHash }] }.
async function storeFetched(ctx, fetched) {
  const {
    connection, archive, labels, source, backfillDone, now = new Date(),
  } = ctx;
  const items = [];
  const rows = [];
  const pending = new Map();
  // eslint-disable-next-line no-restricted-syntax
  for (const item of fetched) {
    const raw = toMboxEntry(item.rfc822, item.date);
    const indexFolder = `${source.id}:${item.folder}`;
    // eslint-disable-next-line no-await-in-loop
    const { message, attachments } = await parseMboxMessage({
      mboxFile: indexFolder, offset: 0, raw,
    });
    // eslint-disable-next-line no-await-in-loop
    if (await insertMessage(connection, message)) {
      // eslint-disable-next-line no-restricted-syntax
      for (const attachment of attachments) {
        // eslint-disable-next-line no-await-in-loop
        await insertAttachment(connection, message.messageId, attachment);
      }
    }
    items.push({
      raw,
      contentHash: message.contentHash,
      messageId: message.messageId,
      folder: indexFolder,
      source: source.id,
      archiveFile: placementFile(source, message.year, backfillDone, now),
    });
    item.labels.forEach((label) => labels.add(message.contentHash, label));
    // A recipient rule says who the mail was for, not whether it is in an
    // inbox: no main-mailbox twin.
    recipientLabels(raw)
      .forEach((label) => labels.add(message.contentHash, label, { twin: false }));
    if (!pending.has(message.contentHash)) pending.set(message.contentHash, item.keywords || []);
    rows.push({ key: item.key, contentHash: message.contentHash });
  }

  const appended = archiveStore.appendArrivals(archive, items, { now });
  labels.save({ now });
  appendCsvRows(sourceFlagsPath(), SOURCE_FLAG_COLUMNS, appended
    .filter((entry) => (pending.get(entry.contentHash) || []).length > 0)
    .map((entry) => ({
      content_hash: entry.contentHash, keywords: pending.get(entry.contentHash).join(' '),
    })));
  return { archived: appended.length, rows };
}

module.exports = {
  storeFetched, loadSourceFlags, sourceFlagsPath, recipientLabels, placementFile,
};
