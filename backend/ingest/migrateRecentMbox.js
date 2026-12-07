const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const config = require('../configLoader');
const archiveStore = require('./archiveStore');
const labelStore = require('./labelStore');
const { readCsv, writeCsvTmp, writeCsvAtomic } = require('./csvUtil');
const { getConnection } = require('../duckdbClient');
const { syncStatePath } = require('../fetch/gmailLabelSync');
const {
  recentMailSources, followsDeletions, yearFileFor, isRecent, purgeable, logPurged,
  dropFromIndex, saveRecentState, monthOf,
} = require('../fetch/recentMail');

// One-off switch to recent.mbox (recentMail.js) for Thunderbird and every
// fetch source. In each source's current-year file (still open, so
// rewriting it once is fine):
//
// - for a source that follows deletions (Gmail): mail already gone from
//   Gmail (<prefix>/Deleted) whose bytes no other source has: removed for
//   good, and from the search index;
// - mail that arrived inside the recent period (envelope date; for Gmail
//   also what the last label sync saw): moved to <source>/recent.mbox (with
//   its own recent.csv);
// - the rest stays in the year file.
// A source that already has a recent.csv is left alone.
//
//   node backend/ingest/migrateRecentMbox.js            dry run
//   node backend/ingest/migrateRecentMbox.js --apply    (server stopped)
//
// --apply keeps the previous year file and catalog.csv as
// *.pre-recent-<time> next to them; undoing is putting those back and
// deleting recent.mbox/recent.csv. They hold the deleted mail: delete them
// once archive:verify is clean.

