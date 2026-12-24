# Mail Archive Project — CONTEXT / Handover Plan

## Goal

One archive, for all of the user's mail: 26 years of
Thunderbird (POP3, xs4all) mail, Gmail, and the xs4all and KuK POP3
accounts. Every message ever seen is stored once, byte for byte, in
per-year mbox files under `archive/`; folders and Gmail labels become
labels; deleting in a client only hides mail. A DuckDB index
(`mail.duckdb`) makes it searchable and can be rebuilt from the archive at
any time. Mail is read in the browser with Bulwark Lite over a small local
JMAP server, which can also send as the KuK address.

## Status (2026-12-06)

Live and in daily use:

- `archive/` holds every Thunderbird, Gmail, xs4all and KuK message
  (~45k emails, ~50k copies, 7.6 GB); `npm run archive:verify` is clean.
- The JMAP server (`backend/jmap/`) serves Bulwark at
  http://localhost:8790/, runs ingest + fetch every 5 minutes, and starts
  at logon (`npm run autostart`), restarting itself a minute after any exit.
- Sending works for KuK only, through Cloud86 SMTP; a real test message
  arrived in Gmail.
- Backups: `archive\` + `backend\config.js`; passwords are in the system
  password store (entered again on a new computer).
  `npm run index:rebuild -- --replace` regenerates the index.
- Retired: the Observable Framework frontend and its WebSocket server
  (`server.js`, `queries.js`), mbox partitioning
  (`partitionMbox.js`, `unpartitionMbox.js`, the manifest and
  `messageLocator.js`), and the `attachments/` blob store. They are in git
  history. Their sections below are kept as history.

### History: first ingest (2026-07-23)

The first version only indexed Thunderbird's mbox files (21,387 messages,
2000–2026) for a custom Observable frontend. Bugs found then that still
matter for the parser:

- `mailparser`'s `from`/`to` come back as an *array* of AddressObjects when
  a header repeats, and DuckDB's VARCHAR binder throws on `undefined`.
  Fixed with `addressText()` in `mboxParser.js` and `orNull()` in
  `runIngest.js`'s `insertMessage`.
- **Silent wrong-date bug**: `mailparser` returns `new Date()` (parse time)
  for a `Date:` header it can't parse. Real example in this archive:
  `"Tue, 10 Jul 2001 16:30:07 C -0500"`. `mboxParser.js` repairs that
  stray-token pattern and spelled-out US timezone names; anything else
  stays `null` rather than guessed.
- HTML mail must be shown sandboxed (old mail can contain malicious HTML);
  Bulwark does this now.

### Resolved open decisions

- **Mbox source paths**: the Thunderbird POP3 account is `pop.xs4all.nl`, root
  `%APPDATA%\Thunderbird\Profiles\<profile>\Mail\pop.xs4all.nl`. It is a
  nested folder tree (`<name>.sbd` subfolders), so `discoverMboxFiles.js`
  walks it recursively. The profile's `ImapMail/imap.googlemail.com` is
  unused; Gmail is fetched directly instead.
- **Config vs. secrets**: real paths and logins live in `backend/config.js`
  (gitignored); `backend/config.example.js` is the committed template.
  Passwords are in the system password store (`npm run secret -- set
  <name>`), never in the config (see "Portable secrets").

## History: dynamic mbox partitioning (retired 2026-12-06)

**Retired.** Replaced by the year-partitioned archive (see the decision
record below): Thunderbird's files are only read now, never rewritten.
The code (`partitionMbox.js`, `partitionManifest.js`,
`unpartitionMbox.js`, `messageLocator.js`, `migrateToLocationIndex.js`)
was removed and is in git history; it never ran on the live Inbox. Kept
below because the bugs it uncovered and the location shards still matter.

**Why**: `Inbox` grows forever (631 MB today) because Thunderbird treats it
as one flat, ever-appended file — backing it up efficiently means old,
frozen content has to live in separate files that stop changing, but
Thunderbird must keep using the same profile to fetch new POP3 mail. So old
messages need to be physically moved out of the live `Inbox` mbox, not just
copied elsewhere. Separately, the attachment blob store (below) turned out
to be the wrong call in practice: thousands of tiny content-hash files waste
space via NTFS cluster rounding and are slow to back up regardless of total
bytes (the "node_modules problem").

**Full design**: worked out via a dedicated planning session (including a
Plan-subagent stress-test against the live profile). Summary of the
decisions:

- **Attachment blob store removed.** `attachmentStore.js`/`attachments/`/
  `attachments.blob_path` go away entirely. Attachments stay embedded in the
  mbox exactly as Thunderbird stores them; content is fetched on demand by
  seeking directly into the mbox file and re-parsing just that one message —
  no separate extraction step, no dedup bookkeeping. Trade-off accepted
  explicitly: loses the ~146 MB of dedup savings the blob store had, in
  exchange for deleting an entire subsystem and the small-file problem.
- **New per-mbox-file location shards**: one CSV file per mbox file
  (`message_id, byte_offset, byte_length`), plain uncompressed CSV
  (considered zstd — DuckDB can write it natively, verified working, no new
  dependency — but the shards are only ever a few hundred KB at most, so
  compression buys nothing next to the megabytes of mbox data beside them,
  while plain CSV stays directly `grep`/text-editor inspectable, which
  matters more for byte-offset metadata this safety-critical). This is the
  **authoritative** source for "where do this message's bytes live right
  now" — sharded per mbox file so backup granularity matches the mbox data
  exactly (only the currently-changing file's shard ever needs re-touching).
  `messages.mbox_file` stays in `mail.duckdb` as a read-through cache so the
  frontend keeps querying DuckDB unchanged; `byte_offset` moves out of
  `mail.duckdb` into the shards.
  Shards live in `config.locationsDir` (`backend/locations/`, flat, sanitized
  filenames), a directory **outside** the Thunderbird-managed mbox tree
  entirely, not merely skipped by `discoverMboxFiles.js`'s extension filter —
  confirmed by actually launching real Thunderbird (via computer-use) that it
  treats *any* extra file inside its `Mail/<account>` directory as a
  candidate folder in its own sidebar, regardless of extension. An earlier
  version placed shards as `<mboxfile>.locations.csv` sidecars, which
  cluttered Thunderbird's folder list with 27 fake folders — discovered,
  deleted from the real profile, and moved to the current location before
  any further work.
- **A latent bug found during planning, not introduced by this change**:
  `insertMessage`'s `ON CONFLICT (message_id) DO NOTHING` means a real
  Thunderbird compaction today already silently leaves a stale, wrong
  `byte_offset` in the DB for any message it finds during the
  compaction-fallback full rescan (harmless today since nothing reads
  `byte_offset`; would become actively dangerous — silently serving the
  wrong message's bytes — the moment on-demand retrieval starts relying on
  it). Fix: a single `upsertLocation()` used unconditionally by every full
  rescan (compaction fallback *and* the new partition rewrites), not
  special-cased into the new code alone.
- **A concurrency hazard found during planning**: `server.js` also triggers
  `runIngest()` over the websocket while serving live queries. The new
  partition-trigger check must live only in `runIngest.js`'s
  `require.main === module` block (CLI-invoked `npm run ingest` only),
  never inside the exported `runIngest()` — otherwise a browser-triggered
  refresh could race a partition rewrite against in-flight queries.
- **Partitioning**: triggered when `Inbox` exceeds 300 MB; moves every
  message dated to a fully-closed past calendar year into
  `Inbox.sbd/archive-<year>`, leaving the current year (and any
  unparseable-date message) in place. Heavily guarded: Thunderbird-running
  detection (fail closed on any ambiguity), backup-before-touch, write to
  `.tmp` siblings, independently re-scan and confirm the message-id set
  before ever renaming anything, a rename journal for the
  non-atomic-as-a-pair two-file rename, `.msf` deletion only as the last
  step (Thunderbird's normal, safe index-rebuild path).
- **Logical folder identity** (so this project's own frontend keeps showing
  "Inbox" as one folder regardless of how many physical partition files it's
  split across) is tracked explicitly in a small
  `backend/partition_manifest.csv` (`physical_path, logical_folder`),
  written once per new archive file — not inferred from a filename pattern,
  since that risks misfiring against a genuine Thunderbird folder that
  happens to be named like a year.
- **No new HTTP endpoint, no frontend changes.** The "range request"
  retrieval mechanism is entirely backend-internal; the websocket query
  protocol and its response shapes are unchanged.
- **Migration for the already-ingested 21,387 messages**: given the latent
  bug above, existing `byte_offset` values cannot be trusted blindly — the
  migration re-scans every mbox file fresh and cross-validates against
  what's stored before touching the schema, rather than mechanically
  copying columns. Already run successfully against the live `mail.duckdb`.

### Real bugs this work uncovered in the existing (pre-partitioning) codebase

Three genuine, previously-latent bugs were found and fixed along the way —
none were introduced by partitioning, all were caught by empirically testing
against the real profile/data rather than trusting the design on paper:

1. **Attachment double-insertion**: the old `insertAttachment` had no
   conflict guard, so any message re-encountered during a compaction-fallback
   full rescan got its attachments inserted again. Found via the migration's
   row-count check (6,409 stored vs 6,004 correct); fixed by rebuilding
   `attachments` from scratch and verifying "no message loses all its
   attachments" rather than an exact count match.
2. **Unstable synthetic Message-IDs**: a message with no real `Message-ID`
   header got one synthesized from `<mboxFile:byteOffset>` — stable only as
   long as the message never moves. The first real partition test against a
   full copy of the profile caught this directly: re-parsing a relocated
   message after the move produced a *different* synthetic ID, tripping the
   post-write integrity check. Fixed in `mboxParser.js` by hashing the raw
   message bytes (`sha256(raw)`) instead of embedding position — content is
   stable across any relocation, position isn't. The 4 already-affected rows
   in the live DB were corrected in place (`messages.message_id`,
   `attachments.message_id`, and the location shard renamed via
   `locationIndex.js`'s `renameLocation`), verified by re-resolving each via
   its location shard and confirming the re-parsed content hashes back to
   the same ID.
3. **Stale DuckDB catalog metadata from the migration's temp-table swap**:
   after the migration script's `attachments_new` → `attachments` table
   swap (build into a temp table, verify, then replace), the live
   `mail.duckdb`'s catalog retained an internal reference to the dropped
   `attachments_new` name. `duckdb_constraints()`/`duckdb_dependencies()`
   showed a clean schema (no FK, no lingering table), yet any `UPDATE
   messages SET message_id = ...` failed immediately with `Catalog Error:
   Table with name attachments_new does not exist!`, and a no-op-looking
   update that returned without throwing didn't actually persist. Root
   cause not fully explainable from the visible catalog — treated as a
   known class of DuckDB bug around `CREATE ... AS` / `DROP` / `RENAME`
   sequences leaving stale internal dependency state. Fixed by rebuilding
   the catalog with `EXPORT DATABASE (FORMAT PARQUET)` into a scratch
   directory, `IMPORT DATABASE` into a fresh `.duckdb` file, verifying row
   counts and constraints matched exactly, confirming the failing `UPDATE`
   now worked and persisted, then swapping the rebuilt file into place. The
   pre-rebuild file is kept as `mail.duckdb.pre-catalog-rebuild-backup`.

### Full-copy test against the real profile — passed

Per the user's explicit choice ("full-copy test first" before ever touching
the live `Inbox`): the entire real `Mail/pop.xs4all.nl` directory and
`mail.duckdb` were copied to a scratch location, and the real (non-dry-run)
partition operation was run against the copy end-to-end. Verified:

- Dry-run plan matched the real run's plan exactly (302 retained, 19 new
  `archive-<year>` files spanning 2007–2025, ~4,490 messages relocated).
- Execution completed with no verification-gate failures (this is the exact
  step that previously aborted before the synthetic-ID fix).
- Byte-perfect file accounting: original `Inbox` size (632,365,956 bytes) =
  new `Inbox` size + sum of all 19 archive file sizes, exactly.
- DB row counts after applying `mbox_file` updates: total `messages` count
  unchanged (21,394); per-year grouped counts were a few short of the raw
  scan counts in exactly 4 years, fully explained by 6 genuine duplicate
  Message-IDs physically present in the original `Inbox` (e.g. re-delivered
  notification mail) — the `messages` table has always deduped by
  `message_id` (pre-existing `ON CONFLICT DO NOTHING` behavior), so this is
  expected, not data loss; both physical copies remain in the resulting
  mbox file, only the DB's canonical row collapses to one.
- On-demand retrieval spot-checked against the post-partition layout: 12
  sampled messages across the retained `Inbox` and 3 different
  `archive-<year>` files, including one with 5 attachments, all resolved via
  `messageLocator.js` with correct subjects/attachment counts.

**Still open**: get explicit user confirmation, then run the real
(non-dry-run) partition against the actual live `Inbox` — not yet done.

### Reversibility: `unpartitionMbox.js`

The user asked, before committing to partitioning the real live `Inbox`,
whether the operation could be undone later. It can: since each
`archive-<year>` file is just a byte-exact concatenation of raw mbox
messages (produced by `concatRaw`), merging them back into one file is
valid by construction — no different from any other multi-file mbox
concatenation. `backend/ingest/unpartitionMbox.js` implements the inverse
of `partitionMbox.js`'s `executePartition`, reusing its exported primitives
(`assertThunderbirdNotRunning`, `scanAndParse`, `messageIdSet`, `setsEqual`,
`concatRaw`) and the same discipline: backup every file first, write to a
`.tmp` sibling, independently re-scan and confirm the merged message-id set
exactly equals the union of every source file's set, write a rename
journal, rename into place, update the location shard, and only *then*
delete the now-merged archive files, their location shards, their
`partition_manifest.csv` rows, and (if now empty) the `.sbd` directory.

Manifest handling (`readManifestRows`/`removeManifestRows`/
`appendManifestRow`) was extracted into `backend/ingest/partitionManifest.js`,
shared by both directions. `locationIndex.js` gained `deleteShard()` and
`ingestState.js` gained `deleteIngestState()` for cleaning up files that
stop existing after a merge.

This is a **manual, user-invoked** operation with no automatic trigger (the
inverse of "too big, partition" isn't "too small, merge" — there's no size
threshold). It only runs via its own CLI entry point
(`node backend/ingest/unpartitionMbox.js [--dry-run]` /
`npm run unpartition`), never from `runIngest.js` or any automatic flow.

**Verified via a three-way round-trip test**, entirely on scratch copies,
never touching the real live `Inbox`: a fresh `original` copy of the real
profile, a `partitioned` copy (real partition run against it), and a
`restored` copy (real unpartition run against the partitioned copy).
Result: `restored`'s `Inbox` was confirmed a **byte-exact round trip** of
`original`'s — identical file size (632,365,956 bytes), identical unique
message-id sets (4,484), identical physical message counts including
duplicates (4,490), and zero SHA-256 hash mismatches across every single
message. Manifest, archive files, their location shards, their
`ingest_state` rows, and the now-empty `.sbd` directory were all correctly
cleaned up. On-demand retrieval spot-checked against the restored file
afterward, all correct. Message order within the restored file differs
from the original (partition/unpartition don't preserve original delivery
order — archived years are merged back oldest-first, then the live file's
own content last), which is expected and immaterial to mbox validity.

### Still open

- Search: DuckDB `ILIKE` on `subject`/`body_text` is what's implemented.
  Full-text index only worth adding if it's slow in practice — untested at
  query time on the real 21k-message archive yet (only ingest has been
  exercised at that scale so far).
- Search: DuckDB `ILIKE` on `subject`/`body_text` is what's implemented.
  Full-text index only worth adding if it's slow in practice — untested at
  query time on the real 21k-message archive yet (only ingest has been
  exercised at that scale so far).
- Message detail pane, date-range filter, and attachments-only toggle are
  all wired up and confirmed working (see "Frontend" below). All items
  from the original plan's frontend checklist are now done except the
  optional ingest-notification reuse, which was explicitly "skip unless
  useful."
- `Mutable()` doesn't behave in Framework `.md` pages the way it does in
  hand-authored Observable notebooks: notebooks' compiler special-cases
  `name = Mutable(...)` cells to shadow the raw wrapper for `.value`
  writes elsewhere; Framework's markdown compiler has no such handling
  (confirmed by grepping its compiler source — only the client runtime
  references `Mutable`). Its `Mutable()` is a genuine `async function*`
  under the hood, so Observable Runtime's `generatorish()` duck-typing
  auto-unwraps any cell exporting one into its live current value. Rule of
  thumb for this codebase: use `x.value = ...` only inside the cell that
  defines `const x = Mutable(...)`; every other cell reads the live value
  as the bare name `x`, never `x.value`.

## Decision record: storage and clients (2026-12-05)

Reached after comparing the alternatives a long Google AI thread proposed
(Thunderbird Maildir, Thunderbird's yearly Archive folders, Notmuch/mbsync,
Stalwart + Bulwark, Gmail + GYB, Fastmail, DuckLake + Quack, Parquet with a
raw-message column). Goals driving it: Windows + Node only; POP3 (xs4all)
stays the transport; no wasted disk blocks; backups that only ever touch
what changed; labels instead of folders with a Gmail-style UI; a lossless
way back to plain mbox at any time.

**Storage: year-partitioned mbox is the design.** One mbox file per year:
no small-file block waste (unlike Maildir), closed years are written once
and never touched again (so any incremental backup skips them), single
messages are read with one seek via the location shards, and the files
stay readable by any mail tool for decades. Compared with Parquet/DuckLake
it only loses on compression, which doesn't affect the goals.

- **Compression: deferred.** If ever wanted, add it as an option for
  sealed years only, compressing each message separately so single-message
  reads stay one seek: `.mbox.gz` (most universal) or `.mbox.zst` (Node 26
  has zstd built into `zlib`, so neither needs a dependency). Not `.zip`:
  it unpacks to one file per message, not an mbox. No zstd dictionaries:
  the dictionary would become a file the archive can't be read without.
- **Not adopted (yet):** Quack -- correction 2026-12-07: it is part of
  DuckDB 2.0, not a beta extension. The project moved to DuckDB 2.0
  (`@duckdb/node-api` 2.0.1-r.1) on 2026-12-07, but one Node process owns
  `mail.duckdb`, so there is no second client to serve yet. Also not adopted: DuckLake inlining (built
  for frequent small edits, which closed years of POP3 mail never get);
  Stalwart (it would own the mail in its own format). Google's one-query
  mbox export (`COPY ... FORMAT CSV`) is lossy: it doesn't escape `>From `,
  fails on non-UTF-8 bytes, and the CSV writer isn't byte-exact.

**Archive layout (planned).** `archive/<year>.mbox`, a directory owned by
this project and outside Thunderbird's `Mail` tree, so Thunderbird never
shows it as folders. Each message is stored once (deduplicated by
Message-ID plus a SHA-256 of its raw bytes); the Thunderbird folder(s) a
message lived in become labels (a CSV source of truth, loaded into DuckDB),
which also merges the 272 messages that sit in both `AA` and `Sent`. A
message goes into the year of its Date header, except a late arrival with an
old date, which goes into the current year's file so sealed years are never
reopened.

**The archive never forgets: copy on arrival.** Every ingest run appends
newly seen messages to the current year's archive file straight away, not
at year end. Otherwise Thunderbird's mbox is the only copy during the
warm window, and a deletion followed by compaction loses the message before
the archive sees it. The current year's file only grows; after the year
closes it's sealed. (Since 2026-12-07 new mail lands in the source's
`recent.mbox` first and reaches the year file a month or two later; see
"Recent mail and deleting for good" below. Mail deleted in Gmail during
that recent period is the one thing the archive forgets, on purpose.)

**`tb_changes.csv` records what Thunderbird did.** Append-only:
`detected_at, message_id, sha256, tb_folder, change, new_folder`, where
`change` is `deleted`, `moved` or `trimmed`. Detected during ingest by
comparing each Thunderbird folder with its previous location shard: an id
gone from one folder but present in another is `moved`; gone everywhere is
`deleted`. The UI can show these as labels, hidden by default. Limit: a
message that arrives and is deleted between two ingest runs is never seen,
so run ingest often (Task Scheduler) and turn off Thunderbird's automatic
emptying of Trash/Junk.

**Thunderbird trimming replaces `Inbox.sbd/archive-<year>` partitioning.**
After the retention window (current year plus the previous one, so
Thunderbird always holds 12-24 months), old messages are removed from
Thunderbird's Inbox. Every message is verified present in the archive,
byte-identical by hash, before it's removed; nothing needs moving because
the archive already has it. Same guardrails as `partitionMbox.js`:
Thunderbird must be closed, backup, `.tmp`, re-scan, journal, rename,
`.msf` last. Removals are logged as `trimmed`. `partitionMbox.js` and
`unpartitionMbox.js` stay until trimming replaces them; "unpartition"
becomes exporting `archive/<year>.mbox` back into Thunderbird.

**Clients.**

| | Thunderbird | This project (+ Bulwark later) |
|---|---|---|
| POP3 fetching, sending | yes | no |
| Recent mail (12-24 months), its folders and read flags | yes | read-only view |
| All years, labels, threads, search | no | yes |

Labels flow one way: Thunderbird folders seed labels; labels set in this
project never go back to Thunderbird. A Gmail-style client is planned via a
small read-only JMAP server in Node in front of the index, with Bulwark
Lite (static JMAP webmail, built for Stalwart, `STALWART_FEATURES=false`
for other servers) as the UI; a spike will log which JMAP methods it needs.

**Backups.** Restic (native Windows build) is the recommended tool: it
chunks by content, compresses and deduplicates, so even Thunderbird's
growing Inbox backs up only what changed. The project's own CSV files
(locations, labels, `tb_changes.csv`, manifest) belong in the backup too.

**Step 2 status (implemented, tested on a scratch copy only).**
`archiveStore.js` (year files, append-only `catalog.csv` as the commit
marker, crash recovery that truncates uncommitted tails and refuses a file
shorter than its catalog), `labelStore.js` (`labels.csv`, `tb_changes.csv`),
`archiveInit.js` (`npm run archive:init`, one-time import, read-only on
Thunderbird) and `verifyArchive.js` (`npm run archive:verify`, read-only).
`runIngest.js` appends new arrivals before advancing `ingest_state`, and
compares each full rescan with the folder's previous location shard to log
moves/deletions. It no longer calls `partitionMbox.js` at all.
`backend/configLoader.js` lets every module run against another config via
`MAIL_ARCHIVE_CONFIG`, which is how tests stay out of the real `locations/`
and `archive/`.
- `catalog.csv` has a `source` column (`thunderbird`; later e.g. `gyb` for
  a Got Your Back reader, which would plug in as a second source).
- `contentHash` ignores the envelope line, `X-Mozilla-Status`/`Status2`/
  `Keys`, trailing line breaks, and CRLF vs LF. Synthetic Message-IDs use
  it, so the 4 synthetic ids in the live `mail.duckdb` change once more:
  rebuild the index from scratch when switching the live setup over.
- Scratch-copy results: 22,918 Thunderbird messages -> 22,820 archived in
  ~95 s (98 byte-identical copies merged into labels). 1,203 Message-IDs
  are stored more than once on purpose: every pair has different
  `Received`/`X-UIDL` headers, i.e. separate POP3 deliveries from xs4all
  (108 even differ in body); the index still shows each Message-ID once.
  Simulated a new arrival, an Inbox -> AA move (new envelope + flipped read
  status: recognised as the same message) and a delete + compaction: logged
  as `moved`/`deleted`, labels updated, the deleted message still readable
  from the archive, a repeat ingest a no-op, verify clean.

**Step 5 (Bulwark/JMAP spike) result: it works.** `backend/jmap/`
(`npm run jmap`) is a minimal JMAP server over the archive: session with
Basic auth, method calls with back-references, Mailbox/get|query|changes,
Email/query|get|set|changes, Thread/get|changes, SearchSnippet/get,
Identity/get, EmailSubmission/get|query (always empty), blob downloads (raw
message without the mbox envelope, bodies, attachments), an EventSource
channel, and the Bulwark Lite bundle served from the same origin with a
generated `/config.json`, so no CORS. Bound to 127.0.0.1.
- Data mapping: one archived message = one Email (id from its content
  hash); labels = Mailboxes (folder tree via `parentId`, roles for
  Inbox/Sent/Junk/...), plus a virtual "Deleted in Thunderbird" mailbox fed
  by `tb_changes.csv`; list metadata (subject, from, date, preview) from
  `mail.duckdb`, bodies parsed from the archive on demand. Keywords start
  from the archived `X-Mozilla-Status`; changes made in Bulwark go to
  `archive/keywords.csv` (never back to Thunderbird) and survive restarts.
- Bulwark Lite 1.22.2 (release zip, SHA-256 checked) against a scratch copy
  of the real archive: login (it tries Stalwart's `POST /api/auth`, gets 404,
  falls back to Basic), Inbox with 4,678 messages and unread counts, the
  full folder tree, search across all folders and years, HTML mail from
  2026 and a 2007 message with 16 attachments open correctly, opening an
  unread message marks it read. Every call is logged
  (`jmap_calls.log`, `jmap_methods_seen.json`); Bulwark needed nothing
  beyond the methods above.
- Limits found, i.e. the next real work:
  - **Archiving (`e`) fails**: "Archive mailbox not found". Gmail-style
    archive needs an Archive mailbox (role `archive`) and `Email/set` on
    `mailboxIds` = label edits written to `labels.csv`. Currently refused.
  - **Threads**: one email per thread; needs `References`/`In-Reply-To`
    indexed. (Done 2026-12-07, see "Conversation threads" below.)
  - **Body structure** is simplified (mailparser flattens MIME): text, html
    and attachments, no nested parts or `Email/parse`.
  - Previews still show some HTML entities; sending mail is out of scope
    (Thunderbird sends).
- Sync file I/O and in-memory filtering are fine for one local user and
  ~23k messages; revisit before anything bigger.

**Archiving as labels (done).** Labels are an append-only event log:
`labels.csv` is the snapshot `archive:init` writes, and every change after
that is appended to `label_events.csv` (`at, content_hash, label, op,
source`), from ingest (`thunderbird`) or the JMAP server (`client`).
Current labels = snapshot + events in order. Two processes can change
labels without overwriting each other, and the history is kept.
- Ingest adds a folder label only when a message *newly appears* in that
  Thunderbird folder (not in the folder's previous location shard), and
  with no previous shard at all (index rebuilt) only labels the message
  never had. Otherwise a full rescan after compaction would put the Inbox
  label back on everything archived in the client. A Thunderbird deletion
  adds `:thunderbird-deleted` (the colon can't occur in a Windows folder
  name); reappearing in a folder removes it.
- JMAP: Inbox, Archive and Trash always exist (roles inbox/archive/trash).
  `Email/set` accepts `mailboxIds` (whole or `mailboxIds/<id>` patches) as
  label edits; at least one mailbox is required. Moving a message out of
  "Deleted in Thunderbird" restores it with exactly the requested labels;
  a client can't put a message *into* it. The server reloads labels when
  `label_events.csv` changes, so moves seen by ingest show up live.
- Tested on the scratch copy: archive via API and Bulwark's `e`, Delete
  -> Trash, persistence across restarts, the archived message *not*
  regaining Inbox after a compaction rescan or an index rebuild, a
  Thunderbird deletion landing in "Deleted in Thunderbird", restore to
  Archive; earlier smoke checks still pass.
- **Empty Trash = hidden label (decided 2026-12-05).** `Email/set destroy`
  (Bulwark's "empty Trash" and permanent delete) adds the `:hidden` label
  instead of deleting: for the client the email is destroyed (not in any
  list or search, `Email/get` -> notFound, `Email/changes` -> destroyed),
  the archive keeps it, and `label_events.csv` records when. `npm run
  hidden -- list` shows hidden mail; `npm run hidden -- unhide <Message-ID
  | hash prefix | email id>` brings one back (a running server picks it up
  on its next request). Tested via JMAP (`#destroy` back-reference, as
  Bulwark sends it) and with Bulwark's own "Prullenbak legen" button.
