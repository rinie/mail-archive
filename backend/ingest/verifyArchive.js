const fs = require('node:fs');
const path = require('node:path');
const { DuckDBInstance } = require('@duckdb/node-api');
const config = require('../configLoader');
const { discoverMboxFiles } = require('./discoverMboxFiles');
const { splitMboxMessages, contentHash } = require('./mboxParser');
const archiveStore = require('./archiveStore');
const labelStore = require('./labelStore');
const { readCsv } = require('./csvUtil');

// Read-only check of the archive. Never modifies anything (unlike
// openArchive, it doesn't truncate an uncommitted tail -- it reports it).
//
//   1. every archive file is exactly its catalog rows, back to back, with
//      no gaps, overlaps or trailing uncommitted bytes;
//   2. every catalog row's bytes start a message and hash to its hash;
//   3. every message currently in any Thunderbird folder is in the archive;
//   4. every archived message has at least one label;
//   5. every message in mail.duckdb resolves to an archived message
//      (skipped if the database is locked by a running server).
//
//   node backend/ingest/verifyArchive.js      (npm run archive:verify)

const SAMPLE = 5;

function checkArchiveFiles(entries, problems) {
  const byFile = new Map();
  entries.forEach((entry) => {
    if (!byFile.has(entry.archiveFile)) byFile.set(entry.archiveFile, []);
    byFile.get(entry.archiveFile).push(entry);
  });

  const onDisk = fs.readdirSync(archiveStore.archiveDir()).filter((name) => name.endsWith('.mbox'));
  onDisk.filter((name) => !byFile.has(name)).forEach((name) => {
    problems.push(`${name} has no catalog rows`);
  });

  let checked = 0;
  byFile.forEach((fileEntries, name) => {
    const filePath = path.join(archiveStore.archiveDir(), name);
    if (!fs.existsSync(filePath)) {
      problems.push(`${name} is in the catalog but missing on disk`);
      return;
    }
    const data = fs.readFileSync(filePath);
    let expectedOffset = 0;
    fileEntries.sort((a, b) => a.byteOffset - b.byteOffset).forEach((entry) => {
      if (entry.byteOffset !== expectedOffset) {
        problems.push(
          `${name}: gap or overlap at ${entry.byteOffset} (expected ${expectedOffset})`,
        );
      }
      expectedOffset = entry.byteOffset + entry.byteLength;
      const raw = data.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
      if (raw.toString('latin1', 0, 5) !== 'From ') {
        problems.push(`${name}: ${entry.messageId} doesn't start with a From line`);
      } else if (contentHash(raw) !== entry.contentHash) {
        problems.push(`${name}: ${entry.messageId} hash mismatch`);
      }
      checked += 1;
    });
    if (data.length !== expectedOffset) {
      const extra = data.length - expectedOffset;
      problems.push(`${name}: ${extra} byte(s) beyond the catalog (uncommitted tail?)`);
    }
    const pieces = splitMboxMessages(data, 0);
    if (pieces.length !== fileEntries.length) {
      problems.push(
        `${name}: splits into ${pieces.length} messages, catalog has ${fileEntries.length}`,
      );
    }
  });
  return checked;
}

function checkThunderbirdCoverage(byHash, problems) {
  const missing = [];
  let total = 0;
  discoverMboxFiles(config.mailRootDir).forEach((mboxPath) => {
    splitMboxMessages(fs.readFileSync(mboxPath), 0).forEach((piece) => {
      total += 1;
      if (!byHash.has(contentHash(piece.raw))) {
        missing.push(`${labelStore.folderLabel(mboxPath)} @${piece.offset}`);
      }
    });
  });
  if (missing.length > 0) {
    problems.push(
      `${missing.length} Thunderbird message(s) not in the archive, `
      + `e.g. ${missing.slice(0, SAMPLE).join(', ')}`,
    );
  }
  return total;
}

async function checkIndexCoverage(byMessageId, problems) {
  if (!fs.existsSync(config.dbPath)) return 'no database';
  let instance;
  try {
    instance = await DuckDBInstance.create(config.dbPath, { access_mode: 'READ_ONLY' });
  } catch (err) {
    return `skipped (${err.message.split('\n')[0]})`;
  }
  const connection = await instance.connect();
  const reader = await connection.runAndReadAll('SELECT message_id FROM messages');
  const ids = reader.getRowObjectsJS().map((row) => row.message_id);
  const missing = ids.filter((id) => !byMessageId.has(id));
  if (missing.length > 0) {
    problems.push(
      `${missing.length} indexed message(s) not in the archive, `
      + `e.g. ${missing.slice(0, SAMPLE).join(', ')}`,
    );
  }
  return `${ids.length} indexed message(s) checked`;
}

async function main() {
  if (!archiveStore.isInitialized()) {
    throw new Error('Archive not initialized; run `npm run archive:init` first.');
  }
  const problems = [];
  const entries = archiveStore.loadCatalogEntries();

  const byHash = new Map();
  const byMessageId = new Map();
  entries.forEach((entry) => {
    if (byHash.has(entry.contentHash)) problems.push(`catalog lists ${entry.contentHash} twice`);
    byHash.set(entry.contentHash, entry);
    if (!byMessageId.has(entry.messageId)) byMessageId.set(entry.messageId, entry);
  });

  const checked = checkArchiveFiles(entries, problems);
  const tbTotal = checkThunderbirdCoverage(byHash, problems);

  const labelled = new Set(readCsv(labelStore.labelsPath()).map((row) => row.content_hash));
  const unlabelled = entries.filter((entry) => !labelled.has(entry.contentHash)).length;
  if (unlabelled > 0) problems.push(`${unlabelled} archived message(s) have no label`);

  const indexNote = await checkIndexCoverage(byMessageId, problems);

  console.log(`Archive: ${entries.length} message(s) in catalog, ${checked} verified by hash`);
  console.log(`Thunderbird: ${tbTotal} message(s) across all folders checked for coverage`);
  console.log(`Index: ${indexNote}`);
  if (problems.length === 0) {
    console.log('OK: no problems found.');
  } else {
    console.log(`${problems.length} problem(s):`);
    problems.forEach((problem) => console.log(`  - ${problem}`));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main };
