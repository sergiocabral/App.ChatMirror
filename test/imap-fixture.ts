import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls, { type TLSSocket } from 'node:tls';
import type { TestContext } from 'node:test';

// A small synthetic IMAP server with invented emails. It keeps every command it receives, so a test can
// prove that synchronizing never changes the inbox.
export type Part = {
  mime: string;
  body?: string | Buffer;
  parts?: Part[];
  encoding?: string;
  charset?: string;
  format?: string;
  name?: string;
  disposition?: string;
};
export type Mail = {
  from?: string;
  name?: string;
  subject?: string;
  to?: string[];
  cc?: string[];
  at?: number;
  content?: Part;
};
type Stored = {
  uid: number;
  at: number;
  envelope: string;
  structure: string;
  sections: Map<string, Buffer>;
};
type Session = { socket: TLSSocket; idle?: string; login?: string; open?: boolean };

const quoted = (value?: string) =>
  value === undefined ? 'NIL' : '"' + value.replace(/["\\]/g, '\\$&') + '"';
const word = (value: string) =>
  /^[\x20-\x7e]*$/.test(value) ? value : '=?UTF-8?B?' + Buffer.from(value).toString('base64') + '?=';
const address = (value: string, name?: string) => {
  const at = value.lastIndexOf('@');
  return `(${quoted(name && word(name))} NIL ${quoted(value.slice(0, at))} ${quoted(value.slice(at + 1))})`;
};
const addresses = (list?: string[]) => (list?.length ? `(${list.map((a) => address(a)).join('')})` : 'NIL');
const pairs = (list: (string | undefined)[][]) => {
  const set = list.filter(([, value]) => value !== undefined);
  return set.length ? `(${set.map(([key, value]) => quoted(key) + ' ' + quoted(value)).join(' ')})` : 'NIL';
};
const month = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const date = (at: number) => {
  const [y, m, d] = new Date(at).toISOString().slice(0, 10).split('-');
  return `${d}-${month[Number(m) - 1]}-${y}`;
};

function encode({ body = '', encoding }: Part) {
  const data = Buffer.from(body);
  if (encoding === 'base64')
    return Buffer.from(data.toString('base64').replace(/.{76}(?=.)/g, '$&\r\n') + '\r\n');
  return data;
}
function serialize(
  part: Part,
  id: string,
  sections: Map<string, Buffer>,
): { text: Buffer; structure: string } {
  const [type, subtype] = part.mime.split('/');
  const boundary = 'part-' + (id || 'root');
  const parameters = pairs([
    ['charset', part.charset],
    ['format', part.format],
    ['name', part.disposition ? undefined : part.name && word(part.name)],
    ['boundary', part.parts && boundary],
  ]);
  const headers = [
    `Content-Type: ${part.mime}` +
      (part.charset ? `; charset=${part.charset}` : '') +
      (part.format ? `; format=${part.format}` : '') +
      (part.name && !part.disposition ? `; name="${word(part.name)}"` : '') +
      (part.parts ? `; boundary="${boundary}"` : ''),
    part.encoding && `Content-Transfer-Encoding: ${part.encoding}`,
    part.disposition &&
      `Content-Disposition: ${part.disposition}` + (part.name ? `; filename="${word(part.name)}"` : ''),
  ].filter(Boolean);
  const disposition = part.disposition
    ? `(${quoted(part.disposition)} ${pairs([['filename', part.name && word(part.name)]])})`
    : 'NIL';
  let text: Buffer, structure: string;
  if (part.parts) {
    const children = part.parts.map((child, i) => serialize(child, (id ? id + '.' : '') + (i + 1), sections));
    text = Buffer.concat([
      ...children.flatMap((child) => [Buffer.from(`--${boundary}\r\n`), child.text, Buffer.from('\r\n')]),
      Buffer.from(`--${boundary}--\r\n`),
    ]);
    structure = `(${children.map((c) => c.structure).join('')} ${quoted(subtype)} ${parameters} NIL NIL)`;
  } else {
    text = encode(part);
    const lines = type === 'text' ? ' ' + text.toString('latin1').split('\n').length : '';
    structure = `(${quoted(type)} ${quoted(subtype)} ${parameters} NIL NIL ${quoted(part.encoding ?? '7bit')} ${text.length}${lines} NIL ${disposition} NIL NIL)`;
  }
  const head = Buffer.from(headers.join('\r\n') + '\r\n\r\n');
  sections.set(id || 'TEXT', text);
  sections.set(id ? id + '.MIME' : 'HEADER', head);
  return { text: Buffer.concat([head, text]), structure };
}

let folder: string | undefined;
function certificate(name: string) {
  folder ??= fs.mkdtempSync(path.join(os.tmpdir(), 'cm-tls-'));
  const key = path.join(folder, name + '.key'),
    cert = path.join(folder, name + '.crt');
  if (!fs.existsSync(cert))
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
        ...['-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
        ...['-keyout', key, '-out', cert],
      ],
      { stdio: 'ignore' },
    );
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), file: cert };
}
process.on('exit', () => folder && fs.rmSync(folder, { recursive: true, force: true }));

