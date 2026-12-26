import { hash } from '../core/disk.ts';
import { clean } from '../core/model.ts';
import type { Store } from '../core/store.ts';

type Contact = { id: string; name: string; phone: string | null; kind: string | null; last: number | null };
export type Entry = { id: string; label: string; kind: string; last: number | null };
export type View = 'recent' | 'contacts' | 'all';
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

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
export function browseChats(
  s: Store,
  account: string,
  allowed: string[] | undefined,
  view: View,
  query: string,
  offset: number,
  limit: number,
) {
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
  const needle = fold(query.trim());
  const digits = /^[+\d\s().-]+$/.test(needle) ? needle.replace(/\D/g, '') : '';
  const result: Entry[] = [];
  const used = new Set<string>();
  for (const row of rows) {
    const name = title(row);
    let label = name || 'Unnamed chat';
    if (!name || counts.get(fold(name))! > 1) {
      const suffix = hash(row.id).toUpperCase();
      let n = 5;
      while (n < suffix.length && used.has(fold(label + ' · ' + suffix.slice(0, n)))) n++;
      label += ' · ' + suffix.slice(0, n);
    }
    used.add(fold(label));
    if ((view === 'recent' && row.last === null) || (view === 'contacts' && row.last !== null)) continue;
    if (needle && !fold(name).includes(needle) && !(digits && row.phone?.replace(/\D/g, '').includes(digits)))
      continue;
    result.push({ id: row.id, label, kind: kind(row), last: row.last });
  }
  return { total: result.length, rows: result.slice(offset, offset + limit) };
}