- **Ingest runs inside the JMAP server (done).** DuckDB locks
  `mail.duckdb` across processes, so `duckdbClient.js` keeps one instance
  per process: ingest writes through the shared connection, the JMAP store
  reads through its own connection on the same instance. `npm run jmap`
  runs ingest at startup and every `ingestIntervalSeconds` (default 300,
  0 = off; runs never overlap), then `syncFromArchive()` adds the new
  catalog entries and label changes to the in-memory view, reports them as
  `created` in `Email/changes`, and the EventSource pushes a state change.
  Bulwark then refreshes by itself.
- **Half-written mail is never archived.** With ingest on a timer it now
  runs while Thunderbird writes. If a folder file changed within
  `ingestSettleSeconds` (default 10), its newest message waits for the
  next run (`ingest_state` stops at its start), and a full rescan of such
  a file (a compaction in progress) is postponed entirely, so it can't
  misreport moves or deletions.
- Tested on the scratch copy: half a message appended -> held back, nothing
  archived; completed -> archived whole, verify clean. With the server
  running (15 s interval): new mail reached the client in ~27 s, as
  `created`, searchable, pushed over EventSource; Bulwark's unread count
  updated without a reload; an identical re-delivery archived nothing.
- Not covered: `npm run server` (the older Observable/websocket frontend)
  is still a separate process with its own instance, so run either it or
  `npm run jmap`, not both. CLI `npm run ingest` also needs the JMAP server
  stopped.

