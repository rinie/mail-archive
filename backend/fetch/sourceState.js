const fs = require('node:fs');
const path = require('node:path');
const config = require('../configLoader');
const { readCsv, appendCsvRows } = require('../ingest/csvUtil');

// What each fetch source has already fetched, kept with the archive
// (archive/sources/<id>/) because it belongs to the archive's history:
//   state.json  { backfillDone, mailboxes: { <path>: { uidValidity, lastUid } } }
//               IMAP progress per mailbox; backfillDone flips once a run has
//               caught up with everything that was on the server.
//   seen.csv    append-only: every message fetched (POP3 UIDL or IMAP
//               mailbox/UIDVALIDITY/UID) with its content hash.
// Losing these only means re-fetching: the archive deduplicates by hash.

const SEEN_COLUMNS = ['fetched_at', 'key', 'content_hash'];

function sourceDir(sourceId) {
  return path.join(config.archiveDir, 'sources', sourceId);
}

function loadState(sourceId) {
  const file = path.join(sourceDir(sourceId), 'state.json');
  if (!fs.existsSync(file)) return { backfillDone: false, mailboxes: {} };
  return { backfillDone: false, mailboxes: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function saveState(sourceId, state) {
  const file = path.join(sourceDir(sourceId), 'state.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

function loadSeenKeys(sourceId) {
  return new Set(readCsv(path.join(sourceDir(sourceId), 'seen.csv')).map((row) => row.key));
}

function appendSeen(sourceId, rows, { now = new Date() } = {}) {
  const at = now.toISOString();
  appendCsvRows(path.join(sourceDir(sourceId), 'seen.csv'), SEEN_COLUMNS, rows.map((row) => ({
    fetched_at: at, key: row.key, content_hash: row.contentHash,
  })));
}

module.exports = {
  sourceDir, loadState, saveState, loadSeenKeys, appendSeen,
};
