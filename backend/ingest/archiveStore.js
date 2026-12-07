const fs = require('node:fs');
const path = require('node:path');
const config = require('../configLoader');
const { splitMboxMessages, contentHash } = require('./mboxParser');
const {
  readCsv, writeCsvTmp, writeCsvAtomic, appendCsvRows,
} = require('./csvUtil');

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
//
// Recent mail: every source (Thunderbird, Gmail, the POP3 accounts) keeps
// its new mail in <source>/recent.mbox, with its own catalog
// <source>/recent.csv, instead of the year file (archive:init and a
// fetcher's first full download still write year files). That file may be
// rewritten: mail deleted at the source during the recent period can be
// cut out of it for good (purge; Gmail so far), and once a month mail past
// the recent period moves on to the current year's file (appended there
// and to catalog.csv, then cut from recent.mbox). So year files stay
// append-only. See backend/fetch/recentMail.js.
// A rewrite writes recent.mbox.tmp and recent.csv.tmp, then a recent.swap
// marker, then renames both into place; openArchive() finishes a rewrite
// that was interrupted after the marker and discards one from before it.
// A message both in catalog.csv and recent.csv (a move interrupted before
// the rewrite) counts as moved: the year file's copy wins.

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

const RECENT_MBOX = 'recent.mbox';
const RECENT_CATALOG = 'recent.csv';
const RECENT_SWAP = 'recent.swap';

function recentFileName(sourceId) {
  return `${sourceId}/${RECENT_MBOX}`;
}