**New situation (2026-12-05): Gmail stops fetching other accounts.** Gmail
was the real mail client: it pulled xs4all and Cloud86 (the KuK domain)
over POP3, and Thunderbird was only a backup of xs4all. Google is ending
Gmailify / "check mail from other accounts", so this project takes over the
fetching and Bulwark becomes the primary client. No phone access needed.
Planned order: (1) IMAP fetcher + Gmail backfill, (2) POP3 fetcher for xs4all
and Cloud86, (3) merge duplicate copies in the client, then sending from
Bulwark. Steps 1-3 are done:

- **Fetchers (`backend/fetch/`).** IMAP via `imapflow`; for Gmail only All
  Mail + Trash (+ Spam with `includeSpam`) are downloaded and Gmail's labels
  come with each message (`X-GM-LABELS`), so nothing downloads twice. POP3
  via a small dependency-free client. Gmail is read-only on the server
  (EXAMINE + BODY.PEEK); POP3 deletes only for a source with
  `deleteAfterArchive` (KuK, off again since 2026-12-24 until Gmailify
  stops). Shared storing
  path (`arrivals.js`): mbox entry with mboxrd escaping (byte-exact round
  trip), index, archive append (fsync + hash check + catalog row), labels
  (prefix per source, e.g. `gmail/Work`, `kuk/Inbox`; xs4all uses the top
  level), and the server's read/flag state as starting keywords
  (`archive/source_flags.csv`).
