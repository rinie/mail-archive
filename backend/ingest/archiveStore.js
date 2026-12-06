const fs = require('node:fs');
const path = require('node:path');
const config = require('../configLoader');
const { splitMboxMessages, contentHash } = require('./mboxParser');
const { readCsv, writeCsvAtomic, appendCsvRows } = require('./csvUtil');

// The archive: archive/<year>.mbox (plus undated.mbox), a directory owned by
// this project and outside Thunderbird's Mail tree, holding every message
// ever seen exactly once, byte-for-byte as Thunderbird first stored it.
// See CONTEXT.md "Decision record: storage and clients".
//
// catalog.csv is the archive's append-only table of contents and its
// commit marker: a message is in the archive once its row is in the
// catalog, never merely because its bytes are in a .mbox file. Bytes
// appended without a catalog row (a crash between the two) are an
// uncommitted tail, which openArchive() truncates away -- they're always
// still in Thunderbird and get re-appended on the next ingest.
//
// Placement: the initial import puts each message in the year of its Date
// header. Everything after that (new arrivals, including the rare late
// arrival with an old date) is appended to the *current* year's file, so a
// closed year's file is never reopened and backups skip it for good.

const CATALOG_COLUMNS = [
  'content_hash', 'message_id', 'archive_file', 'byte_offset', 'byte_length',
  'first_seen_utc', 'first_folder', 'source',
];

function archiveDir() {
  return config.archiveDir;
}

function catalogPath() {
  return path.join(archiveDir(), 'catalog.csv');
}

function archiveFileName(year) {
  return year === null || year === undefined ? 'undated.mbox' : `${year}.mbox`;
}

function isInitialized() {
  return fs.existsSync(catalogPath());
}

// Each stored message must end with a line break, or the next message's
// "From " envelope line wouldn't start a line and the boundary would be
// lost. contentHash ignores trailing line breaks, so adding one never
// changes a message's identity.
function normalizeRaw(raw) {
  return raw.length > 0 && raw[raw.length - 1] === 0x0a
    ? raw
    : Buffer.concat([raw, Buffer.from('\n', 'latin1')]);
}

function readRange(filePath, offset, length) {
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, offset);
  } finally {
    fs.closeSync(fd);
  }
  return buffer;
}

function indexCatalog(entries) {
  const byHash = new Map();
  const byMessageId = new Map();
  entries.forEach((entry) => {
    byHash.set(entry.contentHash, entry);
    // Two different messages can share a Message-ID (e.g. a mailing-list
    // copy with a footer). The index keeps one row per message_id, so
    // message_id lookups resolve to the first one archived.
    if (!byMessageId.has(entry.messageId)) byMessageId.set(entry.messageId, entry);
  });
  return { entries, byHash, byMessageId };
}

function loadCatalogEntries() {
  return readCsv(catalogPath()).map((row) => ({
    contentHash: row.content_hash,
    messageId: row.message_id,
    archiveFile: row.archive_file,
    byteOffset: Number(row.byte_offset),
    byteLength: Number(row.byte_length),
    firstSeenUtc: row.first_seen_utc,
    firstFolder: row.first_folder,
    source: row.source || 'thunderbird',
  }));
}

function toCatalogRow(entry) {
  return {
    content_hash: entry.contentHash,
    message_id: entry.messageId,
    archive_file: entry.archiveFile,
    byte_offset: entry.byteOffset,
    byte_length: entry.byteLength,
    first_seen_utc: entry.firstSeenUtc,
    first_folder: entry.firstFolder,
    source: entry.source,
  };
}

// End of the last committed message, per archive file.
function committedEnds(entries) {
  const ends = new Map();
  entries.forEach((entry) => {
    const end = entry.byteOffset + entry.byteLength;
    if (end > (ends.get(entry.archiveFile) || 0)) ends.set(entry.archiveFile, end);
  });
  return ends;
}

// Every .mbox file in the archive, as a catalog-style relative name with
// forward slashes ("2007.mbox", "gmail/2009.mbox"): sources other than
// Thunderbird keep their year files in a subdirectory named after them.
function listArchiveFiles() {
  const found = [];
  const walk = (dir, prefix) => {
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
      } else if (entry.name.endsWith('.mbox')) {
        found.push(`${prefix}${entry.name}`);
      }
    });
  };
  walk(archiveDir(), '');
  return found.sort();
}

