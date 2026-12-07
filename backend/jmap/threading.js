// Conversations, Gmail style: two messages are in the same thread when one
// refers to the other (In-Reply-To / References) AND their subjects match
// once "Re:", "Fwd:", "Antw:", "[list]" and the like are stripped -- so a
// reply that changes the subject starts a new conversation, and two
// unrelated mails that happen to share a subject stay apart.
//
// Implemented as a union-find over (Message-ID, normalized subject) nodes:
// an email joins its own node with the node of every Message-ID it refers
// to, under its own subject. Two replies to a message the archive doesn't
// have still end up together (they share that node). A thread stops
// growing at MAX_THREAD_EMAILS, like Gmail's 100.
//
// Thread ids: "T" + the id suffix of the thread's oldest email, so a
// single-email thread keeps the id it had before threading existed. Once
// the server runs, an email's thread never changes (JMAP: threadId is
// immutable); a new message joins the thread of the message it replies to,
// and a link between two existing threads only merges them at the next
// server start.

const MAX_THREAD_EMAILS = 100;

const PREFIX_RE = new RegExp(
  '^\\s*(?:'
  + '(?:re|fw|fwd|aw|wg|antw|antwoord|doorst|tr|sv|vs|rif|r)\\s*(?:\\[\\d+\\]|\\(\\d+\\))?\\s*:'
  + '|\\[[^\\]]*\\]'
  + ')\\s*',
  'i',
);

function normalizeSubject(subject) {
  let text = String(subject || '').replace(/\s+/g, ' ').trim();
  for (;;) {
    const next = text.replace(PREFIX_RE, '');
    if (next === text) break;
    text = next;
  }
  return text.replace(/\s*\((?:fwd|fw)\)\s*$/i, '').trim().toLowerCase();
}

// Message-IDs (with their angle brackets) in a header value.
function messageIdsIn(text) {
  return String(text || '').match(/<[^<>\s]+>/g) || [];
}

// In-Reply-To first, then References (newest reference last), no repeats.
function referencesOf(inReplyTo, references) {
  return Array.from(new Set([...messageIdsIn(inReplyTo), ...messageIdsIn(references)]));
}

// Node keys of an email: its own Message-ID and each one it refers to,
// all under its own normalized subject.
function nodesOf(email) {
  const subject = normalizeSubject(email.subject);
  const ids = [email.messageId, ...(email.threadRefs || [])].filter(Boolean);
  return Array.from(new Set(ids)).map((id) => `${id}\u0000${subject}`);
}

const threadIdOf = (email) => `T${email.id.slice(1)}`;

class Threads {
  constructor() {
    this.threadOf = new Map(); // email id -> thread id
    this.members = new Map(); // thread id -> Set of email ids
    this.nodeThread = new Map(); // node key -> thread id
  }

  // Threads a whole set of emails at once (server start): linked threads
  // merge here, up to MAX_THREAD_EMAILS each.
  build(emails) {
    const ordered = Array.from(emails).sort((a, b) => (a.sortTime - b.sortTime)
      || (a.id < b.id ? -1 : 1));
    const parent = new Map();
    const size = new Map();
    const find = (node) => {
      let root = node;
      while (parent.get(root) !== root) root = parent.get(root);
      let cursor = node;
      while (parent.get(cursor) !== root) {
        const next = parent.get(cursor);
        parent.set(cursor, root);
        cursor = next;
      }
      return root;
    };
    const touch = (node) => {
      if (!parent.has(node)) {
        parent.set(node, node);
        size.set(node, 0);
      }
    };
    const nodesByEmail = new Map();
    ordered.forEach((email) => {
      const nodes = nodesOf(email);
      nodesByEmail.set(email.id, nodes);
      nodes.forEach(touch);
      size.set(find(nodes[0]), size.get(find(nodes[0])) + 1);
      nodes.slice(1).forEach((node) => {
        const a = find(nodes[0]);
        const b = find(node);
        if (a === b || size.get(a) + size.get(b) > MAX_THREAD_EMAILS) return;
        // Keep the root that got there first, so the oldest email names it.
        parent.set(b, a);
        size.set(a, size.get(a) + size.get(b));
      });
    });

    const rootThread = new Map();
    ordered.forEach((email) => {
      const root = find(nodesByEmail.get(email.id)[0]);
      if (!rootThread.has(root)) rootThread.set(root, threadIdOf(email));
      this.join(email, rootThread.get(root));
    });
    parent.forEach((_, node) => {
      const root = find(node);
      if (rootThread.has(root)) this.nodeThread.set(node, rootThread.get(root));
    });
  }

  // Threads one email that arrived while the server runs. Returns its
  // thread id (an existing thread's, or a new one).
  add(email) {
    if (this.threadOf.has(email.id)) return this.threadOf.get(email.id);
    // Nodes in order: its own Message-ID (a sent draft's archived copy),
    // then what it replies to (In-Reply-To), then older references.
    const nodes = nodesOf(email);
    const existing = nodes.map((node) => this.nodeThread.get(node))
      .find((id) => id && (this.members.get(id) || new Set()).size < MAX_THREAD_EMAILS);
    const threadId = existing || threadIdOf(email);
    nodes.forEach((node) => {
      if (!this.nodeThread.has(node)) this.nodeThread.set(node, threadId);
    });
    this.join(email, threadId);
    return threadId;
  }

  join(email, threadId) {
    this.threadOf.set(email.id, threadId);
    if (!this.members.has(threadId)) this.members.set(threadId, new Set());
    this.members.get(threadId).add(email.id);
    email.threadId = threadId; // eslint-disable-line no-param-reassign
  }

  // Forgets an email (a discarded or sent draft). Its nodes stay known, so
  // the sent copy, which keeps the draft's id, lands in the same thread.
  remove(email) {
    const threadId = this.threadOf.get(email.id);
    if (!threadId) return;
    this.threadOf.delete(email.id);
    const set = this.members.get(threadId);
    set.delete(email.id);
    if (set.size === 0) this.members.delete(threadId);
  }

  emailIdsOf(threadId) {
    return Array.from(this.members.get(threadId) || []);
  }
}

module.exports = {
  Threads, normalizeSubject, referencesOf, messageIdsIn, MAX_THREAD_EMAILS,
};
