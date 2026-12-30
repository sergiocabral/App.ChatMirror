import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import { atomic, directory, filePath, folderName, free, hash, home, within } from '../core/disk.ts';
import {
  check,
  dayMs,
  clean,
  Gone,
  inTime,
  isoDay,
  Later,
  NoAnswer,
  PublicError,
  type Account,
  type Chat,
  type Client,
  type Message,
  type ReactionChange,
  type RecordData,
} from '../core/model.ts';
import type { Store } from '../core/store.ts';
import { canonical, displayName, named, normalized, pairFor, verifiedTitle } from './addresses.ts';
import { keepOf, leftOut, realign } from './keeping.ts';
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
// Providers only date messages to the second. Within one, follow their numbers, then the files of an email,
// then the arrival.
const terms = [
  'at',
  "CASE WHEN id GLOB '*[^0-9.]*' THEN rowid WHEN id GLOB '*.*' THEN 0 ELSE length(id) END",
  'id',
];
export const inOrder = (direction: 'ASC' | 'DESC' = 'ASC') =>
  terms.map((term) => term + ' ' + direction).join();
// An unmounted disk leaves an empty folder or none at all. Never start a second archive there.
export class FolderMissing extends PublicError {
  constructor() {
    super('Mirror folder missing. Reconnect its disk or restore the folder.');
  }
}
const minute = 60000,
  hour = 60 * minute;
// Why a file did not come, with what the provider called it. That may be the only clue.
function reasonOf(failure: unknown) {
  if (failure instanceof PublicError || failure instanceof NoAnswer) return failure.message;
  const { text, status, output, code } = failure as Record<string, any>;
  const clue = text ?? status ?? output?.statusCode ?? code;
  return 'unavailable' + (clue ? ' (' + clean(String(clue)).slice(0, 60) + ')' : '');
}
// How long to wait before each new try of an attachment. After the last one, only a person asks again.
const pauses = [1, 5, 30, 120, 360, 1440, 1440, 1440, 1440].map((n) => n * minute);
// Who does not answer may be away. WhatsApp waits two weeks for a phone before it signs its devices out.
const silences = [...pauses, ...Array<number>(14).fill(dayMs)];
const unfinished = '.part-';
// The space that files leave to the messages, and the size that makes a file large.
const margin = 256 * 1024 ** 2,
  large = 20 * 1024 ** 2;
// A transfer that stops moving never ends by itself.
const patience = { start: 2 * minute, chunk: minute };
// What could not be read has a label in its place, until its content comes.
const label = (m: Pick<RecordData, 'text' | 'media'>) => !m.media && /^\[.+\]$/.test(m.text);
const title = (c: Chat) =>
  folderName(c.name) + ' - ' + folderName(c.phone || c.id) + '-' + hash(c.id).slice(0, 10);
