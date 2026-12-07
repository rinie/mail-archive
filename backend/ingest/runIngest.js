const fs = require('node:fs');
const {
  VARCHAR, BIGINT, SMALLINT, TIMESTAMP, BOOLEAN,
} = require('@duckdb/node-api');
const config = require('../configLoader');
const { getConnection, toTimestampParam } = require('../duckdbClient');
const { discoverMboxFiles } = require('./discoverMboxFiles');
const { splitMboxMessages, parseMboxMessage } = require('./mboxParser');
const {
  getIngestState,
  setIngestState,
  needsCompactionFallback,
} = require('./ingestState');
const {
  shardPathFor, readLocations, upsertLocations, replaceLocations,
} = require('./locationIndex');
const archiveStore = require('./archiveStore');
const labelStore = require('./labelStore');

const MESSAGE_TYPES = {
  messageId: VARCHAR,
  mboxFile: VARCHAR,
  dateUtc: TIMESTAMP,
  year: SMALLINT,
  month: SMALLINT,
  fromAddr: VARCHAR,
  toAddr: VARCHAR,
  subject: VARCHAR,
  bodyText: VARCHAR,
  bodyHtml: VARCHAR,
  hasAttachments: BOOLEAN,
};

const ATTACHMENT_TYPES = {
  messageId: VARCHAR,
  attachmentIndex: SMALLINT,
  filename: VARCHAR,
  contentType: VARCHAR,
  sizeBytes: BIGINT,
};

// mailparser's output shape has surprised us once already (arrays where a
// single AddressObject was expected); DuckDB's VARCHAR binder accepts
// `string` or `null` but throws on `undefined`, so normalize defensively
// here rather than trust every field stays a plain string forever.
function orNull(value) {
  return value === undefined ? null : value;
}

// Returns true if the row was new. Attachments are only inserted for new
// rows: a message re-encountered during a full rescan already has them
// (re-inserting was the double-insertion bug the location-index migration
// found).
async function insertMessage(connection, message) {
  const reader = await connection.runAndReadAll(
    `INSERT INTO messages (
       message_id, mbox_file, date_utc, year, month,
       from_addr, to_addr, subject, body_text, body_html, has_attachments
     ) VALUES (
       $messageId, $mboxFile, $dateUtc, $year, $month,
       $fromAddr, $toAddr, $subject, $bodyText, $bodyHtml, $hasAttachments
     )
     ON CONFLICT (message_id) DO NOTHING
     RETURNING message_id`,
    {
      messageId: message.messageId,
      mboxFile: message.mboxFile,
      dateUtc: toTimestampParam(message.dateUtc),
      year: message.year,
      month: message.month,
      fromAddr: orNull(message.fromAddr),
      toAddr: orNull(message.toAddr),
      subject: orNull(message.subject),
      bodyText: orNull(message.bodyText),
      bodyHtml: orNull(message.bodyHtml),
      hasAttachments: message.hasAttachments,
    },
    MESSAGE_TYPES,
  );
  return reader.getRowObjectsJS().length > 0;
}

async function insertAttachment(connection, messageId, attachment) {
  await connection.run(
    `INSERT INTO attachments (message_id, attachment_index, filename, content_type, size_bytes)
     VALUES ($messageId, $attachmentIndex, $filename, $contentType, $sizeBytes)`,
    {
      messageId,
      attachmentIndex: attachment.attachmentIndex,
      filename: attachment.filename,
      contentType: attachment.contentType,
      sizeBytes: attachment.size,
    },
    ATTACHMENT_TYPES,
  );
}

function readTail(mboxPath, startOffset, currentSize) {
  const length = currentSize - startOffset;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(mboxPath, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, startOffset);
  } finally {
    fs.closeSync(fd);
  }
  return buffer;
}

// `ctx` (from runIngest): { archive, labels, disappeared }. archive/labels
// are null until `npm run archive:init` has run once; until then mail is
// indexed but not archived (the initial import picks it up anyway, since it
// scans every Thunderbird folder in full).
// A file Thunderbird wrote to within this many seconds may still be
// mid-write (a POP3 download or a compaction in progress).
const DEFAULT_SETTLE_SECONDS = 10;

