import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomic, directory, filePath, free, hash, home, label, within } from '../core/disk.ts';
import {
  check,
  clean,
  isoDay,
  PublicError,
  type Account,
  type Chat,
  type Client,
  type Message,
  type ReactionChange,
  type RecordData,
} from '../core/model.ts';
import type { Store } from '../core/store.ts';
import { canonical, normalized, pairFor, verifiedTitle } from './addresses.ts';
import { applyReaction } from './reactions.ts';
import { mediaName, parsePage, render } from './transcript.ts';

export type Row = {
  account: string;
  chat: string;
  id: string;
  at: number;
  day: string;
  data: string;
  pointer: string | null;
  bytes: number;
  revision: number;
  download: string;
};
export type Part = 'media' | 'text' | 'all';
export type Room = { chat: string; name: string; phone: string; kind: string; folder: string };
type Page = { chat: string; day: string; size: number };
export const asChat = (c: Room): Chat => ({
  id: c.chat,
  name: c.name,
  phone: c.phone || undefined,
  kind: c.kind || undefined,
});
export const record = (r: Row): RecordData => JSON.parse(r.data);
const title = (c: Chat) => label(c.name) + ' - ' + label(c.phone || c.id) + '-' + hash(c.id).slice(0, 10);
export class Mirror {
  store: Store;
  constructor(store: Store) {
    this.store = store;
  }
  contact(a: Account, c: Chat) {
    const pair = pairFor(this.store, a, c.id);
    if (pair) c = normalized(this.store, a, c);
    this.store.run(
      `INSERT INTO chats VALUES(?,?,?,?,?,?) ON CONFLICT(account,chat) DO UPDATE SET
  name=CASE WHEN excluded.name=excluded.chat THEN chats.name ELSE excluded.name END,
  phone=coalesce(excluded.phone,chats.phone),kind=coalesce(excluded.kind,chats.kind)`,
      a.id,
      c.id,
      clean(c.name || c.id),
      c.phone || null,
      c.kind || null,
      pair ? verifiedTitle(c) : title(c),
    );
  }
  room(a: Account, id: string) {
    check(canonical(this.store, a, id) === id, 'Retired chat ID. Refresh chats list and use the current ID.');
    const c = this.store.one<Room>('SELECT * FROM chats WHERE account=? AND chat=?', a.id, id);
    check(c, 'Conversation not found.');
    return c;
  }
  dir(a: Account, chat: string) {
    const room = this.room(a, chat);
    directory(a.root);
    return directory(within(a.root, room.folder));
  }
  row(a: Account, chat: string, id: string) {
    return this.store.one<Row>(
      'SELECT * FROM messages WHERE account=? AND chat=? AND id=?',
      a.id,
      canonical(this.store, a, chat),
      id,
    );
  }
  message(a: Account, chat: string, id: string): Message {
    const row = this.row(a, chat, id);
    check(row, 'Message not found.');
    return { ...record(row), pointer: row.pointer || undefined };
  }
  mark(a: Account, chat: string, day: string) {
    this.store.run(
      'INSERT INTO pages(account,chat,day) VALUES(?,?,?) ON CONFLICT(account,chat,day) DO UPDATE SET dirty=1',
      a.id,
      chat,
      day,
    );
  }
  save(a: Account, m: RecordData, pointer: string | null, download: string, bytes: number) {
    const day = isoDay(m.at);
    this.store.run(
      `INSERT INTO messages(account,chat,id,at,day,data,pointer,download,bytes) VALUES(?,?,?,?,?,?,?,?,?)
 ON CONFLICT(account,chat,id) DO UPDATE SET data=excluded.data,pointer=excluded.pointer,download=excluded.download,bytes=excluded.bytes,revision=revision+1`,
      a.id,
      m.chat.id,
      m.id,
      m.at,
      day,
      JSON.stringify(m),
      pointer,
      download,
      bytes,
    );
    this.mark(a, m.chat.id, day);
  }
  ingest(a: Account, input: Message, history = false) {
    if (
      !input.chat.id ||
      !input.id ||
      !Number.isFinite(input.at) ||
      input.at <= 0 ||
      (history && input.at < a.since)
    )
      return;
    const { pointer, ...v } = input;
    const pair = pairFor(this.store, a, v.chat.id);
    if (pair) {
      v.chat = normalized(this.store, a, v.chat);
      if (v.senderId === pair.phone) v.senderId = pair.lid;
      if (v.from === pair.phone) v.from = pair.lid;
    }
    const before = this.row(a, v.chat.id, v.id);
    if (before) {
      const old = record(before);
      if (v.edited && (!old.edited || old.edited < v.edited)) this.edit(a, v.chat.id, v.id, v.text, v.edited);
      if (v.deleted) this.deleted(a, v.chat.id, [v.id], v.deleted);
      const refresh =
        v.media &&
        pointer &&
        !old.media?.file &&
        !old.media?.removed &&
        (before.download === 'failed' || !before.pointer);
      if (v.media && (!old.media || refresh) && !old.deleted && !v.deleted) {
        const updated = record(this.row(a, v.chat.id, v.id)!);
        if (!this.cut(a, v.chat.id, 'media', before.at)) {
          updated.media = v.media;
          this.save(a, updated, pointer || null, 'pending', 0);
        }
      }
      return;
    }
    const textCut = this.cut(a, v.chat.id, 'text', v.at);
    const mediaCut = this.cut(a, v.chat.id, 'media', v.at);
    if (textCut && (!v.media || mediaCut)) return;
    if (mediaCut && v.media) v.media = { name: 'Attachment', mime: '', removed: true };
    this.store.tx(() => {
      this.contact(a, v.chat);
      this.save(
        a,
        { ...v, text: textCut ? '' : v.text, trimmed: textCut || undefined, versions: [] },
        !mediaCut && v.media ? pointer || null : null,
        v.media && !mediaCut ? 'pending' : '',
        0,
      );
    });
  }
  cut(a: Account, chat: string, part: string, at: number) {
    return !!this.store.one(
      'SELECT 1 FROM cuts WHERE account=? AND chat IN (?,?) AND part=? AND until>?',
      a.id,
      chat,
      '',
      part,
      at,
    );
  }
  // False means the source message may still be in transit.
  react(a: Account, chat: string, id: string, change: ReactionChange) {
    const row = this.row(a, chat, id);
    if (!row) return false;
    chat = row.chat;
    if (
      change.type === 'actor' &&
      change.actor.id !== chat &&
      canonical(this.store, a, change.actor.id) === chat
    )
      change = { ...change, actor: { ...change.actor, id: chat } };
    const m = record(row);
    if (m.trimmed || m.deleted || this.cut(a, chat, 'text', row.at)) return true;
    if (applyReaction(m, change)) this.save(a, m, row.pointer, row.download, row.bytes);
    return true;
  }
  edit(a: Account, chat: string, id: string, text: string, at: number) {
    const row = this.row(a, chat, id);
    if (!row) return;
    const m = record(row);
    if (!m.trimmed && m.text !== text && (!m.edited || m.edited < at)) {
      m.versions.push({ at: m.edited || m.at, text: m.text });
      m.edited = at;
      m.text = text;
      this.save(a, m, row.pointer, row.download, row.bytes);
    }
  }
  deleted(a: Account, chat: string | undefined, ids: string[], now = Date.now()) {
    for (const id of ids) {
      const rows = chat
        ? [this.row(a, chat, id)]
        : this.store.all<Row>(
            'SELECT * FROM messages WHERE account=? AND id=? AND chat NOT LIKE ? ',
            a.id,
            id,
            '-100%',
          );
      for (const r of rows)
        if (r) {
          const m = record(r);
          if (!m.deleted) {
            m.deleted = now;
            this.save(a, m, null, '', r.bytes);
          }
        }
    }
  }
  // A file leaves with the next flush, once the change to the index is safe.
  unlink(a: Account, r: Row) {
    const file = record(r).media?.file;
    if (file)
      this.store.run(
        'INSERT OR IGNORE INTO garbage VALUES(?,?)',
        a.id,
        this.room(a, r.chat).folder + '/' + file,
      );
  }
  drop(a: Account, r: Row) {
    this.unlink(a, r);
    this.store.run('DELETE FROM messages WHERE account=? AND chat=? AND id=?', a.id, r.chat, r.id);
    this.mark(a, r.chat, r.day);
  }
  canWrite(a: Account, delta: number, scratch = delta, priorSize?: number) {
    return (
      free(a.root) - Math.max(0, scratch) >= this.store.settings.reserveBytes &&
      free(home()) >= this.store.settings.reserveBytes &&
      (!a.quota || (priorSize ?? this.store.mirrorSize(a.id)) + delta <= a.quota)
    );
  }
  gap(a: Account, msg: string) {
    this.store.run('UPDATE accounts SET gap=? WHERE id=?', msg, a.id);
  }
  low(a: Account) {
    this.store.run(
      "UPDATE accounts SET paused=2,gap='Space or quota limit. Free space and resume.' WHERE id=?",
      a.id,
    );
  }
  manifest(a: Account) {
    directory(a.root);
    const cuts = this.store.all('SELECT chat,part,until FROM cuts WHERE account=?', a.id);
    atomic(
      filePath(a.root, '.chatmirror.json'),
      JSON.stringify({ version: 1, account: hash(a.provider + '-' + a.identity), cuts }, null, 2),
    );
  }
  verify(a: Account) {
    directory(a.root);
    const file = filePath(a.root, '.chatmirror.json');
    if (fs.existsSync(file)) {
      const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      check(meta.account === hash(a.provider + '-' + a.identity), 'Archive belongs to a different account.');
    } else {
      check(!fs.readdirSync(a.root).length, 'Unrecognized archive. Refusing to overwrite files.');
      this.manifest(a);
    }
  }
  flush(a: Account, limit = 16, cleanup = false) {
    const s = this.store;
    if (!fs.existsSync(a.root)) throw new PublicError('Mirror root unavailable.');
    const pending = s.all<{ path: string }>('SELECT path FROM garbage WHERE account=?', a.id);
    for (const item of pending) {
      fs.rmSync(filePath(a.root, item.path), { force: true });
      s.run('DELETE FROM garbage WHERE account=? AND path=?', a.id, item.path);
    }
    this.writePages(a, limit, cleanup);
  }
  writePages(a: Account, limit: number, cleanup = false) {
    const s = this.store;
    for (const p of s.all<Page>('SELECT * FROM pages WHERE account=? AND dirty=1 LIMIT ?', a.id, limit)) {
      const dir = this.dir(a, p.chat),
        file = filePath(dir, p.day + '.md');
      const rows = s.all<Row>(
        'SELECT * FROM messages WHERE account=? AND chat=? AND day=? ORDER BY at,id',
        a.id,
        p.chat,
        p.day,
      );
      if (!rows.length) {
        fs.rmSync(file, { force: true });
        s.run('DELETE FROM pages WHERE account=? AND chat=? AND day=?', a.id, p.chat, p.day);
        if (a.provider === 'email') this.forget(a, p.chat);
        continue;
      }
      const text = '# ' + p.day + ' (UTC)\n\n' + rows.map((r) => render(record(r))).join('');
      const size = Buffer.byteLength(text);
      if (!cleanup && !this.canWrite(a, size - p.size, size)) {
        this.low(a);
        return;
      }
      atomic(filePath(dir, 'contact.json'), JSON.stringify(asChat(this.room(a, p.chat)), null, 2) + '\n');
      atomic(file, text);
      s.run(
        'UPDATE pages SET dirty=0,size=? WHERE account=? AND chat=? AND day=?',
        size,
        a.id,
        p.chat,
        p.day,
      );
    }
  }
  // Unlike a contact, a sender only exists here because of its emails.
  forget(a: Account, chat: string) {
    for (const table of ['messages', 'pages'])
      if (this.store.one(`SELECT 1 FROM ${table} WHERE account=? AND chat=? LIMIT 1`, a.id, chat)) return;
    const dir = this.dir(a, chat);
    fs.rmSync(filePath(dir, 'contact.json'), { force: true });
    for (const folder of [path.join(dir, 'attachments'), dir])
      try {
        fs.rmdirSync(folder);
      } catch {
        // Missing, or with a file that is not ours.
      }
    this.store.run('DELETE FROM chats WHERE account=? AND chat=?', a.id, chat);
  }
  detach(a: Account) {
    this.flush(a, -1, true);
    this.manifest(a);
    this.store.tx(() => {
      for (const table of ['messages', 'pages', 'chats', 'requests'])
        this.store.run('DELETE FROM ' + table + ' WHERE account=?', a.id);
      this.store.run('UPDATE accounts SET active=-1 WHERE id=?', a.id);
    });
  }
  reindex(a: Account) {
    this.verify(a);
    this.store.tx(() => {
      for (const folder of fs.readdirSync(a.root, { withFileTypes: true })) {
        if (!folder.isDirectory()) continue;
        const dir = directory(within(a.root, folder.name)),
          file = filePath(dir, 'contact.json');
        if (!fs.existsSync(file)) continue;
        const chat: Chat = JSON.parse(fs.readFileSync(file, 'utf8'));
        check(folder.name.endsWith('-' + hash(chat.id).slice(0, 10)), 'Invalid chat folder.');
        this.contact(a, chat);
        this.store.run('UPDATE chats SET folder=? WHERE account=? AND chat=?', folder.name, a.id, chat.id);
        for (const filename of fs.readdirSync(dir)) {
          if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(filename)) continue;
          const day = filename.slice(0, 10),
            body = fs.readFileSync(filePath(dir, filename), 'utf8');
          for (const m of parsePage(body, chat, day)) {
            const stored = m.media?.file
              ? fs.statSync(filePath(dir, m.media.file), { throwIfNoEntry: false })
              : undefined;
            if (m.media?.file && !stored) {
              delete m.media.file;
              m.media.error = 'missing';
            }
            this.save(a, m, null, m.media && !stored && !m.media.removed ? 'failed' : '', stored?.size || 0);
          }
          this.store.run(
            'UPDATE pages SET dirty=0,size=? WHERE account=? AND chat=? AND day=?',
            Buffer.byteLength(body),
            a.id,
            chat.id,
            day,
          );
        }
      }
      this.store.run('UPDATE accounts SET active=0 WHERE id=?', a.id);
    });
  }
  async fetchOne(a: Account, client: Pick<Client, 'download'>, isLive: () => boolean) {
    const r = this.store.one<Row>(
      "SELECT * FROM messages WHERE account=? AND download='pending' ORDER BY at DESC LIMIT 1",
      a.id,
    );
    if (!r) return false;
    const m = record(r),
      media = m.media!;
    const dir = this.dir(a, r.chat);
    directory(within(dir, 'attachments'));
    const relative = mediaName(m),
      final = filePath(dir, relative);
    const tmp = filePath(dir, 'attachments/.part-' + randomUUID());
    if (!this.canWrite(a, media.size || 0)) {
      this.low(a);
      return false;
    }
    let error = false,
      total = 0;
    try {
      const chunks = await client.download({ ...m, pointer: r.pointer || undefined });
      // Avoid a database-wide accounting query on each media chunk. Check again before publishing.
      const priorSize = a.quota ? this.store.mirrorSize(a.id) : 0;
      const handle = fs.openSync(tmp, 'wx', 0o600);
      try {
        for await (const chunk of chunks) {
          if (!isLive()) return false;
          total += chunk.length;
          if (!this.canWrite(a, total, chunk.length, priorSize)) {
            this.low(a);
            return false;
          }
          fs.writeFileSync(handle, chunk);
        }
        fs.fsyncSync(handle);
      } finally {
        fs.closeSync(handle);
      }
      check(total > 0 && (!media.size || media.size === total), 'Incomplete media.');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC') {
        this.low(a);
        return false;
      }
      error = true;
    } finally {
      if (!isLive() || error || !total || this.store.account(a.id).paused) fs.rmSync(tmp, { force: true });
    }
    const latest = this.row(a, r.chat, r.id);
    if (!isLive() || latest?.download !== 'pending') {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    const updated = record(latest);
    if (error) {
      updated.media!.error = 'unavailable';
      this.save(a, updated, latest.pointer, 'failed', 0);
    } else {
      if (!this.canWrite(this.store.account(a.id), total, 0)) {
        fs.rmSync(tmp, { force: true });
        this.low(a);
        return false;
      }
      fs.renameSync(tmp, final);
      updated.media!.file = relative;
      updated.media!.size = total;
      delete updated.media!.error;
      this.save(a, updated, null, '', total);
    }
    return true;
  }
}
