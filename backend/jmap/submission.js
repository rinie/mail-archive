const crypto = require('node:crypto');
const nodemailer = require('nodemailer');
const config = require('../configLoader');
const { getConnection } = require('../duckdbClient');
const archiveStore = require('../ingest/archiveStore');
const { parseMboxMessage } = require('../ingest/mboxParser');
const { insertMessage, insertAttachment } = require('../ingest/runIngest');
const { appendCsvRows } = require('../ingest/csvUtil');
const { withArchiveLock } = require('../ingest/archiveLock');
const { sourcePassword } = require('../fetch/secrets');
const { sourceFlagsPath } = require('../fetch/arrivals');
const { withoutBcc } = require('./compose');
const { MethodError } = require('./jmapErrors');

// Sending mail (RFC 8621 Identity + EmailSubmission). Only sources with
// both `identity` and `smtp` in the config can send, e.g.
//
//   { id: 'kuk', type: 'pop3', ..., passwordSecret: 'kuk',
//     identity: { name: 'Your Name', email: 'you@example.nl' },
//     smtp: { host: 'mail.example.nl', port: 465, secure: true } }
//
// The SMTP login is the source's own user and stored password. A sent
// message is archived (exact draft bytes, Bcc included) in
// <source>/<year>.mbox with the labels Sent and <prefix>/Sent; what goes out
// over SMTP is the same message without its Bcc header.

const ACCOUNT_ID = 'a'; // the one JMAP account (jmapMethods.js)
const SOURCE_FLAG_COLUMNS = ['content_hash', 'keywords'];
const submissions = new Map(); // EmailSubmission objects, this server run

function sendingSources() {
  return (config.sources || []).filter((source) => source.enabled !== false
    && source.smtp && source.identity && source.identity.email);
}

function identityObject(source) {
  return {
    id: source.id,
    name: source.identity.name || '',
    email: source.identity.email,
    replyTo: null,
    bcc: null,
    textSignature: source.identity.textSignature || '',
    htmlSignature: source.identity.htmlSignature || '',
    mayDelete: false,
  };
}

function checkAccount(args) {
  if (args.accountId !== undefined && args.accountId !== ACCOUNT_ID) {
    throw new MethodError('accountNotFound');
  }
}

function resolveId(id, ctx) {
  if (typeof id === 'string' && id.startsWith('#')) {
    const created = ctx.createdIds[id.slice(1)];
    if (!created) throw new MethodError('invalidArguments', `Unknown creation id ${id}`);
    return created;
  }
  return id;
}

function setError(type, description, properties) {
  return Object.assign(new MethodError(type, description), properties ? { properties } : {});
}

function identityGet(store, args) {
  checkAccount(args);
  const all = sendingSources().map(identityObject);
  const wanted = args.ids || all.map((identity) => identity.id);
  return {
    accountId: ACCOUNT_ID,
    state: store.state,
    list: all.filter((identity) => wanted.includes(identity.id)),
    notFound: wanted.filter((id) => !all.some((identity) => identity.id === id)),
  };
}

async function sendSmtp(source, envelope, raw) {
  const { smtp } = source;
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port ?? 465,
    secure: smtp.secure ?? true,
    auth: { user: smtp.user || source.user, pass: sourcePassword(source) },
    ...(smtp.tls ? { tls: smtp.tls } : {}),
  });
  try {
    return await transport.sendMail({ envelope, raw });
  } catch (err) {
    if (err.code === 'EAUTH') {
      const reason = err.response || err.message;
      throw setError('forbiddenToSend', `${smtp.host} refused the login: ${reason}`);
    }
    if (err.code === 'EENVELOPE' && err.rejected && err.rejected.length > 0) {
      throw setError(
        'invalidRecipients',
        `${smtp.host} rejected: ${err.rejected.join(', ')} (${err.response || err.message})`,
        ['envelope'],
      );
    }
    const reason = err.response || err.message;
    throw setError('forbiddenToSend', `Sending via ${smtp.host} failed: ${reason}`);
  } finally {
    transport.close();
  }
}

