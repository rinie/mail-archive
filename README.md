# mail-archive

A personal mail archive that never forgets. 26 years of Thunderbird mail plus
Gmail and two POP3 accounts are collected into one archive of plain
per-year `mbox` files, indexed in [DuckDB](https://duckdb.org/), and read
(and, for one account, sent) in the browser with
Bulwark over a small local
[JMAP](https://jmap.io/) server.

- **The archive is the source of truth.** Every message ever seen is stored
  once, byte for byte, in `archive/<year>.mbox` (per source:
  `archive/<source>/<year>.mbox`). Closed years are written once and never
  change again, so incremental backups skip them.
- **Labels, not folders.** Thunderbird folders, Gmail labels and POP3
  accounts all become labels (`thunderbird/…`, `gmail/…`, `kuk/…`),
  kept as an append-only event log. Bulwark's Inbox, Sent, Trash and
  Archive are fed from the accounts' own (`mainMailboxes`). Deleting in a
  client only hides mail; it stays in the archive.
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
        | ingest (read only)   | fetch (never deletes on the server)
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
| `npm run archive:init` | first import of a whole Thunderbird profile |
| `npm run archive:verify` | check every archived message against the catalog |
| `npm run index:rebuild` | build a new index from the archive; `-- --replace` swaps it in (server stopped) |
| `npm run hidden -- list` | mail hidden by emptying Trash; `unhide <id>` brings it back |
| `npm run secret -- set <name>` | store a password (also `check` / `delete <name>`, and `migrate` for old DPAPI files) |
| `npm run lint` | ESLint |

## Backups

Back up `archive\` and `backend\config.js`. Passwords are in the system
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
