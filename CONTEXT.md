# Mail Archive Project — CONTEXT / Handover Plan

## Goal

Browse years of archived POP3 mail (currently living in Thunderbird mbox files)
through a custom frontend, without ever loading Thunderbird again for old mail.
The mbox files stay as the source of truth. A DuckDB database is a queryable,
rebuildable derived index. Ingestion is incremental: only new messages appended
since the last run are parsed, with a safe fallback for the rare case Thunderbird
compacts a file.

## Status

Backend scaffolded and the full real archive has been ingested (2026-07-23):

- `backend/ingest/discoverMboxFiles.js`, `mboxParser.js`, `ingestState.js`,
  `attachmentStore.js`, `runIngest.js` — implemented and working.
- `backend/duckdbClient.js`, `queries.js`, `server.js` — implemented and
  working (verified over a real websocket round trip).
- `eslint.config.js` — flat config wired to `eslint-config-airbnb-extended`;
  `backend/` lints clean.
- `npm run ingest` has been run against the full real archive (27 mbox
  files, all `.sbd` subfolders included): **21,387 messages**, **6,409
  attachments** (822 MB deduped on disk), spanning 2000–2026. 2 messages
  have no parseable `date_utc` (see the date-fallback bug below — one has
  a genuinely ambiguous timezone abbreviation, one is missing a `Date:`
  header entirely).
- Fixed during that first full run: `mailparser`'s `from`/`to` fields come
  back as an *array* of AddressObjects (not a single one) when a header
  repeats — real in mail this old — and DuckDB's VARCHAR binder throws on
  `undefined` (only accepts `string`/`null`). Fixed in `mboxParser.js`
  (`addressText()` helper) plus a defensive `orNull()` normalization in
  `runIngest.js`'s `insertMessage` so the next unforeseen field shape fails
  soft instead of crashing the run. The crash-safety of the incremental
  design held up as intended: the run resumed cleanly from the last
  fully-committed file, no data loss or duplication.
- Frontend (`frontend/src/index.md`) verified working in a real browser
  against the full real archive: folder select, search box, and results
  table all render and query correctly. One bug fixed to get there: an
  explicit `import {Inputs} from "npm:@observablehq/inputs"` shadowed
  Framework's automatically-injected `Inputs` global with something that
  resolved to `undefined`, breaking every `Inputs.*` call. Framework
  provides `Inputs` (and `d3`, `Plot`, etc.) to every cell without an
  import — removed the import rather than fixing it. (Note: this session's
  own sandboxed Browser pane tool can't composite frames, so Framework's
  `requestAnimationFrame`-driven runtime never ticks there regardless of
  page content — that's a tooling limitation of this session, unrelated to
  the bug above, and doesn't affect a normal browser.)
- Message detail pane, date-range filter, and attachments-only toggle:
  wired up and confirmed working. Results and attachments tables are
  bounded to a max-height scrollable container (sticky header) instead of
  growing unbounded. HTML-only messages render inside a sandboxed
  `<iframe sandbox="" srcdoc=...>` — verified directly (real htl, real DOM)
  that a script injected into `srcdoc` cannot execute or touch the parent
  page, which matters given 20+ years of archived mail could contain old
  malicious HTML. Remote images inside that frame are not blocked; doing
  so would need an explicit CSP and wasn't asked for.
- **Silent wrong-date bug, found and fixed**: `mailparser` returns
  `new Date()` (parse time, not message time) for a `Date:` header it
  can't parse, instead of failing — indistinguishable from a real date
  unless you know to look for it. Caught because a 20+-year-old message's
  Date header can never legitimately land within seconds of "whenever
  ingest happened to run." Confirmed against a real header in this
  archive: `"Tue, 10 Jul 2001 16:30:07 C -0500"` — a stray token from a
  broken sender mailer, affecting multiple unrelated senders/gateways in
  this archive identically. `mboxParser.js` now has two narrow,
  independently-verified repairs (the stray-token pattern above, and
  spelled-out US timezone names like "Pacific Daylight Time," which
  resolve DST unambiguously by name); anything else stays `null` rather
  than guessed. Applied retroactively to the already-ingested database via
  a one-off targeted re-parse-and-`UPDATE` (not a full re-ingest) — see
  git history for the fix scripts used, not kept in the repo.

### Resolved open decisions (were flagged for Claude Code, now checked)

- **Mbox source paths**: confirmed via the actual Thunderbird profile on
  this machine. The POP3 account is `pop.xs4all.nl`, profile
  `y8cfewr6.slt`, root:
  `%APPDATA%\Thunderbird\Profiles\y8cfewr6.slt\Mail\pop.xs4all.nl`.
  This is a nested folder tree (Thunderbird's `<name>.sbd` convention for
  subfolders — e.g. `AA.sbd/Sioen`, `Privé.sbd/Bruiloft`), not a flat list,
  so `discoverMboxFiles.js` walks it recursively rather than hardcoding
  file names. The old `ImapMail/imap.googlemail.com` account under the same
  profile is empty/unused and is not part of this project's scope.
- **Config vs. secrets**: the real mbox root path embeds the ISP domain and
  the OS username, so it lives in `backend/config.js` (gitignored), not in
  the repo. `backend/config.example.js` is the committed template.

## Dynamic mbox partitioning + on-demand retrieval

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
Plan-subagent stress-test against the live profile) — see
`C:\Users\Sandra\.claude\plans\curried-greeting-spindle.md` for the complete
plan with all reasoning. Summary of the decisions:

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
- **Not adopted:** Quack (beta extension, no documented Node client, and
  one Node process can own `mail.duckdb` anyway); DuckLake inlining (built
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
closes it's sealed.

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
    indexed.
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
was the real mail client: it pulled xs4all and Cloud86 (krachtuitkwetsbaarheid.nl)
over POP3, and Thunderbird was only a backup of xs4all. Google is ending
Gmailify / "check mail from other accounts", so this project takes over the
fetching and Bulwark becomes the primary client. No phone access needed.
Planned order: (1) IMAP fetcher + Gmail backfill, (2) POP3 fetcher for xs4all
and Cloud86, (3) merge duplicate copies in the client, then sending from
Bulwark. Steps 1-3 are done:

- **Fetchers (`backend/fetch/`).** IMAP via `imapflow`; for Gmail only All
  Mail + Trash (+ Spam with `includeSpam`) are downloaded and Gmail's labels
  come with each message (`X-GM-LABELS`), so nothing downloads twice. POP3
  via a small dependency-free client that has no `DELE`. Both are read-only
  on the server (EXAMINE + BODY.PEEK; POP3 never deletes). Shared storing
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
  `passwordSecret`. Never in the config.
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
and stored password (Cloud86: `krachtuitkwetsbaarheid.nl`, port 465, SSL).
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
  restart. Not yet sent through Cloud86 for real.

**Order of work.** 1) this record; 2) archive with copy-on-arrival,
initial import of all 26 years with folders as labels, `tb_changes.csv`;
3) Thunderbird trimming, tested on copies (original / trimmed / restored);
4) optional per-message compression; 5) Bulwark/JMAP spike. The live Inbox
is not touched until the user says so.

