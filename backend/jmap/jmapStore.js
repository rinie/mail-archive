const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { simpleParser } = require('mailparser');
const config = require('../configLoader');
const { openConnection } = require('../duckdbClient');
const archiveStore = require('../ingest/archiveStore');
const labelStore = require('../ingest/labelStore');
const { readCsv, writeCsvAtomic } = require('../ingest/csvUtil');
const { unwrapEnvelope } = require('../ingest/mboxParser');
const { MethodError } = require('./jmapErrors');
const { loadSourceFlags } = require('../fetch/arrivals');
const draftStore = require('./draftStore');
const { Threads, referencesOf } = require('./threading');

// In-memory JMAP view of the archive, for the Bulwark spike (read-mostly).
//
// - An Email is one archived message (catalog.csv row), id derived from its
//   content hash. Metadata for lists (subject, from, date, preview) comes
//   from mail.duckdb; full bodies are parsed from the archive on demand.
// - A Mailbox is a label (labelStore.js: labels.csv + label_events.csv):
//   the always-present top-level Inbox, Archive, Trash, Sent and Drafts
//   (fed by config.mainMailboxes), each account's labels under its prefix
//   (thunderbird/..., gmail/..., kuk/...), and
//   a "Deleted in Thunderbird" mailbox for messages carrying
//   TB_DELETED_LABEL (shown only there, so they don't clutter folders).
//   Moving an email between mailboxes in the client (archive, move, trash)
//   is a label change, appended to label_events.csv with source "client";
//   nothing moves on disk and nothing goes back to Thunderbird.
// - Keywords ($seen, $flagged, $answered, $forwarded) start from the
//   X-Mozilla-Status Thunderbird had written when the message was archived;
//   changes made in the client are kept in archive/keywords.csv and never
//   written back to Thunderbird.
// - Copies are merged: the archive keeps every copy of a message it got
//   (Thunderbird's, Gmail's with Gmail's extra headers, a second POP3
//   delivery), but the client sees one Email per message. Copies belong
//   together when Message-ID, Date and Subject (raw headers) all match --
//   Message-ID alone isn't enough, broken mailers reuse them. The first copy
//   archived is the primary (its bytes are what the client reads); the
//   Email shows the labels of all copies, and label changes apply to all.
// - Emptying Trash / permanent delete (Email/set destroy) adds the
//   HIDDEN_LABEL: to the client the email is destroyed. A copy in a
//   recent.mbox is then deleted for good (recentMail.js); a copy in a year
//   file is kept, hidden (allEmails holds every archived email;
//   emails/emailList only the visible ones).
// - Drafts (Email/set create with $draft) are not archived: they live in
//   drafts/ (draftStore.js) as Emails with `draft: true`, their own
//   keywords and mailboxIds, and are really deleted when discarded. When a
//   draft is sent, its exact bytes are archived, so it keeps its email id.
// - Threads: conversations Gmail style (threading.js): linked by
//   In-Reply-To/References with the same subject once Re:/Fwd: are
//   stripped. Built at start; new mail joins the thread it replies to.

const KEYWORD_COLUMNS = ['content_hash', 'keyword', 'value'];
const TB_DELETED_MAILBOX_ID = 'mbx-tb-deleted';
const ROLE_BY_LABEL = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  trash: 'trash',
  junk: 'junk',
  templates: 'templates',
  archive: 'archive',
  archives: 'archive',
};
// Mailboxes a Gmail-style client expects even when empty: Bulwark's "e"
// needs a mailbox with role archive, Delete needs one with role trash.
// Sending needs role sent and drafts mailboxes.
const SYSTEM_LABELS = ['Inbox', 'Archive', 'Trash', 'Sent', 'Drafts'];
const MOZ_FLAG_KEYWORDS = [
  [0x0001, '$seen'],
  [0x0002, '$answered'],
  [0x0004, '$flagged'],
  [0x1000, '$forwarded'],
];
const HEADER_PEEK_BYTES = 16384;
const PARSE_CACHE_SIZE = 64;

// Invisible characters newsletters pad their hidden preheader with. The
// combining grapheme joiner (034f) is meant as a single character here.
// eslint-disable-next-line no-misleading-character-class
const INVISIBLE = new RegExp(String.raw`[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e`
  + String.raw`\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0]`, 'g');
