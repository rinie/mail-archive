const fs = require('node:fs');
const path = require('node:path');
const config = require('../configLoader');
const {
  readCsv, writeCsvAtomic, appendCsvRows,
} = require('./csvUtil');

// Labels: which labels each archived message has, keyed by content hash
// (two different messages can share a Message-ID).
//
// Two processes change labels: ingest, following what Thunderbird does
// (a message appears in a folder, moves, is deleted), and the JMAP server,
// following what the user does in a client (archive, move, trash). So
// labels are an append-only event log rather than a file either one
// rewrites -- appends from both never overwrite each other, and the history
// is kept:
//
//   labels.csv        (content_hash,label) snapshot written once by
//                     `archive:init`
//   label_events.csv  (at,content_hash,label,op,source) every change since;
//                     op is add|remove, source is thunderbird|client
//
// The current labels are the snapshot with the events applied in order.
//
// tb_changes.csv is the separate append-only log of what Thunderbird did to
// messages the archive already holds: `moved` (gone from a folder but still
// in another), `deleted` (gone from every Thunderbird folder) or, later,
// `trimmed`. A deleted message also gets the TB_DELETED_LABEL, so a client
// can show it apart (and restore it by removing that label) while the
// archive keeps it either way. Labels starting with ":" are such system
// markers, never folders (a colon can't occur in a Windows folder name).
//
// Main mailboxes: the client's own mailboxes are the top-level labels
// (Inbox, Sent, Trash, Archive); each account's labels sit under a prefix
// (thunderbird/, gmail/, kuk/, ...). config.mainMailboxes maps account
// labels to a top-level twin, e.g. { 'gmail/Inbox': 'Inbox' }: when ingest
// or a fetch adds such a label, the twin is added too, and when it takes
// the label away again (a Thunderbird move, a Gmail label change) the twin
// goes with it -- unless another of the message's labels still maps to it.
// Changes made in the client (source "client") never touch twins.

const LABEL_COLUMNS = ['content_hash', 'label'];
const EVENT_COLUMNS = ['at', 'content_hash', 'label', 'op', 'source'];
const TB_CHANGE_COLUMNS = [
  'detected_at', 'message_id', 'content_hash', 'tb_folder', 'change', 'new_folder',
];
// The colon can't occur in a Thunderbird folder name on Windows, so this
// can never collide with a folder label.
const TB_DELETED_LABEL = ':thunderbird-deleted';
// Set when the user empties Trash or permanently deletes in a client: the
// message disappears from every client view but stays in the archive, and
// removing the label (see hiddenMail.js) brings it back.
const HIDDEN_LABEL = ':hidden';

function labelsPath() {
  return path.join(config.archiveDir, 'labels.csv');
}

function labelEventsPath() {
  return path.join(config.archiveDir, 'label_events.csv');
}

function tbChangesPath() {
  return path.join(config.archiveDir, 'tb_changes.csv');
}

// "thunderbird/Inbox", "thunderbird/AA/Sioen": a Thunderbird folder's path
// under the account root, with the ".sbd" subfolder suffix dropped, under
// config.thunderbirdLabelPrefix ('' = top level).
function folderLabel(mboxPath) {
  const folder = path.relative(config.mailRootDir, mboxPath)
    .split(path.sep)
    .map((segment) => segment.replace(/\.sbd$/, ''))
    .join('/');
  const prefix = config.thunderbirdLabelPrefix || '';
  return prefix ? `${prefix}/${folder}` : folder;
}

function mainMailboxes() {
  return config.mainMailboxes || {};
}

const pairKey = (hash, label) => `${hash}\t${label}`;

// Current labels, plus the changes made since loading that save() appends.
class LabelSet {
  constructor(source) {
    this.source = source;
    this.map = new Map();
    this.history = new Set();
    this.pending = [];
  }

  apply(hash, label, op) {
    if (!this.map.has(hash)) this.map.set(hash, new Set());
    if (op === 'add') {
      this.map.get(hash).add(label);
    } else {
      this.map.get(hash).delete(label);
    }
    this.history.add(pairKey(hash, label));
  }

