import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { atomic, directory, filePath, within } from '../core/disk.ts';
import { check, type Account, type Chat, type RecordData } from '../core/model.ts';
import { checkDirectory, exists } from '../core/maintenance.ts';
import { record, type Row, type Room } from './mirror.ts';
import { applyReaction } from './reactions.ts';
import { mediaName, nameless, parsePage, render } from './transcript.ts';
import { normalizeActors, type Pair } from './addresses.ts';

function checksum(file: string) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024),
      digest = createHash('sha256');
    let n;
    while ((n = fs.readSync(fd, buffer))) digest.update(buffer.subarray(0, n));
    return digest.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
const body = (day: string, rows: Row[]) =>
  '# ' + day + ' (UTC)\n\n' + rows.map((row) => render(record(row))).join('');
// Versions before 1.5.0 ordered the messages of a second by ID.
const byId = (a: Row, b: Row) => a.at - b.at || (a.id < b.id ? -1 : 1);
export type Item = { row: Row; source?: string; digest?: string };

function combine(a: Item, b: Item): Item {
  const content = (m: RecordData) => {
    const { reactions, reactionHistory, versions, media, ...fields } = m;
    return { ...fields, media: media && { name: media.name, mime: media.mime, removed: media.removed } };
  };
  const left = record(a.row),
    right = record(b.row);
  check(
    isDeepStrictEqual(content(left), content(right)) && (!a.digest || !b.digest || a.digest === b.digest),
    'Conflicting message content or attachment.',
  );
  const best = (b.source && !a.source) || (!a.source && !a.row.pointer && b.row.pointer) ? b : a;
  const merged = record(best.row);
  const versions = new Map<number, string>();
  for (const v of [...left.versions, ...right.versions]) {
    check(!versions.has(v.at) || versions.get(v.at) === v.text, 'Conflicting message versions.');
    versions.set(v.at, v.text);
  }
  merged.versions = [...versions].sort(([x], [y]) => x - y).map(([at, text]) => ({ at, text }));
  delete merged.reactions;
  delete merged.reactionHistory;
  for (const event of [...(left.reactionHistory ?? []), ...(right.reactionHistory ?? [])]) {
    check(event.type === 'actor', 'Unexpected reaction type.');
    const duplicate = (merged as RecordData).reactionHistory?.find(
      (e) =>
        e.type === 'actor' && event.eventId && event.eventId === e.eventId && event.actor.id === e.actor.id,
    );
    check(
      !duplicate || (duplicate.type === 'actor' && duplicate.emoji === event.emoji),
      'Conflicting reaction changes.',
    );
    applyReaction(merged, event);
  }
  return {
    ...best,
    row: { ...best.row, data: JSON.stringify(merged), revision: Math.max(a.row.revision, b.row.revision) },
  };
}

// Compare the existing generated pages and all files with the index before
// retiring a directory. Never discard an untracked file or hand-edited page.
export function readArchive(a: Account, pair: Pair, chat: Chat, rooms: Room[], rows: Row[]) {
  const items = new Map<string, Item>();
  const folders: string[] = [];
  let oldBytes = 0;
  for (const room of rooms) {
    const dir = within(a.root, room.folder);
    const input = rows.filter((r) => r.chat === room.chat);
    if (!input.length && !exists(dir)) continue;
    checkDirectory(dir);
    folders.push(dir);
    const expected = new Set(['contact.json']);
    const files = new Set<string>();
    const contact = JSON.parse(fs.readFileSync(filePath(dir, 'contact.json'), 'utf8'));
    check(contact.id === room.chat, 'Contact differs from index.');
    for (const [day, page] of Map.groupBy(input, (r) => r.day)) {
      expected.add(day + '.md');
      const existing = fs.readFileSync(filePath(dir, day + '.md'), 'utf8');
      const same = (rows: Row[]) => nameless(existing) === nameless(body(day, rows));
      check(same(page) || same(page.toSorted(byId)), 'Modified or inconsistent Markdown page.');
      oldBytes += Buffer.byteLength(existing);
    }
    for (const row of input) {
      const m = record(row);
      check(m.chat.id === row.chat && m.id === row.id && m.at === row.at, 'Invalid message metadata.');
      let source: string | undefined, digest: string | undefined;
      if (m.media?.file) {
        check(m.media.file === mediaName(m), 'Unexpected attachment path.');
        source = filePath(dir, m.media.file);
        check(fs.statSync(source).size === row.bytes, 'Incomplete attachment.');
        files.add(m.media.file);
        digest = checksum(source);
        oldBytes += row.bytes;
      } else check(!row.bytes, 'Missing attachment reference.');
      m.chat = chat;
      normalizeActors(m, pair);
      if (m.media?.file) m.media.file = mediaName(m);
      const item = { row: { ...row, chat: chat.id, data: JSON.stringify(m) }, source, digest };
      const prior = items.get(row.id);
      items.set(row.id, prior ? combine(prior, item) : item);
    }
    const attachments = within(dir, 'attachments');
    if (exists(attachments)) {
      checkDirectory(attachments);
      expected.add('attachments');
      check(
        fs.readdirSync(attachments).every((name) => files.has('attachments/' + name)),
        'Untracked attachment.',
      );
    }
    check(
      fs.readdirSync(dir).every((name) => expected.has(name)),
      'Untracked file in conversation.',
    );
  }
  const order = new Map(rows.map((row, i) => [row.id, i]));
  const sorted = [...items.values()].sort((a, b) => order.get(a.row.id)! - order.get(b.row.id)!);
  return { items: sorted, folders, oldBytes };
}
export function writeArchive(dest: string, chat: Chat, items: Item[]) {
  directory(dest);
  atomic(filePath(dest, 'contact.json'), JSON.stringify(chat, null, 2) + '\n');
  for (const { row, source, digest } of items) {
    if (!source) continue;
    directory(within(dest, 'attachments'));
    const copy = filePath(dest, record(row).media!.file!);
    fs.copyFileSync(source, copy, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(copy, 0o600);
    const fd = fs.openSync(copy, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    check(checksum(copy) === digest, 'Attachment copy failed verification.');
  }
  const pages = [];
  for (const [day, rows] of Map.groupBy(
    items.map((i) => i.row),
    (r) => r.day,
  )) {
    const file = filePath(dest, day + '.md');
    const text = body(day, rows);
    atomic(file, text);
    const saved = fs.readFileSync(file, 'utf8');
    const parsed = parsePage(saved, chat, day);
    check(
      text === saved && parsed.length === rows.length && parsed.every((m, i) => m.id === rows[i].id),
      'Rebuilt page failed verification.',
    );
    pages.push({ day, size: Buffer.byteLength(text) });
  }
  return pages;
}