async function ingestOneFile(connection, mboxPath, ctx = {}) {
  const { size: currentSize, mtimeMs } = fs.statSync(mboxPath);
  if (currentSize === 0) return { parsed: 0, archived: 0, fallback: false };
  const settleMs = (config.ingestSettleSeconds ?? DEFAULT_SETTLE_SECONDS) * 1000;
  const recentlyWritten = Date.now() - mtimeMs < settleMs;

  const state = await getIngestState(connection, mboxPath);
  const fallback = needsCompactionFallback(mboxPath, state);
  const startOffset = fallback || !state ? 0 : state.lastOffset;

  if (startOffset >= currentSize) {
    return { parsed: 0, archived: 0, fallback };
  }
  // A full rescan of a file that is still being written (typically a
  // compaction) waits for the next run: a half-written file would make
  // messages look moved or deleted.
  if (startOffset === 0 && recentlyWritten) {
    return {
      parsed: 0, archived: 0, fallback, deferred: true,
    };
  }

  // A scan from offset 0 sees the whole file, so whatever its previous
  // location shard knew about that's no longer here has been moved or
  // deleted in Thunderbird since.
  const fullScan = startOffset === 0;
  const hadShard = fs.existsSync(shardPathFor(mboxPath));
  const previousIds = fullScan ? new Set(readLocations(mboxPath).keys()) : null;

  const buffer = readTail(mboxPath, startOffset, currentSize);
  const rawMessages = splitMboxMessages(buffer, startOffset);
  const folder = labelStore.folderLabel(mboxPath);

  // New mail appended moments ago: the last message may still be arriving.
  // Leave it for the next run (ingest_state stops at its start), so a
  // half-written message is never archived.
  let endOffset = currentSize;
  if (recentlyWritten && !fullScan && rawMessages.length > 0) {
    endOffset = rawMessages.pop().offset;
  }

  // Location entries are collected here and flushed once at the end rather
  // than written per message -- a per-message shard rewrite would be
  // O(n^2) for a file with many new messages.
  const locationEntries = [];
  const arrivals = [];

  // Sequential on purpose: keeps memory bounded (one message decoded/
  // written at a time) and preserves file order for easier debugging.
  let parsedCount = 0;
  for (let i = 0; i < rawMessages.length; i += 1) {
    const rawMessage = rawMessages[i];
    // eslint-disable-next-line no-await-in-loop
    const { message, attachments } = await parseMboxMessage({
      mboxFile: mboxPath,
      offset: rawMessage.offset,
      raw: rawMessage.raw,
    });

    // eslint-disable-next-line no-await-in-loop
    const isNew = await insertMessage(connection, message);
    if (isNew) {
      for (let j = 0; j < attachments.length; j += 1) {
        // eslint-disable-next-line no-await-in-loop
        await insertAttachment(connection, message.messageId, attachments[j]);
      }
    }

    // Recorded unconditionally, whether or not the INSERT above was a
    // no-op: a message re-encountered during a full rescan always gets its
    // current, real location (see CONTEXT.md).
    locationEntries.push({
      messageId: message.messageId,
      byteOffset: message.byteOffset,
      byteLength: message.byteLength,
    });

    if (ctx.archive) {
      // A folder label is added only when the message newly appears in
      // that Thunderbird folder -- not on every rescan, or a full rescan
      // after compaction would put back the Inbox label on everything the
      // user archived in a client. With no previous shard to compare
      // against (e.g. a rebuilt index), only labels the message never had
      // are added, for the same reason.
      const newToFolder = !fullScan || !previousIds.has(message.messageId);
      const fresh = fullScan && !hadShard;
      if (newToFolder && !(fresh && ctx.labels.everHad(message.contentHash, folder))) {
        ctx.labels.add(message.contentHash, folder);
        ctx.labels.remove(message.contentHash, labelStore.TB_DELETED_LABEL);
      }
      arrivals.push({
        raw: rawMessage.raw,
        contentHash: message.contentHash,
        messageId: message.messageId,
        folder,
      });
    }
    parsedCount += 1;
  }

  // Archive before advancing ingest_state: if this run dies before the
  // archive commit, the next run re-reads the same tail and tries again,
  // so the archive never misses a message Thunderbird once held.
  let archived = 0;
  if (ctx.archive) {
    archived = archiveStore.appendArrivals(ctx.archive, arrivals).length;
    ctx.labels.save();
  }

  if (fullScan) {
    replaceLocations(mboxPath, locationEntries);
    const currentIds = new Set(locationEntries.map((entry) => entry.messageId));
    previousIds.forEach((messageId) => {
      if (!currentIds.has(messageId)) ctx.disappeared?.push({ mboxPath, folder, messageId });
    });
  } else if (locationEntries.length > 0) {
    upsertLocations(mboxPath, locationEntries);
  }

  await setIngestState(connection, mboxPath, {
    lastOffset: endOffset,
    fileSizeAtRun: currentSize,
  });

  return {
    parsed: parsedCount, archived, fallback, deferred: endOffset !== currentSize,
  };
}