- **Backfill then sync.** A source's first full download places each message
  by its Date in `archive/<source>/<year>.mbox`; after that, new mail goes
  to the current year's file. Progress (`archive/sources/<id>/state.json`,
  `seen.csv`) survives interruptions; `fetchBudgetPerRun` (default 2000)
  spreads a big backfill over several runs (Gmail limits daily IMAP
  downloads). The JMAP server fetches after each ingest run; `npm run fetch
  [-- <source> --budget N]` runs it by hand with the server stopped.
- **`recipientLabels`** give mail for an address a label whichever source
  fetched it, so KuK mail Gmail collected also lands in `kuk/Inbox`.
- **Passwords** are stored with Windows DPAPI (`npm run secret -- set
  <name>`), only readable by this Windows user; sources name them in
  `passwordSecret`. Never in the config. (Replaced 2026-12-07 by the
  system password store, see "Portable secrets".)
- **Content hash** now also ignores Thunderbird's `X-Account-Key` and
  `X-UIDL`, so Thunderbird's copy of an xs4all message and a direct POP3
  download of it are the same message (verified with a real Thunderbird
  message served over POP3).
- **Copies are merged in the client.** The archive keeps every copy (e.g.
  Thunderbird's and Gmail's, which has Gmail's extra headers on top), but
  the JMAP view shows one Email per message: copies belong together when
  Message-ID, Date and Subject (raw headers) match. Message-ID alone isn't
  enough, broken mailers reuse them. The merged Email shows the labels of
  all its copies; removing a label removes it from every copy, a new label
  goes on the main copy; hiding hides all copies. On the scratch copy this
  turned 22,834 archived copies into 21,628 client emails. `archive:verify`
  reports copies left without labels of their own as information, not a
  problem.
- **Tested** against local test servers only: hoodiecrow (IMAP with Gmail
  extensions: labels, starred, Trash, an undated message, a body needing
  mbox escaping and latin-1 bytes, KuK mail) and a small POP3 server (dot
  stuffing, two mailboxes). All checks pass: year placement, labels,
  starting flags, byte-exact round trips, deduplication against
  Thunderbird's copy, no second download on a repeat run, a late arrival
  going to the current year without reopening a closed year, resuming a
  backfill cut short by the budget, the server fetching new mail by itself,
  a Gmail copy of a Thunderbird message merging into one client email, and
  archiving it clearing Inbox from both copies. The test POP3 server never
  received a DELE.
- **Before connecting the real accounts:** a Gmail app password (two-step
  verification on) or OAuth (not implemented yet); the Cloud86 POP3 host;
  check how much is still on each POP3 server. Then the live switch-over.

**Live switch-over (2026-12-06).** Done with the user's go: `archive:init`
on the real profile (22,821 messages from 22,919 Thunderbird copies), index
rebuilt, Gmail backfill (27,094 messages, 6.0 GB, ~2 h), xs4all and KuK
POP3 connected (their servers were nearly empty: Thunderbird deletes xs4all
mail after downloading, Gmail emptied KuK). The server runs at logon
(`npm run autostart`), and `npm run index:rebuild` makes `archive/` +
`config.js` a complete backup.

**Old attachment blob store deleted (2026-12-06).** `attachments/` (4,905
files, 822 MB from the July version) was unused since attachments are read
from the stored message on demand. Before deleting it, every archived
Thunderbird copy was parsed: all 4,905 files' SHA-256 matched an attachment
in the archive. The `attachmentsDir` setting and
`verifyAttachmentRetrieval.js` (its only user) were removed with it.

**Sending (KuK only, via Cloud86).** A source with `identity` and `smtp`
in the config can send (`backend/jmap/submission.js`); only KuK has them,
so Bulwark offers one sender address. SMTP login is the source's own user
and stored password (Cloud86: the KuK domain, port 465, SSL).
- Drafts are NOT archived: Bulwark autosaves a new version every few
  seconds and discards the old one, and the archive never forgets. They live
  in `drafts/` (`draftStore.js`, one `.eml` + `.json` each, plus
  `drafts/uploads/` for attachments) and are really deleted when discarded
  or sent. They survive a server restart.
- `compose.js` builds the message from Bulwark's JMAP object with
  nodemailer's composer (text, HTML, attachments, inline images, reply
  headers). The draft bytes keep Bcc; what goes out over SMTP is the same
  message without the Bcc header, Bcc recipients only in the envelope.