function archiveFilePath(name) {
  return path.join(archiveDir(), ...name.split('/'));
}

// Loads the catalog and repairs the one state a crash can leave behind:
// bytes appended to an archive file without their catalog rows. A file
// *shorter* than its catalog says is real damage and stops everything.
function openArchive() {
  const entries = loadCatalogEntries();
  const ends = committedEnds(entries);
  listArchiveFiles()
    .forEach((name) => {
      const filePath = archiveFilePath(name);
      const { size } = fs.statSync(filePath);
      const committed = ends.get(name) || 0;
      if (size < committed) {
        throw new Error(
          `${filePath} is ${size} bytes but catalog.csv says ${committed} bytes are committed -- `
          + 'the archive is damaged; restore it from backup before ingesting.',
        );
      }
      if (size > committed) {
        console.warn(
          `${filePath}: removing ${size - committed} uncommitted byte(s) `
          + 'left by an interrupted append.',
        );
        fs.truncateSync(filePath, committed);
      }
    });
  return indexCatalog(entries);
}

// Appends newly arrived messages (not yet in the catalog): append + fsync
// per target file, read every message back and check its hash, and only
// then commit the catalog rows. Returns the committed entries.
// `items`: [{ raw, contentHash, messageId, folder, source?, archiveFile? }].
// `archiveFile` defaults to the current year's top-level file (Thunderbird
// arrivals); fetchers pass their own ("gmail/2009.mbox" during a backfill).
// `source` names where the message came from (default 'thunderbird').
function appendArrivals(archive, items, { now = new Date() } = {}) {
  const fresh = [];
  const seen = new Set();
  items.forEach((item) => {
    if (archive.byHash.has(item.contentHash) || seen.has(item.contentHash)) return;
    seen.add(item.contentHash);
    fresh.push(item);
  });
  if (fresh.length === 0) return [];

  const firstSeenUtc = now.toISOString();
  const byFile = new Map();
  fresh.forEach((item) => {
    const name = item.archiveFile || archiveFileName(now.getFullYear());
    if (!byFile.has(name)) byFile.set(name, []);
    byFile.get(name).push(item);
  });

  const newEntries = [];
  byFile.forEach((fileItems, name) => {
    const filePath = archiveFilePath(name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let offset = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
    const buffers = [];
    fileItems.forEach((item) => {
      const bytes = normalizeRaw(item.raw);
      buffers.push(bytes);
      newEntries.push({
        contentHash: item.contentHash,
        messageId: item.messageId,
        archiveFile: name,
        byteOffset: offset,
        byteLength: bytes.length,
        firstSeenUtc,
        firstFolder: item.folder,
        source: item.source || 'thunderbird',
      });
      offset += bytes.length;
    });
    const fd = fs.openSync(filePath, 'a');
    try {
      fs.writeSync(fd, Buffer.concat(buffers));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  });

  newEntries.forEach((entry) => {
    const filePath = archiveFilePath(entry.archiveFile);
    const readBack = readRange(filePath, entry.byteOffset, entry.byteLength);
    if (contentHash(readBack) !== entry.contentHash) {
      throw new Error(
        `Archive append verification failed for ${entry.messageId} in ${filePath}; `
        + 'nothing was committed (the next run removes the uncommitted bytes).',
      );
    }
  });

  appendCsvRows(catalogPath(), CATALOG_COLUMNS, newEntries.map(toCatalogRow));
  newEntries.forEach((entry) => {
    archive.entries.push(entry);
    archive.byHash.set(entry.contentHash, entry);
    if (!archive.byMessageId.has(entry.messageId)) archive.byMessageId.set(entry.messageId, entry);
  });
  return newEntries;
}

// One-time initial build from metadata gathered by scanning every
// Thunderbird folder. `items`: [{ sourceFile, byteOffset, byteLength,
// contentHash, messageId, year, dateMs, folder }] in discovery order; the
// first occurrence of each content hash wins. Each year file is written to
// a .tmp sibling, re-split and hash-checked message by message, and only
// then renamed into place; catalog.csv is written last, as the commit.
function buildInitialArchive(items, { now = new Date() } = {}) {
  if (isInitialized()) {
    throw new Error(`${catalogPath()} already exists -- the archive is already initialized.`);
  }
  fs.mkdirSync(archiveDir(), { recursive: true });

  const unique = [];
  const seen = new Set();
  items.forEach((item) => {
    if (seen.has(item.contentHash)) return;
    seen.add(item.contentHash);
    unique.push(item);
  });

  const byFile = new Map();
  unique.forEach((item) => {
    const name = archiveFileName(item.year);
    if (!byFile.has(name)) byFile.set(name, []);
    byFile.get(name).push(item);
  });

  const sourceFds = new Map();
  const sourceFd = (file) => {
    if (!sourceFds.has(file)) sourceFds.set(file, fs.openSync(file, 'r'));
    return sourceFds.get(file);
  };

  const firstSeenUtc = now.toISOString();
  const allEntries = [];
  try {
    Array.from(byFile.keys()).sort().forEach((name) => {
      // Oldest first within a year; undated messages keep discovery order.
      const fileItems = byFile.get(name)
        .map((item, index) => ({ item, index }))
        .sort((a, b) => ((a.item.dateMs ?? 0) - (b.item.dateMs ?? 0)) || (a.index - b.index))
        .map(({ item }) => item);

      const finalPath = path.join(archiveDir(), name);
      const tmpPath = `${finalPath}.tmp`;
      const out = fs.openSync(tmpPath, 'w');
      const fileEntries = [];
      let offset = 0;
      try {
        fileItems.forEach((item) => {
          const raw = Buffer.alloc(item.byteLength);
          fs.readSync(sourceFd(item.sourceFile), raw, 0, item.byteLength, item.byteOffset);
          if (contentHash(raw) !== item.contentHash) {
            throw new Error(
              `${item.sourceFile} changed while building the archive `
              + `(${item.messageId}); aborting.`,
            );
          }
          const bytes = normalizeRaw(raw);
          fs.writeSync(out, bytes);
          fileEntries.push({
            contentHash: item.contentHash,
            messageId: item.messageId,
            archiveFile: name,
            byteOffset: offset,
            byteLength: bytes.length,
            firstSeenUtc,
            firstFolder: item.folder,
            source: item.source || 'thunderbird',
          });
          offset += bytes.length;
        });
        fs.fsyncSync(out);
      } finally {
        fs.closeSync(out);
      }

      // Independent check: split the written file exactly as any later
      // reader would, and require the same messages at the same offsets.
      const pieces = splitMboxMessages(fs.readFileSync(tmpPath), 0);
      if (pieces.length !== fileEntries.length) {
        throw new Error(
          `${tmpPath}: expected ${fileEntries.length} messages, found ${pieces.length}; aborting.`,
        );
      }
      pieces.forEach((piece, i) => {
        const expected = fileEntries[i];
        if (piece.offset !== expected.byteOffset || piece.raw.length !== expected.byteLength
          || contentHash(piece.raw) !== expected.contentHash) {
          throw new Error(
            `${tmpPath}: message ${i} (${expected.messageId}) did not verify; aborting.`,
          );
        }
      });

      fs.renameSync(tmpPath, finalPath);
      allEntries.push(...fileEntries);
    });
  } finally {
    sourceFds.forEach((fd) => fs.closeSync(fd));
  }

  writeCsvAtomic(catalogPath(), CATALOG_COLUMNS, allEntries.map(toCatalogRow));
  return indexCatalog(allEntries);
}

// Cached catalog for read paths (retrieval), reloaded when catalog.csv
// changes on disk.
let cached = null;
function currentCatalog() {
  const stat = fs.statSync(catalogPath());
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  if (!cached || cached.stamp !== stamp) {
    cached = { stamp, archive: indexCatalog(loadCatalogEntries()) };
  }
  return cached.archive;
}

// Where a message's bytes live in the archive: { filePath, byteOffset,
// byteLength, contentHash } or null.
function locateMessage(messageId) {
  const entry = currentCatalog().byMessageId.get(messageId);
  if (!entry) return null;
  return {
    filePath: path.join(archiveDir(), entry.archiveFile),
    byteOffset: entry.byteOffset,
    byteLength: entry.byteLength,
    contentHash: entry.contentHash,
  };
}

module.exports = {
  CATALOG_COLUMNS,
  archiveDir,
  catalogPath,
  archiveFileName,
  archiveFilePath,
  listArchiveFiles,
  isInitialized,
  readRange,
  openArchive,
  appendArrivals,
  buildInitialArchive,
  loadCatalogEntries,
  locateMessage,
};
