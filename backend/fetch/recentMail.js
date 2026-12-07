const fs = require('node:fs');
const path = require('node:path');
const config = require('../configLoader');
const archiveStore = require('../ingest/archiveStore');
const labelStore = require('../ingest/labelStore');
const { appendCsvRows } = require('../ingest/csvUtil');
const { sourceDir } = require('./sourceState');

// Recent mail. Every source -- Thunderbird and each fetched account --
// puts new mail in <source>/recent.mbox (archiveStore.js), where it spends
// its recent period (the source's recentDays, for Gmail its labelSyncDays;
// default 60). After each fetch run:
//
// - purge: a message in recent.mbox is cut out of it and its search-index
//   rows are deleted -- the archive loses it on purpose -- when
//   * it was deleted for good in Bulwark (Empty Trash / delete forever,
//     which adds HIDDEN_LABEL): every copy in a recent.mbox goes; copies in
//     year files are only hidden, as before;
//   * it is gone from Gmail (<prefix>/Deleted: Trash emptied, deleted
//     forever), for Gmail's copy;
//   * it is gone from Thunderbird (TB_DELETED_LABEL: deleted, Trash emptied
//     and the folder compacted), for Thunderbird's copy.
//   For the last two: the source's own copy only -- a copy another source
//   has with other bytes stays, with its own labels -- and nothing is
//   removed when the very same bytes also came from another source (it
//   labelled them). archive/purged.csv logs the content hash.
// - move: on the first run in a new month, mail that arrived before the
//   recent period (mbox envelope date: delivery time, Gmail's INTERNALDATE,
//   POP3 fetch time) is appended to the current year's file and cut out of
//   recent.mbox. Thunderbird's year files are the top-level ones.
//
// archive/sources/<id>/recent.json: { lastMove: 'YYYY-MM', keptDeleted: [hash] }
// (keptDeleted: deleted at the source but kept: another source has the same bytes).

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECENT_DAYS = 60;
const PURGED_COLUMNS = ['purged_utc', 'content_hash', 'archive_file', 'source'];
const THUNDERBIRD = 'thunderbird';

// Thunderbird as a source, for this module.
function thunderbirdSource() {
  return { id: THUNDERBIRD, labelPrefix: config.thunderbirdLabelPrefix ?? THUNDERBIRD };
}

// The enabled fetch sources plus Thunderbird.
function recentMailSources() {
  return [thunderbirdSource(), ...(config.sources || []).filter((s) => s.enabled !== false)];
}

// The label a source puts on mail deleted there, or null if the archive
// doesn't follow that source's deletions.
function deletionLabel(source) {
  if (source.id === THUNDERBIRD) return labelStore.TB_DELETED_LABEL;
  if (!source.gmail || !((source.labelSyncDays ?? 0) > 0)) return null;
  return `${source.labelPrefix ?? source.id}/Deleted`;
}

function followsDeletions(source) {
  return deletionLabel(source) !== null;
}

function recentDays(source) {
  return source.labelSyncDays ?? source.recentDays ?? config.recentDays ?? DEFAULT_RECENT_DAYS;
}

// Where a source's mail of `year` goes once it is no longer recent.
function yearFileFor(sourceId, year) {
  const name = archiveStore.archiveFileName(year);
  return sourceId === THUNDERBIRD ? name : `${sourceId}/${name}`;
}

function purgedPath() {
  return path.join(config.archiveDir, 'purged.csv');
}

function statePath(sourceId) {
  return path.join(sourceDir(sourceId), 'recent.json');
}

