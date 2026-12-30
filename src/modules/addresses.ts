import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Store } from '../core/store.ts';
import {
  clean,
  type Account,
  type Chat,
  type Reaction,
  type Reactor,
  type RecordData,
} from '../core/model.ts';
import { folderName, hash, sessionDir } from '../core/disk.ts';
import { access, allowedChats, profiles } from '../core/access.ts';

export type Pair = { phone: string; lid: string };
export const direct = /^\d+@(s\.whatsapp\.net|lid)$/;
export function pairOf(one: string, other: string): Pair | undefined {
  const [phone, lid] = one.endsWith('@lid') ? [other, one] : [one, other];
  if (/^\d+@s\.whatsapp\.net$/.test(phone) && /^\d+@lid$/.test(lid)) return { phone, lid };
}
export function displayName(value: string) {
  const name = clean(value).trim();
  return direct.test(name) || !/\p{L}/u.test(name) ? '' : name;
}
// The past often tells only the address of a person. Show the name or the number that the archive knows, unless
// it belongs to a conversation that this reader may not see.
export function named(s: Store, a: Account, allowed?: string[]) {
  const known = new Map<string, string>();
  const name = (id: string) => {
    let found = known.get(id);
    if (found === undefined) {
      const person = canonical(s, a, id);
      const chat =
        !allowed || allowed.includes(person)
          ? s.one<{ name: string; phone: string | null }>(
              'SELECT name,phone FROM chats WHERE account=? AND chat=?',
              a.id,
              person,
            )
          : undefined;
      found = displayName(chat?.name ?? '') || (chat?.phone ? '+' + chat.phone : '');
      known.set(id, found);
    }
    return found;
  };
  const actor = (r: Reactor) => (r.name || r.id === 'me' ? r : { ...r, name: name(r.id) || undefined });
  const group = (g: Reaction) => ({ ...g, actors: g.actors.map(actor) });
  return (m: RecordData): RecordData => {
    const { mine, from, senderId, chat } = m;
    const lost = !mine && from === chat.id && chat.id.endsWith('@g.us');
    // Anyone can take the address of somebody else for a name.
    const author = senderId ?? (from === chat.id ? from : '');
    return {
      ...m,
      from: lost ? 'Unknown' : mine || displayName(from) ? from : name(author) || from,
      reactions: m.reactions?.map(group),
      reactionHistory: m.reactionHistory?.map((e) =>
        e.type === 'actor' ? { ...e, actor: actor(e.actor) } : { ...e, reactions: e.reactions.map(group) },
      ),
    };
  };
}
export function address(pair: Pair, names: string[]): Chat {
  return {
    id: pair.lid,
    name: names.map(displayName).find(Boolean) || pair.lid,
    phone: pair.phone.split('@')[0],
    kind: 'user',
  };
}
export function verifiedTitle(chat: Chat) {
  const name = displayName(chat.name);
  return (name ? folderName(name) + ' - ' : '') + chat.phone + '-' + hash(chat.id).slice(0, 10);
}
export function pairFor(s: Store, a: Account, id: string) {
  if (a.provider !== 'whatsapp' || !direct.test(id)) return;
  return s.one<Pair>(
    'SELECT phone,lid FROM chat_addresses WHERE account=? AND ' +
      (id.endsWith('@lid') ? 'lid' : 'phone') +
      '=?',
    a.id,
    id,
  );
}
export function canonical(s: Store, a: Account, id: string) {
  return pairFor(s, a, id)?.lid ?? id;
}
export function normalized(s: Store, a: Account, c: Chat) {
  const pair = pairFor(s, a, c.id);
  return pair ? address(pair, [c.name]) : c;
}
export function normalizeActors(m: RecordData, pair: Pair) {
  if (m.senderId === pair.phone) m.senderId = pair.lid;
  if (m.from === pair.phone) m.from = pair.lid;
  const normalize = (actor: { id: string }) => {
    if (actor.id === pair.phone) actor.id = pair.lid;
  };
  for (const group of m.reactions ?? []) group.actors.forEach(normalize);
  for (const event of m.reactionHistory ?? []) {
    if (event.type === 'actor') normalize(event.actor);
    else for (const group of event.reactions) group.actors.forEach(normalize);
  }
}
// Direct messages to a phone address can receive reactions through the LID and vice versa. Each address must
// independently resolve back to the other in this account's own provider data. Never guess from a message.
export function linked(a: Account, ids: Iterable<string>) {
  const found = new Map<string, string>();
  const wanted = new Set([...ids].filter((id) => direct.test(id)));
  const file = path.join(sessionDir(a.id), 'auth.sqlite');
  if (a.provider !== 'whatsapp' || !wanted.size || !fs.existsSync(file)) return found;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const find = db.prepare("SELECT value FROM signal_keys WHERE type='lid-mapping' AND id=?");
    const read = (id: string) => /^"(\d+)"$/.exec(String(find.get(id)?.value))?.[1];
    for (const id of wanted) {
      const [number, domain] = id.split('@');
      const lid = domain === 'lid';
      const other = read(number + (lid ? '_reverse' : ''));
      if (other && read(other + (lid ? '' : '_reverse')) === number)
        found.set(id, other + (lid ? '@s.whatsapp.net' : '@lid'));
    }
  } catch {
    // An unreadable index proves nothing. The messages matter more.
  } finally {
    db.close();
  }
  return found;
}

