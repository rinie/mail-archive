const { Pop3Client } = require('./pop3Client');
const { sourcePassword } = require('./secrets');
const { storeFetched } = require('./arrivals');
const { loadSeenKeys, appendSeen } = require('./sourceState');

// Fetches new mail from a POP3 account into the archive. Mail always stays
// on the server (the client has no DELE): which messages are new is decided
// by their UIDL, recorded in archive/sources/<id>/seen.csv. The first run
// downloads everything still on the server (the backfill); a message that
// Thunderbird already archived from the same account has the same content
// hash and is only labelled, not stored again.

const BATCH = 50;

async function fetchPop3Source(source, ctx, { budget = Infinity } = {}) {
  const client = new Pop3Client({
    host: source.host, port: source.port ?? 995, secure: source.secure ?? true, tls: source.tls,
  });
  const inbox = source.labelPrefix ? `${source.labelPrefix}/Inbox` : 'Inbox';
  const seen = loadSeenKeys(source.id);
  let fetchedCount = 0;
  let archived = 0;
  let caughtUp = true;
  await client.connect();
  try {
    await client.login(source.user, sourcePassword(source));
    const fresh = (await client.uidl()).filter((entry) => !seen.has(entry.uidl));
    for (let i = 0; i < fresh.length;) {
      if (fetchedCount >= budget) {
        caughtUp = false;
        break;
      }
      const chunk = fresh.slice(i, i + Math.min(BATCH, budget - fetchedCount));
      i += chunk.length;
      const fetched = [];
      // eslint-disable-next-line no-restricted-syntax
      for (const entry of chunk) {
        fetched.push({
          // eslint-disable-next-line no-await-in-loop
          rfc822: await client.retr(entry.number),
          date: new Date(),
          folder: 'INBOX',
          labels: [inbox],
          keywords: [],
          key: entry.uidl,
        });
      }
      // eslint-disable-next-line no-await-in-loop
      const result = await storeFetched(ctx, fetched);
      appendSeen(source.id, result.rows);
      archived += result.archived;
      fetchedCount += fetched.length;
    }
  } finally {
    await client.quit();
  }
  return { fetched: fetchedCount, archived, caughtUp };
}

module.exports = { fetchPop3Source };
