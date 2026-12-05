const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DuckDBInstance } = require('@duckdb/node-api');
const { simpleParser } = require('mailparser');
const config = require('../configLoader');
const archiveStore = require('../ingest/archiveStore');
const labelStore = require('../ingest/labelStore');
const { readCsv, writeCsvAtomic } = require('../ingest/csvUtil');
const { unwrapEnvelope } = require('../ingest/mboxParser');

// In-memory JMAP view of the archive, for the Bulwark spike (read-mostly).
//
// - An Email is one archived message (catalog.csv row), id derived from its
//   content hash. Metadata for lists (subject, from, date, preview) comes
//   from mail.duckdb; full bodies are parsed from the archive on demand.
// - A Mailbox is a label from labels.csv (a Thunderbird folder), plus a
//   virtual "Deleted in Thunderbird" mailbox fed by tb_changes.csv.
// - Keywords ($seen, $flagged, $answered, $forwarded) start from the
//   X-Mozilla-Status Thunderbird had written when the message was archived;
//   changes made in the client are kept in archive/keywords.csv and never
//   written back to Thunderbird.
// - Threads: one email per thread for now (References/In-Reply-To are not
//   indexed yet).

const KEYWORD_COLUMNS = ['content_hash', 'keyword', 'value'];
const TB_DELETED_MAILBOX_ID = 'mbx-tb-deleted';
const ROLE_BY_LABEL = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  trash: 'trash',
  junk: 'junk',
  templates: 'templates',
  archives: 'archive',
};
const MOZ_FLAG_KEYWORDS = [
  [0x0001, '$seen'],
  [0x0002, '$answered'],
  [0x0004, '$flagged'],
  [0x1000, '$forwarded'],
];
const HEADER_PEEK_BYTES = 16384;
const PARSE_CACHE_SIZE = 64;

function keywordsPath() {
  return path.join(config.archiveDir, 'keywords.csv');
}

function emailIdFor(hash) {
  return `e${hash.slice(0, 40)}`;
}

function mailboxIdFor(label) {
  return `mbx${crypto.createHash('sha1').update(label).digest('hex').slice(0, 12)}`;
}

function toUtcDate(date) {
  return `${date.toISOString().slice(0, 19)}Z`;
}

// "Name <a@b>, "Other, X" <c@d>" -> [{ name, email }] (null if empty).
function parseAddressList(text) {
  if (!text) return null;
  const parts = [];
  let current = '';
  let inQuotes = false;
  let depth = 0;
  Array.from(text).forEach((ch) => {
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && ch === '<') depth += 1;
    if (!inQuotes && ch === '>') depth -= 1;
    if (ch === ',' && !inQuotes && depth <= 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  });
  parts.push(current);
  const list = parts.map((part) => part.trim()).filter(Boolean).map((part) => {
    const match = /^(.*)<([^>]*)>\s*$/.exec(part);
    if (!match) return { name: null, email: part };
    const name = match[1].trim().replace(/^"|"$/g, '').trim();
    return { name: name || null, email: match[2].trim() };
  });
  return list.length > 0 ? list : null;
}

// Thunderbird's envelope line records delivery time ("From - Sat Dec 05
// 12:00:00 2026"): the best date for a message whose Date header is
// missing or unparseable. Epoch if even that fails, so it sorts last.
function envelopeDate(headerText) {
  const firstLine = headerText.split('\n', 1)[0].replace(/\r$/, '');
  const match = /^From \S+ +(.+)$/.exec(firstLine);
  const date = match ? new Date(match[1].trim()) : null;
  return date && !Number.isNaN(date.valueOf()) ? date : new Date(0);
}

function keywordsFromHeaders(headerText) {
  const match = /^X-Mozilla-Status: ([0-9a-fA-F]{4})/m.exec(headerText);
  const flags = match ? parseInt(match[1], 16) : 0;
  const keywords = {};
  MOZ_FLAG_KEYWORDS.forEach(([bit, keyword]) => {
    if (flags & bit) keywords[keyword] = true; // eslint-disable-line no-bitwise
  });
  return keywords;
}

function readHeaderText(fds, filePath, offset, length) {
  if (!fds.has(filePath)) fds.set(filePath, fs.openSync(filePath, 'r'));
  const size = Math.min(length, HEADER_PEEK_BYTES);
  const buffer = Buffer.alloc(size);
  fs.readSync(fds.get(filePath), buffer, 0, size, offset);
  const text = buffer.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  return end === -1 ? text : text.slice(0, end);
}

