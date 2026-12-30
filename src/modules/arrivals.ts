import type { Account, Chat, Message, ReactionChange, RecordData } from '../core/model.ts';
import { canonical, direct } from './addresses.ts';
import { relate } from './keeping.ts';
import { record, type Mirror } from './mirror.ts';

// Who made a change, by every address that WhatsApp gives. Nobody checked yet whether this person may.
export type Author = { mine: boolean; ids: string[] };
// WhatsApp confirms these as they come and never sends them again. They wait on disk, in order, and leave
// the queue in the same step that puts them in the archive.
export type Arrival =
  | { type: 'message'; message: Message; history: boolean }
  | { type: 'reaction'; chat: string; id: string; change: ReactionChange }
  | { type: 'edit'; chat: string; id: string; text: string; at: number; by: Author }
  // Without an author, the phone of this account removed it.
  | { type: 'deleted'; chat: string; id: string; at: number; by?: Author }
  | { type: 'contacts'; chats: Chat[] }
  // The name that people choose for themselves. It only fills a missing one.
  | { type: 'names'; names: [chat: string, name: string][] };

type Waiting = { chat: string; alternate?: string; change: ReactionChange };
// A provider can deliver a reaction before the original in another history batch.
// Never create standalone rows or persist unknown targets.
export class Reactions {
  private m: Mirror;
  private waiting = new Map<string, Waiting[]>();
  private count = 0;
  constructor(m: Mirror) {
    this.m = m;
  }
  // Use the original address for a direct-chat actor, including when a
  // later removal arrives under the other verified address.
  private deliver(a: Account, chat: string, id: string, { chat: source, change }: Waiting) {
    const local =
      chat !== source && change.type === 'actor' && change.actor.id === source
        ? { ...change, actor: { ...change.actor, id: chat } }
        : change;
    return this.m.react(a, chat, id, local);
  }
  add(a: Account, chat: string, id: string, change: ReactionChange, alternate?: string) {
    const event = { chat, alternate, change };
    if (this.deliver(a, chat, id, event) || (alternate && this.deliver(a, alternate, id, event))) return;
    // Here the original never comes.
    if (this.m.keeps(a, { id: chat }) === 'nothing') return;
    if (this.count >= 2048) {
      const first = this.waiting.keys().next().value!;
      this.count -= this.waiting.get(first)!.length;
      this.waiting.delete(first);
    }
    this.waiting.set(id, [...(this.waiting.get(id) ?? []), event]);
    this.count++;
  }
  // The original arrived.
  settle(a: Account, m: Message) {
    const events = this.waiting.get(m.id);
    if (!events) return;
    const s = this.m.store;
    const others = events.filter((event) => {
      const same =
        canonical(s, a, event.chat) === canonical(s, a, m.chat.id) || event.alternate === m.chat.id;
      if (same) this.deliver(a, m.chat.id, m.id, event);
      return !same;
    });
    this.count -= events.length - others.length;
    if (others.length) this.waiting.set(m.id, others);
    else this.waiting.delete(m.id);
  }
}

// A phone address and a LID of the same person can not be compared.
const parts = (id: string) => /^(\d+)(?::\d+)?(@.+)$/.exec(id)?.slice(1) ?? [id, ''];
function same(one: string, others: string[]) {
  const [number, kind] = parts(one);
  const other = others.map(parts).find((p) => p[1] === kind);
  return !other || other[0] === number;
}
// Only its author changes a message. In a group, an admin may also delete it.
const allowed = (m: RecordData, by: Author, deletion: boolean) =>
  (deletion && m.chat.id.endsWith('@g.us')) ||
  (m.mine === by.mine && (!m.senderId || same(m.senderId, by.ids)));

