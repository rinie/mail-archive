// Copy to config.js (gitignored) and fill in real paths. Not committed
// because mbox paths under a Thunderbird profile can embed the account's
// mail domain and the OS username.

const path = require('node:path');

// The Thunderbird profile directory.
const profileDir = 'C:\\path\\to\\Thunderbird\\Profiles\\<profile>';

// Root of one Thunderbird account's local mail store, e.g.
// Mail/pop.example.com or Mail/Local Folders. Ingestion walks this tree:
// every non-index file is a candidate mbox, and "<name>.sbd" directories
// hold that folder's children (Thunderbird's nested-folder convention).
const mailRootDir = path.join(profileDir, 'Mail', '<pop-account>');

const dbPath = path.join(__dirname, '..', 'mail.duckdb');
// Deliberately NOT inside mailRootDir: Thunderbird treats any extra file
// in its Mail/<account> tree as a candidate folder in its own UI,
// confirmed by direct observation, regardless of extension.
const locationsDir = path.join(__dirname, '..', 'locations');
// The archive (see archiveStore.js): <year>.mbox files plus catalog.csv,
// labels.csv and tb_changes.csv -- every message ever seen, stored once.
// Must be OUTSIDE Thunderbird's Mail tree (Thunderbird would show its
// files as folders) and belongs in your backups: unlike the index and the
// location shards, it can't be regenerated once Thunderbird drops a message.
const archiveDir = path.join(__dirname, '..', 'archive');

module.exports = {
  profileDir,
  mailRootDir,
  dbPath,
  locationsDir,
  archiveDir,
  // JMAP spike server (backend/jmap/jmapServer.js, `npm run jmap`): local-only
  // Basic-auth login for Bulwark, the port it listens on (127.0.0.1 only),
  // where the unzipped Bulwark Lite release lives, and where to write the
  // JMAP call log.
  jmapPort: 8790,
  jmapUser: 'me',
  // The login password, in the system password store:
  // `npm run secret -- set jmap` (or a plain jmapPassword: '...').
  jmapPasswordSecret: 'jmap',
  bulwarkDir: path.join(__dirname, '..', 'bulwark-lite'),
  // true keeps Bulwark off every outside server, remote images in mail
  // included (no way to show them). false (default): remote images stay
  // blocked until you load them for one message or trust the sender.
  bulwarkNoThirdPartyTraffic: false,
  // Length of the text preview under each subject in Bulwark's list: a
  // first glimpse, cut at a word with "…" (JMAP allows up to 256).
  previewLength: 60,
  jmapLogDir: path.join(__dirname, '..'),
  // The JMAP server runs ingest itself every ingestIntervalSeconds (0 = off;
  // DuckDB can't share mail.duckdb with a separate ingest process). A
  // Thunderbird file written to within ingestSettleSeconds is treated as
  // possibly mid-write: its newest message waits for the next run.
  ingestIntervalSeconds: 300,
  ingestSettleSeconds: 10,
  // Accounts this project fetches itself (backend/fetch/), besides what it
  // reads from Thunderbird. Passwords are never in this file: store each one
  // with `npm run secret -- set <name>` (in the system password store: Windows
  // Credential Manager, macOS Keychain, Linux Secret Service) and name it in
  // passwordSecret. Mail is never deleted or changed on a server.
  // labelPrefix: where the account's folders/labels go ('' = top level).
  // A Gmail backfill can take several runs (Gmail limits daily downloads);
  // fetchBudgetPerRun caps messages per source per run.
  // New mail of every source spends this many days in
  // archive/<source>/recent.mbox before moving on (monthly) to the year
  // file; per source: recentDays (Gmail: its labelSyncDays).
  recentDays: 60,
  sources: [
    // {
    //   id: 'gmail', type: 'imap', gmail: true, host: 'imap.gmail.com', port: 993,
    //   user: 'you@gmail.com', passwordSecret: 'gmail', labelPrefix: 'gmail',
    //   // Gmail stays your main client: follow its label changes (archive,
    //   // trash, labels, deleted forever) and read/starred state on mail up
    //   // to this many days old.
    //   labelSyncDays: 60,
    //   // That is also its recent period: mail gone from Gmail within it is
    //   // deleted from the archive too (archive/gmail/recent.mbox).
    // },
    // {
    //   id: 'xs4all', type: 'pop3', host: 'pop.xs4all.nl', port: 995,
    //   user: 'you', passwordSecret: 'xs4all', labelPrefix: 'xs4all',
    //   // enabled: false skips a source (here: Thunderbird still downloads
    //   // and deletes xs4all mail, and the archive picks it up from there).
    // },
    // {
    //   id: 'kuk', type: 'pop3', host: '<your Cloud86 POP3 host>', port: 995,
    //   user: 'you@example.nl', passwordSecret: 'kuk', labelPrefix: 'kuk',
    //   // Delete mail on the server once it is safely in the archive
    //   // (default false: POP3 mail stays on the server).
    //   deleteAfterArchive: true,
    //   // Optional: send mail as this address from Bulwark (same login).
    //   identity: { name: 'Your Name', email: 'you@example.nl' },
    //   smtp: { host: '<your SMTP host>', port: 465, secure: true },
    // },
  ],
  fetchBudgetPerRun: 2000,
  // Put mail fetched over POP3 into Gmail when Gmailify didn't
  // (backend/fetch/gmailImport.js). Adds mail and labels, never deletes.
  // Needs `npm run gmail:login -- <credentials.json>` first. since: only mail
  // delivered from this date on. minAgeHours: how long Gmailify gets to bring
  // a mail to Gmail first (0 once Gmailify has stopped). labels: source id -> label in Gmail.
  gmailImport: {
    enabled: false,
    since: '2027-01-01',
    minAgeHours: 6,
    // thunderbird: what Thunderbird downloaded and you kept there.
    labels: { kuk: 'kuk', xs4all: 'xs4all', thunderbird: 'xs4all' },
  },
  // Mail for these addresses also gets this label, whichever source fetched
  // it (e.g. mail Gmail collected for another address).
  recipientLabels: [
    // { address: 'example.nl', label: 'kuk/Inbox' },
  ],
  // Thunderbird's folders become labels under this prefix
  // ('thunderbird/Inbox'); '' puts them at the top level.
  thunderbirdLabelPrefix: 'thunderbird',
  // The client's own mailboxes are the top-level labels (Inbox, Sent, Trash,
  // Archive). New mail an account puts in one of these labels also goes
  // into the top-level twin, and leaves it again when the account takes the
  // label away (a Gmail label change, a Thunderbird move). Switching an
  // existing archive over: backend/ingest/migrateMainMailboxes.js.
  mainMailboxes: {
    'gmail/Inbox': 'Inbox',
    'gmail/Sent': 'Sent',
    'gmail/Trash': 'Trash',
    'gmail/All Mail': 'Archive',
    'kuk/Inbox': 'Inbox',
    'xs4all/Inbox': 'Inbox',
    'thunderbird/Inbox': 'Inbox',
  },
  // Passwords: the system password store under this service name. Old
  // Windows DPAPI files in secretsDir are still read until
  // `npm run secret -- migrate` moves them over.
  secretsService: 'mail-archive',
  secretsDir: path.join(__dirname, '..', 'secrets'),
  // Drafts and attachments uploaded while writing mail (not the archive).
  draftsDir: path.join(__dirname, '..', 'drafts'),
};