async function loadMetadata(dbPath) {
  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  const reader = await connection.runAndReadAll(
    `SELECT message_id, date_utc, from_addr, to_addr, subject, has_attachments,
            COALESCE(substr(body_text, 1, 400), regexp_replace(regexp_replace(regexp_replace(
              substr(body_html, 1, 20000),
              '(?is)<(style|script|head)\\b.*?</(style|script|head)>', ' ', 'g'),
              '(?is)<(style|script|head)\\b.*$', ' ', 'g'),
              '<[^>]*>', ' ', 'g')) AS preview
     FROM messages`,
  );
  const byMessageId = new Map();
  reader.getRowObjectsJS().forEach((row) => byMessageId.set(row.message_id, row));
  return { connection, byMessageId };
}

class JmapStore {
  constructor() {
    this.emails = new Map();
    this.emailList = [];
    this.mailboxes = new Map();
    this.overrides = new Map();
    this.parseCache = new Map();
    this.searchCache = new Map();
    this.bootId = Date.now().toString(36);
    this.version = 0;
    this.changeLog = [];
    this.connection = null;
  }

  get state() {
    return `${this.bootId}-${this.version}`;
  }

  async load() {
    const catalog = archiveStore.loadCatalogEntries();
    const { connection, byMessageId } = await loadMetadata(config.dbPath);
    this.connection = connection;

    const labelsByHash = new Map();
    readCsv(labelStore.labelsPath()).forEach((row) => {
      if (!labelsByHash.has(row.content_hash)) labelsByHash.set(row.content_hash, []);
      labelsByHash.get(row.content_hash).push(row.label);
    });
    const deletedHashes = new Set(readCsv(labelStore.tbChangesPath())
      .filter((row) => row.change === 'deleted')
      .map((row) => row.content_hash));

    readCsv(keywordsPath()).forEach((row) => {
      if (!this.overrides.has(row.content_hash)) this.overrides.set(row.content_hash, {});
      this.overrides.get(row.content_hash)[row.keyword] = row.value === '1';
    });

    this.buildMailboxes(labelsByHash);

    const fds = new Map();
    try {
      catalog.forEach((entry) => {
        const filePath = path.join(config.archiveDir, entry.archiveFile);
        const headerText = readHeaderText(fds, filePath, entry.byteOffset, entry.byteLength);
        const keywords = keywordsFromHeaders(headerText);
        Object.entries(this.overrides.get(entry.contentHash) || {}).forEach(([keyword, on]) => {
          if (on) {
            keywords[keyword] = true;
          } else {
            delete keywords[keyword];
          }
        });

        const meta = byMessageId.get(entry.messageId) || {};
        const date = meta.date_utc instanceof Date ? meta.date_utc : envelopeDate(headerText);
        const mailboxIds = {};
        if (deletedHashes.has(entry.contentHash)) {
          mailboxIds[TB_DELETED_MAILBOX_ID] = true;
        } else {
          (labelsByHash.get(entry.contentHash) || []).forEach((label) => {
            mailboxIds[mailboxIdFor(label)] = true;
          });
        }

        const email = {
          id: emailIdFor(entry.contentHash),
          hash: entry.contentHash,
          messageId: entry.messageId,
          filePath,
          byteOffset: entry.byteOffset,
          byteLength: entry.byteLength,
          mailboxIds,
          keywords,
          receivedAt: toUtcDate(date),
          sortTime: date.getTime(),
          from: parseAddressList(meta.from_addr),
          to: parseAddressList(meta.to_addr),
          subject: meta.subject ?? null,
          preview: (meta.preview || '').replace(/\s+/g, ' ').trim().slice(0, 256),
          hasAttachment: Boolean(meta.has_attachments),
          size: entry.byteLength,
        };
        this.emails.set(email.id, email);
        this.emailList.push(email);
      });
    } finally {
      fds.forEach((fd) => fs.closeSync(fd));
    }
    this.emailList.sort((a, b) => b.sortTime - a.sortTime);
    this.recountMailboxes();
    return this;
  }

