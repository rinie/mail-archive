const { parseAddressList, TB_DELETED_MAILBOX_ID, emailIdFor } = require('./jmapStore');
const { MethodError } = require('./jmapErrors');
const { contentHash } = require('../ingest/mboxParser');
const { toMboxEntry } = require('../fetch/mboxWrap');
const draftStore = require('./draftStore');
const { buildMessage } = require('./compose');
const submission = require('./submission');

// JMAP (RFC 8620 core, RFC 8621 mail) method implementations for the
// Bulwark spike, over a JmapStore. Writes: Email/set changes to keywords
// (read, flagged, ...) and mailboxIds (labels: archive, move, trash), drafts
// (Email/set create, kept outside the archive), and sending
// (EmailSubmission/set, submission.js), which archives the sent message.
// Archived messages themselves are never modified.
// Anything not implemented answers `unknownMethod`, which jmapServer.js
// logs -- finding out what Bulwark actually needs is the point.

const ACCOUNT_ID = 'a';

const MAILBOX_RIGHTS = {
  mayReadItems: true,
  mayAddItems: true,
  mayRemoveItems: true,
  maySetSeen: true,
  maySetKeywords: true,
  mayCreateChild: false,
  mayRename: false,
  mayDelete: false,
  maySubmit: true,
};

function checkAccount(args) {
  if (args.accountId !== undefined && args.accountId !== ACCOUNT_ID) {
    throw new MethodError('accountNotFound');
  }
}

function page(ids, args) {
  let position = Number.isInteger(args.position) ? args.position : 0;
  if (args.anchor) {
    const index = ids.indexOf(args.anchor);
    if (index === -1) throw new MethodError('anchorNotFound');
    position = Math.max(0, index + (args.anchorOffset || 0));
  }
  if (position < 0) position = Math.max(0, ids.length + position);
  const limit = Number.isInteger(args.limit) ? args.limit : ids.length;
  return { position, ids: ids.slice(position, position + limit) };
}

// ---- Mailbox ----

function mailboxObject(mailbox) {
  const { label, ...visible } = mailbox; // label is internal
  const rights = mailbox.id === TB_DELETED_MAILBOX_ID
    ? { ...MAILBOX_RIGHTS, mayAddItems: false } : MAILBOX_RIGHTS;
  return { ...visible, myRights: rights, isSubscribed: true };
}

function mailboxGet(store, args) {
  checkAccount(args);
  const all = Array.from(store.mailboxes.values());
  const wanted = args.ids ? args.ids : all.map((mailbox) => mailbox.id);
  const list = [];
  const notFound = [];
  wanted.forEach((id) => {
    const mailbox = store.mailboxes.get(id);
    if (mailbox) {
      list.push(mailboxObject(mailbox));
    } else {
      notFound.push(id);
    }
  });
  return {
    accountId: ACCOUNT_ID, state: store.state, list, notFound,
  };
}

function mailboxMatches(mailbox, filter) {
  if (!filter) return true;
  if (filter.operator) {
    const results = filter.conditions.map((condition) => mailboxMatches(mailbox, condition));
    if (filter.operator === 'AND') return results.every(Boolean);
    if (filter.operator === 'OR') return results.some(Boolean);
    return !results.some(Boolean);
  }
  if ('parentId' in filter && mailbox.parentId !== filter.parentId) return false;
  if ('role' in filter && mailbox.role !== filter.role) return false;
  if ('hasAnyRole' in filter && Boolean(mailbox.role) !== filter.hasAnyRole) return false;
  if (filter.name && !mailbox.name.toLowerCase().includes(String(filter.name).toLowerCase())) {
    return false;
  }
  return true;
}

function mailboxQuery(store, args) {
  checkAccount(args);
  const ids = Array.from(store.mailboxes.values())
    .filter((mailbox) => mailboxMatches(mailbox, args.filter))
    .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name))
    .map((mailbox) => mailbox.id);
  const result = page(ids, args);
  return {
    accountId: ACCOUNT_ID,
    queryState: store.state,
    canCalculateChanges: false,
    position: result.position,
    ids: result.ids,
    ...(args.calculateTotal ? { total: ids.length } : {}),
  };
}

// ---- Email/query ----