function loadRecentState(sourceId) {
  const file = statePath(sourceId);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

function saveRecentState(sourceId, state) {
  const file = statePath(sourceId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state)}\n`, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

// Local calendar month, 'YYYY-MM'.
function monthOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

// True if `entry` arrived inside `source`'s recent period. Mail with an
// unreadable envelope date counts as recent (it moves on with no date).
function isRecent(entry, source, now) {
  const arrived = archiveStore.arrivalDate(entry);
  return !arrived || arrived.getTime() >= now.getTime() - recentDays(source) * DAY_MS;
}

// Of `entries` (deleted at the source), the ones no other source has the
// same bytes of.
function purgeable(entries, sourceId) {
  if (entries.length === 0) return [];
  const labelSources = labelStore.labelSourcesOf(entries.map((entry) => entry.contentHash));
  const allowed = new Set([sourceId, 'client', 'migration']);
  return entries.filter((entry) => entry.source === sourceId
    && Array.from(labelSources.get(entry.contentHash) || []).every((s) => allowed.has(s)));
}

function logPurged(dropped, now) {
  appendCsvRows(purgedPath(), PURGED_COLUMNS, dropped.map((entry) => ({
    purged_utc: now.toISOString(),
    content_hash: entry.contentHash,
    archive_file: entry.archiveFile,
    source: entry.source,
  })));
}

// Deletes purged messages from mail.duckdb, unless another archived
// message has the same Message-ID (the index keeps one row per Message-ID).
async function dropFromIndex(connection, dropped, archive) {
  // eslint-disable-next-line no-restricted-syntax
  for (const entry of dropped) {
    if (archive.byMessageId.has(entry.messageId)) continue; // eslint-disable-line no-continue
    // eslint-disable-next-line no-await-in-loop
    await connection.run('DELETE FROM attachments WHERE message_id = $id', { id: entry.messageId });
    // eslint-disable-next-line no-await-in-loop
    await connection.run('DELETE FROM messages WHERE message_id = $id', { id: entry.messageId });
  }
}

// Purge and monthly move for one source. ctx: { source, archive, labels,
// connection, onArchiveRewrite? }. Returns { purged, moved }.
async function maintainRecent(ctx, { now = new Date() } = {}) {
  const { source, archive, labels } = ctx;
  const name = archiveStore.recentFileName(source.id);
  const entries = archive.entries.filter((entry) => entry.archiveFile === name);
  const state = loadRecentState(source.id);
  const month = monthOf(now);
  if (!state.lastMove) state.lastMove = month; // first run: the first move is next month

  const known = new Set(state.keptDeleted || []);
  // Deleted for good in Bulwark: always.
  const purge = new Set(entries.filter((e) => labels.has(e.contentHash, labelStore.HIDDEN_LABEL))
    .map((e) => e.contentHash));
  let candidates = [];
  const deletedLabel = deletionLabel(source);
  if (deletedLabel) {
    candidates = entries.filter((entry) => labels.has(entry.contentHash, deletedLabel)
      && !known.has(entry.contentHash));
  }
  purgeable(candidates, source.id).forEach((e) => purge.add(e.contentHash));

  const move = new Set(state.lastMove === month ? [] : entries
    .filter((entry) => !purge.has(entry.contentHash) && !isRecent(entry, source, now))
    .map((entry) => entry.contentHash));

  let result = { purged: 0, moved: 0 };
  if (purge.size > 0 || move.size > 0) {
    const done = archiveStore.rewriteRecent(archive, name, {
      drop: purge, move, moveTo: yearFileFor(source.id, now.getFullYear()),
    });
    // Before anything else runs: the server's view must stop pointing at
    // the old offsets in recent.mbox.
    if (ctx.onArchiveRewrite) ctx.onArchiveRewrite();
    logPurged(done.dropped, now);
    await dropFromIndex(ctx.connection, done.dropped, archive);
    result = { purged: done.dropped.length, moved: done.moved.length };
  }

  state.lastMove = month;
  state.keptDeleted = candidates.concat(entries.filter((e) => known.has(e.contentHash)))
    .map((entry) => entry.contentHash)
    .filter((hash) => !purge.has(hash) && (archive.byHash.get(hash) || {}).archiveFile === name);
  saveRecentState(source.id, state);
  return result;
}

module.exports = {
  THUNDERBIRD,
  thunderbirdSource,
  recentMailSources,
  followsDeletions,
  deletionLabel,
  recentDays,
  yearFileFor,
  isRecent,
  maintainRecent,
  purgeable,
  logPurged,
  dropFromIndex,
  loadRecentState,
  saveRecentState,
  monthOf,
  purgedPath,
};