const ENTITIES = Object.fromEntries([
  ['nbsp', ' '], ['ensp', ' '], ['emsp', ' '], ['thinsp', ' '], ['amp', '&'], ['lt', '<'],
  ['gt', '>'], ['quot', '"'], ['apos', "'"], ['zwnj', ''], ['zwj', ''], ['shy', ''],
  ['lrm', ''], ['rlm', ''], ['hellip', '…'], ['mdash', '—'], ['ndash', '–'], ['lsquo', "'"],
  ['rsquo', "'"], ['ldquo', '"'], ['rdquo', '"'], ['euro', '€'], ['copy', '©'], ['reg', '®'],
  ['trade', '™'],
]);
// HTML that slipped into a text part, and inline images.
const HTML_TAG = new RegExp(String.raw`<\/?(?:img|a|div|span|p|br|table|tbody|td|tr|font|b|i|u|`
  + String.raw`em|strong|style|center)\b[^>]*(?:>|$)`, 'gi');
const INLINE_IMAGE = new RegExp(String.raw`\[?data:[a-z]+\/[a-z0-9.+-]+;base64,[^\s\]]*\]?`
  + String.raw`|\[[^\]]*\.(?:png|jpe?g|gif|svg|webp)\]`
  + String.raw`|[^\s\]]+\.(?:png|jpe?g|gif|svg|webp)\b`, 'gi');
const URL_TEXT = String.raw`(?:https?:\/\/|mailto:|www\.)`;
// "View in browser" and friends: words about the mail, not in it.
const BOILERPLATE = new RegExp([
  String.raw`(?:if you )?can'?t see this (?:e-?mail|message)(?: properly)?\??`,
  String.raw`please use an e-?mail client supporting html e-?mail,? or click`,
  String.raw`e-?mail niet (?:goed )?leesbaar\??`,
  String.raw`kun je deze e-?mail niet (?:goed )?(?:lezen|zien)\??`,
  String.raw`(?:or )?(?:please )?(?:click )?(?:on )?this link to view the e-?mail online:?`,
  String.raw`click here(?: to)?`,
  String.raw`\\n`,
  String.raw`bekijk (?:deze|de) e-?mail online`,
  String.raw`d[ée]sinscrire|d[ée]sabonner`,
  String.raw`(?:view|read|open) (?:this e-?mail |it )?(?:in|on) (?:your |a )?(?:web ?)?browser`,
  String.raw`(?:bekijk|lees|open) (?:deze e-?mail |het )?(?:in|online in) `
    + String.raw`(?:je |uw |de )?(?:web)?browser`,
  String.raw`in (?:je |uw |de )?browser (?:bekijken|lezen|openen)`,
  String.raw`webversie(?:\/version web)?`,
  String.raw`online (?:bekijken|versie)`,
  String.raw`klik hier`,
  String.raw`past issues?:?`,
  String.raw`view online`,
  String.raw`(?:un)?subscribe:?`,
  String.raw`uitschrijven(?:\/se d[ée]sabonner|\/se)?`,
  String.raw`afmelden`,
  String.raw`-{3,} ?forwarded message ?-{3,}`,
].join('|').replaceAll(' ', String.raw`\s+`), 'gi'); // any space, nbsp included

// What is left of a mail's text once links and padding are gone.
function previewSignal(text) {
  return String(text || '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, name) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? m;
      const hex = name[1].toLowerCase() === 'x';
      const code = hex ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    })
    .replace(INVISIBLE, '')
    .replace(HTML_TAG, ' ')
    .replace(INLINE_IMAGE, ' ')
    .replace(new RegExp(String.raw`\[([^\]]*)\]\(\s*${URL_TEXT}[^)]*\)`, 'gi'), '$1')
    .replace(new RegExp(String.raw`[<[(]\s*${URL_TEXT}[^>\])\s]*\s*[>\])]`, 'gi'), ' ')
    .replace(new RegExp(String.raw`${URL_TEXT}\S+`, 'gi'), ' ')
    .replace(/\[(?:image|cid|afbeelding)[^\]]*\]/gi, ' ')
    .replace(BOILERPLATE, ' ')
    .replace(/[<[(]\s*[>\])]|""|''|_{2,}/g, ' ')
    .replace(/(^|\s)_+|_+(?=\s|$)/g, '$1')
    // Separators and dots left standing alone between removed parts.
    .replace(/(?<=^|\s)[|:•·‾/.,;\]#-]+(?=\s|$)/g, ' ')
    .replace(/\s*[|:•·]\s*(?=[|:•·]|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s|:•·,;.-]+/, '')
    .trim();
}

