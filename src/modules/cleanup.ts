import { randomUUID, createHash } from 'node:crypto';
import { setImmediate as turn } from 'node:timers/promises';
import type { Previews } from '../core/maintenance.ts';
import { check, dayMs, isoDay, partly, type Account, type RecordData } from '../core/model.ts';
import { leftOut, within, type Scope } from './keeping.ts';
import { record, type Row, type Part, type Mirror } from './mirror.ts';
import { render } from './transcript.ts';

type Cut = { before: number; part: Part; chat?: string };
type Selected = Cut & { account: string; owner: string; expires: number; fingerprint: string };
export function cutoff(value: string, now = Date.now()) {
  if (value === '1y') {
    const d = new Date(now);
    d.setUTCFullYear(d.getUTCFullYear() - 1);
    return d.getTime();
  }
  if (/^[1-9]\d{0,5}d$/.test(value)) return now - Number(value.slice(0, -1)) * dayMs;
  const time = Date.parse(value);
  check(
    /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(time) && isoDay(time) === value && time <= now,
    'Use a past date YYYY-MM-DD, 1y or a number of days, e.g. 30d.',
  );
  return time;
}
export class Cleanup {
  m: Mirror;
  tokens = new Map<string, Selected>();
  constructor(m: Mirror) {
    this.m = m;
  }
  *rows(a: Account, cut: Cut) {
    const s = this.m.store;
    const iter = s.db
      .prepare(
        'SELECT * FROM messages WHERE account=? AND at<? AND (? IS NULL OR chat=?) ORDER BY at,chat,id',
      )
      .iterate(a.id, cut.before, cut.chat ?? null, cut.chat ?? null);
    for (const entry of iter) {
      const r = entry as Row;
      const data = record(r);
      if (cut.part === 'media' && (!data.media || data.media.removed)) continue;
      if (cut.part === 'text' && data.trimmed) continue;
      yield r;
    }
  }
  stripped(m: RecordData, part: Part) {
    if (
      part === 'all' ||
      (part === 'text' && (!m.media || m.media.removed)) ||
      (part === 'media' && m.trimmed)
    )
      return null;
    if (part === 'media') m.media = { name: 'Attachment', mime: '', removed: true };
    if (part === 'text') {
      m.text = '';
      m.versions = [];
      delete m.reactions;
      delete m.reactionHistory;
      m.trimmed = true;
    }
    return m;
  }
  measure(a: Account, cut: Cut) {
    let messages = 0,
      attachments = 0,
      bytes = 0;
    const digest = createHash('sha256');
    for (const r of this.rows(a, cut)) {
      digest.update(JSON.stringify([r.chat, r.id, r.revision]));
      messages++;
      const m = record(r);
      if (cut.part !== 'text' && m.media?.file) {
        attachments++;
        bytes += r.bytes;
      }
      bytes += Buffer.byteLength(render(m));
      const kept = this.stripped(m, cut.part);
      if (kept) bytes -= Buffer.byteLength(render(kept));
    }
    return { messages, attachments, estimatedBytes: Math.max(0, bytes), fingerprint: digest.digest('hex') };
  }
  preview(owner: string, a: Account, cut: Cut) {
    check(a.active !== -1, 'Reconnect a detached archive before cleanup.');
    for (const [key, t] of this.tokens) if (t.expires < Date.now()) this.tokens.delete(key);
    const { fingerprint, ...counts } = this.measure(a, cut);
    const confirmation = randomUUID();
    if (counts.messages)
      this.tokens.set(confirmation, {
        ...cut,
        owner,
        account: a.id,
        expires: Date.now() + 300000,
        fingerprint,
      });
    return {
      account: a.id,
      chat: cut.chat,
      part: cut.part,
      before: new Date(cut.before).toISOString(),
      ...counts,
      confirmation: counts.messages ? confirmation : null,
    };
  }
  confirm(owner: string, a: Account, token: string, chat?: string) {
    const cut = this.tokens.get(token);
    check(
      cut && cut.owner === owner && cut.account === a.id && cut.chat === chat && cut.expires > Date.now(),
      'Missing or expired cleanup preview.',
    );
    this.tokens.delete(token);
    const { fingerprint, ...counts } = this.measure(a, cut);
    check(fingerprint === cut.fingerprint, 'Selection changed. Preview again.');
    this.m.verify(a);
    const store = this.m.store;
    store.tx(() => {
      // Freeze the selected IDs before mutating messages, even for very large selections.
      store.db.exec('CREATE TEMP TABLE purge_set(chat TEXT,id TEXT)');
      for (const row of this.rows(a, cut)) store.run('INSERT INTO purge_set VALUES(?,?)', row.chat, row.id);
      for (const item of store.db.prepare('SELECT * FROM purge_set').iterate()) {
        const r = this.m.row(a, String(item.chat), String(item.id))!;
        const keep = this.stripped(record(r), cut.part);
        if (!keep) this.m.drop(a, r);
        else if (cut.part === 'media') {
          this.m.unlink(a, r);
          this.m.save(a, keep, null, '', 0);
        } else this.m.save(a, keep, r.pointer, r.download, r.bytes);
      }
      store.db.exec('DROP TABLE purge_set');
      for (const part of cut.part === 'all' ? ['text', 'media'] : [cut.part]) {
        store.run(
          'INSERT INTO cuts VALUES(?,?,?,?) ON CONFLICT(account,chat,part) DO UPDATE SET until=max(until,excluded.until)',
          a.id,
          cut.chat || '',
          part,
          cut.before,
        );
      }
    });
    return partly(async () => {
      this.m.manifest(a);
      // The choice is safe in the index. Rewriting thousands of pages may take a while.
      await this.m.flushAll(a);
      return { account: a.id, cleaned: true, part: cut.part, ...counts };
    });
  }
}