export class Mirror {
  store: Store;
  private warnings = new Map<string, string>();
  // Called when the last deleted file has left the disk, or a cleanup is over.
  freed = () => {};
  constructor(store: Store) {
    this.store = store;
  }
  // The messages next to this one, the nearest first.
  beside(a: Account, chat: string, id: string, newer: boolean, limit: number) {
    const than = newer ? '>' : '<';
    const here = 'FROM messages WHERE account=? AND chat=? AND id=?';
    const at = [a.id, chat, id];
    return this.store.all<Row>(
      `SELECT * FROM messages WHERE account=? AND chat=? AND at${than}=(SELECT at ${here})
 AND (${terms})${than}(SELECT ${terms} ${here}) ORDER BY ${inOrder(newer ? 'ASC' : 'DESC')} LIMIT ?`,
      a.id,
      chat,
      ...at,
      ...at,
      limit,
    );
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
  // A better name than an address, but never over one from the address book.
  suggest(a: Account, id: string, name: string) {
    const chat = canonical(this.store, a, id);
    const row = this.store.one<Room>('SELECT * FROM chats WHERE account=? AND chat=?', a.id, chat);
    if (row && !displayName(row.name) && displayName(name))
      this.store.run('UPDATE chats SET name=? WHERE account=? AND chat=?', displayName(name), a.id, chat);
  }
  keeps(a: Account, chat: Pick<Chat, 'id' | 'kind'>) {
    return keepOf(this.store, a, canonical(this.store, a, chat.id), chat.kind);
  }
  room(a: Account, id: string) {
    check(canonical(this.store, a, id) === id, 'Retired chat ID. Refresh chats list and use the current ID.');
    const c = this.store.one<Room>('SELECT * FROM chats WHERE account=? AND chat=?', a.id, id);
    check(c, 'Conversation not found.');
    return c;
  }
  dir(a: Account, chat: string) {
    const room = this.room(a, chat);
    this.present(a);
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
  message(a: Account, chat: string, id: string): RecordData & Pick<Message, 'pointer'> {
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
    const { pointer, changed = input.edited, ...v } = input;
    const pair = pairFor(this.store, a, v.chat.id);
    if (pair) {
      v.chat = normalized(this.store, a, v.chat);
      if (v.senderId === pair.phone) v.senderId = pair.lid;
      if (v.from === pair.phone) v.from = pair.lid;
    }
    const before = this.row(a, v.chat.id, v.id),
      old = before && record(before);
    const revealed =
      old && label(old) && !label(v) && !old.edited && !v.edited && !old.trimmed && !old.deleted;
    if (old && !revealed) {
      // Whoever writes chooses the ID, but not the time.
      const sameTime = v.at === old.at,
        same = sameTime || (v.mine === old.mine && (v.mine || v.senderId === old.senderId));
      // Earlier versions missed the author of some messages.
      const signs = sameTime && !!v.senderId && !old.senderId;
      if (signs) {
        const from = old.from === old.chat.id ? v.from : old.from;
        this.save(a, { ...old, from, senderId: v.senderId }, before.pointer, before.download, before.bytes);
      }
      if (changed && (!old.edited || old.edited < changed)) this.edit(a, v.chat.id, v.id, v.text, changed);
      if (v.deleted) this.deleted(a, v.chat.id, [v.id], v.deleted);
      const refresh =
        v.media &&
        pointer &&
        !old.media?.file &&
        !old.media?.removed &&
        // The phone finds a file of a group by the author.
        (before.download === 'failed' ||
          !before.pointer ||
          signs ||
          // It was given up or left out, but now it has another address.
          (['gone', 'skipped'].includes(before.download) && pointer !== before.pointer));
      if (same && v.media && (!old.media || refresh) && !old.deleted && !v.deleted) {
        const updated = record(this.row(a, v.chat.id, v.id)!);
        if (!this.cut(a, v.chat.id, 'media', before.at)) {
          const asked = this.asked(before),
            wanted = asked || before.download === 'pending' || this.keeps(a, v.chat) === 'everything';
          updated.media = wanted ? v.media : { ...v.media, error: leftOut };
          this.save(a, updated, pointer || null, wanted ? 'pending' : 'skipped', 0);
          if (asked) this.postpone(before, -1, 0);
          else this.settled(before);
        }
      }
      return;
    }
    const keep = this.keeps(a, v.chat);
    // Its name stays in the list, for whoever wants to choose again.
    if (!before && keep === 'nothing') return this.contact(a, v.chat);
    const textCut = this.cut(a, v.chat.id, 'text', v.at);
    const mediaCut = this.cut(a, v.chat.id, 'media', v.at);
    if (textCut && (!v.media || mediaCut)) return;
    const wanted = keep === 'everything';
    if (mediaCut && v.media) v.media = { name: 'Attachment', mime: '', removed: true };
    else if (v.media && !wanted) v.media = { ...v.media, error: leftOut };
    this.store.tx(() => {
      if (before) this.drop(a, before);
      this.contact(a, v.chat);
      this.save(
        a,
        {
          ...v,
          text: textCut ? '' : v.text,
          trimmed: textCut || undefined,
          versions: [],
          reactions: old?.reactions,
          reactionHistory: old?.reactionHistory,
        },
        !mediaCut && v.media ? pointer || null : null,
        !v.media || mediaCut ? '' : wanted ? 'pending' : 'skipped',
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
  // False means that the message is not here.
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
  // Every message with this ID. Asking chat by chat is much faster than reading a large archive.
  everywhere(a: Account, id: string) {
    return this.store.all<Row>(
      `SELECT m.* FROM chats c CROSS JOIN messages m
 ON m.account=c.account AND m.chat=c.chat AND m.id=? WHERE c.account=?`,
      id,
      a.id,
    );
  }
  deleted(a: Account, chat: string | undefined, ids: string[], now = Date.now()) {
    for (const id of ids) {
      // Telegram numbers the messages of a channel or large group apart, and always names it.
      const rows = chat
        ? [this.row(a, chat, id)]
        : this.everywhere(a, id).filter((r) => !r.chat.startsWith('-100'));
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
  private place(a: Account, chat: string, file: string) {
    return this.room(a, chat).folder + '/' + file;
  }
  // A file leaves with the next flush, once the change to the index is safe.
  unlink(a: Account, r: Row) {
    const file = record(r).media?.file;
    if (file) this.store.run('INSERT OR IGNORE INTO garbage VALUES(?,?)', a.id, this.place(a, r.chat, file));
  }
  drop(a: Account, r: Row) {
    this.unlink(a, r);
    this.settled(r);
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
  // Files stop before the limit. Otherwise a group full of videos would end the archive of every account.
  private holds(a: Account, size: number, scratch: number, priorSize?: number) {
    return this.canWrite(a, size + Math.min(margin, a.quota / 10), scratch + margin, priorSize);
  }
  // A large file also leaves the space that the small ones still need, here and in the other working accounts.
  private takes(a: Account, size: number) {
    let own = 0,
      all = 0;
    if (size > large)
      for (const { id, quota, small } of this.store.all<Account & { small: number }>(
        `SELECT a.id,a.quota,sum(json_extract(m.data,'$.media.size')) small FROM accounts a JOIN messages m ON m.account=a.id
 WHERE a.active=1 AND NOT a.paused AND m.download='pending' AND json_extract(m.data,'$.media.size')<=? GROUP BY a.id`,
        large,
      )) {
        if (id === a.id) own = small;
        // They take no more than the limit of their account lets in.
        const left = quota ? quota - Math.min(margin, quota / 10) - this.store.mirrorSize(id) : Infinity;
        all += Math.min(small, Math.max(0, left));
      }
    return this.holds(a, size + own, size + all);
  }
  // A full disk must not turn a warning into another failure. It waits for the next flush.
  gap(a: Account, msg: string) {
    this.warnings.set(a.id, msg);
    try {
      this.warn(a);
    } catch {
      // The flush shows the problem.
    }
  }
  private warn(a: Account) {
    const msg = this.warnings.get(a.id);
    if (msg === undefined) return;
    this.store.run('UPDATE accounts SET gap=? WHERE id=?', msg, a.id);
    this.warnings.delete(a.id);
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
      filePath(a.root, '.chatmirror.json', true),
      JSON.stringify({ version: 1, account: hash(a.provider + '-' + a.identity), cuts }, null, 2),
    );
  }
  here(a: Account) {
    return fs.existsSync(path.join(a.root, '.chatmirror.json'));
  }
  present(a: Account) {
    if (!this.here(a)) throw new FolderMissing();
  }
  // Only a person who connects an account creates its folder.
  verify(a: Account, create = !a.identity) {
    if (!create) this.present(a);
    directory(a.root);
    const file = filePath(a.root, '.chatmirror.json', true);
    if (fs.existsSync(file)) {
      const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
      check(meta.account === hash(a.provider + '-' + a.identity), 'Archive belongs to a different account.');
    } else {
      check(!fs.readdirSync(a.root).length, 'Unrecognized archive. Refusing to overwrite files.');
      this.manifest(a);
      // A folder that is gone for good starts again with the text that the index has.
      this.store.run('UPDATE pages SET dirty=1,size=0 WHERE account=?', a.id);
      this.store.run(
        `UPDATE messages SET download='failed',bytes=0,data=json_set(json_remove(data,'$.media.file'),'$.media.error','missing')
 WHERE account=? AND json_extract(data,'$.media.file') IS NOT NULL`,
        a.id,
      );
      realign(this.store, a);
    }
  }
  // True if there may be more pages to write.
  flush(a: Account, limit = 16, cleanup = false) {
    const s = this.store;
    this.present(a);
    this.warn(a);
    // There may be thousands, or very large ones, so each step is short. What a failure leaves on the list is
    // only missing the next time.
    const files = s.all<{ path: string }>(
      'SELECT path FROM garbage WHERE account=? LIMIT ?',
      a.id,
      limit < 0 ? -1 : 64,
    );
    const gone: string[] = [],
      end = limit < 0 ? Infinity : Date.now() + 50;
    for (const { path } of files) {
      // Somebody may have removed the whole folder.
      if (fs.existsSync(within(a.root, path))) fs.rmSync(filePath(a.root, path, true), { force: true });
      gone.push(path);
      if (Date.now() > end) break;
    }
    if (gone.length)
      s.tx(() => {
        for (const path of gone) s.run('DELETE FROM garbage WHERE account=? AND path=?', a.id, path);
      });
    if (gone.length && !s.one('SELECT 1 FROM garbage WHERE account=? LIMIT 1', a.id)) this.freed();
    // The folder of a sender leaves with its last page, so in an inbox the files go first.
    if (gone.length && limit >= 0 && a.provider === 'email') return true;
    return this.writePages(a, limit, cleanup);
  }
  // Every pending page and file, in steps that let the rest of the program run.
  async flushAll(a: Account) {
    const left = `SELECT 1 FROM pages WHERE account=? AND dirty=1
 UNION ALL SELECT 1 FROM garbage WHERE account=? LIMIT 1`;
    while (this.store.one(left, a.id, a.id)) {
      this.flush(a, 16, true);
      await turn();
    }
    this.flush(a, 0);
    this.freed();
  }
  private writePages(a: Account, limit: number, cleanup: boolean) {
    const s = this.store,
      show = named(s, a),
      page = (m: RecordData) => render(m, show(m));
    const pages = s.all<Page>('SELECT * FROM pages WHERE account=? AND dirty=1 LIMIT ?', a.id, limit);
    for (const p of pages) {
      const dir = this.dir(a, p.chat),
        file = filePath(dir, p.day + '.md', true);
      const rows = s.all<Row>(
        'SELECT * FROM messages WHERE account=? AND chat=? AND day=? ORDER BY ' + inOrder(),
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
      const text = '# ' + p.day + ' (UTC)\n\n' + rows.map((r) => page(record(r))).join('');
      const size = Buffer.byteLength(text);
      if (!cleanup && !this.canWrite(a, size - p.size, size)) {
        this.low(a);
        return false;
      }
      const contact = filePath(dir, 'contact.json', true);
      atomic(contact, JSON.stringify(asChat(this.room(a, p.chat)), null, 2) + '\n');
      atomic(file, text);
      s.run(
        'UPDATE pages SET dirty=0,size=? WHERE account=? AND chat=? AND day=?',
        size,
        a.id,
        p.chat,
        p.day,
      );
    }
    return pages.length === limit;
  }
  // Unlike a contact, a sender only exists here because of its emails.
  forget(a: Account, chat: string) {
    for (const table of ['messages', 'pages'])
      if (this.store.one(`SELECT 1 FROM ${table} WHERE account=? AND chat=? LIMIT 1`, a.id, chat)) return;
    const dir = this.dir(a, chat);
    fs.rmSync(filePath(dir, 'contact.json', true), { force: true });
    for (const folder of [path.join(dir, 'attachments'), dir])
      try {
        fs.rmdirSync(folder);
      } catch {
        // Missing, or with a file that is not ours.
      }
    this.store.run('DELETE FROM chats WHERE account=? AND chat=?', a.id, chat);
  }
  detach(a: Account) {
    if (this.here(a)) {
      this.flush(a, -1, true);
      this.manifest(a);
    }
    this.store.tx(() => {
      for (const table of [
        ...['messages', 'pages', 'chats', 'requests', 'history', 'attempts', 'arrivals'],
        // Without its folder, nothing could leave. The pages there still tell what it has.
        'garbage',
      ])
        this.store.run('DELETE FROM ' + table + ' WHERE account=?', a.id);
      this.store.run('UPDATE accounts SET active=-1 WHERE id=?', a.id);
    });
  }
  reindex(a: Account) {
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
            const missing = this.keeps(a, chat) === 'everything' ? 'failed' : 'skipped';
            this.save(a, m, null, m.media && !stored && !m.media.removed ? missing : '', stored?.size || 0);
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
  // What a person asked for counts below zero, so it goes on being wanted after a failure.
  private asked(r: Row) {
    return !!this.store.one(
      'SELECT 1 FROM attempts WHERE account=? AND chat=? AND id=? AND tries<0',
      r.account,
      r.chat,
      r.id,
    );
  }
  private settled(r: Row) {
    this.store.run('DELETE FROM attempts WHERE account=? AND chat=? AND id=?', r.account, r.chat, r.id);
  }
  private postpone(r: Row, tries: number, after: number) {
    this.store.run(
      `INSERT INTO attempts VALUES(?,?,?,?,?)
 ON CONFLICT(account,chat,id) DO UPDATE SET tries=excluded.tries,after=excluded.after`,
      r.account,
      r.chat,
      r.id,
      tries,
      after,
    );
  }
  // An interrupted download leaves its file behind.
  sweep(a: Account) {
    try {
      for (const name of fs.readdirSync(a.root))
        if (name.startsWith(unfinished)) fs.rmSync(filePath(a.root, name), { force: true });
    } catch {
      // Without the folder, or with a file still open, there is nothing to do now.
    }
  }
  // Download the newest attachment whose time has come. Returns when to look for another one.
  async fetchOne(a: Account, client: Pick<Client, 'download'>, isLive: () => boolean) {
    const now = Date.now();
    // First the one that a person asked for, then those that failed less often.
    const r = this.store.one<Row & { tries: number }>(
      `SELECT m.*,coalesce(t.tries,0) tries FROM messages m LEFT JOIN attempts t USING(account,chat,id)
 WHERE m.account=? AND m.download='pending' AND coalesce(t.after,0)<=? ORDER BY tries,m.at DESC LIMIT 1`,
      a.id,
      now,
    );
    if (!r) {
      const next = this.store.one<{ after: number | null }>(
        'SELECT min(after) after FROM attempts WHERE account=? AND after>?',
        a.id,
        now,
      );
      return next?.after ?? Infinity;
    }
    const m = record(r),
      media = m.media!;
    const failed = r.tries < 0 ? -1 - r.tries : r.tries;
    const dir = this.dir(a, r.chat);
    directory(within(dir, 'attachments'));
    const relative = mediaName(m),
      final = filePath(dir, relative);
    const tmp = filePath(a.root, unfinished + randomUUID());
    let fits = this.takes(a, media.size || 0),
      total = 0,
      failure: unknown;
    try {
      if (fits)
        try {
          const chunks = await inTime(
            client.download({ ...m, pointer: r.pointer || undefined }, failed || r.tries),
            patience.start,
          );
          const source = chunks[Symbol.asyncIterator]();
          // Avoid a database-wide accounting query on each media chunk. Check again before publishing.
          const priorSize = a.quota ? this.store.mirrorSize(a.id) : 0;
          const handle = fs.openSync(tmp, 'wx', 0o600);
          let done = false;
          try {
            for (;;) {
              const part = await inTime(source.next(), patience.chunk);
              if (part.done) break;
              // The person may not want it anymore.
              if (!isLive() || this.row(a, r.chat, r.id)?.download !== 'pending') return now;
              total += part.value.length;
              fits = this.holds(a, total, part.value.length, priorSize);
              if (!fits) break;
              fs.writeFileSync(handle, part.value);
            }
            done = fits;
            fs.fsyncSync(handle);
          } finally {
            fs.closeSync(handle);
            // Closing a stalled source may stall too.
            if (!done) void Promise.resolve(source.return?.()).catch(() => {});
          }
          if (fits && (!total || (media.size && media.size !== total))) throw new Error('Incomplete media');
        } catch (e) {
          failure = e;
        }
      if ((failure as NodeJS.ErrnoException)?.code === 'ENOSPC') {
        this.low(a);
        return now;
      }
      if (!isLive()) return now;
      const latest = this.row(a, r.chat, r.id);
      if (latest?.download !== 'pending') return now;
      // The request changed in the meantime, and the new one may work.
      if (failure && latest.pointer !== r.pointer) return now;
      const updated = record(latest);
      const settle = (error: string, download: string) => {
        if (updated.media!.error === error && download === latest.download) return;
        updated.media!.error = error;
        this.save(a, updated, latest.pointer, download, 0);
      };
      if (!failure && (!fits || !this.holds(this.store.account(a.id), total, 0))) {
        if (!this.canWrite(this.store.account(a.id), 0)) {
          this.low(a);
          return now;
        }
        // Only this file does not fit. The others and the text go on.
        this.postpone(r, r.tries, now + hour);
        settle('waiting for space', 'pending');
        // The ones that already waited and are no smaller do not fit either.
        this.store.run(
          `UPDATE attempts SET after=? WHERE account=? AND after<=? AND EXISTS (SELECT 1 FROM messages m
 WHERE m.account=attempts.account AND m.chat=attempts.chat AND m.id=attempts.id AND m.download='pending'
  AND json_extract(m.data,'$.media.error')='waiting for space' AND json_extract(m.data,'$.media.size')>=?)`,
          now + hour,
          a.id,
          now,
          Math.max(media.size || 0, total),
        );
        return now;
      }
      if (!failure) {
        // An earlier one that still has to leave had the same place.
        this.store.run(
          'DELETE FROM garbage WHERE account=? AND path=?',
          a.id,
          this.place(a, r.chat, relative),
        );
        fs.renameSync(tmp, final);
        updated.media!.file = relative;
        updated.media!.size = total;
        delete updated.media!.error;
        this.save(a, updated, null, '', total);
        this.settled(r);
        return now;
      }
      if (failure instanceof Later) {
        const { ms, reason } = failure,
          after = Date.now() + ms;
        this.postpone(r, r.tries, after);
        if (!reason) return after;
        settle(reason, 'pending');
        return now;
      }
      // After so many silences, one failure of another kind changes nothing.
      const away = failure instanceof NoAnswer || failed > pauses.length,
        pause = failure instanceof PublicError ? undefined : (away ? silences : pauses)[failed];
      settle(
        pause && failure instanceof NoAnswer ? failure.meanwhile : reasonOf(failure),
        pause ? 'pending' : failure instanceof Gone ? 'gone' : 'failed',
      );
      if (pause) this.postpone(r, r.tries + (r.tries < 0 ? -1 : 1), Date.now() + pause);
      // A person wanted this one, also when it is asked for again.
      else if (r.tries < 0) this.postpone(r, -1, 0);
      else this.settled(r);
      if (failure instanceof Gone && failure.others)
        this.store.run('UPDATE attempts SET after=0 WHERE account=?', a.id);
      return now;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}
