import fs from 'node:fs';
import path from 'node:path';
import {
  ImapFlow,
  type FetchMessageObject,
  type FetchQueryObject,
  type MessageAddressObject,
  type MessageStructureObject,
} from 'imapflow';
import { atomic } from '../core/disk.ts';
import {
  check,
  clean,
  dayMs,
  LoginRequired,
  Gone,
  Partly,
  PublicError,
  wait,
  type Chat,
  type Client,
  type Hooks,
  type Message,
  type Pair,
} from '../core/model.ts';
import { decoded, htmlText, joinLines, printable, utf8 } from './email-text.ts';

type Login = { host: string; port: number; user: string; password: string };
type File = { pointer: string; name: string; mime: string };

const inbox = 'INBOX';
// Pointers. A part number keeps the exact bytes of a file, and a body is converted to UTF-8 if it declares
// its encoding. The entire original serves an email whose structure cannot be trusted.
const whole = 'source';
const bodyOf = (part: string) => 'body ' + part;
const maxFiles = 50;
const maxText = 65536;
const maxBody = 1024 ** 2;

export function emailLogin({ server = '', user = '', password = '' }: Partial<Pair>): Login {
  const [, host, port = '993'] =
    /^([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::(\d{1,5}))?$/i.exec(server) ?? [];
  check(
    host && Number(port) > 0 && Number(port) < 65536,
    'Enter an IMAP server such as imap.example.com or imap.example.com:993.',
  );
  check(user && !/[\x00-\x1f\x7f]/.test(user), 'Enter the user, usually the full email address.');
  check(password, 'Enter the password.');
  return { host: host.toLowerCase(), port: Number(port), user, password };
}
export const emailIdentity = ({ user, host }: Pick<Login, 'user' | 'host'>) =>
  (user.includes('@') ? user : user + '@' + host).toLowerCase();
const loginFile = (dir: string) => path.join(dir, 'login.json');
function savedLogin(dir: string): Login {
  if (!fs.existsSync(loginFile(dir))) throw new LoginRequired();
  return JSON.parse(fs.readFileSync(loginFile(dir), 'utf8'));
}

function connection({ host, port, user, password }: Login) {
  const imap = new ImapFlow({
    host,
    port,
    secure: true,
    auth: { user, pass: password },
    logger: false,
    connectionTimeout: 30000,
    clientInfo: { name: 'ChatMirror', version: false, vendor: false, 'support-url': false, os: false },
  });
  // The connection closes after any error. Only the close matters.
  imap.on('error', () => {});
  return imap;
}
async function disconnect(imap: ImapFlow) {
  if (imap.usable) await Promise.race([imap.logout().catch(() => {}), wait(2000)]);
  imap.close();
}
async function numbers(imap: ImapFlow, since?: Date) {
  const found = await imap.search(since ? { since } : { all: true }, { uid: true, strict: true });
  if (!Array.isArray(found)) throw Error('Inbox listing refused');
  return found;
}
// Never take a partial list for deletions. An email that arrives in between only asks for another look.
async function everything(imap: ImapFlow) {
  for (let i = 0; i < 5; i++) {
    const all = await numbers(imap);
    await imap.noop();
    if (imap.mailbox && all.length >= imap.mailbox.exists) return all;
  }
  throw Error('Incomplete inbox listing');
}

// A refused login needs a person. Anything else is retried with a growing delay.
export function emailFailure(error: unknown, interactive: boolean) {
  if (error instanceof PublicError) return error;
  const e = error as { authenticationFailed?: boolean; serverResponseCode?: string; code?: string };
  const busy = ['UNAVAILABLE', 'SERVERBUG', 'INUSE', 'LIMIT'].includes(e.serverResponseCode ?? '');
  if (e.authenticationFailed && !busy) return new LoginRequired('The server refused this user or password.');
  if (!interactive) return error;
  if (busy) return new PublicError('The server is busy. Try again in a few minutes.');
  return new PublicError(
    /CERT|SIGNATURE|ISSUER|SSL|TLS/.test(e.code ?? '')
      ? 'The server did not offer a secure connection with a valid certificate. Check the address and port.'
      : 'Could not reach the server. Check the address and port.',
  );
}

const extensions: Record<string, string> = {
  'application/gzip': '.gz',
  'application/json': '.json',
  'application/pdf': '.pdf',
  'application/xml': '.xml',
  'application/zip': '.zip',
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'message/rfc822': '.eml',
  'text/calendar': '.ics',
  'text/csv': '.csv',
  'text/html': '.html',
  'text/plain': '.txt',
  'text/xml': '.xml',
};
const givenName = (node: MessageStructureObject) =>
  node.dispositionParameters?.filename ||
  node.parameters?.name ||
  (node.type === 'message/rfc822' && node.envelope?.subject) ||
  '';
function fileName(given: string, mime: string, fallback: string) {
  const name = [...clean(given.replace(/[\\/]/g, '_')).trim()].slice(0, 200).join('') || fallback;
  return /\.[a-z0-9]{1,10}$/i.test(name) ? name : name + (extensions[mime] ?? '');
}
function leaves(node: MessageStructureObject): MessageStructureObject[] {
  // An attached email stays whole, as one file.
  return node.childNodes && node.type !== 'message/rfc822' ? node.childNodes.flatMap(leaves) : [node];
}
// The bodies to try for the page, and every other part as a file. Nothing is left only on the server.
export function emailParts(structure?: MessageStructureObject) {
  const nodes = structure ? leaves(structure) : [];
  const address = (node: MessageStructureObject) => node.part || 'TEXT';
  const body = (mime: string) =>
    nodes.find((n) => n.type === mime && n.size && n.disposition !== 'attachment' && !givenName(n));
  const plain = body('text/plain'),
    html = body('text/html');
  const files = nodes
    // Base64 of nothing may still have a line break.
    .filter((n) => n !== plain && n !== html && (n.size ?? 0) > (n.encoding === 'base64' ? 3 : 0))
    .map((n, i): File => ({
      pointer: address(n),
      mime: n.type,
      name: fileName(givenName(n), n.type, 'attachment-' + (i + 1)),
    }));
  if (html) files.push({ pointer: bodyOf(address(html)), mime: html.type, name: 'message.html' });
  const original = { pointer: whole, mime: 'message/rfc822', name: 'message.eml' };
  return {
    plain: plain && address(plain),
    html: html && address(html),
    // This text may not fit on a page and then takes a file too.
    long: (plain?.size ?? 0) > maxText,
    files: structure && files.length <= maxFiles ? files : [original],
  };
}

const line = (value = '') =>
  [...clean(value.slice(0, 4000)).replace(/\s+/g, ' ').trim()].slice(0, 1000).join('');
const person = (a: MessageAddressObject) => {
  const name = line(a.name),
    address = line(a.address);
  return name && address && name !== address ? `${name} <${address}>` : name || address;
};
export function emailHeader(envelope: FetchMessageObject['envelope'], identity: string) {
  const { from: [from] = [], to = [], cc = [], subject } = envelope ?? {};
  const id = line(from?.address).toLowerCase();
  const address = /^[^\s@]+@[^\s@]+$/.test(id) && id.length < 255 ? id : 'unknown@invalid';
  const chat: Chat = { id: address, name: line(from?.name) || address, kind: 'email' };
  const lines: string[] = [];
  // The recipients only matter when this account is not the only one.
  if ([...to, ...cc].some((a) => a.address?.toLowerCase() !== identity))
    for (const [label, list] of [
      ['To', to],
      ['Cc', cc],
    ] as const) {
      const rest = list.length > 20 ? ` and ${list.length - 20} more` : '';
      if (list.length) lines.push(label + ': ' + list.slice(0, 20).map(person).join(', ') + rest);
    }
  return {
    chat,
    from: (from && person(from)) || address,
    subject: 'Subject: ' + (line(subject) || '(none)'),
    recipients: lines,
  };
}

// Move emails to the server's Trash. Return the moved ones and the ones that were not in the inbox, of which
// only a copy is left. The caller already knew that some had left. It uses a short connection of its own, as
// the one that synchronizes is read-only and stops with the account.
export async function discard(dir: string, ids: string[], removed: Set<string>) {
  const imap = connection(savedLogin(dir));
  try {
    await imap.connect();
  } catch (e) {
    imap.close();
    throw emailFailure(e, true);
  }
  try {
    const prefix = (await imap.mailboxOpen(inbox)).uidValidity + '.';
    // An old number no longer tells which email it was, and that email may still be there.
    check(
      ids.every((id) => id.startsWith(prefix) || removed.has(id)),
      'The server renumbered this inbox. Resume sync and preview again. Nothing was deleted.',
    );
    const present = async () => {
      const here = new Set((await everything(imap)).map((uid) => prefix + uid));
      return new Set(ids.filter((id) => here.has(id)));
    };
    const before = await present();
    if (before.size) {
      const trash = (await imap.list()).find((box) => box.specialUse === '\\Trash');
      check(trash, 'This server has no Trash. Nothing was deleted.');
      // Without either, a server can only remove every email that any program marked as deleted.
      check(
        imap.capabilities.has('MOVE') || imap.capabilities.has('UIDPLUS'),
        'This server cannot move single emails safely. Nothing was deleted.',
      );
      const uids = [...before].map((id) => Number(id.slice(prefix.length)));
      for (let i = 0; i < uids.length; i += 100)
        if (!(await imap.messageMove(uids.slice(i, i + 100), trash.path, { uid: true })))
          throw Error('Move refused');
    }
    const after = before.size ? await present() : before;
    return {
      moved: [...before].filter((id) => !after.has(id)),
      absent: ids.filter((id) => !before.has(id)),
    };
  } catch (e) {
    if (e instanceof PublicError) throw e;
    throw new Partly('The deletion was interrupted. Preview and confirm again to finish it.');
  } finally {
    await disconnect(imap);
  }
}

export class Email implements Client {
  dir: string;
  hooks: Hooks;
  login!: Login;
  imap!: ImapFlow;
  closed = false;
  since?: number;
  timer?: NodeJS.Timeout;
  // Handled on this connection, including emails outside the local archive.
  seen = new Set<string>();
  again = false;
  running?: Promise<void>;
  constructor(dir: string, hooks: Hooks) {
    this.dir = dir;
    this.hooks = hooks;
  }
  async start(pair?: Pair) {
    this.login = pair ? emailLogin(pair) : savedLogin(this.dir);
    const imap = (this.imap = connection(this.login));
    try {
      await imap.connect();
      // Read-only: synchronizing can neither delete nor mark anything as read.
      await imap.mailboxOpen(inbox, { readOnly: true });
    } catch (e) {
      imap.close();
      throw emailFailure(e, !!pair);
    }
    if (this.closed) return;
    if (!imap.usable) throw Error('Connection closed');
    imap.on('close', () => {
      clearInterval(this.timer);
      if (!this.closed) this.hooks.stopped(false);
    });
    this.hooks.ready(emailIdentity(this.login));
    // Another mailbox was refused above, and the saved login stays.
    if (pair && !this.closed) atomic(loginFile(this.dir), JSON.stringify(this.login));
    const changed = () => {
      if (this.closed || this.since === undefined) return;
      this.refresh().catch((e) => {
        // A public error comes from the session, which already recorded its reason.
        if (!this.closed && imap.usable && !(e instanceof PublicError))
          this.hooks.gap('New emails could not be imported. Resume sync.');
      });
    };
    imap.on('exists', changed);
    imap.on('expunge', changed);
    // The server announces changes. This only covers a lost announcement.
    this.timer = setInterval(changed, 15 * 60000).unref();
  }
  history(since: number) {
    this.since = since;
    this.seen.clear();
    return this.refresh();
  }
  // One pass at a time. A change during a pass asks for another one.
  private refresh() {
    this.again = true;
    this.running ??= (async () => {
      try {
        while (this.again && !this.closed) {
          this.again = false;
          await this.reconcile();
        }
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }
  private get mailbox() {
    if (!this.imap.mailbox) throw Error('No open inbox');
    return this.imap.mailbox;
  }
  private async reconcile() {
    const prefix = this.mailbox.uidValidity + '.';
    const all = await everything(this.imap);
    // Dates have no time zone in a search. The exact limit applies below.
    const recent = this.since ? await numbers(this.imap, new Date(this.since - dayMs)) : all;
    const ids = new Set(all.map((uid) => prefix + uid));
    // One that left is new if it comes back.
    for (const id of this.seen) if (!ids.has(id)) this.seen.delete(id);
    const saved = this.hooks.inbox(ids);
    const wanted = recent.filter((uid) => !saved.has(prefix + uid) && !this.seen.has(prefix + uid)).reverse();
    for (let i = 0; i < wanted.length; i += 50) {
      const uids = wanted.slice(i, i + 50);
      const found = await this.describe(uids);
      for (const uid of uids) {
        if (this.closed) return;
        const id = prefix + uid;
        try {
          const item = found.get(uid);
          if (!item?.internalDate) throw Error('Email not described');
          const at = new Date(item.internalDate).getTime() || Date.now();
          if (at >= this.since!)
            for (const m of (await this.read(id, at, item)).reverse()) await this.hooks.receive(m, true);
          this.seen.add(id);
        } catch (e) {
          if (e instanceof PublicError || !this.imap.usable) throw e;
          // It may just have left the inbox. The pass already requested by that change tells.
          if (!this.again) this.hooks.gap('An email could not be imported. Resume sync to try again.');
        }
      }
    }
  }
  // Only a row with a date describes an email. A server also announces changes of flags in rows of their own.
  private async describe(uids: number[]) {
    const found = new Map<number, FetchMessageObject>();
    const ask = async (range: number[], query: FetchQueryObject) => {
      for (const row of await this.imap.fetchAll(range, query, { uid: true }))
        found.set(row.uid, { ...found.get(row.uid), ...row });
      return uids.filter((uid) => !found.get(uid)?.internalDate);
    };
    let missing = await ask(uids, { envelope: true, internalDate: true, bodyStructure: true });
    // The library skips an answer that it cannot parse. That email still arrives, as its original.
    if (missing.length) missing = await ask(missing, { envelope: true, internalDate: true });
    if (missing.length) missing = await ask(missing, { internalDate: true });
    // If it just left the inbox, the server tells now.
    if (missing.length) await this.imap.noop();
    return found;
  }
  // The beginning is enough for the page.
  private async body(uid: string, part: string, html = false) {
    const { meta, content } = await this.imap.download(uid, part, {
      uid: true,
      maxBytes: maxBody,
      decodeText: false,
    });
    if (!content) throw Error('Missing email body');
    const chunks: Buffer[] = [];
    for await (const chunk of content) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    let text = decoded(data, meta.charset);
    if (html) text = htmlText(text);
    text = printable(text);
    if (meta.flowed && !html) text = joinLines(text, meta.delSp ? '' : ' ');
    return { text, more: data.length >= maxBody || text.length > maxText };
  }
  private async read(id: string, at: number, item: FetchMessageObject): Promise<Message[]> {
    const uid = String(item.uid);
    const { plain, html, long, files } = emailParts(item.bodyStructure);
    const { chat, from, subject, recipients } = emailHeader(item.envelope, emailIdentity(this.login));
    if (this.hooks.cleaned(chat.id, at, long || files.length > 0)) return [];
    let { text: body, more } = plain ? await this.body(uid, plain) : { text: '', more: false };
    if (more && files[0]?.pointer !== whole)
      files.push({ pointer: bodyOf(plain!), mime: 'text/plain', name: 'message.txt' });
    if (!body && html) {
      const page = await this.body(uid, html, true);
      body = page.text;
      more ||= page.more;
    }
    if (more) body = body.slice(0, maxText) + '\n\n[Continues in the attached file]';
    // A record holds one file, so an email with more files takes more records.
    return (files.length ? files : [undefined]).map((file, n) => {
      const header = [subject];
      if (!n) header.push(...recipients);
      if (files.length > 1) header.push(`File ${n + 1} of ${files.length}`);
      return {
        chat,
        from,
        at,
        mine: false,
        // Two digits keep the files in order wherever records are sorted by ID.
        id: n ? id + '.' + String(n + 1).padStart(2, '0') : id,
        text: (header.join('\n') + '\n\n' + (n ? '' : body.trim())).trim(),
        media: file && { name: file.name, mime: file.mime },
        pointer: file?.pointer,
      };
    });
  }
  async download(m: Message) {
    const [mailbox, uid] = m.id.split('.');
    if (!m.pointer || String(this.mailbox.uidValidity) !== mailbox) throw new Gone('Attachment unavailable.');
    const [part, body] = m.pointer.split(' ').reverse();
    const { meta, content } = await this.imap.download(uid, part === whole ? undefined : part, {
      uid: true,
      decodeText: false,
    });
    if (!content) throw new Gone('Attachment unavailable.');
    return body ? utf8(content, meta.charset, m.media?.mime === 'text/html') : content;
  }
  async resolve(): Promise<Chat> {
    throw new PublicError('Email accounts only receive.');
  }
  async send(): Promise<Message> {
    throw new PublicError('Email accounts only receive.');
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    if (this.imap) await disconnect(this.imap);
  }
}