// Archives a sent draft: index, archive, labels, starting keyword $seen;
// then the store shows it as an archived email with the same id.
async function archiveSent(store, email, source) {
  await withArchiveLock(async () => {
    const raw = archiveStore.readRange(email.filePath, 0, email.byteLength);
    const folder = `${source.id}:Sent`;
    const connection = await getConnection(config.dbPath);
    const { message, attachments } = await parseMboxMessage({ mboxFile: folder, offset: 0, raw });
    if (await insertMessage(connection, message)) {
      // eslint-disable-next-line no-restricted-syntax
      for (const attachment of attachments) {
        // eslint-disable-next-line no-await-in-loop
        await insertAttachment(connection, message.messageId, attachment);
      }
    }
    const archive = archiveStore.openArchive();
    const year = new Date().getFullYear();
    const appended = archiveStore.appendArrivals(archive, [{
      raw,
      contentHash: message.contentHash,
      messageId: message.messageId,
      folder,
      source: source.id,
      archiveFile: `${source.id}/${archiveStore.archiveFileName(year)}`,
    }]);
    if (appended.length > 0) {
      appendCsvRows(sourceFlagsPath(), SOURCE_FLAG_COLUMNS, [
        { content_hash: message.contentHash, keywords: '$seen' },
      ]);
    }
    const prefix = source.labelPrefix ?? source.id;
    store.labels.add(message.contentHash, 'Sent');
    if (prefix) store.labels.add(message.contentHash, `${prefix}/Sent`);
    store.labels.save();
    store.dropDraft(email);
    await store.syncFromArchive();
  });
}

function addressesOf(parsedField) {
  const list = [];
  const fields = Array.isArray(parsedField) ? parsedField : [parsedField];
  fields.filter(Boolean).forEach((field) => (field.value || []).forEach((address) => {
    (address.group || [address]).forEach((member) => {
      if (member.address) list.push(member.address);
    });
  }));
  return list;
}

async function submitOne(store, sub, ctx) {
  const emailId = resolveId(sub.emailId, ctx);
  const email = store.emails.get(emailId);
  if (!email) throw setError('invalidProperties', `Email ${emailId} not found`, ['emailId']);
  const source = sendingSources().find((s) => s.id === sub.identityId);
  if (!source) {
    throw setError('invalidProperties', `Unknown identity ${sub.identityId}`, ['identityId']);
  }
  const identityEmail = source.identity.email.toLowerCase();
  const parsed = await store.parse(email);
  const from = addressesOf(parsed.from);
  if (from.length !== 1 || from[0].toLowerCase() !== identityEmail) {
    throw setError('forbiddenFrom', `This identity can only send as ${source.identity.email}`);
  }
  const envelope = sub.envelope || {
    mailFrom: { email: source.identity.email },
    rcptTo: [...addressesOf(parsed.to), ...addressesOf(parsed.cc), ...addressesOf(parsed.bcc)]
      .map((address) => ({ email: address })),
  };
  if (String(envelope.mailFrom.email).toLowerCase() !== identityEmail) {
    throw setError('forbiddenMailFrom', `Mail can only be sent from ${source.identity.email}`);
  }
  const rcptTo = Array.from(new Set(envelope.rcptTo.map((r) => r.email)));
  if (rcptTo.length === 0) throw setError('noRecipients', 'The message has no recipients');

  const info = await sendSmtp(
    source,
    { from: envelope.mailFrom.email, to: rcptTo },
    withoutBcc(store.readRfc822(email)),
  );
  const deliveryStatus = {};
  (info.accepted || []).forEach((address) => {
    deliveryStatus[address] = {
      smtpReply: info.response || '250', delivered: 'queued', displayed: 'unknown',
    };
  });
  (info.rejected || []).forEach((address) => {
    const error = (info.rejectedErrors || []).find((e) => e.recipient === address);
    deliveryStatus[address] = {
      smtpReply: (error && error.response) || '550', delivered: 'no', displayed: 'unknown',
    };
  });

  if (email.draft) {
    try {
      await archiveSent(store, email, source);
    } catch (err) {
      // Sent, but not archived: the draft stays (in drafts/) so nothing is lost.
      console.error(`[send] sent, but archiving the copy failed (kept as draft): ${err.message}`);
    }
  }
  const submission = {
    id: `S${crypto.randomBytes(8).toString('hex')}`,
    identityId: source.id,
    emailId,
    threadId: (store.allEmails.get(emailId) || email).threadId || `T${emailId.slice(1)}`,
    envelope: {
      mailFrom: { email: envelope.mailFrom.email },
      rcptTo: rcptTo.map((e) => ({ email: e })),
    },
    sendAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    undoStatus: 'final',
    deliveryStatus,
    dsnBlobIds: [],
    mdnBlobIds: [],
  };
  submissions.set(submission.id, submission);
  console.log(`[send] ${source.id}: sent to ${rcptTo.length} recipient(s)`);
  return submission;
}

