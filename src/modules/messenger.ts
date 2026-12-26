import { hash } from '../core/disk.ts';
import { check, PublicError, type Account, type Message } from '../core/model.ts';
import { asChat, record, type Row } from './mirror.ts';
import { canonical } from './addresses.ts';
import { Transfers } from './transfer.ts';
import type { Sessions } from '../core/sessions.ts';

type Send = { chat?: string; target?: string; message?: string; text?: string; upload?: string; key: string };
type Receipt = { signature: string; status: string; result: string | null };
export class Messenger {
  sessions: Sessions;
  files: Transfers;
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
      where.push(`(instr(lower(json_extract(data,'$.text')),lower(?))>0 OR EXISTS
    (SELECT 1 FROM json_each(messages.data,'$.versions') WHERE instr(lower(json_extract(value,'$.text')),lower(?))>0))`);
      params.push(query, query);
    }
    return this.sessions.s
      .all<Row>(
        'SELECT * FROM messages WHERE ' + where.join(' AND ') + ' ORDER BY at DESC,chat,id LIMIT ? OFFSET ?',
        ...params,
        limit,
        offset,
      )
      .map(record);
  }
  receipt(owner: string, a: Account, key: string) {
    const r = this.sessions.s.one<Receipt>(
      'SELECT * FROM requests WHERE account=? AND key=?',
      a.id,
      hash(owner + '\n' + key),
    );
    check(r, 'Operation not found.');
    return {
      status: r.status === 'pending' ? 'pending or unknown' : r.status,
      ...(r.result ? JSON.parse(r.result) : {}),
    };
  }
  async send(owner: string, a: Account, args: Send) {
    check(a.provider !== 'email', 'Email accounts only receive.');
    const { chat, target, message, text = '', upload, key } = args;
    check(!!chat !== !!target, 'Choose exactly one chat or new target.');
    check(text.trim() || upload, 'Provide text or an attachment.');
    check(!message || chat, 'Replies need an existing conversation.');
    const { s, m } = this.sessions;
    const request = hash(owner + '\n' + key);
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
    const to = chat ? asChat(m.room(a, chat)) : await client.resolve(target!);
    const reply = message ? m.message(a, chat!, message) : undefined;
    check(!reply?.deleted, 'Cannot reply to a deleted message.');
    check(
      client === this.sessions.client(this.sessions.s.account(a.id)),
      'Session changed. Resolve the recipient again.',
    );
    if (file) this.files.entry(owner, a, upload!);
    check(
      s.run(
        "INSERT OR IGNORE INTO requests VALUES(?,?,?,'pending',?)",
        a.id,
        request,
        signature,
        JSON.stringify({ chat: canonical(s, a, to.id) }),
      ).changes === 1,
      'Request already in progress.',
    );
    if (file) file.lock = true;
    let sent: Message;
    try {
      sent = await client.send({ chat: to, text, attachment: file?.file, reply });
    } catch {
      s.run("UPDATE requests SET status='unknown' WHERE account=? AND key=?", a.id, request);
      throw new PublicError(
        'Delivery uncertain. Check the chat and operation status before sending anything again.',
      );
    } finally {
      if (upload) this.files.remove(upload);
    }
    const result = { chat: canonical(s, a, sent.chat.id), id: sent.id, at: sent.at };
    s.run(
      "UPDATE requests SET status='accepted',result=? WHERE account=? AND key=?",
      JSON.stringify(result),
      a.id,
      request,
    );
    // Use the very same ingestion path as an incoming event. Echoes deduplicate on the provider ID.
    try {
      if (s.account(a.id).active !== -1) m.ingest(a, sent);
    } catch {
      m.gap(a, 'An accepted message is missing locally. Resume history.');
    }
    return { status: 'accepted', ...result };
  }
}