export class ImapServer {
  user = 'inbox@example.com';
  password = 'synthetic secret';
  validity = 7;
  next = 1;
  mails: Stored[] = [];
  trash: Stored[] = [];
  capabilities = 'IMAP4rev1 IDLE MOVE UIDPLUS SPECIAL-USE';
  hasTrash = true;
  // A refusal to answer every login with, such as "[UNAVAILABLE] Busy".
  refusal?: string;
  // Close the connection halfway through this section, once.
  cut?: string;
  // Emails that a listing leaves out, although the server still counts them.
  unlisted = new Set<number>();
  // An announcement in the middle of every answer about emails, such as a change of flags.
  noise?: string;
  logins = 0;
  commands: string[] = [];
  sessions = new Set<Session>();
  file: string;
  private server: tls.Server;
  constructor({ trusted = true } = {}) {
    const { key, cert, file } = certificate(trusted ? 'trusted' : 'other');
    this.file = file;
    if (trusted) tls.setDefaultCACertificates([...tls.getCACertificates('bundled'), cert.toString()]);
    this.server = tls.createServer({ key, cert }, (socket) => this.accept(socket));
  }
  async listen(t: TestContext) {
    this.server.listen(0, 'localhost');
    await once(this.server, 'listening');
    t.after(() => {
      this.server.close();
      for (const { socket } of this.sessions) socket.destroy();
    });
    return this;
  }
  get address() {
    const { port } = this.server.address() as { port: number };
    return 'localhost:' + port;
  }
  get login() {
    return { server: this.address, user: this.user, password: this.password };
  }
  // Without a structure of its own, an email has one line of plain text.
  deliver({ from = 'ana@example.com', name, subject, to = [this.user], cc, at = Date.now(), content }: Mail) {
    const sections = new Map<string, Buffer>();
    const { text, structure } = serialize(content ?? { mime: 'text/plain', body: 'Hello' }, '', sections);
    const head = `From: ${from}\r\nSubject: ${word(subject ?? '')}\r\n`;
    sections.set('', Buffer.concat([Buffer.from(head), text]));
    const sender = `(${address(from, name)})`;
    const envelope = `(${quoted(new Date(at).toUTCString())} ${quoted(subject && word(subject))} ${sender} ${sender} ${sender} ${addresses(to)} ${addresses(cc)} NIL NIL NIL)`;
    const uid = this.next++;
    this.mails.push({ uid, at, envelope, structure, sections });
    this.announce(`* ${this.mails.length} EXISTS`);
    return uid;
  }
  // An email that left comes back under its own number.
  restore(mail: Stored) {
    this.mails.push(mail);
    this.mails.sort((a, b) => a.uid - b.uid);
    this.announce(`* ${this.mails.length} EXISTS`);
  }
  // Another program removes an email from the inbox.
  expunge(uid: number) {
    const index = this.mails.findIndex((m) => m.uid === uid);
    const [mail] = this.mails.splice(index, 1);
    this.announce(`* ${index + 1} EXPUNGE`);
    return mail;
  }
  announce(line: string) {
    for (const s of this.sessions) if (s.open) s.socket.write(line + '\r\n');
  }
  drop() {
    for (const { socket } of this.sessions) socket.destroy();
  }
  private accept(socket: TLSSocket) {
    const session: Session = { socket };
    this.sessions.add(session);
    socket.on('close', () => this.sessions.delete(session));
    socket.on('error', () => {});
    socket.write('* OK Synthetic server ready\r\n');
    let pending = '';
    socket.on('data', (chunk) => {
      pending += chunk.toString('latin1');
      let end;
      while ((end = pending.indexOf('\r\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        this.handle(session, line);
      }
    });
  }
  private handle(session: Session, line: string) {
    const { socket } = session;
    const send = (text: string) => socket.write(text + '\r\n');
    if (line === 'DONE') {
      send(session.idle + ' OK Idle done');
      session.idle = undefined;
      return;
    }
    if (session.login) {
      const [, user, password] = Buffer.from(line, 'base64').toString().split('\0');
      const wrong = user !== this.user || password !== this.password;
      const refusal = this.refusal ?? (wrong && '[AUTHENTICATIONFAILED] Invalid credentials');
      send(session.login + (refusal ? ' NO ' + refusal : ' OK Welcome'));
      session.login = undefined;
      return;
    }
    const [, tag, name, args = ''] = /^(\S+) ((?:UID )?\S+) ?(.*)$/.exec(line)!;
    const command = name.toUpperCase();
    this.commands.push(command + ' ' + args);
    const ok = (text = 'Done') => send(`${tag} OK ${text}`);
    const inbox = () => {
      send('* FLAGS (\\Seen \\Deleted)');
      send(`* ${this.mails.length} EXISTS`);
      send(`* OK [UIDVALIDITY ${this.validity}] Valid`);
      send(`* OK [UIDNEXT ${this.next}] Next`);
      session.open = true;
    };
    switch (command) {
      case 'CAPABILITY':
        send('* CAPABILITY AUTH=PLAIN ' + this.capabilities);
        return ok();
      case 'AUTHENTICATE':
        this.logins++;
        session.login = tag;
        return send('+ ');
      case 'LIST':
        if (args.startsWith('"" ""')) send('* LIST (\\Noselect) "/" ""');
        else {
          send('* LIST (\\HasNoChildren) "/" INBOX');
          if (this.hasTrash && args.includes('*')) send('* LIST (\\HasNoChildren \\Trash) "/" "Old mail"');
        }
        return ok();
      case 'EXAMINE':
        inbox();
        return ok('[READ-ONLY] Open');
      case 'SELECT':
        inbox();
        return ok('[READ-WRITE] Open');
      case 'IDLE':
        session.idle = tag;
        return send('+ idling');
      case 'LOGOUT':
        send('* BYE Bye');
        ok();
        socket.end();
        return;
      case 'UID SEARCH': {
        const [, since] = /SINCE (\S+)/.exec(args) ?? [];
        const found = this.mails.filter(
          (m) => !this.unlisted.has(m.uid) && (!since || Date.parse(date(m.at)) >= Date.parse(since)),
        );
        send(['* SEARCH', ...found.map((m) => m.uid)].join(' '));
        return ok();
      }
      case 'UID FETCH':
        if (this.fetch(socket, args)) ok();
        return;
      case 'UID MOVE': {
        for (const mail of this.mails.filter((m) => includes(args.split(' ')[0], m.uid)))
          this.trash.push(this.expunge(mail.uid));
        return ok('Moved');
      }
      default:
        return ok();
    }
  }
  private fetch(socket: TLSSocket, args: string) {
    const [set] = args.split(' ', 1);
    if (this.noise) socket.write(this.noise + '\r\n');
    for (const [index, mail] of this.mails.entries()) {
      if (!includes(set, mail.uid)) continue;
      const out: Uint8Array[] = [Buffer.from(`* ${index + 1} FETCH (UID ${mail.uid}`)];
      if (args.includes('RFC822.SIZE'))
        out.push(Buffer.from(` RFC822.SIZE ${mail.sections.get('')!.length}`));
      if (args.includes('ENVELOPE')) out.push(Buffer.from(' ENVELOPE ' + mail.envelope));
      if (args.includes('INTERNALDATE')) {
        const time = new Date(mail.at).toISOString().slice(11, 19);
        out.push(Buffer.from(` INTERNALDATE "${date(mail.at)} ${time} +0000"`));
      }
      if (args.includes('BODYSTRUCTURE')) out.push(Buffer.from(' BODYSTRUCTURE ' + mail.structure));
      for (const [, name, start, length] of args.matchAll(
        /BODY(?:\.PEEK)?\[([^\]]*)\](?:<(\d+)\.(\d+)>)?/g,
      )) {
        const section = name.toUpperCase();
        const all = mail.sections.get(section);
        if (!all) continue;
        const part = start ? all.subarray(Number(start), Number(start) + Number(length)) : all;
        const head = ` BODY[${section}]${start ? `<${start}>` : ''} {${part.length}}\r\n`;
        out.push(Buffer.from(head), part);
        if (this.cut === section && (!start || Number(start) > 0)) {
          this.cut = undefined;
          socket.end(Buffer.concat(out).subarray(0, -Math.ceil(part.length / 2)));
          return false;
        }
      }
      out.push(Buffer.from(')\r\n'));
      socket.write(Buffer.concat(out));
    }
    return true;
  }
}
const includes = (set: string, uid: number) =>
  set.split(',').some((item) => {
    const [from, to = from] = item.split(':').map((n) => (n === '*' ? Infinity : Number(n)));
    return uid >= from && uid <= to;
  });
