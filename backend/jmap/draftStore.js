const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../configLoader');

// Drafts and uploaded attachments, kept OUTSIDE the archive: a client saves
// a new draft version every few seconds and discards the old one, and the
// archive never forgets. Sending archives the final message; discarding a
// draft really deletes it.
//
//   drafts/<hash>.eml    the draft as an mbox entry (same bytes the archive
//                        gets when it is sent, so the email id stays the same)
//   drafts/<hash>.json   { keywords, mailboxIds, receivedAt }
//   drafts/uploads/<sha256>[.json]  attachments uploaded by the client

function draftsDir() {
  return config.draftsDir || path.join(__dirname, '..', '..', 'drafts');
}

function uploadsDir() {
  return path.join(draftsDir(), 'uploads');
}

function writeAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

const HASH_RE = /^[0-9a-f]{64}$/;

function draftPaths(hash) {
  if (!HASH_RE.test(hash)) throw new Error(`Invalid draft hash ${hash}`);
  return {
    eml: path.join(draftsDir(), `${hash}.eml`),
    meta: path.join(draftsDir(), `${hash}.json`),
  };
}

function saveDraft(hash, mboxEntry, meta) {
  const paths = draftPaths(hash);
  writeAtomic(paths.eml, mboxEntry);
  writeAtomic(paths.meta, JSON.stringify(meta));
  return {
    hash, filePath: paths.eml, size: mboxEntry.length, meta,
  };
}

function saveDraftMeta(hash, meta) {
  writeAtomic(draftPaths(hash).meta, JSON.stringify(meta));
}

function removeDraft(hash) {
  const paths = draftPaths(hash);
  [paths.eml, paths.meta].forEach((file) => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  });
}

function listDrafts() {
  if (!fs.existsSync(draftsDir())) return [];
  return fs.readdirSync(draftsDir())
    .filter((name) => /^[0-9a-f]{64}\.eml$/.test(name))
    .map((name) => {
      const hash = name.slice(0, 64);
      const paths = draftPaths(hash);
      if (!fs.existsSync(paths.meta)) return null;
      return {
        hash,
        filePath: paths.eml,
        size: fs.statSync(paths.eml).size,
        meta: JSON.parse(fs.readFileSync(paths.meta, 'utf8')),
      };
    })
    .filter(Boolean);
}

// ---- uploads (JMAP /upload) ----

const UPLOAD_ID_RE = /^U([0-9a-f]{64})$/;

function saveUpload(content, type) {
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const file = path.join(uploadsDir(), sha);
  if (!fs.existsSync(file)) writeAtomic(file, content);
  writeAtomic(`${file}.json`, JSON.stringify({ type }));
  return { blobId: `U${sha}`, type, size: content.length };
}

// { content, type } of an uploaded blob, or null.
function readUpload(blobId) {
  const match = UPLOAD_ID_RE.exec(blobId || '');
  if (!match) return null;
  const file = path.join(uploadsDir(), match[1]);
  if (!fs.existsSync(file)) return null;
  const meta = fs.existsSync(`${file}.json`)
    ? JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')) : {};
  return { content: fs.readFileSync(file), type: meta.type || 'application/octet-stream' };
}

module.exports = {
  draftsDir,
  saveDraft,
  saveDraftMeta,
  removeDraft,
  listDrafts,
  saveUpload,
  readUpload,
};