export class Arrivals {
  private m: Mirror;
  constructor(m: Mirror) {
    this.m = m;
    // A new version may know how to save what an earlier one could not.
    m.store.run('UPDATE arrivals SET failed=0 WHERE failed=1');
  }
  keep(a: Account, identity: string, items: Arrival[]) {
    const { store } = this.m;
    store.tx(() => {
      const insert = store.db.prepare('INSERT INTO arrivals(account,identity,data) VALUES(?,?,?)');
      for (const item of items)
        // The new text of a message that was skipped, such as a temporary one, never reaches the disk either.
        if (item.type !== 'edit' || this.known(a, item.id)) insert.run(a.id, identity, JSON.stringify(item));
    });
  }
  private known(a: Account, id: string) {
    const waiting = "SELECT 1 FROM arrivals WHERE account=? AND json_extract(data,'$.message.id')=? LIMIT 1";
    return this.m.everywhere(a, id).length > 0 || !!this.m.store.one(waiting, a.id, id);
  }
  any(a: Account) {
    return !!this.m.store.one('SELECT 1 FROM arrivals WHERE account=? AND failed=0 LIMIT 1', a.id);
  }
  issue(a: Account) {
    return this.m.store.one('SELECT 1 FROM arrivals WHERE account=? AND failed=1 LIMIT 1', a.id)
      ? 'A message could not be archived. ChatMirror kept it and tries again when it starts.'
      : '';
  }
  // Move the next ones to the archive.
  apply(a: Account, reactions: Reactions, limit: number) {
    const s = this.m.store;
    const rows = s
      .all<{ seq: number; identity: string; data: string }>(
        'SELECT seq,identity,data FROM arrivals WHERE account=? AND failed=0 ORDER BY seq LIMIT ?',
        a.id,
        limit,
      )
      .map((row) => ({ ...row, item: JSON.parse(row.data) as Arrival }));
    s.tx(() => {
      // What is broken fails below, alone.
      const chats = rows.flatMap(({ item }) =>
        item.type === 'message' ? (item.message.chat?.id ?? []) : 'chat' in item ? item.chat : [],
      );
      const links = relate(s, a, chats);
      for (const { seq, identity, item } of rows) {
        // Another number was linked by mistake and its connection refused. Its messages do not belong here.
        if (identity === a.identity)
          try {
            s.tx(() => this.save(a, item, links, reactions));
          } catch (error) {
            // Without disk or database, nothing leaves the queue. One bad message does not stop the others.
            const code = (error as { errcode?: number }).errcode;
            if (code && (code & 255) !== 19) throw error;
            s.run('UPDATE arrivals SET failed=1 WHERE seq=?', seq);
            continue;
          }
        s.run('DELETE FROM arrivals WHERE seq=?', seq);
      }
    });
  }
  private save(a: Account, item: Arrival, links: Map<string, string>, reactions: Reactions) {
    const m = this.m;
    // An older archive may have the original under the other address.
    const chatOf = (chat: string, id: string) => {
      const other = links.get(chat);
      return other && !m.row(a, chat, id) && m.row(a, other, id) ? other : chat;
    };
    switch (item.type) {
      case 'message': {
        const { message, history } = item,
          { chat, mine, senderId } = message;
        const row = m.row(a, chat.id, message.id);
        // Someone may repeat the number of another person's message.
        if (row && !allowed(record(row), { mine, ids: senderId ? [senderId] : [] }, false)) break;
        m.ingest(a, message, history);
        if (!mine && direct.test(chat.id)) m.suggest(a, chat.id, message.from);
        reactions.settle(a, message);
        break;
      }
      case 'reaction':
        reactions.add(a, item.chat, item.id, item.change, links.get(item.chat));
        break;
      case 'edit':
      case 'deleted': {
        const chat = chatOf(item.chat, item.id),
          row = m.row(a, chat, item.id),
          deletion = item.type === 'deleted';
        if (!row || (item.by && !allowed(record(row), item.by, deletion))) break;
        if (deletion) m.deleted(a, chat, [item.id], item.at);
        else m.edit(a, chat, item.id, item.text, item.at);
        break;
      }
      case 'contacts':
        for (const chat of item.chats) if (chat.id) m.contact(a, chat);
        break;
      case 'names':
        for (const [chat, name] of item.names) m.suggest(a, chat, name);
    }
  }
}
