const fs = require('node:fs');
const path = require('node:path');
const { readCsv } = require('../ingest/csvUtil');
const { sourceDir } = require('./sourceState');

// Follows what happens in Gmail to recent mail. Gmail stays the primary
// client; the archive only reads it. A message's labels are taken when it
// is fetched, but for source.labelSyncDays after it arrived (Gmail's
// INTERNALDATE) its Gmail labels are re-read on every fetch run, so
// archiving, labelling and deleting in Gmail show up in the archive too.
// After that window the labels freeze. Nothing is ever written to Gmail.
//
// Only the source's own labels (gmail/...) follow Gmail; through
// config.mainMailboxes their top-level twins (Inbox, Sent, Trash, Archive)
// move with them. A message that disappears from Gmail inside the window
// (deleted forever, or marked as spam when spam isn't fetched) keeps
// nothing but <prefix>/Deleted -- the archive itself keeps it, as always.
//
// archive/sources/<id>/label_sync.json remembers the messages seen inside
// the window on the last run ({ tracked: { <X-GM-MSGID>: { hash, date } } })
// to notice disappearances.

const CHUNK = 500;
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

// `mailboxes`: the selected mailboxes (All Mail, Trash, maybe Spam);
// `labelsFor(mailbox, msg)`: the archive labels for a fetched message.
async function syncGmailLabels(client, source, ctx, {
  mailboxes, labelsFor, now = new Date(),
}) {
  const days = source.labelSyncDays ?? 0;
  if (!source.gmail || !(days > 0)) return null;
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const prefix = `${source.labelPrefix ?? source.id}/`;
  const byEmailId = hashesByEmailId(source.id);
  const previous = loadSyncState(source.id).tracked;
  const tracked = {};
  const wanted = new Map();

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
          uid: true, labels: true, emailId: true, internalDate: true,
        }, { uid: true });
        messages.forEach((msg) => {
          const emailId = String(msg.emailId);
          const hash = byEmailId.get(emailId);
          if (!hash) return; // not fetched yet (next run)
          const date = msg.internalDate ? new Date(msg.internalDate) : now;
          tracked[emailId] = { hash, date: date.toISOString() };
          if (!wanted.has(hash)) wanted.set(hash, new Set());
          labelsFor(mailbox, msg).forEach((label) => wanted.get(hash).add(label));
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

  const changes = Array.from(wanted)
    .reduce((sum, [hash, set]) => sum + applyLabels(ctx.labels, hash, prefix, set), 0);
  ctx.labels.save({ now });
  saveSyncState(source.id, { tracked });
  return { checked: Object.keys(tracked).length, changes, gone };
}

module.exports = { syncGmailLabels, hashesByEmailId, syncStatePath };
