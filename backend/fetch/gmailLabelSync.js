const fs = require('node:fs');
const path = require('node:path');
const { readCsv } = require('../ingest/csvUtil');
const { sourceDir } = require('./sourceState');
const { loadSourceFlags } = require('./arrivals');
const { recentSources, recentCatalogPath } = require('../ingest/archiveStore');
const { mainMailboxes } = require('../ingest/labelStore');

// Follows what happens in Gmail to recent mail. Gmail stays the primary
// client; the archive only reads it. A message's labels are taken when it
// is fetched, but for source.labelSyncDays after it arrived (Gmail's
// INTERNALDATE) its Gmail labels are re-read on every fetch run, so
// archiving, labelling and deleting in Gmail show up in the archive too.
// After that window the labels freeze. Nothing is ever written to Gmail.
//
// Only the source's own labels (gmail/...) follow Gmail; through
// config.mainMailboxes their top-level twins (Inbox, Sent, Trash, Archive)
// move with them. Gmail's inbox and Trash verdict also reaches the other
// recent copies of the same mail (followGmailOnOtherCopies).
// A message that disappears from Gmail inside the window (deleted forever,
// or marked as spam when spam isn't fetched) keeps nothing but
// <prefix>/Deleted; while it is still in recent.mbox,
// recentMail.js then deletes it from the archive too.
//
// Read and starred state ($seen, $flagged) follow Gmail the same way, but
// only inside the JMAP server (ctx.applyKeywords), which owns the client's
// keyword state: a keyword changes when Gmail's state differs from what the
// last run saw in Gmail -- so marking something in Bulwark sticks until it
// changes in Gmail again. A fetch run from the command line leaves keywords
// for the server's next run.
//
// archive/sources/<id>/label_sync.json remembers the messages seen inside
// the window on the last run ({ tracked: { <X-GM-MSGID>: { hash, date,
// keywords } } }) to notice disappearances and keyword changes.

const CHUNK = 500;
const SYNCED_KEYWORDS = ['$seen', '$flagged'];
const DAY_MS = 24 * 60 * 60 * 1000;

function syncStatePath(sourceId) {
  return path.join(sourceDir(sourceId), 'label_sync.json');
}

