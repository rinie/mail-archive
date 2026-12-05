const fs = require('node:fs');
const config = require('../configLoader');
const { discoverMboxFiles } = require('./discoverMboxFiles');
const { splitMboxMessages, parseMboxMessage } = require('./mboxParser');
const archiveStore = require('./archiveStore');
const labelStore = require('./labelStore');

// One-time initial import: scans every Thunderbird folder in full and
// builds archive/<year>.mbox + catalog.csv + labels.csv from it, each
// message stored once and labelled with every folder it was found in.
// Only reads Thunderbird's files. Refuses to run if the archive already
// exists; after this, `npm run ingest` keeps the archive current.
//
//   node backend/ingest/archiveInit.js      (npm run archive:init)

async function scanFolder(mboxPath, items, labels) {
  const folder = labelStore.folderLabel(mboxPath);
  const rawMessages = splitMboxMessages(fs.readFileSync(mboxPath), 0);
  for (let i = 0; i < rawMessages.length; i += 1) {
    const rawMessage = rawMessages[i];
    // eslint-disable-next-line no-await-in-loop
    const { message } = await parseMboxMessage({
      mboxFile: mboxPath, offset: rawMessage.offset, raw: rawMessage.raw,
    });
    items.push({
      sourceFile: mboxPath,
      byteOffset: rawMessage.offset,
      byteLength: rawMessage.raw.length,
      contentHash: message.contentHash,
      messageId: message.messageId,
      year: message.year,
      dateMs: message.dateUtc ? message.dateUtc.getTime() : null,
      folder,
    });
    labelStore.addLabel(labels, message.contentHash, folder);
  }
  return rawMessages.length;
}

async function main() {
  if (archiveStore.isInitialized()) {
    throw new Error(
      `${archiveStore.catalogPath()} already exists; the archive is already initialized.`,
    );
  }

  const mboxFiles = discoverMboxFiles(config.mailRootDir);
  console.log(`Scanning ${mboxFiles.length} Thunderbird folder(s) under ${config.mailRootDir}`);

  const items = [];
  const labels = labelStore.loadLabels();
  for (let i = 0; i < mboxFiles.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const count = await scanFolder(mboxFiles[i], items, labels);
    console.log(`  ${labelStore.folderLabel(mboxFiles[i])}: ${count} message(s)`);
  }

  const archive = archiveStore.buildInitialArchive(items);
  labels.markDirty();
  labelStore.saveLabels(labels);

  const perFile = new Map();
  archive.entries.forEach((entry) => {
    perFile.set(entry.archiveFile, (perFile.get(entry.archiveFile) || 0) + 1);
  });
  console.log(`\nArchive written to ${archiveStore.archiveDir()}:`);
  Array.from(perFile.keys()).sort().forEach((name) => {
    console.log(`  ${name}: ${perFile.get(name)} message(s)`);
  });
  console.log(
    `\n${items.length} message(s) found in Thunderbird, ${archive.entries.length} stored `
    + `(${items.length - archive.entries.length} duplicate cop(ies) merged into labels).`,
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { main };