  buildMailboxes(labelsByHash) {
    const labels = new Set();
    labelsByHash.forEach((list) => list.forEach((label) => {
      const segments = label.split('/');
      segments.forEach((_, i) => labels.add(segments.slice(0, i + 1).join('/')));
    }));
    Array.from(labels).sort().forEach((label) => {
      const segments = label.split('/');
      const name = segments[segments.length - 1];
      const parent = segments.length > 1 ? segments.slice(0, -1).join('/') : null;
      const role = segments.length === 1 ? ROLE_BY_LABEL[name.toLowerCase()] || null : null;
      this.mailboxes.set(mailboxIdFor(label), {
        id: mailboxIdFor(label),
        name,
        parentId: parent ? mailboxIdFor(parent) : null,
        role,
        sortOrder: role === 'inbox' ? 0 : 10,
      });
    });
    this.mailboxes.set(TB_DELETED_MAILBOX_ID, {
      id: TB_DELETED_MAILBOX_ID,
      name: 'Deleted in Thunderbird',
      parentId: null,
      role: null,
      sortOrder: 100,
    });
  }

  recountMailboxes() {
    this.mailboxes.forEach((mailbox) => {
      Object.assign(mailbox, {
        totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0,
      });
    });
    this.emailList.forEach((email) => {
      const unread = !email.keywords.$seen;
      Object.keys(email.mailboxIds).forEach((mailboxId) => {
        const mailbox = this.mailboxes.get(mailboxId);
        if (!mailbox) return;
        mailbox.totalEmails += 1;
        mailbox.totalThreads += 1;
        if (unread) {
          mailbox.unreadEmails += 1;
          mailbox.unreadThreads += 1;
        }
      });
    });
  }

  // Applies keyword changes from Email/set; persists them to keywords.csv.
  setKeywords(email, keywords) {
    const before = email.keywords;
    const override = this.overrides.get(email.hash) || {};
    new Set([...Object.keys(before), ...Object.keys(keywords)]).forEach((keyword) => {
      const on = Boolean(keywords[keyword]);
      if (Boolean(before[keyword]) !== on) override[keyword] = on;
    });
    this.overrides.set(email.hash, override);
    email.keywords = { ...keywords }; // eslint-disable-line no-param-reassign
  }

  commitChanges(emailIds) {
    if (emailIds.length === 0) return;
    const rows = [];
    this.overrides.forEach((keywords, hash) => {
      Object.entries(keywords).forEach(([keyword, on]) => {
        rows.push({ content_hash: hash, keyword, value: on ? '1' : '0' });
      });
    });
    writeCsvAtomic(keywordsPath(), KEYWORD_COLUMNS, rows);
    this.version += 1;
    this.changeLog.push({ version: this.version, emailIds });
    this.recountMailboxes();
  }

  // Email ids changed since `sinceState`, or null if that can't be
  // answered (another server run, or unknown state).
  changedSince(sinceState) {
    const [boot, versionText] = String(sinceState || '').split('-');
    const since = Number(versionText);
    if (boot !== this.bootId || !Number.isInteger(since) || since > this.version) return null;
    const ids = new Set();
    this.changeLog.filter((change) => change.version > since)
      .forEach((change) => change.emailIds.forEach((id) => ids.add(id)));
    return Array.from(ids);
  }

  // Message-IDs whose subject or body contains `term` (case-insensitive).
  async searchMessageIds(term) {
    const key = term.toLowerCase();
    if (!this.searchCache.has(key)) {
      const reader = await this.connection.runAndReadAll(
        `SELECT message_id FROM messages
         WHERE subject ILIKE '%' || $term || '%' OR body_text ILIKE '%' || $term || '%'
            OR from_addr ILIKE '%' || $term || '%' OR to_addr ILIKE '%' || $term || '%'`,
        { term },
      );
      this.searchCache.set(key, new Set(reader.getRowObjectsJS().map((row) => row.message_id)));
    }
    return this.searchCache.get(key);
  }

  // RFC 5322 bytes of the message (mbox envelope removed, >From unescaped).
  // eslint-disable-next-line class-methods-use-this
  readRfc822(email) {
    return unwrapEnvelope(
      archiveStore.readRange(email.filePath, email.byteOffset, email.byteLength),
    );
  }

  async parse(email) {
    if (this.parseCache.has(email.id)) return this.parseCache.get(email.id);
    const parsed = await simpleParser(this.readRfc822(email));
    this.parseCache.set(email.id, parsed);
    if (this.parseCache.size > PARSE_CACHE_SIZE) {
      this.parseCache.delete(this.parseCache.keys().next().value);
    }
    return parsed;
  }
}

async function loadJmapStore() {
  return new JmapStore().load();
}

module.exports = {
  loadJmapStore,
  parseAddressList,
  keywordsFromHeaders,
  TB_DELETED_MAILBOX_ID,
};