async function emailMatches(store, email, filter, searchSets) {
  if (!filter) return true;
  if (filter.operator) {
    const results = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const condition of filter.conditions) {
      // eslint-disable-next-line no-await-in-loop
      results.push(await emailMatches(store, email, condition, searchSets));
    }
    if (filter.operator === 'AND') return results.every(Boolean);
    if (filter.operator === 'OR') return results.some(Boolean);
    return !results.some(Boolean);
  }
  if (filter.inMailbox && !email.mailboxIds[filter.inMailbox]) return false;
  if (filter.inThread && email.threadId !== filter.inThread) return false;
  if (filter.inMailboxOtherThan
    && Object.keys(email.mailboxIds).every((id) => filter.inMailboxOtherThan.includes(id))) {
    return false;
  }
  if (filter.hasKeyword && !email.keywords[filter.hasKeyword]) return false;
  if (filter.notKeyword && email.keywords[filter.notKeyword]) return false;
  if (filter.before && !(email.receivedAt < filter.before)) return false;
  if (filter.after && !(email.receivedAt >= filter.after)) return false;
  if (filter.minSize && email.size < filter.minSize) return false;
  if (filter.maxSize && email.size >= filter.maxSize) return false;
  if ('hasAttachment' in filter && email.hasAttachment !== filter.hasAttachment) return false;
  const addressText = (list) => (list || [])
    .map((a) => `${a.name || ''} ${a.email}`).join(' ').toLowerCase();
  if (filter.from && !addressText(email.from).includes(filter.from.toLowerCase())) return false;
  if (filter.to && !addressText(email.to).includes(filter.to.toLowerCase())) return false;
  const subject = (email.subject || '').toLowerCase();
  if (filter.subject && !subject.includes(filter.subject.toLowerCase())) return false;
  const term = filter.text || filter.body;
  if (term) {
    if (!searchSets.has(term)) searchSets.set(term, await store.searchMessageIds(term));
    if (!searchSets.get(term).has(email.messageId)) return false;
  }
  return true;
}

function firstAddressKey(list) {
  const first = list && list[0];
  return ((first && (first.name || first.email)) || '').toLowerCase();
}

const SORT_KEYS = {
  receivedAt: (email) => email.sortTime,
  sentAt: (email) => email.sortTime,
  size: (email) => email.size,
  subject: (email) => (email.subject || '').toLowerCase(),
  from: (email) => firstAddressKey(email.from),
  to: (email) => firstAddressKey(email.to),
};

async function emailQuery(store, args) {
  checkAccount(args);
  const searchSets = new Map();
  const matched = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const email of store.emailList) {
    // eslint-disable-next-line no-await-in-loop
    if (await emailMatches(store, email, args.filter, searchSets)) matched.push(email);
  }
  const sort = (args.sort || []).filter((comparator) => SORT_KEYS[comparator.property]);
  if (sort.length > 0) {
    matched.sort((a, b) => {
      // eslint-disable-next-line no-restricted-syntax
      for (const comparator of sort) {
        const key = SORT_KEYS[comparator.property];
        const x = key(a);
        const y = key(b);
        if (x !== y) return (x < y ? -1 : 1) * (comparator.isAscending === false ? -1 : 1);
      }
      return 0;
    });
  }
  // collapseThreads: only the first matching email of each thread.
  const threadsSeen = new Set();
  const ids = matched.filter((email) => {
    if (!args.collapseThreads) return true;
    if (threadsSeen.has(email.threadId)) return false;
    threadsSeen.add(email.threadId);
    return true;
  }).map((email) => email.id);
  const result = page(ids, args);
  return {
    accountId: ACCOUNT_ID,
    queryState: store.state,
    canCalculateChanges: false,
    collapseThreads: Boolean(args.collapseThreads),
    position: result.position,
    ids: result.ids,
    ...(args.calculateTotal ? { total: ids.length } : {}),
    ...(Number.isInteger(args.limit) ? { limit: args.limit } : {}),
  };
}

// ---- Email/get ----