function isRecentFile(name) {
  return name.split('/').pop() === RECENT_MBOX;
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

function readCatalog(file) {
  return readCsv(file).map((row) => ({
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

// Source directories that have a recent.csv ("gmail").
function recentSources() {
  if (!fs.existsSync(archiveDir())) return [];
  return fs.readdirSync(archiveDir(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()
      && fs.existsSync(path.join(archiveDir(), entry.name, RECENT_CATALOG)))
    .map((entry) => entry.name)
    .sort();
}

function recentCatalogPath(sourceId) {
  return path.join(archiveDir(), sourceId, RECENT_CATALOG);
}

// catalog.csv plus every recent.csv. withShadowed: also the recent rows
// whose message is in catalog.csv already (an interrupted move).
function loadCatalogEntries({ withShadowed = false } = {}) {
  const main = readCatalog(catalogPath());
  const inMain = new Set(main.map((entry) => entry.contentHash));
  const recent = recentSources().flatMap((id) => readCatalog(recentCatalogPath(id)));
  return main.concat(withShadowed ? recent : recent.filter((e) => !inMain.has(e.contentHash)));
}

function catalogFileFor(archiveFile) {
  return isRecentFile(archiveFile)
    ? recentCatalogPath(archiveFile.split('/')[0])
    : catalogPath();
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

// When a message arrived, from its mbox envelope line ("From - Sat Dec 05
// 12:00:00 2026": Thunderbird's delivery time, Gmail's INTERNALDATE, the
// POP3 fetch time). null if unreadable.
function arrivalDate(entry) {
  const length = Math.min(entry.byteLength, 200);
  const head = readRange(archiveFilePath(entry.archiveFile), entry.byteOffset, length)
    .toString('latin1');
  const match = /^From \S+ +([^\r\n]+)/.exec(head);
  const date = match ? new Date(match[1].trim()) : null;
  return date && !Number.isNaN(date.valueOf()) ? date : null;
}

// Writes <name>.tmp holding exactly `keep` (entries of any archive file;
// written in file and offset order), reads it back and checks every
// message. Returns the entries as they are in the new file.
function writeFileTmp(name, keep) {
  const tmpPath = `${archiveFilePath(name)}.tmp`;
  fs.mkdirSync(path.dirname(tmpPath), { recursive: true });
  const sorted = keep.slice().sort((a, b) => (a.archiveFile < b.archiveFile ? -1 : 0)
    || (a.archiveFile > b.archiveFile ? 1 : 0) || (a.byteOffset - b.byteOffset));
  const rewritten = [];
  const sources = new Map();
  const out = fs.openSync(tmpPath, 'w');
  try {
    let offset = 0;
    sorted.forEach((entry) => {
      if (!sources.has(entry.archiveFile)) {
        sources.set(entry.archiveFile, fs.openSync(archiveFilePath(entry.archiveFile), 'r'));
      }
      const raw = Buffer.alloc(entry.byteLength);
      fs.readSync(sources.get(entry.archiveFile), raw, 0, entry.byteLength, entry.byteOffset);
      fs.writeSync(out, raw);
      rewritten.push({ ...entry, archiveFile: name, byteOffset: offset });
      offset += entry.byteLength;
    });
    fs.fsyncSync(out);
  } finally {
    fs.closeSync(out);
    sources.forEach((fd) => fs.closeSync(fd));
  }
  const data = fs.readFileSync(tmpPath);
  const pieces = splitMboxMessages(data, 0);
  const ok = pieces.length === rewritten.length && pieces.every((piece, i) => (
    piece.offset === rewritten[i].byteOffset && piece.raw.length === rewritten[i].byteLength
    && contentHash(piece.raw) === rewritten[i].contentHash));
  if (!ok) {
    fs.unlinkSync(tmpPath);
    throw new Error(`${tmpPath} did not verify after rewriting; nothing was changed.`);
  }
  return rewritten;
}

function recentPaths(name) {
  const dir = path.dirname(archiveFilePath(name));
  return {
    mbox: path.join(dir, RECENT_MBOX),
    csv: path.join(dir, RECENT_CATALOG),
    swap: path.join(dir, RECENT_SWAP),
  };
}

// Finishes (marker present) or discards (no marker) recent.mbox rewrites
// a crash interrupted.
function recoverRecentSwaps() {
  if (!fs.existsSync(archiveDir())) return;
  fs.readdirSync(archiveDir(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .forEach((entry) => {
      const p = recentPaths(recentFileName(entry.name));
      if (fs.existsSync(p.swap)) {
        [p.mbox, p.csv].forEach((file) => {
          if (fs.existsSync(`${file}.tmp`)) fs.renameSync(`${file}.tmp`, file);
        });
        fs.unlinkSync(p.swap);
        console.warn(`${p.mbox}: finished a rewrite that was interrupted.`);
      } else {
        [p.mbox, p.csv].forEach((file) => {
          if (fs.existsSync(`${file}.tmp`)) fs.unlinkSync(`${file}.tmp`);
        });
      }
    });
}

// Copies entries (from any archive file) to the end of `toFile`, verifies
// them and commits them in that file's catalog. Returns the new entries.
function copyEntriesTo(entries, toFile) {
  if (entries.length === 0) return [];
  const toPath = archiveFilePath(toFile);
  fs.mkdirSync(path.dirname(toPath), { recursive: true });
  let offset = fs.existsSync(toPath) ? fs.statSync(toPath).size : 0;
  const buffers = [];
  const copied = entries.map((entry) => {
    const raw = readRange(archiveFilePath(entry.archiveFile), entry.byteOffset, entry.byteLength);
    buffers.push(raw);
    const copy = { ...entry, archiveFile: toFile, byteOffset: offset };
    offset += raw.length;
    return copy;
  });
  const fd = fs.openSync(toPath, 'a');
  try {
    fs.writeSync(fd, Buffer.concat(buffers));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  copied.forEach((entry) => {
    if (contentHash(readRange(toPath, entry.byteOffset, entry.byteLength)) !== entry.contentHash) {
      throw new Error(`Copy to ${toPath} did not verify; nothing was committed.`);
    }
  });
  appendCsvRows(catalogFileFor(toFile), CATALOG_COLUMNS, copied.map(toCatalogRow));
  return copied;
}

// Rewrites a recent.mbox: `drop` (content hashes) are removed for good;
// `move` (content hashes) are first appended to `moveTo` (a year file)
// and committed there. Updates `archive` in place. Returns { dropped,
// moved, kept } (entries; kept with their new offsets).
function rewriteRecent(archive, name, { drop = new Set(), move = new Set(), moveTo = null } = {}) {
  if (!isRecentFile(name)) throw new Error(`${name} is not a recent.mbox`);
  const current = archive.entries.filter((entry) => entry.archiveFile === name);
  const dropped = current.filter((entry) => drop.has(entry.contentHash));
  const toMove = current.filter((entry) => !drop.has(entry.contentHash)
    && move.has(entry.contentHash));
  if (toMove.length > 0 && !moveTo) throw new Error('rewriteRecent: move without moveTo');
  const moved = copyEntriesTo(toMove, moveTo);
  const gone = new Set([...dropped, ...toMove].map((entry) => entry.contentHash));
  const kept = writeFileTmp(name, current.filter((entry) => !gone.has(entry.contentHash)));
  const p = recentPaths(name);
  writeCsvTmp(p.csv, CATALOG_COLUMNS, kept.map(toCatalogRow));
  fs.writeFileSync(p.swap, 'rewrite in progress\n');
  fs.renameSync(`${p.mbox}.tmp`, p.mbox);
  fs.renameSync(`${p.csv}.tmp`, p.csv);
  fs.unlinkSync(p.swap);

  const others = archive.entries.filter((entry) => entry.archiveFile !== name
    && !gone.has(entry.contentHash));
  Object.assign(archive, indexCatalog(others.concat(moved, kept)));
  return { dropped, moved, kept };
}

// Loads the catalog and repairs the one state a crash can leave behind:
// bytes appended to an archive file without their catalog rows. A file
// *shorter* than its catalog says is real damage and stops everything.
function openArchive() {
  recoverRecentSwaps();
  const entries = loadCatalogEntries({ withShadowed: true });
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
  const archive = indexCatalog(loadCatalogEntries());
  // Finish a move to a year file that was interrupted before recent.mbox
  // was rewritten: drop the recent copies.
  const shadowedIn = new Set(entries
    .filter((entry) => isRecentFile(entry.archiveFile)
      && archive.byHash.get(entry.contentHash) !== undefined
      && archive.byHash.get(entry.contentHash).archiveFile !== entry.archiveFile)
    .map((entry) => entry.archiveFile));
  shadowedIn.forEach((name) => rewriteRecent(archive, name));
  return archive;
}

// Appends newly arrived messages (not yet in the catalog): append + fsync
// per target file, read every message back and check its hash, and only
// then commit the catalog rows. Returns the committed entries.
// `items`: [{ raw, contentHash, messageId, folder, source?, archiveFile? }].
// `archiveFile` defaults to the source's recent.mbox (Thunderbird
// arrivals: thunderbird/recent.mbox); fetchers pass their own.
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
    const name = item.archiveFile || recentFileName(item.source || 'thunderbird');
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

  const byCatalog = new Map();
  newEntries.forEach((entry) => {
    const file = catalogFileFor(entry.archiveFile);
    if (!byCatalog.has(file)) byCatalog.set(file, []);
    byCatalog.get(file).push(toCatalogRow(entry));
  });
  byCatalog.forEach((rows, file) => appendCsvRows(file, CATALOG_COLUMNS, rows));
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
  const stamp = [catalogPath(), ...recentSources().map(recentCatalogPath)]
    .map((file) => {
      const stat = fs.statSync(file);
      return `${stat.size}:${stat.mtimeMs}`;
    })
    .join('|');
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
  recentFileName,
  isRecentFile,
  recentSources,
  recentCatalogPath,
  catalogFileFor,
  writeFileTmp,
  rewriteRecent,
  arrivalDate,
  listArchiveFiles,
  isInitialized,
  readRange,
  openArchive,
  appendArrivals,
  buildInitialArchive,
  loadCatalogEntries,
  locateMessage,
};
