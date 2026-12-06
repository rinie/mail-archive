const fs = require('node:fs');
const path = require('node:path');
const { DuckDBInstance } = require('@duckdb/node-api');
const config = require('../configLoader');
const archiveStore = require('./archiveStore');
const { parseMboxMessage } = require('./mboxParser');
const { SCHEMA_SQL } = require('../duckdbClient');
const { insertMessage, insertAttachment } = require('./runIngest');

// Rebuilds the search index (mail.duckdb) from the archive alone: every
// catalog entry is read back from archive/, parsed, and indexed, in the
// order it was archived (so a Message-ID shared by several copies resolves
// to the first one, as in the live index). Covers fetched mail (Gmail,
// POP3) as well as Thunderbird's, so archive/ + config.js are a complete
// backup.
//
//   npm run index:rebuild               build <dbPath>.rebuild, leave the live index alone
//   npm run index:rebuild -- --replace  then swap it in; the old one is kept as
//                                       <dbPath>.pre-rebuild-<time> (stop the server first)
//
// The rebuilt index has no ingest_state, so the next ingest rescans every
// Thunderbird folder once in full; that only re-checks, nothing is
// archived twice (content hashes) and folder moves come from locations/.

const BATCH = 500;

function rebuildPath() {
  return `${config.dbPath}.rebuild`;
}

function removeDbFiles(dbPath) {
  [dbPath, `${dbPath}.wal`].forEach((file) => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  });
}

async function buildIndex(dbPath, { quiet = false } = {}) {
  removeDbFiles(dbPath);
  const entries = archiveStore.loadCatalogEntries();
  const instance = await DuckDBInstance.create(dbPath);
  const connection = await instance.connect();
  await connection.run(SCHEMA_SQL);

  const fds = new Map();
  const fdFor = (archiveFile) => {
    if (!fds.has(archiveFile)) {
      fds.set(archiveFile, fs.openSync(path.join(archiveStore.archiveDir(), archiveFile), 'r'));
    }
    return fds.get(archiveFile);
  };
  const totals = {
    copies: entries.length, indexed: 0, sameMessageId: 0, idMismatches: 0,
  };
  const started = Date.now();
  try {
    for (let start = 0; start < entries.length; start += BATCH) {
      // eslint-disable-next-line no-await-in-loop
      await connection.run('BEGIN TRANSACTION');
      const batch = entries.slice(start, start + BATCH);
      // eslint-disable-next-line no-restricted-syntax
      for (const entry of batch) {
        const raw = Buffer.alloc(entry.byteLength);
        fs.readSync(fdFor(entry.archiveFile), raw, 0, entry.byteLength, entry.byteOffset);
        // eslint-disable-next-line no-await-in-loop
        const { message, attachments } = await parseMboxMessage({
          mboxFile: entry.firstFolder, offset: entry.byteOffset, raw,
        });
        if (message.messageId !== entry.messageId) totals.idMismatches += 1;
        // eslint-disable-next-line no-await-in-loop
        if (await insertMessage(connection, message)) {
          totals.indexed += 1;
          // eslint-disable-next-line no-restricted-syntax
          for (const attachment of attachments) {
            // eslint-disable-next-line no-await-in-loop
            await insertAttachment(connection, message.messageId, attachment);
          }
        } else {
          totals.sameMessageId += 1;
        }
      }
      // eslint-disable-next-line no-await-in-loop
      await connection.run('COMMIT');
      if (!quiet) {
        const done = Math.min(start + BATCH, entries.length);
        process.stdout.write(`\r  ${done} / ${entries.length} copies`);
      }
    }
    await connection.run('CHECKPOINT');
  } finally {
    fds.forEach((fd) => fs.closeSync(fd));
    connection.closeSync();
    instance.closeSync();
  }
  totals.seconds = (Date.now() - started) / 1000;
  if (!quiet) process.stdout.write('\n');
  return totals;
}

function replaceLiveIndex(builtPath) {
  const live = config.dbPath;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const kept = `${live}.pre-rebuild-${stamp}`;
  if (fs.existsSync(live)) {
    try {
      fs.renameSync(live, kept);
    } catch (err) {
      throw new Error(
        `Could not move the live index aside (${err.code}); is the JMAP server running? `
        + 'Stop it first: Stop-ScheduledTask -TaskName \'mail-archive JMAP server\'',
      );
    }
    if (fs.existsSync(`${live}.wal`)) fs.renameSync(`${live}.wal`, `${kept}.wal`);
  }
  fs.renameSync(builtPath, live);
  return kept;
}

async function main() {
  const replace = process.argv.includes('--replace');
  if (!archiveStore.isInitialized()) {
    throw new Error('No archive to rebuild from (run `npm run archive:init` first).');
  }
  const target = rebuildPath();
  console.log(`Rebuilding the index from ${archiveStore.archiveDir()} into ${target}`);
  const totals = await buildIndex(target);
  console.log(
    `${totals.copies} archived copies -> ${totals.indexed} indexed messages `
    + `(${totals.sameMessageId} further copies share a Message-ID) `
    + `in ${totals.seconds.toFixed(0)} s`,
  );
  if (totals.idMismatches > 0) {
    console.log(`Note: ${totals.idMismatches} copies parse to a different Message-ID `
      + 'than their catalog row.');
  }
  if (replace) {
    const kept = replaceLiveIndex(target);
    console.log(`Live index replaced; the old one is kept as ${kept}`);
  } else {
    console.log('Live index untouched. To use the rebuilt one: npm run index:rebuild -- --replace');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { buildIndex, rebuildPath, replaceLiveIndex };