function serverRunning(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

const mb = (entries) => `${(entries.reduce((n, e) => n + e.byteLength, 0) / 1e6).toFixed(1)} MB`;

function plan(archive, labels, source, now) {
  const yearFile = yearFileFor(source.id, now.getFullYear());
  const inFile = archive.entries.filter((entry) => entry.archiveFile === yearFile);
  const inYear = inFile.filter((entry) => entry.source === source.id);
  const syncFile = syncStatePath(source.id);
  const tracked = fs.existsSync(syncFile)
    ? new Set(Object.values(JSON.parse(fs.readFileSync(syncFile, 'utf8')).tracked || {})
      .map((entry) => entry.hash))
    : new Set();
  const deletedLabel = `${source.labelPrefix ?? source.id}/Deleted`;
  const deleted = followsDeletions(source)
    ? inYear.filter((entry) => labels.has(entry.contentHash, deletedLabel)) : [];
  const purge = purgeable(deleted, source.id);
  const purgeSet = new Set(purge.map((entry) => entry.contentHash));
  const recent = inYear.filter((entry) => !purgeSet.has(entry.contentHash)
    && (tracked.has(entry.contentHash) || isRecent(entry, source, now)));
  const recentSet = new Set(recent.map((entry) => entry.contentHash));
  // Everything else in the file stays, whichever source it came from.
  const stay = inFile.filter((entry) => !purgeSet.has(entry.contentHash)
    && !recentSet.has(entry.contentHash));
  return {
    yearFile, inYear, deleted, purge, recent, stay,
  };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const now = new Date();
  const switched = new Set(archiveStore.recentSources());
  const sources = recentMailSources().filter((source) => {
    if (switched.has(source.id)) console.log(`${source.id}: has a recent.mbox already; skipped.`);
    return !switched.has(source.id);
  });
  if (apply && await serverRunning(config.jmapPort)) {
    throw new Error('The JMAP server is running; stop it first: npm run autostart -- stop');
  }
  // A dry run only reads: openArchive() would repair files a running
  // server may be writing.
  const archive = apply ? archiveStore.openArchive() : (() => {
    const entries = archiveStore.loadCatalogEntries();
    const byMessageId = new Map();
    entries.forEach((e) => {
      if (!byMessageId.has(e.messageId)) byMessageId.set(e.messageId, e);
    });
    return { entries, byHash: new Map(entries.map((e) => [e.contentHash, e])), byMessageId };
  })();
  const labels = labelStore.loadLabels('migration');

  const plans = sources.map((source) => ({ source, ...plan(archive, labels, source, now) }));
  plans.forEach((p) => {
    console.log(`${p.yearFile}: ${p.inYear.length} message(s), ${mb(p.inYear)}`);
    const keptGone = p.deleted.length - p.purge.length;
    if (followsDeletions(p.source)) {
      console.log(`  delete for good (gone from Gmail): ${p.purge.length}, ${mb(p.purge)}`
        + `${keptGone > 0 ? ` (${keptGone} more kept: same bytes from another source)` : ''}`);
    }
    const recentName = archiveStore.recentFileName(p.source.id);
    console.log(`  to ${recentName}: ${p.recent.length}, ${mb(p.recent)}`);
    console.log(`  stay in ${p.yearFile}: ${p.stay.length}, ${mb(p.stay)}`);
  });
  if (!apply) {
    console.log('\nDry run; nothing written. Add --apply to write it.');
    return;
  }

  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const catalogFile = archiveStore.catalogPath();
  const catalogBackup = `${catalogFile}.pre-recent-${stamp}`;
  fs.copyFileSync(catalogFile, catalogBackup);
  const backups = [catalogBackup];
  const replaced = new Map(); // hash -> new entry, or null when removed from catalog.csv

  plans.forEach((p) => {
    const recentName = archiveStore.recentFileName(p.source.id);
    const rewriteYear = p.purge.length + p.recent.length > 0;
    const keptYear = rewriteYear ? archiveStore.writeFileTmp(p.yearFile, p.stay) : [];
    const recentEntries = archiveStore.writeFileTmp(recentName, p.recent);
    const recentCsv = archiveStore.recentCatalogPath(p.source.id);
    writeCsvTmp(recentCsv, archiveStore.CATALOG_COLUMNS, recentEntries.map((entry) => ({
      content_hash: entry.contentHash,
      message_id: entry.messageId,
      archive_file: entry.archiveFile,
      byte_offset: entry.byteOffset,
      byte_length: entry.byteLength,
      first_seen_utc: entry.firstSeenUtc,
      first_folder: entry.firstFolder,
      source: entry.source,
    })));
    if (rewriteYear) {
      const yearPath = archiveStore.archiveFilePath(p.yearFile);
      const yearBackup = `${yearPath}.pre-recent-${stamp}`;
      fs.renameSync(yearPath, yearBackup);
      backups.push(yearBackup);
      fs.renameSync(`${yearPath}.tmp`, yearPath);
    }
    const recentPath = archiveStore.archiveFilePath(recentName);
    fs.renameSync(`${recentPath}.tmp`, recentPath);
    fs.renameSync(`${recentCsv}.tmp`, recentCsv);
    keptYear.forEach((entry) => replaced.set(entry.contentHash, entry));
    p.purge.concat(p.recent).forEach((entry) => replaced.set(entry.contentHash, null));
  });

  // catalog.csv: same rows in the same order, with the year file's new
  // offsets and without what moved or was deleted.
  const rows = readCsv(catalogFile)
    .filter((row) => replaced.get(row.content_hash) !== null)
    .map((row) => {
      const entry = replaced.get(row.content_hash);
      return entry ? { ...row, byte_offset: entry.byteOffset } : row;
    });
  writeCsvAtomic(catalogFile, archiveStore.CATALOG_COLUMNS, rows);

  const fresh = archiveStore.openArchive();
  const connection = await getConnection(config.dbPath);
  // eslint-disable-next-line no-restricted-syntax
  for (const p of plans) {
    logPurged(p.purge, now);
    // eslint-disable-next-line no-await-in-loop
    await dropFromIndex(connection, p.purge, fresh);
    saveRecentState(p.source.id, { lastMove: monthOf(now), keptDeleted: [] });
  }
  console.log(`\nDone. Backups (they still hold the deleted mail):\n  ${backups.join('\n  ')}`);
  console.log('Run npm run archive:verify; when it is clean, delete the backups.');
  console.log(`Purged content hashes are logged in ${path.join(config.archiveDir, 'purged.csv')}.`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
