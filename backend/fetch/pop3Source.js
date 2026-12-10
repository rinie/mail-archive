const path = require('node:path');
const { Pop3Client } = require('./pop3Client');
const { sourcePassword } = require('./secrets');
const { storeFetched } = require('./arrivals');
const { readCsv } = require('../ingest/csvUtil');
const archiveStore = require('../ingest/archiveStore');
const { purgedPath } = require('./recentMail');
const { loadSeenKeys, appendSeen, sourceDir } = require('./sourceState');

// Fetches new mail from a POP3 account into the archive. Mail stays on the
// server unless the source has deleteAfterArchive: true (KuK, the account
// that is answered from Bulwark; xs4all is left to Thunderbird). Then every
// message on the server whose content is safely in the archive (catalog or
// recent catalog, written with fsync; or deleted for good there, purged.csv)
// is deleted at the end of the run. Which messages are new is decided
// by their UIDL, recorded in archive/sources/<id>/seen.csv. The first run
// downloads everything still on the server (the backfill); a message that
// Thunderbird already archived from the same account has the same content
// hash and is only labelled, not stored again.

const BATCH = 50;

// DELE for every server message (from UIDL at the start of the run) whose
// UIDL was fetched and whose content hash is in the archive or purged.csv.
// Returns how many were marked; the server deletes them at QUIT.
async function deleteArchived(client, source, entries) {
  const hashOf = new Map(readCsv(path.join(sourceDir(source.id), 'seen.csv'))
    .map((row) => [row.key, row.content_hash]));
  const safe = new Set(archiveStore.loadCatalogEntries({ withShadowed: true })
    .map((entry) => entry.contentHash));
  readCsv(purgedPath()).forEach((row) => safe.add(row.content_hash));
  const doomed = entries.filter((entry) => safe.has(hashOf.get(entry.uidl)));
  // eslint-disable-next-line no-restricted-syntax
  for (const entry of doomed) {
    // eslint-disable-next-line no-await-in-loop
    await client.dele(entry.number);
  }
  return doomed.length;
}

async function fetchPop3Source(source, ctx, { budget = Infinity } = {}) {
  const client = new Pop3Client({
    host: source.host, port: source.port ?? 995, secure: source.secure ?? true, tls: source.tls,
  });
  const inbox = source.labelPrefix ? `${source.labelPrefix}/Inbox` : 'Inbox';
  const seen = loadSeenKeys(source.id);
  let fetchedCount = 0;
  let archived = 0;
  let caughtUp = true;
  let deleted = 0;
  let entries = [];
  await client.connect();
  try {
    await client.login(source.user, sourcePassword(source));
    entries = await client.uidl();
    const fresh = entries.filter((entry) => !seen.has(entry.uidl));
    for (let i = 0; i < fresh.length;) {
      if (fetchedCount >= budget) {
        caughtUp = false;
        break;
      }
      const chunk = fresh.slice(i, i + Math.min(BATCH, budget - fetchedCount));
      i += chunk.length;
      const fetched = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const entry of chunk) {
        fetched.push({
          // eslint-disable-next-line no-await-in-loop
          rfc822: await client.retr(entry.number),
          date: new Date(),
          folder: 'INBOX',
          labels: [inbox],
          keywords: [],
          key: entry.uidl,
        });
      }
      // eslint-disable-next-line no-await-in-loop
      const result = await storeFetched(ctx, fetched);
      appendSeen(source.id, result.rows);
      archived += result.archived;
      fetchedCount += fetched.length;
    }
    if (source.deleteAfterArchive === true) deleted = await deleteArchived(client, source, entries);
  } finally {
    await client.quit();
  }
  return {
    fetched: fetchedCount, archived, caughtUp, deleted,
  };
}

module.exports = { fetchPop3Source };
