const config = require('../configLoader');
const { getConnection } = require('../duckdbClient');
const archiveStore = require('../ingest/archiveStore');
const labelStore = require('../ingest/labelStore');
const { loadState, saveState } = require('./sourceState');
const { fetchImapSource } = require('./imapSource');
const { fetchPop3Source } = require('./pop3Source');
const { maintainRecent, thunderbirdSource } = require('./recentMail');
const { runGmailImport } = require('./gmailImport');

// Runs the configured fetch sources (config.sources): POP3 and IMAP
// accounts whose mail this project downloads itself, next to what ingest
// reads from Thunderbird. Each source's label events carry its id as
// source. A run fetches at most `budget` messages per source, so a large
// first download (backfill) spreads over several runs without holding up
// ingest; backfillDone flips once a run finds nothing left to fetch.
//
//   node backend/fetch/runFetch.js [sourceId] [--budget N]   (npm run fetch)
//
// The JMAP server runs this after ingest on every tick; the CLI is for a
// first backfill with the server stopped (DuckDB allows one writer).

const DEFAULT_BUDGET = 2000;

function logRecent(id, recent) {
  if (recent.purged > 0 || recent.moved > 0) {
    console.log(`[recent ${id}] ${recent.purged} deleted for good (gone at the source), `
      + `${recent.moved} moved to the year file`);
  }
}

// applyKeywords: given by the JMAP server, which owns the client's keyword
// state, so Gmail's read/starred changes reach it (gmailLabelSync.js).
// onArchiveRewrite: called right after a recent.mbox was rewritten
// (recentMail.js), so the server's view picks up the new offsets.
async function runFetchers({
  only = null, budget = config.fetchBudgetPerRun ?? DEFAULT_BUDGET, quiet = false,
  applyKeywords = null, onArchiveRewrite = null,
} = {}) {
  const sources = (config.sources || [])
    .filter((source) => source.enabled !== false && (!only || source.id === only));
  const totals = {
    fetched: 0, archived: 0, errors: 0, sources: [],
  };
  if (!archiveStore.isInitialized()) {
    throw new Error('Archive not initialized; run `npm run archive:init` first.');
  }
  const connection = await getConnection(config.dbPath);
  const archive = archiveStore.openArchive();

  // eslint-disable-next-line no-restricted-syntax
  for (const source of sources) {
    const state = loadState(source.id);
    const ctx = {
      connection,
      archive,
      labels: labelStore.loadLabels(source.id),
      source,
      state,
      backfillDone: state.backfillDone,
      applyKeywords,
      onArchiveRewrite,
    };
    const started = Date.now();
    try {
      const fetch = source.type === 'pop3' ? fetchPop3Source : fetchImapSource;
      // eslint-disable-next-line no-await-in-loop
      const result = await fetch(source, ctx, { budget });
      if (result.caughtUp && !state.backfillDone) {
        state.backfillDone = true;
        console.log(
          `[fetch ${source.id}] backfill complete; new mail now goes to the current year's file`,
        );
      }
      saveState(source.id, state);
      totals.fetched += result.fetched;
      totals.archived += result.archived;
      totals.sources.push({ id: source.id, ...result });
      const sync = result.labelSync;
      if (sync && (sync.changes > 0 || sync.flagChanges > 0)) {
        console.log(`[fetch ${source.id}] followed Gmail: ${sync.changes} label change(s)`
          + `, ${sync.flagChanges} read/starred change(s)`
          + `${sync.gone > 0 ? `, ${sync.gone} message(s) gone from Gmail` : ''}`);
      }
      if (result.deleted > 0) {
        console.log(`[fetch ${source.id}] deleted ${result.deleted} archived message(s)`
          + ' on the server');
      }
      // eslint-disable-next-line no-await-in-loop
      logRecent(source.id, await maintainRecent(ctx));
      if (!quiet || result.fetched > 0) {
        console.log(
          `[fetch ${source.id}] ${result.fetched} fetched, ${result.archived} archived new`
          + `${result.caughtUp ? '' : ' (more to come next run)'}`
          + ` (${((Date.now() - started) / 1000).toFixed(1)} s)`,
        );
      }
    } catch (err) {
      totals.errors += 1;
      // imapflow says only "Command failed"; the server's reason (e.g.
      // Gmail's "Application-specific password required") is in responseText.
      const reason = err.responseText ? ` (server: ${err.responseText})` : '';
      console.error(`[fetch ${source.id}] failed: ${err.message}${reason}`);
    }
  }
  // KuK/xs4all mail into Gmail (config.gmailImport; off by default). Only
  // when every fetch worked: it must know what Gmail already has.
  if (!only && totals.errors === 0) {
    try {
      const result = await runGmailImport();
      if (result && (result.imported + result.rejected + result.present > 0)) {
        console.log(`[gmail import] ${result.imported} imported into Gmail`
          + `, ${result.rejected} rejected, ${result.present} already there`);
      }
    } catch (err) {
      totals.errors += 1;
      console.error(`[gmail import] failed: ${err.message}`);
    }
  }
  // Thunderbird's recent mail (ingest puts it in thunderbird/recent.mbox).
  if (!only) {
    try {
      logRecent('thunderbird', await maintainRecent({
        source: thunderbirdSource(),
        archive,
        labels: labelStore.loadLabels('thunderbird'),
        connection,
        onArchiveRewrite,
      }));
    } catch (err) {
      totals.errors += 1;
      console.error(`[recent thunderbird] failed: ${err.message}`);
    }
  }
  return totals;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const budgetIndex = args.indexOf('--budget');
  const budget = budgetIndex === -1 ? Infinity : Number(args[budgetIndex + 1]);
  const only = args.find((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--budget') || null;
  runFetchers({ only, budget }).then((totals) => {
    if (totals.errors > 0) process.exitCode = 1;
  }).catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { runFetchers };
