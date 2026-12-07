const fs = require('node:fs');
const net = require('node:net');
const config = require('../configLoader');
const labelStore = require('./labelStore');
const { readCsv } = require('./csvUtil');

// One-off: switches an existing archive to main mailboxes (labelStore.js).
// Thunderbird's folders move under config.thunderbirdLabelPrefix
// ("Inbox" -> "thunderbird/Inbox", "AA/Sioen" -> "thunderbird/AA/Sioen"),
// and the labels of the given sources get their top-level twins from
// config.mainMailboxes ("gmail/Inbox" -> also "Inbox"). Everything is
// written as label events (source "migration"); nothing in the archive's
// mail files changes.
//
// Which labels are Thunderbird's: every label archive:init or ingest ever
// put on a message. Such a label is renamed when ingest put it there last,
// or when it isn't one of the client's own mailboxes (Inbox, Sent, Trash,
// Archive, Drafts) -- an "Archive" or "Sent" the client or sending set
// stays where it is.
//
//   node backend/ingest/migrateMainMailboxes.js [--twins gmail,kuk] [--apply]
//
// Without --apply it only reports. With --apply the JMAP server must be
// stopped (npm run autostart -- stop); label_events.csv is copied to
// label_events.csv.pre-main-mailboxes-<time> first, so undoing is putting
// that copy back.

const CLIENT_MAILBOXES = new Set(['Inbox', 'Sent', 'Trash', 'Archive', 'Drafts']);

function serverRunning(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

// For every (hash, label) pair: which source added it last, and the set of
// labels Thunderbird (archive:init's snapshot or ingest) ever used.
function labelHistory() {
  const lastAdd = new Map();
  const thunderbirdLabels = new Set();
  readCsv(labelStore.labelsPath()).forEach((row) => {
    lastAdd.set(`${row.content_hash}\t${row.label}`, 'thunderbird');
    thunderbirdLabels.add(row.label);
  });
  readCsv(labelStore.labelEventsPath()).forEach((row) => {
    if (row.op !== 'add') return;
    lastAdd.set(`${row.content_hash}\t${row.label}`, row.source);
    if (row.source === 'thunderbird') thunderbirdLabels.add(row.label);
  });
  return { lastAdd, thunderbirdLabels };
}

function plan(labels, { twinSources }) {
  const prefix = config.thunderbirdLabelPrefix;
  const { lastAdd, thunderbirdLabels } = labelHistory();
  const twinOf = labelStore.mainMailboxes();
  const renames = [];
  const twins = [];
  labels.map.forEach((set, hash) => {
    set.forEach((label) => {
      if (label.startsWith(':') || label.startsWith(`${prefix}/`)) return;
      if (!thunderbirdLabels.has(label)) return;
      const byThunderbird = lastAdd.get(`${hash}\t${label}`) === 'thunderbird';
      if (byThunderbird || !CLIENT_MAILBOXES.has(label)) {
        renames.push({ hash, from: label, to: `${prefix}/${label}` });
      }
    });
  });
  labels.map.forEach((set, hash) => {
    set.forEach((label) => {
      const twin = twinOf[label];
      if (twin && twinSources.some((source) => label.startsWith(`${source}/`))) {
        twins.push({ hash, from: label, to: twin });
      }
    });
  });
  return { renames, twins };
}

function summarize(moves) {
  const counts = new Map();
  moves.forEach(({ from, to }) => {
    const key = `${from} -> ${to}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  return Array.from(counts).sort((a, b) => b[1] - a[1]);
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const twinsIndex = args.indexOf('--twins');
  const twinSources = (twinsIndex === -1 ? 'gmail' : args[twinsIndex + 1]).split(',');
  if (!config.thunderbirdLabelPrefix) {
    throw new Error('Set thunderbirdLabelPrefix (e.g. \'thunderbird\') in the config first.');
  }

  const labels = labelStore.loadLabels('migration');
  const { renames, twins } = plan(labels, { twinSources });
  const prefix = config.thunderbirdLabelPrefix;
  console.log(`Thunderbird labels to move under ${prefix}/: ${renames.length}`);
  summarize(renames).forEach(([key, n]) => console.log(`  ${key}: ${n}`));
  const newTwins = twins.filter(({ hash, to }) => !labels.has(hash, to));
  console.log(`Top-level twins for ${twinSources.join(', ')}: ${newTwins.length}`);
  summarize(newTwins).forEach(([key, n]) => console.log(`  ${key}: ${n}`));

  if (!apply) {
    console.log('\nDry run; nothing written. Add --apply to write it.');
    return;
  }
  if (await serverRunning(config.jmapPort)) {
    throw new Error('The JMAP server is running; stop it first: npm run autostart -- stop');
  }
  const eventsPath = labelStore.labelEventsPath();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${eventsPath}.pre-main-mailboxes-${stamp}`;
  if (fs.existsSync(eventsPath)) fs.copyFileSync(eventsPath, backup);

  // Renames first, so a twin can put back an "Inbox" a rename took away.
  renames.forEach(({ hash, from, to }) => {
    labels.add(hash, to, { twin: false });
    labels.remove(hash, from);
  });
  twins.forEach(({ hash, to }) => labels.add(hash, to, { twin: false }));
  const written = labels.pending.length;
  labels.save();
  console.log(`\nWrote ${written} label event(s); the previous label_events.csv is ${backup}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
