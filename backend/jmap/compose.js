const MailComposer = require('nodemailer/lib/mail-composer');
const { MethodError } = require('./jmapErrors');

// Turns a JMAP Email/set `create` object (what Bulwark sends for a draft or
// a message about to be sent) into RFC 5322 bytes. Bcc is kept in these
// bytes (they are the draft and, after sending, the archived Sent copy);
// withoutBcc() gives the bytes that actually go out over SMTP.

const toAddress = (a) => (a.name ? { name: a.name, address: a.email } : a.email);
const addressList = (list) => (Array.isArray(list) && list.length > 0
  ? list.map(toAddress) : undefined);
const angle = (id) => `<${String(id).replace(/^<|>$/g, '')}>`;

// Text, HTML and attachment parts of the create object, from either
// textBody/htmlBody/attachments or a full bodyStructure.
function collectParts(create) {
  const values = create.bodyValues || {};
  const valueOf = (part) => (part && part.partId && values[part.partId]
    ? values[part.partId].value : null);
  let text = null;
  let html = null;
  const attachments = [];
  if (create.bodyStructure) {
    const walk = (part) => {
      if (Array.isArray(part.subParts)) {
        part.subParts.forEach(walk);
      } else if (part.partId && part.type === 'text/plain' && text === null) {
        text = valueOf(part);
      } else if (part.partId && part.type === 'text/html' && html === null) {
        html = valueOf(part);
      } else if (part.blobId) {
        attachments.push(part);
      }
    };
    walk(create.bodyStructure);
  } else {
    text = valueOf((create.textBody || [])[0]);
    html = valueOf((create.htmlBody || [])[0]);
    attachments.push(...(create.attachments || []));
  }
  return { text, html, attachments };
}

// Extra headers: header:Name[:asText|:asRaw] properties.
function extraHeaders(create) {
  const headers = {};
  Object.entries(create).forEach(([key, value]) => {
    const match = /^header:([^:]+)(?::as(?:Text|Raw))?$/i.exec(key);
    if (match && value !== null && value !== undefined) headers[match[1]] = String(value);
  });
  return headers;
}

// `resolveBlob(blobId)` -> Promise<{ content: Buffer, type } | null>.
async function buildMessage(create, { resolveBlob, date = new Date() }) {
  const from = addressList(create.from);
  if (!from || from.length !== 1) {
    throw new MethodError('invalidProperties', 'A message needs exactly one From address');
  }
  const { text, html, attachments } = collectParts(create);
  const files = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const part of attachments) {
    // eslint-disable-next-line no-await-in-loop
    const blob = await resolveBlob(part.blobId);
    if (!blob) {
      throw new MethodError('invalidProperties', `Attachment blob ${part.blobId} not found`);
    }
    files.push({
      filename: part.name || undefined,
      content: blob.content,
      contentType: part.type || blob.type,
      contentDisposition: part.disposition === 'inline' ? 'inline' : 'attachment',
      ...(part.cid ? { cid: part.cid } : {}),
    });
  }
  const messageId = Array.isArray(create.messageId) && create.messageId[0]
    ? angle(create.messageId[0]) : undefined;
  const mail = new MailComposer({
    from: from[0],
    to: addressList(create.to),
    cc: addressList(create.cc),
    bcc: addressList(create.bcc),
    replyTo: addressList(create.replyTo),
    subject: create.subject || '',
    messageId,
    inReplyTo: Array.isArray(create.inReplyTo) ? create.inReplyTo.map(angle).join(' ') : undefined,
    references: Array.isArray(create.references) ? create.references.map(angle) : undefined,
    date: create.sentAt ? new Date(create.sentAt) : date,
    text: text ?? (html === null ? '' : undefined),
    html: html ?? undefined,
    attachments: files,
    headers: extraHeaders(create),
  }).compile();
  mail.keepBcc = true;
  return mail.build();
}

// The same message without its Bcc header (for SMTP; the recipients get
// their copy through the envelope).
function withoutBcc(rfc822) {
  const text = rfc822.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const head = end === -1 ? text : text.slice(0, end);
  const body = end === -1 ? '' : text.slice(end);
  const cleaned = head.replace(/^Bcc:[^\n]*\n?(?:[ \t][^\n]*\n?)*/gim, '');
  return Buffer.from(cleaned.replace(/\r?\n$/, '') + body, 'latin1');
}

module.exports = { buildMessage, withoutBcc, collectParts };