- On success the exact draft bytes are archived in `kuk/<year>.mbox`
  (indexed, `$seen`, labels `Sent` + `kuk/Sent`), so the email keeps its
  id and moves from Drafts to Sent. The JMAP side follows RFC 8621:
  `EmailSubmission/set` with `onSuccessUpdateEmail` and the implicit
  `Email/set` response, creation ids across calls (`#c`), deliveryStatus
  per recipient, `invalidRecipients` / `forbiddenFrom` /
  `forbiddenToSend` errors (the draft stays). Mail is sent immediately:
  no scheduled or undoable sending.
- Sending and the ingest/fetch tick share one lock (`archiveLock.js`), so
  they never append to the archive or write the index at the same time.
- Tested on the scratch copy against a local test SMTP server (29 checks:
  upload, autosave, envelope and Bcc, attachment bytes, archived copy and
  labels, same id, search, rejected recipient, wrong From, discard), by
  writing and sending a message in Bulwark itself, and a draft surviving a
  restart. A real test message through Cloud86 arrived in Gmail
  (2026-12-06).

**Main mailboxes; Gmail stays the primary client (2026-12-07).** Gmail
has been the user's main client for years and stays it; the archive is
archive-only, except KuK, which is read and sent from Bulwark (Gmail's
Gmailify ends, so KuK mail no longer reaches Gmail). xs4all is fetched
read-only; its active contacts all moved to Gmail.
- Bulwark's own mailboxes are the top-level labels (Inbox, Sent, Trash,
  Archive, Drafts). Every account's labels sit under a prefix:
  `thunderbird/` (new setting `thunderbirdLabelPrefix`), `gmail/`,
  `kuk/`, `xs4all/`.
- `mainMailboxes` maps account labels to a top-level twin
  (`gmail/Inbox` -> Inbox, `gmail/Sent` -> Sent, `gmail/Trash` -> Trash,
  `gmail/All Mail` -> Archive, `kuk/Inbox`, `xs4all/Inbox` and
  `thunderbird/Inbox` -> Inbox). When ingest or a fetch adds such a label
  the twin is added; when it removes it (a Thunderbird move, a Gmail label
  change) the twin goes too, unless another label still maps to it.
  Client changes never touch twins; recipient rules add no twin (mail
  Gmail had archived for the KuK address doesn't belong in the Inbox).
- **Gmail label sync** (`gmailLabelSync.js`, `labelSyncDays: 60`): every
  fetch run re-reads the labels of Gmail mail up to 60 days old (by
  INTERNALDATE) and makes the message's `gmail/...` labels match, twins
  following. Gone from Gmail inside the window (deleted forever, or marked
  as spam) -> only `gmail/Deleted`. Older mail is frozen. 60 days covers
  Gmail's 30-day Trash purge. Nothing is ever written to Gmail.
- **Gmail's verdict covers every copy** (2026-12-09): mail for xs4all
  reaches the archive twice, over xs4all POP3 and through Gmail, with
  different bytes and so two hashes, and POP3 never says it was deleted.
  A Hackster newsletter deleted in Gmail stayed in Bulwark's Inbox through
  the POP3 copy and through `xs4all/Inbox`, the recipient label on Gmail's
  own copy. Now, when Gmail's copy is not in Gmail's inbox, every recent
  copy with the same Message-ID (any source, Gmail's own included) loses
  its account inbox labels (`xs4all/Inbox`, `kuk/Inbox`,
  `thunderbird/Inbox`) and with them Inbox. A copy from another source
  that just left the inbox goes to the mailbox Gmail's copy is in (Trash
  or Archive), and to Trash when Gmail trashes or deletes its copy this
  run. Only at that moment, so a copy moved back in Bulwark stays put.
  Labels only, recent mail only; KuK mail Gmail also collects follows
  Gmail too. A dry count before going live: the first run changes 4
  labels, and only the 2 Hackster copies leave the Inbox.
- **Read/starred sync** (2026-12-07): in the same window, `$seen` (Seen)
  and `$flagged` (Flagged or the Starred label) follow Gmail. A keyword
  changes only when Gmail's state differs from what the previous run saw
  there (`label_sync.json` keeps it; the first time, the state at fetch
  from `source_flags.csv`), so marking something in Bulwark sticks until
  it changes in Gmail again. Applied inside the JMAP server
  (`applySourceKeywords`), which owns `keywords.csv`, as client
  overrides; a CLI `npm run fetch` leaves keywords for the server's next
  run.
- Switch-over: `migrateMainMailboxes.js` (dry run by default) moves every
  label Thunderbird put on a message under `thunderbird/` (22,848 on the
  live archive) and adds the Gmail twins (27,134); a client-set Archive or
  Sent stays. It writes label events (source `migration`) after copying
  `label_events.csv`; undoing is putting that copy back.
- Tested end to end on a scratch archive with a Gmail-like test server:
  migration, Gmail archive / trash / relabel / delete-forever / new mail,
  frozen old mail, Thunderbird arrival and move, and Bulwark's mailbox tree
  over JMAP.

**Conversation threads (2026-12-07).** `backend/jmap/threading.js`, Gmail
style: two messages share a thread when one refers to the other
(In-Reply-To / References) and their subjects match once Re:/Fwd:/Antw:/
AW:/[list] prefixes are stripped. A changed subject starts a new
conversation; equal subjects without a link stay apart; replies to a
message the archive doesn't have still join (union-find over
(Message-ID, subject) nodes). At most 100 emails per thread, like Gmail.
- Built at server start from the archived headers (no index change);
  thread id = "T" + the oldest email's id, so single-email threads keep
  their old ids. While the server runs an email's thread never changes
  (threadId is immutable in JMAP): new mail joins the thread it replies to,
  and a link between two existing threads merges them at the next start.
  Drafts thread with what they reply to; a sent draft keeps its thread.
- JMAP: `Thread/get` returns the visible emails oldest first,
  `Thread/changes`, `totalThreads`/`unreadThreads` per mailbox,
  `Email/query` `collapseThreads` and the `inThread` filter. Bulwark
  groups its list by `threadId` and opens a conversation view.

**Portable secrets (2026-12-07).** Passwords moved from Windows DPAPI
files to the operating system's password store via `@napi-rs/keyring`
(Windows Credential Manager, macOS Keychain, Linux Secret Service; a
prebuilt native binary, no install script): service `secretsService`
('mail-archive'), account = the secret's name. It works the same on every
OS; like DPAPI it stays per user and per machine, so a new computer means
entering the passwords again (chosen over a passphrase-encrypted file,
which would need the passphrase at every unattended start). The JMAP login
can use `jmapPasswordSecret` too. `npm run secret -- migrate` moves the old
`secrets/*.dpapi` files over (read back and compared, then renamed to
`.dpapi.migrated`); until then they are still read as a fallback. Input
for `set` is hidden (stars) on a terminal.

