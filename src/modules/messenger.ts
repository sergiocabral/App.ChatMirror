import { hash } from '../core/disk.ts';
import {
  check,
  fold,
  Partly,
  PublicError,
  Refused,
  target as recipient,
  Uncertain,
  type Account,
  type Chat,
  type Message,
  type Sent,
} from '../core/model.ts';
import { asChat, inOrder, record, type Mirror, type Row } from './mirror.ts';
import { canonical, displayName, named } from './addresses.ts';
import { relate } from './keeping.ts';
import { browseChats } from './browse.ts';
import { asEmoji, usual } from './reactions.ts';
import { Transfers } from './transfer.ts';
import type { Sessions } from '../core/sessions.ts';

type Send = { chat?: string; target?: string; message?: string; text?: string; upload?: string; key: string };
type Receipt = { signature: string; status: string; result: string | null };
// An unconfirmed message waits here, and joins the archive if the provider accepts it after all.
type Result = {
  chat: string;
  id?: string;
  at?: number;
  // Only when this conversation keeps no copy.
  archived?: false;
  error?: string;
  message?: Message;
};

function finish(m: Mirror, a: Account, request: string, status: string, result: Result) {
  m.store.run(
    'UPDATE requests SET status=?,result=? WHERE account=? AND key=?',
    status,
    JSON.stringify(result),
    a.id,
    request,
  );
}
// The provider took the message. It joins the archive together with its receipt.
function accept(m: Mirror, a: Account, request: string, sent: Sent) {
  const { store } = m;
  return store.tx(() => {
    let kept = !sent.temporary && store.account(a.id).active !== -1;
    try {
      // Sending to a new person is when WhatsApp tells the other address, which their answer uses.
      relate(store, a, [sent.chat.id]);
      // Use the very same ingestion path as an incoming event. Echoes deduplicate on the provider ID.
      if (kept) m.ingest(a, sent);
      kept &&= m.keeps(a, sent.chat) !== 'nothing';
    } catch {
      m.gap(a, 'An accepted message is missing locally. Resume history.');
    }
    const result: Result = { chat: canonical(store, a, sent.chat.id), id: sent.id, at: sent.at };
    if (!kept) result.archived = false;
    finish(m, a, request, 'accepted', result);
    return result;
  });
}
// The provider answered after the time limit.
export function settle(m: Mirror, a: Account, id: string, reason?: string) {
  const r = m.store.one<{ key: string; result: string }>(
    "SELECT key,result FROM requests WHERE account=? AND status='unknown' AND json_extract(result,'$.id')=?",
    a.id,
    id,
  );
  if (!r) return;
  const { message, ...result }: Result = JSON.parse(r.result);
  if (reason) return finish(m, a, r.key, 'refused', { chat: result.chat, error: reason });
  if (message) accept(m, a, r.key, message);
  else finish(m, a, r.key, 'accepted', { ...result, archived: false });
}
// The name of a request in the index. Nobody else can look it up or repeat it.
export const requestId = (owner: string, key: string) => hash(owner + '\n' + key);
export class Messenger {
  sessions: Sessions;
  files: Transfers;
  // The provider has these, and the disk had no room for the note about them.
  private owed = new Map<string, Sent>();
  // The last reaction on its way to each message.
  private reacting = new Map<string, Promise<unknown>>();
  constructor(sessions: Sessions) {
    this.sessions = sessions;
    this.files = new Transfers(sessions.m);
  }
  list(
    a: Account,
    chat: string | undefined,
    query: string | undefined,
    limit: number,
    offset: number,
    allowed?: string[],
  ) {
    const show = named(this.sessions.s, a, allowed);
    const where = ['account=?'];
    const params: (string | number)[] = [a.id];
    if (chat) {
      where.push('chat=?');
      params.push(chat);
    }
    if (allowed) {
      where.push('chat IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(allowed));
    }
    if (query) {
      where.push(`(instr(fold(concat_ws(char(10),json_extract(data,'$.text'),json_extract(data,'$.media.name'))),?)>0 OR EXISTS
    (SELECT 1 FROM json_each(messages.data,'$.versions') WHERE instr(fold(json_extract(value,'$.text')),?)>0))`);
      params.push(fold(query), fold(query));
    }
    return this.sessions.s
      .all<Row>(
        'SELECT * FROM messages WHERE ' +
          where.join(' AND ') +
          ' ORDER BY ' +
          inOrder('DESC') +
          ' LIMIT ? OFFSET ?',
        ...params,
        limit,
        offset,
      )
      .map((row) => show(record(row)));
  }
  // A stretch of a conversation, the newest first. Its messages say where it is, because others keep arriving.
  // Nothing comes back if it is still the known one.
  page(
    a: Account,
    chat: string,
    at: { older?: string; newer?: string; around?: string; since?: number; until?: number; known?: string },
  ) {
    const { s, m } = this.sessions,
      show = named(s, a),
      size = 50;
    const beside = (id: string, newer: boolean, limit = size) => m.beside(a, chat, id, newer, limit);
    let rows: Row[];
    const middle = at.around ? m.row(a, chat, at.around) : undefined;
    check(!at.around || middle, 'Message not found.');
    if (middle)
      rows = [...beside(middle.id, true, size / 2).reverse(), middle, ...beside(middle.id, false, size / 2)];
    else if (at.older) rows = beside(at.older, false);
    else if (at.newer) rows = beside(at.newer, true).reverse();
    else
      rows = s.all<Row>(
        `SELECT * FROM messages WHERE account=? AND chat=? AND at BETWEEN ? AND ? ORDER BY ${inOrder('DESC')} LIMIT ?`,
        a.id,
        chat,
        at.since ?? 0,
        at.until ?? Number.MAX_SAFE_INTEGER,
        at.since === undefined ? size : 4 * size,
      );
    const [first, last] = [rows[0], rows.at(-1)];
    const quote = (id: string) => {
      const row = m.row(a, chat, id);
      if (!row) return;
      const { from, mine, text, media } = show(record(row));
      return { from, mine, text: text.slice(0, 200), file: media && { name: media.name, mime: media.mime } };
    };
    const stretch = {
      rows: rows.map((row) => {
        const r = show(record(row));
        return { ...r, download: row.download, quote: r.replyTo && quote(r.replyTo) };
      }),
      // A long stretch comes without its beginning.
      cut: at.since !== undefined && rows.length === 4 * size,
      older: !!last && beside(last.id, false, 1).length > 0,
      newer: !!first && beside(first.id, true, 1).length > 0,
    };
    const mark = hash(JSON.stringify(stretch));
    return mark === at.known ? { mark } : { ...stretch, mark };
  }
  receipt(owner: string, a: Account, key: string) {
    const request = requestId(owner, key),
      sent = this.owed.get(request);
    if (sent)
      try {
        accept(this.sessions.m, a, request, sent);
        this.owed.delete(request);
      } catch {
        // There is still no room.
      }
    const r = this.sessions.s.one<Receipt>('SELECT * FROM requests WHERE account=? AND key=?', a.id, request);
    check(r, 'Operation not found.');
    const { message, ...result }: Partial<Result> = JSON.parse(r.result || '{}');
    return { status: r.status === 'pending' ? 'pending or unknown' : r.status, ...result };
  }
  // Who a typed number or username is, before anything is written.
  async find(a: Account, typed: string) {
    check(a.provider !== 'email', 'Email accounts only receive.');
    const { s } = this.sessions,
      target = recipient(typed);
    const to = await this.sessions.client(a).resolve(target);
    relate(s, a, [to.id]);
    const [chat] = browseChats(s, a.id, [canonical(s, a, to.id)], 'all', '', 0, 1).rows;
    return chat ?? { target, label: displayName(to.name) || target, kind: 'Direct' };
  }
  async send(owner: string, a: Account, args: Send) {
    check(a.provider !== 'email', 'Email accounts only receive.');
    const { chat, message, text = '', upload, key } = args;
    const target = args.target && recipient(args.target);
    check(!!chat !== !!target, 'Choose exactly one chat or new target.');
    check(text.trim() || upload, 'Provide text or an attachment.');
    check(!message || chat, 'Replies need an existing conversation.');
    const { s, m } = this.sessions;
    const request = requestId(owner, key);
    const file = upload ? this.files.entry(owner, a, upload) : undefined;
    if (file) check(file.size === file.bytes, 'Upload is incomplete.');
    const signature = hash(
      JSON.stringify([chat, target, message, text, file?.file.name, file?.digest.copy().digest('hex')]),
    );
    const old = s.one<Receipt>('SELECT * FROM requests WHERE account=? AND key=?', a.id, request);
    if (old) {
      check(old.signature === signature, 'Operation key already used for different content.');
      if (upload) this.files.remove(upload);
      return this.receipt(owner, a, key);
    }
    const client = this.sessions.client(a);
    // Whoever asks from here on learns that this message may still leave.
    check(
      s.run(
        "INSERT OR IGNORE INTO requests VALUES(?,?,?,'pending',?)",
        a.id,
        request,
        signature,
        JSON.stringify({ chat }),
      ).changes === 1,
      'Request already in progress.',
    );
    let to: Chat, reply: Message | undefined;
    try {
      to = chat ? asChat(m.room(a, chat)) : await client.resolve(target!);
      if (target) relate(s, a, [to.id]);
      reply = message ? m.message(a, chat!, message) : undefined;
      check(!reply?.deleted, 'Cannot reply to a deleted message.');
      check(
        client === this.sessions.client(this.sessions.s.account(a.id)),
        'Session changed. Resolve the recipient again.',
      );
      if (file) this.files.entry(owner, a, upload!);
    } catch (error) {
      // Nothing left, and the same key may be used again.
      s.run('DELETE FROM requests WHERE account=? AND key=?', a.id, request);
      throw error;
    }
    if (file) file.lock = true;
    const known = { chat: canonical(s, a, to.id) };
    let sent: Sent;
    try {
      sent = await client.send({ chat: to, text, attachment: file?.file, reply });
    } catch (error) {
      if (error instanceof Refused) {
        finish(m, a, request, 'refused', { ...known, error: error.message });
        throw error;
      }
      const unsure = error instanceof Uncertain ? error : new Uncertain();
      const { id, at, temporary } = unsure.sent ?? {};
      const message = temporary ? undefined : unsure.sent;
      finish(m, a, request, 'unknown', { ...known, id, at, message });
      throw unsure;
    } finally {
      if (upload) this.files.remove(upload);
    }
    let result: Result;
    try {
      result = accept(m, a, request, sent);
    } catch {
      this.owed.set(request, sent);
      throw new Uncertain(sent);
    }
    this.sessions.wake(a.id);
    return { status: 'accepted', ...result };
  }
  // The emojis that a chat takes as a reaction, the most used first.
  async reactions(a: Account, chat: string) {
    check(a.provider !== 'email', 'Email accounts only receive.');
    const to = asChat(this.sessions.m.room(a, chat));
    const taken = (await this.sessions.client(a).reactions!(to))?.map((emoji) => asEmoji(emoji) ?? emoji);
    if (!taken) return { emojis: usual, any: true };
    const [first, others] = [
      usual.filter((emoji) => taken.includes(emoji)),
      taken.filter((emoji) => !usual.includes(emoji)),
    ];
    return { emojis: [...first, ...others], any: false };
  }
  async react(a: Account, chat: string, message: string, typed: string) {
    check(a.provider !== 'email', 'Email accounts only receive.');
    const emoji = typed === 'none' ? null : asEmoji(typed);
    check(emoji !== undefined, 'Use one emoji, or the word none to remove your reaction.');
    const m = this.sessions.m.message(a, chat, message);
    check(!m.deleted, 'Cannot react to a deleted message.');
    // Its reactions are not kept here anymore either.
    check(!m.trimmed, 'A cleanup removed the text of this message, so it takes no reactions from here.');
    // One at a time, so that the last one that a person chose is also the last one to arrive.
    const key = JSON.stringify([a.id, m.chat.id, m.id]);
    const turn = Promise.resolve(this.reacting.get(key)).then(() => this.sessions.client(a).react!(m, emoji));
    const over = turn
      .catch(() => {})
      .then(() => {
        if (this.reacting.get(key) === over) this.reacting.delete(key);
      });
    this.reacting.set(key, over);
    await turn.catch((error) => {
      // Unlike a message, a reaction may be sent again without a doubt.
      throw error instanceof PublicError && !(error instanceof Uncertain)
        ? error
        : new Partly('Nobody confirmed this reaction. Try again.');
    });
    return { chat, message, emoji };
  }
}