## Architecture (Gutenberg/Semantic split)

```
mbox files (Gutenberg: physical, append-mostly)
      |
      | incremental parser (Node.js)
      v
DuckDB file: mail.duckdb (Semantic: queryable index)
      |
      | @duckdb/node-api (Neo client) — NOT the legacy duckdb node bindings
      v
Node.js backend process (Express or plain http, ws for the socket)
      |
      | WebSocket, named-query protocol (no raw SQL from client)
      v
Observable Framework page (Observable Inputs / Forms for filters)
      browser — talks to the backend over ws://localhost:<port>
```

No DuckDB-WASM here — this is local, single-user, native DuckDB, same reasoning
as the earlier "socket instead of WASM" decision: full extension support, all
cores/memory, no need to ship data into the browser.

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

`year`/`month` are plain columns, not physical Hive partitions — DuckDB prunes
on them fine at this data volume without needing separate Parquet files. If a
portable export is wanted later, add a one-off `COPY messages TO 'archive/'
(FORMAT PARQUET, PARTITION_BY (year, month))` step — not required for v1.

`byte_offset`/`byte_length` (where a message's bytes currently live) are
**not** in this schema — they live in the per-mbox-file location shards (see
"Dynamic mbox partitioning" above), since a message's physical location
changes on partitioning/compaction while its DuckDB row doesn't need to.
`attachments` has no `blob_path`/foreign key: attachment content is fetched
on demand by re-parsing the parent message's raw bytes
(`messageLocator.js`), and the FK to `messages` was removed because DuckDB
blocks `ALTER TABLE ... DROP COLUMN` on a table with a dependent FK —
`message_id` consistency is maintained by application code, not the
database.

## Incremental ingestion algorithm

For each configured mbox file:

1. Read `ingest_state` row for this path (if none, treat as first full run,
   `last_offset = 0`).
2. Stat the file. If `current_size < file_size_at_run` → file was compacted or
   replaced. Go to **compaction fallback**.
3. Otherwise, peek the bytes at `last_offset` — confirm they start a `From `
   envelope line. If not → compaction happened without shrinking below the old
   size (rare but possible). Go to **compaction fallback**.
4. Read from `last_offset` to EOF, split on `^From ` boundaries (careful:
   body lines are `>From `-escaped by mbox convention — do not naive-split),
   parse each new message.
5. For each parsed message: `INSERT ... ON CONFLICT (message_id) DO NOTHING`
   (defends against any edge-case double-processing).
6. Update `ingest_state` with new `last_offset` (= new EOF) and
   `file_size_at_run`.

**Compaction fallback:** full scan of the mbox from offset 0, parse every
message, `INSERT ... ON CONFLICT (message_id) DO NOTHING` against the existing
table (Message-ID is the natural dedup key — falls back to a synthetic
`<sha256(raw bytes)@local-synthetic>` id for the rare pre-2000-era message
that lacks one, so the PRIMARY KEY constraint always has something to key
on; content-hashed rather than position-based so the id stays stable if the
message is later physically relocated — see "Dynamic mbox partitioning"
above). Slower, but only triggers when compaction is detected, not on every
run. Location shards are upserted unconditionally on every full rescan
(compaction fallback or partition rewrite), never conditionally on whether
the `INSERT` itself was a no-op — otherwise a relocated message keeps a
stale byte offset forever.

Message boundary splitting and RFC822/MIME parsing are deliberately split:
`backend/ingest/mboxParser.js` hand-rolls only the bespoke part (byte-exact
`From `-line boundaries + mboxrd `>From ` unescaping, both needed for the
offset math above); actual header/MIME/attachment parsing is delegated to
`mailparser` rather than hand-rolled, since charset/encoding/multipart
handling is a solved problem where a hand-rolled version risks silent data
corruption on old mail.

## Backend

- Node.js, `@duckdb/node-api` (the Neo client) — do not use the older
  `duckdb` npm package's callback-style API.
- One persistent DuckDB connection, opened against `mail.duckdb` on startup.
- No raw SQL accepted from the frontend. Instead, a small named-query map —
  same pattern as the existing `routeMap.js` / `procedureMap.js` split from
  the Oracle middleware project: query *names* and *params* come over the
  wire, the actual SQL text lives server-side only.

Named queries implemented in `backend/queries.js`:
  - `messagesByDateRange(from, to, folder?, searchText?)`
  - `messageById(messageId)` — full body + attachment list
  - `folderSummary()` — counts per year/month for the sidebar
  - `attachmentsForMessage(messageId)`

- WebSocket layer (`ws` package): client sends
  `{ type: 'query', name: 'messagesByDateRange', params: {...} }`, server
  replies `{ type: 'result', name, rows }` or `{ type: 'error', message }`.
  A `{ type: 'ingest' }` message triggers `runIngest()` and replies
  `{ type: 'ingest_complete' }`.
- DuckDB rows can carry `BigInt` (e.g. `COUNT(*)`); the server's JSON
  serialization has a replacer that downcasts `bigint` to `number` — plain
  `JSON.stringify` throws on `BigInt` otherwise.

## Frontend

`frontend/src/index.md` implements and has verified working (real browser,
full archive) everything from the original plan except the optional
ingest-notification item: a WebSocket connection opened on load, a folder
select, a free-text search box, From/To date filters, an attachments-only
toggle, a results table, and a message detail pane (click a row → full
body + an attachments table via `messageById`).

The results table and the detail pane's attachment list are hand-built
HTML tables (`html` template literals), not `Inputs.table` — its
checkbox-based single-selection didn't reliably update across row
switches, so selection state is a `Mutable` set directly from each row's
click handler instead (see the `Mutable` gotcha noted above).

Not done, low priority: reusing the manifest-poll instinct from the Oracle
project for "new mail ingested" notifications — was explicitly "skip
unless useful," and the websocket already supports pushing an
`ingest_complete` event instead of polling if this is ever wanted.

## Conventions to follow (standing preferences)

- Node.js throughout, no Python.
- File extensions always `.js`, never `.mjs`/`.cjs`.
- Semicolons always, single quotes, no inline exports — collect exports at
  bottom of file.
- `eslint-config-airbnb-extended` as the ESLint config.
- No positional `ORDER BY` in any generated SQL — always named columns.
- `cmd`, not PowerShell/bash, for any Windows-side commands in scripts/docs.

## File layout

```
mail-archive/
  backend/
    server.js              # ws + http bootstrap
    duckdbClient.js         # Neo client connection, schema init
    queries.js              # named-query map (routeMap-equivalent)
    config.js               # gitignored — real local mbox/db paths
    config.example.js       # committed template
    ingest/
      discoverMboxFiles.js  # walks Mail/<account> incl. *.sbd subfolders
      mboxParser.js          # From-line splitting, header/body parsing
      ingestState.js         # offset read/write, compaction detection
      locationIndex.js       # per-mbox-file location shards (source of truth)
      messageLocator.js      # on-demand retrieval by byte range
      partitionMbox.js        # moves closed-year mail out of live Inbox
      partitionManifest.js    # physical archive file <-> logical folder CSV
      unpartitionMbox.js      # inverse of partitionMbox.js (manual, own CLI)
      runIngest.js            # CLI entry point (ingest, then partition)
  locations/                 # gitignored — location shards (regenerable)
  partition_backups/         # gitignored — pre-partition backups
  partition_runs/            # gitignored — partition rename journals
  frontend/
    (Observable Framework project — not yet initialized)
  eslint.config.js
  mail.duckdb                # gitignored — the database file itself
  backend/partition_manifest.csv  # physical archive file -> logical folder
  CONTEXT.md                 # this file, kept updated as the handover doc
```

## Running it

```bash
npm install
npm run ingest
npm run server
npm run lint
```

`backend/config.js` must exist first — copy `backend/config.example.js` and
fill in the real `mailRootDir` (see "Resolved open decisions" above for this
machine's actual path).
