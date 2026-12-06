// One writer at a time for the archive, the label log and the index inside
// one process: the JMAP server's ingest/fetch tick and sending mail both
// append to the archive and write mail.duckdb. withArchiveLock(fn) runs fn
// after every earlier holder has finished (whether it succeeded or failed).

let tail = Promise.resolve();

function withArchiveLock(fn) {
  const run = tail.then(() => fn());
  tail = run.catch(() => {});
  return run;
}

module.exports = { withArchiveLock };
