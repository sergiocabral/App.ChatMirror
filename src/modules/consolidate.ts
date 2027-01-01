import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { access, allowedChats, profiles } from '../core/access.ts';
import { filePath, free, home, sessionDir, within, hash } from '../core/disk.ts';
import { checkDirectory, commitMaintenance, exists, profileChanges, type Move } from '../core/maintenance.ts';
import { check, Partly, safeError, type Account, type Chat } from '../core/model.ts';
import type { Store } from '../core/store.ts';
import {
  address,
  direct,
  migrateChoice,
  migrateReceipts,
  pairFor,
  verifiedTitle,
  type Pair,
} from './addresses.ts';
import { readArchive, writeArchive, type Item } from './archive.ts';
import { align } from './keeping.ts';
import { inOrder, Mirror, type Row, type Room } from './mirror.ts';

// Only read the provider's address index. The phone and LID must each
// independently resolve back to the other in this particular session.
function verified(a: Account) {
  const database = filePath(sessionDir(a.id), 'auth.sqlite');
  check(exists(database), 'WhatsApp mapping database unavailable.');
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const keys = new Map<string, string>();
    for (const row of db.prepare("SELECT id,value FROM signal_keys WHERE type='lid-mapping'").iterate()) {
      try {
        const value: unknown = JSON.parse(String(row.value));
        if (typeof value === 'string' && /^\d+$/.test(value)) keys.set(String(row.id), value);
      } catch {
        /* Unreadable entries provide no proof. */
      }
    }
    const pairs: Pair[] = [];
    for (const [phone, lid] of keys) {
      if (/^\d+$/.test(phone) && keys.get(lid + '_reverse') === phone)
        pairs.push({ phone: phone + '@s.whatsapp.net', lid: lid + '@lid' });
    }
    return pairs.sort((a, b) => a.phone.localeCompare(b.phone));
  } finally {
    db.close();
  }
}
type Batch = {
  pair: Pair;
  chat: Chat;
  folder: string;
  folders: string[];
  items: Item[];
  pages: { day: string; size: number }[];
};
function stage(s: Store, a: Account, changes: Batch[], oldBytes: number) {
  const staging = within(a.root, '.cm-stage-' + randomUUID());
  const moves: Move[] = [];
  const translations = new Map(changes.map(({ pair }) => [pair.phone, pair.lid]));
  const updates = profileChanges((p) => {
    const allowed = allowedChats(p, a.id);
    if (allowed?.some((id) => translations.has(id)))
      p.chats[a.id] = [...new Set(allowed.map((id) => translations.get(id) ?? id))];
  });
  const prepare = () => {
    fs.mkdirSync(staging, { mode: 0o700 });
    let size = 0;
    for (const group of changes) {
      for (const original of group.folders) moves.push([original, within(staging, 'old-' + moves.length)]);
      if (!group.items.length) continue;
      const dir = within(staging, 'new-' + moves.length);
      group.pages = writeArchive(dir, group.chat, group.items);
      size += group.pages.reduce((n, p) => n + p.size, 0) + group.items.reduce((n, i) => n + i.row.bytes, 0);
      moves.push([dir, within(a.root, group.folder)]);
    }
    check(
      !a.quota || s.mirrorSize(a.id) - oldBytes + size <= a.quota,
      'Result would exceed the account quota.',
    );
    check(Math.min(free(home()), free(a.root)) >= s.settings.reserveBytes, 'Insufficient disk reserve.');
  };
  commitMaintenance(
    s,
    { staging, moves, profiles: updates },
    () => {
      const insert = s.db.prepare(
        'INSERT INTO messages(account,chat,id,at,day,data,pointer,download,bytes,revision) VALUES(?,?,?,?,?,?,?,?,?,?)',
      );
      s.run('INSERT OR IGNORE INTO unified VALUES(?)', a.id);
      for (const { pair, folder, chat, items, pages } of changes) {
        for (const table of ['messages', 'pages', 'chats'])
          s.run('DELETE FROM ' + table + ' WHERE account=? AND chat IN (?,?)', a.id, pair.phone, pair.lid);
        s.run('INSERT INTO chat_addresses VALUES(?,?,?)', a.id, pair.phone, pair.lid);
        s.run(
          'INSERT INTO chats VALUES(?,?,?,?,?,?)',
          a.id,
          chat.id,
          chat.name,
          chat.phone!,
          chat.kind!,
          folder,
        );
        for (const { row: r } of items)
          insert.run(
            a.id,
            chat.id,
            r.id,
            r.at,
            r.day,
            r.data,
            r.pointer,
            r.download,
            r.bytes,
            r.revision + 1,
          );
        // The names of people come last, once the new index knows them.
        for (const p of pages) s.run('INSERT INTO pages VALUES(?,?,?,1,?)', a.id, chat.id, p.day, p.size);
        migrateReceipts(s, a, pair);
        migrateChoice(s, a, pair);
        // Also what a person asked for, or when to try again.
        s.run('UPDATE OR IGNORE attempts SET chat=? WHERE account=? AND chat=?', chat.id, a.id, pair.phone);
        s.run('DELETE FROM attempts WHERE account=? AND chat=?', a.id, pair.phone);
      }
      align(
        s,
        a,
        changes.map(({ chat }) => chat.id),
      );
      check(!s.one('PRAGMA foreign_key_check'), 'Invalid references after migration.');
      check(free(home()) >= s.settings.reserveBytes, 'Insufficient index reserve.');
    },
    prepare,
  );
}

