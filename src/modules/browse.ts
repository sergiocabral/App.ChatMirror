import { hash } from '../core/disk.ts';
import { clean, fold, type Account } from '../core/model.ts';
import type { Store } from '../core/store.ts';
import { named } from './addresses.ts';
import { inOrder, record, type Row } from './mirror.ts';

type Contact = { id: string; name: string; phone: string | null; kind: string | null; last: number | null };
export type Entry = { id: string; label: string; kind: string; last: number | null };
export type View = 'recent' | 'contacts' | 'all';

function title(row: Contact) {
  const name = clean(row.name || '').trim();
  // Senders often share a name. Only the address tells them apart.
  if (row.kind === 'email') return name && name !== row.id ? name + ' <' + row.id + '>' : row.id;
  if (
    name !== row.id &&
    !(row.id.endsWith('@lid') && name === row.id.split('@')[0]) &&
    /[\p{L}\p{N}]/u.test(name) &&
    !/@(?:lid|s\.whatsapp\.net|g\.us|newsletter)$/i.test(name)
  )
    return name;
  return row.phone ? clean(row.phone) : '';
}
function kind(row: Contact) {
  if (row.kind === 'email') return 'Email';
  if (row.kind === 'channel' || row.id.endsWith('@newsletter')) return 'Channel';
  if (row.kind?.includes('group') || row.id.endsWith('@g.us')) return 'Group';
  return 'Direct';
}
// Every conversation under the name that people read, the latest first.
export function entries(s: Store, account: string, allowed?: string[]) {
  // Resolve the latest timestamp via the bychat index. Scope in SQL before
  // deriving labels, duplicate markers, page counts or search results.
  const rows = s.all<Contact>(
    `SELECT chat AS id,name,phone,kind,
  (SELECT at FROM messages m WHERE m.account=c.account AND m.chat=c.chat ORDER BY at DESC LIMIT 1) AS last
  FROM chats c WHERE account=? AND (? IS NULL OR chat IN (SELECT value FROM json_each(?)))
  ORDER BY last DESC,name COLLATE NOCASE,chat`,
    account,
    allowed ? 1 : null,
    JSON.stringify(allowed ?? []),
  );
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = fold(title(row));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const used = new Set<string>();
  return rows.map((row) => {
    const name = title(row);
    let label = name || 'Unnamed chat';
    if (!name || counts.get(fold(name))! > 1) {
      const suffix = hash(row.id).toUpperCase();
      let n = 5;
      while (n < suffix.length && used.has(fold(label + ' · ' + suffix.slice(0, n)))) n++;
      label += ' · ' + suffix.slice(0, n);
    }
    used.add(fold(label));
    const entry: Entry = { id: row.id, label, kind: kind(row), last: row.last };
    return { entry, name: fold(name), phone: row.phone?.replace(/\D/g, '') ?? '' };
  });
}
export function browseChats(
  s: Store,
  account: string,
  allowed: string[] | undefined,
  view: View,
  query: string,
  offset: number,
  limit: number,
) {
  const words = fold(query).split(/\s+/).filter(Boolean),
    whole = words.join(' ');
  const digits = /^[+\d\s().-]+$/.test(query) ? query.replace(/\D/g, '') : '';
  const found = entries(s, account, allowed)
    .filter(
      ({ entry: { last }, name, phone }) =>
        (view === 'all' || (view === 'recent') === (last !== null)) &&
        (words.every((word) => name.includes(word)) || (!!digits && phone.includes(digits))),
    )
    // Whoever has exactly this name comes first.
    .sort((a, b) => (whole ? Number(b.name === whole) - Number(a.name === whole) : 0))
    .map((r) => r.entry);
  return { total: found.length, rows: found.slice(offset, offset + limit) };
}
// How many messages from others arrived in each of these chats after a time. A hundred is enough to know.
export function news(s: Store, account: string, since: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(since).map(([chat, at]) => [
      chat,
      s.one<{ n: number }>(
        `SELECT count(*) AS n FROM (SELECT 1 FROM messages
 WHERE account=? AND chat=? AND at>? AND NOT json_extract(data,'$.mine') LIMIT 100)`,
        account,
        chat,
        at,
      )!.n,
    ]),
  );
}
// The last message, as a list shows it under a name.
export function preview(s: Store, a: Account, chat: string) {
  const row = s.one<Row>(
    'SELECT * FROM messages WHERE account=? AND chat=? ORDER BY ' + inOrder('DESC') + ' LIMIT 1',
    a.id,
    chat,
  );
  if (!row) return;
  const { text, mine, from, media, deleted } = named(s, a)(record(row));
  return {
    text: clean(text.slice(0, 400)).replace(/\s+/g, ' ').trim().slice(0, 160),
    mine,
    from,
    file: media && { name: media.name, mime: media.mime },
    deleted: !!deleted,
  };
}