**Recent mail and deleting for good (2026-12-07).** The user wants mail
deleted in Gmail during the recent period gone from the archive too (it
used to be kept, labelled `gmail/Deleted`), and year files that are never
rewritten. So new mail of every source -- Thunderbird, Gmail, xs4all,
KuK, KuK's sent copies -- goes to `archive/<source>/recent.mbox` with its
own `recent.csv` (same columns as `catalog.csv`), not to the year file;
archive:init and a fetcher's first full download still write year files.
`loadCatalogEntries()` returns `catalog.csv` plus every `recent.csv`, so
readers (JMAP view, rebuild, verify, hidden mail) see one catalog.
- Purge (`backend/fetch/recentMail.js`, after each fetch run): a Gmail
  message in `recent.mbox` carrying `gmail/Deleted` (gone from Gmail: Trash
  emptied -- by the user or Gmail's 30-day purge -- deleted forever, or
  marked as spam) is cut out of `recent.mbox`, its index rows are deleted
  and `purged.csv` logs the content hash (nothing else). Gmail's copy only:
  a Thunderbird or POP3 copy with other bytes stays, with its own labels;
  when the very same bytes also came from another source (label events
  from that source), nothing is removed (`recent.json` `keptDeleted`).
  Mail in Gmail's Trash stays in Bulwark's Trash until Gmail purges it.