const DEFAULT_EMAIL_PROPERTIES = [
  'id', 'blobId', 'threadId', 'mailboxIds', 'keywords', 'size', 'receivedAt', 'messageId',
  'inReplyTo', 'references', 'sender', 'from', 'to', 'cc', 'bcc', 'replyTo', 'subject',
  'sentAt', 'hasAttachment', 'preview', 'bodyValues', 'textBody', 'htmlBody', 'attachments',
];
const PARSED_PROPERTIES = new Set([
  'messageId', 'inReplyTo', 'references', 'sender', 'cc', 'bcc', 'replyTo', 'headers',
  'bodyStructure', 'textBody', 'htmlBody', 'attachments', 'bodyValues', 'sentAt',
]);

function stripAngles(value) {
  if (!value) return null;
  const list = Array.isArray(value) ? value : String(value).split(/\s+/);
  const ids = list.map((id) => String(id).trim().replace(/^<|>$/g, '')).filter(Boolean);
  return ids.length > 0 ? ids : null;
}

function addressesFrom(parsedField) {
  if (!parsedField) return null;
  const fields = Array.isArray(parsedField) ? parsedField : [parsedField];
  const list = [];
  fields.forEach((field) => (field.value || []).forEach((address) => {
    if (address.group) {
      address.group.forEach((member) => {
        list.push({ name: member.name || null, email: member.address || '' });
      });
    } else {
      list.push({ name: address.name || null, email: address.address || '' });
    }
  }));
  return list.length > 0 ? list : null;
}

function rawHeaders(parsed) {
  return (parsed.headerLines || []).map((header) => {
    const colon = header.line.indexOf(':');
    return { name: header.line.slice(0, colon), value: header.line.slice(colon + 1) };
  });
}

// header:Name[:asText|asRaw|...][:all]
function headerProperty(parsed, property) {
  const segments = property.split(':').slice(1);
  const all = segments[segments.length - 1] === 'all';
  if (all) segments.pop();
  const name = segments[0].toLowerCase();
  const form = segments[1] || 'asRaw';
  const values = rawHeaders(parsed)
    .filter((header) => header.name.toLowerCase() === name)
    .map((header) => {
      if (form === 'asRaw') return header.value;
      const text = header.value.replace(/\r?\n[ \t]+/g, ' ').trim();
      if (form === 'asAddresses') return parseAddressList(text) || [];
      if (form === 'asMessageIds') return stripAngles(text);
      if (form === 'asDate') {
        const date = new Date(text);
        return Number.isNaN(date.valueOf()) ? null : date.toISOString();
      }
      return text;
    });
  if (all) return values;
  return values.length > 0 ? values[values.length - 1] : null;
}

// mailparser flattens the MIME tree, so this builds a simplified JMAP
// body structure: multipart/mixed { multipart/alternative { text, html },
// attachments... }. Part ids: "t" text, "h" html, "a<n>" attachment n.
function bodyParts(email, parsed) {
  const blobBase = `B${email.hash}`;
  const leaf = (partId, type, size, extra = {}) => ({
    partId,
    blobId: `${blobBase}_${partId}`,
    size,
    headers: [],
    name: null,
    type,
    charset: type.startsWith('text/') ? 'utf-8' : null,
    disposition: null,
    cid: null,
    language: null,
    location: null,
    ...extra,
  });
  const text = typeof parsed.text === 'string' && parsed.text.length > 0
    ? leaf('t', 'text/plain', Buffer.byteLength(parsed.text)) : null;
  const html = typeof parsed.html === 'string' && parsed.html.length > 0
    ? leaf('h', 'text/html', Buffer.byteLength(parsed.html)) : null;
  const attachments = (parsed.attachments || []).map((attachment, i) => leaf(
    `a${i}`,
    attachment.contentType || 'application/octet-stream',
    attachment.size || (attachment.content ? attachment.content.length : 0),
    {
      name: attachment.filename || null,
      disposition: attachment.contentDisposition || (attachment.related ? 'inline' : 'attachment'),
      cid: attachment.contentId ? attachment.contentId.replace(/^<|>$/g, '') : null,
    },
  ));
  const container = (type, subParts) => ({
    partId: null,
    blobId: null,
    size: subParts.reduce((sum, part) => sum + (part.size || 0), 0),
    headers: [],
    name: null,
    type,
    charset: null,
    disposition: null,
    cid: null,
    language: null,
    location: null,
    subParts,
  });
  const textual = [text, html].filter(Boolean);
  let bodyStructure;
  if (textual.length === 2) {
    const alternative = container('multipart/alternative', textual);
    bodyStructure = attachments.length > 0
      ? container('multipart/mixed', [alternative, ...attachments]) : alternative;
  } else if (attachments.length > 0) {
    bodyStructure = container('multipart/mixed', [...textual, ...attachments]);
  } else {
    bodyStructure = textual[0] || leaf('t', 'text/plain', 0);
  }
  return {
    bodyStructure,
    textBody: text ? [text] : textual,
    htmlBody: html ? [html] : textual,
    attachments,
    values: { t: parsed.text || '', h: typeof parsed.html === 'string' ? parsed.html : '' },
  };
}

