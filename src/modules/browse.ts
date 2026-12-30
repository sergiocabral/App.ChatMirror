import { hash } from '../core/disk.ts';
import { clean, fold, type Account } from '../core/model.ts';
import type { Store } from '../core/store.ts';
import { named } from './addresses.ts';
import { chosen, kindOf, offered, type Keep, type Kind } from './keeping.ts';
import { inOrder, record, type Row } from './mirror.ts';

type Contact = { id: string; name: string; phone: string | null; kind: string | null; last: number | null };
export type Entry = { id: string; label: string; kind: string; last: number | null; keep: Keep };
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
  const used = new Set<string>(),
    known = chosen(s, account);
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
    const type = kindOf(row.id, row.kind),
      own = known.get(row.id);
    const keep = own ?? known.get(type) ?? 'everything';
    const entry: Entry = { id: row.id, label, kind: kind(row), last: row.last, keep };
    return { entry, name: fold(name), phone: row.phone?.replace(/\D/g, '') ?? '', type, own: !!own };
  });
}
// Which of them a person looks for, by name or phone, and whether the name is exactly this one.
function search(query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean),
    whole = words.join(' ');
  const digits = /^[+\d\s().-]+$/.test(query) ? query.replace(/\D/g, '') : '';
  return {
    found: ({ name, phone }: { name: string; phone: string }) =>
      words.every((word) => name.includes(word)) || (!!digits && phone.includes(digits)),
    exact: ({ name }: { name: string }) => !!whole && name === whole,
  };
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
  const { found, exact } = search(query);
  const rows = entries(s, account, allowed)
    .filter((r) => (view === 'all' || (view === 'recent') === (r.entry.last !== null)) && found(r))
    // Whoever has exactly this name comes first.
    .sort((a, b) => Number(exact(b)) - Number(exact(a)))
    .map((r) => r.entry);
  return { total: rows.length, rows: rows.slice(offset, offset + limit) };
}
const none = { messages: 0, mine: 0, files: 0, bytes: 0, missing: 0, missingBytes: 0 };
type Counts = typeof none;
// One chat, with whether the choice is its own or the one for its type.
export type Use = Counts & { id: string; label: string; kind: Kind; keep: Keep; own: boolean };
// Of the files here, `following` leaves out those of chats with a choice of their own.
export type TypeUse = Counts & { kind: Kind; keep: Keep; chats: number; following: number };
// What each type and each chat keep and the space of their files, the largest first. A file that is not here
// counts the same, so a choice does not change the order. Contacts without messages only come with a search.
export function chatUsage(
  s: Store,
  a: Account,
  allowed: string[] | undefined,
  { chat, query = '', offset, limit }: { chat?: string; query?: string; offset: number; limit: number },
) {
  const away = "download IN ('pending','failed','skipped')";
  const counts = new Map(
    s
      .all<Counts & { id: string }>(
        `SELECT chat id,count(*) messages,count(*) FILTER(WHERE json_extract(data,'$.mine')) mine,
 count(*) FILTER(WHERE bytes>0) files,sum(bytes) bytes,count(*) FILTER(WHERE ${away}) missing,
 coalesce(sum(json_extract(data,'$.media.size')) FILTER(WHERE ${away}),0) missingBytes
 FROM messages WHERE account=?${chat ? ' AND chat=?' : ''} GROUP BY chat`,
        ...(chat ? [a.id, chat] : [a.id]),
      )
      .map((r) => [r.id, r]),
  );
  const known = chosen(s, a.id),
    all = entries(s, a.id, allowed),
    { found } = search(query);
  const types = offered[a.provider].map((kind) => {
    const type: TypeUse = {
      ...{ kind, keep: known.get(kind) ?? 'everything', chats: 0 },
      ...none,
      following: 0,
    };
    for (const r of all) {
      const its = r.type === kind && counts.get(r.entry.id);
      if (!its) continue;
      type.chats++;
      if (!r.own) type.following += its.files;
      for (const key of Object.keys(none) as (keyof Counts)[]) type[key] += its[key];
    }
    return type;
  });
  const weight = (r: Use) => r.bytes + r.missingBytes;
  const rows = all
    .filter((r) => (chat ? r.entry.id === chat : found(r) && (query || r.entry.last !== null || r.own)))
    .map(({ entry: { id, label, keep }, type: kind, own }): Use => {
      return { ...(counts.get(id) ?? none), id, label, kind, keep, own };
    })
    .sort((x, y) => weight(y) - weight(x) || y.messages - x.messages);
  return { types, total: rows.length, rows: rows.slice(offset, offset + limit) };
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
