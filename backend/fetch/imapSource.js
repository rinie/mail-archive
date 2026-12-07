const { ImapFlow } = require('imapflow');
const { sourcePassword } = require('./secrets');
const { storeFetched } = require('./arrivals');
const { saveState, appendSeen } = require('./sourceState');
const { syncGmailLabels } = require('./gmailLabelSync');

// Fetches new mail from an IMAP account into the archive. Read-only on the
// server: every mailbox is opened with EXAMINE and bodies are fetched with
// BODY.PEEK, so nothing is ever marked read, moved or deleted there.
//
// Gmail (source.gmail): only "[Gmail]/All Mail" and Trash (plus Spam with
// source.includeSpam) are downloaded; Gmail's own labels come with each
// message (X-GM-LABELS), so a message with five labels is downloaded once.
// Other servers: every selectable folder (Junk only with includeSpam), and
// the folder becomes the label.
//
// Progress is per mailbox (UIDVALIDITY + last UID), saved after every
// batch, so a long backfill (Gmail limits daily IMAP downloads) just
// continues on the next run.

const BATCH = 100;
const FLAG_KEYWORDS = {
  '\\Seen': '$seen', '\\Flagged': '$flagged', '\\Answered': '$answered', $Forwarded: '$forwarded',
};
const GMAIL_SYSTEM_LABELS = {
  '\\Inbox': 'Inbox', '\\Sent': 'Sent', '\\Draft': 'Drafts', '\\Drafts': 'Drafts',
};

const join = (prefix, label) => (prefix ? `${prefix}/${label}` : label);

function folderLabel(prefix, mailbox) {
  const delimiter = mailbox.delimiter || '/';
  const parts = mailbox.path.split(delimiter);
  if (parts[0].toUpperCase() === 'INBOX') parts[0] = 'Inbox';
  return join(prefix, parts.join('/'));
}

function selectMailboxes(source, list) {
  const selectable = list.filter((mailbox) => !mailbox.flags || !mailbox.flags.has('\\Noselect'));
  if (source.gmail) {
    const wanted = ['\\All', '\\Trash', ...(source.includeSpam ? ['\\Junk'] : [])];
    return selectable.filter((mailbox) => wanted.includes(mailbox.specialUse));
  }
  return selectable.filter((mailbox) => (source.includeSpam || mailbox.specialUse !== '\\Junk')
    && (!source.folders || source.folders.includes(mailbox.path)));
}

function messageLabels(source, mailbox, msg) {
  const prefix = source.labelPrefix ?? source.id;
  if (!source.gmail) return [folderLabel(prefix, mailbox)];
  if (mailbox.specialUse === '\\Trash') return [join(prefix, 'Trash')];
  if (mailbox.specialUse === '\\Junk') return [join(prefix, 'Spam')];
  const labels = [];
  (msg.labels ? Array.from(msg.labels) : []).forEach((label) => {
    if (GMAIL_SYSTEM_LABELS[label]) labels.push(join(prefix, GMAIL_SYSTEM_LABELS[label]));
    else if (!label.startsWith('\\')) labels.push(join(prefix, label));
  });
  // Archived in Gmail (no labels left): still has to show up somewhere.
  return labels.length > 0 ? labels : [join(prefix, 'All Mail')];
}

function messageKeywords(source, msg) {
  const keywords = new Set();
  (msg.flags ? Array.from(msg.flags) : []).forEach((flag) => {
    if (FLAG_KEYWORDS[flag]) keywords.add(FLAG_KEYWORDS[flag]);
  });
  if (source.gmail && msg.labels && msg.labels.has('\\Starred')) keywords.add('$flagged');
  return Array.from(keywords);
}

// `budget`: stop after about this many messages (the next run continues).
async function fetchImapSource(source, ctx, { budget = Infinity } = {}) {
  const client = new ImapFlow({
    host: source.host,
    port: source.port ?? 993,
    secure: source.secure ?? true,
    auth: { user: source.user, pass: sourcePassword(source) },
    tls: source.tls,
    logger: false,
  });
  const { state } = ctx;
  let fetchedCount = 0;
  let archived = 0;
  let caughtUp = true;
  let labelSync = null;
  await client.connect();
  try {
    const mailboxes = selectMailboxes(source, await client.list());
    // eslint-disable-next-line no-restricted-syntax
    for (const mailbox of mailboxes) {
      if (fetchedCount >= budget) {
        caughtUp = false;
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      const lock = await client.getMailboxLock(mailbox.path, { readOnly: true });
      try {
        const uidValidity = String(client.mailbox.uidValidity);
        let progress = state.mailboxes[mailbox.path];
        if (!progress || progress.uidValidity !== uidValidity) {
          // New mailbox, or the server renumbered it: fetch it all again
          // (the archive deduplicates by content hash).
          progress = { uidValidity, lastUid: 0 };
          state.mailboxes[mailbox.path] = progress;
        }
        const uids = client.mailbox.exists > 0
          // eslint-disable-next-line no-await-in-loop
          ? (await client.search({ uid: `${progress.lastUid + 1}:*` }, { uid: true }) || [])
            .filter((uid) => uid > progress.lastUid).sort((a, b) => a - b)
          : [];
        for (let i = 0; i < uids.length;) {
          if (fetchedCount >= budget) {
            caughtUp = false;
            break;
          }
          const chunk = uids.slice(i, i + Math.min(BATCH, budget - fetchedCount));
          i += chunk.length;
          // eslint-disable-next-line no-await-in-loop
          const messages = await client.fetchAll(chunk.join(','), {
            uid: true,
            source: true,
            internalDate: true,
            flags: true,
            labels: Boolean(source.gmail),
            emailId: Boolean(source.gmail),
          }, { uid: true });
          messages.sort((a, b) => a.uid - b.uid);
          const fetched = messages.map((msg) => ({
            rfc822: msg.source,
            date: msg.internalDate ? new Date(msg.internalDate) : null,
            folder: mailbox.path,
            labels: messageLabels(source, mailbox, msg),
            keywords: messageKeywords(source, msg),
            key: `${mailbox.path}/${uidValidity}/${msg.uid}${msg.emailId ? `/${msg.emailId}` : ''}`,
          }));
          // eslint-disable-next-line no-await-in-loop
          const result = await storeFetched(ctx, fetched);
          appendSeen(source.id, result.rows);
          archived += result.archived;
          fetchedCount += messages.length;
          progress.lastUid = Math.max(progress.lastUid, ...chunk);
          saveState(source.id, state);
        }
      } finally {
        lock.release();
      }
    }
    // Gmail stays the primary client: follow its label changes on recent
    // mail (gmailLabelSync.js), once everything has been fetched.
    if (state.backfillDone && caughtUp) {
      labelSync = await syncGmailLabels(client, source, ctx, {
        mailboxes,
        labelsFor: (mailbox, msg) => messageLabels(source, mailbox, msg),
        keywordsFor: (msg) => messageKeywords(source, msg),
      });
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return {
    fetched: fetchedCount, archived, caughtUp, labelSync,
  };
}

module.exports = {
  fetchImapSource, selectMailboxes, messageLabels, messageKeywords, folderLabel,
};