function bodyValue(value, maxBytes) {
  const buffer = Buffer.from(value, 'utf8');
  if (!maxBytes || buffer.length <= maxBytes) {
    return { value, isEncodingProblem: false, isTruncated: false };
  }
  return {
    value: buffer.subarray(0, maxBytes).toString('utf8').replace(/�$/, ''),
    isEncodingProblem: false,
    isTruncated: true,
  };
}

// Properties answered from the in-memory list metadata.
const LIST_GETTERS = {
  id: (email) => email.id,
  blobId: (email) => `B${email.hash}`,
  threadId: (email) => email.threadId || `T${email.id.slice(1)}`,
  mailboxIds: (email) => email.mailboxIds,
  keywords: (email) => email.keywords,
  size: (email) => email.size,
  receivedAt: (email) => email.receivedAt,
  from: (email) => email.from,
  to: (email) => email.to,
  subject: (email) => email.subject,
  preview: (email) => email.preview,
  hasAttachment: (email) => email.hasAttachment,
};

// Properties that need the message parsed from the archive.
const PARSED_GETTERS = {
  sentAt: (email, parsed) => (parsed.date ? parsed.date.toISOString() : email.receivedAt),
  messageId: (email, parsed) => stripAngles(parsed.messageId),
  inReplyTo: (email, parsed) => stripAngles(parsed.inReplyTo),
  references: (email, parsed) => stripAngles(parsed.references),
  sender: () => null,
  cc: (email, parsed) => addressesFrom(parsed.cc),
  bcc: (email, parsed) => addressesFrom(parsed.bcc),
  replyTo: (email, parsed) => addressesFrom(parsed.replyTo),
  headers: (email, parsed) => rawHeaders(parsed),
};

const PART_PROPERTIES = ['bodyStructure', 'textBody', 'htmlBody', 'attachments', 'bodyValues'];

function bodyValuesFor(parts, args) {
  const wanted = new Set();
  if (args.fetchAllBodyValues || args.fetchTextBodyValues) {
    parts.textBody.forEach((part) => wanted.add(part.partId));
  }
  if (args.fetchAllBodyValues || args.fetchHTMLBodyValues) {
    parts.htmlBody.forEach((part) => wanted.add(part.partId));
  }
  const values = {};
  wanted.forEach((partId) => {
    values[partId] = bodyValue(parts.values[partId] || '', args.maxBodyValueBytes);
  });
  return values;
}

async function emailObject(store, email, properties, args) {
  const needsParse = properties.some((p) => PARSED_PROPERTIES.has(p) || p.startsWith('header:'));
  const parsed = needsParse ? await store.parse(email) : null;
  const parts = parsed && properties.some((p) => PART_PROPERTIES.includes(p))
    ? bodyParts(email, parsed) : null;

  const object = {};
  properties.forEach((property) => {
    if (LIST_GETTERS[property]) {
      object[property] = LIST_GETTERS[property](email);
    } else if (PARSED_GETTERS[property]) {
      object[property] = PARSED_GETTERS[property](email, parsed);
    } else if (property === 'bodyValues') {
      object.bodyValues = bodyValuesFor(parts, args);
    } else if (PART_PROPERTIES.includes(property)) {
      object[property] = property === 'attachments' ? parts.attachments : parts[property];
    } else if (property.startsWith('header:')) {
      object[property] = headerProperty(parsed, property);
    }
  });
  return object;
}

