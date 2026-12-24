# mail-archive

A personal mail archive. 26 years of Thunderbird mail plus
Gmail and two POP3 accounts are collected into one archive of plain
per-year `mbox` files, indexed in [DuckDB](https://duckdb.org/), and read
(and, for one account, sent) in the browser with
Bulwark over a small local
[JMAP](https://jmap.io/) server.

- **The archive is the source of truth.** Every message is stored once,
  byte for byte, in `archive/<year>.mbox` (per source:
  `archive/<source>/<year>.mbox`). New mail first spends its recent period
  (60 days) in `archive/<source>/recent.mbox`; once a month what is past it
  moves on to the current year's file. Year files are only ever appended
  to, and closed years never change again, so incremental backups skip them.
- **Recent mail can be deleted; archived mail can't.** Mail deleted for
  good while it is still in a `recent.mbox` is cut out of it and out of the
  index: deleted forever (or Trash emptied) in Bulwark, gone from Gmail, or
  deleted in Thunderbird (Trash emptied, folder compacted). For Gmail and
  Thunderbird only their own copy goes, and nothing when another account
  has the very same bytes. Mail in a year file is immutable: a delete there
  only adds a status in the label CSV (hidden, `gmail/Deleted`, "Deleted
  in Thunderbird").
- **Labels, not folders.** Thunderbird folders, Gmail labels and POP3
  accounts all become labels (`thunderbird/…`, `gmail/…`, `kuk/…`),
  kept as an append-only event log. Bulwark's Inbox, Sent, Trash and
  Archive are fed from the accounts' own (`mainMailboxes`).
- **Gmail stays the main client.** The archive only reads Gmail, but
  follows its label changes (archive, trash, labels, deleted forever) and
  read/starred state on mail up to 60 days old. KuK is read and sent from Bulwark.
- **The index is disposable.** `mail.duckdb` can be rebuilt from the archive
  at any time.

See [CONTEXT.md](CONTEXT.md) for the design, every decision and why it was
made, and the bugs found along the way.

## Architecture

```
Thunderbird mbox files    Gmail (IMAP)    POP3 accounts
        |                      |                |
        | ingest (read only)   | fetch (deletes only KuK, once archived)
        v                      v                v
archive/  <year>.mbox, catalog.csv, labels, keywords   <- back this up
        |
        v
mail.duckdb  (search index, rebuildable)
        |
        v
JMAP server (backend/jmap, 127.0.0.1:8790)  --SMTP-->  sending (KuK only)
        |
        v
Bulwark Lite webmail at http://localhost:8790/
```

The JMAP server runs ingest and fetch itself every few minutes (DuckDB
allows only one process to open `mail.duckdb`, so there is no separate
ingest process while the server runs).

## Requirements

- Windows, Node.js
- A Thunderbird profile (read only; this project never writes to it)
- The Bulwark Lite release unzipped in
  `bulwark-lite/`

## Setup

```cmd
npm install
copy backend\config.example.js backend\config.js
```

Edit `backend/config.js` (gitignored): the Thunderbird profile and mail
folder, the JMAP login, and the mail sources to fetch. The comments in
`config.example.js` explain each setting.

Passwords are never in the config. They go into the operating system's
password store (Windows Credential Manager, macOS Keychain, Linux Secret
Service), under the name the source's `passwordSecret` (or the JMAP
login's `jmapPasswordSecret`) gives:

```cmd
npm run secret -- set gmail
npm run secret -- check gmail
```

Older setups kept them as Windows DPAPI files in `secrets\`; those still
work, and `npm run secret -- migrate` moves them into the password store.

Gmail needs an app password (two-step verification on).

First import of an existing Thunderbird profile, then the index:

```cmd
npm run archive:init
npm run index:rebuild -- --replace
```

## Running it

```cmd
npm run autostart -- install
```

starts the JMAP server now and at every logon (Windows Task Scheduler,
restarted if it fails). Open http://localhost:8790/ and log in with the
`jmapUser` from the config and the password stored as its
`jmapPasswordSecret`. Also:
`npm run autostart -- stop | restart | status | remove`.

Without autostart: `npm run jmap`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run jmap` | JMAP server + Bulwark, with ingest/fetch every `ingestIntervalSeconds` |
| `npm run autostart -- …` | install / stop / restart / status / remove the logon task |
| `npm run ingest` | archive and index new Thunderbird mail once (server stopped) |
| `npm run fetch` | fetch the configured sources once (server stopped) |
| `npm run hidden -- list` | archived mail hidden by emptying Trash; `unhide <id>` brings it back (recent mail is deleted for good instead) |
| `npm run archive:verify` | check every archived message against the catalog |
| `npm run index:rebuild` | build a new index from the archive; `-- --replace` swaps it in (server stopped) |
| `npm run hidden -- list` | mail hidden by emptying Trash; `unhide <id>` brings it back |
| `npm run gmail:login -- <credentials.json>` | Google login for the Gmail import (off by default, `gmailImport` in the config) |
| `npm run gmail:import` | list the POP3 mail that would go into Gmail; `-- --message <id>` imports one |
| `npm run secret -- set <name>` | store a password (also `check` / `delete <name>`, and `migrate` for old DPAPI files) |
| `npm run lint` | ESLint |

## Backups

Back up `archive\` and `backend\config.js`, with the JMAP server stopped
(`npm run autostart -- stop`, afterwards `restart`): a year file and
`catalog.csv` copied between a fetch's two writes don't match. Each
`recent.mbox` changes all the time and is copied on every run; mail deleted
in Gmail leaves a mirrored backup at its next run too.

`backup.cmd [target]` does exactly that with robocopy (default target
`D:\rinie\mail-archive`, a folder per laptop on the shared backup drive): it checks that the drive is there and the archive isn't
empty, stops the server, mirrors `archive\` plus `backend\config.js` and
`drafts\`, starts the server again (also after a failed copy) and logs to
`<target>\backup.log`. Exit code 0 means no errors. Passwords are in the system
password store, not in a file: on a new computer you enter them again with
`npm run secret -- set <name>` (a Gmail app password can simply be
regenerated). Everything else is regenerated:
`mail.duckdb` by `npm run index:rebuild -- --replace`, `locations\` by the next ingest.
`drafts\` holds unsent drafts only.

## Status

Built for and running against one real personal archive, not a generic
package. Expect to read `CONTEXT.md` and adapt it to your own setup.

## License

[MIT](LICENSE)
