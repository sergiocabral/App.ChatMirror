import type { Entry, TypeUse, Use, View } from '../modules/browse.ts';
import type { Keep, Kind } from '../modules/keeping.ts';
import { reactionSummary } from '../modules/reactions.ts';
import { clean, dayMs, isoDay, type Account, type RecordData } from '../core/model.ts';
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
          r.skipped && r.skipped + ' left out by choice',
        ]
          .filter(Boolean)
          .join(', '),
    ),
    ...(r.issue ? [detail('Warning · ' + r.issue)] : []),
    ...(r.root ? ['  Folder · ' + clean(r.root)] : []),
  ].join('\n');
}
// The same folder in the words of Windows, for a Linux that runs inside it.
export function inWindows(dir: string, distro: string) {
  const [, drive, rest] = /^\/mnt\/([a-z])(\/.*)?$/.exec(dir) ?? [];
  const place = drive ? drive.toUpperCase() + ':' + (rest ?? '/') : '//wsl.localhost/' + distro + dir;
  return place.replaceAll('/', '\\');
}
// Where everything is and how to erase it. A path stays in one piece for copying, like an alias.
export function places(
  mirrors: string[],
  state: string,
  distro = process.env.WSL_DISTRO_NAME,
  mac = process.platform === 'darwin',
) {
  const line = (label: string, value: string) => label.padEnd(21) + clean(value);
  return [
    ...mirrors.flatMap((dir, i) => [
      line(i ? '' : 'Messages and files', dir),
      ...(distro ? [line('  in Windows', inWindows(dir, distro))] : []),
    ]),
    line('Logins and database', state),
    '  Private: whoever copies it can enter your accounts.',
    line('Erase everything', 'npm run destroy'),
    ...(mac ? [line('On a Mac', 'Each version is tested on Linux only. Something may not work.')] : []),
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

export function messageBlock(row: RecordData, number: number, ids: boolean) {
  const notes = [
    row.edited && 'edited',
    row.deleted && 'deleted at source',
    row.replyTo && (ids ? 'reply to ' + row.replyTo : 'reply'),
  ].filter(Boolean);
  const from = row.mine ? 'Me' : !ids && row.from === row.chat.id ? 'Contact' : row.from;
  const last = row.reactionHistory?.at(-1),
    partial = last?.type === 'snapshot' && !!last.partial;
  const { media } = row;
  const when = new Date(row.at).toISOString().slice(0, 16).replace('T', ' ');
  const lines = [
    `${when} · ${from}${notes.length ? ' (' + notes.join(', ') + ')' : ''}`,
    ...(ids ? [row.chat.id + ' · ' + row.id] : []),
    ...(row.text ? row.text.split('\n') : []),
    ...(media
      ? [`[File] ${media.name} · ${media.removed ? 'removed' : media.file || media.error || 'pending'}`]
      : []),
    ...(row.reactions
      ? [`Reactions${partial ? ' (partial)' : ''} · ${reactionSummary(row.reactions, partial)}`]
      : []),
  ];
  return lines.map((line, i) => (i ? '    ' : String(number).padStart(2) + '  ') + clean(line)).join('\n');
}
// Emojis to choose by number, as many on each line as fit.
export function emojiLines(emojis: string[], columns = process.stdout.columns || 80) {
  const width = String(emojis.length).length + 2;
  // An emoji takes the room of two letters.
  const fit = Math.max(1, Math.min(8, Math.floor((columns + 2) / (width + 5))));
  const cells = emojis.map((emoji, i) => `[${i + 1}]`.padEnd(width) + ' ' + emoji);
  const lines = [];
  while (cells.length) lines.push(cells.splice(0, fit).join('  '));
  return lines.join('\n');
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

function bytes(n: number) {
  let i = 0;
  for (; n >= 1024 && i < 4; i++) n /= 1024;
  return Number(n.toFixed(n < 10 ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
}
const typeNames: Record<Kind, [one: string, many: string]> = {
  direct: ['Direct', 'Direct chats'],
  group: ['Group', 'Groups'],
  supergroup: ['Supergroup', 'Supergroups'],
  channel: ['Channel', 'Channels'],
};
const keepNames: Record<Keep, string> = { everything: 'everything', text: 'text only', nothing: 'nothing' };
// The lines of a list that a person typed, such as 1,3-5.
export function picked(typed: string, last: number) {
  const lines = new Set<number>();
  for (const part of typed.split(',')) {
    const [, first, end = first] = /^\s*(\d{1,3})\s*(?:-\s*(\d{1,3})\s*)?$/.exec(part) ?? [];
    if (!first || +first < 1 || +end > last || +first > +end) return [];
    for (let n = +first; n <= +end; n++) lines.add(n);
  }
  return [...lines];
}
const space = (r: Use | TypeUse) =>
  [
    r.bytes && bytes(r.bytes) + ' here',
    r.missing && bytes(r.missingBytes) + ' not here',
    r.messages ? `you wrote ${r.mine} of ${r.messages}` : 'No messages',
  ]
    .filter(Boolean)
    .join(' · ');
export function useLine(r: Use | TypeUse, number: number, columns = process.stdout.columns || 80) {
  const [one, many] = typeNames[r.kind];
  const [title, kept] =
    'label' in r
      ? [r.label, one + ' · ' + keepNames[r.keep] + (r.own ? ', chosen for this chat' : '')]
      : [many, keepNames[r.keep]];
  return [
    wrap(number + '  ' + title, columns),
    wrap(kept, columns, '   '),
    wrap(space(r), columns, '   '),
  ].join('\n');
}
type Usage = { types: TypeUse[]; total: number; rows: Use[] };
type Files = { files: number; bytes: number };
type Choosing = { warning?: string; confirmation: string | null; queued: Files; leftOut: Files; here: Files };
type Release = Files & { again: boolean; confirmation: string | null; deleted: number };
// Choose what the chats of an account keep, one by one, several at once or by type.
export async function whatToKeep(
  { id: account }: Pick<Account, 'id'>,
  ask: (prompt: string) => Promise<string>,
  call: (op: string, args: Record<string, unknown>) => Promise<unknown>,
  print: (text: string) => void = console.log,
) {
  const limit = 8;
  const files = (f: Files) => f.files + (f.files === 1 ? ' file (' : ' files (') + bytes(f.bytes) + ')';
  async function choose(scope: { chat: string[] } | { kind: string }) {
    const own = 'chat' in scope ? '[L] Like the type  ' : '';
    const answer = await ask('[E] Everything  [T] Text only  [N] Nothing  ' + own + '[Enter] Cancel: ');
    const keep = { e: 'everything', t: 'text', n: 'nothing', l: own && 'default' }[
      answer.trim().toLowerCase()
    ];
    if (!keep) return;
    const args = { account, ...scope, keep };
    let done = (await call('chats.keep', args)) as Choosing;
    if (done.confirmation) {
      print(wrap(done.warning!));
      if (!/^(y|yes)$/i.test((await ask('Continue? [y/N] ')).trim())) return;
      done = (await call('chats.keep', { ...args, confirmation: done.confirmation })) as Choosing;
    }
    print(
      [
        'Saved.',
        done.leftOut.files && files(done.leftOut) + ' left the queue.',
        done.queued.files && files(done.queued) + ' entered the queue.',
      ]
        .filter(Boolean)
        .join(' '),
    );
    if (!done.here.files) return;
    const plan = (await call('attachments.release', { account, ...scope })) as Release;
    if (!plan.confirmation) return;
    print(
      wrap(
        'These chats still have ' +
          files(plan) +
          ' here. Once deleted, ' +
          (plan.again
            ? 'you can ask Telegram for each one again, while it keeps them.'
            : 'WhatsApp does not send them again.'),
      ),
    );
    if ((await ask('Type ' + account + ' to delete them, or Enter to keep them: ')).trim() !== account)
      return;
    const { deleted } = (await call('attachments.release', {
      ...{ account, ...scope },
      confirmation: plan.confirmation,
    })) as Release;
    print('Deleted ' + deleted + (deleted === 1 ? ' file.' : ' files.'));
  }
  let query = '',
    offset = 0;
  for (;;) {
    const args = { account, query: query || undefined, offset, limit };
    const { types, rows, total } = (await call('chats.usage', args)) as Usage;
    if (!rows.length && offset) {
      offset = Math.max(0, offset - limit);
      continue;
    }
    print('\n' + wrap('What to keep / ' + account + (query ? ' / Search · ' + clean(query) : '')));
    print(wrap(types.map((r) => typeNames[r.kind][1] + ': ' + keepNames[r.keep]).join(' · ')));
    print(`Page ${offset / limit + 1} of ${Math.max(1, Math.ceil(total / limit))} · Largest first`);
    if (!rows.length) print(query ? 'No matches.' : 'No conversations yet.');
    rows.forEach((row, i) => print(useLine(row, i + 1)));
    if (rows.length) print('[1-' + rows.length + '] Choose for chats, such as 2 or 1,3-5');
    print('[T] Choose for a type  [/] Search');
    print('[N] Next  [P] Previous  [B] Back');
    const key = (await ask('> ')).trim().toLowerCase();
    if (key === 'b' || !key) return;
    if (key === 'n' && offset + limit < total) offset += limit;
    else if (key === 'p' && offset) offset -= limit;
    else if (key === '/') {
      query = (await ask('Name or phone: ')).trim();
      offset = 0;
    } else if (key === 't') {
      types.forEach((type, i) => print(useLine(type, i + 1)));
      const type = types[Number(await ask('[1-' + types.length + '] Choose  [Enter] Cancel: ')) - 1];
      if (type) await choose({ kind: type.kind });
    } else {
      const lines = picked(key, rows.length);
      if (lines.length) await choose({ chat: lines.map((n) => rows[n - 1].id) });
    }
  }
}