function loadSyncState(sourceId) {
  const file = syncStatePath(sourceId);
  if (!fs.existsSync(file)) return { tracked: {} };
  return { tracked: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function saveSyncState(sourceId, state) {
  const file = syncStatePath(sourceId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state)}\n`, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

// X-GM-MSGID -> content hash, from seen.csv: Gmail keys end in the message's
// X-GM-MSGID ("<mailbox path>/<uidvalidity>/<uid>/<X-GM-MSGID>").
function hashesByEmailId(sourceId) {
  const map = new Map();
  readCsv(path.join(sourceDir(sourceId), 'seen.csv')).forEach((row) => {
    map.set(row.key.slice(row.key.lastIndexOf('/') + 1), row.content_hash);
  });
  return map;
}

// Makes the message's <prefix>/... labels exactly `wanted`. Returns the
// number of labels added or removed.
function applyLabels(labels, hash, prefix, wanted) {
  const removed = labels.labelsOf(hash)
    .filter((label) => label.startsWith(prefix) && !wanted.has(label))
    .filter((label) => labels.remove(hash, label));
  const added = Array.from(wanted).filter((label) => labels.add(hash, label));
  return removed.length + added.length;
}

// Message-ID -> content hashes of every copy in a recent.mbox (all sources).
function recentCopiesByMessageId() {
  const map = new Map();
  recentSources().forEach((id) => {
    readCsv(recentCatalogPath(id)).forEach((row) => {
      if (!row.message_id) return;
      if (!map.has(row.message_id)) map.set(row.message_id, new Set());
      map.get(row.message_id).add(row.content_hash);
    });
  });
  return map;
}

// Gmail is the primary client, so its verdict on a mail's inbox holds for
// every recent copy of that mail (same Message-ID): the copy xs4all or KuK
// delivered over POP3 (different bytes, so a different hash), a Thunderbird
// copy, and the recipient label (xs4all/Inbox) on Gmail's own copy. None of
// those sources ever takes mail out of an inbox by itself. When Gmail's
// copy is not in Gmail's inbox, their account inbox labels go, and with them
// the top-level Inbox (config.mainMailboxes). When Gmail moved it to Trash
// or deleted it this run, the copies get Trash too; when they just left the
// inbox otherwise, Archive -- only then, so a copy moved back in Bulwark
// stays where it was put.
// `outOfInbox`: Gmail hashes not in Gmail's inbox; `trashedNow`: those that
// entered Gmail's Trash (or vanished) this run. Returns the label changes.
function followGmailOnOtherCopies(labels, prefix, outOfInbox, trashedNow) {
  if (outOfInbox.size === 0) return 0;
  const inboxLabels = Object.entries(mainMailboxes())
    .filter(([label, main]) => main === 'Inbox' && !label.startsWith(prefix))
    .map(([label]) => label);
  const copies = recentCopiesByMessageId();
  const messageIdOf = new Map();
  copies.forEach((hashes, messageId) => hashes.forEach((h) => messageIdOf.set(h, messageId)));
  let changes = 0;
  outOfInbox.forEach((hash) => {
    const messageId = messageIdOf.get(hash);
    const all = messageId ? copies.get(messageId) : new Set([hash]);
    all.forEach((copy) => {
      const left = inboxLabels.filter((label) => labels.remove(copy, label)).length;
      changes += left;
      if (copy === hash) return;
      // Gmail's copy has its own Trash/Archive twin; another copy gets the
      // same mailbox, but only when Gmail's verdict changes it now.
      if (trashedNow.has(hash)) {
        if (labels.add(copy, 'Trash', { twin: false })) changes += 1;
      } else if (left > 0) {
        // Just left the inbox: the mailbox Gmail's copy is in now.
        const box = labels.has(hash, `${prefix}Trash`) ? 'Trash' : 'Archive';
        if (labels.add(copy, box, { twin: false })) changes += 1;
      }
    });
  });
  return changes;
}

const keywordText = (list) => SYNCED_KEYWORDS.filter((k) => list.includes(k)).join(' ');

// Keyword changes between two keyword texts: [{ keyword, value }].
function keywordDiff(before, after) {
  const was = before.split(' ');
  const now = after.split(' ');
  return SYNCED_KEYWORDS
    .filter((keyword) => was.includes(keyword) !== now.includes(keyword))
    .map((keyword) => ({ keyword, value: now.includes(keyword) }));
}

// `mailboxes`: the selected mailboxes (All Mail, Trash, maybe Spam);
// `labelsFor(mailbox, msg)` / `keywordsFor(msg)`: the archive labels and
// keywords for a fetched message.
async function syncGmailLabels(client, source, ctx, {
  mailboxes, labelsFor, keywordsFor = () => [], now = new Date(),
}) {
  const days = source.labelSyncDays ?? 0;
  if (!source.gmail || !(days > 0)) return null;
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const prefix = `${source.labelPrefix ?? source.id}/`;
  const byEmailId = hashesByEmailId(source.id);
  const previous = loadSyncState(source.id).tracked;
  const tracked = {};
  const wanted = new Map();
  const gmailKeywords = new Map(); // X-GM-MSGID -> keyword text now

  // eslint-disable-next-line no-restricted-syntax
  for (const mailbox of mailboxes) {
    // eslint-disable-next-line no-await-in-loop
    const lock = await client.getMailboxLock(mailbox.path, { readOnly: true });
    try {
      const uids = client.mailbox.exists > 0
        // eslint-disable-next-line no-await-in-loop
        ? (await client.search({ since: cutoff }, { uid: true }) || [])
        : [];
      for (let i = 0; i < uids.length; i += CHUNK) {
        // eslint-disable-next-line no-await-in-loop
        const messages = await client.fetchAll(uids.slice(i, i + CHUNK).join(','), {
          uid: true, labels: true, emailId: true, internalDate: true, flags: true,
        }, { uid: true });
        messages.forEach((msg) => {
          const emailId = String(msg.emailId);
          const hash = byEmailId.get(emailId);
          if (!hash) return; // not fetched yet (next run)
          const date = msg.internalDate ? new Date(msg.internalDate) : now;
          tracked[emailId] = { hash, date: date.toISOString() };
          if (!wanted.has(hash)) wanted.set(hash, new Set());
          labelsFor(mailbox, msg).forEach((label) => wanted.get(hash).add(label));
          gmailKeywords.set(emailId, keywordText(keywordsFor(msg)));
        });
      }
    } finally {
      lock.release();
    }
  }

  // Seen inside the window last time, gone now while still inside it.
  let gone = 0;
  Object.entries(previous).forEach(([emailId, entry]) => {
    if (tracked[emailId] || wanted.has(entry.hash) || new Date(entry.date) < cutoff) return;
    wanted.set(entry.hash, new Set([`${prefix}Deleted`]));
    gone += 1;
  });

  const trash = `${prefix}Trash`;
  const deleted = `${prefix}Deleted`;
  const trashedNow = new Set(Array.from(wanted)
    .filter(([hash, set]) => (set.has(trash) && !ctx.labels.has(hash, trash))
      || (set.has(deleted) && !ctx.labels.has(hash, deleted)))
    .map(([hash]) => hash));
  let changes = Array.from(wanted)
    .reduce((sum, [hash, set]) => sum + applyLabels(ctx.labels, hash, prefix, set), 0);
  const outOfInbox = new Set(Array.from(wanted)
    .filter(([, set]) => !set.has(`${prefix}Inbox`))
    .map(([hash]) => hash));
  changes += followGmailOnOtherCopies(ctx.labels, prefix, outOfInbox, trashedNow);
  ctx.labels.save({ now });

  // Keywords: Gmail's state now vs. what the last run saw (the first time:
  // what the server said when the message was fetched).
  const keywordChanges = [];
  let sourceFlags = null;
  Object.entries(tracked).forEach(([emailId, entry]) => {
    const before = previous[emailId] && previous[emailId].keywords !== undefined
      ? previous[emailId].keywords
      : keywordText((sourceFlags = sourceFlags || loadSourceFlags()).get(entry.hash) || []);
    const after = gmailKeywords.get(emailId);
    const diff = keywordDiff(before, after);
    if (diff.length > 0) keywordChanges.push({ emailId, hash: entry.hash, changes: diff });
    entry.keywords = before; // eslint-disable-line no-param-reassign
  });
  let flagChanges = 0;
  if (ctx.applyKeywords && keywordChanges.length > 0) {
    // Returns the hashes it couldn't apply (not in the client yet): those
    // keep their old state, so the next run tries again.
    const missed = new Set(ctx.applyKeywords(keywordChanges));
    keywordChanges.filter((change) => !missed.has(change.hash)).forEach((change) => {
      tracked[change.emailId].keywords = gmailKeywords.get(change.emailId);
      flagChanges += change.changes.length;
    });
  }
  saveSyncState(source.id, { tracked });
  return {
    checked: Object.keys(tracked).length, changes, gone, flagChanges,
  };
}

module.exports = { syncGmailLabels, hashesByEmailId, syncStatePath };