// Delete the files that are still here from chats that keep none. The first call only counts. Telegram may be asked
// for each one again while it has the message, but the address of a file on WhatsApp is already gone.
export async function release(
  m: Mirror,
  previews: Previews,
  owner: string,
  a: Account,
  scope: Scope,
  token?: string,
) {
  check(a.active !== -1, 'Reconnect a detached archive before cleanup.');
  const s = m.store;
  const chats = within(s, a, scope)
    .map((r) => r.chat)
    .filter((id) => m.keeps(a, { id }) !== 'everything');
  check(!scope.chats || chats.length, 'These chats keep their files. Choose that first with chats.keep.');
  const rows = s.all<Pick<Row, 'chat' | 'id' | 'bytes'>>(
    `SELECT chat,id,bytes FROM messages WHERE account=? AND bytes>0 AND chat IN (SELECT value FROM json_each(?))
 ORDER BY chat,id`,
    a.id,
    JSON.stringify(chats),
  );
  const again = a.provider === 'telegram';
  const report = {
    account: a.id,
    chats: new Set(rows.map((r) => r.chat)).size,
    files: rows.length,
    bytes: rows.reduce((total, r) => total + r.bytes, 0),
    again,
  };
  if (!rows.length) return { ...report, confirmation: null, deleted: 0 };
  const items = rows.map((r) => [r.chat, r.id]);
  const confirmation = previews.verify({ owner, release: a.id, items }, token);
  if (confirmation) return { ...report, confirmation, deleted: 0 };
  m.verify(a);
  let deleted = 0;
  const some = (part: typeof rows) =>
    s.tx(() => {
      for (const { chat, id } of part) {
        // The rest of the program works between these steps, and the person may have chosen again.
        const r = m.row(a, chat, id);
        if (!r?.bytes || m.keeps(a, { id: chat }) === 'everything') continue;
        const data = record(r),
          { file, ...media } = data.media!,
          there = again && !data.deleted;
        m.unlink(a, r);
        data.media = there ? { ...media, error: leftOut } : { ...media, removed: true };
        m.save(a, data, null, there ? 'skipped' : '', 0);
        deleted++;
      }
    });
  return partly(async () => {
    for (let i = 0; i < rows.length; i += 200) {
      some(rows.slice(i, i + 200));
      await turn();
    }
    await m.flushAll(a);
    return { ...report, confirmation: null, deleted };
  });
}