export function consolidate(s: Store, a: Account, confirmation?: string) {
  check(a.provider === 'whatsapp' && a.active !== -1 && a.identity, 'Select an indexed WhatsApp account.');
  checkDirectory(a.root);
  const manifest = JSON.parse(fs.readFileSync(filePath(a.root, '.chatmirror.json', true), 'utf8'));
  check(manifest.account === hash(a.provider + '-' + a.identity), 'Archive identity mismatch.');
  // After an upgrade, every page waits for the names of people.
  const mirror = new Mirror(s);
  mirror.flush(a, -1);
  check(
    !s.one('SELECT 1 FROM pages WHERE account=? AND dirty=1', a.id),
    'The pages could not be written. Check the free space and the quota.',
  );
  const changes: Batch[] = [];
  const conflicts: { reference: string; reason: string }[] = [];
  const scopes = profiles()
    .sort()
    .map((name) => allowedChats(access(name), a.id));
  const checksum = createHash('sha256').update(JSON.stringify([a, scopes]));
  const directories = s.all<Room>('SELECT * FROM chats WHERE account=?', a.id);
  const rooms = new Map(directories.map((row) => [row.chat, row]));
  const withMessages = new Set(
    s
      .all<{ chat: string }>('SELECT DISTINCT chat FROM messages WHERE account=?', a.id)
      .map((r) => r.chat)
      .filter((c) => direct.test(c)),
  );
  const counts = {
    conversations: 0,
    split: 0,
    single: 0,
    folders: 0,
    messages: 0,
    duplicates: 0,
    attachments: 0,
    contactsOnly: 0,
    alreadyUnified: 0,
  };
  let oldBytes = 0,
    archiveBytes = 0,
    indexBytes = 0;
  for (const pair of verified(a)) {
    const { phone, lid } = pair;
    const matches = [rooms.get(lid), rooms.get(phone)].filter((r): r is Room => !!r);
    if (!matches.length) continue;
    const count = Number(withMessages.delete(lid)) + Number(withMessages.delete(phone));
    try {
      const known = pairFor(s, a, phone) ?? pairFor(s, a, lid);
      if (known) {
        check(known.lid === lid && known.phone === phone && !rooms.has(phone), 'Address mapping changed.');
        if (count) counts.alreadyUnified++;
        continue;
      }
      check(
        scopes.every((allowed) => !allowed || allowed.includes(phone) === allowed.includes(lid)),
        'Different conversation permissions.',
      );
      check(
        !s.one('SELECT 1 FROM cuts WHERE account=? AND chat IN (?,?)', a.id, phone, lid),
        'Conversation-specific cleanup boundary. Kept separate.',
      );
      const chat = address(
        pair,
        matches.map((r) => r.name),
      );
      const folder = verifiedTitle(chat);
      const rows = s.all<Row>(
        'SELECT * FROM messages WHERE account=? AND chat IN (?,?) ORDER BY ' + inOrder(),
        a.id,
        phone,
        lid,
      );
      const archive = readArchive(a, pair, chat, matches, rows);
      const target = within(a.root, folder);
      check(!exists(target) || archive.folders.includes(target), 'Destination folder occupied.');
      changes.push({ pair, chat, folder, folders: archive.folders, items: archive.items, pages: [] });
      if (count) {
        counts.conversations++;
        if (count === 2) counts.split++;
        else counts.single++;
      } else counts.contactsOnly++;
      counts.folders += archive.folders.length;
      counts.messages += rows.length;
      counts.duplicates += rows.length - archive.items.length;
      counts.attachments += rows.filter((row) => row.bytes > 0).length;
      oldBytes += archive.oldBytes;
      archiveBytes += archive.oldBytes + rows.length * 256 + 16384;
      checksum.update(JSON.stringify([pair, matches]));
      for (const r of rows) {
        const serialized = JSON.stringify(r);
        indexBytes += Buffer.byteLength(serialized) + 512;
        checksum.update(serialized);
      }
      for (const item of archive.items) if (item.digest) checksum.update(item.digest);
    } catch (error) {
      conflicts.push({ reference: hash(lid).slice(0, 10), reason: safeError(error) });
    }
  }
  const needsActivation = !s.one('SELECT 1 FROM unified WHERE account=?', a.id);
  const required = {
    mirrorBytes: archiveBytes,
    indexBytes: indexBytes * 2,
    reserveBytes: s.settings.reserveBytes,
  };
  const shared = fs.statSync(home()).dev === fs.statSync(a.root).dev;
  const spaceAvailable =
    free(a.root) >= required.reserveBytes + archiveBytes + (shared ? required.indexBytes : 0) &&
    free(home()) >= required.reserveBytes + required.indexBytes;
  const report = {
    account: a.id,
    ...counts,
    unverified: withMessages.size,
    conflicts,
    required,
    spaceAvailable,
    needsActivation,
  };
  const digest = checksum.update(JSON.stringify(report)).digest('hex');
  if (!confirmation) {
    const token = spaceAvailable && (changes.length || needsActivation) ? randomUUID() : undefined;
    s.run('DELETE FROM consolidation_preview WHERE account=?', a.id);
    if (token)
      s.run(
        'INSERT INTO consolidation_preview VALUES(?,?,?,?)',
        a.id,
        digest,
        hash(token),
        Date.now() + 300000,
      );
    return { ...report, confirmation: token, applied: false };
  }
  const preview = s.one<{ token: string; digest: string; expires: number }>(
    'SELECT * FROM consolidation_preview WHERE account=?',
    a.id,
  );
  check(
    preview &&
      preview.token === hash(confirmation) &&
      preview.expires > Date.now() &&
      preview.digest === digest &&
      spaceAvailable,
    'Preview changed or expired. Preview again.',
  );
  s.run('DELETE FROM consolidation_preview WHERE account=?', a.id);
  stage(s, a, changes, oldBytes);
  try {
    mirror.flush(a, -1);
  } catch (error) {
    // The conversations are already one.
    throw new Partly(safeError(error));
  }
  return { ...report, confirmation: undefined, applied: true };
}
