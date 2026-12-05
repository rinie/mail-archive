const path = require('node:path');
const config = require('../configLoader');
const { readCsv, writeCsvAtomic, appendCsvRows } = require('./csvUtil');

// labels.csv (content_hash,label): the current label set per archived
// message, keyed by content hash because two different messages can share
// a Message-ID. Thunderbird folders seed the labels ("Inbox", "AA/Sioen");
// labels flow one way, from Thunderbird into the archive, never back.
//
// tb_changes.csv: append-only log of what Thunderbird did to messages the
// archive already holds -- `moved` (gone from a folder but still in another
// Thunderbird folder), `deleted` (gone from every Thunderbird folder) or,
// later, `trimmed` (removed by this project after the retention window).
// The archive keeps every message regardless; this log is how a UI can
// hide what was deleted in Thunderbird without the archive forgetting it.

const LABEL_COLUMNS = ['content_hash', 'label'];
const TB_CHANGE_COLUMNS = [
  'detected_at', 'message_id', 'content_hash', 'tb_folder', 'change', 'new_folder',
];

function labelsPath() {
  return path.join(config.archiveDir, 'labels.csv');
}

function tbChangesPath() {
  return path.join(config.archiveDir, 'tb_changes.csv');
}

// "Inbox", "AA/Sioen", "Privé/Bruiloft": a Thunderbird folder's path under
// the account root, with the ".sbd" subfolder suffix dropped.
function folderLabel(mboxPath) {
  return path.relative(config.mailRootDir, mboxPath)
    .split(path.sep)
    .map((segment) => segment.replace(/\.sbd$/, ''))
    .join('/');
}

// In-memory label set, written back only when something changed.
class LabelSet {
  constructor(map = new Map()) {
    this.map = map;
    this.dirty = false;
  }

  add(hash, label) {
    if (!this.map.has(hash)) this.map.set(hash, new Set());
    const set = this.map.get(hash);
    if (!set.has(label)) {
      set.add(label);
      this.dirty = true;
    }
  }

  remove(hash, label) {
    const set = this.map.get(hash);
    if (set && set.delete(label)) this.dirty = true;
  }

  markDirty() {
    this.dirty = true;
  }

  save() {
    if (!this.dirty) return;
    const rows = [];
    Array.from(this.map.keys()).sort().forEach((hash) => {
      Array.from(this.map.get(hash)).sort().forEach((label) => {
        rows.push({ content_hash: hash, label });
      });
    });
    writeCsvAtomic(labelsPath(), LABEL_COLUMNS, rows);
    this.dirty = false;
  }
}

function loadLabels() {
  const map = new Map();
  readCsv(labelsPath()).forEach((row) => {
    if (!map.has(row.content_hash)) map.set(row.content_hash, new Set());
    map.get(row.content_hash).add(row.label);
  });
  return new LabelSet(map);
}

function addLabel(labels, hash, label) {
  labels.add(hash, label);
}

function removeLabel(labels, hash, label) {
  labels.remove(hash, label);
}

function saveLabels(labels) {
  labels.save();
}

function appendTbChanges(rows) {
  appendCsvRows(tbChangesPath(), TB_CHANGE_COLUMNS, rows);
}

module.exports = {
  labelsPath,
  tbChangesPath,
  folderLabel,
  loadLabels,
  addLabel,
  removeLabel,
  saveLabels,
  appendTbChanges,
};