const granted = (a: Account, ids: string[]) =>
  profiles().some((name) => allowedChats(access(name), a.id)?.some((id) => ids.includes(id)));
// Messages, cleanup boundaries or a restricted grant under this address. Those need a preview.
function occupied(s: Store, a: Account, ids: string[]) {
  const marks = ids.map(() => '?').join();
  for (const table of ['messages', 'cuts'])
    if (s.one(`SELECT 1 FROM ${table} WHERE account=? AND chat IN (${marks}) LIMIT 1`, a.id, ...ids))
      return true;
  return granted(a, ids);
}
// Provider discovery may bind an unused pair. Never rewrite an existing
// archive or a restricted grant in the background. Those need a preview.
export function observe(s: Store, a: Account, one: string, other: string) {
  const pair = pairOf(one, other);
  if (!pair || a.provider !== 'whatsapp' || !s.one('SELECT 1 FROM unified WHERE account=?', a.id)) return;
  const { phone, lid } = pair;
  const owner = pairFor(s, a, phone),
    known = pairFor(s, a, lid);
  if (owner?.lid === lid) return;
  s.tx(() => {
    // The LID follows the person. A number can change hands, and its old conversation stays as it was.
    if (owner) s.run('DELETE FROM chat_addresses WHERE account=? AND phone=?', a.id, phone);
    if (occupied(s, a, known ? [phone] : [phone, lid])) return;
    if (known) {
      s.run('UPDATE chat_addresses SET phone=? WHERE account=? AND lid=?', phone, a.id, lid);
      s.run('UPDATE chats SET phone=? WHERE account=? AND chat=?', phone.split('@')[0], a.id, lid);
      s.run('DELETE FROM chats WHERE account=? AND chat=?', a.id, phone);
      migrateChoice(s, a, pair);
      return;
    }
    const names = s.all<{ name: string }>(
      'SELECT name FROM chats WHERE account=? AND chat IN (?,?) ORDER BY chat',
      a.id,
      phone,
      lid,
    );
    const chat = address(
      pair,
      names.map((r) => r.name),
    );
    s.run('INSERT INTO chat_addresses VALUES(?,?,?)', a.id, phone, lid);
    s.run('DELETE FROM chats WHERE account=? AND chat IN (?,?)', a.id, phone, lid);
    s.run(
      'INSERT INTO chats VALUES(?,?,?,?,?,?)',
      a.id,
      lid,
      chat.name,
      chat.phone!,
      chat.kind!,
      verifiedTitle(chat),
    );
    migrateReceipts(s, a, pair);
    migrateChoice(s, a, pair);
  });
}
// Bind the addresses that the provider already knows. A problem here never holds a message back.
export function relate(s: Store, a: Account, ids: Iterable<string>) {
  const links = linked(a, ids);
  for (const [one, other] of links)
    try {
      observe(s, a, one, other);
      shareChoice(s, a, [one, other]);
    } catch {
      // Without a readable profile there is no telling who could see the result. Keep them apart.
    }
  return links;
}
// Until somebody joins the two conversations of a person, they keep the same.
function shareChoice(s: Store, a: Account, ids: string[]) {
  const found = s.all<{ scope: string; keep: string }>(
    'SELECT scope,keep FROM keeping WHERE account=? AND scope IN (?,?)',
    a.id,
    ...ids,
  );
  const [one, other] = ids.map((id) => canonical(s, a, id));
  if (found.length !== 1 || one === other || granted(a, ids)) return;
  const [{ scope, keep }] = found;
  s.run(
    'INSERT INTO keeping VALUES(?,?,?)',
    a.id,
    ids.find((id) => id !== scope)!,
    keep,
  );
}
// What to keep of a person follows the person. A choice for the LID prevails.
export function migrateChoice(s: Store, a: Account, { phone, lid }: Pair) {
  s.run('UPDATE OR IGNORE keeping SET scope=? WHERE account=? AND scope=?', lid, a.id, phone);
  s.run('DELETE FROM keeping WHERE account=? AND scope=?', a.id, phone);
}
export function migrateReceipts(s: Store, a: Account, pair: Pair) {
  s.run(
    "UPDATE requests SET result=json_set(result,'$.chat',?) WHERE account=? AND json_extract(result,'$.chat')=?",
    pair.lid,
    a.id,
    pair.phone,
  );
}
