import type { Store } from '../core/store.ts';
import { clean, type Account, type Chat, type RecordData } from '../core/model.ts';
import { hash, label } from '../core/disk.ts';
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
  return (name ? label(name) + ' - ' : '') + chat.phone + '-' + hash(chat.id).slice(0, 10);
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
// Provider discovery may bind an unused pair. Never rewrite an existing
// archive or a restricted grant in the background. Those need a preview.
export function observe(s: Store, a: Account, one: string, other: string) {
  const pair = pairOf(one, other);
  if (!pair || a.provider !== 'whatsapp' || !s.one('SELECT 1 FROM unified WHERE account=?', a.id)) return;
  const { phone, lid } = pair;
  const bound = pairFor(s, a, phone) ?? pairFor(s, a, lid);
  if (bound) {
    if (bound.phone !== phone || bound.lid !== lid) throw new Error('Conflicting WhatsApp address mapping.');
    return;
  }
  if (
    s.one('SELECT 1 FROM messages WHERE account=? AND chat IN (?,?) LIMIT 1', a.id, phone, lid) ||
    s.one('SELECT 1 FROM cuts WHERE account=? AND chat IN (?,?)', a.id, phone, lid)
  )
    return;
  for (const profile of profiles()) {
    const allowed = allowedChats(access(profile), a.id);
    if (allowed?.includes(phone) || allowed?.includes(lid)) return;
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
  s.tx(() => {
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
  });
}
export function migrateReceipts(s: Store, a: Account, pair: Pair) {
  s.run(
    "UPDATE requests SET result=json_set(result,'$.chat',?) WHERE account=? AND json_extract(result,'$.chat')=?",
    pair.lid,
    a.id,
    pair.phone,
  );
}