async function emailGet(store, args) {
  checkAccount(args);
  const properties = args.properties || DEFAULT_EMAIL_PROPERTIES;
  if (!properties.includes('id')) properties.unshift('id');
  const ids = args.ids || store.emailList.slice(0, 500).map((email) => email.id);
  const list = [];
  const notFound = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const id of ids) {
    const email = store.emails.get(id);
    if (email) {
      // eslint-disable-next-line no-await-in-loop
      list.push(await emailObject(store, email, properties, args));
    } else {
      notFound.push(id);
    }
  }
  return {
    accountId: ACCOUNT_ID, state: store.state, list, notFound,
  };
}

// ---- blobs ----

// { content, type } for a blobId: an upload (U...), a whole archived or
// draft message (B<hash>), or one of its parts (B<hash>_t|h|a<n>).
async function resolveBlob(store, blobId) {
  const upload = draftStore.readUpload(blobId);
  if (upload) return upload;
  const match = /^B([0-9a-f]{64})(?:_(t|h|a\d+))?$/.exec(blobId || '');
  const email = match && store.emailList.find((e) => e.hash === match[1]);
  if (!email) return null;
  if (!match[2]) return { content: store.readRfc822(email), type: 'message/rfc822' };
  const parsed = await store.parse(email);
  if (match[2] === 't' || match[2] === 'h') {
    const parts = bodyParts(email, parsed);
    return {
      content: Buffer.from(parts.values[match[2]] || '', 'utf8'),
      type: match[2] === 't' ? 'text/plain' : 'text/html',
    };
  }
  const attachment = parsed.attachments[Number(match[2].slice(1))];
  return attachment
    ? { content: attachment.content, type: attachment.contentType || 'application/octet-stream' }
    : null;
}

// ---- Email/set ----

const unescapePointer = (text) => text.replace(/~1/g, '/').replace(/~0/g, '~');

// Applies a PatchObject (RFC 8620 section 5.3) to an email's keywords and
// mailboxIds; returns only the parts that were patched.
function applyPatch(email, patch) {
  let keywords = null;
  let mailboxIds = null;
  Object.entries(patch).forEach(([pathKey, value]) => {
    if (pathKey === 'keywords') {
      keywords = { ...value };
    } else if (pathKey.startsWith('keywords/')) {
      keywords = keywords || { ...email.keywords };
      const keyword = unescapePointer(pathKey.slice('keywords/'.length));
      if (value) {
        keywords[keyword] = true;
      } else {
        delete keywords[keyword];
      }
    } else if (pathKey === 'mailboxIds') {
      mailboxIds = { ...value };
    } else if (pathKey.startsWith('mailboxIds/')) {
      mailboxIds = mailboxIds || { ...email.mailboxIds };
      const mailboxId = unescapePointer(pathKey.slice('mailboxIds/'.length));
      if (value) {
        mailboxIds[mailboxId] = true;
      } else {
        delete mailboxIds[mailboxId];
      }
    } else {
      throw new MethodError('invalidProperties', `${pathKey} can't be changed`);
    }
  });
  return { keywords, mailboxIds };
}

// Email/set create: only drafts ($draft keyword). The message is built
// from the JMAP object and kept in drafts/ (draftStore.js), not archived.
async function createDraft(store, create) {
  if (!create.keywords || !create.keywords.$draft) {
    throw new MethodError('forbidden', 'Only drafts can be created; the archive is read-only');
  }
  const mailboxIds = Object.keys(create.mailboxIds || {}).filter((id) => create.mailboxIds[id]);
  if (mailboxIds.length === 0) {
    throw Object.assign(new MethodError('invalidProperties', 'A draft needs a mailbox'), {
      properties: ['mailboxIds'],
    });
  }
  mailboxIds.forEach((id) => {
    if (!store.mailboxes.has(id) || id === TB_DELETED_MAILBOX_ID) {
      throw Object.assign(new MethodError('invalidProperties', `Unknown mailbox ${id}`), {
        properties: ['mailboxIds'],
      });
    }
  });
  const now = new Date();
  const rfc822 = await buildMessage(create, {
    resolveBlob: (blobId) => resolveBlob(store, blobId), date: now,
  });
  const entry = toMboxEntry(rfc822, now);
  const hash = contentHash(entry);
  const existing = store.allEmails.get(emailIdFor(hash));
  if (existing) return { email: existing, isNew: false };
  const keywords = {};
  Object.entries(create.keywords).forEach(([keyword, on]) => {
    if (on) keywords[keyword] = true;
  });
  const saved = draftStore.saveDraft(hash, entry, {
    keywords,
    mailboxIds: Object.fromEntries(mailboxIds.map((id) => [id, true])),
    receivedAt: create.receivedAt || `${now.toISOString().slice(0, 19)}Z`,
  });
  const email = await store.addDraft(saved);
  store.rebuildVisible();
  return { email, isNew: true };
}