- Thunderbird and Bulwark (2026-12-07, the user: "recent mail is hot, with
  real deletes; archived mail just gets a delete status in the CSV but is
  immutable" -- the 80/20 rule for hot mail). Thunderbird: the user
  downloads xs4all with it and deletes what isn't worth keeping right
  away, so a message gone from every Thunderbird folder (Trash emptied, the
  folder compacted: TB_DELETED_LABEL) is purged from
  `thunderbird/recent.mbox`, same rules as Gmail. `recordDisappearances`
  now puts that label on Thunderbird's own copy (it used to take the first
  copy with the Message-ID, which could be Gmail's). Bulwark: Email/set
  destroy (Empty Trash, delete forever) still adds HIDDEN_LABEL at once;
  the next fetch run then purges every copy in any `recent.mbox`, whatever
  the source, and copies in year files stay hidden (`npm run hidden --
  unhide` works for those only). The POP3 accounts follow no deletion
  signal of their own: KuK is deleted in Bulwark, xs4all in Thunderbird.
- **POP3 delete after archive (2026-12-10).** The user's choice:
  - xs4all: the archive's own fetch is off (`enabled: false`; on again
    since 2026-12-24, without deleting). Thunderbird
    downloads xs4all mail and deletes 90% of it at once; the archive picks
    up what Thunderbird keeps. Cleanup and junk mail have to be sorted out
    before the Thunderbird route can be turned off. xs4all is never
    answered.
  - KuK (answered from Bulwark): `deleteAfterArchive: true` (off again
    since 2026-12-24, see "The archive puts KuK and xs4all mail into
    Gmail"). At the end of
    each run, every message on the server whose UIDL was fetched and whose
    content hash is in the archive (catalog or a recent catalog, written
    with fsync) or in `purged.csv` gets `DELE`. The server removes them at
    `QUIT`, so a broken connection deletes nothing, and a message that is
    not safely archived stays. The KuK server held 0 messages when this was
    switched on, so there was no backlog. Tested with a fake POP3 server:
    no flag, no DELE; with it, only archived or purged messages.
- **Where mail is sorted and deleted (2026-12-13).** The user's rule:
  while Gmailify works, Gmail is the authority for hot deletes (see
  "Gmail's verdict covers every copy"). Mail of xs4all or KuK that does
  not land in Gmail is sorted in Thunderbird when that account is
  downloaded with delete-after-POP, and in Bulwark when it is left on the
  server. All three signals already exist (Gmail gone or trashed,
  Thunderbird deleted and compacted, Bulwark delete forever), so the
  "xs4all cleanup and junk mail" item needed no new code: xs4all stays
  sorted in Thunderbird. Junk filtering has to move into the archive only
  when the Thunderbird route is dropped.
- **The archive puts KuK and xs4all mail into Gmail (planned 2026-12-23,
  built and switched on 2026-12-24).** The user's
  choice, so Gmail stays the inbox and the authority for deletes. The archive fetches KuK and xs4all
  over POP3 as now (xs4all fetch turned back on) and, once a message is
  safely archived, imports it into Gmail with the Gmail API
  (`users.messages.import`): original bytes and headers, a `kuk` or
  `xs4all` label, and Gmail's spam filter applied (not `neverMarkSpam`),
  which should take care of most xs4all junk mail and let the Thunderbird
  route go. The import does no SPF check, so some spoofed spam may pass.
  Gmail's copy comes back through the Gmail fetch as a second copy, as it
  does with Gmailify today, so the recipient labels and "Gmail's verdict
  covers every copy" work unchanged. Needs a Google OAuth client with the
  `gmail.insert` scope, plus `gmail.labels` to create the labels; this is
  the one exception to "the archive never writes to Gmail" (it adds mail,
  it never deletes). Rejected: IMAP APPEND
  with the existing login (skips most of Gmail's spam scanning) and
  forwarding by mail (can break the senders' SPF/DMARC, so Gmail may mark
  it spam or reject it; Google does suggest forwarding at the provider,
  which also works with the laptop off, so it is the fallback). Known cost:
  mail reaches Gmail only while the laptop is on (fetch every 5 minutes),
  where Gmailify ran at Google all the time. Replying as KuK from Gmail
  uses Gmail's "Send mail as" over Cloud86 SMTP, which is separate from
  Gmailify; Google's help page names no end date for it.
  - Checked in Google's documentation (2026-12-24): existing users can use
    Gmailify "until January 2027"; checking other accounts over POP ends
    too. A Google login expires after 7 days while the Google project is in
    "Testing" status, and after a Gmail password change; the import then
    logs an error on every fetch run until `npm run gmail:login` is run
    again. Mail stays in the archive meanwhile and is imported afterwards.
  - Built as `gmailImport.js` and `gmailAuth.js`; `config.gmailImport`
    (`enabled`, `since`, `labels`). `npm run gmail:import` lists what would
    be imported; `-- --message <id>` imports one, also while switched off.
  - Switched on before Gmailify stops, as a backup (user, 2026-12-24):
    `minAgeHours: 6` imports a mail only when it is 6 hours old and still
    not in Gmail, so Gmailify gets it first when it works. Right before an
    import the archive looks the Message-ID up in Gmail over IMAP
    (read-only; All Mail, Spam and Trash), so mail Gmailify put in Spam is
    not delivered twice; it is logged as `present`.
  - xs4all: its own fetch is on again since 2026-12-24, without deleting on
    the server. Gmail had received no xs4all mail since 2026-12-10 or
    earlier, and Thunderbird had not been opened since that day, so 26
    mails were only on the xs4all server. Thunderbird still downloads and
    deletes them when it is opened (it did so minutes later), so what it
    downloaded is imported too (`thunderbird: 'xs4all'`): received mail
    still in a Thunderbird folder after 6 hours. Mail deleted in
    Thunderbird before that never goes to Gmail.
  - Tested on the real Gmail (2026-12-24) with ten KuK mails: all in the
    Inbox, unread, with the `kuk` label, on their original date. The first
    one was followed back into the archive: Gmail's copy has other bytes
    and so its own hash, and Bulwark shows the two copies as one mail. The
    first automatic run imported 24 xs4all mails: 23 in the Inbox, 1 in
    Spam (a stranger's "hoping to connect"), so the spam filter works.
  - Labels in Gmail (user, 2026-12-24): the live config uses the labels
    Gmailify made, whose names are the full KuK and xs4all addresses, so
    imported mail joins the older mail there. The short `kuk` and
    `xs4all` labels of the first imports are gone from Gmail; the ten KuK
    and 24 xs4all mails above were imported with those. A name in
    `gmailImport.labels` must match Gmail's exactly: the import creates a
    label it can't find. It can't relabel mail that is already in Gmail
    (no scope for that), so that is done by hand in Gmail.
  - Mail Gmail puts in Spam stays in Bulwark's Inbox: the archive does not
    fetch Gmail's Spam. Gmail's answer to an import holds no labels, so the
    `gmail_labels` column in `gmail_import.csv` stays empty and the log
    can't show what went to Spam.
  - An imported mail deleted for good in Gmail: Gmail's copy is purged, the
    archive's own POP3 copy only moves to Trash.
  - `deleteAfterArchive` and Gmailify don't go together: the archive took
    KuK mail off the server before Gmailify collected it, so from
    2026-12-10 to 2026-12-21 ten KuK mails reached only the archive. They
    are the ten imported above. The delete is off since 2026-12-24.
  - To do when Gmailify stops: `minAgeHours: 0` and KuK
    `deleteAfterArchive: true`, then restart the server, and stop
    Thunderbird from downloading xs4all.
- Monthly move: on the first fetch run of a month, mail that arrived before
  the recent period (envelope date: Thunderbird's delivery time, Gmail's
  INTERNALDATE, the POP3 fetch time; `recentDays`, for Gmail
  `labelSyncDays`, default 60) is appended to the current year's file
  (Thunderbird: the top-level one) and committed in `catalog.csv`, then cut
  from `recent.mbox`. So a year file holds mail by the month it went cold:
  `2027.mbox` starts with November/December 2026 mail. `recent.json`
  `lastMove` remembers the month.
- Crash safety: a rewrite writes `recent.mbox.tmp` and `recent.csv.tmp`
  (read back and hash-checked), then a `recent.swap` marker, then renames
  both; `openArchive()` finishes a marked rewrite and discards an unmarked
  one. A move interrupted between the year-file commit and the rewrite
  leaves the message in both catalogs: the year file's copy wins and the
  next run drops the recent one (verify reports it meanwhile). Appends to
  `recent.mbox` are committed by `recent.csv` exactly as year files are by
  `catalog.csv` (an uncommitted tail is truncated).
- The JMAP server follows a rewrite synchronously (`onArchiveRewrite` ->
  `syncLocations`): purged emails are destroyed for the client, the rest
  read from their new offsets. `syncFromArchive` now diffs by content hash
  instead of assuming `catalog.csv` only grows.
- Switch-over: `migrateRecentMbox.js` (dry run by default; `--apply` with
  the server stopped) splits each source's current-year file once: mail
  gone from Gmail (Gmail-only bytes) deleted, recent mail (envelope date,
  or seen by the last Gmail label sync) to `recent.mbox`, the rest stays.
  Live dry run: Thunderbird 201 of 502 to recent; Gmail 457 to recent and
  378 deleted of 2,214; xs4all and KuK 1 each. The previous year files and
  `catalog.csv` are kept as `*.pre-recent-<time>` (they hold the deleted
  mail: delete them once verify is clean).
- Tested end to end on a scratch archive with a Gmail-like test server
  (`recent_mbox_test.js`, 56 checks): switch-over, new mail, Gmail delete
  forever, Trash then purge, live monthly move for Gmail and Thunderbird
  with bodies still readable under the running server, index cleanup,
  interrupted rewrite and move, delete forever in Bulwark (recent: deleted;
  year file: hidden), Thunderbird deletes (recent: deleted; 2004 file:
  labelled). The earlier suites and the send test pass.

**Backup cost of the CSV files (2026-12-08): left as they are.** A
`backup.cmd` run copies about 220 MB: `gmail/recent.mbox` (~200 MB, new
Gmail mail), `label_events.csv` (~13 MB, appended by the Gmail label sync),
`sources/gmail/seen.csv` and `source_flags.csv` (a few MB, rewritten each
fetch) and seven tiny `state.json`/`recent.json` files (rewritten even when
unchanged). The year files and `catalog.csv` are copied only after the
monthly move. Partitioning the CSVs would save about 15 MB per run, small
next to the mbox files and far better than Maildir's per-message block
waste, so the user decided to leave it. If it is ever done, the natural
split for `label_events.csv` follows the mail itself: one log for events
on recent mail (cut and moved with `recent.mbox`) and a stable one for
archived mail, which then only grows by the rare status change.

**CSV files stay plain, not `.csv.gz`/`.csv.zst` (2026-12-08).** Most of
each row is a 64-character hex content hash, which barely compresses, so the
CSVs would shrink only 2-3x (about 10 MB less per backup). Against that:
they would no longer open in a text editor (the archive is meant to stay
readable without special tools); `label_events.csv` is appended every few
minutes, and thousands of tiny gzip/zstd frames compress badly and need a
periodic full re-compress, which defeats an append-only log; and recovering
a torn tail after a crash becomes finding a broken frame instead of cutting
off a half line. If disk space ever matters, start with the snapshot files
that are rewritten whole (`seen.csv`, `source_flags.csv`): compressing
those on write has none of the append or recovery problems.

**Remote images in Bulwark: ask, with a whitelist (2026-12-08).** The
server used to give Bulwark `noThirdPartyTraffic: true`, which hard-blocks
remote images ("Je organisatie blokkeert inhoud van andere servers") with
no way to show them. Since #32 that is the config key
`bulwarkNoThirdPartyTraffic`, default `false`, so Bulwark's own Privacy
setting "Externe inhoud" applies (Altijd vragen / Altijd blokkeren /
Altijd toestaan). Gmail shows images without asking because it fetches them
through Google's image proxy, so the sender never sees your IP or when you
read the mail. Bulwark has no proxy: the browser fetches each image from
the sender's server, and a proxy in this server would not help, since it
runs on the same laptop. The user's choice: keep "Altijd vragen" and
whitelist the senders whose images should always load ("vertrouwde
afzenders").

**Bulwark settings live in the browser, not on the server (2026-12-08).**
Trusted senders, the external-content choice and every other Bulwark
setting are kept in the browser's local storage for localhost:8790
(`settings-storage`). Nothing goes over JMAP. So they exist in one browser
on one laptop only, are lost when that site's data is cleared, and are not
in `backup.cmd`'s copy. The "use the address book as trusted senders"
option needs JMAP Contacts, which this server doesn't offer. For now:
Instellingen -> Geavanceerd -> "Instellingen exporteren" to a file in
`archive\` puts them in the backup; "Instellingen importeren" restores them.

Full Bulwark Webmail (the Node.js/Next.js server build) would add settings
sync across browsers, plus sender favicons, web push and an admin console.
Not chosen: it is a second long-running server to autostart, update and
back up (its settings store lives outside `archive\`); favicons are
third-party traffic; this server already pushes over EventSource; and there
is one user on one laptop. If sync is ever wanted, the cheaper route is
probably this server answering Bulwark's own sync calls, which the Lite
bundle still contains: `GET /api/settings` (headers `x-settings-username`,
`x-settings-server`, answer `{settings}`) and `POST /api/settings`
(`{username, serverUrl, settings}`), stored as a JSON file in `archive\`.
That needs `settingsSyncEnabled: true` in the generated `/config.json`.
Untested: it is not known whether Lite honours that key, since its README
lists settings sync as server-only.

**List previews: 60 characters of signal (2026-12-09).** JMAP's
`Email.preview` may be 256 characters; the user wants a heads-up at a
glance, so `previewLength` defaults to 60, cut at a word with `…`. The
text is cleaned first (`previewSignal` in `jmapStore.js`): HTML entities
decoded; invisible padding (zero-width and similar characters newsletters
use to fill the preview) removed; HTML tags, `data:` images and image file
names removed; markdown links reduced to their text; bare and bracketed
URLs removed; newsletter boilerplate removed ("View in browser", "can't see
this email", "Bekijk online", "Webversie", "Klik hier", "Afmelden",
"Uitschrijven", "Unsubscribe", "Forwarded message" and the like); leftover
separators collapsed. Only the first 600 characters are cleaned, unless
that leaves fewer than 60, so the extra startup cost stays around 1.3 s
for 45k mails; the index query feeds 2000 characters of body text. Checked
on the last 60 Gmail messages: all clean. A message whose text part is only
"use an HTML client" gets an empty preview. PRs #35 and #36.

**The server restarts itself (2026-12-09).** On 2026-12-09 at about 10:54
the server exited with code 1, wrote nothing to the log first, and stayed
down: Task Scheduler's RestartCount only applies when the task fails to
start, not when the program exits later. `start-jmap.cmd` now loops: after
any exit it appends `[autostart] server exited with code N on <date>
<time>; restarting in 60 s` to `jmap-server.log` and starts the server
again. On a normal exit the server also logs `[server] exiting with code
N`. `npm run autostart -- stop` kills node and its parent cmd, so it still
ends the loop. Tested by killing node.exe: logged, back up in about a
minute. If the server can't start at all (port 8790 taken), it retries and
logs every minute. The cause of the 2026-12-09 exit is unknown; the next
exit line in the log is the clue. PR #37.

**The restart loop moved into Node (2026-12-10).** On 2026-12-09 at
18:58, after a laptop restart, Windows sent a Ctrl+C to the hidden
console. The server exited, and cmd stopped at "Terminate batch job
(Y/N)?", which nobody can answer: down all night. Now `start-jmap.cmd`
only runs `superviseJmap.js`, which ignores Ctrl+C and Ctrl+Break, starts
`jmapServer.js`, logs `[autostart] server exited with code N at <time>`
(and `Ctrl+C received`, `supervisor started`, a supervisor crash) and
restarts the server after 60 s. The supervisor writes `jmap-server.log`
itself: a cmd `>>` redirect locks the file (EBUSY). Tested live with a real
Ctrl+C sent to the hidden console (GenerateConsoleCtrlEvent): logged,
server back in a minute; `autostart stop` still ends everything. The
cause of the Ctrl+C is unknown. Exit code 3221225786 (0xC000013A) means
ended by Ctrl+C; 1073807364 (0x40010004) means ended by Windows shutdown or
logoff.

**Order of work.** 1) this record; 2) archive with copy-on-arrival,
initial import of all 26 years with folders as labels, `tb_changes.csv`;
3) Thunderbird trimming, tested on copies (original / trimmed / restored);
4) optional per-message compression; 5) Bulwark/JMAP spike. The live Inbox
is not touched until the user says so.

## Architecture

```
Thunderbird mbox files       Gmail (IMAP)       xs4all / KuK (POP3)
        |                         |                     |
  ingest (read only)              +------ fetch --------+  (deletes only KuK
        |                                   |               mail, once archived)
        v                                   v
archive/  <year>.mbox, <source>/<year>.mbox, catalog.csv,
          labels.csv, label_events.csv, keywords.csv, source_flags.csv
        |
        | @duckdb/node-api (Neo client)
        v
mail.duckdb  (search index; rebuildable from archive/)
        |
        v
JMAP server  backend/jmap/jmapServer.js  (127.0.0.1:8790, Basic auth)
        |  also serves the Bulwark Lite static files
        |  and sends KuK mail over Cloud86 SMTP
        v
Bulwark Lite in the browser
```

One process: DuckDB lets only one process open `mail.duckdb`, so the JMAP
server runs ingest and fetch itself every `ingestIntervalSeconds`, and
sending shares one lock with that tick (`archiveLock.js`). The CLI commands
that write the index (`ingest`, `fetch`, `index:rebuild`) need the server
stopped (`npm run autostart -- stop`).

## DuckDB schema

```sql
CREATE TABLE IF NOT EXISTS messages (
  message_id   VARCHAR PRIMARY KEY,
  mbox_file    VARCHAR NOT NULL,
  date_utc     TIMESTAMP,
  year         SMALLINT,
  month        TINYINT,
  from_addr    VARCHAR,
  to_addr      VARCHAR,
  subject      VARCHAR,
  body_text    VARCHAR,
  body_html    VARCHAR,
  has_attachments BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS attachments (
  message_id       VARCHAR NOT NULL,
  attachment_index SMALLINT NOT NULL,
  filename         VARCHAR,
  content_type     VARCHAR,
  size_bytes       BIGINT
);

CREATE TABLE IF NOT EXISTS ingest_state (
  mbox_path         VARCHAR PRIMARY KEY,
  last_offset        BIGINT NOT NULL,
  file_size_at_run   BIGINT NOT NULL,
  last_run_at        TIMESTAMP NOT NULL
);
```

`year`/`month` are plain columns; DuckDB prunes on them fine at this
volume. Where a message's bytes live is not in the index: the archive's
`catalog.csv` records each copy's file, offset and length, and message and
attachment content is read from there on demand. `attachments` has no FK
to `messages`: DuckDB blocks `ALTER TABLE ... DROP COLUMN` on a table with a
dependent FK, so consistency is kept by application code.

## Incremental ingestion of Thunderbird files

Ingest only reads Thunderbird's mbox files; it never writes them. For each
mbox file:

1. Read its `ingest_state` row (none → full run from offset 0).
2. Stat the file. Smaller than `file_size_at_run` → Thunderbird compacted
   it: **full rescan**.
3. Otherwise peek at `last_offset`: it must start a `From ` envelope line,
   or the file was rewritten without shrinking: **full rescan**.
4. Read from `last_offset` to EOF, split on `^From ` boundaries (mboxrd
   `>From ` unescaping; never naive-split), parse each new message.
5. Append any message the archive doesn't have yet (by content hash) to
   `archive/<year>.mbox`, add the folder's label, index it.
6. Save the new `last_offset` and `file_size_at_run`.

A file written to within `ingestSettleSeconds` may be mid-write: its newest
message waits for the next run.

**Full rescan**: parse every message again; the content hash makes it
idempotent. The per-file location shards in `locations/` (message ids per
Thunderbird file) are compared with the rescan: a message gone from a
folder but present in another was moved (label follows), one gone
everywhere was deleted in Thunderbird (it keeps its folder labels and
gets `:thunderbird-deleted`; the archive keeps it).

Boundary splitting is hand-rolled in `mboxParser.js` (byte-exact offsets
are needed); header/MIME/attachment parsing is left to `mailparser`.

## Backend

- Node.js, `@duckdb/node-api` 2.0.1-r.1 (the Neo client, DuckDB 2.0; pinned
  exactly), one DuckDB instance per process (`duckdbClient.js`). An index written by DuckDB 1.5
  opens as-is; it is rebuildable from the archive anyway (`npm run
  index:rebuild`).
- `backend/ingest/`: the archive (`archiveStore.js`, `labelStore.js`,
  `archiveLock.js`), Thunderbird ingest (`runIngest.js`, `mboxParser.js`,
  `ingestState.js`, `locationIndex.js`, `discoverMboxFiles.js`), first
  import (`archiveInit.js`), `verifyArchive.js`, `rebuildIndex.js`,
  `hiddenMail.js`, `migrateMainMailboxes.js` (one-off).
- `backend/fetch/`: Gmail over IMAP (`imapSource.js`, labels from
  `X-GM-LABELS`; `gmailLabelSync.js` follows Gmail's label changes on
  recent mail) and POP3 (`pop3Client.js`, `pop3Source.js`), per-source
  state (`sourceState.js`), secrets in the system password store
  (`secrets.js`),
  `recipientLabels` (`arrivals.js`). Never changes anything on a server;
  deletes only POP3 mail of a source with `deleteAfterArchive` (KuK) once
  it is archived.
- `backend/jmap/`: the JMAP server (RFC 8620/8621: Mailbox, Email, Thread,
  SearchSnippet, Identity, EmailSubmission, blob upload/download), its
  in-memory view of labels and keywords (`jmapStore.js`), drafts
  (`draftStore.js`, in `drafts/`, not archived), message building
  (`compose.js`) and sending (`submission.js`), and the logon task
  (`autostart.js`, `start-jmap.cmd`).

## Conventions to follow (standing preferences)

- Node.js throughout, no Python.
- File extensions always `.js`, never `.mjs`/`.cjs`.
- Semicolons always, single quotes, no inline exports — collect exports at
  bottom of file.
- `eslint-config-airbnb-extended` as the ESLint config.
- No positional `ORDER BY` in any generated SQL — always named columns.
- `cmd`, not PowerShell/bash, for any Windows-side commands in scripts/docs.
- Never delete mail on a server, except KuK POP3 mail once it is archived
  (`deleteAfterArchive`, the user's choice of 2026-12-10); never write to
  the Thunderbird profile.

## File layout

```
mail-archive/
  backend/
    config.js              # gitignored: real paths, logins, sources
    config.example.js       # committed template
    configLoader.js
    duckdbClient.js         # Neo client, schema
    ingest/                 # archive, Thunderbird ingest, rebuild, verify
    fetch/                  # Gmail IMAP, POP3, secrets
    jmap/                   # JMAP server, sending, drafts, autostart
  archive/                  # gitignored: THE archive -- back this up
  locations/                # gitignored: per-Thunderbird-file message ids
  drafts/                   # gitignored: unsent drafts + uploads
  bulwark-lite/             # gitignored: Bulwark Lite release
  mail.duckdb               # gitignored: the index
  jmap-server.log           # gitignored: autostart server output
  eslint.config.js
  CONTEXT.md                # this file
```

## Running it

```cmd
npm install
npm run secret -- set <name>
npm run autostart -- install
```

`backend/config.js` must exist first (copy `config.example.js`). A fresh
setup runs `npm run archive:init` and `npm run index:rebuild -- --replace`
before starting the server. See README.md for all commands.