  has(hash, label) {
    const set = this.map.get(hash);
    return Boolean(set && set.has(label));
  }

  labelsOf(hash) {
    return Array.from(this.map.get(hash) || []);
  }

  // True if this label was ever on this message, now or in the past.
  everHad(hash, label) {
    return this.history.has(pairKey(hash, label));
  }

  // { twin: false }: don't add the label's main-mailbox twin (e.g. a label
  // from a recipient rule, which says nothing about the inbox).
  add(hash, label, { twin = true } = {}) {
    if (this.has(hash, label)) return false;
    this.apply(hash, label, 'add');
    this.pending.push({ hash, label, op: 'add' });
    const main = mainMailboxes()[label];
    if (twin && main && this.source !== 'client') this.add(hash, main, { twin: false });
    return true;
  }

  remove(hash, label) {
    if (!this.has(hash, label)) return false;
    this.apply(hash, label, 'remove');
    this.pending.push({ hash, label, op: 'remove' });
    const map = mainMailboxes();
    const main = map[label];
    if (main && this.source !== 'client'
      && !this.labelsOf(hash).some((other) => map[other] === main)) {
      this.remove(hash, main);
    }
    return true;
  }

  // Appends the pending changes to label_events.csv.
  save({ now = new Date() } = {}) {
    if (this.pending.length === 0) return;
    const at = now.toISOString();
    appendCsvRows(labelEventsPath(), EVENT_COLUMNS, this.pending.map((event) => ({
      at, content_hash: event.hash, label: event.label, op: event.op, source: this.source,
    })));
    this.pending = [];
  }

  // archive:init only: writes the starting snapshot instead of events.
  saveBaseline() {
    const rows = [];
    Array.from(this.map.keys()).sort().forEach((hash) => {
      Array.from(this.map.get(hash)).sort().forEach((label) => {
        rows.push({ content_hash: hash, label });
      });
    });
    writeCsvAtomic(labelsPath(), LABEL_COLUMNS, rows);
    this.pending = [];
  }
}

// `source` tags the events this LabelSet will write ('thunderbird' for
// ingest, 'client' for the JMAP server).
function loadLabels(source = 'thunderbird') {
  const labels = new LabelSet(source);
  readCsv(labelsPath()).forEach((row) => labels.apply(row.content_hash, row.label, 'add'));
  readCsv(labelEventsPath()).forEach((row) => {
    labels.apply(row.content_hash, row.label, row.op === 'remove' ? 'remove' : 'add');
  });
  return labels;
}

// For the given hashes: the sources whose labels they ever got (the
// starting snapshot labels.csv counts as 'thunderbird'). Map hash -> Set.
function labelSourcesOf(hashes) {
  const wanted = new Set(hashes);
  const result = new Map();
  const note = (hash, source) => {
    if (!wanted.has(hash)) return;
    if (!result.has(hash)) result.set(hash, new Set());
    result.get(hash).add(source);
  };
  readCsv(labelsPath()).forEach((row) => note(row.content_hash, 'thunderbird'));
  readCsv(labelEventsPath()).forEach((row) => note(row.content_hash, row.source));
  return result;
}

// Size+mtime of label_events.csv, so a long-running reader (the JMAP
// server) can notice changes appended by ingest and reload.
function labelEventsStamp() {
  const file = labelEventsPath();
  if (!fs.existsSync(file)) return 'none';
  const stat = fs.statSync(file);
  return `${stat.size}:${stat.mtimeMs}`;
}

function appendTbChanges(rows) {
  appendCsvRows(tbChangesPath(), TB_CHANGE_COLUMNS, rows);
}

module.exports = {
  TB_DELETED_LABEL,
  HIDDEN_LABEL,
  labelsPath,
  labelEventsPath,
  tbChangesPath,
  folderLabel,
  mainMailboxes,
  loadLabels,
  labelSourcesOf,
  labelEventsStamp,
  appendTbChanges,
};