async function emailSet(store, args, ctx = { createdIds: {} }) {
  checkAccount(args);
  if (args.ifInState && args.ifInState !== store.state) throw new MethodError('stateMismatch');
  const oldState = store.state;
  const created = {};
  const notCreated = {};
  const createdIds = [];
  const touchedOnCreate = new Set();
  // eslint-disable-next-line no-restricted-syntax
  for (const [key, create] of Object.entries(args.create || {})) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const { email, isNew } = await createDraft(store, create);
      ctx.createdIds[key] = email.id;
      if (isNew) createdIds.push(email.id);
      Object.keys(email.mailboxIds).forEach((id) => touchedOnCreate.add(id));
      created[key] = {
        id: email.id,
        blobId: `B${email.hash}`,
        threadId: email.threadId || `T${email.id.slice(1)}`,
        size: email.size,
      };
    } catch (err) {
      notCreated[key] = {
        type: err.type || 'invalidProperties',
        description: err.message,
        ...(err.properties ? { properties: err.properties } : {}),
      };
      if (!(err instanceof MethodError)) console.error('[Email/set create]', err);
    }
  }
  if (createdIds.length > 0) {
    store.commitChanges({
      emailIds: createdIds, mailboxIds: Array.from(touchedOnCreate), createdIds,
    });
  }
  const resolve = (id) => (typeof id === 'string' && id.startsWith('#')
    ? ctx.createdIds[id.slice(1)] || id : id);
  const updated = {};
  const notUpdated = {};
  const changedIds = [];
  const touchedMailboxes = new Set();
  let keywordsChanged = false;
  Object.entries(args.update || {}).forEach(([rawId, patch]) => {
    const id = resolve(rawId);
    const email = store.emails.get(id);
    if (!email) {
      notUpdated[id] = { type: 'notFound' };
      return;
    }
    try {
      const { keywords, mailboxIds } = applyPatch(email, patch);
      if (mailboxIds) {
        store.setMailboxIds(email, mailboxIds).forEach((m) => touchedMailboxes.add(m));
      }
      if (keywords) {
        store.setKeywords(email, keywords);
        keywordsChanged = true;
        Object.keys(email.mailboxIds).forEach((m) => touchedMailboxes.add(m));
      }
      updated[id] = null;
      changedIds.push(id);
    } catch (err) {
      notUpdated[id] = { type: err.type || 'invalidPatch', description: err.message };
    }
  });
  // Destroy (empty Trash, permanent delete) hides instead: gone for every
  // client, kept in the archive with a HIDDEN_LABEL event.
  const destroyed = [];
  const notDestroyed = {};
  (args.destroy || []).map(resolve).forEach((id) => {
    const email = store.emails.get(id);
    if (!email) {
      notDestroyed[id] = { type: 'notFound' };
      return;
    }
    store.hideEmail(email).forEach((m) => touchedMailboxes.add(m));
    destroyed.push(id);
    changedIds.push(id);
  });
  if (keywordsChanged) store.saveKeywords();
  store.commitChanges({ emailIds: changedIds, mailboxIds: Array.from(touchedMailboxes) });
  return {
    accountId: ACCOUNT_ID,
    oldState,
    newState: store.state,
    created: Object.keys(created).length > 0 ? created : null,
    updated,
    destroyed: destroyed.length > 0 ? destroyed : null,
    notCreated,
    notUpdated,
    notDestroyed,
  };
}

// ---- Thread ----

function threadGet(store, args) {
  checkAccount(args);
  const list = [];
  const notFound = [];
  (args.ids || []).forEach((threadId) => {
    const emailIds = store.threadEmailIds(String(threadId));
    if (emailIds.length > 0) list.push({ id: threadId, emailIds });
    else notFound.push(threadId);
  });
  return {
    accountId: ACCOUNT_ID, state: store.state, list, notFound,
  };
}

