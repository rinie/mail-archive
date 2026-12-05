// Turns a message fetched from a server (RFC 5322 bytes, as POP3 RETR or
// IMAP BODY[] returns it) into an mbox entry the archive can append:
// a "From - <date>" envelope line, then the message with mboxrd escaping
// (a ">" added in front of every line that starts with ">"*"From "), so
// that mboxParser's splitMboxMessages/unwrapEnvelope give back exactly the
// original bytes. Line endings are kept as received.

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// asctime()-style date, as in Thunderbird's own "From - Sat Dec 05 12:00:00 2026".
function envelopeDate(date) {
  const d = date instanceof Date && !Number.isNaN(date.valueOf()) ? date : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} `
    + `${d.getUTCFullYear()}`;
}

const ESCAPE_RE = /^(>*From )/gm;

function toMboxEntry(rfc822, date) {
  const text = Buffer.isBuffer(rfc822) ? rfc822.toString('latin1') : String(rfc822);
  const lineBreak = text.includes('\r\n') ? '\r\n' : '\n';
  const escaped = text.replace(ESCAPE_RE, '>$1');
  const body = escaped.endsWith('\n') ? escaped : `${escaped}${lineBreak}`;
  return Buffer.from(`From - ${envelopeDate(date)}${lineBreak}${body}`, 'latin1');
}

module.exports = { toMboxEntry, envelopeDate };