// Classifies messages that vanished from a Thunderbird folder during this
// run, once every folder has been rescanned: still present in some other
// folder's shard -> `moved` (and the old folder's label goes); present
// nowhere -> `deleted` (folder labels kept, so the archive still knows
// where it lived, plus TB_DELETED_LABEL). The labels go on Thunderbird's
// own copy when the archive has one (another source's copy of the same
// Message-ID otherwise). A deleted message still in
// thunderbird/recent.mbox is then deleted from the archive too
// (backend/fetch/recentMail.js); in a year file it stays.
function recordDisappearances(ctx, mboxFiles, { now = new Date() } = {}) {
  if (ctx.disappeared.length === 0) return [];

  const shards = mboxFiles.map((mboxPath) => ({
    folder: labelStore.folderLabel(mboxPath),
    ids: new Set(readLocations(mboxPath).keys()),
  }));

  const wanted = new Set(ctx.disappeared.map((item) => item.messageId));
  const thunderbirdCopy = new Map();
  ctx.archive.entries.forEach((entry) => {
    if (entry.source === 'thunderbird' && wanted.has(entry.messageId)
      && !thunderbirdCopy.has(entry.messageId)) thunderbirdCopy.set(entry.messageId, entry);
  });
  const rows = ctx.disappeared.map(({ folder, messageId }) => {
    const entry = thunderbirdCopy.get(messageId) || ctx.archive.byMessageId.get(messageId);
    const hash = entry ? entry.contentHash : '';
    const stillIn = shards
      .filter((shard) => shard.folder !== folder && shard.ids.has(messageId))
      .map((shard) => shard.folder);
    if (hash && stillIn.length > 0) ctx.labels.remove(hash, folder);
    if (hash && stillIn.length === 0) ctx.labels.add(hash, labelStore.TB_DELETED_LABEL);
    return {
      detected_at: now.toISOString(),
      message_id: messageId,
      content_hash: hash,
      tb_folder: folder,
      change: stillIn.length > 0 ? 'moved' : 'deleted',
      new_folder: stillIn.join(';'),
    };
  });

  labelStore.appendTbChanges(rows);
  ctx.labels.save();
  return rows;
}

// `quiet`: only report folders where something happened (for the server's
// periodic runs). Returns totals for the run.
async function runIngest({ quiet = false } = {}) {
  const connection = await getConnection(config.dbPath);
  const mboxFiles = discoverMboxFiles(config.mailRootDir);

  const archive = archiveStore.isInitialized() ? archiveStore.openArchive() : null;
  if (!archive) {
    console.warn(
      'Archive not initialized (run `npm run archive:init` once): new mail is indexed '
      + 'but not yet copied into the archive.',
    );
  }
  const ctx = {
    archive,
    labels: archive ? labelStore.loadLabels('thunderbird') : null,
    disappeared: [],
  };

  if (!quiet) {
    console.log(`Discovered ${mboxFiles.length} mbox file(s) under ${config.mailRootDir}`);
  }

  const totals = {
    parsed: 0, archived: 0, deferred: 0, changes: [],
  };
  for (let i = 0; i < mboxFiles.length; i += 1) {
    const mboxPath = mboxFiles[i];
    // eslint-disable-next-line no-await-in-loop
    const result = await ingestOneFile(connection, mboxPath, ctx);
    totals.parsed += result.parsed;
    totals.archived += result.archived;
    if (result.deferred) totals.deferred += 1;
    const scope = result.fallback ? 'rescanned' : 'parsed';
    const note = (result.fallback ? ' (compaction fallback: full rescan)' : '')
      + (result.deferred ? ' (still being written: rest deferred to the next run)' : '');
    if (!quiet || result.parsed > 0 || result.deferred) {
      console.log(
        `${mboxPath}: ${scope} ${result.parsed} message(s), archived ${result.archived} new${note}`,
      );
    }
  }

  if (archive) {
    totals.changes = recordDisappearances(ctx, mboxFiles);
    totals.changes.forEach((change) => {
      console.log(`Thunderbird ${change.change}: ${change.message_id} from ${change.tb_folder}`);
    });
  }
  return totals;
}

// Ingest only ever reads Thunderbird's mbox files; it never rewrites them.
if (require.main === module) {
  runIngest().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = {
  runIngest, ingestOneFile, recordDisappearances, insertMessage, insertAttachment,
};