// The list preview: a first glimpse of the text, not a paragraph. Links,
// invisible padding and "view in browser" lines are dropped first, then at
// most config.previewLength characters (default 60) are kept, cut at a word
// with an ellipsis. JMAP allows up to 256.
function makePreview(text) {
  const max = config.previewLength ?? 60;
  // Clean the start first (fast for 45k emails at startup); only when the
  // links and padding left too little, clean the whole text.
  const raw = String(text || '');
  const head = raw.length > 600 ? previewSignal(raw.slice(0, 600)) : null;
  const flat = head && head.length > max ? head : previewSignal(raw);
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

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

// The envelope line's date ("From - Sat Dec 05 12:00:00 2026"), or null.
// Thunderbird writes it in local time; the archive's own fetchers write
// the server's arrival time (IMAP INTERNALDATE) in UTC (fetch/mboxWrap.js).
function envelopeLineDate(headerText, { utc = false } = {}) {
  const firstLine = headerText.split('\n', 1)[0].replace(/\r$/, '');
  const match = /^From \S+ +(.+)$/.exec(firstLine);
  if (!match) return null;
  const date = new Date(`${match[1].trim()}${utc ? ' UTC' : ''}`);
  return Number.isNaN(date.valueOf()) ? null : date;
}

// Thunderbird's envelope line records delivery time: the best date for a
// message whose Date header is missing or unparseable. Epoch if even that
// fails, so it sorts last.
function envelopeDate(headerText) {
  return envelopeLineDate(headerText) || new Date(0);
}

// When the message arrived, for receivedAt (the list's sort order). Mail a
// fetcher downloaded keeps the server's arrival time: a sender's Date header
// can be hours off (a mail dated 02:32 that Gmail got at 18:33 sank below
// mail that came in earlier). Thunderbird mail keeps its Date header: its
// envelope line is download or copy time, at times months later.
function receivedDate(entry, headerText, headerDate) {
  if (entry.source !== 'thunderbird') {
    const arrival = envelopeLineDate(headerText, { utc: true });
    if (arrival) return arrival;
  }
  return headerDate instanceof Date ? headerDate : envelopeDate(headerText);
}

// Unfolded raw value of a header in a header block ('' if absent).
function rawHeader(headerText, name) {
  const match = new RegExp(`^${name}:([^\\n]*(?:\\n[ \\t][^\\n]*)*)`, 'im').exec(headerText);
  return match ? match[1].replace(/\r?\n[ \t]+/g, ' ').trim() : '';
}

// Which copies are the same message (see the comment at the top).
function copyGroupKey(entry, headerText) {
  if (entry.messageId.endsWith('@local-synthetic>')) return `hash:${entry.contentHash}`;
  return [entry.messageId, rawHeader(headerText, 'Date'), rawHeader(headerText, 'Subject')]
    .join('\u0000');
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

const METADATA_CHUNK = 500;
const sqlString = (value) => `'${String(value).replace(/'/g, "''")}'`;

// List metadata from the index, for all messages or just `messageIds`.
async function loadMetadata(connection, messageIds = null) {
  const byMessageId = new Map();
  const chunks = [];
  if (messageIds === null) {
    chunks.push(null);
  } else {
    for (let i = 0; i < messageIds.length; i += METADATA_CHUNK) {
      chunks.push(messageIds.slice(i, i + METADATA_CHUNK));
    }
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const chunk of chunks) {
    const where = chunk ? `WHERE message_id IN (${chunk.map(sqlString).join(', ')})` : '';
    // eslint-disable-next-line no-await-in-loop
    const reader = await connection.runAndReadAll(
      `SELECT message_id, date_utc, from_addr, to_addr, subject, has_attachments,
            COALESCE(substr(body_text, 1, 2000), regexp_replace(regexp_replace(regexp_replace(
              substr(body_html, 1, 20000),
              '(?is)<(style|script|head)\\b.*?</(style|script|head)>', ' ', 'g'),
              '(?is)<(style|script|head)\\b.*$', ' ', 'g'),
              '<[^>]*>', ' ', 'g')) AS preview
       FROM messages ${where}`,
    );
    reader.getRowObjectsJS().forEach((row) => byMessageId.set(row.message_id, row));
  }
  return byMessageId;
}

class JmapStore {
  constructor() {
    this.allEmails = new Map();
    this.groups = new Map();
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
    this.knownHashes = new Set();
    this.threads = new Threads();
    this.threadsBuilt = false;
  }

  get state() {
    return `${this.bootId}-${this.version}`;
  }

  async load() {
    const catalog = archiveStore.loadCatalogEntries();
    // A connection on the process-wide DuckDB instance (duckdbClient.js),
    // shared with the ingest that runs inside the server.
    this.connection = await openConnection(config.dbPath);
    const byMessageId = await loadMetadata(this.connection);

    this.labels = labelStore.loadLabels('client');
    this.labelsStamp = labelStore.labelEventsStamp();
    this.sourceFlags = loadSourceFlags();

    readCsv(keywordsPath()).forEach((row) => {
      if (!this.overrides.has(row.content_hash)) this.overrides.set(row.content_hash, {});
      this.overrides.get(row.content_hash)[row.keyword] = row.value === '1';
    });

    this.buildMailboxes();
    this.addCatalogEntries(catalog, byMessageId);
    this.knownHashes = new Set(catalog.map((entry) => entry.contentHash));
    await Promise.all(draftStore.listDrafts().map((saved) => this.addDraft(saved)));
    this.threads.build(this.allEmails.values());
    this.threadsBuilt = true;
    this.rebuildVisible();
    this.recountMailboxes();
    return this;
  }

  // A draft saved by draftStore ({ hash, filePath, size, meta }) as an Email.
  // Call rebuildVisible() afterwards.
  async addDraft(saved) {
    const raw = archiveStore.readRange(saved.filePath, 0, saved.size);
    const parsed = await simpleParser(unwrapEnvelope(raw));
    const addresses = (field) => parseAddressList(field && field.text);
    const attachments = (parsed.attachments || []).filter((a) => !a.related);
    const email = {
      id: emailIdFor(saved.hash),
      hash: saved.hash,
      members: [saved.hash],
      draft: true,
      messageId: parsed.messageId || null,
      filePath: saved.filePath,
      byteOffset: 0,
      byteLength: saved.size,
      mailboxIds: { ...saved.meta.mailboxIds },
      startKeywords: {},
      keywords: { ...saved.meta.keywords },
      receivedAt: saved.meta.receivedAt,
      sortTime: Date.parse(saved.meta.receivedAt),
      from: addresses(parsed.from),
      to: addresses(parsed.to),
      subject: parsed.subject ?? null,
      preview: makePreview(parsed.text),
      hasAttachment: attachments.length > 0,
      size: saved.size,
      threadRefs: referencesOf(parsed.inReplyTo, [].concat(parsed.references || []).join(' ')),
    };
    this.parseCache.delete(email.id);
    this.allEmails.set(email.id, email);
    if (this.threadsBuilt) this.threads.add(email);
    return email;
  }

  // Forgets a draft (discarded, or archived because it was sent); with
  // deleteFiles also removes it from drafts/. Returns its mailbox ids.
  dropDraft(email, { deleteFiles = true } = {}) {
    if (deleteFiles) draftStore.removeDraft(email.hash);
    this.allEmails.delete(email.id);
    this.threads.remove(email);
    this.parseCache.delete(email.id);
    this.rebuildVisible();
    return Object.keys(email.mailboxIds);
  }

  // eslint-disable-next-line class-methods-use-this
  saveDraftMeta(email) {
    draftStore.saveDraftMeta(email.hash, {
      keywords: email.keywords, mailboxIds: email.mailboxIds, receivedAt: email.receivedAt,
    });
  }

  // Starting keywords of all copies (union), then the client's own changes,
  // which are kept under the primary copy's hash.
  keywordsOf(email) {
    const keywords = { ...email.startKeywords };
    Object.entries(this.overrides.get(email.hash) || {}).forEach(([keyword, on]) => {
      if (on) {
        keywords[keyword] = true;
      } else {
        delete keywords[keyword];
      }
    });
    return keywords;
  }

  // Builds Email objects for catalog entries, merging copies of the same
  // message. Returns { created, joined }: ids of new Emails, and of existing
  // Emails that got another copy.
  addCatalogEntries(entries, byMessageId) {
    const created = [];
    const joined = new Set();
    const fds = new Map();
    try {
      entries.forEach((entry) => {
        const filePath = path.join(config.archiveDir, entry.archiveFile);
        const headerText = readHeaderText(fds, filePath, entry.byteOffset, entry.byteLength);
        // Starting keywords: what Thunderbird had written (X-Mozilla-Status)
        // or what the server said when a fetcher downloaded it.
        const startKeywords = keywordsFromHeaders(headerText);
        (this.sourceFlags.get(entry.contentHash) || []).forEach((keyword) => {
          startKeywords[keyword] = true;
        });

        const key = copyGroupKey(entry, headerText);
        const existing = this.groups.get(key);
        if (existing) {
          existing.members.push(entry.contentHash);
          Object.assign(existing.startKeywords, startKeywords);
          existing.keywords = this.keywordsOf(existing);
          if (!created.includes(existing.id)) joined.add(existing.id);
          return;
        }

        const meta = byMessageId.get(entry.messageId) || {};
        const date = receivedDate(entry, headerText, meta.date_utc);

        const email = {
          id: emailIdFor(entry.contentHash),
          hash: entry.contentHash,
          members: [entry.contentHash],
          messageId: entry.messageId,
          filePath,
          byteOffset: entry.byteOffset,
          byteLength: entry.byteLength,
          mailboxIds: {},
          startKeywords,
          keywords: {},
          receivedAt: toUtcDate(date),
          sortTime: date.getTime(),
          from: parseAddressList(meta.from_addr),
          to: parseAddressList(meta.to_addr),
          subject: meta.subject ?? null,
          preview: makePreview(meta.preview),
          hasAttachment: Boolean(meta.has_attachments),
          size: entry.byteLength,
          groupKey: key,
          threadRefs: referencesOf(
            rawHeader(headerText, 'In-Reply-To'),
            rawHeader(headerText, 'References'),
          ),
        };
        email.keywords = this.keywordsOf(email);
        this.groups.set(key, email);
        this.allEmails.set(email.id, email);
        created.push(email.id);
      });
    } finally {
      fds.forEach((fd) => fs.closeSync(fd));
    }
    created.forEach((id) => {
      const email = this.allEmails.get(id);
      email.mailboxIds = this.mailboxIdsFor(email);
    });
    if (this.threadsBuilt) {
      created.map((id) => this.allEmails.get(id))
        .sort((a, b) => a.sortTime - b.sortTime)
        .forEach((email) => this.threads.add(email));
    }
    return { created, joined: Array.from(joined) };
  }

  // After an ingest run: adds messages archived since we last looked, drops
  // purged ones, follows moved ones (syncLocations) and picks up label
  // changes. Returns how many emails were added.
  async syncFromArchive() {
    const entries = archiveStore.loadCatalogEntries();
    this.syncLocations(entries);
    const fresh = entries.filter((entry) => !this.knownHashes.has(entry.contentHash));
    if (fresh.length === 0) {
      this.refreshLabelsIfChanged();
      return 0;
    }
    const byMessageId = await loadMetadata(this.connection, fresh.map((e) => e.messageId));
    this.sourceFlags = loadSourceFlags();
    const { created, joined } = this.addCatalogEntries(fresh, byMessageId);
    fresh.forEach((entry) => this.knownHashes.add(entry.contentHash));
    this.searchCache.clear();
    this.refreshLabelsIfChanged({ force: true, createdIds: created, changedIds: joined });
    return created.length;
  }

  // Follows a rewritten recent.mbox (recentMail.js): copies no longer in
  // the catalog are dropped (an email with none left is destroyed for the
  // client), and emails read their bytes from wherever the catalog now
  // says. Synchronous, so no request reads stale offsets in between.
  // Returns how many emails were destroyed.
  syncLocations(entries = archiveStore.loadCatalogEntries()) {
    const byHash = new Map(entries.map((entry) => [entry.contentHash, entry]));
    const destroyed = [];
    this.allEmails.forEach((email) => {
      if (email.draft) return;
      const live = email.members.filter((hash) => byHash.has(hash));
      if (live.length === 0) {
        destroyed.push(email);
        return;
      }
      // eslint-disable-next-line no-param-reassign
      if (live.length !== email.members.length) email.members = live;
      const entry = byHash.get(live.includes(email.hash) ? email.hash : live[0]);
      Object.assign(email, {
        filePath: path.join(config.archiveDir, entry.archiveFile),
        byteOffset: entry.byteOffset,
        byteLength: entry.byteLength,
      });
    });
    const mailboxIds = new Set();
    destroyed.forEach((email) => {
      Object.keys(email.mailboxIds).forEach((id) => mailboxIds.add(id));
      this.allEmails.delete(email.id);
      if (this.groups.get(email.groupKey) === email) this.groups.delete(email.groupKey);
      this.threads.remove(email);
      this.parseCache.delete(email.id);
    });
    this.knownHashes = new Set(Array.from(this.knownHashes).filter((hash) => byHash.has(hash)));
    if (destroyed.length > 0) {
      this.searchCache.clear();
      this.rebuildVisible();
      this.commitChanges({
        emailIds: destroyed.map((email) => email.id), mailboxIds: Array.from(mailboxIds),
      });
    }
    return destroyed.length;
  }

  buildMailboxes() {
    this.mailboxes = new Map();
    const labels = new Set();
    const addWithAncestors = (label) => {
      const segments = label.split('/');
      segments.forEach((_, i) => labels.add(segments.slice(0, i + 1).join('/')));
    };
    SYSTEM_LABELS.forEach(addWithAncestors);
    this.labels.map.forEach((set) => set.forEach((label) => {
      if (!label.startsWith(':')) addWithAncestors(label);
    }));
    Array.from(labels).sort().forEach((label) => {
      const segments = label.split('/');
      const name = segments[segments.length - 1];
      const parent = segments.length > 1 ? segments.slice(0, -1).join('/') : null;
      const role = segments.length === 1 ? ROLE_BY_LABEL[name.toLowerCase()] || null : null;
      this.mailboxes.set(mailboxIdFor(label), {
        id: mailboxIdFor(label),
        label,
        name,
        parentId: parent ? mailboxIdFor(parent) : null,
        role,
        sortOrder: role === 'inbox' ? 0 : 10,
      });
    });
    this.mailboxes.set(TB_DELETED_MAILBOX_ID, {
      id: TB_DELETED_MAILBOX_ID,
      label: labelStore.TB_DELETED_LABEL,
      name: 'Deleted in Thunderbird',
      parentId: null,
      role: null,
      sortOrder: 100,
    });
  }

  // Mailboxes an email is shown in: the labels of all its copies, leaving
  // out copies deleted in Thunderbird; only "Deleted in Thunderbird" when
  // every copy was.
  mailboxIdsFor(email) {
    if (email.draft) return email.mailboxIds;
    const isDeleted = (hash) => this.labels.has(hash, labelStore.TB_DELETED_LABEL);
    const live = email.members.filter((hash) => !isDeleted(hash));
    if (live.length === 0) return { [TB_DELETED_MAILBOX_ID]: true };
    const mailboxIds = {};
    live.forEach((hash) => this.labels.labelsOf(hash).forEach((label) => {
      if (!label.startsWith(':')) mailboxIds[mailboxIdFor(label)] = true;
    }));
    return mailboxIds;
  }

  // Picks up label changes ingest appended since we last looked (a
  // Thunderbird move or deletion while the server runs).
  isHidden(email) {
    return email.members.every((hash) => this.labels.has(hash, labelStore.HIDDEN_LABEL));
  }

  // emails/emailList = the archived emails a client may see, newest first.
  rebuildVisible() {
    this.emails = new Map();
    this.emailList = [];
    this.allEmails.forEach((email) => {
      if (this.isHidden(email)) return;
      this.emails.set(email.id, email);
      this.emailList.push(email);
    });
    this.emailList.sort((a, b) => b.sortTime - a.sortTime);
  }

  // Picks up label changes appended since we last looked: ingest seeing a
  // Thunderbird move or deletion, or hiddenMail.js un-hiding a message.
  refreshLabelsIfChanged({ force = false, createdIds = [], changedIds = [] } = {}) {
    const stamp = labelStore.labelEventsStamp();
    if (!force && stamp === this.labelsStamp) return;
    const wasVisible = new Set(this.emails.keys());
    this.labels = labelStore.loadLabels('client');
    this.labelsStamp = stamp;
    this.buildMailboxes();
    const changed = [];
    const touched = new Set();
    this.allEmails.forEach((email) => {
      const next = this.mailboxIdsFor(email);
      const before = Object.keys(email.mailboxIds).sort().join();
      const visibilityChanged = wasVisible.has(email.id) === this.isHidden(email);
      if (before !== Object.keys(next).sort().join() || visibilityChanged) {
        Object.keys(email.mailboxIds).forEach((id) => touched.add(id));
        Object.keys(next).forEach((id) => touched.add(id));
        email.mailboxIds = next; // eslint-disable-line no-param-reassign
        changed.push(email.id);
      }
    });
    this.rebuildVisible();
    this.commitChanges({
      emailIds: Array.from(new Set([...changed, ...createdIds, ...changedIds])),
      mailboxIds: Array.from(touched),
      createdIds,
    });
  }

  // Email/set destroy (Empty Trash, delete forever): hidden at once. A copy
  // still in a recent.mbox is then deleted for good by the next fetch run
  // (recentMail.js); a copy in a year file stays, only hidden -- the year
  // files never change. Returns the mailboxes the email was in.
  hideEmail(email) {
    if (email.draft) return this.dropDraft(email);
    const mailboxIds = Object.keys(email.mailboxIds);
    email.members.forEach((hash) => this.labels.add(hash, labelStore.HIDDEN_LABEL));
    this.labels.save();
    this.labelsStamp = labelStore.labelEventsStamp();
    this.rebuildVisible();
    return mailboxIds;
  }

  // Applies a client's new mailboxIds for an email as label changes.
  // Returns the mailbox ids whose contents changed.
  setMailboxIds(email, wanted) {
    const target = new Set(Object.keys(wanted).filter((id) => wanted[id]));
    if (target.size === 0) {
      throw new MethodError('invalidProperties', 'An email must be in at least one mailbox');
    }
    target.forEach((id) => {
      if (!this.mailboxes.has(id)) {
        throw new MethodError('invalidProperties', `Unknown mailbox ${id}`);
      }
    });
    const visible = new Set(Object.keys(email.mailboxIds));
    if (email.draft) {
      if (target.has(TB_DELETED_MAILBOX_ID)) {
        throw new MethodError('invalidProperties', 'Only Thunderbird can mark a message deleted');
      }
      const ids = Array.from(target).map((id) => [id, true]);
      email.mailboxIds = Object.fromEntries(ids); // eslint-disable-line no-param-reassign
      this.saveDraftMeta(email);
      return Array.from(new Set([...visible, ...target]));
    }
    if (target.has(TB_DELETED_MAILBOX_ID) && !visible.has(TB_DELETED_MAILBOX_ID)) {
      throw new MethodError('invalidProperties', 'Only Thunderbird can mark a message deleted');
    }
    const labelOf = (id) => this.mailboxes.get(id).label;
    if (visible.has(TB_DELETED_MAILBOX_ID) && !target.has(TB_DELETED_MAILBOX_ID)) {
      // Restoring a message deleted in Thunderbird: its labels become
      // exactly what the client asked for.
      const keep = new Set(Array.from(target).map(labelOf));
      email.members.forEach((hash) => {
        this.labels.labelsOf(hash)
          .filter((label) => !keep.has(label) && label !== labelStore.HIDDEN_LABEL)
          .forEach((label) => this.labels.remove(hash, label));
      });
      keep.forEach((label) => this.labels.add(email.hash, label));
    } else {
      // A label leaves every copy that has it; a new one goes on the primary.
      visible.forEach((id) => {
        if (!target.has(id)) email.members.forEach((hash) => this.labels.remove(hash, labelOf(id)));
      });
      target.forEach((id) => {
        if (!visible.has(id)) this.labels.add(email.hash, labelOf(id));
      });
    }
    this.labels.save();
    this.labelsStamp = labelStore.labelEventsStamp();
    email.mailboxIds = this.mailboxIdsFor(email); // eslint-disable-line no-param-reassign
    return Array.from(new Set([...visible, ...Object.keys(email.mailboxIds)]));
  }

  // Email counts, and thread counts: the threads with an email in the
  // mailbox, unread when one of those emails is unread.
  recountMailboxes() {
    const threads = new Map();
    const unreadThreads = new Map();
    const addTo = (map, mailboxId, threadId) => {
      if (!map.has(mailboxId)) map.set(mailboxId, new Set());
      map.get(mailboxId).add(threadId);
    };
    this.mailboxes.forEach((mailbox) => {
      Object.assign(mailbox, {
        totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0,
      });
    });
    this.emailList.forEach((email) => {
      const unread = !email.keywords.$seen;
      const threadId = email.threadId || `T${email.id.slice(1)}`;
      Object.keys(email.mailboxIds).forEach((mailboxId) => {
        const mailbox = this.mailboxes.get(mailboxId);
        if (!mailbox) return;
        mailbox.totalEmails += 1;
        addTo(threads, mailboxId, threadId);
        if (unread) {
          mailbox.unreadEmails += 1;
          addTo(unreadThreads, mailboxId, threadId);
        }
      });
    });
    threads.forEach((set, mailboxId) => {
      this.mailboxes.get(mailboxId).totalThreads = set.size;
    });
    unreadThreads.forEach((set, mailboxId) => {
      this.mailboxes.get(mailboxId).unreadThreads = set.size;
    });
  }

  // Visible emails of a thread, oldest first (RFC 8621 Thread/get order).
  threadEmailIds(threadId) {
    return this.threads.emailIdsOf(threadId)
      .map((id) => this.emails.get(id))
      .filter(Boolean)
      .sort((a, b) => (a.sortTime - b.sortTime) || (a.id < b.id ? -1 : 1))
      .map((email) => email.id);
  }

  // Applies keyword changes from Email/set; persists them to keywords.csv.
  setKeywords(email, keywords) {
    if (email.draft) {
      email.keywords = { ...keywords }; // eslint-disable-line no-param-reassign
      this.saveDraftMeta(email);
      return;
    }
    const before = email.keywords;
    const override = this.overrides.get(email.hash) || {};
    new Set([...Object.keys(before), ...Object.keys(keywords)]).forEach((keyword) => {
      const on = Boolean(keywords[keyword]);
      if (Boolean(before[keyword]) !== on) override[keyword] = on;
    });
    this.overrides.set(email.hash, override);
    email.keywords = { ...keywords }; // eslint-disable-line no-param-reassign
  }

  // Read/starred changes made in Gmail (gmailLabelSync.js): [{ hash,
  // changes: [{ keyword, value }] }], hash = the Gmail copy's. They win over
  // what the client had set, like a change made in the client. Returns the
  // hashes not (yet) in the client, for the next run.
  applySourceKeywords(list) {
    const byHash = new Map();
    this.allEmails.forEach((email) => {
      if (!email.draft) email.members.forEach((hash) => byHash.set(hash, email));
    });
    const missed = [];
    const changed = new Set();
    const mailboxIds = new Set();
    list.forEach(({ hash, changes }) => {
      const email = byHash.get(hash);
      if (!email) {
        missed.push(hash);
        return;
      }
      const override = this.overrides.get(email.hash) || {};
      changes.forEach(({ keyword, value }) => {
        override[keyword] = value;
      });
      this.overrides.set(email.hash, override);
      const before = JSON.stringify(email.keywords);
      email.keywords = this.keywordsOf(email);
      if (JSON.stringify(email.keywords) !== before) {
        changed.add(email.id);
        Object.keys(email.mailboxIds).forEach((id) => mailboxIds.add(id));
      }
    });
    if (list.length > missed.length) this.saveKeywords();
    this.commitChanges({ emailIds: Array.from(changed), mailboxIds: Array.from(mailboxIds) });
    return missed;
  }

  saveKeywords() {
    const rows = [];
    this.overrides.forEach((keywords, hash) => {
      Object.entries(keywords).forEach(([keyword, on]) => {
        rows.push({ content_hash: hash, keyword, value: on ? '1' : '0' });
      });
    });
    writeCsvAtomic(keywordsPath(), KEYWORD_COLUMNS, rows);
  }

  // Records a new state for /changes and push, and refreshes the counts.
  commitChanges({ emailIds, mailboxIds = [], createdIds = [] }) {
    if (emailIds.length === 0) return;
    this.version += 1;
    this.changeLog.push({
      version: this.version, emailIds, mailboxIds, createdIds,
    });
    this.recountMailboxes();
  }

  // { emailIds, mailboxIds } changed since `sinceState`, or null if that
  // can't be answered (another server run, or unknown state).
  changedSince(sinceState) {
    const [boot, versionText] = String(sinceState || '').split('-');
    const since = Number(versionText);
    if (boot !== this.bootId || !Number.isInteger(since) || since > this.version) return null;
    const emailIds = new Set();
    const mailboxIds = new Set();
    const createdIds = new Set();
    this.changeLog.filter((change) => change.version > since).forEach((change) => {
      change.emailIds.forEach((id) => emailIds.add(id));
      change.mailboxIds.forEach((id) => mailboxIds.add(id));
      change.createdIds.forEach((id) => createdIds.add(id));
    });
    return {
      emailIds: Array.from(emailIds),
      mailboxIds: Array.from(mailboxIds),
      createdIds: Array.from(createdIds),
    };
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
  emailIdFor,
  mailboxIdFor,
  parseAddressList,
  keywordsFromHeaders,
  TB_DELETED_MAILBOX_ID,
};