// ---- */changes ----

// `pick` returns { created, updated, destroyed } ids for the type asked.
function changes(store, args, pick) {
  checkAccount(args);
  const since = store.changedSince(args.sinceState);
  if (since === null) throw new MethodError('cannotCalculateChanges');
  const { created = [], updated = [], destroyed = [] } = pick(since);
  return {
    accountId: ACCOUNT_ID,
    oldState: args.sinceState,
    newState: store.state,
    hasMoreChanges: false,
    created,
    updated,
    destroyed,
  };
}

// Emails changed since a state: newly archived ones are created, hidden
// ones count as destroyed, the rest (including un-hidden ones, which makes
// a client fetch them) as updated.
function splitByVisibility(store, since) {
  const created = new Set(since.createdIds);
  const visible = since.emailIds.filter((id) => store.emails.has(id));
  return {
    created: visible.filter((id) => created.has(id)),
    updated: visible.filter((id) => !created.has(id)),
    destroyed: since.emailIds.filter((id) => !store.emails.has(id) && !created.has(id)),
  };
}

function emailChanges(store, args) {
  return changes(store, args, (since) => splitByVisibility(store, since));
}

// Threads of the changed emails: destroyed when no visible email is left,
// created when every visible email in it is new since that state, else
// updated.
function threadChanges(store, args) {
  return changes(store, args, (since) => {
    const createdEmails = new Set(since.createdIds);
    const result = { created: [], updated: [], destroyed: [] };
    const seen = new Set();
    since.emailIds.forEach((emailId) => {
      const threadId = store.threads.threadOf.get(emailId) || `T${emailId.slice(1)}`;
      if (seen.has(threadId)) return;
      seen.add(threadId);
      const visible = store.threadEmailIds(threadId);
      if (visible.length === 0) result.destroyed.push(threadId);
      else if (visible.every((id) => createdEmails.has(id))) result.created.push(threadId);
      else result.updated.push(threadId);
    });
    return result;
  });
}

function mailboxChanges(store, args) {
  // Mailboxes whose counts changed: those recorded with each change (an
  // email's old and new mailboxes) plus where changed emails are now.
  const result = changes(store, args, (since) => {
    const mailboxIds = new Set(since.mailboxIds.filter((id) => store.mailboxes.has(id)));
    since.emailIds.forEach((id) => {
      const email = store.emails.get(id);
      if (email) Object.keys(email.mailboxIds).forEach((m) => mailboxIds.add(m));
    });
    return { updated: Array.from(mailboxIds) };
  });
  return {
    ...result,
    updatedProperties: result.updated.length > 0
      ? ['totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads'] : null,
  };
}

// ---- small ones ----

function searchSnippetGet(store, args) {
  checkAccount(args);
  return {
    accountId: ACCOUNT_ID,
    list: (args.emailIds || []).filter((id) => store.emails.has(id))
      .map((emailId) => ({ emailId, subject: null, preview: null })),
    notFound: (args.emailIds || []).filter((id) => !store.emails.has(id)),
  };
}

function queryChanges() {
  throw new MethodError('cannotCalculateChanges');
}

const METHODS = {
  'Core/echo': (store, args) => args,
  'Mailbox/get': mailboxGet,
  'Mailbox/query': mailboxQuery,
  'Mailbox/changes': mailboxChanges,
  'Mailbox/queryChanges': queryChanges,
  'Email/get': emailGet,
  'Email/query': emailQuery,
  'Email/set': emailSet,
  'Email/changes': emailChanges,
  'Email/queryChanges': queryChanges,
  'Thread/get': threadGet,
  'Thread/changes': threadChanges,
  'SearchSnippet/get': searchSnippetGet,
  'Identity/get': submission.identityGet,
  'EmailSubmission/get': submission.emailSubmissionGet,
  'EmailSubmission/query': submission.emailSubmissionQuery,
  'EmailSubmission/set': submission.emailSubmissionSet,
};

module.exports = {
  ACCOUNT_ID, MethodError, METHODS, bodyParts, resolveBlob,
};