async function emailSubmissionSet(store, args, ctx) {
  checkAccount(args);
  const oldState = store.state;
  const created = {};
  const notCreated = {};
  const succeeded = {}; // "#<creationId>" -> emailId, for onSuccess*
  // eslint-disable-next-line no-restricted-syntax
  for (const [key, sub] of Object.entries(args.create || {})) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const submission = await submitOne(store, sub, ctx);
      ctx.createdIds[key] = submission.id;
      succeeded[`#${key}`] = submission.emailId;
      created[key] = {
        id: submission.id, sendAt: submission.sendAt, undoStatus: 'final',
      };
    } catch (err) {
      notCreated[key] = {
        type: err.type || 'forbiddenToSend',
        description: err.message,
        ...(err.properties ? { properties: err.properties } : {}),
      };
      if (!(err instanceof MethodError)) console.error('[send] failed:', err);
    }
  }
  const notUpdated = {};
  Object.keys(args.update || {}).forEach((id) => {
    notUpdated[id] = submissions.has(id)
      ? { type: 'cannotUnsend', description: 'Mail is sent immediately; it cannot be changed' }
      : { type: 'notFound' };
  });
  const destroyed = [];
  const notDestroyed = {};
  (args.destroy || []).forEach((id) => {
    if (submissions.delete(id)) destroyed.push(id);
    else notDestroyed[id] = { type: 'notFound' };
  });

  // onSuccessUpdateEmail / onSuccessDestroyEmail: an implicit Email/set.
  const update = {};
  Object.entries(args.onSuccessUpdateEmail || {}).forEach(([ref, patch]) => {
    const emailId = succeeded[ref] || (ref.startsWith('#') ? null : ref);
    if (!emailId) return;
    const email = store.emails.get(emailId);
    // A sent message is already filed under Sent (+ <prefix>/Sent): a
    // replacing mailboxIds from the client only adds, so <prefix>/Sent stays.
    const adjusted = {};
    Object.entries(patch).forEach(([pathKey, value]) => {
      if (pathKey === 'mailboxIds' && email && !email.draft) {
        Object.keys(value || {}).forEach((id) => {
          adjusted[`mailboxIds/${id}`] = true;
        });
      } else {
        adjusted[pathKey] = value;
      }
    });
    update[emailId] = adjusted;
  });
  const destroy = (args.onSuccessDestroyEmail || [])
    .map((ref) => succeeded[ref] || (ref.startsWith('#') ? null : ref)).filter(Boolean);
  if (Object.keys(update).length > 0 || destroy.length > 0) {
    const implicit = { accountId: ACCOUNT_ID, update, destroy };
    const result = await ctx.methods['Email/set'](store, implicit, ctx);
    ctx.extraResponses.push(['Email/set', result]);
  }
  return {
    accountId: ACCOUNT_ID,
    oldState,
    newState: store.state,
    created: Object.keys(created).length > 0 ? created : null,
    updated: null,
    destroyed: destroyed.length > 0 ? destroyed : null,
    notCreated,
    notUpdated,
    notDestroyed,
  };
}

function emailSubmissionGet(store, args, ctx) {
  checkAccount(args);
  const ids = args.ids ? args.ids.map((id) => resolveId(id, ctx)) : Array.from(submissions.keys());
  const list = [];
  const notFound = [];
  ids.forEach((id) => {
    const submission = submissions.get(id);
    if (!submission) {
      notFound.push(id);
      return;
    }
    const properties = args.properties || Object.keys(submission);
    list.push(Object.fromEntries(['id', ...properties.filter((p) => p !== 'id')]
      .map((p) => [p, submission[p] ?? null])));
  });
  return {
    accountId: ACCOUNT_ID, state: store.state, list, notFound,
  };
}

function emailSubmissionQuery(store, args) {
  checkAccount(args);
  const filter = args.filter || {};
  const ids = Array.from(submissions.values())
    .filter((s) => !filter.undoStatus || s.undoStatus === filter.undoStatus)
    .filter((s) => !filter.identityIds || filter.identityIds.includes(s.identityId))
    .filter((s) => !filter.emailIds || filter.emailIds.includes(s.emailId))
    .sort((a, b) => (a.sendAt < b.sendAt ? 1 : -1))
    .map((s) => s.id);
  return {
    accountId: ACCOUNT_ID,
    queryState: store.state,
    canCalculateChanges: false,
    position: 0,
    ids,
    ...(args.calculateTotal ? { total: ids.length } : {}),
  };
}

module.exports = {
  identityGet,
  emailSubmissionSet,
  emailSubmissionGet,
  emailSubmissionQuery,
  sendingSources,
};
