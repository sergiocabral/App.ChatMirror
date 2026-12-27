import type { Entry, View } from '../modules/browse.ts';
import { clean, dayMs, isoDay } from '../core/model.ts';
import type { Sessions } from '../core/sessions.ts';

export function wrap(text: string, columns = process.stdout.columns || 80, indent = '') {
  const width = Math.max(12, columns - indent.length);
  const lines: string[] = [];
  let line = '';
  for (let word of clean(text).split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = '';
    }
    while (word.length > width) {
      lines.push(word.slice(0, width));
      word = word.slice(width);
    }
    line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + l).join('\n');
}

type Status = ReturnType<Sessions['status']> & { root?: string };
export function accountBlock(r: Status, columns = process.stdout.columns || 80) {
  const detail = (s: string) => wrap(s, columns, '  ');
  // Leave the alias intact for copying, even if the terminal soft-wraps it.
  return [
    clean(r.id),
    detail(r.provider + ' · ' + r.status),
    detail('History · ' + (r.syncing ? 'importing' : 'idle')),
    detail(r.messages + ' saved messages'),
    detail(
      'Attachments · ' +
        [
          r.pending + ' pending',
          r.waitingForSpace && r.waitingForSpace + ' of them wait for space',
          r.waitingForPhone && r.waitingForPhone + ' of them wait for the phone',
          r.failed + ' failed',
          r.gone && r.gone + ' no longer available',
        ]
          .filter(Boolean)
          .join(', '),
    ),
    ...(r.issue ? [detail('Warning · ' + r.issue)] : []),
    ...(r.status === 'folder missing' && r.root ? [detail('Folder · ' + r.root)] : []),
  ].join('\n');
}
export const historyWindow = (since: number) =>
  since ? 'since ' + new Date(since).toISOString() : 'all available';

export function entryLine(
  row: Entry,
  number: number,
  ids = false,
  columns = process.stdout.columns || 80,
  now = Date.now(),
) {
  let when = 'No messages';
  if (row.last !== null) {
    const stamp = new Date(row.last).toISOString();
    const date = stamp.slice(0, 10);
    when =
      (date === isoDay(now) ? 'Today' : date === isoDay(now - dayMs) ? 'Yesterday' : date) +
      ' ' +
      stamp.slice(11, 16);
  }
  const title = String(number).padStart(2) + '  ' + clean(row.label);
  const details = row.kind.padEnd(7) + '  ' + when;
  if (columns >= 64 && title.length + details.length + 3 <= columns)
    return [
      title.padEnd(columns - details.length - 1) + details,
      ...(ids ? ['   ' + clean(row.id)] : []),
    ].join('\n');
  return [
    wrap(number + '  ' + row.label, columns),
    wrap(row.kind + ' · ' + when, columns, '   '),
    ...(ids ? ['   ' + clean(row.id)] : []),
  ].join('\n');
}

export async function conversations(
  account: string,
  ask: (prompt: string) => Promise<string>,
  load: (args: {
    account: string;
    view: View;
    query?: string;
    offset: number;
    limit: number;
  }) => Promise<{ total: number; rows: Entry[] }>,
  open: (row: Entry, ids: boolean) => Promise<void>,
  print: (text: string) => void = console.log,
) {
  const limit = 12;
  let view: View = 'recent',
    query = '',
    offset = 0,
    ids = false;
  for (;;) {
    const { rows, total } = await load({ account, view, query: query || undefined, offset, limit });
    if (!rows.length && offset) {
      offset = Math.max(0, offset - limit);
      continue;
    }
    const heading =
      view === 'all'
        ? 'Search · ' + clean(query)
        : view === 'recent'
          ? 'Recent chats'
          : 'Contacts without messages';
    print('\n' + wrap('Messages / ' + account + ' / ' + heading));
    print('Page ' + (offset / limit + 1) + ' of ' + Math.max(1, Math.ceil(total / limit)) + ' · UTC');
    if (!rows.length) print('No matches.');
    rows.forEach((row, i) => print(entryLine(row, i + 1, ids)));
    print((rows.length ? '[1-' + rows.length + '] Open  ' : '') + '[/] Search');
    print('[N] Next  [P] Previous  [I] IDs');
    print('[C] Contacts  [R] Recent  [B] Back');
    const key = (await ask('> ')).trim().toLowerCase();
    if (key === 'b' || !key) return;
    if (key === 'n' && offset + limit < total) offset += limit;
    else if (key === 'p' && offset) offset -= limit;
    else if (key === 'i') ids = !ids;
    else if (key === 'c' || key === 'r' || key === '/') {
      query = key === '/' ? (await ask('Name or phone: ')).trim() : '';
      view = query ? 'all' : key === 'c' ? 'contacts' : 'recent';
      offset = 0;
    } else if (/^[1-9]\d?$/.test(key) && rows[Number(key) - 1]) {
      // The chosen ID comes from this exact page, even during a live import.
      await open(rows[Number(key) - 1], ids);
    }
  }
}
