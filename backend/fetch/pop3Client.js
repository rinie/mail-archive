const net = require('node:net');
const tls = require('node:tls');

// Minimal POP3 client (RFC 1939) for downloading mail: USER/PASS, UIDL,
// RETR, DELE, QUIT. DELE is only used for a source with
// deleteAfterArchive (pop3Source.js); the server removes marked messages
// only at QUIT, so a broken connection deletes nothing. Byte-exact:
// responses are handled as Buffers and multi-line responses are
// dot-unstuffed per RFC 1939 section 3.

const TERMINATOR = Buffer.from('\r\n.\r\n', 'latin1');

class Pop3Client {
  constructor({
    host, port = 995, secure = true, tls: tlsOptions = {}, timeoutMs = 60000,
  }) {
    Object.assign(this, {
      host, port, secure, tlsOptions, timeoutMs,
    });
    this.buffer = Buffer.alloc(0);
    this.waiter = null;
    this.socket = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const onConnect = () => this.readLine().then((line) => {
        if (!line.startsWith('+OK')) throw new Error(`POP3 greeting: ${line}`);
        resolve();
      }).catch(reject);
      this.socket = this.secure
        ? tls.connect({
          host: this.host, port: this.port, servername: this.host, ...this.tlsOptions,
        }, onConnect)
        : net.connect({ host: this.host, port: this.port }, onConnect);
      this.socket.setTimeout(this.timeoutMs, () => this.socket.destroy(new Error('POP3 timeout')));
      this.socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.wake();
      });
      this.socket.on('error', (err) => {
        this.failure = err;
        this.wake();
        reject(err);
      });
      this.socket.on('close', () => {
        this.closed = true;
        this.wake();
      });
    });
  }

  wake() {
    if (this.waiter) {
      const { waiter } = this;
      this.waiter = null;
      waiter();
    }
  }

  async waitFor(find) {
    for (;;) {
      const found = find();
      if (found !== null) return found;
      if (this.failure) throw this.failure;
      if (this.closed) throw new Error('POP3 connection closed');
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        this.waiter = resolve;
      });
    }
  }

  async readLine() {
    return this.waitFor(() => {
      const end = this.buffer.indexOf('\r\n', 0, 'latin1');
      if (end === -1) return null;
      const line = this.buffer.subarray(0, end).toString('latin1');
      this.buffer = this.buffer.subarray(end + 2);
      return line;
    });
  }

  // Multi-line body after a +OK line: up to "\r\n.\r\n", dot-unstuffed.
  async readMultiline() {
    const body = await this.waitFor(() => {
      if (this.buffer.length >= 3 && this.buffer.subarray(0, 3).toString('latin1') === '.\r\n') {
        this.buffer = this.buffer.subarray(3);
        return Buffer.alloc(0);
      }
      const end = this.buffer.indexOf(TERMINATOR);
      if (end === -1) return null;
      const data = this.buffer.subarray(0, end + 2);
      this.buffer = this.buffer.subarray(end + TERMINATOR.length);
      return data;
    });
    return Buffer.from(body.toString('latin1').replace(/(^|\r\n)\.\./g, '$1.'), 'latin1');
  }

  async command(line, { multiline = false } = {}) {
    this.socket.write(`${line}\r\n`);
    const status = await this.readLine();
    if (!status.startsWith('+OK')) {
      const shown = line.startsWith('PASS ') ? 'PASS ***' : line;
      throw new Error(`POP3 ${shown} failed: ${status}`);
    }
    return multiline ? this.readMultiline() : status;
  }

  async login(user, pass) {
    await this.command(`USER ${user}`);
    await this.command(`PASS ${pass}`);
  }

  // [{ number, uidl }]
  async uidl() {
    const body = await this.command('UIDL', { multiline: true });
    return body.toString('latin1').split('\r\n').filter(Boolean).map((line) => {
      const [number, uidl] = line.trim().split(/\s+/);
      return { number: Number(number), uidl };
    });
  }

  async retr(number) {
    return this.command(`RETR ${number}`, { multiline: true });
  }

  // Marks a message for deletion; the server removes it at QUIT.
  async dele(number) {
    return this.command(`DELE ${number}`);
  }

  async quit() {
    try {
      await this.command('QUIT');
    } catch {
      // closing anyway
    }
    this.socket.end();
  }
}

module.exports = { Pop3Client };
